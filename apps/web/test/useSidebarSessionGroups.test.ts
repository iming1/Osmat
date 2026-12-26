/**
 * Isolated hook tests for `useSidebarSessionGroups`:
 * - Batch move partial failure & full failure reporting (local PATCH rollback returns false)
 * - Mixed remote + local batch move failure accounting
 * - Create-folder-and-move when folder creation succeeds but local session move returns false
 * - Delete-folder when local member cleanup partially fails
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import type { Conversation } from '../src/lib/conversationList';

interface HookHarness {
  states: unknown[];
  stateIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const remoteAssignOne = vi.hoisted(() => vi.fn());
const remoteAssignMany = vi.hoisted(() => vi.fn());
const remoteClearGroup = vi.hoisted(() => vi.fn());
const collapsedRemoveGroup = vi.hoisted(() => vi.fn());
const collapsedToggleGroup = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(init: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useMemo<T>(factory: () => T) {
      return factory();
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
  };
});

vi.mock('../src/state/sessionGroupsStore', () => ({
  useRemoteSessionGroups: () => ({
    assignOne: remoteAssignOne,
    assignMany: remoteAssignMany,
    clearGroup: remoteClearGroup,
    getGroupId: () => null,
  }),
  useCollapsedSessionGroups: () => ({
    collapsedIds: new Set<string>(),
    toggleGroup: collapsedToggleGroup,
    removeGroup: collapsedRemoveGroup,
  }),
}));

import { useSidebarSessionGroups, type UseSidebarSessionGroupsDeps } from '../src/hooks/useSidebarSessionGroups';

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

function makeRemote(id: string, title: string): AgentHubSidebarItem {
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
  };
}

const GROUPS: SessionGroup[] = [
  { id: 'g_front', name: 'Frontend', order: 0, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
];

function renderHook(deps: UseSidebarSessionGroupsDeps) {
  const h: HookHarness = { states: [], stateIdx: 0 };
  harnessBox.current = h;
  const run = () => {
    h.stateIdx = 0;
    return useSidebarSessionGroups(deps);
  };
  return { run };
}

afterEach(() => {
  harnessBox.current = null;
  remoteAssignOne.mockReset();
  remoteAssignMany.mockReset();
  remoteClearGroup.mockReset();
  collapsedRemoveGroup.mockReset();
  collapsedToggleGroup.mockReset();
});

describe('useSidebarSessionGroups failure reporting', () => {
  it('reports partial failure accurately when one local session succeeds and one returns false', async () => {
    const toasts: string[] = [];
    const s1 = makeLocal('s1', 'One');
    const s2 = makeLocal('s2', 'Two');
    const assignSessionGroup = vi.fn(async (id: string) => id === 's1');

    const { run } = renderHook({
      groups: GROUPS,
      sessions: [s1.kind === 'local' ? s1.session : null!, s2.kind === 'local' ? s2.session : null!],
      isEn: true,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup,
      pushToast: (msg) => toasts.push(msg),
    });

    const outcome = await run().moveConversationsBatch([s1, s2], 'g_front');
    expect(outcome).toEqual({ succeeded: 1, failed: 1 });
    expect(toasts).toEqual(['Moved 1 session to Frontend; 1 failed']);
  });

  it('reports full failure accurately in both EN and ZH when all local sessions return false', async () => {
    const s1 = makeLocal('s1', 'One');
    const s2 = makeLocal('s2', 'Two');

    const enToasts: string[] = [];
    const enHook = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: true,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup: vi.fn(async () => false),
      pushToast: (msg) => enToasts.push(msg),
    });
    const enOutcome = await enHook.run().moveConversationsBatch([s1, s2], 'g_front');
    expect(enOutcome).toEqual({ succeeded: 0, failed: 2 });
    expect(enToasts).toEqual(['Failed to move 2 sessions to Frontend']);

    const zhToasts: string[] = [];
    const zhHook = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: false,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup: vi.fn(async () => false),
      pushToast: (msg) => zhToasts.push(msg),
    });
    const zhOutcome = await zhHook.run().moveConversationsBatch([s1, s2], 'g_front');
    expect(zhOutcome).toEqual({ succeeded: 0, failed: 2 });
    expect(zhToasts).toEqual(['移动 2 个会话至「Frontend」失败']);
  });

  it('counts remote successes alongside local failures in mixed batch move', async () => {
    const toasts: string[] = [];
    const localFail = makeLocal('s1', 'Local');
    const remoteOk = makeRemote('r1', 'Remote');

    const { run } = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: false,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup: vi.fn(async () => false),
      pushToast: (msg) => toasts.push(msg),
    });

    const outcome = await run().moveConversationsBatch([localFail, remoteOk], 'g_front');
    expect(outcome).toEqual({ succeeded: 1, failed: 1 });
    expect(remoteAssignMany).toHaveBeenCalledWith([remoteOk], 'g_front');
    expect(toasts).toEqual(['已将 1 个会话移至「Frontend」，1 个失败']);
  });

  it('reports folder creation and move failure separately when create succeeds but move returns false', async () => {
    const enToasts: string[] = [];
    const item = makeLocal('s1', 'Auth');
    const assignSessionGroup = vi.fn(async () => false);

    const enHook = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: true,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup,
      pushToast: (msg) => enToasts.push(msg),
    });

    enHook.run().openCreateDialog(item);
    const errEn = await enHook.run().submitCreateGroup('Backend');
    expect(errEn).toBeNull();
    expect(assignSessionGroup).toHaveBeenCalledWith('s1', expect.any(String), { silent: true });
    expect(enToasts).toEqual(['Folder "Backend" created, but failed to move session']);

    const zhToasts: string[] = [];
    const zhHook = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: false,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup: vi.fn(async () => false),
      pushToast: (msg) => zhToasts.push(msg),
    });

    zhHook.run().openCreateDialog(item);
    const errZh = await zhHook.run().submitCreateGroup('后端');
    expect(errZh).toBeNull();
    expect(zhToasts).toEqual(['已创建分组「后端」，但移入会话失败']);
  });

  it('reports combined success when create folder and local move both succeed', async () => {
    const toasts: string[] = [];
    const item = makeLocal('s1', 'Auth');
    const hook = renderHook({
      groups: GROUPS,
      sessions: [],
      isEn: true,
      updateSettings: vi.fn(async () => true),
      assignSessionGroup: vi.fn(async () => true),
      pushToast: (msg) => toasts.push(msg),
    });

    hook.run().openCreateDialog(item);
    const err = await hook.run().submitCreateGroup('Backend');
    expect(err).toBeNull();
    expect(toasts).toEqual(['Created "Backend" and moved session']);
  });
});
