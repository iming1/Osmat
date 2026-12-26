import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireTurnRequest,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  resolveEscalatedEffort,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for OMO-DAG model escalation effort synchronization.
 * @author Tanner
 */

const NON_REASONING_FAST_MODEL: ModelDescriptor = {
  id: 'qwen-fast-7b',
  displayName: 'Qwen Fast 7B',
  provider: 'dashscope',
  tier: 'fast_weak',
  tierScore: 45,
  tierReasons: ['fast weak model'],
  contextWindow: 64_000,
  maxOutputTokens: 4_096,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const FRONTIER_REASONING_MODEL: ModelDescriptor = {
  id: 'claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier architecture'],
  contextWindow: 200_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const FRONTIER_NON_REASONING_MODEL: ModelDescriptor = {
  id: 'frontier-plain-v1',
  displayName: 'Frontier Plain V1',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 99,
  tierReasons: ['frontier non-reasoning'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'OMO Effort Sync Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'omo-dag',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 80,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/workspace/demo',
    async listFiles() {
      return ['src/index.ts'];
    },
    async readFile() {
      return 'export const ok = true;\n';
    },
    async writeFile() {},
    async execShell() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
}

describe('OMO-DAG escalation effort synchronization (@osmat/harness)', () => {
  it('resolves supported effort on escalation and resets to none for non-reasoning targets', () => {
    expect(resolveEscalatedEffort(FRONTIER_REASONING_MODEL, 'none', 'omo-dag')).toBe('high');
    expect(resolveEscalatedEffort(FRONTIER_REASONING_MODEL, 'max', 'omo-dag')).toBe('high');
    expect(resolveEscalatedEffort(FRONTIER_REASONING_MODEL, 'medium', 'omo-dag')).toBe('medium');
    expect(
      resolveEscalatedEffort(
        { ...FRONTIER_REASONING_MODEL, supportedEfforts: ['xhigh', 'max'] },
        'xhigh',
        'omo-dag',
      ),
    ).toBe('xhigh');
    expect(
      resolveEscalatedEffort(
        { ...FRONTIER_REASONING_MODEL, supportedEfforts: ['max'] },
        'none',
        'omo-dag',
      ),
    ).toBe('max');
    expect(resolveEscalatedEffort(FRONTIER_NON_REASONING_MODEL, 'high', 'omo-dag')).toBe('none');
  });

  it('updates streamTurn effort from none to high when OMO-DAG escalates to a reasoning model', async () => {
    const diy = makeDiy();
    const prompt = 'Refactor the distributed architecture and audit workspace files.';
    const profile = analyzeTaskPrompt(prompt, 'desktop');
    const decision = routeTaskAndModel(NON_REASONING_FAST_MODEL, profile, diy, 'omo-dag');
    expect(decision.recommendedEffort).toBe('none');

    const captured: Array<{ modelId: string; effort: WireTurnRequest['effort'] }> = [];
    const streamTurn: WireStreamFn = async (req) => {
      captured.push({ modelId: req.model.id, effort: req.effort });
      const isPreludeSubagent = req.model.id !== FRONTIER_REASONING_MODEL.id;
      const text = isPreludeSubagent
        ? 'Need frontier architectural synthesis.\nESCALATE: ultrabrain'
        : 'Completed architectural refactor.';
      return {
        ok: true,
        text,
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        protocolUsed: req.model.preferredWireApi,
        ttftMs: 5,
        durationMs: 10,
      };
    };

    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-omo-effort-up',
      model: NON_REASONING_FAST_MODEL,
      availableModels: [NON_REASONING_FAST_MODEL, FRONTIER_REASONING_MODEL],
      decision,
      diy,
      streamTurn,
      workspace: makeWorkspace(),
      maxTurns: 2,
    });

    expect(result.ok).toBe(true);
    expect(result.resolvedModel).toBe(FRONTIER_REASONING_MODEL.id);
    const mainTurn = captured.find((call) => call.modelId === FRONTIER_REASONING_MODEL.id);
    expect(mainTurn).toEqual({ modelId: FRONTIER_REASONING_MODEL.id, effort: 'high' });
  });

  it('updates streamTurn effort to none when OMO-DAG escalates from a reasoning model to a non-reasoning model', async () => {
    const diy = makeDiy();
    const initialReasoning: ModelDescriptor = {
      ...FRONTIER_REASONING_MODEL,
      id: 'workhorse-reasoner',
      tier: 'workhorse',
      tierScore: 70,
    };
    const prompt = 'Refactor the distributed architecture and audit workspace files.';
    const profile = analyzeTaskPrompt(prompt, 'desktop');
    const decision = routeTaskAndModel(initialReasoning, profile, diy, 'omo-dag');
    expect(decision.recommendedEffort).toBe('high');

    const captured: Array<{ modelId: string; effort: WireTurnRequest['effort'] }> = [];
    const streamTurn: WireStreamFn = async (req) => {
      captured.push({ modelId: req.model.id, effort: req.effort });
      const isPreludeSubagent = req.model.id !== FRONTIER_NON_REASONING_MODEL.id;
      const text = isPreludeSubagent
        ? 'Escalate to highest tier model.\nESCALATE: ultrabrain'
        : 'Completed on plain frontier model.';
      return {
        ok: true,
        text,
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        protocolUsed: req.model.preferredWireApi,
        ttftMs: 5,
        durationMs: 10,
      };
    };

    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-omo-effort-down',
      model: initialReasoning,
      availableModels: [initialReasoning, FRONTIER_NON_REASONING_MODEL],
      decision,
      diy,
      streamTurn,
      workspace: makeWorkspace(),
      maxTurns: 2,
    });

    expect(result.ok).toBe(true);
    expect(result.resolvedModel).toBe(FRONTIER_NON_REASONING_MODEL.id);
    const mainTurn = captured.find((call) => call.modelId === FRONTIER_NON_REASONING_MODEL.id);
    expect(mainTurn).toEqual({ modelId: FRONTIER_NON_REASONING_MODEL.id, effort: 'none' });
  });
});
