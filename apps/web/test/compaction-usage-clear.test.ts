/**
 * Osmat — Regression tests for clearing stale provider usage on compaction_done.
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { createElement, type Dispatch, type SetStateAction } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextBreakdown,
  computeContextUsageBreakdown,
} from '../src/components/ComposerContextRing';
import {
  clearSessionRunUsage,
  getSessionRunUsage,
  recordSessionRunUsage,
} from '../src/state/ephemeralStores';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import type { OsmatProductStore } from '../src/types/product';

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    streamingRun: null,
    quotes: [],
    models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', contextWindow: 200_000 }],
    selectedModelId: 'anthropic/claude-opus-4-6',
    skills: [],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
    compiledPrompt: null,
    settings: { startInstruction: '', defaultModelId: 'anthropic/claude-opus-4-6' },
    clearQuotes: () => {},
    removeQuote: () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('compaction_done cached provider usage clearing', () => {
  const touchedSessions = new Set<string>();
  const track = (sid: string) => {
    touchedSessions.add(sid);
    return sid;
  };

  afterEach(() => {
    for (const sid of touchedSessions) clearSessionRunUsage(sid);
    touchedSessions.clear();
  });

  it('clears stale provider usage on compaction_done + zero-turn run_done and hides stale rows in ContextBreakdown', () => {
    const sid = track('sess-compact-clear');
    const preEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Long history '.repeat(500), tokenEstimate: 118_000 },
    ];
    let sessions = [{
      sessionId: sid, title: 'Compact Clear', entries: [...preEntries], activeLeafId: 'u1', todos: [],
    }] as never[];
    const sessionsRef = { current: sessions };
    const setSessions: Dispatch<SetStateAction<never[]>> = (next) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };

    recordSessionRunUsage(sid, {
      turnsExecuted: 3,
      usage: { inputTokens: 120_000, outputTokens: 2_400, cacheInputTokens: 120_000, cacheReadTokens: 96_000, cacheWriteTokens: 1_200 },
      lastTurnUsage: { inputTokens: 120_000, outputTokens: 800, cacheInputTokens: 120_000, cacheReadTokens: 96_000, cacheWriteTokens: 400 },
    });

    const compiledPrompt = {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 2_000, stablePrefixHash: 'h-compact',
      cachePrefixPreserved: true, compiledAt: '2026-12-26T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    };
    const beforeStore = makeStore({ compiledPrompt, activeSession: sessions[0] as never });
    const beforeSummary = computeContextUsageBreakdown(beforeStore, '');
    const beforeHtml = renderToStaticMarkup(createElement(ContextBreakdown, { store: beforeStore, summary: beforeSummary, isEn: true }));
    expect(beforeSummary.usedTokens).toBe(120_000);
    expect(beforeHtml).toContain('Last turn · prompt');
    expect(beforeHtml).toContain('120k');

    const proc = createRunStreamEventProcessor({
      liveEntriesRef: { current: [] },
      sessionsRef: sessionsRef as never,
      streamingRunRef: { current: null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: setSessions as never,
      setStreamingRun: () => {},
      setLastRunAborted: () => {},
      setCheckpoints: () => {},
      setCompiledPrompt: () => {},
      setPendingApprovals: () => {},
      pushToast: () => {},
      getLocale: () => 'en',
    }, {
      sid, initialRunId: 'run-compact', myEpoch: 1, initialModel: 'anthropic/claude-opus-4-6', initialMode: 'pi-sovereign', initialEntries: [],
    });

    proc.handleEvent({
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'manual',
      tokensBefore: 120_000,
      tokensAfter: 12_000,
      summary: 'Compacted summary',
    });
    proc.handleEvent({
      type: 'run_done',
      sessionId: sid,
      turnsExecuted: 0,
      resolvedModel: 'anthropic/claude-opus-4-6',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    expect(getSessionRunUsage(sid)).toBeUndefined();

    const afterStore = makeStore({ compiledPrompt, activeSession: sessions[0] as never });
    const afterSummary = computeContextUsageBreakdown(afterStore, '');
    expect(afterSummary.usedTokens).toBe(12_000);

    const afterHtmlEn = renderToStaticMarkup(createElement(ContextBreakdown, { store: afterStore, summary: afterSummary, isEn: true }));
    expect(afterHtmlEn).not.toContain('Last turn · prompt');
    expect(afterHtmlEn).not.toContain('Run total · billed');
    expect(afterHtmlEn).not.toContain('Estimated context');
    expect(afterHtmlEn).not.toContain('120k');
    expect(afterHtmlEn).toContain('10k');
    expect(afterHtmlEn).toContain('2.0k');
    expect(afterHtmlEn).toContain('188k');
  });

  it('records fresh usage on compaction_done + run_done(turnsExecuted: 1) and keeps usage cleared on run_error', () => {
    const makeProc = (sid: string, runId: string) => createRunStreamEventProcessor({
      liveEntriesRef: { current: [] },
      sessionsRef: { current: [] },
      streamingRunRef: { current: null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: () => {},
      setStreamingRun: () => {},
      setLastRunAborted: () => {},
      setCheckpoints: () => {},
      setCompiledPrompt: () => {},
      setPendingApprovals: () => {},
      pushToast: () => {},
      getLocale: () => 'en',
    }, {
      sid, initialRunId: runId, myEpoch: 1, initialModel: 'anthropic/claude-opus-4-6', initialMode: 'pi-sovereign', initialEntries: [],
    });

    // 1. compaction_done followed by a real model turn records the fresh post-compaction usage
    const sidTurn = track('sess-compact-then-turn');
    recordSessionRunUsage(sidTurn, {
      turnsExecuted: 2,
      usage: { inputTokens: 120_000, outputTokens: 1_000, cacheInputTokens: 120_000, cacheReadTokens: 90_000, cacheWriteTokens: 0 },
      lastTurnUsage: { inputTokens: 120_000, outputTokens: 500, cacheInputTokens: 120_000, cacheReadTokens: 90_000, cacheWriteTokens: 0 },
    });
    const turnProc = makeProc(sidTurn, 'run-compact-turn');
    turnProc.handleEvent({
      type: 'compaction_done', sessionId: sidTurn, trigger: 'threshold',
      tokensBefore: 120_000, tokensAfter: 14_000, summary: 'Auto-compacted',
    });
    expect(getSessionRunUsage(sidTurn)).toBeUndefined();
    turnProc.handleEvent({
      type: 'run_done', sessionId: sidTurn, turnsExecuted: 1, resolvedModel: 'anthropic/claude-opus-4-6',
      usage: { inputTokens: 15_000, outputTokens: 400, cacheInputTokens: 15_000, cacheReadTokens: 10_000, cacheWriteTokens: 200 },
      lastTurnUsage: { inputTokens: 15_000, outputTokens: 400, cacheInputTokens: 15_000, cacheReadTokens: 10_000, cacheWriteTokens: 200 },
    });
    expect(getSessionRunUsage(sidTurn)).toEqual({
      totalUsage: { inputTokens: 15_000, outputTokens: 400, cacheInputTokens: 15_000, cacheReadTokens: 10_000, cacheWriteTokens: 200 },
      lastTurnUsage: { inputTokens: 15_000, outputTokens: 400, cacheInputTokens: 15_000, cacheReadTokens: 10_000, cacheWriteTokens: 200 },
      lastRunCostUsd: null,
      sessionUsage: {
        inputTokens: 15_000,
        outputTokens: 400,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 200,
        runCount: 1,
        pricedRunCount: 0,
        hasUnpricedRuns: true,
        totalCostUsd: null,
      },
    });

    // 2. compaction_done followed by run_error keeps stale usage cleared
    const sidErr = track('sess-compact-then-error');
    recordSessionRunUsage(sidErr, {
      turnsExecuted: 2,
      usage: { inputTokens: 120_000, outputTokens: 1_000, cacheInputTokens: 120_000, cacheReadTokens: 90_000, cacheWriteTokens: 0 },
      lastTurnUsage: { inputTokens: 120_000, outputTokens: 500, cacheInputTokens: 120_000, cacheReadTokens: 90_000, cacheWriteTokens: 0 },
    });
    const errProc = makeProc(sidErr, 'run-compact-err');
    errProc.handleEvent({
      type: 'compaction_done', sessionId: sidErr, trigger: 'overflow_recovery',
      tokensBefore: 120_000, tokensAfter: 16_000, summary: 'Overflow compacted',
    });
    errProc.handleEvent({
      type: 'run_error', sessionId: sidErr, turn: 1, message: 'Upstream timeout', code: 'UPSTREAM_TIMEOUT',
    });
    expect(getSessionRunUsage(sidErr)).toBeUndefined();
  });
});
