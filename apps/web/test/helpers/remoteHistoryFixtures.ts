import type { RemoteRunnerInfo, RemoteSessionInfo } from '../../src/lib/agenthubRemoteClient';

export const workspace = 'ws-test-aaaaaaaaaaaaaaaa';
export const runner: RemoteRunnerInfo = {
  id: 'desk', online: true, hostGeneration: 'gen', universalPreview: true, hasFullDiscovery: true,
  workspaces: [workspace], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
};

export function session(hub: string, activity = 1, running = false): RemoteSessionInfo {
  return {
    runnerId: runner.id, hubSessionId: hub, providerSessionId: `native-${hub}`, agent: 'codex',
    online: true, controlConnected: true, hostGeneration: 'gen', workspacePath: workspace,
    executionState: running ? 'running' : 'idle', currentTurnId: running ? 'turn' : null,
    lastActivityAtMs: activity, title: hub,
  };
}

export function detail(item: RemoteSessionInfo, transcript: number | null) {
  return {
    provider: item.agent, cursor: 500, replay_epoch: 'epoch', commands: [],
    resume: { transcript, approvals: null },
    binding: {
      hub_session_id: item.hubSessionId, provider_session_id: item.providerSessionId,
      execution_state: item.executionState, control_connected: item.controlConnected,
      current_turn_id: item.currentTurnId, workspace_path: workspace, host_generation: 'gen',
    },
  };
}

export function snapshot(hub: string, cursor: number) {
  return { cursor, runner_id: runner.id, payload: { type: 'event', event: {
    kind: 'history/snapshot', hub_session_id: hub,
    raw: { params: { items: [{ kind: 'message', role: 'assistant', id: `reply-${hub}`, text: hub }] } },
  } } };
}

export function windowSnapshot(cursor: number, turn: string, output: string, finished = true) {
  const message = { kind: 'message', role: 'assistant', turn_id: turn };
  const progress = { ...message, text: 'Working', phase: 'commentary' };
  const tool = { kind: 'tool', role: 'assistant', text: output };
  const summary = { ...message, text: 'Earlier answer', phase: 'final_answer' };
  const items = finished
    ? [summary, progress, tool, { ...message, text: 'Answer', phase: 'final_answer' }]
    : [{ kind: 'message', role: 'user', text: 'Earlier' }, summary, progress, tool];
  const { runner_id, payload } = snapshot('live', cursor);
  return { cursor, runner_id, payload: { ...payload, event: { ...payload.event, raw: { params: { items } } } } };
}

export function frame(hub: string, cursor: number, kind = 'item/agentMessage/delta') {
  return { event: 'remote', id: String(cursor), data: JSON.stringify({
    runner_id: runner.id, cursor, payload: { type: 'event', event: {
      kind, hub_session_id: hub, raw: { params: { itemId: `reply-${hub}`, delta: ' continued' } },
    } },
  }) };
}

export function historySource(sessions: RemoteSessionInfo[]) {
  const alreadyPreviewed = new Set<string>();
  return () => ({ runners: [runner], sessions, alreadyPreviewed });
}

export function agentMessageDelta(hub: string, cursor: number, turnId: string, itemId: string, delta: string) {
  return {
    cursor, runner_id: runner.id, payload: { type: 'event', event: {
      kind: 'item/agentMessage/delta', hub_session_id: hub, raw: { params: { turnId, itemId, delta } },
    } },
  };
}

export function singleMessageSnapshot(hub: string, cursor: number, id: string, turnId: string, text: string) {
  return {
    cursor, runner_id: runner.id, payload: { type: 'event', event: {
      kind: 'history/snapshot', hub_session_id: hub,
      raw: { params: { items: [{ kind: 'message', role: 'assistant', id, turn_id: turnId, text }] } },
    } },
  };
}
