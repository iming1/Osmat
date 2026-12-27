/**
 * Regression tests for consolidating idle active-run polling into one 4-second unfiltered loop with snapshot handoff.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type {
  ActiveStreamingRun,
  ConnectionRuntimeMode,
  OsmatProductStore,
  PendingRuntimeApproval,
  QueuedFollowUpItem,
} from '../src/types/product';
import type { ActiveRunDescriptor } from '../src/state/productSseClient';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function createEventHost(origin = 'http://127.0.0.1:4390') {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const winListeners = new Map<string, Set<(ev?: Event) => void>>();
  const docListeners = new Map<string, Set<(ev?: Event) => void>>();
  const url = new URL(origin);
  const doc = {
    hidden: false,
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener(type: string, fn: (ev?: Event) => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev?: Event) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn({ type } as Event);
    },
  };
  const win = {
    localStorage,
    sessionStorage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener(type: string, fn: (ev?: Event) => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev?: Event) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type } as Event);
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', { onLine: true });
  return { win, doc };
}

function makeSession(sessionId: string): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    activeLeafId: 'u1',
    entries: [
      { id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-26T00:00:00Z', harnessMode: 'pi-sovereign', content: 'hi' },
    ],
    todos: [],
  };
}

function makeActiveRun(
  runId: string,
  sessionId: string,
  opts?: { finished?: boolean; approvalId?: string },
): ActiveRunDescriptor {
  return {
    runId,
    sessionId,
    startedAt: '2026-12-26T00:00:01Z',
    finished: opts?.finished ?? false,
    lastEventId: 1,
    ...(opts?.approvalId
      ? {
          pendingApproval: {
            approvalId: opts.approvalId,
            toolCallId: `tc_${runId}`,
            toolName: 'exec_shell',
            code: 'HIGH_RISK',
            reason: `Approve ${runId}`,
            risk: 'high',
          },
        }
      : {}),
  };
}

function createSseDoneResponse(runId: string, sessionId: string): Response {
  const encoder = new TextEncoder();
  const payload = [
    `id: 1\nevent: run_start\ndata: ${JSON.stringify({ type: 'run_start', runId, sessionId, modelId: 'gpt-5.4' })}\n\n`,
    `id: 2\nevent: run_done\ndata: ${JSON.stringify({ type: 'run_done', runId, sessionId, turnsExecuted: 1, resolvedModel: 'gpt-5.4', text: 'done' })}\n\n`,
  ].join('');
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(payload));
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Osmat-Run-Id': runId },
  });
}

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

async function mountProductStoreWithEffects() {
  vi.resetModules();
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  const effectSlots: Array<{ deps?: unknown[]; cleanup?: void | (() => void) }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const i = stateIdx++;
        if (!(i in stateSlots)) {
          stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
        };
        return [stateSlots[i] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const i = refIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: initial };
        return refSlots[i] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const i = effectIdx++;
        const prev = effectSlots[i];
        if (!prev || !deps || !depsEqual(prev.deps, deps)) {
          prev?.cleanup?.();
          const cleanup = fn();
          effectSlots[i] = { deps, cleanup };
        }
      },
      useLayoutEffect: () => {},
    };
  });

  const storeMod = await import('../src/state/useProductStore');
  const renderStore = (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    return storeMod.useProductStore();
  };
  const unmount = () => {
    for (const slot of effectSlots) slot?.cleanup?.();
    effectSlots.length = 0;
  };
  return { renderStore, unmount };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('active-run polling consolidation', () => {
  it('issues exactly 15 unfiltered GET /v1/runs/active requests per minute on a visible idle server-hub tab, attaches hub-started runs from the shared snapshot, and pauses while hidden', async () => {
    vi.useFakeTimers();
    const { win, doc } = createEventHost('http://127.0.0.1:4390');
    const session = makeSession('sess-1');
    let serverActiveRuns: ActiveRunDescriptor[] = [];
    const activeRunRequests: string[] = [];
    const attachedEventUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return Response.json({
          ok: true,
          version: '2.11.7',
          sessions: [session],
          models: [],
          settings: {},
          workspaces: [],
          memory: {},
          skills: [],
          checkpoints: [],
          agents: [],
        });
      }
      if (url.includes('/v1/runs/active')) {
        activeRunRequests.push(url);
        return Response.json({ ok: true, runs: serverActiveRuns });
      }
      if (url.includes('/v1/runs/') && url.includes('/events')) {
        attachedEventUrls.push(url);
        const runId = serverActiveRuns[0]?.runId ?? 'run-hub-1';
        return createSseDoneResponse(runId, 'sess-1');
      }
      if (url.includes('/v1/sessions/sess-1')) {
        return Response.json({ ok: true, session });
      }
      if (url.includes('/v1/sessions')) {
        return Response.json({ ok: true, sessions: [session] });
      }
      return Response.json({ ok: true });
    }));

    const { renderStore, unmount } = await mountProductStoreWithEffects();
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    await store.selectSession('sess-1');
    store = renderStore();
    await Promise.resolve();
    await Promise.resolve();

    // Baseline mount/select triggered immediate active-run check; clear before steady-state 60s window.
    expect(activeRunRequests.length).toBeGreaterThanOrEqual(1);
    activeRunRequests.length = 0;

    // 60 seconds on a visible idle server-hub tab: exactly 15 unfiltered polls (no 2nd 4s timer, no 30s wake reattach).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(activeRunRequests).toHaveLength(15);
    expect(activeRunRequests.every((url) => !url.includes('sessionId='))).toBe(true);

    // Hub starts a scheduled/team run with a pending approval: next 4s tick discovers approval & attaches SSE from same snapshot.
    activeRunRequests.length = 0;
    serverActiveRuns = [makeActiveRun('run-hub-1', 'sess-1', { approvalId: 'apr-hub-1' })];
    await vi.advanceTimersByTimeAsync(4_000);
    expect(activeRunRequests).toHaveLength(1);
    expect(activeRunRequests[0]).not.toContain('sessionId=');
    expect(attachedEventUrls).toHaveLength(1);
    expect(attachedEventUrls[0]).toContain('/v1/runs/run-hub-1/events');

    // Hidden tab: 0 periodic requests over 60 seconds.
    serverActiveRuns = [];
    activeRunRequests.length = 0;
    doc.hidden = true;
    doc.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(activeRunRequests).toHaveLength(0);

    // Wake events immediately trigger reattachment when visible.
    doc.hidden = false;
    doc.visibilityState = 'visible';

    win.dispatch('focus');
    await Promise.resolve();
    expect(activeRunRequests.length).toBe(1);

    win.dispatch('online');
    await Promise.resolve();
    expect(activeRunRequests.length).toBe(2);

    await vi.advanceTimersByTimeAsync(1_100);
    doc.dispatch('visibilitychange');
    await Promise.resolve();
    expect(activeRunRequests.length).toBe(3);

    win.dispatch(OSMAT_POWER_RESUMED_EVENT);
    await Promise.resolve();
    expect(activeRunRequests.length).toBe(4);

    unmount();
  });

  it('settles stale steerRunId queued items from the shared snapshot without extra HTTP fetch or double approvalSnapshotRef mutation', async () => {
    vi.useFakeTimers();
    createEventHost('http://127.0.0.1:4390');
    const activeRunRequests: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/runs/active')) {
        activeRunRequests.push(url);
        return Response.json({ ok: true, runs: [] });
      }
      return Response.json({ ok: true });
    }));

    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DEFAULT_PRODUCT_SETTINGS } = await import('../src/state/productSseClient');
    const { useProductRunActions } = await import('../src/state/productRunActions');
    const { handoffActiveRunsSnapshot, pollActiveRunsApprovals } = await import('../src/state/nativeApprovalStore');

    const tracker = { issued: 0, settled: new Map<string, number>() };
    const staleItem: QueuedFollowUpItem = {
      id: 'q-1',
      sessionId: 'sess-1',
      text: 'follow-up',
      createdAt: '2026-12-26T00:00:00Z',
      steerRunId: 'run-finished',
      paused: false,
    };
    let queues: Record<string, QueuedFollowUpItem[]> = { 'sess-1': [staleItem] };
    const queuedBySessionRef = { current: queues };
    const activeSessionIdRef = { current: 'sess-1' };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const startingRunRef = { current: false };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const runEpochRef = { current: 1 };
    let approvalMap: Record<string, PendingRuntimeApproval> = {};
    const setPendingApprovals = vi.fn((updater: unknown) => {
      approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
    });

    let reattach!: (sid: string, opts?: { prefetchedRuns?: readonly ActiveRunDescriptor[]; approvalsAlreadyReconciled?: boolean }) => Promise<boolean>;
    function Harness() {
      const actions = useProductRunActions({
        connectionMode: 'server-hub',
        settings: DEFAULT_PRODUCT_SETTINGS,
        hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
        models: [],
        selectedWorkspacePath: '/ws',
        selectedAgentId: 'osmat',
        strengthProfile: 'strong-pi',
        selectedModelId: 'gpt-5.4',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        effortLevel: 'medium',
        quotesByScopeRef: { current: {} },
        imagesByScopeRef: { current: {} },
        clearQuotes: vi.fn(),
        clearImageAttachments: vi.fn(),
        pendingApproval: null,
        pendingApprovals: [],
        setPendingApprovals,
        approvalSnapshotRef: { current: tracker },
        setActivePageState: vi.fn(),
        setSessions: vi.fn(),
        setStreamingRun: vi.fn(),
        setLastRunAborted: vi.fn(),
        setQueuedBySession: (next) => {
          queues = typeof next === 'function' ? next(queues) : next;
          queuedBySessionRef.current = queues;
        },
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setActiveSessionId: vi.fn(),
        enqueuePrompt: vi.fn(),
        removeQueuedPrompt: vi.fn(),
        pushToast: vi.fn(),
        refreshAgentHub: vi.fn(async () => {}),
        refreshBootstrap: vi.fn(async () => {}),
        activeSessionIdRef,
        sessionsRef: { current: [makeSession('sess-1')] },
        streamingRunRef,
        queuedBySessionRef,
        runAbortRef: { current: null },
        manualAbortedRef: { current: false },
        startingRunRef,
        runEpochRef,
        activeRunSettledRef: { current: null },
        deletedSessionIdsRef,
        sendPromptRef: { current: vi.fn(async () => true) },
      });
      reattach = actions.reattachActiveSessionRun;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const ok = await pollActiveRunsApprovals({
      connectionMode: 'server-hub',
      runEpochRef,
      streamingRunRef,
      deletedSessionIdsRef,
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals,
      getHubBaseUrl: () => 'http://127.0.0.1:4390',
      onActiveRunsSnapshot: (runs) => handoffActiveRunsSnapshot(runs, {
        connectionMode: 'server-hub',
        activeSessionIdRef,
        streamingRunRef,
        startingRunRef,
        deletedSessionIdsRef,
        reattachWithSnapshot: (sid, prefetchedRuns) => reattach(sid, { prefetchedRuns, approvalsAlreadyReconciled: true }),
      }),
    });
    await Promise.resolve();

    expect(ok).toBe(true);
    expect(activeRunRequests).toHaveLength(1);
    expect(tracker.issued).toBe(1);
    expect(setPendingApprovals).toHaveBeenCalledTimes(1);
    expect(queues['sess-1']?.[0]).toMatchObject({ id: 'q-1', steerRunId: 'run-finished', paused: true });
  });

  it('refreshes session summaries and reloads changed history on 30s periodic wake without calling reattachActiveSessionRun when skipPeriodicReattach is enabled', async () => {
    vi.useFakeTimers();
    const { win, doc } = createEventHost('http://127.0.0.1:4390');
    const initial = makeSession('sess-wake');
    const updated = {
      ...initial,
      updatedAt: '2026-12-26T00:05:00Z',
      activeLeafId: 'a2',
      entries: [],
    };
    let summaryCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) return Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} });
      if (url.includes('/v1/sessions?includeArchived=1&summary=1')) {
        summaryCalls += 1;
        return Response.json({ ok: true, sessions: [updated] });
      }
      return Response.json({ ok: true });
    }));

    const { fetchProductBootstrap } = await import('../src/state/productApiClient');
    const { registerWakeFreshnessListeners } = await import('../src/state/useProductStoreAux');
    await fetchProductBootstrap();

    const sessionsRef = { current: [initial] };
    const reattach = vi.fn(async () => false);
    const loadHistory = vi.fn(async () => {});
    const dispose = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      bootstrapped: true,
      skipPeriodicReattach: true,
      sessionsRef,
      activeSessionIdRef: { current: 'sess-wake' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      reattachActiveSessionRun: reattach,
      loadHistory,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(summaryCalls).toBe(2);
    expect(reattach).not.toHaveBeenCalled();
    expect(loadHistory).toHaveBeenCalledWith('sess-wake');

    // Explicit wake events still call reattachActiveSessionRun immediately.
    await vi.advanceTimersByTimeAsync(1_100);
    win.dispatch('focus');
    await Promise.resolve();
    expect(reattach).toHaveBeenCalledTimes(1);

    win.dispatch('online');
    await Promise.resolve();
    expect(reattach).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_100);
    doc.dispatch('visibilitychange');
    await Promise.resolve();
    expect(reattach).toHaveBeenCalledTimes(3);

    win.dispatch(OSMAT_POWER_RESUMED_EVENT);
    await Promise.resolve();
    expect(reattach).toHaveBeenCalledTimes(4);

    dispose();
  });

  it('keeps android-standalone polling unfiltered approvals every 4s without 4s auto-reattach', async () => {
    vi.useFakeTimers();
    createEventHost('http://127.0.0.1:4391');
    const activeRunRequests: string[] = [];
    const reattachWithSnapshot = vi.fn(async () => true);

    const { handoffActiveRunsSnapshot, listNativeApprovals, pollActiveRunsApprovals, useBackgroundApprovalRefresh } =
      await import('../src/state/nativeApprovalStore');
    const tracker = { issued: 0, settled: new Map<string, number>() };
    let approvalMap: Record<string, PendingRuntimeApproval> = {};
    const mode: ConnectionRuntimeMode = 'android-standalone';
    const activeSessionIdRef = { current: 'and-1' };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const startingRunRef = { current: false };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const runEpochRef = { current: 1 };

    let cleanup: void | (() => void);
    vi.doMock('react', async () => ({
      ...(await vi.importActual<typeof import('react')>('react')),
      useEffect: (fn: () => void | (() => void)) => {
        cleanup?.();
        cleanup = fn();
      },
    }));
    vi.resetModules();
    const approvalMod = await import('../src/state/nativeApprovalStore');

    approvalMod.useBackgroundApprovalRefresh(true, () => pollActiveRunsApprovals({
      connectionMode: mode,
      runEpochRef,
      streamingRunRef,
      deletedSessionIdsRef,
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals: (updater) => {
        approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
      },
      fetchActiveRuns: async (base) => {
        activeRunRequests.push(`${base}/v1/runs/active`);
        return [makeActiveRun('run-and-1', 'and-1', { approvalId: 'apr-and-1' })];
      },
      getHubBaseUrl: () => 'http://127.0.0.1:4391',
      onActiveRunsSnapshot: (runs) => handoffActiveRunsSnapshot(runs, {
        connectionMode: mode,
        activeSessionIdRef,
        streamingRunRef,
        startingRunRef,
        deletedSessionIdsRef,
        reattachWithSnapshot,
      }),
    }));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(activeRunRequests).toHaveLength(15);
    expect(listNativeApprovals(approvalMap).map((a) => a.id)).toEqual(['apr-and-1']);
    expect(reattachWithSnapshot).not.toHaveBeenCalled();
    cleanup?.();
  });
});
