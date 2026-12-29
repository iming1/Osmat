/**
 * Regression suite for `ComposerContextRing` & `productSessionPagination` on long tail-paged
 * sessions:
 * - Case A: 180-entry tail-100 uncompacted session with heavy early tool outputs + live appended turns.
 * - Case B: `foldOnly` compaction with valid `tokensAfter` when `latestFullCompactionIdx === -1`.
 * - Case C: Full compaction whose `firstKeptEntryId` precedes `loadedOffset` (with & without `contextSummary`).
 * - Client pagination parsing, persistence, and clean fallback when `contextSummary` is absent.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompactionPayload, PersistentChatSession, SessionContextSummary, SessionTreeEntry } from '@osmat/protocol';
import { computeActiveBranchContextSummary, resolveActiveBranchContextBuckets } from '@osmat/harness';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import {
  DEFAULT_SESSION_PAGE_LIMIT,
  fetchProductSessionPage,
  useProductSessionPagination,
  type SessionPaginationState,
} from '../src/state/productSessionPagination';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
}

const hookBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = hookBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = hookBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = hookBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
  };
});

function mkEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra?: Partial<SessionTreeEntry>,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-28T00:00:00.000Z',
    kind,
    harnessMode: 'pi-sovereign',
    content,
    ...extra,
  };
}

function makeSession(sessionId: string, entries: SessionTreeEntry[], activeLeafId?: string | null): PersistentChatSession {
  return {
    sessionId,
    title: sessionId,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T01:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'claude-sonnet-4',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
    entries,
    todos: [],
  };
}

function makeStore(overrides: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    models: [{ id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic', contextWindow: 200_000 }],
    selectedModelId: 'claude-sonnet-4',
    memory: { memoryChars: 0, userChars: 0 },
    skills: [],
    compiledPrompt: null,
    activeSession: null,
    activeSessionPagination: null,
    streamingRun: null,
    quotes: [],
    attachedImages: [],
    connectionMode: 'server-hub',
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('ComposerContextRing tail-paged contextSummary & compaction regressions', () => {
  afterEach(() => {
    hookBox.current = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('Case A: matches full-session usage (~62%) on 180-entry tail-100 uncompacted sessions and tracks live appended turns', () => {
    const fullEntries: SessionTreeEntry[] = [];
    for (let i = 1; i <= 180; i += 1) {
      const id = `a-${i}`;
      const parentId = i === 1 ? null : `a-${i - 1}`;
      if (i <= 80) {
        fullEntries.push(
          i % 2 === 1
            ? mkEntry(id, parentId, 'user', `Prompt ${i}`, { tokenEstimate: 24 })
            : mkEntry(id, parentId, 'tool_result', 'heavy tool output', { toolName: 'exec_shell', tokenEstimate: 3_000 }),
        );
      } else {
        fullEntries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Light turn ${i}`, { tokenEstimate: 17 }));
      }
    }

    const fullSummary = computeContextUsageBreakdown(
      makeStore({ activeSession: makeSession('sess-a', fullEntries) }),
      '',
    );
    expect(fullSummary.usedTokens).toBe(124_060);
    expect(fullSummary.pct).toBeCloseTo(62.03, 2);

    const tailEntries = fullEntries.slice(80);
    const serverSummary = computeActiveBranchContextSummary(fullEntries);
    const pagination: SessionPaginationState = {
      totalEntries: 180,
      loadedOffset: 80,
      hasMoreOlder: true,
      loadingOlder: false,
      contextSummary: serverSummary,
    };

    const pagedSummary = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-a', tailEntries, 'a-180'),
        activeSessionPagination: pagination,
      }),
      '',
    );
    expect(pagedSummary.usedTokens).toBe(fullSummary.usedTokens);
    expect(pagedSummary.pct).toBeCloseTo(fullSummary.pct, 5);
    expect(pagedSummary.segments).toEqual(fullSummary.segments);

    // Live appended turns after snapshotLeafId add cleanly on top of server contextSummary.
    const liveTurnEntries: SessionTreeEntry[] = [
      ...tailEntries,
      mkEntry('a-181', 'a-180', 'user', 'Follow-up', { tokenEstimate: 250 }),
      mkEntry('a-182', 'a-181', 'tool_result', 'Tool output', { toolName: 'read_file', tokenEstimate: 750 }),
    ];
    const withLiveTurns = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-a', liveTurnEntries, 'a-182'),
        activeSessionPagination: pagination,
      }),
      '',
    );
    expect(withLiveTurns.usedTokens).toBe(fullSummary.usedTokens + 1_000);
    expect(withLiveTurns.segments.find((s) => s.id === 'messages')!.tokens).toBe(
      fullSummary.segments.find((s) => s.id === 'messages')!.tokens + 250,
    );
    expect(withLiveTurns.segments.find((s) => s.id === 'tools')!.tokens).toBe(
      fullSummary.segments.find((s) => s.id === 'tools')!.tokens + 750,
    );
  });

  it('Case B: honors foldOnly tokensAfter (145,000) when latestFullCompactionIdx === -1 both with and without contextSummary', () => {
    const fullCompaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Earlier compaction',
      constraints: [],
      done: ['Early'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: [],
      modifiedFiles: [],
      tokensBefore: 165_000,
      tokensAfter: 120_000,
      firstKeptEntryId: 'b-10',
    };
    const foldOnlyCompaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Fold outputs',
      constraints: [],
      done: ['Folded'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: [],
      modifiedFiles: [],
      tokensBefore: 158_000,
      tokensAfter: 145_000,
      firstKeptEntryId: 'b-10',
      foldOnly: true,
    };

    const fullEntries: SessionTreeEntry[] = [];
    for (let i = 1; i <= 180; i += 1) {
      const id = `b-${i}`;
      const parentId = i === 1 ? null : `b-${i - 1}`;
      if (i === 20) {
        fullEntries.push(mkEntry(id, parentId, 'compaction', 'Full compaction', { compaction: fullCompaction }));
      } else if (i === 170) {
        fullEntries.push(mkEntry(id, parentId, 'compaction', 'Fold checkpoint', { compaction: foldOnlyCompaction }));
      } else {
        fullEntries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Turn ${i}`, { tokenEstimate: 14 }));
      }
    }

    const fullSummary = computeContextUsageBreakdown(
      makeStore({ activeSession: makeSession('sess-b', fullEntries) }),
      '',
    );
    // 145,000 at b-170 + 10 trailing turns * 14 = 145,140
    expect(fullSummary.usedTokens).toBe(145_140);

    const tailEntries = fullEntries.slice(80);
    const serverSummary = computeActiveBranchContextSummary(fullEntries);

    // 1. With server contextSummary on tail-100 slice
    const withServerSummary = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-b', tailEntries, 'b-180'),
        activeSessionPagination: {
          totalEntries: 180,
          loadedOffset: 80,
          hasMoreOlder: true,
          loadingOlder: false,
          contextSummary: serverSummary,
        },
      }),
      '',
    );
    expect(withServerSummary.usedTokens).toBe(145_140);
    expect(withServerSummary.pct).toBeCloseTo(fullSummary.pct, 5);

    // 2. Without server contextSummary (older server fallback): foldOnly tokensAfter is STILL honored!
    const withoutServerSummary = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-b', tailEntries, 'b-180'),
        activeSessionPagination: {
          totalEntries: 180,
          loadedOffset: 80,
          hasMoreOlder: true,
          loadingOlder: false,
        },
      }),
      '',
    );
    expect(withoutServerSummary.usedTokens).toBe(145_140);
    expect(withoutServerSummary.pct).toBeCloseTo(fullSummary.pct, 5);
  });

  it('Case C: accounts for pre-window firstKeptEntryId with contextSummary and preserves loaded pre-compaction entries when absent', () => {
    const legacyCompaction: CompactionPayload = {
      trigger: 'threshold',
      goal: 'Keep recent context',
      constraints: [],
      done: ['Phase 1'],
      inProgress: [],
      keyDecisions: [],
      nextSteps: [],
      readFiles: [],
      modifiedFiles: [],
      tokensBefore: 140_000,
      tokensAfter: 0,
      firstKeptEntryId: 'c-50',
    };

    const fullEntries: SessionTreeEntry[] = [];
    for (let i = 1; i <= 180; i += 1) {
      const id = `c-${i}`;
      const parentId = i === 1 ? null : `c-${i - 1}`;
      if (i === 180) {
        fullEntries.push(mkEntry(id, parentId, 'compaction', 'Compaction summary', { compaction: legacyCompaction, tokenEstimate: 75 }));
      } else if (i >= 50 && i < 180) {
        fullEntries.push(
          i % 2 === 0
            ? mkEntry(id, parentId, 'tool_result', 'kept tool', { toolName: 'exec_shell', tokenEstimate: 700 })
            : mkEntry(id, parentId, 'user', `Kept message ${i}`, { tokenEstimate: 205 }),
        );
      } else {
        fullEntries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Old turn ${i}`, { tokenEstimate: 20 }));
      }
    }

    const fullSummary = computeContextUsageBreakdown(
      makeStore({ activeSession: makeSession('sess-c', fullEntries) }),
      '',
    );
    // 1400 system + 75 summary + 65 * 700 tools + 65 * 205 messages = 60,300
    expect(fullSummary.usedTokens).toBe(60_300);
    expect(fullSummary.pct).toBeCloseTo(30.15, 2);

    const tailEntries = fullEntries.slice(80);
    const serverSummary = computeActiveBranchContextSummary(fullEntries);

    // 1. With server contextSummary: matches full session exactly.
    const withServerSummary = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-c', tailEntries, 'c-180'),
        activeSessionPagination: {
          totalEntries: 180,
          loadedOffset: 80,
          hasMoreOlder: true,
          loadingOlder: false,
          contextSummary: serverSummary,
        },
      }),
      '',
    );
    expect(withServerSummary.usedTokens).toBe(fullSummary.usedTokens);
    expect(withServerSummary.pct).toBeCloseTo(fullSummary.pct, 5);

    // 2. Without server contextSummary: does NOT drop loaded pre-compaction entries [c-81..c-179].
    const withoutServerSummary = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-c', tailEntries, 'c-180'),
        activeSessionPagination: {
          totalEntries: 180,
          loadedOffset: 80,
          hasMoreOlder: true,
          loadingOlder: false,
        },
      }),
      '',
    );
    // Loaded kept entries alone are 49 * 700 + 50 * 205 = 44,550 + 1,400 + 75 = 46,025 (far above the old 1,475 bug)
    expect(withoutServerSummary.usedTokens).toBe(46_025);
    expect(withoutServerSummary.pct).toBeGreaterThan(20);
  });

  it('parses and stores contextSummary in productSessionPagination and falls back cleanly when omitted', async () => {
    vi.stubGlobal('fetch', async () => Response.json({
      ok: true,
      sessions: [],
      memory: {},
      skills: [],
      settings: {},
    }));
    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('server-hub');

    const summary: SessionContextSummary = {
      entryCount: 180,
      snapshotLeafId: 'e-180',
      messagesTokens: 2_660,
      toolsTokens: 120_000,
    };
    const tailSlice = Array.from({ length: 100 }, (_, idx) =>
      mkEntry(`e-${idx + 81}`, `e-${idx + 80}`, idx % 2 === 0 ? 'user' : 'assistant', `Turn ${idx + 81}`, { tokenEstimate: 15 }),
    );
    const olderSlice = Array.from({ length: 80 }, (_, idx) =>
      mkEntry(`e-${idx + 1}`, idx === 0 ? null : `e-${idx}`, idx % 2 === 0 ? 'user' : 'assistant', `Turn ${idx + 1}`, { tokenEstimate: 15 }),
    );

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://127.0.0.1:4390');
      if (url.searchParams.get('tail') === '1') {
        return Response.json({
          ok: true,
          session: makeSession('sess-pag', tailSlice, 'e-180'),
          totalEntries: 180,
          offset: 80,
          limit: DEFAULT_SESSION_PAGE_LIMIT,
          hasMore: true,
          contextSummary: summary,
        });
      }
      return Response.json({
        ok: true,
        session: makeSession('sess-pag', olderSlice, 'e-180'),
        totalEntries: 180,
        offset: 0,
        limit: 80,
        hasMore: false,
      });
    }));

    // Direct fetchProductSessionPage returns parsed contextSummary
    const fetched = await fetchProductSessionPage('sess-pag', { branch: 'active', tail: true, limit: 100 });
    expect(fetched?.contextSummary).toEqual(summary);

    // Hook stores contextSummary on tail load and clears it once all older entries are loaded
    let sessions: PersistentChatSession[] = [makeSession('sess-pag', [], 'e-180')];
    const sessionsRef = { current: sessions };
    const setSessions = (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    };
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
    hookBox.current = harness;
    const render = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      return useProductSessionPagination({
        sessionsRef,
        setSessions,
        activeSessionIdRef: { current: 'sess-pag' },
        selectSessionSeqRef: { current: 0 },
        gatewayScopeSeqRef: { current: 0 },
        deletedSessionIdsRef: { current: new Set<string>() },
        streamingRunRef: { current: null as ActiveStreamingRun | null },
        getLiveEntries: () => [],
        setHistory: vi.fn(),
      });
    };

    await render().loadHistory('sess-pag');
    expect(render().paginationBySession['sess-pag']?.contextSummary).toEqual(summary);

    await render().loadOlderHistory('sess-pag');
    expect(render().paginationBySession['sess-pag']?.hasMoreOlder).toBe(false);
    expect(render().paginationBySession['sess-pag']?.contextSummary).toBeUndefined();

    // Older server omitting contextSummary (or sending malformed object) produces undefined, never fabricated defaults
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ok: true,
      session: makeSession('sess-legacy', tailSlice, 'e-180'),
      totalEntries: 180,
      offset: 80,
      limit: 100,
      hasMore: true,
      contextSummary: { entryCount: 'bad' },
    })));
    const legacy = await fetchProductSessionPage('sess-legacy', { branch: 'active', tail: true, limit: 100 });
    expect(legacy?.contextSummary).toBeUndefined();
  });

  it('matches full-session totals when the same entry is edited both before and after snapshotLeafId', () => {
    const prompt = { compiledTotal: 0, systemPromptTokens: 0, effectiveMemoryTokens: 0 };

    // 1. Exact P2 repro: old user (100) + target user (100), folded before snapshot (saved 80 -> base 120),
    //    then omitted after snapshot -> must be 100 (not 20).
    const baseEntries: SessionTreeEntry[] = [
      mkEntry('u-old', null, 'user', 'Old prompt', { tokenEstimate: 100 }),
      mkEntry('u-target', 'u-old', 'user', 'Target prompt', { tokenEstimate: 100 }),
      mkEntry('edit-1', 'u-target', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-target', action: 'fold', savedTokens: 80 },
      }),
    ];
    const snapshotSummary = computeActiveBranchContextSummary(baseEntries);
    expect(snapshotSummary).toEqual({
      entryCount: 3,
      snapshotLeafId: 'edit-1',
      messagesTokens: 120,
      toolsTokens: 0,
    });

    const fullAfterOmit: SessionTreeEntry[] = [
      ...baseEntries,
      mkEntry('edit-2', 'edit-1', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-target', action: 'omit', savedTokens: 100 },
      }),
    ];
    const pagedAfterOmit = fullAfterOmit.slice(1); // u-old precedes loaded tail window

    const fullBuckets = resolveActiveBranchContextBuckets(fullAfterOmit, prompt);
    const pagedBuckets = resolveActiveBranchContextBuckets(pagedAfterOmit, prompt, {
      hasMoreOlder: true,
      contextSummary: snapshotSummary,
    });
    expect(fullBuckets.messagesTokens).toBe(100);
    expect(pagedBuckets).toEqual(fullBuckets);

    const fullRing = computeContextUsageBreakdown(
      makeStore({ activeSession: makeSession('sess-double-edit', fullAfterOmit, 'edit-2') }),
      '',
    );
    const pagedRing = computeContextUsageBreakdown(
      makeStore({
        activeSession: makeSession('sess-double-edit', pagedAfterOmit, 'edit-2'),
        activeSessionPagination: {
          totalEntries: 3,
          loadedOffset: 1,
          hasMoreOlder: true,
          loadingOlder: false,
          contextSummary: snapshotSummary,
        },
      }),
      '',
    );
    expect(pagedRing.usedTokens).toBe(fullRing.usedTokens);
    expect(pagedRing.segments).toEqual(fullRing.segments);

    // 2. Tool result folded -> omitted, folded -> deeper fold, and omitted -> folded across snapshot boundary.
    const scenarios: Array<{
      firstEdit: NonNullable<SessionTreeEntry['contextEdit']>;
      secondEdit: NonNullable<SessionTreeEntry['contextEdit']>;
    }> = [
      {
        firstEdit: { targetEntryId: 't-target', action: 'fold', savedTokens: 600 },
        secondEdit: { targetEntryId: 't-target', action: 'omit', savedTokens: 1_000 },
      },
      {
        firstEdit: { targetEntryId: 't-target', action: 'fold', savedTokens: 200 },
        secondEdit: { targetEntryId: 't-target', action: 'fold', savedTokens: 700 },
      },
      {
        firstEdit: { targetEntryId: 't-target', action: 'omit', savedTokens: 1_000 },
        secondEdit: { targetEntryId: 't-target', action: 'fold', foldedSummary: 'short summary', savedTokens: 900 },
      },
    ];

    for (const { firstEdit, secondEdit } of scenarios) {
      const snapEntries: SessionTreeEntry[] = [
        mkEntry('t-old', null, 'tool_result', 'old tool output', { toolName: 'exec_shell', tokenEstimate: 500 }),
        mkEntry('t-target', 't-old', 'tool_result', 'target tool output', { toolName: 'exec_shell', tokenEstimate: 1_000 }),
        mkEntry('e-snap', 't-target', 'context_edit', '', { contextEdit: firstEdit }),
      ];
      const summaryAtSnap = computeActiveBranchContextSummary(snapEntries);
      const fullEntries: SessionTreeEntry[] = [
        ...snapEntries,
        mkEntry('e-post', 'e-snap', 'context_edit', '', { contextEdit: secondEdit }),
      ];
      const pagedEntries = fullEntries.slice(1);
      expect(
        resolveActiveBranchContextBuckets(pagedEntries, prompt, {
          hasMoreOlder: true,
          contextSummary: summaryAtSnap,
        }),
      ).toEqual(resolveActiveBranchContextBuckets(fullEntries, prompt));
    }
  });

  it('updates paged summary when trailing context_edit targets an unloaded historical entry without double-counting trailing entries', () => {
    const prompt = { compiledTotal: 0, systemPromptTokens: 0, effectiveMemoryTokens: 0 };

    // 1. Unloaded historical user entry edited once after snapshot (fold & omit).
    const baseUserEntries: SessionTreeEntry[] = [
      mkEntry('u-old', null, 'user', 'Unloaded historical prompt', { tokenEstimate: 100 }),
      mkEntry('u-loaded', 'u-old', 'user', 'Loaded tail prompt', { tokenEstimate: 50 }),
    ];
    const userSnapSummary = computeActiveBranchContextSummary(baseUserEntries);
    const fullUserFold: SessionTreeEntry[] = [
      ...baseUserEntries,
      mkEntry('e-fold-old', 'u-loaded', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-old', action: 'fold', savedTokens: 80 },
      }),
    ];
    expect(
      resolveActiveBranchContextBuckets(fullUserFold.slice(1), prompt, {
        hasMoreOlder: true,
        contextSummary: userSnapSummary,
      }),
    ).toEqual(resolveActiveBranchContextBuckets(fullUserFold, prompt));

    const fullUserOmit: SessionTreeEntry[] = [
      ...baseUserEntries,
      mkEntry('e-omit-old', 'u-loaded', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-old', action: 'omit', savedTokens: 100 },
      }),
    ];
    expect(
      resolveActiveBranchContextBuckets(fullUserOmit.slice(1), prompt, {
        hasMoreOlder: true,
        contextSummary: userSnapSummary,
      }),
    ).toEqual(resolveActiveBranchContextBuckets(fullUserOmit, prompt));

    // 2. Unloaded historical tool_result folded before snapshot (inside loaded window) then omitted after snapshot.
    const baseToolEntries: SessionTreeEntry[] = [
      mkEntry('t-old', null, 'tool_result', 'Heavy unloaded tool output', { toolName: 'exec_shell', tokenEstimate: 1_000 }),
      mkEntry('u-tail', 't-old', 'user', 'Loaded prompt', { tokenEstimate: 50 }),
      mkEntry('e-pre', 'u-tail', 'context_edit', '', {
        contextEdit: { targetEntryId: 't-old', action: 'fold', savedTokens: 600 },
      }),
    ];
    const toolSnapSummary = computeActiveBranchContextSummary(baseToolEntries);
    const fullToolOmit: SessionTreeEntry[] = [
      ...baseToolEntries,
      mkEntry('e-post', 'e-pre', 'context_edit', '', {
        contextEdit: { targetEntryId: 't-old', action: 'omit', savedTokens: 1_000 },
      }),
    ];
    expect(
      resolveActiveBranchContextBuckets(fullToolOmit.slice(1), prompt, {
        hasMoreOlder: true,
        contextSummary: toolSnapSummary,
      }),
    ).toEqual(resolveActiveBranchContextBuckets(fullToolOmit, prompt));

    // 3. Unloaded historical entry omitted before snapshot (inside loaded window) then switched to fold after snapshot.
    const baseOmitEntries: SessionTreeEntry[] = [
      mkEntry('u-old-2', null, 'user', 'Unloaded prompt', { tokenEstimate: 100 }),
      mkEntry('u-tail-2', 'u-old-2', 'user', 'Loaded prompt', { tokenEstimate: 50 }),
      mkEntry('e-pre-omit', 'u-tail-2', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-old-2', action: 'omit', savedTokens: 100 },
      }),
    ];
    const omitSnapSummary = computeActiveBranchContextSummary(baseOmitEntries);
    const fullOmitToFold: SessionTreeEntry[] = [
      ...baseOmitEntries,
      mkEntry('e-post-fold', 'e-pre-omit', 'context_edit', '', {
        contextEdit: { targetEntryId: 'u-old-2', action: 'fold', savedTokens: 80 },
      }),
    ];
    expect(
      resolveActiveBranchContextBuckets(fullOmitToFold.slice(1), prompt, {
        hasMoreOlder: true,
        contextSummary: omitSnapSummary,
      }),
    ).toEqual(resolveActiveBranchContextBuckets(fullOmitToFold, prompt));

    // 4. Newly appended trailing entry edited in trailing must NOT be subtracted from base buckets.
    const fullTrailingEdit: SessionTreeEntry[] = [
      ...baseUserEntries,
      mkEntry('t-new', 'u-loaded', 'tool_result', 'New tool output', { toolName: 'read_file', tokenEstimate: 500 }),
      mkEntry('e-new-omit', 't-new', 'context_edit', '', {
        contextEdit: { targetEntryId: 't-new', action: 'omit', savedTokens: 500 },
      }),
    ];
    expect(
      resolveActiveBranchContextBuckets(fullTrailingEdit.slice(1), prompt, {
        hasMoreOlder: true,
        contextSummary: userSnapSummary,
      }),
    ).toEqual(resolveActiveBranchContextBuckets(fullTrailingEdit, prompt));
  });
});
