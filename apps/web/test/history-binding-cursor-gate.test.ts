/**
 * Regression tests for cursor-first binding pre-gates in `reconcileHistoryRefresh`
 * and `resolvePreloadedAdoption`, verifying alignment with `shouldRejectBindingUpdate`
 * and end-to-end settlement via `applyBindingUpdatesToSessions`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type {
  RemoteEventEnvelope,
  RemoteRunnerInfo,
  RemoteSessionDetail,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import {
  reconcileHistoryRefresh,
  resolvePreloadedAdoption,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

type HistoryReadResult = NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;
type DetailBinding = NonNullable<RemoteSessionDetail['binding']>;

const RUNNER_ID = 'ws-a';
const HUB_SESSION_ID = 'hub-a';
const PROVIDER_SESSION_ID = 'prov-a';
const HOST_GEN = 'gen-ws-a';

const runner: RemoteRunnerInfo = {
  id: RUNNER_ID,
  deviceName: 'Workstation A',
  online: true,
  hostGeneration: HOST_GEN,
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  hasFullDiscovery: true,
  candidates: [],
};

function makeSnapshotEvent(cursor: number): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_SESSION_ID,
        raw: {
          params: {
            items: [
              { id: 'u1', role: 'user', text: 'hello', turn_id: 'turn-42' },
              { id: 'a1', role: 'assistant', text: 'done', phase: 'final_answer', turn_id: 'turn-42' },
            ],
          },
        },
      },
    },
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: HUB_SESSION_ID,
    providerSessionId: PROVIDER_SESSION_ID,
    runnerId: RUNNER_ID,
    title: 'Workstation A',
    agent: 'codex',
    workspacePath: '/work/osmat',
    executionState: 'running',
    controlConnected: true,
    currentTurnId: 'turn-42',
    hostGeneration: HOST_GEN,
    online: true,
    desktopActive: false,
    bindingStateAtMs: 1_050,
    bindingCursor: 100,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<DetailBinding> = {}): DetailBinding {
  return {
    hub_session_id: HUB_SESSION_ID,
    provider_session_id: PROVIDER_SESSION_ID,
    workspace_path: '/work/osmat',
    host_generation: HOST_GEN,
    execution_state: 'idle',
    control_connected: true,
    current_turn_id: null,
    ...overrides,
  } as DetailBinding;
}

function makeHistoryResult(opts: {
  detailCursor?: number;
  binding?: DetailBinding | null;
}): HistoryReadResult {
  const cursor = opts.detailCursor ?? 120;
  const event = makeSnapshotEvent(cursor > 0 ? cursor : 120);
  return {
    detail: {
      provider: 'codex',
      ...(opts.detailCursor !== undefined ? { cursor: opts.detailCursor } : {}),
      replay_epoch: 'ep-1',
      commands: [],
      resume: { transcript: cursor > 0 ? cursor : 120, approvals: null },
      binding: opts.binding === undefined ? makeBinding() : opts.binding,
    },
    events: [event],
    truncatedReset: false,
    direct: false,
    reconcile: false,
    commands: [],
    cursorMeta: { cursor: cursor > 0 ? cursor : 120, lastPolledGlobalCursor: cursor > 0 ? cursor : 120, replayEpoch: 'ep-1' },
  };
}

function makeCachedEntry(opts: {
  snapshotCursor?: number;
  requestedAt: number;
  binding?: DetailBinding;
}): CachedRemoteSessionEntry {
  const eventCursor = opts.snapshotCursor && opts.snapshotCursor > 0 ? opts.snapshotCursor : 120;
  return {
    events: [makeSnapshotEvent(eventCursor)],
    direct: false,
    cursor: eventCursor,
    commands: [],
    fetchedAt: 1_010,
    cursorMeta: { cursor: eventCursor, lastPolledGlobalCursor: eventCursor, replayEpoch: 'ep-1' },
    bindingSnapshot: {
      runnerId: RUNNER_ID,
      provider: 'codex',
      ...(opts.snapshotCursor !== undefined ? { cursor: opts.snapshotCursor } : {}),
      requestedAt: opts.requestedAt,
      binding: opts.binding ?? makeBinding(),
    },
  };
}

describe('history binding cursor-first pre-gate', () => {
  describe('reconcileHistoryRefresh', () => {
    it('emits bindingUpdate and settles running -> idle when incomingCursor > curCursor despite requestedAt < bindingStateAtMs', () => {
      const currentSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });
      const { bindingUpdate } = reconcileHistoryRefresh({
        result: makeHistoryResult({ detailCursor: 120 }),
        cachedHit: null,
        liveEvents: [],
        isBackground: false,
        currentSession,
        detailRequestedAt: 1_000,
        runnerId: RUNNER_ID,
      });

      expect(bindingUpdate).not.toBeNull();
      expect(bindingUpdate?.cursor).toBe(120);
      expect(bindingUpdate?.binding.execution_state).toBe('idle');

      const [updated] = applyBindingUpdatesToSessions([currentSession], [bindingUpdate!], [runner], 1_000);
      expect(updated?.executionState).toBe('idle');
      expect(updated?.currentTurnId).toBeNull();
      expect(updated?.bindingCursor).toBe(120);
      expect(updated?.bindingStateAtMs).toBe(1_050);
    });

    it('drops bindingUpdate when incomingCursor < curCursor even if requestedAt >= bindingStateAtMs', () => {
      const currentSession = makeSession({ bindingCursor: 120, bindingStateAtMs: 1_050 });
      const { bindingUpdate } = reconcileHistoryRefresh({
        result: makeHistoryResult({ detailCursor: 100 }),
        cachedHit: null,
        liveEvents: [],
        isBackground: false,
        currentSession,
        detailRequestedAt: 2_000,
        runnerId: RUNNER_ID,
      });

      expect(bindingUpdate).toBeNull();
    });

    it('falls back to timestamp when incomingCursor === curCursor and preserves downstream same-cursor passive downgrade rejection', () => {
      const currentSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });

      const staleClock = reconcileHistoryRefresh({
        result: makeHistoryResult({ detailCursor: 100 }),
        cachedHit: null,
        liveEvents: [],
        isBackground: false,
        currentSession,
        detailRequestedAt: 1_000,
        runnerId: RUNNER_ID,
      });
      expect(staleClock.bindingUpdate).toBeNull();

      const freshClock = reconcileHistoryRefresh({
        result: makeHistoryResult({ detailCursor: 100 }),
        cachedHit: null,
        liveEvents: [],
        isBackground: false,
        currentSession,
        detailRequestedAt: 1_100,
        runnerId: RUNNER_ID,
      });
      expect(freshClock.bindingUpdate).not.toBeNull();
      expect(freshClock.bindingUpdate?.cursor).toBe(100);

      // Downstream fence still rejects same-cursor passive running -> idle downgrade.
      const [afterDowngrade] = applyBindingUpdatesToSessions(
        [currentSession],
        [freshClock.bindingUpdate!],
        [runner],
        1_100,
      );
      expect(afterDowngrade?.executionState).toBe('running');
      expect(afterDowngrade?.currentTurnId).toBe('turn-42');
    });

    it('falls back to timestamp when either cursor is missing or non-positive', () => {
      const cursorTrackedSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });
      const noCursorSession = makeSession({ bindingCursor: undefined, bindingStateAtMs: 1_050 });

      expect(
        reconcileHistoryRefresh({
          result: makeHistoryResult({ detailCursor: undefined }),
          cachedHit: null,
          liveEvents: [],
          isBackground: false,
          currentSession: cursorTrackedSession,
          detailRequestedAt: 1_000,
          runnerId: RUNNER_ID,
        }).bindingUpdate,
      ).toBeNull();

      const missingIncomingFreshClock = reconcileHistoryRefresh({
        result: makeHistoryResult({ detailCursor: 0 }),
        cachedHit: null,
        liveEvents: [],
        isBackground: false,
        currentSession: cursorTrackedSession,
        detailRequestedAt: 1_100,
        runnerId: RUNNER_ID,
      });
      expect(missingIncomingFreshClock.bindingUpdate).not.toBeNull();
      expect(missingIncomingFreshClock.bindingUpdate?.cursor).toBeUndefined();

      // Downstream fence still blocks cursorless passive downgrade against a cursor-tracked active turn.
      const [afterCursorless] = applyBindingUpdatesToSessions(
        [cursorTrackedSession],
        [missingIncomingFreshClock.bindingUpdate!],
        [runner],
        1_100,
      );
      expect(afterCursorless?.executionState).toBe('running');

      expect(
        reconcileHistoryRefresh({
          result: makeHistoryResult({ detailCursor: 120 }),
          cachedHit: null,
          liveEvents: [],
          isBackground: false,
          currentSession: noCursorSession,
          detailRequestedAt: 1_000,
          runnerId: RUNNER_ID,
        }).bindingUpdate,
      ).toBeNull();

      expect(
        reconcileHistoryRefresh({
          result: makeHistoryResult({ detailCursor: 120 }),
          cachedHit: null,
          liveEvents: [],
          isBackground: false,
          currentSession: noCursorSession,
          detailRequestedAt: 1_100,
          runnerId: RUNNER_ID,
        }).bindingUpdate?.cursor,
      ).toBe(120);
    });
  });

  describe('resolvePreloadedAdoption', () => {
    it('emits bindingUpdate and settles running -> idle when snapshotCursor > curCursor despite requestedAt < bindingStateAtMs', () => {
      const currentSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });
      const adopted = resolvePreloadedAdoption({
        cachedHit: makeCachedEntry({ snapshotCursor: 120, requestedAt: 1_000 }),
        currentSession,
        now: 1_100,
      });

      expect(adopted).not.toBeNull();
      expect(adopted?.bindingUpdate?.cursor).toBe(120);
      expect(adopted?.requestedAt).toBe(1_000);

      const [updated] = applyBindingUpdatesToSessions(
        [currentSession],
        [adopted!.bindingUpdate!],
        [runner],
        adopted!.requestedAt,
      );
      expect(updated?.executionState).toBe('idle');
      expect(updated?.currentTurnId).toBeNull();
      expect(updated?.bindingCursor).toBe(120);
      expect(updated?.bindingStateAtMs).toBe(1_050);
    });

    it('drops bindingUpdate when snapshotCursor < curCursor even if requestedAt >= bindingStateAtMs', () => {
      const currentSession = makeSession({ bindingCursor: 120, bindingStateAtMs: 1_050 });
      const adopted = resolvePreloadedAdoption({
        cachedHit: makeCachedEntry({ snapshotCursor: 100, requestedAt: 2_000 }),
        currentSession,
        now: 2_100,
      });

      expect(adopted).not.toBeNull();
      expect(adopted?.bindingUpdate).toBeNull();
      expect(adopted?.requestedAt).toBeUndefined();
    });

    it('falls back to timestamp when snapshotCursor === curCursor and keeps same-cursor passive downgrade protection', () => {
      const currentSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });

      const staleClock = resolvePreloadedAdoption({
        cachedHit: makeCachedEntry({ snapshotCursor: 100, requestedAt: 1_000 }),
        currentSession,
        now: 1_100,
      });
      expect(staleClock?.bindingUpdate).toBeNull();
      expect(staleClock?.requestedAt).toBeUndefined();

      const freshClock = resolvePreloadedAdoption({
        cachedHit: makeCachedEntry({ snapshotCursor: 100, requestedAt: 1_100 }),
        currentSession,
        now: 1_200,
      });
      expect(freshClock?.bindingUpdate?.cursor).toBe(100);
      expect(freshClock?.requestedAt).toBe(1_100);

      const [afterDowngrade] = applyBindingUpdatesToSessions(
        [currentSession],
        [freshClock!.bindingUpdate!],
        [runner],
        freshClock!.requestedAt,
      );
      expect(afterDowngrade?.executionState).toBe('running');
      expect(afterDowngrade?.currentTurnId).toBe('turn-42');
    });

    it('falls back to timestamp when either preload snapshot cursor or session cursor is absent', () => {
      const cursorTrackedSession = makeSession({ bindingCursor: 100, bindingStateAtMs: 1_050 });
      const noCursorSession = makeSession({ bindingCursor: undefined, bindingStateAtMs: 1_050 });

      expect(
        resolvePreloadedAdoption({
          cachedHit: makeCachedEntry({ snapshotCursor: undefined, requestedAt: 1_000 }),
          currentSession: cursorTrackedSession,
          now: 1_100,
        })?.bindingUpdate,
      ).toBeNull();

      expect(
        resolvePreloadedAdoption({
          cachedHit: makeCachedEntry({ snapshotCursor: undefined, requestedAt: 1_100 }),
          currentSession: cursorTrackedSession,
          now: 1_200,
        })?.bindingUpdate,
      ).not.toBeNull();

      expect(
        resolvePreloadedAdoption({
          cachedHit: makeCachedEntry({ snapshotCursor: 120, requestedAt: 1_000 }),
          currentSession: noCursorSession,
          now: 1_100,
        })?.bindingUpdate,
      ).toBeNull();

      expect(
        resolvePreloadedAdoption({
          cachedHit: makeCachedEntry({ snapshotCursor: 120, requestedAt: 1_100 }),
          currentSession: noCursorSession,
          now: 1_200,
        })?.bindingUpdate?.cursor,
      ).toBe(120);
    });
  });
});
