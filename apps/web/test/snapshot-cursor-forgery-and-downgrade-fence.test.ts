/**
 * Regression tests for separating snapshot fencing cursors from globalCursorRef.current
 * during incomplete snapshot retention (`partial`, `pending`, `unavailable`) and enforcing
 * `isPassiveDowngrade` guards in `reconcileSessionSnapshot`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  RemoteRunnerInfo,
  RemoteSessionInfo,
  SnapshotBindingUpdate,
} from '../src/lib/agenthubRemoteClient';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import {
  resolveGatewaySnapshotFeedback,
  retainMissingSessions,
} from '../src/state/agentHubGatewayFeedback';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

const makeRunner = (id: string, overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo => ({
  id,
  deviceName: `Workstation ${id}`,
  online: true,
  hostGeneration: `gen-${id}`,
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  hasFullDiscovery: true,
  candidates: [],
  ...overrides,
});

const makeSession = (overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo => ({
  hubSessionId: 'hub-a',
  providerSessionId: 'prov-a',
  runnerId: 'ws-a',
  title: 'Workstation A',
  agent: 'codex',
  workspacePath: '/work/osmat',
  executionState: 'running',
  controlConnected: true,
  currentTurnId: 'turn-live',
  hostGeneration: 'gen-ws-a',
  online: true,
  desktopActive: false,
  lastActivityAtMs: 1_700_000_010_000,
  ...overrides,
});

const makeBindingUpdate = (
  cursor: number,
  bindingOverrides: Record<string, unknown> = {},
): SnapshotBindingUpdate => ({
  runnerId: 'ws-a',
  provider: 'codex',
  cursor,
  binding: {
    hub_session_id: 'hub-a',
    provider_session_id: 'prov-a',
    workspace_path: '/work/osmat',
    host_generation: 'gen-ws-a',
    execution_state: 'idle',
    control_connected: true,
    current_turn_id: null,
    ...bindingOverrides,
  } as SnapshotBindingUpdate['binding'],
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Snapshot cursor separation and passive-downgrade fencing', () => {
  it('keeps delayed partial snapshot cursor at 50 instead of forging globalCursor 65, preserving running Session A and accepting SSE cursor 62', async () => {
    const runnerA = makeRunner('ws-a');
    const runnerB = makeRunner('ws-b');
    const sessionA = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-a',
      providerSessionId: 'prov-a',
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-a1',
      bindingStateAtMs: 10_000,
      bindingCursor: 55,
    });
    const sessionB = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      providerSessionId: 'prov-b',
      hostGeneration: 'gen-ws-b',
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-b1',
      bindingStateAtMs: 10_500,
      bindingCursor: 65,
    });

    // Delayed partial snapshot from server cursor 50 arrives while globalCursor is already 65.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          cursor: 50,
          has_more: true,
          runners: [
            { runner_id: 'ws-a', online: true, host_generation: 'gen-ws-a' },
          ],
          sessions: [
            {
              runner_id: 'ws-a',
              hub_session_id: 'hub-a',
              provider_session_id: 'prov-a',
              host_generation: 'gen-ws-a',
              provider: 'codex',
              workspace_path: '/work/osmat',
              execution_state: 'idle',
              control_connected: true,
              current_turn_id: null,
              online: true,
            },
          ],
        }),
      ),
    );

    let globalCursor = 65;
    let snapshotCursor = 50;
    let sessions = [sessionA, sessionB];
    const appliedSnapshots: Array<{ cursor: number; snapshotStale: boolean }> = [];

    await readSessionSnapshots(
      new AbortController().signal,
      false,
      () => ({ cursor: globalCursor, runners: [runnerA, runnerB], sessions }),
      (snap) => {
        const feedback = resolveGatewaySnapshotFeedback({
          gateway: snap.gateway,
          error: snap.error,
          currentBackoffAttempt: 0,
          currentGlobalCursor: globalCursor,
          currentSnapshotCursor: snapshotCursor,
          incomingCursor: snap.cursor,
        });
        expect(feedback.nextGlobalCursor).toBe(65);
        expect(feedback.nextSnapshotCursor).toBe(50);
        expect(feedback.cacheCursor).toBe(65);

        sessions = stabilizeSessions(sessions, snap.sessions, 12_000, snap.cursor, feedback.cursorReset);
        const snapOpts = {
          snapshotStale: snap.cursor < globalCursor,
          gatewayPartial: Boolean(snap.gateway),
        };
        appliedSnapshots.push({ cursor: snap.cursor, snapshotStale: snapOpts.snapshotStale });
        globalCursor = feedback.nextGlobalCursor;
        snapshotCursor = feedback.nextSnapshotCursor;
      },
    );

    expect(appliedSnapshots).toEqual([{ cursor: 50, snapshotStale: true }]);
    const afterPartialA = sessions.find((s) => s.hubSessionId === 'hub-a')!;
    expect(afterPartialA.executionState).toBe('running');
    expect(afterPartialA.currentTurnId).toBe('turn-a1');
    expect(afterPartialA.bindingCursor).toBe(55);
    expect(sessions.find((s) => s.hubSessionId === 'hub-b')?.executionState).toBe('running');

    // Subsequent valid SSE update for Session A at cursor 62 (> 55, < 65) applies without rejection.
    const afterSse = applyBindingUpdatesToSessions(
      sessions,
      [
        makeBindingUpdate(62, {
          execution_state: 'idle',
          control_connected: true,
          current_turn_id: null,
        }),
      ],
      [runnerA, runnerB],
      13_000,
    );
    const afterSseA = afterSse.find((s) => s.hubSessionId === 'hub-a')!;
    expect(afterSseA.executionState).toBe('idle');
    expect(afterSseA.currentTurnId).toBeNull();
    expect(afterSseA.bindingCursor).toBe(62);
  });

  it('uses cursor 0 for pending previews and unavailable fallbacks instead of stamping globalCursorRef', async () => {
    const runnerA = makeRunner('ws-a');
    const activeSession = makeSession({
      bindingStateAtMs: 10_000,
      bindingCursor: 55,
    });

    let rejectRemote!: (reason: Error) => void;
    const remotePromise = new Promise<Response>((_, reject) => {
      rejectRemote = reject;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          Response.json({
            cursor: 123,
            gateway_pending: true,
            runners: [{ runner_id: 'local-pc', local_direct: true, online: true, host_generation: 'gen-local' }],
            sessions: [
              {
                runner_id: 'local-pc',
                hub_session_id: 'hub-local',
                provider_session_id: 'prov-local',
                host_generation: 'gen-local',
                provider: 'codex',
                workspace_path: '/work/osmat',
                execution_state: 'idle',
                control_connected: false,
                current_turn_id: null,
                online: true,
              },
            ],
          }),
        )
        .mockReturnValueOnce(remotePromise),
    );

    const globalCursor = 65;
    const snapshotCursor = 55;
    let sessions = [activeSession];
    const events: Array<{ state?: string; cursor: number; snapshotStale: boolean }> = [];

    const read = readSessionSnapshots(
      new AbortController().signal,
      true,
      () => ({ cursor: globalCursor, runners: [runnerA], sessions }),
      (snap) => {
        const feedback = resolveGatewaySnapshotFeedback({
          gateway: snap.gateway,
          error: snap.error,
          currentBackoffAttempt: 0,
          currentGlobalCursor: globalCursor,
          currentSnapshotCursor: snapshotCursor,
          incomingCursor: snap.cursor,
        });
        expect(feedback.nextGlobalCursor).toBe(65);
        expect(feedback.nextSnapshotCursor).toBe(55);
        expect(feedback.cacheCursor).toBe(65);
        sessions = stabilizeSessions(sessions, snap.sessions, 12_000, snap.cursor, feedback.cursorReset);
        events.push({
          state: snap.gateway?.state,
          cursor: snap.cursor,
          snapshotStale: snap.cursor < globalCursor,
        });
      },
    );

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ state: 'pending', cursor: 0, snapshotStale: true });
    expect(sessions.find((s) => s.hubSessionId === 'hub-a')).toMatchObject({
      online: true,
      executionState: 'running',
      currentTurnId: 'turn-live',
      bindingCursor: 55,
    });

    rejectRemote(new Error('gateway timeout'));
    await read;

    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ state: 'unavailable', cursor: 0, snapshotStale: true });
    // Genuine offline transition on unavailable fallback still marks remote session offline idle.
    expect(sessions.find((s) => s.hubSessionId === 'hub-a')).toMatchObject({
      online: false,
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
    });
  });

  it('exposes snapshotCursor separately from retained previous cursor in retainMissingSessions', () => {
    const runner = makeRunner('ws-a');
    const prevSession = makeSession({ bindingCursor: 55 });

    const partial = retainMissingSessions(
      { cursor: 50, runners: [], sessions: [] },
      { cursor: 65, runners: [runner], sessions: [prevSession] },
      'partial',
    );
    expect(partial.cursor).toBe(65);
    expect(partial.snapshotCursor).toBe(50);

    const pending = retainMissingSessions(
      { cursor: 99, runners: [], sessions: [] },
      { cursor: 65, runners: [runner], sessions: [prevSession] },
      'pending',
    );
    expect(pending.cursor).toBe(65);
    expect(pending.snapshotCursor).toBe(0);

    const unavailable = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 65, runners: [runner], sessions: [prevSession] },
      'unavailable',
    );
    expect(unavailable.cursor).toBe(65);
    expect(unavailable.snapshotCursor).toBe(0);
  });

  it('blocks same-cursor and zero-cursor passive active-to-idle downgrades in reconcileSessionSnapshot even when snapshotStartedAt advances', () => {
    const active = makeSession({
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-live',
      bindingStateAtMs: 10_000,
      bindingCursor: 50,
    });
    const idleIncoming = makeSession({
      executionState: 'idle',
      controlConnected: true,
      currentTurnId: null,
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });

    // Same-cursor (50 === 50) passive downgrade is rejected even with newer snapshotStartedAt.
    expect(reconcileSessionSnapshot(active, idleIncoming, 20_000, 50)).toBe(active);

    // Zero-cursor (0 -> undefined) passive downgrade is rejected even with newer snapshotStartedAt.
    expect(reconcileSessionSnapshot(active, idleIncoming, 20_000, 0)).toBe(active);

    // Omitted cursor passive downgrade is also rejected while active session is cursor-tracked.
    expect(reconcileSessionSnapshot(active, idleIncoming, 20_000, undefined)).toBe(active);

    // Strictly newer cursor (51 > 50) settles cleanly.
    const settled = reconcileSessionSnapshot(active, idleIncoming, 20_000, 51);
    expect(settled.executionState).toBe('idle');
    expect(settled.currentTurnId).toBeNull();
    expect(settled.bindingCursor).toBe(51);

    // Confirmed cursorReset still reconciles to lower or zero cursor.
    const resetSettled = reconcileSessionSnapshot(active, idleIncoming, 20_000, 0, true);
    expect(resetSettled.executionState).toBe('idle');
    expect(resetSettled.bindingCursor).toBeUndefined();
  });

  it('preserves oldCursor on bindingCursor for cursorless non-downgrade snapshots and allows releasing_control and offline transitions', () => {
    const active = makeSession({
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-1',
      bindingStateAtMs: 10_000,
      bindingCursor: 55,
    });

    // Cursorless non-downgrade (e.g. turn transition while still running) preserves bindingCursor 55.
    const nextTurn = reconcileSessionSnapshot(
      active,
      makeSession({ executionState: 'running', currentTurnId: 'turn-2', controlConnected: true }),
      15_000,
      0,
    );
    expect(nextTurn.executionState).toBe('running');
    expect(nextTurn.currentTurnId).toBe('turn-2');
    expect(nextTurn.bindingCursor).toBe(55);

    // Cursorless releasing_control transition is NOT a passive downgrade and preserves bindingCursor 55.
    const releasing = reconcileSessionSnapshot(
      active,
      makeSession({ executionState: 'releasing_control', currentTurnId: null, controlConnected: true }),
      16_000,
      0,
    );
    expect(releasing.executionState).toBe('releasing_control');
    expect(releasing.bindingCursor).toBe(55);

    // Same-cursor releasing_control transition is also allowed.
    const sameCursorReleasing = reconcileSessionSnapshot(
      active,
      makeSession({ executionState: 'releasing_control', currentTurnId: null, controlConnected: true }),
      16_000,
      55,
    );
    expect(sameCursorReleasing.executionState).toBe('releasing_control');
    expect(sameCursorReleasing.bindingCursor).toBe(55);

    // Genuine offline transition (online: true -> false) still converges to offline idle.
    const offline = reconcileSessionSnapshot(
      active,
      makeSession({
        online: false,
        controlConnected: false,
        executionState: 'idle',
        currentTurnId: null,
      }),
      16_000,
      0,
    );
    expect(offline.online).toBe(false);
    expect(offline.executionState).toBe('idle');
    expect(offline.currentTurnId).toBeNull();
    expect(offline.bindingCursor).toBe(55);
  });
});
