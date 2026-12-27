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
});
