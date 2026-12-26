import { describe, expect, it } from 'vitest';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { subagentLabels } from '../src/lib/agenthubSubagentHelpers';
import { resolveRemoteSubagentFamily } from '../src/lib/agenthubSubagentTree';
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
    expect(view.nextExpiry).toBe(now + 30 * minute);
    expect(view.sessions.map(isRemoteSessionRunning)).toEqual([false, true]);
    expect(view.sessions[0]).toMatchObject({ executionState: 'unknown', desktopActive: false });
    expect(view.runners[0]!.candidates[0]!.desktopActive).toBeUndefined();
    expect(canStartQueuedTurn(view.sessions[0]!)).toBe(false);
    const sidebar = buildAgentHubSidebarModel({ ...filters, ...view });
    expect(sidebar.activeCount).toBe(1);
    expect(sidebar.items[0]!.providerSessionId).toBe('live');
    expect(resolveDesktopPreviews(runners, sessions, view.nextExpiry, view.observations).sessions.some(isRemoteSessionRunning)).toBe(false);
    expect(candidate.desktopActive).toBe(true);
    const updated = [{ ...runner, candidates: [{ ...candidate, lastActivityAtMs: now }] }];
    expect(resolveDesktopPreviews(updated, enrichSessionsWithRunners([binding], updated), now, view.observations).sessions[0]!.desktopActive).toBe(true);
  });

  it('opening a stale desktop preview does not restart the timer or lock the composer', () => {
    const initial = resolveDesktopPreviews([runner], [], now - 30 * minute);
    const reopened = { ...binding, desktopActive: true, lastActivityAtMs: now };
    const sessions = enrichSessionsWithRunners([reopened], [runner]);
    expect(sessions[0]!.desktopSessionId).toBe(candidate.providerSessionId);
    const view = resolveDesktopPreviews([runner], sessions, now, initial.observations);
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

  it('expires stale Codex candidate and bound session subagents via same-runner delta and client observation so sidebar and family stay idle', () => {
    const staleAt = now - 35 * minute;
    const staleSub: RemoteSubagentInfo = {
      id: 'sub-1', providerSessionId: 'sub-session-1', title: 'Worker',
      executionState: 'running', lastActivityAtMs: staleAt,
    };
    const candWithSub: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'parent-cand', lastActivityAtMs: staleAt, subagents: [staleSub],
    };
    const boundCand: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'parent-bound', lastActivityAtMs: staleAt,
      subagents: [{ ...staleSub, id: 'sub-2', providerSessionId: 'sub-session-2' }],
    };
    const freshSibling: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'fresh-idle', executionState: 'idle', desktopActive: false, lastActivityAtMs: now,
    };
    const runners = [{ ...runner, candidates: [candWithSub, boundCand, freshSibling] }];
    const sessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'parent-bound' }], runners);

    const view = resolveDesktopPreviews(runners, sessions, now);
    expect(view.nextExpiry).toBe(Infinity);
    expect(view.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('unknown');
    expect(view.runners[0]!.candidates[1]!.subagents![0]!.executionState).toBe('unknown');
    expect(view.sessions[0]!.subagents![0]!.executionState).toBe('unknown');
    expect(staleSub.executionState).toBe('running');

    const sidebar = buildAgentHubSidebarModel({ ...filters, ...view, isEn: true });
    expect(sidebar.activeCount).toBe(0);
    expect(sidebar.items.filter(item => item.providerSessionId !== 'fresh-idle')).toHaveLength(2);
    for (const item of sidebar.items.filter(item => item.providerSessionId !== 'fresh-idle')) {
      expect(item.status.dotClass).toBe('idle');
      expect(item.status.badgeLabel).toBe('');
      expect(item.childItems?.[0]?.status.dotClass).toBe('idle');
    }

    const family = resolveRemoteSubagentFamily(view.runners, view.sessions, view.sessions[0]!);
    expect(family?.runningCount).toBe(0);
    expect(family?.subagents[0]?.isRunning).toBe(false);

    // Removing the newer sibling on the next snapshot keeps expired subagents expired until their own activity advances.
    const withoutSibling = [{ ...runner, candidates: [candWithSub, boundCand] }];
    const stillExpired = resolveDesktopPreviews(withoutSibling, sessions, now + minute, view.observations);
    expect(stillExpired.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('unknown');
    expect(stillExpired.sessions[0]!.subagents![0]!.executionState).toBe('unknown');
    expect(stillExpired.nextExpiry).toBe(Infinity);

    const revivedSub = { ...staleSub, id: 'sub-2', providerSessionId: 'sub-session-2', lastActivityAtMs: staleAt + minute };
    const revivedRunners = [{ ...runner, candidates: [candWithSub, { ...boundCand, subagents: [revivedSub] }] }];
    const revivedSessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'parent-bound' }], revivedRunners);
    const revived = resolveDesktopPreviews(revivedRunners, revivedSessions, now + 2 * minute, stillExpired.observations);
    expect(revived.runners[0]!.candidates[1]!.subagents![0]!.executionState).toBe('running');
    expect(revived.sessions[0]!.subagents![0]!.executionState).toBe('running');
    expect(revived.nextExpiry).toBe(now + 32 * minute);
  });

  it('handles bidirectional clock skew, parent expiring before live subagent, independent subagent baselines, and waiting approval preservation', () => {
    for (const skewMinutes of [-31, 20]) {
      const wsNow = now + skewMinutes * minute;
      const liveSub: RemoteSubagentInfo = {
        id: 'sub-live', providerSessionId: 'sub-live-1', title: 'Live Worker',
        executionState: 'running', lastActivityAtMs: wsNow,
      };
      const approvalSub: RemoteSubagentInfo = {
        id: 'sub-wait', providerSessionId: 'sub-wait-1', title: 'Approval Worker',
        executionState: 'awaiting_permission', lastActivityAtMs: wsNow - 35 * minute,
      };
      const parentCand: RemoteDiscoveryCandidate = {
        ...candidate,
        providerSessionId: `parent-skew-${skewMinutes}`,
        lastActivityAtMs: wsNow - 35 * minute,
        subagents: [liveSub, approvalSub],
      };
      const runners = [{ ...runner, candidates: [parentCand] }];
      const sessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: parentCand.providerSessionId }], runners);

      // First snapshot: parent expires immediately via same-workstation delta against liveSub,
      // while freshly updated liveSub stays running even when workstation clock is 31 min behind browser,
      // and approvalSub is never cleared.
      const first = resolveDesktopPreviews(runners, sessions, now);
      expect(first.runners[0]!.candidates[0]!.executionState).toBe('unknown');
      expect(first.runners[0]!.candidates[0]!.desktopActive).toBeUndefined();
      expect(first.runners[0]!.candidates[0]!.subagents).toBe(parentCand.subagents);
      expect(first.sessions[0]!.executionState).toBe('unknown');
      expect(first.sessions[0]!.subagents).toBe(sessions[0]!.subagents);
      expect(first.nextExpiry).toBe(now + 30 * minute);

      const sidebarLive = buildAgentHubSidebarModel({ ...filters, ...first, isEn: true });
      expect(sidebarLive.activeCount).toBe(1);
      expect(sidebarLive.items[0]!.status.dotClass).toBe('waiting');
      expect(sidebarLive.items[0]!.childItems?.map(child => child.status.dotClass)).toEqual(['waiting', 'running']);
      const familyLive = resolveRemoteSubagentFamily(first.runners, first.sessions, first.sessions[0]!);
      expect(familyLive?.runningCount).toBe(1);

      // Mid-window: unchanged snapshot keeps original client expiry; advancing liveSub's own timestamp extends only liveSub.
      const unchanged = resolveDesktopPreviews(runners, sessions, now + 10 * minute, first.observations);
      expect(unchanged.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('running');
      expect(unchanged.nextExpiry).toBe(now + 30 * minute);

      const advancedSub: RemoteSubagentInfo = { ...liveSub, lastActivityAtMs: wsNow + 15 * minute };
      const advancedRunners = [{ ...runner, candidates: [{ ...parentCand, subagents: [advancedSub, approvalSub] }] }];
      const advancedSessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: parentCand.providerSessionId }], advancedRunners);
      const refreshed = resolveDesktopPreviews(advancedRunners, advancedSessions, now + 15 * minute, unchanged.observations);
      expect(refreshed.runners[0]!.candidates[0]!.executionState).toBe('unknown');
      expect(refreshed.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('running');
      expect(refreshed.nextExpiry).toBe(now + 45 * minute);

      // At original 30m mark, refreshed liveSub is still running.
      const midAlive = resolveDesktopPreviews(advancedRunners, advancedSessions, now + 30 * minute, refreshed.observations);
      expect(midAlive.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('running');
      expect(midAlive.sessions[0]!.subagents![0]!.executionState).toBe('running');

      // At refreshed client expiry (45m), liveSub expires promptly even under +20m workstation skew,
      // while awaiting_permission subagent remains intact.
      const expiredView = resolveDesktopPreviews(advancedRunners, advancedSessions, refreshed.nextExpiry, midAlive.observations);
      expect(expiredView.nextExpiry).toBe(Infinity);
      expect(expiredView.runners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('unknown');
      expect(expiredView.runners[0]!.candidates[0]!.subagents![1]!.executionState).toBe('awaiting_permission');
      expect(expiredView.sessions[0]!.subagents![0]!.executionState).toBe('unknown');
      expect(expiredView.sessions[0]!.subagents![1]!.executionState).toBe('awaiting_permission');
      const sidebarExpired = buildAgentHubSidebarModel({ ...filters, ...expiredView, isEn: true });
      expect(sidebarExpired.activeCount).toBe(1);
      expect(sidebarExpired.items[0]!.childItems?.map(child => child.status.dotClass)).toEqual(['waiting', 'idle']);
      expect(resolveRemoteSubagentFamily(expiredView.runners, expiredView.sessions, expiredView.sessions[0]!)?.runningCount).toBe(0);
    }
  });

  it('preserves waiting, non-Codex, owned, and timestamp-less subagents without copying unchanged records', () => {
    const staleAt = now - 35 * minute;
    const waitingSub: RemoteSubagentInfo = {
      id: 'sub-wait', providerSessionId: 'sub-wait-1', executionState: 'awaiting_input', lastActivityAtMs: staleAt,
    };
    const runningSub: RemoteSubagentInfo = {
      id: 'sub-run', providerSessionId: 'sub-run-1', executionState: 'running', lastActivityAtMs: staleAt,
    };
    const noTimestampSub: RemoteSubagentInfo = {
      id: 'sub-no-ts', providerSessionId: 'sub-no-ts-1', executionState: 'running',
    };

    const waitingCand: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'wait-cand', executionState: 'idle', desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [waitingSub],
    };
    const claudeCand: RemoteDiscoveryCandidate = {
      ...candidate, provider: 'claude', providerSessionId: 'claude-cand',
      lastActivityAtMs: staleAt, subagents: [runningSub],
    };
    const missingBothTsCand: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'no-ts-cand', executionState: 'idle', desktopActive: false,
      lastActivityAtMs: undefined, subagents: [noTimestampSub],
    };
    const fallbackParentTsCand: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'fallback-ts-cand', executionState: 'idle', desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [noTimestampSub],
    };

    const unchangedRunner: RemoteRunnerInfo = {
      ...runner, id: 'pc-unchanged', candidates: [waitingCand, claudeCand, missingBothTsCand],
    };
    const fallbackRunner: RemoteRunnerInfo = {
      ...runner, id: 'pc-fallback', candidates: [fallbackParentTsCand],
    };
    const ownedSession: RemoteSessionInfo = {
      ...binding, hubSessionId: 'owned-1', controlConnected: true, desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [runningSub],
    };
    const activeTurnSession: RemoteSessionInfo = {
      ...binding, hubSessionId: 'turn-1', currentTurnId: 'turn-42', desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [runningSub],
    };
    const claudeSession: RemoteSessionInfo = {
      ...binding, hubSessionId: 'claude-1', agent: 'claude', desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [runningSub],
    };
    const idleParentWithStaleSub: RemoteSessionInfo = {
      ...binding, hubSessionId: 'idle-parent-1', executionState: 'idle', desktopActive: false,
      lastActivityAtMs: staleAt, subagents: [noTimestampSub],
    };

    const initial = resolveDesktopPreviews(
      [unchangedRunner, fallbackRunner],
      [ownedSession, activeTurnSession, claudeSession, idleParentWithStaleSub],
      now - 30 * minute,
    );
    const view = resolveDesktopPreviews(
      [unchangedRunner, fallbackRunner],
      [ownedSession, activeTurnSession, claudeSession, idleParentWithStaleSub],
      now,
      initial.observations,
    );

    expect(view.runners[0]).toBe(unchangedRunner);
    expect(view.runners[0]!.candidates).toBe(unchangedRunner.candidates);
    expect(view.runners[0]!.candidates[0]!.subagents).toBe(waitingCand.subagents);
    expect(view.runners[0]!.candidates[1]!.subagents).toBe(claudeCand.subagents);
    expect(view.runners[0]!.candidates[2]!.subagents).toBe(missingBothTsCand.subagents);

    expect(view.runners[1]!.candidates[0]!.subagents![0]!.executionState).toBe('unknown');

    expect(view.sessions[0]).toBe(ownedSession);
    expect(view.sessions[1]).toBe(activeTurnSession);
    expect(view.sessions[2]).toBe(claudeSession);
    expect(view.sessions[3]!.subagents![0]!.executionState).toBe('unknown');
    expect(view.nextExpiry).toBe(Infinity);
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
