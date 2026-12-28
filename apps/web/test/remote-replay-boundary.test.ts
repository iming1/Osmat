import { afterEach, describe, expect, it, vi } from 'vitest';
import { foldRemoteEvents, type RemoteEventEnvelope, type RemoteSessionDetail } from '../src/lib/agenthubRemoteClient';
import { historyFetchWindow } from '../src/state/agentHubDiff';
import { mergeHistoryWithLiveEvents, readRemoteHistory } from '../src/state/agentHubHistory';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  migrateCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
  type CachedRemoteSessionEntry,
} from '../src/state/agentHubPreload';
import { agentMessageDelta, detail, historySource, runner, session, snapshot } from './helpers/remoteHistoryFixtures';

function makeDetail(
  hub: string,
  cursor: number,
  replayEpoch: string | undefined,
  resume?: RemoteSessionDetail['resume'],
): RemoteSessionDetail {
  const base = detail(session(hub), null);
  return {
    ...base,
    cursor,
    replay_epoch: replayEpoch,
    resume,
  };
}

function makeCachedEntry(
  events: RemoteEventEnvelope[],
  cursor: number,
  opts?: { direct?: boolean; lastPolledGlobalCursor?: number; replayEpoch?: string },
): CachedRemoteSessionEntry {
  return {
    events,
    cursor,
    commands: [],
    fetchedAt: 1,
    direct: opts?.direct ?? false,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: opts?.lastPolledGlobalCursor ?? cursor,
      replayEpoch: opts?.replayEpoch,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('Remote v3 replay boundary invariants', () => {
  it('merges same-epoch live SSE tail frames above cursorMeta.cursor on truncatedReset without dropping frames', () => {
    const hub = 'tail-merge';
    const base = snapshot(hub, 500);
    const tail501 = agentMessageDelta(hub, 501, 'turn-2', 'msg-2', 'Part 1 ');
    const tail502 = agentMessageDelta(hub, 502, 'turn-2', 'msg-2', 'Part 2 ');
    const tail503 = agentMessageDelta(hub, 503, 'turn-2', 'msg-2', 'Part 3');
    const stale400 = agentMessageDelta(hub, 400, 'turn-0', 'msg-0', 'Pre-truncation stale delta');

    const previous = makeCachedEntry([snapshot(hub, 100), stale400], 100, { replayEpoch: 'epoch-1' });
    const live = [snapshot(hub, 100), stale400, tail501, tail502, tail503];

    const merged = mergeHistoryWithLiveEvents(
      {
        detail: makeDetail(hub, 500, 'epoch-1'),
        events: [base],
        truncatedReset: true,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 500, lastPolledGlobalCursor: 500, replayEpoch: 'epoch-1' },
      },
      previous,
      live,
    );

    expect(merged).not.toBeNull();
    expect(merged!.map(ev => ev.cursor)).toEqual([500, 501, 502, 503]);
    const folded = foldRemoteEvents(merged!, hub).items;
    expect(folded.some(item => item.text === 'Part 1 Part 2 Part 3')).toBe(true);
    expect(folded.some(item => item.text?.includes('Pre-truncation stale delta'))).toBe(false);
  });

  it('isolates cross-epoch, unknown-epoch, and non-positive-cursor truncatedReset replays by returning history only', () => {
    const hub = 'epoch-isolation';
    const history = [snapshot(hub, 500)];
    const tail = [
      agentMessageDelta(hub, 501, 'turn-old', 'msg-old', 'Old epoch tail 1'),
      agentMessageDelta(hub, 502, 'turn-old', 'msg-old', 'Old epoch tail 2'),
    ];
    const previous = makeCachedEntry([snapshot(hub, 450)], 450, { replayEpoch: 'epoch-1' });

    const crossEpoch = mergeHistoryWithLiveEvents(
      {
        detail: makeDetail(hub, 500, 'epoch-2'),
        events: history,
        truncatedReset: true,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 500, lastPolledGlobalCursor: 500, replayEpoch: 'epoch-2' },
      },
      previous,
      tail,
    );
    expect(crossEpoch).toEqual(history);

    const missingPrevEpoch = mergeHistoryWithLiveEvents(
      {
        detail: makeDetail(hub, 500, 'epoch-1'),
        events: history,
        truncatedReset: true,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 500, lastPolledGlobalCursor: 500, replayEpoch: 'epoch-1' },
      },
      makeCachedEntry([snapshot(hub, 450)], 450, { replayEpoch: undefined }),
      tail,
    );
    expect(missingPrevEpoch).toEqual(history);

    const missingDetailEpoch = mergeHistoryWithLiveEvents(
      {
        detail: makeDetail(hub, 500, undefined),
        events: history,
        truncatedReset: true,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 500, lastPolledGlobalCursor: 500, replayEpoch: undefined },
      },
      previous,
      tail,
    );
    expect(missingDetailEpoch).toEqual(history);

    const zeroCursor = mergeHistoryWithLiveEvents(
      {
        detail: makeDetail(hub, 0, 'epoch-1'),
        events: history,
        truncatedReset: true,
        direct: false,
        reconcile: false,
        commands: [],
        cursorMeta: { cursor: 0, lastPolledGlobalCursor: 0, replayEpoch: 'epoch-1' },
      },
      previous,
      tail,
    );
    expect(zeroCursor).toEqual(history);
  });

  it('resets existingEvents for non-direct zero-cursor migrated cloud caches when resume === 0', async () => {
    const srcEvent: RemoteEventEnvelope = {
      cursor: 90,
      runner_id: runner.id,
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: 'hub-old',
          raw: { params: { turnId: 't1', item: { type: 'agentMessage', id: 'm1', text: 'Migrated preview' } } },
        },
      },
    };
    setCachedRemoteSessionEvents(runner.id, 'hub-old', [srcEvent], 90, {
      direct: false,
      cursorMeta: { cursor: 90, lastPolledGlobalCursor: 95, replayEpoch: 'epoch-old' },
    });

    expect(migrateCachedRemoteSessionEvents(runner.id, 'hub-old', 'hub-new')).toBe(true);
    const migrated = getCachedRemoteSessionEvents(runner.id, 'hub-new')!;
    expect(migrated.direct).toBe(false);
    expect(migrated.cursorMeta).toEqual({ cursor: 0, lastPolledGlobalCursor: -1, replayEpoch: undefined });
    expect(migrated.events.map(ev => ev.cursor)).toEqual([0]);

    for (const resume of [{ transcript: 1, approvals: null }, { transcript: null, approvals: null }, undefined]) {
      expect(historyFetchWindow(migrated, makeDetail('hub-new', 2, 'epoch-new', resume))).toEqual({
        existingEvents: [],
        httpCursor: 0,
        startCursor: 0,
      });
    }

    const dstSession = session('hub-new');
    const serverEvent: RemoteEventEnvelope = {
      cursor: 1,
      runner_id: runner.id,
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: 'hub-new',
          raw: { params: { turnId: 't1', item: { type: 'agentMessage', id: 'm1', text: 'Migrated preview' } } },
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/events')) {
        return Response.json({ events: [serverEvent], cursor: 1, replay_epoch: 'epoch-new', truncated_reset: false });
      }
      return Response.json(makeDetail('hub-new', 1, 'epoch-new', { transcript: 1, approvals: null }));
    }));

    const fetched = await readRemoteHistory(
      { runnerId: runner.id, hubSessionId: 'hub-new' },
      migrated,
      new AbortController().signal,
      historySource([dstSession]),
    );
    expect(fetched).not.toBeNull();
    expect(fetched!.events).toEqual([serverEvent]);
    expect(fetched!.events.some(ev => ev.cursor === 0)).toBe(false);
    expect(foldRemoteEvents(fetched!.events, 'hub-new').items.filter(item => item.text === 'Migrated preview')).toHaveLength(1);
  });
});
