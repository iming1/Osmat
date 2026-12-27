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
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { subagentLabels } from '../src/lib/agenthubSubagentHelpers';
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
