import { describe, expect, it } from 'vitest';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';

const RUNNER: RemoteRunnerInfo = {
  id: 'ws-1',
  deviceName: 'Studio-PC',
  online: true,
  hostGeneration: 'g1',
  workspaces: ['/ws/app'],
  workspaceLabels: { '/ws/app': 'App' },
  remoteFsSupported: false,
  candidates: [],
};

function makeSession(overrides: Partial<RemoteSessionInfo> & { hubSessionId: string }): RemoteSessionInfo {
  return {
    runnerId: 'ws-1',
    providerSessionId: 'prov-1',
    title: 'Shared Session',
    agent: 'codex',
    workspacePath: '/ws/app',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    hostGeneration: 'g1',
    lastActivityAtMs: 1000,
    ...overrides,
  };
}

function runDedup(
  sessions: RemoteSessionInfo[],
  pendingByHub: Record<string, number> = {},
) {
  return buildAgentHubSidebarModel({
    runners: [RUNNER],
    sessions,
    selectedRunnerId: 'ws-1',
    selectedAgentId: 'all',
    searchQuery: '',
    pendingCountForSession: (_runnerId, hubSessionId) => pendingByHub[hubSessionId] ?? 0,
  });
}

describe('buildAgentHubSidebarModel bound session deduplication priority', () => {
  it('keeps running or waiting controlled binding over newer idle read-only duplicate in both input orders', () => {
    const liveRunning = makeSession({
      hubSessionId: 'hub-live',
      controlConnected: true,
      executionState: 'running',
      currentTurnId: 'turn-1',
      lastActivityAtMs: 1000,
    });
    const readonlyIdle = makeSession({
      hubSessionId: 'hub-readonly',
      controlConnected: false,
      executionState: 'idle',
      lastActivityAtMs: 2000,
    });

    for (const ordered of [[liveRunning, readonlyIdle], [readonlyIdle, liveRunning]]) {
      const model = runDedup(ordered, { 'hub-live': 1 });
      expect(model.items).toHaveLength(1);
      expect(model.items[0]).toMatchObject({
        hubSessionId: 'hub-live',
        controlConnected: true,
        pendingCount: 1,
      });
      expect(model.items[0]?.status.dotClass).toBe('waiting');
    }
  });

  it('prefers controlConnected when statusPriority is equal even if read-only copy has newer timestamp', () => {
    const controlledRunning = makeSession({
      hubSessionId: 'hub-ctrl',
      controlConnected: true,
      executionState: 'running',
      lastActivityAtMs: 1000,
    });
    const readonlyRunning = makeSession({
      hubSessionId: 'hub-ro-run',
      controlConnected: false,
      desktopActive: true,
      executionState: 'running',
      lastActivityAtMs: 5000,
    });

    for (const ordered of [[controlledRunning, readonlyRunning], [readonlyRunning, controlledRunning]]) {
      const model = runDedup(ordered);
      expect(model.items).toHaveLength(1);
      expect(model.items[0]?.hubSessionId).toBe('hub-ctrl');
      expect(model.items[0]?.controlConnected).toBe(true);
    }
  });

  it('prefers higher pendingCount over newer lastActivityAtMs when statusPriority and controlConnected match', () => {
    const morePending = makeSession({
      hubSessionId: 'hub-p2',
      controlConnected: true,
      executionState: 'waiting_approval',
      lastActivityAtMs: 1000,
    });
    const lessPending = makeSession({
      hubSessionId: 'hub-p1',
      controlConnected: true,
      executionState: 'waiting_approval',
      lastActivityAtMs: 5000,
    });

    for (const ordered of [[morePending, lessPending], [lessPending, morePending]]) {
      const model = runDedup(ordered, { 'hub-p2': 2, 'hub-p1': 1 });
      expect(model.items).toHaveLength(1);
      expect(model.items[0]?.hubSessionId).toBe('hub-p2');
      expect(model.items[0]?.pendingCount).toBe(2);
    }
  });

  it('falls back to newer lastActivityAtMs and deterministic key order on full ties', () => {
    const older = makeSession({ hubSessionId: 'hub-a', lastActivityAtMs: 1000 });
    const newer = makeSession({ hubSessionId: 'hub-b', lastActivityAtMs: 3000 });
    for (const ordered of [[older, newer], [newer, older]]) {
      expect(runDedup(ordered).items[0]?.hubSessionId).toBe('hub-b');
    }

    const tieA = makeSession({ hubSessionId: 'hub-a', lastActivityAtMs: 2000 });
    const tieB = makeSession({ hubSessionId: 'hub-b', lastActivityAtMs: 2000 });
    expect(runDedup([tieA, tieB]).items[0]?.hubSessionId).toBe('hub-a');
    expect(runDedup([tieB, tieA]).items[0]?.hubSessionId).toBe('hub-a');
  });
});

describe('buildAgentHubSidebarModel skipped bound session candidate visibility', () => {
  it('keeps a live Codex discovery candidate visible when an untitled idle binding is skipped during discoveryPending', () => {
    const providerSessionId = '019c1111-2222-7333-8444-555566667777';
    const pendingRunner: RemoteRunnerInfo = {
      ...RUNNER,
      localDirect: true,
      discoveryPending: true,
      hasFullDiscovery: false,
      candidates: [
        {
          provider: 'codex',
          providerSessionId,
          workspacePath: '/ws/app',
          title: 'Active Codex Task',
          executionState: 'running',
          desktopActive: true,
          lastActivityAtMs: 5000,
        },
      ],
    };
    const skippedBound = makeSession({
      hubSessionId: 'hub-idle-pending',
      providerSessionId,
      title: 'hub-idle-pending',
      hasExplicitTitle: false,
      lastActivityAtMs: undefined,
      executionState: 'idle',
      desktopActive: false,
    });

    const model = buildAgentHubSidebarModel({
      runners: [pendingRunner],
      sessions: [skippedBound],
      selectedRunnerId: 'ws-1',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      kind: 'candidate',
      providerSessionId,
      title: 'Active Codex Task',
      executionState: 'running',
      desktopActive: true,
    });
  });

  it('keeps an archived idle candidate hidden even when its bound session is skipped', () => {
    const providerSessionId = 'prov-archived-idle';
    const runnerWithArchived: RemoteRunnerInfo = {
      ...RUNNER,
      discoveryPending: true,
      candidates: [
        {
          provider: 'codex',
          providerSessionId,
          workspacePath: '/ws/app',
          title: 'Archived Idle Task',
          archived: true,
          executionState: 'idle',
          desktopActive: false,
        },
      ],
    };
    const skippedBound = makeSession({
      hubSessionId: 'hub-archived',
      providerSessionId,
      hasExplicitTitle: false,
      lastActivityAtMs: undefined,
      executionState: 'idle',
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerWithArchived],
      sessions: [skippedBound],
      selectedRunnerId: 'ws-1',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.items).toHaveLength(0);
  });

  it('registers providerKey for an emitted bound session and suppresses its duplicate discovery candidate', () => {
    const providerSessionId = 'prov-emitted-1';
    const runnerWithDupCandidate: RemoteRunnerInfo = {
      ...RUNNER,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: providerSessionId.toUpperCase(),
          workspacePath: '/ws/app',
          title: 'Duplicate Candidate Title',
          executionState: 'running',
          desktopActive: true,
        },
      ],
    };
    const emittedBound = makeSession({
      hubSessionId: 'hub-emitted',
      providerSessionId,
      title: 'Emitted Bound Title',
      hasExplicitTitle: true,
      lastActivityAtMs: 4000,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerWithDupCandidate],
      sessions: [emittedBound],
      selectedRunnerId: 'ws-1',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      kind: 'bound',
      hubSessionId: 'hub-emitted',
      providerSessionId,
      title: 'Emitted Bound Title',
    });
  });

  it('keeps a live candidate visible when an archived idle bound session shares the same providerKey', () => {
    const providerSessionId = 'prov-archived-then-live';
    const runnerWithArchivedAndLive: RemoteRunnerInfo = {
      ...RUNNER,
      candidates: [
        {
          provider: 'codex',
          providerSessionId,
          workspacePath: '/ws/app',
          title: 'Stale Archived Entry',
          archived: true,
          executionState: 'idle',
          desktopActive: false,
        },
        {
          provider: 'codex',
          providerSessionId,
          workspacePath: '/ws/app',
          title: 'Resumed Live Entry',
          archived: true,
          executionState: 'running',
          desktopActive: true,
          lastActivityAtMs: 8000,
        },
      ],
    };
    const archivedIdleBound = makeSession({
      hubSessionId: 'hub-archived-idle',
      providerSessionId,
      title: 'Archived Bound',
      hasExplicitTitle: true,
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 2000,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerWithArchivedAndLive],
      sessions: [archivedIdleBound],
      selectedRunnerId: 'ws-1',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      kind: 'candidate',
      providerSessionId,
      title: 'Resumed Live Entry',
      executionState: 'running',
      desktopActive: true,
    });
  });
});
