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

  it('preserves escalated effort and exact usage across overflow retry and stream-interruption resume', async () => {
    const diy = makeDiy();
    const prompt = 'Refactor the distributed architecture and audit workspace files.';
    const profile = analyzeTaskPrompt(prompt, 'desktop');
    const decision = routeTaskAndModel(NON_REASONING_FAST_MODEL, profile, diy, 'omo-dag');
    expect(decision.recommendedEffort).toBe('none');

    const mainCalls: Array<{ modelId: string; effort: WireTurnRequest['effort'] }> = [];
    let preludeUsageTotal = 0;
    let mainAttempt = 0;
    const streamTurn: WireStreamFn = async (req) => {
      if (req.model.id !== FRONTIER_REASONING_MODEL.id) {
        preludeUsageTotal += 50;
        return {
          ok: true,
          text: 'Need frontier architectural synthesis.\nESCALATE: ultrabrain',
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          protocolUsed: req.model.preferredWireApi,
          ttftMs: 5,
          durationMs: 10,
        };
      }

      mainCalls.push({ modelId: req.model.id, effort: req.effort });
      mainAttempt += 1;

      if (mainAttempt === 1) {
        // Attempt 1: emits stale text delta then fails with context overflow.
        req.onEvent?.({ type: 'text_delta', delta: 'stale-overflow-text' });
        return {
          ok: false,
          text: '',
          thinking: '',
          toolCalls: [],
          stopReason: 'error',
          errorMessage: 'prompt is too long: maximum context length exceeded',
          usage: { inputTokens: 300, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          protocolUsed: req.model.preferredWireApi,
          ttftMs: 5,
          durationMs: 10,
        };
      }

      if (mainAttempt === 2) {
        // Attempt 2 (overflow retry stage 1): stream interrupted with thinking only.
        return {
          ok: false,
          streamInterrupted: true,
          text: '',
          thinking: 'Escalated reasoning before interruption',
          thinkingSignature: 'sig-omo-1',
          toolCalls: [],
          stopReason: 'error',
          errorMessage: 'stream interrupted',
          usage: { inputTokens: 200, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
          protocolUsed: req.model.preferredWireApi,
          ttftMs: 5,
          durationMs: 10,
        };
      }

      // Attempt 3 (stream-interruption resume): succeeds cleanly.
      return {
        ok: true,
        text: 'Completed after overflow recovery and resume.',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
        protocolUsed: req.model.preferredWireApi,
        ttftMs: 5,
        durationMs: 10,
      };
    };

    const priorEntries = Array.from({ length: 8 }, (_, idx) => ({
      id: `prior-${idx}`,
      parentId: idx === 0 ? null : `prior-${idx - 1}`,
      timestamp: 1000 + idx,
      harnessMode: 'omo-dag' as const,
      kind: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      title: `Prior ${idx}`,
      content: `Historical context block ${idx}: ${'x'.repeat(1600)}`,
    }));

    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-omo-effort-retry-usage',
      model: NON_REASONING_FAST_MODEL,
      availableModels: [NON_REASONING_FAST_MODEL, FRONTIER_REASONING_MODEL],
      priorEntries,
      decision,
      diy,
      streamTurn,
      workspace: makeWorkspace(),
      maxTurns: 3,
    });

    expect(result.ok).toBe(true);
    expect(result.resolvedModel).toBe(FRONTIER_REASONING_MODEL.id);
    expect(mainCalls).toEqual([
      { modelId: FRONTIER_REASONING_MODEL.id, effort: 'high' },
      { modelId: FRONTIER_REASONING_MODEL.id, effort: 'high' },
      { modelId: FRONTIER_REASONING_MODEL.id, effort: 'high' },
    ]);

    // Interrupted assistant entry must preserve thinking and must not leak stale overflow text.
    const interruptedEntry = result.entries.find((e) => e.title.includes('(interrupted)'));
    expect(interruptedEntry).toBeDefined();
    expect(interruptedEntry?.content).toBe('');
    expect(interruptedEntry?.thinking).toBe('Escalated reasoning before interruption');
    expect(interruptedEntry?.thinkingSignature).toBe('sig-omo-1');

    // Usage must include prelude + overflow attempt (300/15) + interrupted retry (200/25) + resumed turn (150/30) with zero double-counting.
    const expectedPreludeIn = (preludeUsageTotal / 50) * 40;
    const expectedPreludeOut = (preludeUsageTotal / 50) * 10;
    expect(result.totalUsage.inputTokens).toBe(expectedPreludeIn + 300 + 200 + 150);
    expect(result.totalUsage.outputTokens).toBe(expectedPreludeOut + 15 + 25 + 30);
  });
});
