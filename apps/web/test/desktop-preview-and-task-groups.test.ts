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

  it('keeps live Codex preview running under +31 min positive clock skew and expires after 30 min of client observation', () => {
    const skewedCandidate: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'skew-pos', lastActivityAtMs: now - 31 * minute,
    };
    const skewedRunners = [{ ...runner, candidates: [skewedCandidate] }];
    const skewedSessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'skew-pos' }], skewedRunners);
    const first = resolveDesktopPreviews(skewedRunners, skewedSessions, now);
    const session = first.sessions[0]!;
    const control = resolveCodexControlView({
      session, sessions: first.sessions, runner: first.runners[0]!, controlPhase: 'readonly',
      browserOnline: true, fromCache: false, isEn: false, waiting: false,
      isRemoteRunning: isRemoteSessionRunning(session), releasing: false, hasQueued: false,
      hasPendingOptimisticPrompt: false, cmdBusy: false, controlPending: false, controlNotice: '', controlReleased: false,
    });
    expect(isRemoteSessionRunning(session)).toBe(true);
    expect(control.desktopOccupied).toBe(true);
    expect(first.nextExpiry).toBe(now + 30 * minute);

    const repeated = resolveDesktopPreviews(skewedRunners, skewedSessions, now + 10 * minute, first.observations);
    expect(isRemoteSessionRunning(repeated.sessions[0]!)).toBe(true);
    expect(repeated.nextExpiry).toBe(now + 30 * minute);

    const expired = resolveDesktopPreviews(skewedRunners, skewedSessions, now + 30 * minute, repeated.observations);
    expect(isRemoteSessionRunning(expired.sessions[0]!)).toBe(false);
    expect(expired.nextExpiry).toBe(Infinity);
  });

  it('anchors expiry to client clock under -20 min negative clock skew so dead sessions do not run past 30 min', () => {
    const futureCandidate: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'skew-neg', lastActivityAtMs: now + 20 * minute,
    };
    const skewedRunners = [{ ...runner, candidates: [futureCandidate] }];
    const skewedSessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'skew-neg' }], skewedRunners);
    const first = resolveDesktopPreviews(skewedRunners, skewedSessions, now);
    expect(isRemoteSessionRunning(first.sessions[0]!)).toBe(true);
    expect(first.nextExpiry).toBe(now + 30 * minute);

    const expired = resolveDesktopPreviews(skewedRunners, skewedSessions, now + 30 * minute, first.observations);
    expect(isRemoteSessionRunning(expired.sessions[0]!)).toBe(false);
    expect(expired.runners[0]!.candidates[0]!.desktopActive).toBeUndefined();
    expect(expired.nextExpiry).toBe(Infinity);
  });

  it('expires an older sibling immediately on the same runner clock even under negative clock skew', () => {
    const newer: RemoteDiscoveryCandidate = { ...candidate, providerSessionId: 'newer', lastActivityAtMs: now + 20 * minute };
    const stale: RemoteDiscoveryCandidate = { ...candidate, providerSessionId: 'stale', lastActivityAtMs: now - 10 * minute };
    const runners = [{ ...runner, candidates: [stale, newer] }];
    const sessions = enrichSessionsWithRunners([
      { ...binding, hubSessionId: 'hub-stale', providerSessionId: 'stale' },
      { ...binding, hubSessionId: 'hub-newer', providerSessionId: 'newer' },
    ], runners);
    const view = resolveDesktopPreviews(runners, sessions, now);
    expect(view.sessions.map(isRemoteSessionRunning)).toEqual([false, true]);
    expect(view.runners[0]!.candidates[0]!.desktopActive).toBeUndefined();
    expect(view.runners[0]!.candidates[1]!.desktopActive).toBe(true);
    expect(view.nextExpiry).toBe(now + 30 * minute);
  });

  it('keeps an expired preview expired after a newer sibling disappears and only recovers when its own activity advances', () => {
    const candidateA: RemoteDiscoveryCandidate = { ...candidate, providerSessionId: 'cand-a', lastActivityAtMs: now - 31 * minute };
    const candidateB: RemoteDiscoveryCandidate = { ...candidate, providerSessionId: 'cand-b', lastActivityAtMs: now };
    const bindingA: RemoteSessionInfo = { ...binding, hubSessionId: 'hub-a', providerSessionId: 'cand-a' };

    const frame1Runners = [{ ...runner, candidates: [candidateA, candidateB] }];
    const frame1Sessions = enrichSessionsWithRunners([bindingA], frame1Runners);
    const frame1 = resolveDesktopPreviews(frame1Runners, frame1Sessions, now);
    expect(frame1.runners[0]!.candidates[0]).toMatchObject({ executionState: 'unknown', desktopActive: undefined });
    expect(frame1.sessions[0]).toMatchObject({ executionState: 'unknown', desktopActive: false });
    expect(isRemoteSessionRunning(frame1.sessions[0]!)).toBe(false);

    // 1 minute later: B disappears from the candidate list while A's timestamp is unchanged.
    const frame2Runners = [{ ...runner, candidates: [candidateA] }];
    const frame2Sessions = enrichSessionsWithRunners([bindingA], frame2Runners);
    const frame2 = resolveDesktopPreviews(frame2Runners, frame2Sessions, now + minute, frame1.observations);
    expect(frame2.runners[0]!.candidates[0]).toMatchObject({ executionState: 'unknown', desktopActive: undefined });
    expect(frame2.sessions[0]).toMatchObject({ executionState: 'unknown', desktopActive: false });
    expect(isRemoteSessionRunning(frame2.sessions[0]!)).toBe(false);
    expect(frame2.nextExpiry).toBe(Infinity);

    // 2 minutes later: A reports newer activity and recovers with a fresh 30-minute client window.
    const refreshedA: RemoteDiscoveryCandidate = { ...candidateA, lastActivityAtMs: candidateA.lastActivityAtMs! + minute };
    const frame3Runners = [{ ...runner, candidates: [refreshedA] }];
    const frame3Sessions = enrichSessionsWithRunners([bindingA], frame3Runners);
    const frame3 = resolveDesktopPreviews(frame3Runners, frame3Sessions, now + 2 * minute, frame2.observations);
    expect(frame3.runners[0]!.candidates[0]).toMatchObject({ executionState: 'running', desktopActive: true });
    expect(frame3.sessions[0]).toMatchObject({ executionState: 'running', desktopActive: true });
    expect(isRemoteSessionRunning(frame3.sessions[0]!)).toBe(true);
    expect(frame3.nextExpiry).toBe(now + 32 * minute);
  });

  it('advances observedAtMs only when remote lastActivityAtMs increases and prunes inactive keys without mutating inputs', () => {
    const base = { ...candidate, providerSessionId: 'active', lastActivityAtMs: now - 5 * minute };
    const runners = [{ ...runner, candidates: [base] }];
    const sessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'active' }], runners);
    const first = resolveDesktopPreviews(runners, sessions, now);
    const firstSnapshot = new Map(first.observations);
    expect(first.nextExpiry).toBe(now + 30 * minute);

    const samePoll = resolveDesktopPreviews(runners, sessions, now + 10 * minute, first.observations);
    expect(samePoll.nextExpiry).toBe(now + 30 * minute);
    expect(first.observations).toEqual(firstSnapshot);

    const advancedRunners = [{ ...runner, candidates: [{ ...base, lastActivityAtMs: now }] }];
    const advancedSessions = enrichSessionsWithRunners([{ ...binding, providerSessionId: 'active' }], advancedRunners);
    const refreshed = resolveDesktopPreviews(advancedRunners, advancedSessions, now + 15 * minute, samePoll.observations);
    expect(refreshed.nextExpiry).toBe(now + 45 * minute);
    expect(isRemoteSessionRunning(
      resolveDesktopPreviews(advancedRunners, advancedSessions, now + 35 * minute, refreshed.observations).sessions[0]!,
    )).toBe(true);

    const pruned = resolveDesktopPreviews([{ ...runner, candidates: [] }], [], now + 40 * minute, refreshed.observations);
    expect(pruned.observations.size).toBe(0);
    expect(refreshed.observations.size).toBe(1);
  });

  it('reopening an observed preview mid-window does not reset its client-clock expiry', () => {
    const activeCandidate: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'reopen', lastActivityAtMs: now - 31 * minute,
    };
    const runners = [{ ...runner, candidates: [activeCandidate] }];
    const first = resolveDesktopPreviews(runners, [], now);
    expect(first.nextExpiry).toBe(now + 30 * minute);

    const reopenedBinding = { ...binding, providerSessionId: 'reopen', desktopActive: true, lastActivityAtMs: now + 20 * minute };
    const sessions = enrichSessionsWithRunners([reopenedBinding], runners);
    const reopened = resolveDesktopPreviews(runners, sessions, now + 20 * minute, first.observations);
    expect(isRemoteSessionRunning(reopened.sessions[0]!)).toBe(true);
    expect(reopened.nextExpiry).toBe(now + 30 * minute);

    const expired = resolveDesktopPreviews(runners, sessions, now + 30 * minute, reopened.observations);
    expect(isRemoteSessionRunning(expired.sessions[0]!)).toBe(false);
    expect(expired.nextExpiry).toBe(Infinity);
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
