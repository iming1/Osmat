import type { ModelPricePerMillion, PersistentChatSession } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearSessionRunUsage, getSessionRunUsage } from '../src/state/ephemeralStores';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import {
  DEFAULT_PRODUCT_SETTINGS,
  streamProductRun,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { ActiveStreamingRun } from '../src/types/product';

/**
 * Regression tests for `run_error` usage normalization in `productSseClient`
 * and session usage recording in `productRunStreamProcessor`.
 * Author: Tanner
 */

const trackedSessions: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (trackedSessions.length > 0) {
    clearSessionRunUsage(trackedSessions.pop()!);
  }
});

function makeProcessorHarness(
  sessionId: string,
  resolveModelPrice?: (modelId: string) => ModelPricePerMillion | undefined,
) {
  trackedSessions.push(sessionId);
  const session: PersistentChatSession = {
    sessionId,
    title: 'Usage Accounting',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    entries: [],
    todos: [],
  };
  let streamingRun: ActiveStreamingRun | null = {
    runId: 'run-usage-1',
    sessionId,
    thinkingText: '',
    assistantText: '',
    activeTools: [],
    todos: [],
    startedAt: Date.now(),
  };
  const streamingRunRef = { current: streamingRun };
  const setStreamingRun = vi.fn(
    (next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
      streamingRun = typeof next === 'function' ? next(streamingRun) : next;
    },
  );
  const processor = createRunStreamEventProcessor(
    {
      runEpochRef: { current: 1 },
      deletedSessionIdsRef: { current: new Set<string>() },
      sessionsRef: { current: [session] },
      streamingRunRef,
      liveEntriesRef: { current: [] },
      manualAbortedRef: { current: false },
      setStreamingRun,
      setSessions: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setPendingApprovals: vi.fn(),
      setLastRunAborted: vi.fn(),
      pushToast: vi.fn(),
      ...(resolveModelPrice ? { resolveModelPrice } : {}),
    },
    {
      sid: sessionId,
      myEpoch: 1,
      initialRunId: 'run-usage-1',
      initialMode: 'pi-sovereign',
      initialModel: 'anthropic/claude-opus-4-6',
      initialEntries: [],
    },
  );
  return { processor };
}

describe('run_error usage normalization and recording', () => {
  it('normalizes usage and lastTurnUsage on SSE run_error frames and omits them when absent', async () => {
    const eventsWithUsage: NormalizedRunStreamEvent[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(
        `event: run_error\ndata: ${JSON.stringify({
          type: 'run_error',
          runId: 'run-err-1',
          sessionId: 'sess-sse-err-usage',
          turn: 2,
          message: 'Upstream 502',
          code: 'timeout_network',
          usage: { inputTokens: 1800, outputTokens: 120, totalInputTokens: 2400, cacheInputTokens: 2400, cacheReadTokens: 600 },
          lastTurnUsage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 300 },
        })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )),
    );

    await streamProductRun({
      connectionMode: 'server-hub',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run-err-1',
      sessionId: 'sess-sse-err-usage',
      prompt: 'hi',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      effort: 'medium',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      models: [],
      signal: new AbortController().signal,
      onEvent: (ev) => eventsWithUsage.push(ev),
    });

    const errEv = eventsWithUsage.find((ev) => ev.type === 'run_error');
    expect(errEv).toEqual({
      type: 'run_error',
      runId: 'run-err-1',
      sessionId: 'sess-sse-err-usage',
      turn: 2,
      message: 'Upstream 502',
      code: 'timeout_network',
      usage: {
        inputTokens: 1800,
        outputTokens: 120,
        totalInputTokens: 2400,
        cacheInputTokens: 2400,
        cacheReadTokens: 600,
        cacheWriteTokens: 0,
      },
      lastTurnUsage: {
        inputTokens: 900,
        outputTokens: 40,
        cacheInputTokens: undefined,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
      },
    });

    // When run_error has no usage payload, normalized event must omit usage and lastTurnUsage
    const eventsWithoutUsage: NormalizedRunStreamEvent[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(
        `event: run_error\ndata: ${JSON.stringify({
          type: 'run_error',
          runId: 'run-err-2',
          sessionId: 'sess-sse-err-no-usage',
          turn: 0,
          message: 'Aborted before start',
          aborted: true,
        })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )),
    );

    await streamProductRun({
      connectionMode: 'server-hub',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run-err-2',
      sessionId: 'sess-sse-err-no-usage',
      prompt: 'hi',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      effort: 'medium',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      models: [],
      signal: new AbortController().signal,
      onEvent: (ev) => eventsWithoutUsage.push(ev),
    });

    const noUsageEv = eventsWithoutUsage.find((ev) => ev.type === 'run_error');
    expect(noUsageEv?.type).toBe('run_error');
    if (noUsageEv?.type === 'run_error') {
      expect(noUsageEv.usage).toBeUndefined();
      expect(noUsageEv.lastTurnUsage).toBeUndefined();
    }
  });

  it('records session run usage on both non-aborted and aborted run_error events when usage is present', () => {
    const sidFail = 'sess-proc-fail-usage';
    const { processor: procFail } = makeProcessorHarness(sidFail);
    procFail.handleEvent({
      type: 'run_error',
      runId: 'run-1',
      sessionId: sidFail,
      turn: 2,
      message: 'Reached maxTurns (2)',
      usage: { inputTokens: 3200, outputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 0, reported: true },
      lastTurnUsage: { inputTokens: 1700, outputTokens: 210, cacheReadTokens: 800, cacheWriteTokens: 0, reported: true },
    });
    expect(getSessionRunUsage(sidFail)).toEqual({
      totalUsage: { inputTokens: 3200, outputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 0, reported: true },
      lastTurnUsage: { inputTokens: 1700, outputTokens: 210, cacheReadTokens: 800, cacheWriteTokens: 0, reported: true },
      lastRunCostUsd: null,
      sessionUsage: {
        inputTokens: 3200,
        outputTokens: 400,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        runCount: 1,
        pricedRunCount: 0,
        hasUnpricedRuns: true,
        totalCostUsd: null,
      },
    });

    const sidAbort = 'sess-proc-abort-usage';
    const { processor: procAbort } = makeProcessorHarness(sidAbort);
    procAbort.handleEvent({
      type: 'run_error',
      runId: 'run-2',
      sessionId: sidAbort,
      turn: 1,
      message: 'Aborted by user',
      aborted: true,
      usage: { inputTokens: 900, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });
    expect(getSessionRunUsage(sidAbort)).toEqual({
      totalUsage: { inputTokens: 900, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      lastTurnUsage: undefined,
      lastRunCostUsd: null,
      sessionUsage: {
        inputTokens: 900,
        outputTokens: 60,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        runCount: 1,
        pricedRunCount: 0,
        hasUnpricedRuns: true,
        totalCostUsd: null,
      },
    });

    const sidPreTurn = 'sess-proc-pre-turn-error';
    const { processor: procPre } = makeProcessorHarness(sidPreTurn);
    procPre.handleEvent({
      type: 'run_error',
      runId: 'run-3',
      sessionId: sidPreTurn,
      turn: 0,
      message: 'Aborted before turn 1',
      aborted: true,
    });
    expect(getSessionRunUsage(sidPreTurn)).toBeUndefined();
  });

  it('falls back to ctx.initialModel price on run_error when resolvedModel misses', () => {
    const sid = 'sess-proc-err-fallback-price';
    const price: ModelPricePerMillion = { input: 5, output: 25 };
    const { processor } = makeProcessorHarness(sid, (modelId) =>
      modelId === 'anthropic/claude-opus-4-6' ? price : undefined,
    );
    processor.handleEvent({
      type: 'run_start',
      runId: 'run-fallback-1',
      sessionId: sid,
      model: 'upstream-backend-target',
      mode: 'pi-sovereign',
    });
    processor.handleEvent({
      type: 'run_error',
      runId: 'run-fallback-1',
      sessionId: sid,
      turn: 1,
      message: 'Upstream 502',
      usage: { inputTokens: 10_000, totalInputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
    });

    const recorded = getSessionRunUsage(sid);
    // (10_000 * 5 + 1_000 * 25) / 1e6 = 0.075
    expect(recorded?.lastRunCostUsd).toBeCloseTo(0.075, 9);
    expect(recorded?.sessionUsage?.totalCostUsd).toBeCloseTo(0.075, 9);
    expect(recorded?.sessionUsage?.pricedRunCount).toBe(1);
    expect(recorded?.sessionUsage?.hasUnpricedRuns).toBe(false);
  });
});
