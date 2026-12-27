import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'cluster-test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useDeferredValue<T>(value: T): T {
      return value;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      return harnessBox.current ? fn : actual.useCallback(fn as never, deps);
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!harnessBox.current) return actual.useEffect(fn, deps);
    },
    useSyncExternalStore<T>(_: unknown, getSnap: () => T) {
      return getSnap();
    },
  };
});

import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarClusterRow } from '../src/components/SidebarSessionRow';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { subagentLabels } from '../src/lib/agenthubSubagentHelpers';
import { resolveRemoteSubagentFamily } from '../src/lib/agenthubSubagentTree';
import { resolveCodexControlView } from '../src/lib/codexControlView';
import { filterConversations, groupClusterTasks, type ClusterGroup } from '../src/lib/conversationList';
import { resolveDesktopPreviews } from '../src/state/desktopPreviewActivity';
import type { SidebarAgentHubSlice, SidebarProductSlice } from '../src/state/sidebarStoreSlice';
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

  it('expires stale Codex subagents while keeping live siblings active and reactivates only when new activity arrives', () => {
    const staleAt = now - 35 * minute;
    const staleSub: RemoteSubagentInfo = {
      id: 'sub-stale', providerSessionId: 'sub-stale-1', title: 'Stale Worker',
      executionState: 'running', lastActivityAtMs: staleAt,
    };
    const liveSub: RemoteSubagentInfo = {
      id: 'sub-live', providerSessionId: 'sub-live-1', title: 'Live Worker',
      executionState: 'running', lastActivityAtMs: now,
    };
    const waitingSub: RemoteSubagentInfo = {
      id: 'sub-wait', providerSessionId: 'sub-wait-1', title: 'Approval Worker',
      executionState: 'awaiting_permission', lastActivityAtMs: staleAt,
    };
    const parentCand: RemoteDiscoveryCandidate = {
      ...candidate, providerSessionId: 'parent-sub-combo', lastActivityAtMs: staleAt,
      subagents: [staleSub, liveSub, waitingSub],
    };
    const parentBinding: RemoteSessionInfo = { ...binding, hubSessionId: 'hub-sub-combo', providerSessionId: 'parent-sub-combo' };

    // Frame 1: stale parent and staleSub expire via same-runner delta against liveSub, while liveSub and waitingSub stay active.
    const frame1Runners = [{ ...runner, candidates: [parentCand] }];
    const frame1Sessions = enrichSessionsWithRunners([parentBinding], frame1Runners);
    const frame1 = resolveDesktopPreviews(frame1Runners, frame1Sessions, now);
    expect(frame1.runners[0]!.candidates[0]!.executionState).toBe('unknown');
    expect(frame1.runners[0]!.candidates[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'running', 'awaiting_permission']);
    expect(frame1.sessions[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'running', 'awaiting_permission']);
    expect(frame1.nextExpiry).toBe(now + 30 * minute);
    expect(resolveRemoteSubagentFamily(frame1.runners, frame1.sessions, frame1.sessions[0]!)?.runningCount).toBe(1);
    expect(buildAgentHubSidebarModel({ ...filters, ...frame1, isEn: true }).activeCount).toBe(1);

    // Frame 1b: liveSub remains active with unchanged timestamp -> keeps original +30m expiry while staleSub stays expired.
    const frame1b = resolveDesktopPreviews(frame1Runners, frame1Sessions, now + 2 * minute, frame1.observations);
    expect(frame1b.runners[0]!.candidates[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'running', 'awaiting_permission']);
    expect(frame1b.nextExpiry).toBe(now + 30 * minute);

    // Frame 2: liveSub disappears (finished) while staleSub's timestamp is unchanged -> staleSub stays expired (no resurrection).
    const frame2Runners = [{ ...runner, candidates: [{ ...parentCand, subagents: [staleSub, waitingSub] }] }];
    const frame2Sessions = enrichSessionsWithRunners([parentBinding], frame2Runners);
    const frame2 = resolveDesktopPreviews(frame2Runners, frame2Sessions, now + 5 * minute, frame1b.observations);
    expect(frame2.runners[0]!.candidates[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'awaiting_permission']);
    expect(frame2.sessions[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'awaiting_permission']);
    expect(frame2.nextExpiry).toBe(Infinity);
    expect(resolveRemoteSubagentFamily(frame2.runners, frame2.sessions, frame2.sessions[0]!)?.runningCount).toBe(0);

    // Frame 3: staleSub receives strictly newer activity while liveSub is active -> staleSub reactivates with a fresh 30m window; parent stays expired.
    const revivedSub: RemoteSubagentInfo = { ...staleSub, lastActivityAtMs: now + 6 * minute };
    const frame3Runners = [{ ...runner, candidates: [{ ...parentCand, subagents: [revivedSub, liveSub, waitingSub] }] }];
    const frame3Sessions = enrichSessionsWithRunners([parentBinding], frame3Runners);
    const frame3 = resolveDesktopPreviews(frame3Runners, frame3Sessions, now + 6 * minute, frame2.observations);
    expect(frame3.runners[0]!.candidates[0]!.executionState).toBe('unknown');
    expect(frame3.runners[0]!.candidates[0]!.subagents!.map(s => s.executionState)).toEqual(['running', 'running', 'awaiting_permission']);
    expect(frame3.sessions[0]!.subagents!.map(s => s.executionState)).toEqual(['running', 'running', 'awaiting_permission']);
    expect(frame3.nextExpiry).toBe(now + 36 * minute);
    expect(resolveRemoteSubagentFamily(frame3.runners, frame3.sessions, frame3.sessions[0]!)?.runningCount).toBe(2);

    // Frame 4: at +36m both subagents reach client-clock expiry, while awaiting_permission subagent remains intact.
    const frame4 = resolveDesktopPreviews(frame3Runners, frame3Sessions, now + 36 * minute, frame3.observations);
    expect(frame4.runners[0]!.candidates[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'unknown', 'awaiting_permission']);
    expect(frame4.sessions[0]!.subagents!.map(s => s.executionState)).toEqual(['unknown', 'unknown', 'awaiting_permission']);
    expect(frame4.nextExpiry).toBe(Infinity);
    expect(resolveRemoteSubagentFamily(frame4.runners, frame4.sessions, frame4.sessions[0]!)?.runningCount).toBe(0);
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

describe('Antigravity cluster path folding, location metadata, and search-clear reset', () => {
  afterEach(() => {
    harnessBox.current = null;
  });

  it('folds mixed-case Windows drive paths into one cluster while keeping POSIX case sensitivity', () => {
    const winRunner: RemoteRunnerInfo = {
      ...runner,
      id: 'win-pc',
      deviceName: 'Win-Desktop',
      workspaceLabels: { 'ws-osmat': 'd:/workspace/osmat' },
      candidates: [
        { ...candidate, provider: 'antigravity', providerSessionId: 'w1', title: 'Cluster: Build', workspacePath: 'D:\\Workspace\\Osmat\\', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'w2', title: 'Cluster: Test', workspacePath: 'd:/workspace/osmat', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'dot', title: 'Cluster: Ignored', workspacePath: './', executionState: 'idle', desktopActive: false },
      ],
    };
    const posixRunner: RemoteRunnerInfo = {
      ...runner,
      id: 'mac-pc',
      deviceName: 'MacBook-Office',
      candidates: [
        { ...candidate, provider: 'antigravity', providerSessionId: 'p1', title: 'Cluster: Lint', workspacePath: '/Workspace/Osmat', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'p2', title: 'Cluster: Docs', workspacePath: '/workspace/osmat', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'h1', title: 'Cluster: Home Upper A', workspacePath: '~/Repo', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'h2', title: 'Cluster: Home Upper B', workspacePath: '~/Repo/', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'h3', title: 'Cluster: Home Lower', workspacePath: '~/repo', executionState: 'idle', desktopActive: false },
      ],
    };
    const winBound = enrichSessionsWithRunners(
      [{ ...binding, agent: 'antigravity', runnerId: 'win-pc', hubSessionId: 'hub-w1', providerSessionId: 'w3', title: 'Cluster: Audit', workspacePath: 'ws-osmat', executionState: 'idle' }],
      [winRunner, posixRunner],
    );
    const { items } = buildAgentHubSidebarModel({ ...filters, runners: [winRunner, posixRunner], sessions: winBound });
    const entries = groupClusterTasks(items);

    const winCluster = entries.find((e): e is ClusterGroup => e.kind === 'cluster' && e.members[0]?.runnerId === 'win-pc');
    expect(winCluster).toBeDefined();
    expect(winCluster!.key).toBe(JSON.stringify(['cluster', 'win-pc', 'd:/workspace/osmat']));
    expect(winCluster!.members.map(m => m.providerSessionId).sort()).toEqual(['w1', 'w2', 'w3']);

    // POSIX `~/Repo` + `~/Repo/` group together with original case, while `~/repo` stays separate
    const homeCluster = entries.find((e): e is ClusterGroup => e.kind === 'cluster' && e.members[0]?.runnerId === 'mac-pc');
    expect(homeCluster).toBeDefined();
    expect(homeCluster!.key).toBe(JSON.stringify(['cluster', 'mac-pc', '~/Repo']));
    expect(homeCluster!.members.map(m => m.providerSessionId).sort()).toEqual(['h1', 'h2']);

    // `./` normalizes to `.` and is not grouped; POSIX absolute & `~/` paths preserve case sensitivity
    expect(entries.filter(e => e.kind === 'cluster')).toHaveLength(2);
    const posixSingles = entries.filter(e => e.kind !== 'cluster' && e.runnerId === 'mac-pc');
    expect(posixSingles.map(e => e.providerSessionId).sort()).toEqual(['h3', 'p1', 'p2']);
    expect(entries.some(e => e.kind !== 'cluster' && e.providerSessionId === 'dot')).toBe(true);
  });

  it('keeps workstation and folder visible across live, selected, expanded, and archived SidebarClusterRow states', () => {
    const makeCluster = (id: string, deviceName: string, workspacePath: string): ClusterGroup => {
      const r: RemoteRunnerInfo = {
        ...runner,
        id,
        deviceName,
        candidates: [
          { ...candidate, provider: 'antigravity', providerSessionId: `${id}-1`, title: 'Cluster: Audit', workspacePath, executionState: 'running', desktopActive: false },
          { ...candidate, provider: 'antigravity', providerSessionId: `${id}-2`, title: 'Cluster: Fix', workspacePath, executionState: 'idle', desktopActive: false },
        ],
      };
      const { items } = buildAgentHubSidebarModel({ ...filters, runners: [r], sessions: [], isEn: false });
      return groupClusterTasks(items)[0] as ClusterGroup;
    };

    const macCluster = makeCluster('mac', 'MacBook-Office', '/work/osmat');
    const winCluster = makeCluster('win', 'Win-Desktop', 'D:/Workspace/osmat');

    const macHtml = renderToStaticMarkup(createElement(SidebarClusterRow, {
      group: macCluster, expanded: false, isEn: false, showDevice: true, showArchived: false,
      onToggle: () => {}, renderRow: () => null,
    }));
    const winHtml = renderToStaticMarkup(createElement(SidebarClusterRow, {
      group: winCluster, expanded: false, isEn: false, showDevice: true, showArchived: false,
      onToggle: () => {}, renderRow: () => null,
    }));
    expect(macHtml).not.toBe(winHtml);
    expect(macHtml).toContain('title="MacBook-Office · osmat · 1 运行中"');
    expect(macHtml).toContain('>MacBook-Office · osmat · 1 运行中</span>');
    expect(winHtml).toContain('title="Win-Desktop · osmat · 1 运行中"');
    expect(winHtml).toContain('>Win-Desktop · osmat · 1 运行中</span>');

    // Single workstation (showDevice=false) still keeps folder name visible
    const singleDeviceHtml = renderToStaticMarkup(createElement(SidebarClusterRow, {
      group: macCluster, selected: macCluster.members[0], expanded: false, isEn: true, showDevice: false, showArchived: false,
      onToggle: () => {}, renderRow: () => null,
    }));
    expect(singleDeviceHtml).toContain('title="osmat · 1 live · Audit"');
    expect(singleDeviceHtml).toContain('>osmat · 1 live · Audit</span>');

    // Expanded with a selected child omits duplicate selected child label from header metadata
    const expandedSelectedHtml = renderToStaticMarkup(createElement(SidebarClusterRow, {
      group: macCluster, selected: macCluster.members[0], expanded: true, isEn: true, showDevice: false, showArchived: false,
      onToggle: () => {}, renderRow: (_member, label) => createElement('div', { key: label }, label),
    }));
    expect(expandedSelectedHtml).toContain('title="osmat · 1 live"');
    expect(expandedSelectedHtml).toContain('>osmat · 1 live</span>');

    // Archived clusters suppress live/waiting activity counts while retaining location
    const archivedHtml = renderToStaticMarkup(createElement(SidebarClusterRow, {
      group: macCluster, expanded: false, isEn: false, showDevice: true, showArchived: true,
      onToggle: () => {}, renderRow: () => null,
    }));
    expect(archivedHtml).toContain('title="MacBook-Office · osmat"');
    expect(archivedHtml).toContain('>MacBook-Office · osmat</span>');
    expect(archivedHtml).not.toContain('运行中');
    expect(archivedHtml).not.toContain('待处理');
  });

  it('resets cluster expandedOverrides when clicking the clear-search button', () => {
    const findEl = (node: ReactNode, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findEl(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      const el = node as ReactElement<Record<string, unknown>>;
      if (pred(el)) return el;
      return findEl(el.props.children as ReactNode, pred);
    };

    const clusterRunner: RemoteRunnerInfo = {
      ...runner,
      id: 'pc-1',
      deviceName: 'Workstation',
      candidates: [
        { ...candidate, provider: 'antigravity', providerSessionId: 'c1', title: 'Cluster: Task A', workspacePath: '/work/osmat', executionState: 'idle', desktopActive: false },
        { ...candidate, provider: 'antigravity', providerSessionId: 'c2', title: 'Cluster: Task B', workspacePath: '/work/osmat', executionState: 'idle', desktopActive: false },
      ],
    };

    let query = 'Task';
    const setSessionSearchQuery = vi.fn((next: string) => { query = next; });
    const panelFn = (SidebarAgentHubPanel as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
    harnessBox.current = h;

    const renderPanel = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      const productSlice: SidebarProductSlice = {
        sessions: [],
        sessionsUnavailable: false,
        activeSessionId: '',
        gatewayBaseUrl: 'http://127.0.0.1:4391',
        connectionMode: 'platform-gateway',
        sessionFilter: 'all',
        sessionSearchQuery: query,
        streamingSessionId: undefined,
        pendingApproval: null,
        pendingApprovals: [],
        searchJumpEntryId: undefined,
        hasJumpToSessionEntry: false,
        setSessionSearchQuery,
        setSessionFilter: () => {},
        selectSession: () => {},
        setDrawerOpen: () => {},
        pushToast: () => {},
        archiveSession: async () => true,
        renameSession: async () => {},
        togglePinSession: async () => {},
        exportSessionMarkdown: async () => {},
        deleteSession: async () => {},
        refreshBootstrap: async () => {},
        jumpToSessionEntry: async () => {},
      };
      const agentHubSlice: SidebarAgentHubSlice = {
        runners: [clusterRunner],
        sessions: [],
        activeTarget: null,
        activeSessionProviderId: undefined,
        activeSessionAgent: undefined,
        loading: false,
        error: null,
        endpointKey: 'ep-1',
        verifiedLocalRunnerId: undefined,
        streamConnected: true,
        hydratingRunnerIds: new Set(),
        hasActiveRetry: false,
        allPendingApprovals: [],
        allPendingQuestions: [],
        pendingCountForSession: () => 0,
        selectRemoteSession: () => {},
        clearRemoteTarget: () => {},
        resumeCandidate: async () => null,
      };
      return panelFn({ productSlice, agentHubSlice });
    };

    const getClusterRow = (tree: ReactNode) => {
      const vlist = findEl(tree, el => el.type === SidebarVirtualList);
      expect(vlist).not.toBeNull();
      const items = vlist!.props.items as Array<ClusterGroup>;
      const renderItem = vlist!.props.renderItem as (entry: ClusterGroup) => ReactElement<Record<string, unknown>>;
      return renderItem(items[0]!);
    };

    const tree1 = renderPanel();
    const row1 = getClusterRow(tree1);
    expect(row1.type).toBe(SidebarClusterRow);
    expect(row1.props.expanded).toBe(true);
    expect(row1.props.showArchived).toBe(false);

    // Manually record an expanded override for the cluster
    (row1.props.onToggle as (key: string, open: boolean) => void)((row1.props.group as ClusterGroup).key, true);

    // Click the clear-search button
    const clearBtn = findEl(tree1, el => el.type === 'button' && el.props.className === 'remote-search-clear');
    expect(clearBtn).not.toBeNull();
    (clearBtn!.props.onClick as () => void)();
    expect(setSessionSearchQuery).toHaveBeenCalledWith('');

    // Re-render with cleared query: expandedOverrides must have been reset so cluster collapses
    const tree2 = renderPanel();
    const row2 = getClusterRow(tree2);
    expect(row2.props.expanded).toBe(false);
  });
});
