import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireConversationMessage,
  WireStreamFn,
  WireThinkingBlock,
  WireTokenUsage,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';
import { contextMeter } from '../src/agent-context.js';

/**
 * Regression tests for interrupted thinking preservation, overflow retry usage +
 * streamedText reset, single-turn contextMeter inspection, and honest run_error usage.
 * Author: Tanner
 */

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Tanner Harness Accounting Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'pi-sovereign',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeWorkspace(seed: Record<string, string> = {}): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(seed));
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, content]) => ({ path, sizeBytes: content.length }));
    },
    async readFile(path) {
      const content = files.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    async writeFile(path, content) {
      files.set(path, content);
    },
    async execShell() {
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
    },
  };
}

function makeUsage(overrides: Partial<WireTokenUsage> = {}): WireTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reported: true,
    ...overrides,
  };
}

function makeTurnResult(overrides: Partial<WireTurnResult> = {}): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    text: '',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: makeUsage(),
    ttftMs: 5,
    ...overrides,
  };
}

describe('interrupted thinking, overflow retry usage, single-turn contextMeter, and run_error usage', () => {
  it('persists thinking, thinkingSignature, redactedThinking, and thinkingBlocks on interrupted turns without text deltas', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Diagnose auth bug', 'desktop'), diy, 'pi-sovereign');
    const capturedMessages: WireConversationMessage[][] = [];
    const blocks: WireThinkingBlock[] = [
      { type: 'thinking', thinking: 'Checking token rotation path.', signature: 'sig_block_1' },
      { type: 'redacted_thinking', data: 'redacted_blob_1' },
    ];
    let callCount = 0;

    const streamTurn: WireStreamFn = async (req) => {
      callCount += 1;
      capturedMessages.push(req.messages.map((m) => ({ ...m })));
      if (callCount === 1) {
        req.onEvent?.({ type: 'thinking_delta', delta: 'Checking token rotation path.' });
        return makeTurnResult({
          ok: false,
          stopReason: 'error',
          streamInterrupted: true,
          errorMessage: 'Unexpected EOF while reading upstream SSE stream',
          thinking: 'Checking token rotation path.',
          thinkingSignature: 'sig_top_1',
          redactedThinking: 'redacted_blob_1',
          thinkingBlocks: blocks,
          usage: makeUsage({ inputTokens: 1200, outputTokens: 180 }),
        });
      }
      req.onEvent?.({ type: 'text_delta', delta: 'Root cause confirmed.' });
      return makeTurnResult({
        text: 'Root cause confirmed.',
        usage: makeUsage({ inputTokens: 1450, outputTokens: 40 }),
      });
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Diagnose auth bug',
      sessionId: 'sess-interrupted-thinking',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: makeWorkspace(),
      maxTurns: 4,
    });

    expect(res.ok).toBe(true);
    expect(callCount).toBe(2);

    const interruptedEntry = res.entries.find((e) => e.kind === 'assistant' && e.title?.includes('(interrupted)'));
    expect(interruptedEntry).toBeDefined();
    expect(interruptedEntry?.content).toBe('');
    expect(interruptedEntry?.thinking).toBe('Checking token rotation path.');
    expect(interruptedEntry?.thinkingSignature).toBe('sig_top_1');
    expect(interruptedEntry?.redactedThinking).toBe('redacted_blob_1');
    expect(interruptedEntry?.thinkingBlocks).toEqual(blocks);

    const resumedAssistantMsg = capturedMessages[1]?.find((m) => m.role === 'assistant');
    expect(resumedAssistantMsg).toBeDefined();
    expect(resumedAssistantMsg?.content).toBe('');
    expect(resumedAssistantMsg?.thinking).toBe('Checking token rotation path.');
    expect(resumedAssistantMsg?.thinkingSignature).toBe('sig_top_1');
    expect(resumedAssistantMsg?.redactedThinking).toBe('redacted_blob_1');
    expect(resumedAssistantMsg?.thinkingBlocks).toEqual(blocks);
  });

  it('accumulates usage across initial, stage-1, and stage-2 overflow recovery attempts and resets streamedText before retries', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Summarize huge log', 'desktop'), diy, 'pi-sovereign');
    const hugeToolOutput = 'LOG_LINE '.repeat(600);
    const workspace = makeWorkspace({ 'big.log': hugeToolOutput });
    const priorEntries = [
      { id: 'u0', parentId: null, timestamp: '2026-12-26T00:00:00.000Z', kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'Inspect older logs '.repeat(200) },
      { id: 'a0', parentId: 'u0', timestamp: '2026-12-26T00:00:01.000Z', kind: 'assistant' as const, harnessMode: 'pi-sovereign' as const, content: 'Older log analysis '.repeat(300) },
    ];
    let wireAttempt = 0;

    const streamTurn: WireStreamFn = async (req) => {
      wireAttempt += 1;
      if (wireAttempt === 1) {
        // Turn 1: read_file to populate a large foldable tool_result in the most recent kept turn
        return makeTurnResult({
          stopReason: 'tool_use',
          toolCalls: [{ id: 'tc_read', name: 'read_file', input: { path: 'big.log' } }],
          usage: makeUsage({ inputTokens: 100, outputTokens: 20 }),
        });
      }
      if (wireAttempt === 2) {
        // Turn 2 initial attempt: streams partial text then hits context overflow
        req.onEvent?.({ type: 'text_delta', delta: 'STALE_INITIAL_TEXT ' });
        return makeTurnResult({
          ok: false,
          stopReason: 'error',
          errorMessage: 'context_length_exceeded: prompt is too long',
          usage: makeUsage({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 200, cacheInputTokens: 1000, totalInputTokens: 1000 }),
        });
      }
      if (wireAttempt === 3) {
        // Turn 2 stage-1 retry: streams partial text then hits context overflow again
        req.onEvent?.({ type: 'text_delta', delta: 'STALE_STAGE1_TEXT ' });
        return makeTurnResult({
          ok: false,
          stopReason: 'error',
          errorMessage: 'context_length_exceeded: maximum context length exceeded',
          usage: makeUsage({ inputTokens: 700, outputTokens: 15, cacheReadTokens: 100, cacheInputTokens: 700, totalInputTokens: 700 }),
        });
      }
      // Turn 2 stage-2 retry: interrupted mid-stream so we can verify streamedText has NO stale prefix
      req.onEvent?.({ type: 'text_delta', delta: 'CLEAN_STAGE2_PARTIAL' });
      return makeTurnResult({
        ok: false,
        stopReason: 'error',
        streamInterrupted: true,
        errorMessage: 'Unexpected EOF',
        usage: makeUsage({ inputTokens: 400, outputTokens: 25, cacheReadTokens: 50, cacheInputTokens: 400, totalInputTokens: 400 }),
      });
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Summarize huge log',
      sessionId: 'sess-overflow-usage',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      priorEntries,
      activeLeafId: 'a0',
      maxTurns: 2,
    });

    expect(wireAttempt).toBe(4);
    expect(res.ok).toBe(false);
    // Total usage = turn1 (100/20) + turn2 initial (1000/10) + stage1 (700/15) + stage2 (400/25)
    expect(res.totalUsage.inputTokens).toBe(2200);
    expect(res.totalUsage.outputTokens).toBe(70);
    expect(res.totalUsage.cacheReadTokens).toBe(350);

    const interruptedEntry = res.entries.find((e) => e.kind === 'assistant' && e.title?.includes('(interrupted)'));
    expect(interruptedEntry?.content).toBe('CLEAN_STAGE2_PARTIAL');
    expect(interruptedEntry?.content).not.toContain('STALE_INITIAL_TEXT');
    expect(interruptedEntry?.content).not.toContain('STALE_STAGE1_TEXT');
  });

  it('reports single-turn lastThresholdUsage cache counts in context_checkpoint inspect and clears them after compaction', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Inspect context meter', 'desktop'), diy, 'pi-sovereign');
    const hugeContent = 'DATA '.repeat(800);
    const workspace = makeWorkspace({ 'notes.txt': hugeContent });
    const priorEntries = [
      { id: 'u0', parentId: null, timestamp: '2026-12-26T00:00:00.000Z', kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'Earlier user message '.repeat(200) },
      { id: 'a0', parentId: 'u0', timestamp: '2026-12-26T00:00:01.000Z', kind: 'assistant' as const, harnessMode: 'pi-sovereign' as const, content: 'Earlier detailed response '.repeat(300) },
    ];
    const inspectPayloads: Array<Record<string, unknown>> = [];
    let turnCall = 0;

    const streamTurn: WireStreamFn = async () => {
      turnCall += 1;
      if (turnCall === 1) {
        return makeTurnResult({
          stopReason: 'tool_use',
          toolCalls: [{ id: 'tc_r1', name: 'read_file', input: { path: 'notes.txt' } }],
          usage: makeUsage({
            inputTokens: 40_000,
            outputTokens: 500,
            totalInputTokens: 160_000,
            cacheInputTokens: 160_000,
            cacheReadTokens: 120_000,
            cacheWriteTokens: 0,
          }),
        });
      }
      if (turnCall === 2) {
        // Second turn reports another 160k single-turn cacheInputTokens (cumulative would be 320k > 200k window!)
        return makeTurnResult({
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'tc_inspect_1', name: 'context_checkpoint', input: { action: 'inspect' } },
            { id: 'tc_cp', name: 'context_checkpoint', input: { action: 'checkpoint', summary: 'Compacting notes', keepRecentTurns: 1 } },
          ],
          usage: makeUsage({
            inputTokens: 35_000,
            outputTokens: 400,
            totalInputTokens: 160_000,
            cacheInputTokens: 160_000,
            cacheReadTokens: 125_000,
            cacheWriteTokens: 1000,
          }),
        });
      }
      if (turnCall === 3) {
        // After compaction committed at end of turn 2, turn 3 returns reported: false / zero usage
        // so lastThresholdUsage stays undefined post-compaction!
        return makeTurnResult({
          stopReason: 'tool_use',
          toolCalls: [{ id: 'tc_inspect_2', name: 'context_checkpoint', input: { action: 'inspect' } }],
          usage: makeUsage({ reported: false }),
        });
      }
      return makeTurnResult({ text: 'Done inspecting.' });
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Inspect context meter',
      sessionId: 'sess-meter-inspect',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      priorEntries,
      activeLeafId: 'a0',
      maxTurns: 5,
      onLoopEvent: (ev) => {
        if (ev.type === 'tool_end' && ev.toolName === 'context_checkpoint' && (ev.toolCallId === 'tc_inspect_1' || ev.toolCallId === 'tc_inspect_2')) {
          inspectPayloads.push(JSON.parse(ev.outputPreview) as Record<string, unknown>);
        }
      },
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    expect(inspectPayloads).toHaveLength(2);

    // Before compaction: single-turn cacheInputTokens = 160_000 (NOT cumulative 320_000 > 200_000 window)
    expect(inspectPayloads[0]?.window).toBe(200_000);
    expect(inspectPayloads[0]?.cacheInputTokens).toBe(160_000);
    expect(inspectPayloads[0]?.cacheReadTokens).toBe(125_000);
    expect(inspectPayloads[0]?.cacheWriteTokens).toBe(1000);

    // After compaction: lastThresholdUsage cleared -> cache fields omitted
    expect(inspectPayloads[1]?.cacheInputTokens).toBeUndefined();
    expect(inspectPayloads[1]?.cacheReadTokens).toBeUndefined();
    expect(inspectPayloads[1]?.cacheWriteTokens).toBeUndefined();
    expect(inspectPayloads[1]?.usageReported).toBeUndefined();

    // Direct unit check on contextMeter(undefined)
    const emptyMeter = contextMeter(['sys'], [], [{ role: 'user', content: 'hi' }], 200_000, undefined, 'anthropic-messages');
    expect(emptyMeter.cacheInputTokens).toBeUndefined();
    expect(emptyMeter.usageReported).toBeUndefined();
  });

  it('emits usage and lastTurnUsage on run_error for turn failure, abort after turn, and maxTurns, but omits them on pre-turn abort', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Run check', 'desktop'), diy, 'pi-sovereign');

    // 1. Pre-turn abort: omits usage and lastTurnUsage
    const preAbort = new AbortController();
    preAbort.abort();
    const preAbortEvents: RunStreamSseEvent[] = [];
    await runAdaptiveAgentLoop({
      prompt: 'Run check',
      sessionId: 'sess-pre-abort',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn: async () => makeTurnResult(),
      workspace: makeWorkspace(),
      signal: preAbort.signal,
      onLoopEvent: (ev) => preAbortEvents.push(ev),
    });
    const preAbortErr = preAbortEvents.find((ev) => ev.type === 'run_error');
    expect(preAbortErr?.type).toBe('run_error');
    if (preAbortErr?.type === 'run_error') {
      expect(preAbortErr.usage).toBeUndefined();
      expect(preAbortErr.lastTurnUsage).toBeUndefined();
    }

    // 2. Turn failure after 1st turn succeeds
    const failEvents: RunStreamSseEvent[] = [];
    let failTurn = 0;
    await runAdaptiveAgentLoop({
      prompt: 'Run check',
      sessionId: 'sess-turn-fail',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace: makeWorkspace({ 'a.txt': 'ok' }),
      onLoopEvent: (ev) => failEvents.push(ev),
      streamTurn: async () => {
        failTurn += 1;
        if (failTurn === 1) {
          return makeTurnResult({
            stopReason: 'tool_use',
            toolCalls: [{ id: 'tc_1', name: 'read_file', input: { path: 'a.txt' } }],
            usage: makeUsage({ inputTokens: 300, outputTokens: 50 }),
          });
        }
        return makeTurnResult({
          ok: false,
          stopReason: 'error',
          errorMessage: 'HTTP 502 Bad Gateway',
          usage: makeUsage({ inputTokens: 450, outputTokens: 10 }),
        });
      },
    });
    const failErr = failEvents.find((ev) => ev.type === 'run_error');
    expect(failErr?.type).toBe('run_error');
    if (failErr?.type === 'run_error') {
      expect(failErr.usage).toMatchObject({ inputTokens: 750, outputTokens: 60 });
      expect(failErr.lastTurnUsage).toMatchObject({ inputTokens: 450, outputTokens: 10 });
    }

    // 3. Abort after turn 1 completes
    const midAbort = new AbortController();
    const abortEvents: RunStreamSseEvent[] = [];
    await runAdaptiveAgentLoop({
      prompt: 'Run check',
      sessionId: 'sess-mid-abort',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace: makeWorkspace({ 'a.txt': 'ok' }),
      signal: midAbort.signal,
      onLoopEvent: (ev) => {
        abortEvents.push(ev);
        if (ev.type === 'tool_end') midAbort.abort();
      },
      streamTurn: async () => makeTurnResult({
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc_1', name: 'read_file', input: { path: 'a.txt' } }],
        usage: makeUsage({ inputTokens: 500, outputTokens: 80 }),
      }),
    });
    const abortErr = abortEvents.find((ev) => ev.type === 'run_error');
    expect(abortErr?.type).toBe('run_error');
    if (abortErr?.type === 'run_error') {
      expect(abortErr.aborted).toBe(true);
      expect(abortErr.usage).toMatchObject({ inputTokens: 500, outputTokens: 80 });
      expect(abortErr.lastTurnUsage).toMatchObject({ inputTokens: 500, outputTokens: 80 });
    }

    // 4. maxTurns exhaustion
    const maxTurnEvents: RunStreamSseEvent[] = [];
    await runAdaptiveAgentLoop({
      prompt: 'Run check',
      sessionId: 'sess-max-turns',
      model: FRONTIER_MODEL,
      decision,
      diy,
      maxTurns: 1,
      workspace: makeWorkspace({ 'a.txt': 'ok' }),
      onLoopEvent: (ev) => maxTurnEvents.push(ev),
      streamTurn: async () => makeTurnResult({
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc_1', name: 'read_file', input: { path: 'a.txt' } }],
        usage: makeUsage({ inputTokens: 620, outputTokens: 90 }),
      }),
    });
    const maxTurnErr = maxTurnEvents.find((ev) => ev.type === 'run_error');
    expect(maxTurnErr?.type).toBe('run_error');
    if (maxTurnErr?.type === 'run_error') {
      expect(maxTurnErr.usage).toMatchObject({ inputTokens: 620, outputTokens: 90 });
      expect(maxTurnErr.lastTurnUsage).toMatchObject({ inputTokens: 620, outputTokens: 90 });
    }
  });
});
