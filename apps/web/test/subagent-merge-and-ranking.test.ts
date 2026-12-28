import { describe, expect, it } from 'vitest';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { isBetterBoundRemoteSession, mergeSubagentLists } from '../src/lib/agenthubSubagentHelpers';
import { resolveRemoteSubagentFamily } from '../src/lib/agenthubSubagentTree';

function makeRunner(
  id: string,
  candidates: RemoteDiscoveryCandidate[] = [],
  extra?: Partial<RemoteRunnerInfo>,
): RemoteRunnerInfo {
  return {
    id,
    deviceName: `Device ${id}`,
    online: true,
    hostGeneration: 'gen-2',
    workspaces: ['ws-repo-0123456789abcdef'],
    workspaceLabels: { 'ws-repo-0123456789abcdef': 'D:/repo' },
    remoteFsSupported: true,
    candidates,
    ...extra,
  };
}

function makeSession(
  overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
): RemoteSessionInfo {
  return {
    title: `Session ${overrides.hubSessionId}`,
    agent: 'antigravity',
    workspacePath: 'ws-repo-0123456789abcdef',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-2',
    online: true,
    lastActivityAtMs: 1_000,
    ...overrides,
  };
}

describe('Subagent list merging and duplicate binding ranking', () => {
  it('merges fresh /hello candidate subagents when bound session has empty subagents: []', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-empty',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Parent With Fresh Candidate Subagent',
      provider: 'antigravity',
      lastActivityAtMs: 5_000,
      subagents: [
        {
          id: 'fresh-sub-1',
          providerSessionId: 'antigravity_fresh-sub-1',
          title: 'Fresh Worker 1',
          executionState: 'running',
          lastActivityAtMs: 5_200,
        },
      ],
    };
    const runner = makeRunner('pc-1', [parentCand]);
    const boundParent = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-empty',
      providerSessionId: 'antigravity_parent-empty',
      subagents: [],
    });

    const enriched = enrichSessionsWithRunners([boundParent], [runner]);
    expect(enriched[0]?.subagents).toHaveLength(1);
    expect(enriched[0]?.subagents?.[0]?.providerSessionId).toBe('antigravity_fresh-sub-1');
    expect(enriched[0]?.subagents?.[0]?.executionState).toBe('running');

    const sidebar = buildAgentHubSidebarModel({
      runners: [runner],
      sessions: enriched,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(sidebar.items).toHaveLength(1);
    expect(sidebar.items[0]?.childItems).toHaveLength(1);
    expect(sidebar.items[0]?.childItems?.[0]?.providerSessionId).toBe('antigravity_fresh-sub-1');
    expect(sidebar.items[0]?.childItems?.[0]?.status.dotClass).toBe('running');
  });

  it('merges stale bound subagent subset with fresh candidate subagents and updates fresher state/timestamp', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-stale',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Parent With Stale Subset',
      provider: 'antigravity',
      lastActivityAtMs: 6_000,
      subagents: [
        {
          id: 'sub-1',
          providerSessionId: 'ag_sub-1',
          title: 'Candidate Title 1',
          executionState: 'running',
          lastActivityAtMs: 6_100,
        },
        {
          id: 'sub-2',
          providerSessionId: 'antigravity_sub-2',
          title: 'New Candidate Sub 2',
          executionState: 'awaiting_input',
          lastActivityAtMs: 6_200,
        },
      ],
    };
    const runner = makeRunner('pc-1', [parentCand]);
    const boundParent = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-stale',
      providerSessionId: 'antigravity_parent-stale',
      subagents: [
        {
          id: 'sub-1',
          providerSessionId: 'antigravity_sub-1',
          title: 'Bound Title 1',
          executionState: 'idle',
          lastActivityAtMs: 2_000,
        },
      ],
    });

    const enriched = enrichSessionsWithRunners([boundParent], [runner]);
    expect(enriched[0]?.subagents).toHaveLength(2);
    const sub1 = enriched[0]?.subagents?.find((s) => s.providerSessionId === 'antigravity_sub-1');
    const sub2 = enriched[0]?.subagents?.find((s) => s.providerSessionId === 'antigravity_sub-2');
    expect(sub1?.title).toBe('Bound Title 1');
    expect(sub1?.executionState).toBe('running');
    expect(sub1?.lastActivityAtMs).toBe(6_100);
    expect(sub2?.executionState).toBe('awaiting_input');

    // Empty/absent subagents on both sides stays undefined
    const noSubSession = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-no-sub',
      providerSessionId: 'antigravity_no-sub',
      subagents: [],
    });
    const enrichedEmpty = enrichSessionsWithRunners([noSubSession], [runner]);
    expect(enrichedEmpty[0]?.subagents).toBeUndefined();
  });

  it('ranks live gen-2 parent and child bindings above stale gen-1 gatewayHistory bindings in resolveRemoteSubagentFamily', () => {
    const runner = makeRunner('pc-1', [], { hostGeneration: 'gen-2', online: true });

    const staleParent = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-old',
      providerSessionId: 'antigravity_parent-dup',
      title: 'Stale Gen-1 Parent',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
      lastActivityAtMs: 9_000,
      subagents: [
        { id: 'child-dup', providerSessionId: 'antigravity_child-dup', title: 'Child Dup', executionState: 'idle' },
      ],
    });
    const liveParent = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-live',
      providerSessionId: 'antigravity_parent-dup',
      title: 'Live Gen-2 Parent',
      hostGeneration: 'gen-2',
      gatewayHistory: false,
      online: true,
      executionState: 'running',
      lastActivityAtMs: 5_000,
      subagents: [
        { id: 'child-dup', providerSessionId: 'antigravity_child-dup', title: 'Child Dup', executionState: 'running' },
      ],
    });

    const staleChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child-old',
      providerSessionId: 'antigravity_child-dup',
      parentProviderSessionId: 'antigravity_parent-dup',
      title: 'Stale Gen-1 Child',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
      lastActivityAtMs: 9_500,
    });
    const liveChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child-live',
      providerSessionId: 'antigravity_child-dup',
      parentProviderSessionId: 'antigravity_parent-dup',
      title: 'Live Gen-2 Child',
      hostGeneration: 'gen-2',
      gatewayHistory: false,
      online: true,
      executionState: 'running',
      lastActivityAtMs: 5_500,
    });

    // Stale gen-1 bindings intentionally ordered BEFORE live gen-2 bindings
    const sessions = [staleParent, liveParent, staleChild, liveChild];

    const fromChild = resolveRemoteSubagentFamily([runner], sessions, liveChild);
    expect(fromChild).not.toBeNull();
    expect(fromChild!.isViewingSubagent).toBe(true);
    expect(fromChild!.parentHubSessionId).toBe('hub-parent-live');
    expect(fromChild!.parentTitle).toBe('Live Gen-2 Parent');
    expect(fromChild!.subagents).toHaveLength(1);
    expect(fromChild!.subagents[0]?.hubSessionId).toBe('hub-child-live');
    expect(fromChild!.subagents[0]?.isRunning).toBe(true);
    expect(fromChild!.runningCount).toBe(1);

    const fromParent = resolveRemoteSubagentFamily([runner], sessions, liveParent);
    expect(fromParent).not.toBeNull();
    expect(fromParent!.isViewingSubagent).toBe(false);
    expect(fromParent!.parentHubSessionId).toBe('hub-parent-live');
    expect(fromParent!.subagents).toHaveLength(1);
    expect(fromParent!.subagents[0]?.hubSessionId).toBe('hub-child-live');
    expect(fromParent!.subagents[0]?.isRunning).toBe(true);
    expect(fromParent!.runningCount).toBe(1);
  });

  it('ranks explicit-parent child bindings without declared parent.subagents above stale gen-1 duplicates', () => {
    const runner = makeRunner('pc-1', [], { hostGeneration: 'gen-2', online: true });
    const liveParent = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-explicit',
      providerSessionId: 'antigravity_parent-explicit',
      title: 'Explicit Parent',
      hostGeneration: 'gen-2',
      online: true,
    });
    const staleChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child-exp-old',
      providerSessionId: 'antigravity_child-exp',
      parentProviderSessionId: 'antigravity_parent-explicit',
      title: 'Stale Child',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
    });
    const liveChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child-exp-live',
      providerSessionId: 'antigravity_child-exp',
      parentProviderSessionId: 'antigravity_parent-explicit',
      title: 'Live Child',
      hostGeneration: 'gen-2',
      online: true,
      executionState: 'running',
    });

    const family = resolveRemoteSubagentFamily([runner], [liveParent, staleChild, liveChild], liveParent);
    expect(family).not.toBeNull();
    expect(family!.subagents).toHaveLength(1);
    expect(family!.subagents[0]?.hubSessionId).toBe('hub-child-exp-live');
    expect(family!.subagents[0]?.isRunning).toBe(true);
    expect(family!.runningCount).toBe(1);
  });

  it('mergeSubagentLists returns undefined when both lists are empty/absent and preserves newer bound state over older candidate', () => {
    expect(mergeSubagentLists('pc-1', 'antigravity', undefined, undefined)).toBeUndefined();
    expect(mergeSubagentLists('pc-1', 'antigravity', [], [])).toBeUndefined();

    const merged = mergeSubagentLists(
      'pc-1',
      'antigravity',
      [{ id: 's1', providerSessionId: 'antigravity_s1', title: 'Bound S1', executionState: 'running', lastActivityAtMs: 5_000 }],
      [{ id: 's1', providerSessionId: 'ag_s1', title: 'Older Cand S1', executionState: 'idle', lastActivityAtMs: 3_000, model: 'gemini-2.5-pro' }],
    );
    expect(merged).toHaveLength(1);
    expect(merged![0]).toMatchObject({
      providerSessionId: 'antigravity_s1',
      title: 'Bound S1',
      executionState: 'running',
      lastActivityAtMs: 5_000,
      model: 'gemini-2.5-pro',
    });

    // Fresher candidate settled state supersedes older bound running state
    const settled = mergeSubagentLists(
      'pc-1',
      'antigravity',
      [{ id: 's1', providerSessionId: 'antigravity_s1', executionState: 'running', lastActivityAtMs: 5_000 }],
      [{ id: 's1', providerSessionId: 'ag_s1', executionState: 'idle', lastActivityAtMs: 7_000 }],
    );
    expect(settled).toHaveLength(1);
    expect(settled![0]?.executionState).toBe('idle');
    expect(settled![0]?.lastActivityAtMs).toBe(7_000);
  });

  it('isBetterBoundRemoteSession ranks by hostGeneration, online non-history, live state, lastActivityAtMs, and hubSessionId', () => {
    const base = makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-b', hostGeneration: 'gen-2', online: true, executionState: 'idle', lastActivityAtMs: 1_000 });
    const staleGen = makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-a', hostGeneration: 'gen-1', online: true, executionState: 'waiting_approval', lastActivityAtMs: 9_000 });
    expect(isBetterBoundRemoteSession(base, staleGen, 'gen-2')).toBe(true);
    expect(isBetterBoundRemoteSession(staleGen, base, 'gen-2')).toBe(false);

    // Equal or absent hostGeneration: online non-history beats offline gatewayHistory
    const offlineHist = makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-a', hostGeneration: 'gen-2', gatewayHistory: true, online: false, executionState: 'running', lastActivityAtMs: 9_000 });
    expect(isBetterBoundRemoteSession(base, offlineHist, undefined)).toBe(true);

    // Live state precedence: waiting > running/desktopActive > controlConnected > idle
    const waiting = { ...base, hubSessionId: 'hub-z', executionState: 'awaiting_permission' };
    const running = { ...base, hubSessionId: 'hub-y', executionState: 'running' };
    const desktopActive = { ...base, hubSessionId: 'hub-x', executionState: 'idle', desktopActive: true };
    const controlled = { ...base, hubSessionId: 'hub-w', executionState: 'idle', controlConnected: true };
    expect(isBetterBoundRemoteSession(waiting, running, 'gen-2')).toBe(true);
    expect(isBetterBoundRemoteSession(running, controlled, 'gen-2')).toBe(true);
    expect(isBetterBoundRemoteSession(desktopActive, controlled, 'gen-2')).toBe(true);
    expect(isBetterBoundRemoteSession(controlled, base, 'gen-2')).toBe(true);

    // Same live state -> controlConnected, then lastActivityAtMs, then lexicographic hubSessionId
    const runningControlled = { ...running, hubSessionId: 'hub-z2', controlConnected: true };
    expect(isBetterBoundRemoteSession(runningControlled, running, 'gen-2')).toBe(true);
    const newerIdle = { ...base, hubSessionId: 'hub-z3', lastActivityAtMs: 2_000 };
    expect(isBetterBoundRemoteSession(newerIdle, base, 'gen-2')).toBe(true);
    const lexSmaller = { ...base, hubSessionId: 'hub-a' };
    expect(isBetterBoundRemoteSession(lexSmaller, base, 'gen-2')).toBe(true);
    expect(isBetterBoundRemoteSession(base, lexSmaller, 'gen-2')).toBe(false);
  });

  it('keeps identical providerSessionId isolated across different runners when merging subagents', () => {
    const runnerA = makeRunner('pc-a', [
      {
        providerSessionId: 'antigravity_shared',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Runner A Parent',
        provider: 'antigravity',
        subagents: [{ id: 'sub-a', providerSessionId: 'antigravity_sub-a', title: 'Sub A', executionState: 'running' }],
      },
    ]);
    const runnerB = makeRunner('pc-b', [
      {
        providerSessionId: 'antigravity_shared',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Runner B Parent',
        provider: 'antigravity',
        subagents: [{ id: 'sub-b', providerSessionId: 'antigravity_sub-b', title: 'Sub B', executionState: 'idle' }],
      },
    ]);
    const sessA = makeSession({ runnerId: 'pc-a', hubSessionId: 'hub-a', providerSessionId: 'antigravity_shared', subagents: [] });
    const sessB = makeSession({ runnerId: 'pc-b', hubSessionId: 'hub-b', providerSessionId: 'antigravity_shared', subagents: [] });

    const enriched = enrichSessionsWithRunners([sessA, sessB], [runnerA, runnerB]);
    expect(enriched[0]?.subagents?.map((s) => s.providerSessionId)).toEqual(['antigravity_sub-a']);
    expect(enriched[1]?.subagents?.map((s) => s.providerSessionId)).toEqual(['antigravity_sub-b']);
  });
});
