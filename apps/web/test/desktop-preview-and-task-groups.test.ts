import { describe, expect, it } from 'vitest';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { subagentLabels } from '../src/lib/agenthubSubagentHelpers';
import { resolveCodexControlView } from '../src/lib/codexControlView';
import { filterConversations, groupClusterTasks } from '../src/lib/conversationList';
import { resolveDesktopPreviews } from '../src/state/desktopPreviewActivity';
import { canStartQueuedTurn } from '../src/state/useRemotePromptQueue';

const minute = 60_000;
const now = Date.parse('2026-12-26T20:36:00+08:00');
const candidate: RemoteDiscoveryCandidate = {
  provider: 'codex', providerSessionId: 'old', title: 'Review', workspacePath: '/workspace',
  executionState: 'running', desktopActive: true, lastActivityAtMs: now - 46 * minute,
};
const runner: RemoteRunnerInfo = {
  id: 'pc', online: true, hostGeneration: 'g', universalPreview: true, workspaces: [],
  workspaceLabels: {}, remoteFsSupported: false, candidates: [candidate],
};
const binding: RemoteSessionInfo = {
  agent: 'codex', runnerId: 'pc', hubSessionId: 'hub', providerSessionId: 'old', workspacePath: '/workspace',
  title: 'Review', hostGeneration: 'g', controlConnected: false, online: true, executionState: 'unknown',
};
const filters = { selectedRunnerId: 'all', selectedAgentId: 'all', searchQuery: '', pendingCountForSession: () => 0 };

describe('desktop previews without a turn ID', () => {
  it('expires stale discovery and binding together, keeps live siblings and recovers on a fresh record', () => {
    const recent = { ...candidate, providerSessionId: 'live', lastActivityAtMs: now - minute };
    const runners = [{ ...runner, candidates: [candidate, recent, { ...candidate, providerSessionId: 'unbound' }] }];
    const sessions = enrichSessionsWithRunners([binding, { ...binding, hubSessionId: 'other', providerSessionId: 'live' }], runners);
    const view = resolveDesktopPreviews(runners, sessions, now);
    expect(view.nextExpiry).toBe(now + 29 * minute);
    expect(view.sessions.map(isRemoteSessionRunning)).toEqual([false, true]);
    expect(view.sessions[0]).toMatchObject({ executionState: 'unknown', desktopActive: false });
    expect(view.runners[0]!.candidates[0]!.desktopActive).toBeUndefined();
    expect(canStartQueuedTurn(view.sessions[0]!)).toBe(false);
    const sidebar = buildAgentHubSidebarModel({ ...filters, ...view });
    expect(sidebar.activeCount).toBe(1);
    expect(sidebar.items[0]!.providerSessionId).toBe('live');
    expect(resolveDesktopPreviews(runners, sessions, view.nextExpiry).sessions.some(isRemoteSessionRunning)).toBe(false);
    expect(candidate.desktopActive).toBe(true);
    const updated = [{ ...runner, candidates: [{ ...candidate, lastActivityAtMs: now }] }];
    expect(resolveDesktopPreviews(updated, enrichSessionsWithRunners([binding], updated), now).sessions[0]!.desktopActive).toBe(true);
  });

  it('opening a stale desktop preview does not restart the timer or lock the composer', () => {
    const reopened = { ...binding, desktopActive: true, lastActivityAtMs: now };
    const sessions = enrichSessionsWithRunners([reopened], [runner]);
    expect(sessions[0]!.desktopSessionId).toBe(candidate.providerSessionId);
    const view = resolveDesktopPreviews([runner], sessions, now);
    const session = view.sessions[0]!;
    const control = resolveCodexControlView({
      session, sessions: view.sessions, runner: view.runners[0]!, controlPhase: 'readonly',
      browserOnline: true, fromCache: false, isEn: false, waiting: false,
      isRemoteRunning: isRemoteSessionRunning(session), releasing: false, hasQueued: false,
      hasPendingOptimisticPrompt: false, cmdBusy: false, controlPending: false, controlNotice: '', controlReleased: false,
    });
    expect(control.desktopOccupied).toBe(false);
    expect(control.writeBlockedReason).toBe('');
    expect(view.nextExpiry).toBe(Infinity);
  });

  it('does not time out an owned turn, explicit turn ID or pending question', () => {
    const session = { ...binding, executionState: 'running', desktopActive: true, lastActivityAtMs: now - 60 * minute };
    const sessions = [
      { ...session, controlConnected: true }, { ...session, currentTurnId: 'turn' },
      { ...session, executionState: 'awaiting_input' }, { ...session, agent: 'claude' }, { ...session, desktopActive: false },
    ];
    expect(resolveDesktopPreviews([], sessions, now).sessions).toEqual(sessions);
  });
});

it('groups independent Antigravity cluster rows within their own device and directory, retaining each target', () => {
  const task = { ...candidate, provider: 'antigravity', title: 'Cluster: Task', desktopActive: false, executionState: 'idle' };
  const pair = [task, { ...task, providerSessionId: 'other' }];
  const runners = [
    { ...runner, candidates: [...pair, { ...task, providerSessionId: 'outside', workspacePath: '/elsewhere' }] },
    { ...runner, id: 'second', candidates: [task] },
  ];
  const sessions = enrichSessionsWithRunners([{ ...binding, agent: 'antigravity' }], runners);
  const { items } = buildAgentHubSidebarModel({ ...filters, runners, sessions });
  const entries = groupClusterTasks(items);
  expect(entries).toHaveLength(3);
  const group = entries.find(item => item.kind === 'cluster')!;
  expect(group.members.map(member => member.providerSessionId).sort()).toEqual(['old', 'other']);
  expect(group.members.find(member => member.kind === 'bound')?.hubSessionId).toBe('hub');
  const hits = filterConversations(items, 'pc', 'antigravity', 'Task', false);
  expect(groupClusterTasks(hits.items)).toHaveLength(2);
  const single = filterConversations(items, 'pc', 'all', '/elsewhere', false);
  expect(groupClusterTasks(single.items)).toMatchObject([{ providerSessionId: 'outside' }]);
  expect(items.every(item => !item.parentProviderSessionId)).toBe(true);
  expect(subagentLabels(pair)).toEqual(['#1 · Task', '#2 · Task']);
  expect(subagentLabels([...pair].reverse())).toEqual(['#2 · Task', '#1 · Task']);
});
