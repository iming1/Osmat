/**
 * Osmat — Regression tests for:
 * 1. Same-millisecond `compaction_done` monotonic sequence & `ComposerContextRing` accuracy
 * 2. `useTurnRestoreActions` clearing `sessionRunUsage` and refreshing `compiledPrompt`
 * 3. `CheckpointsModal` per-session streaming guard & `activeCount === 0` restore enablement
 * Author: Tanner
 */
import type {
  CompiledSystemPrompt,
  FileCheckpointRecord,
  PersistentChatSession,
  SessionTreeEntry,
  TurnRestoreResponse,
} from '@osmat/protocol';
import { createElement, type Dispatch, type SetStateAction } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import { ContextBreakdown, computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import {
  buildLiveCompactionEntries,
  clearSessionRunUsage,
  getSessionRunUsage,
  recordSessionRunUsage,
} from '../src/state/ephemeralStores';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { useTurnRestoreActions } from '../src/state/turnRestoreApi';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

const origFetch = globalThis.fetch;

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

function makeCompiledPrompt(totalTokens: number): CompiledSystemPrompt {
  return {
    layers: [],
    combinedText: '',
    systemBlocks: [],
    totalTokens,
    stablePrefixHash: `hash-${totalTokens}`,
    cachePrefixPreserved: true,
    compiledAt: '2026-12-27T00:00:00Z',
    activeSkillIds: [],
    activeToolNames: [],
  };
}

function makeSession(sessionId: string, entries: SessionTreeEntry[], activeLeafId: string | null): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    agentId: 'osmat',
    strengthProfile: 'strong-pi',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    entries,
    activeLeafId,
    todos: [],
  };
}

function collectButtons(html: string): Array<{ disabled: boolean; label: string }> {
  const matches = html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g);
  const out: Array<{ disabled: boolean; label: string }> = [];
  for (const m of matches) {
    const attrs = m[1] ?? '';
    const text = (m[2] ?? '').replace(/<[^>]+>/g, '').trim();
    out.push({ disabled: /\bdisabled(?:=|(?=\s|$))/.test(attrs), label: text });
  }
  return out;
}

describe('monotonic compaction sequence, turn restore store sync, and CheckpointsModal per-session streaming', () => {
  const touchedSessions = new Set<string>();
  const track = (sid: string) => {
    touchedSessions.add(sid);
    return sid;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    for (const sid of touchedSessions) clearSessionRunUsage(sid);
    touchedSessions.clear();
  });

  it('preserves backward-compatible IDs when seq is omitted and appends seq when provided', () => {
    const legacy = buildLiveCompactionEntries({
      runId: 'run-1',
      parentId: 'u1',
      harnessMode: 'pi-sovereign',
      trigger: 'manual',
      tokensBefore: 50_000,
      tokensAfter: 12_000,
      summary: 'legacy',
      edits: [{ targetEntryId: 't1', action: 'fold', savedTokens: 500 }],
      nowMs: 1_700_000_000_000,
    });
    expect(legacy.map((e) => e.id)).toEqual([
      'run-1_edit_1700000000000_0',
      'run-1_compact_1700000000000',
    ]);

    const sequenced = buildLiveCompactionEntries({
      runId: 'run-1',
      parentId: 'u1',
      harnessMode: 'pi-sovereign',
      trigger: 'manual',
      tokensBefore: 50_000,
      tokensAfter: 12_000,
      summary: 'sequenced',
      edits: [{ targetEntryId: 't1', action: 'fold', savedTokens: 500 }],
      nowMs: 1_700_000_000_000,
      seq: 2,
    });
    expect(sequenced.map((e) => e.id)).toEqual([
      'run-1_edit_1700000000000_2_0',
      'run-1_compact_1700000000000_2',
    ]);
  });

  it('ingests two same-millisecond compaction_done events with unique IDs and updates ComposerContextRing', () => {
    const sid = track('sess-same-ms-compact');
    vi.spyOn(Date, 'now').mockReturnValue(1_766_800_000_123);

    const initialEntry: SessionTreeEntry = {
      id: 'u1',
      parentId: null,
      timestamp: '2026-12-27T00:00:00Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Long conversation context',
      tokenEstimate: 120_000,
    };
    let sessions: PersistentChatSession[] = [makeSession(sid, [initialEntry], 'u1')];
    const sessionsRef = { current: sessions };
    const setSessions: Dispatch<SetStateAction<PersistentChatSession[]>> = (next) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };

    const proc = createRunStreamEventProcessor({
      liveEntriesRef: { current: [] },
      sessionsRef,
      streamingRunRef: { current: null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions,
      setStreamingRun: () => {},
      setLastRunAborted: () => {},
      setCheckpoints: () => {},
      setCompiledPrompt: () => {},
      setPendingApprovals: () => {},
      pushToast: () => {},
      getLocale: () => 'en',
    }, {
      sid,
      initialRunId: 'run-burst',
      myEpoch: 1,
      initialModel: 'anthropic/claude-opus-4-6',
      initialMode: 'pi-sovereign',
      initialEntries: [],
    });

    proc.handleEvent({
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'threshold',
      tokensBefore: 120_000,
      tokensAfter: 82_000,
      summary: 'Fold-only pass',
      compaction: {
        trigger: 'threshold',
        foldOnly: true,
        goal: '',
        constraints: [],
        done: [],
        inProgress: [],
        keyDecisions: [],
        nextSteps: [],
        readFiles: [],
        modifiedFiles: [],
        tokensBefore: 120_000,
        tokensAfter: 82_000,
        firstKeptEntryId: null,
      },
      edits: [{ targetEntryId: 'u1', action: 'fold', savedTokens: 38_000 }],
    });

    proc.handleEvent({
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'threshold',
      tokensBefore: 82_000,
      tokensAfter: 18_000,
      summary: 'Full compaction pass',
      edits: [{ targetEntryId: 'u1', action: 'omit', savedTokens: 64_000 }],
    });

    const compactionEntries = sessions[0]!.entries.filter((e) => e.kind === 'compaction');
    const editEntries = sessions[0]!.entries.filter((e) => e.kind === 'context_edit');
    expect(compactionEntries).toHaveLength(2);
    expect(editEntries).toHaveLength(2);
    expect(compactionEntries.map((e) => e.id)).toEqual([
      'run-burst_compact_1766800000123_1',
      'run-burst_compact_1766800000123_2',
    ]);
    expect(editEntries.map((e) => e.id)).toEqual([
      'run-burst_edit_1766800000123_1_0',
      'run-burst_edit_1766800000123_2_0',
    ]);

    const ringSummary = computeContextUsageBreakdown(
      makeStore({ compiledPrompt: makeCompiledPrompt(2_000), activeSession: sessions[0] }),
      '',
    );
    expect(ringSummary.usedTokens).toBe(18_000);

    // resyncFromSnapshot must advance compactionSeq past existing IDs to avoid collisions
    proc.resyncFromSnapshot(sessions[0]!);
    proc.handleEvent({
      type: 'compaction_done',
      sessionId: sid,
      trigger: 'manual',
      tokensBefore: 18_000,
      tokensAfter: 10_000,
      summary: 'Post-resync compaction',
    });
    expect(sessions[0]!.entries.filter((e) => e.kind === 'compaction').map((e) => e.id)).toEqual([
      'run-burst_compact_1766800000123_1',
      'run-burst_compact_1766800000123_2',
      'run-burst_compact_1766800000123_3',
    ]);
  });

  it('clears sessionRunUsage and refreshes compiledPrompt on restoreTurn when conversation leaf changes', async () => {
    const sid = track('sess-restore-sync');
    globalThis.fetch = vi.fn(async () =>
      Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }),
    ) as typeof fetch;
    await fetchProductBootstrap();

    const turn1User: SessionTreeEntry = {
      id: 'turn_1',
      parentId: null,
      timestamp: '2026-12-27T00:00:00Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'First turn',
      tokenEstimate: 1_500,
    };
    const turn2User: SessionTreeEntry = {
      id: 'turn_2',
      parentId: 'turn_1',
      timestamp: '2026-12-27T00:01:00Z',
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Huge future turn',
      tokenEstimate: 50_000,
    };

    let sessions: PersistentChatSession[] = [makeSession(sid, [turn1User, turn2User], 'turn_2')];
    let compiledPrompt: CompiledSystemPrompt | null = makeCompiledPrompt(4_200);
    const compiledHistory: Array<CompiledSystemPrompt | null> = [];
    const refreshCalls: Array<{ invalidate?: boolean; overrideLeafId?: string | null }> = [];
    const activeSessionIdRef = { current: sid };
    const refreshCompiledPromptRef = {
      current: async (invalidate?: boolean, overrideLeafId?: string | null) => {
        refreshCalls.push({ invalidate, overrideLeafId });
        compiledPrompt = makeCompiledPrompt(2_100);
      },
    };

    recordSessionRunUsage(sid, {
      turnsExecuted: 2,
      usage: { inputTokens: 65_000, outputTokens: 1_200, cacheInputTokens: 65_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      lastTurnUsage: { inputTokens: 65_000, outputTokens: 600, cacheInputTokens: 65_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const beforeStore = makeStore({ compiledPrompt, activeSession: sessions[0] });
    const beforeRing = computeContextUsageBreakdown(beforeStore, '');
    const beforeHtml = renderToStaticMarkup(createElement(ContextBreakdown, { store: beforeStore, summary: beforeRing, isEn: true }));
    expect(beforeRing.usedTokens).toBe(55_700);
    expect(beforeHtml).toContain('Last turn · prompt');
    expect(beforeHtml).toContain('65k');

    globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { mode: 'both' | 'files' | 'conversation' };
      const nextSession = body.mode === 'files'
        ? sessions[0]!
        : { ...sessions[0]!, activeLeafId: 'turn_1' };
      const response: TurnRestoreResponse = {
        ok: true,
        preview: false,
        mode: body.mode,
        sessionId: sid,
        turnId: 'turn_1',
        targetLeafId: nextSession.activeLeafId ?? null,
        affectedFiles: [],
        checkpointIds: [],
        conflicts: [],
        rolledBackIds: [],
        session: nextSession,
      };
      return Response.json(response);
    }) as typeof fetch;

    const { restoreTurn } = useTurnRestoreActions({
      gatewayScopeSeqRef: { current: 1 },
      streamingRunRef: { current: null },
      activeSessionIdRef,
      setSessions: (next) => {
        sessions = typeof next === 'function' ? next(sessions) : next;
      },
      setCheckpoints: () => {},
      setCompiledPrompt: (next) => {
        compiledPrompt = typeof next === 'function' ? next(compiledPrompt) : next;
        compiledHistory.push(compiledPrompt);
      },
      refreshCompiledPromptRef,
      pushToast: () => {},
    });

    // mode: 'files' must NOT clear usage or compiledPrompt
    await restoreTurn(sid, 'turn_1', 'files');
    expect(getSessionRunUsage(sid)).toBeDefined();
    expect(compiledHistory).toHaveLength(0);
    expect(refreshCalls).toHaveLength(0);

    // mode: 'conversation' must clear usage, reset compiledPrompt, and refresh with res.session.activeLeafId
    await restoreTurn(sid, 'turn_1', 'conversation');
    await Promise.resolve();
    expect(getSessionRunUsage(sid)).toBeUndefined();
    expect(compiledHistory[0]).toBeNull();
    expect(refreshCalls).toEqual([{ invalidate: false, overrideLeafId: 'turn_1' }]);

    const afterStore = makeStore({ compiledPrompt, activeSession: sessions[0] });
    const afterRing = computeContextUsageBreakdown(afterStore, '');
    const afterHtml = renderToStaticMarkup(createElement(ContextBreakdown, { store: afterStore, summary: afterRing, isEn: true }));
    // 2_100 compiled prompt + 1_500 turn_1 tokenEstimate
    expect(afterRing.usedTokens).toBe(3_600);
    expect(afterHtml).not.toContain('Last turn · prompt');
    expect(afterHtml).not.toContain('65k');

    // Restoring a non-active session clears its usage without clearing the active session's compiledPrompt
    recordSessionRunUsage(sid, {
      turnsExecuted: 1,
      usage: { inputTokens: 30_000, outputTokens: 500, cacheInputTokens: 30_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      lastTurnUsage: { inputTokens: 30_000, outputTokens: 500, cacheInputTokens: 30_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    activeSessionIdRef.current = 'other-session';
    await restoreTurn(sid, 'turn_1', 'both');
    expect(getSessionRunUsage(sid)).toBeUndefined();
    expect(compiledHistory).toHaveLength(1);
    expect(refreshCalls).toHaveLength(1);
  });

  it('enables Restore turn in CheckpointsModal when activeCount === 0 or another session is streaming, and disables when the same session is streaming', () => {
    const sessA = makeSession('sess-a', [
      { id: 'turn_a1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn A1' },
    ], 'turn_a1');
    const sessB = makeSession('sess-b', [
      { id: 'turn_b1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn B1' },
    ], 'turn_b1');

    const checkpoints: FileCheckpointRecord[] = [
      {
        checkpointId: 'cp-a-rolled',
        sessionId: 'sess-a',
        turnId: 'turn_a1',
        entryId: 'tc_a1',
        filePath: 'src/a.ts',
        existedBefore: true,
        existsAfter: true,
        beforeContent: '',
        afterContent: '',
        additions: 1,
        deletions: 1,
        diffPatch: '',
        createdAt: '2026-12-27T00:00:01Z',
        rolledBack: true,
      },
    ];

    const renderModal = (streamingRun: ActiveStreamingRun | null): string =>
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: 'en',
          setLocale: () => {},
          children: createElement(CheckpointsModal, {
            store: makeStore({
              checkpointsModalOpen: true,
              setCheckpointsModalOpen: vi.fn(),
              activeSession: sessA,
              sessions: [sessA, sessB],
              checkpoints,
              rollbackCheckpoint: vi.fn(),
              previewTurnRestore: vi.fn(),
              restoreTurn: vi.fn(),
              connectionMode: 'server-hub',
              streamingRun,
            }),
          }),
        }),
      );

    // 1. activeCount === 0 and no streaming run -> Restore turn must be enabled
    const idleHtml = renderModal(null);
    const idleRestoreBtn = collectButtons(idleHtml).find((b) => b.label === 'Restore turn');
    expect(idleRestoreBtn).toBeDefined();
    expect(idleRestoreBtn?.disabled).toBe(false);

    // 2. Different session (sess-b) is streaming -> sess-a Restore turn must stay enabled
    const otherStreamingHtml = renderModal({
      runId: 'run-b',
      sessionId: 'sess-b',
      startedAt: '2026-12-27T00:00:02Z',
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    });
    const otherStreamingBtn = collectButtons(otherStreamingHtml).find((b) => b.label === 'Restore turn');
    expect(otherStreamingBtn?.disabled).toBe(false);

    // 3. Same session (sess-a) is streaming -> sess-a Restore turn must be disabled
    const sameStreamingHtml = renderModal({
      runId: 'run-a',
      sessionId: 'sess-a',
      startedAt: '2026-12-27T00:00:02Z',
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    });
    const sameStreamingBtn = collectButtons(sameStreamingHtml).find((b) => b.label === 'Restore turn');
    expect(sameStreamingBtn?.disabled).toBe(true);
  });
});
