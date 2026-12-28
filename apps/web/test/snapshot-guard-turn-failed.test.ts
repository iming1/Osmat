/**
 * Regression tests for unblocking snapshots after immediate `turn/failed`
 * events when history advances, while continuing to reject stale snapshots.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import {
  mergeHistoryWithLiveEvents,
  mergeStreamFrames,
  reconcileHistoryRefresh,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';
import {
  confirmedMessageIndex,
  missingStreamContent,
} from '../src/state/agentHubSnapshotGuard';

type HistoryReadResult = NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;

const RUNNER_ID = 'desk-1';
const HUB_SESSION_ID = 'hub-turn-failed';

function makeSnapshot(
  cursor: number,
  items: Array<Record<string, unknown>>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_SESSION_ID,
        raw: { params: { items } },
      },
    },
  };
}

function makeEvent(
  cursor: number,
  kind: string,
  params: Record<string, unknown>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: HUB_SESSION_ID,
        raw: { params },
      },
    },
  };
}

function makeCached(
  events: RemoteEventEnvelope[],
  cursor: number,
  direct = false,
): CachedRemoteSessionEntry {
  return {
    events,
    direct,
    cursor,
    commands: [],
    fetchedAt: 1_000,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  direct = false,
): HistoryReadResult {
  return {
    detail: {
      provider: 'codex',
      cursor,
      replay_epoch: 'epoch-1',
      commands: [],
      resume: { transcript: cursor, approvals: null },
      binding: null,
    },
    events,
    truncatedReset: false,
    direct,
    reconcile: false,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

const BASE_ITEMS = [
  { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'First prompt' },
  { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'First answer', phase: 'final_answer' },
];

const ADVANCED_ITEMS = [
  ...BASE_ITEMS,
  { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Retry prompt' },
  { kind: 'message', role: 'assistant', id: 'a3', turn_id: 't3', text: 'Retry answer', phase: 'final_answer' },
];

describe('agentHubSnapshotGuard turn/failed recovery', () => {
  it('rejects stale identical snapshots after immediate turn/failed and accepts newer advanced snapshots across SSE, background, and forceFull refreshes', () => {
    const base = makeSnapshot(10, BASE_ITEMS);
    const turnStarted = makeEvent(11, 'turn/started', { turn: { id: 't2' } });
    const turnFailed = makeEvent(12, 'turn/failed', {
      turnId: 't2',
      error: { message: 'rate_limit_exceeded' },
    });
    const cached = makeCached([base], 10);
    const live = mergeStreamFrames(cached, cached.events, [turnStarted, turnFailed]);

    // 1. Stale identical snapshot must be rejected to preserve the visible error banner
    const staleIdentical = makeSnapshot(13, structuredClone(BASE_ITEMS));
    expect(missingStreamContent(live, staleIdentical)).toBe(true);
    expect(mergeStreamFrames(cached, live, [staleIdentical])).toEqual(live);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleIdentical], 13), cached, live)).toBeNull();
    expect(
      reconcileHistoryRefresh({
        result: makeHistoryResult([staleIdentical], 13),
        cachedHit: cached,
        liveEvents: live,
        isBackground: true,
        currentSession: undefined as RemoteSessionInfo | undefined,
        detailRequestedAt: 2_000,
        runnerId: RUNNER_ID,
      }).nextEvents,
    ).toBeNull();

    // 2. Shorter regressive prefix snapshot must also be rejected
    const stalePrefix = makeSnapshot(13, [BASE_ITEMS[0]!]);
    expect(missingStreamContent(live, stalePrefix)).toBe(true);

    // 3. Gateway-trimmed tool snapshot of the same prior turn must also be rejected
    const withToolBefore = [
      ...BASE_ITEMS,
      { kind: 'tool', id: 'tool-1', turn_id: 't1', command: 'ls', status: 'completed', output: 'full output' },
    ];
    const withToolLive = mergeStreamFrames(
      makeCached([makeSnapshot(10, withToolBefore)], 10),
      [makeSnapshot(10, withToolBefore)],
      [turnStarted, turnFailed],
    );
    const trimmedSameTurn = makeSnapshot(13, [
      ...BASE_ITEMS,
      { kind: 'tool', id: 'tool-1', turn_id: 't1', command: 'ls', status: 'completed', output: '' },
    ]);
    expect(missingStreamContent(withToolLive, trimmedSameTurn)).toBe(true);

    // 4. Newer advanced snapshot (new turn t3) must be accepted across all paths
    const advanced = makeSnapshot(20, ADVANCED_ITEMS);
    expect(missingStreamContent(live, advanced)).toBe(false);

    // SSE snapshot path
    const sseMerged = mergeStreamFrames(cached, live, [advanced]);
    expect(sseMerged.at(-1)).toEqual(advanced);
    const folded = foldRemoteEvents(sseMerged, HUB_SESSION_ID).items;
    expect(folded.filter(item => item.text === 'Retry answer')).toHaveLength(1);

    // Background refresh path
    const bgRefresh = reconcileHistoryRefresh({
      result: makeHistoryResult([advanced], 20),
      cachedHit: cached,
      liveEvents: live,
      isBackground: true,
      currentSession: undefined,
      detailRequestedAt: 3_000,
      runnerId: RUNNER_ID,
    });
    expect(bgRefresh.nextEvents).toEqual([advanced]);

    // Manual forceFull refresh path
    const forceFullRefresh = reconcileHistoryRefresh({
      result: makeHistoryResult([advanced], 20),
      cachedHit: cached,
      liveEvents: live,
      isBackground: false,
      currentSession: undefined,
      detailRequestedAt: 4_000,
      runnerId: RUNNER_ID,
    });
    expect(forceFullRefresh.nextEvents).toEqual([advanced]);

    // Local direct refresh path
    const directBase = makeSnapshot(0, BASE_ITEMS);
    const directCached = makeCached([directBase], 0, true);
    const directLive = mergeStreamFrames(directCached, directCached.events, [turnStarted, turnFailed]);
    const directAdvanced = makeSnapshot(0, ADVANCED_ITEMS);
    expect(
      mergeHistoryWithLiveEvents(
        makeHistoryResult([directAdvanced], 0, true),
        { ...directCached, events: directLive },
        directLive,
      ),
    ).toEqual([directAdvanced]);
  });

  it('handles turnless turn/failed, cold-start turn/failed, and mixed tails with subsequent streaming frames', () => {
    // 1. Turnless provider (no turnId)
    const turnlessBase = makeSnapshot(10, [
      { kind: 'message', role: 'user', text: 'u1' },
      { kind: 'message', role: 'assistant', text: 'a1' },
    ]);
    const turnlessFail = makeEvent(11, 'turn/failed', { error: { message: 'context_length_exceeded' } });
    expect(
      missingStreamContent(
        [turnlessBase, turnlessFail],
        makeSnapshot(12, [
          { kind: 'message', role: 'user', text: 'u1' },
          { kind: 'message', role: 'assistant', text: 'a1' },
        ]),
      ),
    ).toBe(true);
    expect(
      missingStreamContent(
        [turnlessBase, turnlessFail],
        makeSnapshot(13, [
          { kind: 'message', role: 'user', text: 'u1' },
          { kind: 'message', role: 'assistant', text: 'a1' },
          { kind: 'message', role: 'user', text: 'u2' },
          { kind: 'message', role: 'assistant', text: 'a2' },
        ]),
      ),
    ).toBe(false);

    // 2. Cold start (no prior snapshot in events): reject empty, accept non-empty
    const coldFail = [makeEvent(1, 'turn/failed', { turnId: 't1', error: { message: 'boom' } })];
    expect(missingStreamContent(coldFail, makeSnapshot(2, []))).toBe(true);
    expect(missingStreamContent(coldFail, makeSnapshot(3, ADVANCED_ITEMS))).toBe(false);

    // 3. Mixed tail: turn/failed(t2) + live streaming delta in t3
    const base = makeSnapshot(10, BASE_ITEMS);
    const mixedLive = [
      base,
      makeEvent(11, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(12, 'turn/failed', { turnId: 't2', error: { message: 'rate_limit' } }),
      makeEvent(13, 'turn/started', { turn: { id: 't3' } }),
      makeEvent(14, 'item/agentMessage/delta', { turnId: 't3', itemId: 'a3', delta: 'Streaming retry' }),
    ];
    // Lagging snapshot missing a3 must still be rejected
    expect(
      missingStreamContent(
        mixedLive,
        makeSnapshot(15, [
          ...BASE_ITEMS,
          { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Retry prompt' },
        ]),
      ),
    ).toBe(true);
    // Snapshot confirming a3 must be accepted (t2 failure must not poison t3)
    expect(missingStreamContent(mixedLive, makeSnapshot(16, ADVANCED_ITEMS))).toBe(false);

    // 4. Turn failed AFTER emitting streaming delta in t2: must still protect streamed t2 text
    const failedAfterDelta = [
      base,
      makeEvent(11, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(12, 'item/agentMessage/delta', { turnId: 't2', itemId: 'a2', delta: 'Partial before failure' }),
      makeEvent(13, 'turn/failed', { turnId: 't2', error: { message: 'stream_interrupted' } }),
    ];
    expect(
      missingStreamContent(
        failedAfterDelta,
        makeSnapshot(14, [
          ...BASE_ITEMS,
          { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Prompt 2' },
        ]),
      ),
    ).toBe(true);
    expect(
      missingStreamContent(
        failedAfterDelta,
        makeSnapshot(15, [
          ...BASE_ITEMS,
          { kind: 'message', role: 'user', id: 'u2', turn_id: 't2', text: 'Prompt 2' },
          { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Partial before failure' },
        ]),
      ),
    ).toBe(false);
  });

  it('advances confirmedMessageIndex past a prior turn/failed when later completed messages are confirmed', () => {
    // Turn-scoped tail: turn/failed(t2) followed by confirmed t3 completion
    const turnFailedT2 = makeEvent(11, 'turn/failed', { turnId: 't2', error: { message: 'rate_limit' } });
    const completedT3 = makeEvent(12, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3', text: 'Retry answer' },
    });
    expect(confirmedMessageIndex([turnFailedT2, completedT3], ADVANCED_ITEMS)).toBe(1);

    // Turnless tail: turn/failed without turnId followed by confirmed completion
    const turnlessFail = makeEvent(11, 'turn/failed', { error: { message: 'rate_limit' } });
    const turnlessCompleted = makeEvent(12, 'item/completed', {
      item: { type: 'agentMessage', id: 'a3', text: 'Retry answer' },
    });
    expect(confirmedMessageIndex([turnlessFail, turnlessCompleted], ADVANCED_ITEMS)).toBe(1);

    // Trailing turn/failed with no later confirmed item must still be preserved
    const completedT1 = makeEvent(10, 'item/completed', {
      turnId: 't1',
      item: { type: 'agentMessage', id: 'a1', text: 'First answer' },
    });
    expect(confirmedMessageIndex([completedT1, turnFailedT2], BASE_ITEMS)).toBe(0);
    expect(confirmedMessageIndex([turnlessFail], BASE_ITEMS)).toBe(-1);

    // Unconfirmed itemless assistant delta after turn/failed must still halt prefix slicing
    const unconfirmedDelta = makeEvent(12, 'item/agentMessage/delta', {
      turnId: 't3',
      delta: 'Still streaming...',
    });
    const toolDone = makeEvent(13, 'item/completed', {
      turnId: 't3',
      item: { type: 'commandExecution', id: 'tool-3', command: 'pwd', status: 'completed' },
    });
    const toolOnlyItems = [
      ...BASE_ITEMS,
      { kind: 'tool', id: 'tool-3', turn_id: 't3', command: 'pwd', status: 'completed', output: '/work' },
    ];
    expect(confirmedMessageIndex([turnlessFail, unconfirmedDelta, toolDone], toolOnlyItems)).toBe(-1);
  });

  it('D1_TURN_FAILED_POISON benchmark (N=50): 0/50 blocked snapshots, refreshes, and forceFull with bounded latency', () => {
    const N = 50;
    let blockedSnapshots = 0;
    let blockedRefreshes = 0;
    let blockedForceFull = 0;
    let duplicates = 0;
    let dropped = 0;
    const latenciesMs: number[] = [];

    for (let i = 0; i < N; i++) {
      const baseItems = [
        { kind: 'message', role: 'user', id: `u1-${i}`, turn_id: `t1-${i}`, text: `Q1-${i}` },
        { kind: 'message', role: 'assistant', id: `a1-${i}`, turn_id: `t1-${i}`, text: `A1-${i}`, phase: 'final_answer' },
      ];
      const advancedItems = [
        ...baseItems,
        { kind: 'message', role: 'user', id: `u3-${i}`, turn_id: `t3-${i}`, text: `Q3-${i}` },
        { kind: 'message', role: 'assistant', id: `a3-${i}`, turn_id: `t3-${i}`, text: `A3-${i}`, phase: 'final_answer' },
      ];
      const base = makeSnapshot(10, baseItems);
      const cached = makeCached([base], 10);
      const live = mergeStreamFrames(cached, cached.events, [
        makeEvent(11, 'turn/started', { turn: { id: `t2-${i}` } }),
        makeEvent(12, 'turn/failed', { turnId: `t2-${i}`, error: { message: 'rate_limit_exceeded' } }),
      ]);
      const staleSnap = makeSnapshot(13, structuredClone(baseItems));
      const advancedSnap = makeSnapshot(20, advancedItems);

      const t0 = performance.now();
      // Stale identical snapshot remains rejected
      expect(missingStreamContent(live, staleSnap)).toBe(true);

      // Advanced SSE snapshot
      const sseNext = mergeStreamFrames(cached, live, [advancedSnap]);
      if (sseNext.at(-1) !== advancedSnap) blockedSnapshots += 1;

      // Background refresh
      const bgNext = reconcileHistoryRefresh({
        result: makeHistoryResult([advancedSnap], 20),
        cachedHit: cached,
        liveEvents: live,
        isBackground: true,
        currentSession: undefined,
        detailRequestedAt: 3_000 + i,
        runnerId: RUNNER_ID,
      }).nextEvents;
      if (!bgNext) blockedRefreshes += 1;

      // Manual forceFull refresh
      const forceNext = reconcileHistoryRefresh({
        result: makeHistoryResult([advancedSnap], 20),
        cachedHit: cached,
        liveEvents: live,
        isBackground: false,
        currentSession: undefined,
        detailRequestedAt: 4_000 + i,
        runnerId: RUNNER_ID,
      }).nextEvents;
      if (!forceNext) blockedForceFull += 1;
      latenciesMs.push(performance.now() - t0);

      const folded = foldRemoteEvents(sseNext, HUB_SESSION_ID).items;
      const retryCount = folded.filter(item => item.text === `A3-${i}`).length;
      if (retryCount > 1) duplicates += retryCount - 1;
      if (retryCount === 0) dropped += 1;
    }

    expect(blockedSnapshots).toBe(0);
    expect(blockedRefreshes).toBe(0);
    expect(blockedForceFull).toBe(0);
    expect(duplicates).toBe(0);
    expect(dropped).toBe(0);
    expect(percentile(latenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(latenciesMs, 0.95)).toBeLessThan(5);
  });
});
