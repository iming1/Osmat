/**
 * Regression tests for per-session operation generation fencing in `assignSessionGroup`
 * (`useProductSessionActions.ts`):
 * - Late failure of move A after move B already succeeded must NOT roll back UI to X
 * - Failure of move B after move A already succeeded rolls back to confirmed A (not stale X)
 * - Late success of move A after move B already succeeded must NOT overwrite UI with A
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';

interface RefHarness {
  refs: Array<{ current: unknown }>;
  refIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as RefHarness | null }));
const updateProductSessionMock = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(init: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    updateProductSession: (...args: unknown[]) => updateProductSessionMock(...args),
  };
});

import { useProductSessionActions } from '../src/state/useProductSessionActions';

function makeSession(id: string, groupId?: string): PersistentChatSession {
  return {
    sessionId: id,
    title: 'Session ' + id,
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
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupActions(initial: PersistentChatSession[]) {
  const h: RefHarness = { refs: [], refIdx: 0 };
  harnessBox.current = h;
  const sessionsRef = { current: initial };
  const toasts: string[] = [];
  const setSessions = (updater: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
    sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
  };
  const actions = useProductSessionActions({
    connectionMode: 'direct',
    selectedWorkspacePath: '/repo',
    selectedAgentId: 'osmat',
    strengthProfile: 'balanced',
    selectedModelId: 'm1',
    effortLevel: 'medium',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    sessionsRef,
    activeSessionIdRef: { current: '' },
    pendingRestoreSessionIdRef: { current: null },
    selectSessionSeqRef: { current: 0 },
    gatewayScopeSeqRef: { current: 1 },
    deletedSessionIdsRef: { current: new Set<string>() },
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    queuedBySessionRef: { current: {} },
    streamingRunRef: { current: null },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    sendPromptRef: { current: async () => false },
    setSessions,
    setActiveSessionId: () => {},
    setPendingRestoreSessionId: () => {},
    setActivePageState: () => {},
    setDrawerOpen: () => {},
    setQuotesByScope: () => {},
    setImagesByScope: () => {},
    setQueuedBySession: () => {},
    clearSessionApproval: () => {},
    setLastRunAborted: () => {},
    setStreamingRun: () => {},
    clearQuotes: () => {},
    clearImageAttachments: () => {},
    pushToast: (msg) => { toasts.push(msg); },
  });
  return { actions, sessionsRef, toasts };
}

afterEach(() => {
  harnessBox.current = null;
  updateProductSessionMock.mockReset();
});

describe('assignSessionGroup per-session operation generation guard', () => {
  it('does not roll back UI to X when earlier move to A fails after later move to B succeeded', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);

    const { actions, sessionsRef, toasts } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    expect(sessionsRef.current[0]?.groupId).toBe('A');

    const pB = actions.assignSessionGroup('s1', 'B');
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // B succeeds first on the server
    reqB.resolve(makeSession('s1', 'B'));
    expect(await pB).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // A fails late — must NOT roll back UI to X or push failure toast
    reqA.reject(new Error('network timeout'));
    expect(await pA).toBe(false);
    expect(sessionsRef.current[0]?.groupId).toBe('B');
    expect(toasts).toEqual([]);
  });

  it('rolls back to confirmed A (not stale X) when A succeeds before later move to B fails', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);

    const { actions, sessionsRef, toasts } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    const pB = actions.assignSessionGroup('s1', 'B');
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // A succeeds first; UI stays at optimistic B while B is still in flight
    reqA.resolve(makeSession('s1', 'A'));
    expect(await pA).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    // B fails — UI must roll back to confirmed server state A, not stale X
    reqB.resolve(null);
    expect(await pB).toBe(false);
    expect(sessionsRef.current[0]?.groupId).toBe('A');
    expect(toasts).toHaveLength(1);
  });

  it('ignores stale late success from A after later move to B already succeeded', async () => {
    const reqA = deferred<PersistentChatSession | null>();
    const reqB = deferred<PersistentChatSession | null>();
    updateProductSessionMock
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);

    const { actions, sessionsRef } = setupActions([makeSession('s1', 'X')]);

    const pA = actions.assignSessionGroup('s1', 'A');
    const pB = actions.assignSessionGroup('s1', 'B');

    reqB.resolve(makeSession('s1', 'B'));
    expect(await pB).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');

    reqA.resolve(makeSession('s1', 'A'));
    expect(await pA).toBe(true);
    expect(sessionsRef.current[0]?.groupId).toBe('B');
  });
});
