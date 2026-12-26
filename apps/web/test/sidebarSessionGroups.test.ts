import { describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import type { Conversation } from '../src/lib/conversationList';
import {
  buildGroupedSidebarEntries,
  resolveConversationGroupId,
  sidebarGroupedEntryKey,
} from '../src/lib/sidebarSessionGroups';

function makeLocal(id: string, title: string, groupId?: string | null): Conversation {
  const session: PersistentChatSession = {
    sessionId: id,
    title,
    pinned: false,
    archived: false,
    ...(groupId ? { groupId } : {}),
    workspaceLabel: 'ws',
    modelId: 'm1',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    entries: [],
    todos: [],
  };
  return {
    kind: 'local',
    key: `local:${id}`,
    runnerId: 'local:',
    runnerLabel: 'This device',
    title,
    agent: 'osmat',
    normalizedAgent: 'osmat',
    workspacePath: '/repo',
    workspaceLeaf: 'repo',
    model: 'm1',
    lastActivityAtMs: 1000,
    canOpen: true,
    pendingCount: 0,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    session,
  };
}

function makeRemote(id: string, title: string, extra?: Partial<AgentHubSidebarItem>): AgentHubSidebarItem {
  return {
    kind: 'session',
    key: `r1:${id}`,
    runnerId: 'r1',
    runnerLabel: 'Workstation',
    runnerOnline: true,
    hubSessionId: id,
    providerSessionId: `p_${id}`,
    title,
    agent: 'codex',
    normalizedAgent: 'codex',
    workspacePath: '/repo/app',
    workspaceLeaf: 'app',
    model: 'gpt-5',
    lastActivityAtMs: 1000,
    canOpen: true,
    pendingCount: 0,
    executionState: 'idle',
    controlConnected: true,
    desktopActive: false,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    ...extra,
  };
}

const GROUPS: SessionGroup[] = [
  { id: 'g_front', name: 'Frontend', order: 0, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
  { id: 'g_infra', name: 'Infra', order: 1, createdAt: '2026-12-26T00:00:01Z', updatedAt: '2026-12-26T00:00:01Z' },
];

describe('buildGroupedSidebarEntries', () => {
  it('returns flat list when no groups exist or when viewing Archived tab', () => {
    const items = [makeLocal('s1', 'One', 'g_front'), makeRemote('r1', 'Two')];
    const noGroups = buildGroupedSidebarEntries({
      items,
      groups: [],
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => 'g_infra',
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });
    expect(noGroups.hasGroups).toBe(false);
    expect(noGroups.entries.map(sidebarGroupedEntryKey)).toEqual(['local:s1', 'r1/p_r1']);

    const archived = buildGroupedSidebarEntries({
      items,
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: () => 'g_infra',
      batchMode: false,
      searchQuery: '',
      showArchived: true,
      isEn: true,
    });
    expect(archived.hasGroups).toBe(false);
    expect(archived.entries).toHaveLength(2);
  });

  it('partitions local and remote sessions into ordered groups + Ungrouped and preserves Cluster grouping', () => {
    const clusterA = makeRemote('c1', 'Cluster: Build A', { agent: 'antigravity', normalizedAgent: 'antigravity' });
    const clusterB = makeRemote('c2', 'Cluster: Build B', { agent: 'antigravity', normalizedAgent: 'antigravity' });
    const localFront = makeLocal('l1', 'UI polish', 'g_front');
    const dangling = makeLocal('l2', 'Orphaned', 'deleted_group');

    const remoteMap: Record<string, string> = { c1: 'g_infra', c2: 'g_infra' };
    const result = buildGroupedSidebarEntries({
      items: [localFront, clusterA, clusterB, dangling],
      groups: GROUPS,
      collapsedGroupIds: new Set(),
      getRemoteGroupId: (ref) => (ref.hubSessionId ? remoteMap[ref.hubSessionId] ?? null : null),
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: true,
    });

    expect(result.hasGroups).toBe(true);
    expect(result.entries.map((e) => e.kind)).toEqual([
      'group-header', // Frontend (1)
      'local',        // l1
      'group-header', // Infra (2)
      'cluster',      // clusterA + clusterB preserved!
      'group-header', // Ungrouped (1)
      'local',        // l2 (deleted_group falls back to Ungrouped)
    ]);
    expect(resolveConversationGroupId(dangling, new Set(['g_front', 'g_infra']), () => null)).toBeNull();
  });

  it('hides collapsed group members normally but auto-expands matching groups during search', () => {
    const items = [makeLocal('l1', 'Auth fix', 'g_front'), makeLocal('l2', 'Docker deploy', 'g_infra')];

    const collapsed = buildGroupedSidebarEntries({
      items,
      groups: GROUPS,
      collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null,
      batchMode: false,
      searchQuery: '',
      showArchived: false,
      isEn: false,
    });
    expect(collapsed.entries.map((e) => (e.kind === 'group-header' ? `${e.label}:${e.collapsed}` : e.title))).toEqual([
      'Frontend:true',
      'Infra:false',
      'Docker deploy',
    ]);

    const searching = buildGroupedSidebarEntries({
      items: [items[0]!], // filtered by search to only match 'Auth fix'
      groups: GROUPS,
      collapsedGroupIds: new Set(['g_front']),
      getRemoteGroupId: () => null,
      batchMode: false,
      searchQuery: 'auth',
      showArchived: false,
      isEn: false,
    });
    expect(searching.entries.map((e) => (e.kind === 'group-header' ? `${e.label}:${e.collapsed}` : e.title))).toEqual([
      'Frontend:false',
      'Auth fix',
    ]);
  });
});
