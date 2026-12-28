/**
 * Regression tests for retained-session cursor fencing across partial, pending,
 * and unavailable gateway snapshots.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseRemoteSessionsSnapshotData,
  type RemoteRunnerInfo,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { retainMissingSessions } from '../src/state/agentHubGatewayFeedback';
import { reconcileHistoryRefresh } from '../src/state/agentHubHistory';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';
import { reconcileSessionSnapshot, shouldRejectBindingUpdate } from '../src/state/sessionStateFence';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeRunner(id: string, overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id,
    online: true,
    hostGeneration: `${id}-gen-1`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    codexTurnSteer: true,
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub-a',
    runnerId: 'ws-a',
    title: 'Session A',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'running',
    controlConnected: true,
    hostGeneration: 'ws-a-gen-1',
    online: true,
    providerSessionId: 'prov-a',
    currentTurnId: 'turn-a-1',
    bindingStateAtMs: 10_000,
    bindingCursor: 150,
    lastActivityAtMs: 10_000,
    ...overrides,
  };
}

describe('retained session keys & partial snapshot cursor fence', () => {
  it('keeps omitted active session bindingCursor at 150 across partial snapshot at 200 and accepts delayed completion at 180', () => {
    const runnerA = makeRunner('ws-a');
    const runnerB = makeRunner('ws-b');
    const activeA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      providerSessionId: 'prov-a',
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-a-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 150,
    });
    const activeBPrev = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      title: 'Session B',
      hostGeneration: 'ws-b-gen-1',
      providerSessionId: 'prov-b',
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-b-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 160,
    });
    const observedBPartial = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      title: 'Session B',
      hostGeneration: 'ws-b-gen-1',
      providerSessionId: 'prov-b',
      executionState: 'idle',
      controlConnected: true,
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    const retained = retainMissingSessions(
      { cursor: 200, runners: [runnerB], sessions: [observedBPartial] },
      { cursor: 160, runners: [runnerA, runnerB], sessions: [activeA, activeBPrev] },
      'partial',
    );

    expect(retained.cursor).toBe(160);
    expect(retained.snapshotCursor).toBe(200);
    expect(retained.retainedSessionKeys).toEqual(new Set(['ws-a::hub-a']));

    const stabilized = stabilizeSessions(
      [activeA, activeBPrev],
      retained.sessions,
      20_000,
      retained.snapshotCursor,
      false,
      retained.retainedSessionKeys,
    );

    const nextA = stabilized.find((s) => s.runnerId === 'ws-a' && s.hubSessionId === 'hub-a')!;
    const nextB = stabilized.find((s) => s.runnerId === 'ws-b' && s.hubSessionId === 'hub-b')!;

    // Omitted active session A keeps its original cursor (150) instead of being poisoned to 200.
    expect(nextA.bindingCursor).toBe(150);
    expect(nextA.executionState).toBe('running');
    expect(nextA).toBe(activeA);

    // Observed session B settles to idle and advances bindingCursor to the partial snapshot cursor (200).
    expect(nextB.executionState).toBe('idle');
    expect(nextB.currentTurnId).toBeNull();
    expect(nextB.bindingCursor).toBe(200);

    // Delayed SSE completion for A at intermediate cursor 180 is accepted.
    expect(
      shouldRejectBindingUpdate(nextA, { executionState: 'idle', currentTurnId: null }, 21_000, 180),
    ).toBe(false);

    const afterSse = applyBindingUpdatesToSessions(
      stabilized,
      [
        {
          runnerId: 'ws-a',
          cursor: 180,
          provider: 'codex',
          binding: {
            hub_session_id: 'hub-a',
            provider_session_id: 'prov-a',
            host_generation: 'ws-a-gen-1',
            workspace_path: '/repo',
            execution_state: 'idle',
            control_connected: true,
            current_turn_id: null,
          },
        },
      ],
      [runnerA, runnerB],
      21_000,
    );
    const settledA = afterSse.find((s) => s.runnerId === 'ws-a' && s.hubSessionId === 'hub-a')!;
    expect(settledA.executionState).toBe('idle');
    expect(settledA.currentTurnId).toBeNull();
    expect(settledA.bindingCursor).toBe(180);

    // Delayed history refresh completion for A at intermediate cursor 180 also emits a binding update.
    const detail: RemoteSessionDetail = {
      cursor: 180,
      provider: 'codex',
      binding: {
        hub_session_id: 'hub-a',
        provider_session_id: 'prov-a',
        host_generation: 'ws-a-gen-1',
        workspace_path: '/repo',
        execution_state: 'idle',
        control_connected: true,
        current_turn_id: null,
      },
      commands: [],
    };
    const historyResult = reconcileHistoryRefresh({
      result: {
        detail,
        events: [],
        commands: [],
        direct: false,
        truncatedReset: false,
        replayEpoch: 'ep-1',
      },
      cachedHit: null,
      liveEvents: [],
      isBackground: true,
      currentSession: nextA,
      detailRequestedAt: 21_000,
      runnerId: 'ws-a',
    });
    expect(historyResult.bindingUpdate).not.toBeNull();
    expect(historyResult.bindingUpdate?.cursor).toBe(180);
  });

  it('preserves concurrent SSE updates on omitted sessions during partial and pending snapshots', () => {
    const runnerA = makeRunner('ws-a');
    const runnerB = makeRunner('ws-b');
    const beforeSseA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      executionState: 'running',
      currentTurnId: 'turn-a-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 150,
    });
    const concurrentSseSettledA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: 18_000,
      bindingCursor: 175,
    });
    const observedB = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      hostGeneration: 'ws-b-gen-1',
      providerSessionId: 'prov-b',
      executionState: 'running',
      currentTurnId: 'turn-b-1',
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    for (const gatewayState of ['partial', 'pending'] as const) {
      // Snapshot retained the pre-SSE copy of A while A concurrently settled via SSE in memory.
      const retained = retainMissingSessions(
        { cursor: 200, runners: [runnerB], sessions: [observedB] },
        { cursor: 150, runners: [runnerA, runnerB], sessions: [beforeSseA] },
        gatewayState,
      );
      expect(retained.retainedSessionKeys).toEqual(new Set(['ws-a::hub-a']));

      const stabilized = stabilizeSessions(
        [concurrentSseSettledA],
        retained.sessions,
        20_000,
        retained.snapshotCursor,
        false,
        retained.retainedSessionKeys,
      );
      const nextA = stabilized.find((s) => s.runnerId === 'ws-a' && s.hubSessionId === 'hub-a')!;
      expect(nextA).toBe(concurrentSseSettledA);
      expect(nextA.executionState).toBe('idle');
      expect(nextA.bindingCursor).toBe(175);
    }
  });

  it('continues to allow genuine offline transitions for retained sessions during unavailable snapshots', () => {
    const runnerA = makeRunner('ws-a');
    const onlineA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      online: true,
      controlConnected: true,
      executionState: 'running',
      currentTurnId: 'turn-a-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 150,
    });

    const unavailable = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 150, runners: [runnerA], sessions: [onlineA] },
      'unavailable',
    );
    expect(unavailable.cursor).toBe(150);
    expect(unavailable.snapshotCursor).toBe(0);
    expect(unavailable.retainedSessionKeys).toEqual(new Set(['ws-a::hub-a']));

    const stabilized = stabilizeSessions(
      [onlineA],
      unavailable.sessions,
      20_000,
      unavailable.snapshotCursor,
      false,
      unavailable.retainedSessionKeys,
    );
    const offlineA = stabilized[0]!;
    expect(offlineA.online).toBe(false);
    expect(offlineA.controlConnected).toBe(false);
    expect(offlineA.executionState).toBe('idle');
    expect(offlineA.currentTurnId).toBeNull();
    expect(offlineA.bindingCursor).toBe(150);
  });

  it('propagates retainedSessionKeys through parseRemoteSessionsSnapshotData without polluting RemoteSessionInfo', () => {
    const runnerA = makeRunner('ws-a');
    const prevA = makeSession({ runnerId: 'ws-a', hubSessionId: 'hub-a', bindingCursor: 150 });
    const parsed = parseRemoteSessionsSnapshotData(
      {
        cursor: 200,
        has_more: true,
        runners: [{ runner_id: 'ws-b', online: true, host_generation: 'ws-b-gen-1' }],
        sessions: [
          {
            runner_id: 'ws-b',
            hub_session_id: 'hub-b',
            provider: 'codex',
            workspace_path: '/repo',
            execution_state: 'idle',
            control_connected: true,
            online: true,
          },
        ],
      },
      { cursor: 150, runners: [runnerA], sessions: [prevA] },
    );

    expect(parsed.gateway?.state).toBe('partial');
    expect(parsed.retainedSessionKeys).toEqual(new Set(['ws-a::hub-a']));
    for (const session of parsed.sessions) {
      expect('retained' in session).toBe(false);
      expect('retainedSessionKeys' in session).toBe(false);
    }
  });

  it('keeps backward compatibility for direct reconcileSessionSnapshot callers without retained flag', () => {
    const active = makeSession({ bindingCursor: 150 });
    const idleIncoming = makeSession({
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    // Without retained=true, passive downgrade at same cursor is still fenced and newer cursor settles.
    expect(reconcileSessionSnapshot(active, idleIncoming, 20_000, 150)).toBe(active);
    const settled = reconcileSessionSnapshot(active, idleIncoming, 20_000, 200);
    expect(settled.executionState).toBe('idle');
    expect(settled.bindingCursor).toBe(200);
  });

  it('propagates retainedSessionKeys through readSessionSnapshots (applyRetainedSnapshot) end-to-end', async () => {
    const runnerA = makeRunner('ws-a');
    const runnerB = makeRunner('ws-b');
    const activeA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      bindingCursor: 150,
      executionState: 'running',
      currentTurnId: 'turn-a-1',
    });
    const activeB = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      hostGeneration: 'ws-b-gen-1',
      providerSessionId: 'prov-b',
      bindingCursor: 160,
      executionState: 'running',
      currentTurnId: 'turn-b-1',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            cursor: 200,
            has_more: true,
            runners: [{ runner_id: 'ws-b', online: true, host_generation: 'ws-b-gen-1' }],
            sessions: [
              {
                runner_id: 'ws-b',
                hub_session_id: 'hub-b',
                provider_session_id: 'prov-b',
                host_generation: 'ws-b-gen-1',
                provider: 'codex',
                workspace_path: '/repo',
                execution_state: 'idle',
                control_connected: true,
                current_turn_id: null,
                online: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    let sessions = [activeA, activeB];
    let appliedRetainedKeys: ReadonlySet<string> | undefined;
    const ac = new AbortController();
    await readSessionSnapshots(
      ac.signal,
      false,
      () => ({ cursor: 160, runners: [runnerA, runnerB], sessions }),
      (snap) => {
        appliedRetainedKeys = snap.retainedSessionKeys;
        sessions = stabilizeSessions(
          sessions,
          snap.sessions,
          20_000,
          snap.cursor,
          false,
          snap.retainedSessionKeys,
        );
      },
    );

    expect(appliedRetainedKeys).toEqual(new Set(['ws-a::hub-a']));
    const nextA = sessions.find((s) => s.runnerId === 'ws-a' && s.hubSessionId === 'hub-a')!;
    const nextB = sessions.find((s) => s.runnerId === 'ws-b' && s.hubSessionId === 'hub-b')!;
    expect(nextA.bindingCursor).toBe(150);
    expect(nextA.executionState).toBe('running');
    expect(nextB.bindingCursor).toBe(200);
    expect(nextB.executionState).toBe('idle');
  });
});
