import { describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { mergeLoadedSessionIntoList } from '../src/state/productSessionTree';
import {
  applyConfirmedSessionPatch,
  isHydratedEntriesStale,
  mergeBootstrapSessionsPreservingEntries,
} from '../src/state/sessionPatchMerge';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: 'user' | 'assistant' = 'assistant',
  content = `content-${id}`,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-26T10:00:00.000Z',
    kind,
    harnessMode: 'pi-sovereign',
    content,
  };
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-branch',
    title: 'Branch test',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:01:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: 'leafA',
    entries: [],
    todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
    ...overrides,
  };
}

describe('mergeLoadedSessionIntoList branch switch preservation during history hydration', () => {
  const fullEntries: SessionTreeEntry[] = [
    makeEntry('u1', null, 'user', 'root prompt'),
    makeEntry('leafA', 'u1', 'assistant', 'branch A answer'),
    makeEntry('leafB', 'u1', 'assistant', 'branch B answer'),
  ];

  it('preserves confirmed branch switch, todos, and newer updatedAt while hydrating a summary-only session', () => {
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const confirmedPatchResponse = makeSession({
      activeLeafId: 'leafB',
      entries: [],
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'completed' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });

    const afterBranchSwitch = applyConfirmedSessionPatch(
      [before],
      before.sessionId,
      confirmedPatchResponse,
      { fields: { activeLeafId: 'leafB' }, syncTodos: true },
    );

    const staleInFlightFresh = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList(
      afterBranchSwitch,
      staleInFlightFresh,
      before,
      null,
      isHydratedEntriesStale,
    );

    expect(resolved.activeLeafId).toBe('leafB');
    expect(resolved.entries).toEqual(fullEntries);
    expect(resolved.todos).toEqual([{ id: 'todo-b', title: 'Branch B task', status: 'completed' }]);
    expect(resolved.updatedAt).toBe('2026-12-26T10:02:00.000Z');
    expect(sessions[0]).toBe(resolved);
  });

  it('preserves confirmed branch switch and clears wake-stale entries when hydrating a wake-stale session', () => {
    const preWake = makeSession({
      activeLeafId: 'leafA',
      entries: [makeEntry('u1', null, 'user'), makeEntry('leafA', 'u1', 'assistant')],
      updatedAt: '2026-12-26T10:00:30.000Z',
    });
    const wakeSummary = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const [before] = mergeBootstrapSessionsPreservingEntries([preWake], [wakeSummary], {
      preserveEntriesSessionId: preWake.sessionId,
    });
    expect(before).toBeDefined();
    expect(isHydratedEntriesStale(before!.entries)).toBe(true);

    const confirmedPatchResponse = makeSession({
      activeLeafId: 'leafB',
      entries: [],
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'in_progress' }],
      updatedAt: '2026-12-26T10:02:30.000Z',
    });

    const afterBranchSwitch = applyConfirmedSessionPatch(
      [before!],
      before!.sessionId,
      confirmedPatchResponse,
      { fields: { activeLeafId: 'leafB' }, syncTodos: true },
    );
    expect(isHydratedEntriesStale(afterBranchSwitch[0]!.entries)).toBe(true);

    const staleInFlightFresh = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList(
      afterBranchSwitch,
      staleInFlightFresh,
      before,
      null,
      isHydratedEntriesStale,
    );

    expect(resolved.activeLeafId).toBe('leafB');
    expect(resolved.entries).toEqual(fullEntries);
    expect(isHydratedEntriesStale(resolved.entries)).toBe(false);
    expect(resolved.todos).toEqual([{ id: 'todo-b', title: 'Branch B task', status: 'in_progress' }]);
    expect(resolved.updatedAt).toBe('2026-12-26T10:02:30.000Z');
    expect(sessions[0]).toBe(resolved);
  });

  it('preserves explicit null activeLeafId on empty or stale sessions', () => {
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const switchedToRoot = makeSession({
      activeLeafId: null,
      entries: [],
      todos: [],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    const fresh = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const { resolved } = mergeLoadedSessionIntoList([switchedToRoot], fresh, before, null);

    expect(resolved.activeLeafId).toBeNull();
    expect(resolved.entries).toEqual(fullEntries);
    expect(resolved.todos).toEqual([]);
    expect(resolved.updatedAt).toBe('2026-12-26T10:02:00.000Z');
  });

  it('falls back to fresh.activeLeafId when the confirmed leaf is absent from fresh.entries', () => {
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const switchedToDeletedLeaf = makeSession({
      activeLeafId: 'leafDeleted',
      entries: [],
      todos: [{ id: 'todo-deleted', title: 'Deleted branch task', status: 'pending' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    const fresh = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList(
      [switchedToDeletedLeaf],
      fresh,
      before,
      null,
      () => true,
    );

    expect(resolved).toBe(fresh);
    expect(resolved.activeLeafId).toBe('leafA');
    expect(resolved.todos).toEqual(fresh.todos);
    expect(sessions[0]).toBe(fresh);
  });

  it('converges to fresh when server switched to a newer branch after local confirmation', () => {
    const entriesWithC: SessionTreeEntry[] = [
      ...fullEntries,
      makeEntry('leafC', 'u1', 'assistant', 'branch C answer'),
    ];
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      todos: [{ id: 'todo-a', title: 'Branch A task', status: 'pending' }],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const switchedToB = makeSession({
      activeLeafId: 'leafB',
      entries: [],
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'pending' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    const newerServerC = makeSession({
      activeLeafId: 'leafC',
      entries: entriesWithC,
      todos: [{ id: 'todo-c', title: 'Branch C task', status: 'completed' }],
      updatedAt: '2026-12-26T10:03:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList([switchedToB], newerServerC, before, null);

    expect(resolved).toBe(newerServerC);
    expect(resolved.activeLeafId).toBe('leafC');
    expect(resolved.todos).toEqual(newerServerC.todos);
    expect(resolved.updatedAt).toBe('2026-12-26T10:03:00.000Z');
    expect(sessions[0]).toBe(newerServerC);
  });

  it('converges to fresh when fresh.updatedAt equals session.updatedAt and ordering cannot be proven', () => {
    const entriesWithC: SessionTreeEntry[] = [
      ...fullEntries,
      makeEntry('leafC', 'u1', 'assistant', 'branch C answer'),
    ];
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: [],
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const switchedToB = makeSession({
      activeLeafId: 'leafB',
      entries: [],
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'pending' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    const sameTimestampServerC = makeSession({
      activeLeafId: 'leafC',
      entries: entriesWithC,
      todos: [{ id: 'todo-c', title: 'Branch C task', status: 'completed' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList([switchedToB], sameTimestampServerC, before, null);

    expect(resolved).toBe(sameTimestampServerC);
    expect(resolved.activeLeafId).toBe('leafC');
    expect(resolved.todos).toEqual(sameTimestampServerC.todos);
    expect(resolved.updatedAt).toBe('2026-12-26T10:02:00.000Z');
    expect(sessions[0]).toBe(sameTimestampServerC);
  });

  it('preserves existing non-empty non-stale and active-streaming merge behaviors', () => {
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const hydratedSwitched = makeSession({
      activeLeafId: 'leafB',
      entries: fullEntries,
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'completed' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    const fresh = makeSession({
      activeLeafId: 'leafA',
      entries: fullEntries,
      updatedAt: '2026-12-26T10:01:00.000Z',
    });

    const nonStaleResult = mergeLoadedSessionIntoList([hydratedSwitched], fresh, before, null, () => false);
    expect(nonStaleResult.resolved).toBe(hydratedSwitched);

    const liveEntry = makeEntry('live-1', 'leafA', 'assistant', 'streaming...');
    const streamingSession = makeSession({
      activeLeafId: 'live-1',
      entries: [liveEntry],
    });
    const streamingResult = mergeLoadedSessionIntoList([streamingSession], fresh, before, [liveEntry], () => true);
    expect(streamingResult.resolved.activeLeafId).toBe('live-1');
    expect(streamingResult.resolved.entries.map((e) => e.id)).toEqual(['u1', 'leafA', 'leafB', 'live-1']);
  });

  it('does not discard fresh branch entries when an async activeLeafId patch flushed onto old-branch entries missing the target leaf', () => {
    const branchAEntries: SessionTreeEntry[] = [
      makeEntry('u1', null, 'user', 'root prompt'),
      makeEntry('leafA', 'u1', 'assistant', 'branch A answer'),
    ];
    const branchBEntries: SessionTreeEntry[] = [
      makeEntry('u1', null, 'user', 'root prompt'),
      makeEntry('leafB', 'u1', 'assistant', 'branch B answer'),
    ];
    const before = makeSession({
      activeLeafId: 'leafA',
      entries: branchAEntries,
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    const confirmedPatchResponse = makeSession({
      activeLeafId: 'leafB',
      entries: [],
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'completed' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });
    // Simulates React flushing applyConfirmedSessionPatch while loadHistory is in flight:
    // activeLeafId becomes 'leafB' while entries still only contain branchAEntries (missing 'leafB').
    const afterAsyncPatchFlush = applyConfirmedSessionPatch(
      [before],
      before.sessionId,
      confirmedPatchResponse,
      { fields: { activeLeafId: 'leafB' }, syncTodos: true },
    );
    const freshBranchB = makeSession({
      activeLeafId: 'leafB',
      entries: branchBEntries,
      todos: [{ id: 'todo-b', title: 'Branch B task', status: 'completed' }],
      updatedAt: '2026-12-26T10:02:00.000Z',
    });

    const { sessions, resolved } = mergeLoadedSessionIntoList(
      afterAsyncPatchFlush,
      freshBranchB,
      before,
      null,
      isHydratedEntriesStale,
    );

    expect(resolved).toBe(freshBranchB);
    expect(resolved.activeLeafId).toBe('leafB');
    expect(resolved.entries.map((e) => e.id)).toEqual(['u1', 'leafB']);
    expect(sessions[0]).toBe(freshBranchB);
  });
});
