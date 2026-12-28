import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';

/**
 * Unit tests verifying runAdaptiveAgentLoop forwards typed generationParams
 * into WireTurnRequest and falls back to model.maxOutputTokens when unset.
 * @author Tanner
 */

const MODEL: ModelDescriptor = {
  id: 'gpt-4o',
  displayName: 'GPT-4o',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 90,
  tierReasons: ['frontier'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Generation Params Harness Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'pi-sovereign',
  defaultModelStrength: 'strong-pi',
  tierOverrides: {},
  forcedGuards: [],
  disabledGuards: [],
  customSystemPreamble: '',
  enabledPlugins: [],
  androidCompanion: {
    enabled: false,
    allowLocalDeviceTools: false,
    allowTermuxBridge: false,
    keepForegroundServiceOnRun: false,
    preferredTransport: 'ws-direct',
  },
  promptCache: {
    prefixFreezeEnabled: true,
    keepLastTurns: 8,
    compactionThresholdRatio: 0.85,
  },
};

const STUB_WORKSPACE: WorkspaceOperations = {
  rootDir: '/tmp/osmat-gp-ws',
  async readFile({ path }) {
    return { ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error: 'ENOENT' };
  },
  async writeFile({ path }) {
    return { ok: false, path, bytesWritten: 0, created: false, lineEnding: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, nextReadToken: '' };
  },
  async editFile({ path }) {
    return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'ENOENT' };
  },
  async searchFiles() {
    return { ok: true, matches: [], truncated: false };
  },
  async listDir() {
    return { ok: true, path: '.', entries: [], truncated: false };
  },
  async execCommand() {
    return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1, truncated: false };
  },
};

function makeFakeWire(captured: WireTurnRequest[]): WireStreamFn {
  return async (req: WireTurnRequest): Promise<WireTurnResult> => {
    captured.push(req);
    return {
      text: 'ok',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 2 },
    };
  };
}

describe('runAdaptiveAgentLoop generationParams forwarding (@osmat/harness)', () => {
  it('forwards generationParams, temperature, topP, and maxOutputTokens to WireTurnRequest', async () => {
    const captured: WireTurnRequest[] = [];
    const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt('Say hello'), DIY);
    await runAdaptiveAgentLoop({
      sessionId: 'sess-gp-1',
      prompt: 'Say hello',
      endpointBase: 'https://api.openai.com',
      apiKey: 'sk-test',
      model: MODEL,
      decision,
      diy: DIY,
      workspace: STUB_WORKSPACE,
      streamTurn: makeFakeWire(captured),
      generationParams: { temperature: 0.4, topP: 0.85, maxOutputTokens: 1024 },
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.generationParams).toEqual({ temperature: 0.4, topP: 0.85, maxOutputTokens: 1024 });
    expect(captured[0]!.temperature).toBe(0.4);
    expect(captured[0]!.topP).toBe(0.85);
    expect(captured[0]!.maxOutputTokens).toBe(1024);
  });

  it('omits sampling fields and falls back to model.maxOutputTokens when generationParams is unset', async () => {
    const captured: WireTurnRequest[] = [];
    const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt('Say hello again'), DIY);
    await runAdaptiveAgentLoop({
      sessionId: 'sess-gp-2',
      prompt: 'Say hello again',
      endpointBase: 'https://api.openai.com',
      apiKey: 'sk-test',
      model: MODEL,
      decision,
      diy: DIY,
      workspace: STUB_WORKSPACE,
      streamTurn: makeFakeWire(captured),
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.generationParams).toBeUndefined();
    expect(captured[0]!.temperature).toBeUndefined();
    expect(captured[0]!.topP).toBeUndefined();
    expect(captured[0]!.maxOutputTokens).toBe(MODEL.maxOutputTokens);
  });
});
