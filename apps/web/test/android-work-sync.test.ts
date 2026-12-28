import { describe, expect, it } from 'vitest';
import { syncAndroidWork } from '../src/state/useAppNotifications';

describe('syncAndroidWork concurrent single-turn approvals', () => {
  const baseSession = {
    runnerId: 'pc-1',
    hubSessionId: 'hub-1',
    title: 'Parallel Tools',
    agent: 'codex',
    workspacePath: '.',
    online: true,
    controlConnected: true,
    executionState: 'awaiting_permission',
    currentTurnId: 'turn-1',
    hostGeneration: 'gen-1',
  };
  const baseStore = {
    configured: true,
    fromCache: false,
    sessions: [baseSession],
    activeSession: baseSession,
    activeItems: [],
    activePlanSteps: [],
    runners: [{
      id: 'pc-1', deviceName: 'Studio', online: true, hostGeneration: 'gen-1',
      workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
    }],
  };

  it('advances to the next actionable approval when an earlier same-turn approval is submitting', () => {
    const updates: Array<Record<string, unknown>> = [];
    const tracked = new Map();
    const ap1 = {
      runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1',
      approvalId: 'ap-1', toolName: 'bash', description: 'First', commandPreview: 'npm test',
      decision: { status: 'pending' as const },
    };
    const ap2 = {
      runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1',
      approvalId: 'ap-2', toolName: 'edit_file', description: 'Second', path: 'src/app.ts',
    };
    const wrongTurn = { ...ap2, approvalId: 'ap-wrong-turn', turnId: 'turn-2' };

    syncAndroidWork(
      { ...baseStore, allPendingApprovals: [wrongTurn, ap1, ap2] as never },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      state: 'waiting',
      approval: { id: 'ap-2', turnId: 'turn-1', generation: 'gen-1', tool: 'edit_file', target: 'src/app.ts' },
    });

    // When all matching approvals are submitting, approval clears while state stays waiting
    const ap2Pending = { ...ap2, decision: { status: 'pending' as const } };
    syncAndroidWork(
      { ...baseStore, allPendingApprovals: [ap1, ap2Pending] as never },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
    );
    expect(updates).toHaveLength(2);
    expect(updates[1].state).toBe('waiting');
    expect(updates[1].approval).toBeUndefined();
  });

  it('propagates exact questionId for single waiting_input question and omits when multiple exist', () => {
    const updates: Array<Record<string, unknown>> = [];
    const tracked = new Map();
    const qSession = { ...baseSession, executionState: 'awaiting_input' };
    const qStore = { ...baseStore, sessions: [qSession], activeSession: qSession };
    const qA = { runnerId: 'pc-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', turnId: 'turn-1', questionId: 'q-A', prompt: 'A?' };
    const qB = { ...qA, questionId: 'q-B', prompt: 'B?' };

    syncAndroidWork({ ...qStore, allPendingQuestions: [qA] as never }, tracked, p => updates.push(JSON.parse(p)));
    syncAndroidWork({ ...qStore, allPendingQuestions: [qB] as never }, tracked, p => updates.push(JSON.parse(p)));
    syncAndroidWork({ ...qStore, allPendingQuestions: [qA, qB] as never }, tracked, p => updates.push(JSON.parse(p)));
    expect(updates.map(u => [u.state, u.questionId])).toEqual([
      ['waiting_input', 'q-A'],
      ['waiting_input', 'q-B'],
      ['waiting_input', undefined],
    ]);
  });

  it('records native finish coverage only for sessions tracked with notifyOnFinish=true on failure/completion', () => {
    const selectedSession = { ...baseSession, hubSessionId: 'hub-sel', executionState: 'running', currentTurnId: 'turn-sel' };
    const unselectedSession = { ...baseSession, hubSessionId: 'hub-unsel', executionState: 'running', currentTurnId: 'turn-unsel' };
    const tracked = new Map();
    const finishedCovered = new Set<string>();
    const updates: Array<Record<string, unknown>> = [];

    // Even with showAll=true (workOverlayEnabled=true), unselected session has notifyOnFinish=false
    syncAndroidWork(
      { ...baseStore, sessions: [selectedSession, unselectedSession], activeSession: selectedSession },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
      true,
      false,
      true,
      finishedCovered,
    );
    expect(tracked.get('ah:pc-1::hub-sel')?.notifyOnFinish).toBe(true);
    expect(tracked.get('ah:pc-1::hub-unsel')?.notifyOnFinish).toBe(false);
    expect(finishedCovered.size).toBe(0);

    // Both transition to terminal states: selected -> failed (covered), unselected -> completed (not covered)
    syncAndroidWork(
      {
        ...baseStore,
        sessions: [
          { ...selectedSession, executionState: 'failed' },
          { ...unselectedSession, executionState: 'completed' },
        ],
        activeSession: { ...selectedSession, executionState: 'failed' },
      },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
      true,
      false,
      true,
      finishedCovered,
    );
    expect(finishedCovered.has('ah:pc-1::hub-sel')).toBe(true);
    expect(finishedCovered.has('ah:pc-1::hub-unsel')).toBe(false);

    // Stopped/cancelled transition on a selected session is NOT covered by native onFinish
    const cancelledSession = { ...baseSession, hubSessionId: 'hub-stop', executionState: 'running', currentTurnId: 'turn-stop' };
    syncAndroidWork(
      { ...baseStore, sessions: [cancelledSession], activeSession: cancelledSession },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
      true,
      false,
      false,
      finishedCovered,
    );
    expect(finishedCovered.size).toBe(0);
    syncAndroidWork(
      { ...baseStore, sessions: [{ ...cancelledSession, executionState: 'cancelled' }], activeSession: { ...cancelledSession, executionState: 'cancelled' } },
      tracked,
      (payload) => updates.push(JSON.parse(payload)),
      true,
      false,
      false,
      finishedCovered,
    );
    expect(finishedCovered.has('ah:pc-1::hub-stop')).toBe(false);
  });
});
