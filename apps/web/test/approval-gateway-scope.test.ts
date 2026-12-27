import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/messages';
import { ComposerApprovalBanner } from '../src/components/ComposerAuxiliaryBars';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import {
  listNativeApprovals,
  nativeApprovalKey,
  reconcileActiveRunsApprovals,
  upsertNativeApproval,
  type ApprovalSnapshotTracker,
  type NativeApprovalMap,
} from '../src/state/nativeApprovalStore';
import type { OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

function makePending(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'apr_scope_1',
    approvalId: 'apr_scope_1',
    runId: 'run_scope_1',
    sessionId: 'sess_scope_1',
    toolName: 'exec_shell',
    title: 'exec_shell 需要你的确认',
    detail: 'git status',
    risk: 'high',
    code: 'POLICY',
    ...overrides,
  };
}

function findReactElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (typeof cur === 'object' && 'type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) {
        visit(el.props.children as ReactNode);
      }
    }
  };
  visit(node);
  return out;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function activateServerHubMode(mockFetch: typeof fetch): Promise<void> {
  globalThis.fetch = mockFetch;
  await fetchProductBootstrap();
}

function createHarness(initialApproval: PendingRuntimeApproval | null) {
  let map: NativeApprovalMap = initialApproval ? upsertNativeApproval({}, initialApproval) : {};
  const runEpochRef = { current: 0 };
  const gatewayScopeSeqRef = { current: 0 };
  const deletedSessionIdsRef = { current: new Set<string>() };
  const submittingApprovalIdsRef = { current: new Set<string>() };
  const approvalSnapshotRef: { current: ApprovalSnapshotTracker } = {
    current: { issued: 0, settled: new Map() },
  };

  const setPendingApprovals: ProductRunActionsDeps['setPendingApprovals'] = (updater) => {
    map = typeof updater === 'function' ? updater(map) : updater;
  };

  const captureActions = () => {
    const approvals = listNativeApprovals(map);
    let api: ReturnType<typeof useProductRunActions> | null = null;
    function Harness() {
      const deps = {
        connectionMode: 'server-hub',
        settings: {},
        hostCapabilities: { platform: 'browser', workspaceRoot: '' },
        models: [],
        selectedWorkspacePath: '',
        selectedAgentId: 'osmat',
        strengthProfile: 'auto',
        selectedModelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'auto',
        executionPlane: 'cloud-hub',
        effortLevel: '',
        quotesByScopeRef: { current: {} },
        imagesByScopeRef: { current: {} },
        clearQuotes: () => {},
        clearImageAttachments: () => {},
        pendingApproval: approvals[0] ?? null,
        pendingApprovals: approvals,
        setPendingApprovals,
        approvalSnapshotRef,
        submittingApprovalIdsRef,
        setActivePageState: () => {},
        setSessions: () => {},
        setStreamingRun: () => {},
        setLastRunAborted: () => {},
        setQueuedBySession: () => {},
        setCheckpoints: () => {},
        setCompiledPrompt: () => {},
        setActiveSessionId: () => {},
        enqueuePrompt: () => {},
        removeQueuedPrompt: () => {},
        pushToast: () => {},
        refreshAgentHub: async () => {},
        refreshBootstrap: async () => {},
        activeSessionIdRef: { current: initialApproval?.sessionId ?? 'sess_scope_1' },
        sessionsRef: { current: [] },
        streamingRunRef: { current: null },
        queuedBySessionRef: { current: {} },
        runAbortRef: { current: null },
        manualAbortedRef: { current: false },
        startingRunRef: { current: false },
        runEpochRef,
        gatewayScopeSeqRef,
        activeRunSettledRef: { current: null },
        deletedSessionIdsRef,
        sendPromptRef: { current: async () => true },
      } as unknown as ProductRunActionsDeps;
      api = useProductRunActions(deps);
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    return api!;
  };

  return {
    getMap: () => map,
    setMap: (next: NativeApprovalMap) => { map = next; },
    getApproval: () => listNativeApprovals(map)[0] ?? null,
    runEpochRef,
    gatewayScopeSeqRef,
    deletedSessionIdsRef,
    submittingApprovalIdsRef,
    approvalSnapshotRef,
    captureActions,
  };
}

describe('resolvePendingApproval gateway scope fencing', () => {
  it('settles HTTP 503 across mid-flight runEpochRef increment, stays retryable after 4s poll, and re-enables UI buttons', async () => {
    const firstPost = createDeferred<Response>();
    let postCount = 0;

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        postCount += 1;
        if (postCount === 1) return firstPost.promise;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const initial = makePending();
    const key = nativeApprovalKey(initial);
    const h = createHarness(initial);

    const inflight = h.captureActions().resolvePendingApproval(true, false);
    expect(postCount).toBe(1);
    expect(h.submittingApprovalIdsRef.current.has(key)).toBe(true);
    expect(h.getApproval()?.submitting).toBe('allow');

    // Concurrent session starts or reattaches a run mid-flight.
    h.runEpochRef.current += 1;
    firstPost.resolve(new Response(JSON.stringify({ ok: false }), { status: 503 }));
    await inflight;

    expect(h.submittingApprovalIdsRef.current.size).toBe(0);
    expect(h.getApproval()?.submitting).toBeUndefined();
    expect(h.getApproval()?.failed).toBe(true);

    // 4s active-run background poll returns the still-pending approval.
    const snapshotId = ++h.approvalSnapshotRef.current.issued;
    h.setMap(
      reconcileActiveRunsApprovals(
        h.getMap(),
        [
          {
            runId: initial.runId,
            sessionId: initial.sessionId,
            finished: false,
            pendingApproval: {
              approvalId: initial.approvalId,
              toolCallId: initial.id,
              toolName: initial.toolName,
              code: initial.code,
              reason: initial.detail,
              risk: initial.risk,
            },
          },
        ],
        {
          snapshotId,
          tracker: h.approvalSnapshotRef.current,
          deletedSessionIds: h.deletedSessionIdsRef.current,
        },
      ),
    );

    const afterPoll = h.getApproval()!;
    expect(afterPoll.submitting).toBeUndefined();
    expect(afterPoll.failed).toBe(true);

    // Verify both ComposerApprovalBanner and OsmatRemoteSidebar render enabled buttons and aria-busy=false.
    let bannerTree: ReactNode = null;
    let sidebarTree: ReactNode = null;
    const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const fakeStore = {
      activeSession: { sessionId: initial.sessionId, title: 'Session A', entries: [] },
      activePage: 'chat',
      drawerOpen: true,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      rightSidebarOpen: false,
      connectionMode: 'server-hub',
      magpieConnected: true,
      checkpoints: [],
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      pendingApproval: afterPoll,
      pendingApprovals: [afterPoll],
      selectSession: vi.fn(),
      setDrawerOpen: vi.fn(),
      openWelcome: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setRightSidebarOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      toggleSidebarCollapsed: vi.fn(),
      resolvePendingApproval: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      streamingRun: null,
      sessions: [],
    } as unknown as OsmatProductStore;
    const fakeAgentHub = {
      activeSession: null,
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      onlineRunners: [],
      runners: [],
      streamState: 'idle',
      clearRemoteTarget: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
    } as unknown as AgentHubGlobalStore;

    function CaptureUi() {
      bannerTree = ComposerApprovalBanner({ approval: afterPoll, onResolve: vi.fn() });
      sidebarTree = SidebarInner({
        store: fakeStore,
        agentHub: fakeAgentHub,
        primaryStage: 'local',
        onSwitchStage: vi.fn(),
        isMobile: false,
      });
      return null;
    }
    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(CaptureUi) }),
    );

    const bannerButtons = findReactElements(bannerTree, (el) => el.type === 'button');
    expect(bannerButtons).toHaveLength(3);
    for (const btn of bannerButtons) expect(btn.props.disabled).toBe(false);
    const bannerSection = findReactElements(bannerTree, (el) => el.type === 'section')[0]!;
    expect(bannerSection.props['aria-busy']).toBe(false);

    const sidebarButtons = findReactElements(
      sidebarTree,
      (el) => el.type === 'button' && (el.props.className === 'remote-attention-decline' || el.props.className === 'remote-attention-approve'),
    );
    expect(sidebarButtons).toHaveLength(2);
    for (const btn of sidebarButtons) expect(btn.props.disabled).toBe(false);

    // Manual retry succeeds immediately with a fresh POST.
    await h.captureActions().resolvePendingApproval(true, false);
    expect(postCount).toBe(2);
    expect(h.getApproval()).toBeNull();
    expect(h.submittingApprovalIdsRef.current.size).toBe(0);
    expect(h.approvalSnapshotRef.current.settled.has(key)).toBe(true);
  });

  it('settles network errors across mid-flight runEpochRef increment and allows manual retry', async () => {
    const firstPost = createDeferred<Response>();
    let postCount = 0;

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        postCount += 1;
        if (postCount === 1) return firstPost.promise;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const h = createHarness(makePending({ id: 'apr_net', approvalId: 'apr_net' }));
    const inflight = h.captureActions().resolvePendingApproval(false, false);
    h.runEpochRef.current += 2;
    firstPost.reject(new TypeError('Failed to fetch'));
    await inflight;

    expect(h.getApproval()?.submitting).toBeUndefined();
    expect(h.getApproval()?.failed).toBe(true);
    expect(h.submittingApprovalIdsRef.current.size).toBe(0);

    await h.captureActions().resolvePendingApproval(false, false);
    expect(postCount).toBe(2);
    expect(h.getApproval()).toBeNull();
    expect(h.submittingApprovalIdsRef.current.size).toBe(0);
  });

  it.each([200, 404, 409])(
    'clears approval immediately and releases lock on HTTP %i even when runEpochRef increments mid-flight',
    async (status) => {
      const deferred = createDeferred<Response>();

      await activateServerHubMode(async (input) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1/approvals/')) return deferred.promise;
        return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
      });

      const approval = makePending({ id: `apr_${status}`, approvalId: `apr_${status}` });
      const key = nativeApprovalKey(approval);
      const h = createHarness(approval);

      const inflight = h.captureActions().resolvePendingApproval(true, false);
      h.runEpochRef.current += 1;
      deferred.resolve(new Response(JSON.stringify({ ok: status === 200 }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }));
      await inflight;

      expect(h.getApproval()).toBeNull();
      expect(h.submittingApprovalIdsRef.current.size).toBe(0);
      expect(h.approvalSnapshotRef.current.settled.has(key)).toBe(true);
    },
  );

  it('clears the card and releases lock instead of reviving failed state if session is deleted mid-flight', async () => {
    const deferred = createDeferred<Response>();

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) return deferred.promise;
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const approval = makePending({ id: 'apr_del', approvalId: 'apr_del', sessionId: 'sess_deleted' });
    const key = nativeApprovalKey(approval);
    const h = createHarness(approval);

    const inflight = h.captureActions().resolvePendingApproval(true, false);
    h.runEpochRef.current += 1;
    h.deletedSessionIdsRef.current.add('sess_deleted');
    deferred.resolve(new Response(JSON.stringify({ ok: false }), { status: 503 }));
    await inflight;

    expect(h.getApproval()).toBeNull();
    expect(h.submittingApprovalIdsRef.current.size).toBe(0);
    expect(h.approvalSnapshotRef.current.settled.has(key)).toBe(true);
  });

  it('discards stale responses without mutating new gateway approvals, tracker, or locks when gatewayScopeSeqRef increments', async () => {
    const deferred = createDeferred<Response>();

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) return deferred.promise;
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const oldApproval = makePending({ id: 'apr_gw', approvalId: 'apr_gw', title: 'Old Gateway Approval' });
    const key = nativeApprovalKey(oldApproval);
    const h = createHarness(oldApproval);

    const inflight = h.captureActions().resolvePendingApproval(true, false);
    expect(h.submittingApprovalIdsRef.current.has(key)).toBe(true);

    // Simulate saveGatewayBaseUrl incrementing gatewayScopeSeqRef and resetting state for Gateway B.
    h.gatewayScopeSeqRef.current += 1;
    h.submittingApprovalIdsRef.current.clear();
    h.approvalSnapshotRef.current.settled.clear();
    h.approvalSnapshotRef.current.issued += 1;
    const newGatewayApproval = makePending({
      id: 'apr_gw',
      approvalId: 'apr_gw',
      title: 'New Gateway Approval',
      submitting: 'allow',
    });
    h.setMap(upsertNativeApproval({}, newGatewayApproval));
    h.submittingApprovalIdsRef.current.add(key);

    // Late response from Gateway A arrives.
    deferred.resolve(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    await inflight;

    expect(h.getApproval()?.title).toBe('New Gateway Approval');
    expect(h.getApproval()?.submitting).toBe('allow');
    expect(h.approvalSnapshotRef.current.settled.size).toBe(0);
    expect(h.submittingApprovalIdsRef.current.has(key)).toBe(true);
  });
});
