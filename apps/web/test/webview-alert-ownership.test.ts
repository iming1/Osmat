import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useId: () => 'test-id',
  useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
  useCallback: (fn: unknown) => fn,
  useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, vi.fn()],
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
  useLayoutEffect: (fn: () => void) => fn(),
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = harness.effIdx++;
    const prev = harness.effects[idx];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      prev?.cleanup?.();
      const cleanup = fn();
      harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  },
}));

vi.mock('../src/state/useDesktopActivityReporter', () => ({
  useDesktopActivityReporter: () => undefined,
}));

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: () => undefined,
}));

import type { PersistentChatSession } from '@osmat/protocol';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import {
  resolveWebViewAlertOwnership,
  useAppNotifications,
} from '../src/state/useAppNotifications';
import { reconcileDetachedRunDisconnect } from '../src/state/productRunDisconnectReconciler';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { ActiveStreamingRun, LastRunOutcome } from '../src/types/product';

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function makeBaseParams(overrides: {
  connectionMode?: 'server-hub' | 'android-standalone' | 'browser-local' | 'platform-gateway';
  notifications?: Partial<typeof DEFAULT_UI_PREFS.notifications>;
  pendingApprovals?: Array<Record<string, unknown>>;
  streamingRun?: { runId: string; sessionId: string } | null;
  lastRunAborted?: boolean;
  lastRunOutcome?: LastRunOutcome;
  sessions?: Array<{ sessionId: string; title: string }>;
  allPendingApprovals?: Array<Record<string, unknown>>;
  allPendingQuestions?: Array<Record<string, unknown>>;
}) {
  return {
    store: {
      connectionMode: overrides.connectionMode ?? 'server-hub',
      pendingApprovals: overrides.pendingApprovals ?? [],
      streamingRun: overrides.streamingRun ?? null,
      lastRunAborted: overrides.lastRunAborted ?? false,
      ...(overrides.lastRunOutcome !== undefined ? { lastRunOutcome: overrides.lastRunOutcome } : {}),
      sessions: overrides.sessions ?? [{ sessionId: 'sess_1', title: 'Server Hub Chat' }],
    } as never,
    agentHub: {
      configured: true,
      fromCache: false,
      sessions: [],
      activeSession: null,
      activeItems: [],
      activePlanSteps: [],
      activeRetry: null,
      runners: [],
      allPendingApprovals: overrides.allPendingApprovals ?? [],
      allPendingQuestions: overrides.allPendingQuestions ?? [],
    } as never,
    locale: 'zh' as const,
    notifications: {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyReplies: true,
      notifyApprovals: true,
      ntfyEnabled: false,
      ...overrides.notifications,
    },
    showToolActivity: true,
    onOpenRemoteSession: vi.fn(),
    onOpenLocalSession: vi.fn(),
  };
}

function renderNotificationsHook(params: Parameters<typeof useAppNotifications>[0]): void {
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAppNotifications(params);
}

afterEach(() => {
  resetHookState();
  vi.unstubAllGlobals();
});

describe('resolveWebViewAlertOwnership', () => {
  it('suppresses local alerts in server-hub mode on Android when fcmEnabled is true or omitted', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('preserves android-standalone native alert ownership regardless of fcmEnabled', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('suppresses AgentHub remote alerts on Android whenever agentHubFcmEnabled is true across all modes', () => {
    for (const connectionMode of ['server-hub', 'android-standalone', 'browser-local', 'platform-gateway'] as const) {
      expect(
        resolveWebViewAlertOwnership({
          connectionMode,
          notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
          hasAndroidBridge: true,
          hasNativeTaskAlerts: false,
        }).agentHubRemoteAlreadyHandled,
      ).toBe(true);
    }

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        hasAndroidBridge: false,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });
});

describe('useAppNotifications WebView alert gating', () => {
  function stubAndroidBridge(withSetTaskAlerts = true) {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    const setTaskAlerts = vi.fn();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound,
        ...(withSetTaskAlerts ? { setTaskAlerts } : {}),
      },
    });
    return { postAlertNotification, playAlertSound, setTaskAlerts };
  }

  it('makes zero postAlertNotification calls in server-hub mode when fcmEnabled=true and agentHubFcmEnabled=true', () => {
    const { postAlertNotification } = stubAndroidBridge();

    // Start a run, then finish it + raise local approval + remote approval + remote question
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_1', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_1', approvalId: 'ap_loc_1', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'npm test', title: 'Run test' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', approvalId: 'ap_rem_1', toolName: 'bash', description: 'Run build' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', questionId: 'q_rem_1', header: 'Deploy', prompt: 'Proceed?' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('posts local Android bridge alerts in server-hub mode when fcmEnabled=false and agentHubFcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge();

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_2', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_2', approvalId: 'ap_loc_2', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'ls', title: 'List files' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', approvalId: 'ap_rem_2', toolName: 'bash', description: 'Run test' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', questionId: 'q_rem_2', header: 'Confirm', prompt: 'Continue?' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(4);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'ls', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('bash'), 'Run test', 'ah:pc-1::hub-2');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Confirm'), 'Continue?', 'ah:pc-1::hub-2');
  });

  it('preserves android-standalone native local suppression even when fcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_3', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_3', approvalId: 'ap_loc_3', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'pwd', title: 'Pwd' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-3', approvalId: 'ap_rem_3', toolName: 'bash', description: 'Build' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });
});

describe('reply-finished notification suppression on detached, failed, and aborted runs', () => {
  function stubAndroidBridgeForReply() {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4310', hostname: '127.0.0.1', port: '4310', protocol: 'http:', pathname: '/', search: '', hash: '' },
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      cancelAnimationFrame: () => {},
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound,
      },
    });
    return { postAlertNotification };
  }

  function makeSession(sessionId = 'sess_1'): PersistentChatSession {
    return {
      sessionId,
      title: 'Server Hub Chat',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'gpt-5.4',
      agentId: 'osmat',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      activeLeafId: 'u1',
      entries: [
        { id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-26T00:00:00.000Z', harnessMode: 'pi-sovereign', content: 'hello' },
      ],
      todos: [],
    };
  }

  it('suppresses reply notification on mid-run background disconnect (keepActiveState = true)', async () => {
    const { postAlertNotification } = stubAndroidBridgeForReply();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ runs: [{ runId: 'run_bg', sessionId: 'sess_1', startedAt: '2026-12-26T00:00:00.000Z', finished: false }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));

    let streamingRun: ActiveStreamingRun | null = {
      runId: 'run_bg', sessionId: 'sess_1', startedAtMs: Date.now(),
      thinkingText: '', assistantText: '', activeTools: [], todos: [],
    };
    let lastRunAborted = false;
    let lastRunOutcome: LastRunOutcome | undefined;

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    const res = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4310',
      sessionId: 'sess_1',
      runIds: ['run_bg'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: new AbortController().signal,
      sawTerminal: false,
      sawRunError: false,
      processor: { cancelPendingDelta: vi.fn(), finalizeTail: vi.fn(), appendErrorTextIfEmpty: vi.fn() },
      streamingRunRef: { current: streamingRun },
      runAbortRef: { current: null },
      setStreamingRun: (next) => { streamingRun = typeof next === 'function' ? next(streamingRun) : next; },
      setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
      setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast: vi.fn(),
    });

    expect(res.keepActiveState).toBe(true);
    expect(lastRunAborted).toBe(false);
    expect(lastRunOutcome).toBe('detached');

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('suppresses reply notification on non-aborted run_error and fatal streamError', async () => {
    const { postAlertNotification } = stubAndroidBridgeForReply();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ runs: [] }), { status: 200 })));

    // Case 1: non-aborted run_error via stream processor
    const session = makeSession('sess_1');
    let streamingRun: ActiveStreamingRun | null = {
      runId: 'run_err', sessionId: 'sess_1', startedAtMs: Date.now(),
      thinkingText: '', assistantText: '', activeTools: [], todos: [],
    };
    const streamingRunRef = { current: streamingRun as ActiveStreamingRun | null };
    let lastRunAborted = false;
    let lastRunOutcome: LastRunOutcome | undefined;

    const processor = createRunStreamEventProcessor(
      {
        runEpochRef: { current: 1 },
        deletedSessionIdsRef: { current: new Set() },
        sessionsRef: { current: [session] },
        streamingRunRef,
        liveEntriesRef: { current: [] },
        manualAbortedRef: { current: false },
        setStreamingRun: (next) => { streamingRun = typeof next === 'function' ? next(streamingRun) : next; },
        setSessions: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setPendingApprovals: vi.fn(),
        setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
        pushToast: vi.fn(),
      },
      { sid: 'sess_1', myEpoch: 1, initialRunId: 'run_err', initialMode: 'pi-sovereign', initialModel: 'gpt-5.4', initialEntries: [] },
    );

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    processor.handleEvent({ type: 'run_error', sessionId: 'sess_1', turn: 1, message: 'upstream 500' });
    expect(processor.getState().sawRunError).toBe(true);

    await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4310',
      sessionId: 'sess_1',
      runIds: ['run_err'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: new AbortController().signal,
      sawTerminal: true,
      sawRunError: processor.getState().sawRunError,
      streamError: null,
      processor,
      streamingRunRef,
      runAbortRef: { current: null },
      setStreamingRun: (next) => { streamingRun = typeof next === 'function' ? next(streamingRun) : next; },
      setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
      setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast: vi.fn(),
    });

    expect(lastRunAborted).toBe(false);
    expect(lastRunOutcome).toBe('error');

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));
    expect(postAlertNotification).not.toHaveBeenCalled();

    // Case 2: fatal streamError without active background run
    streamingRun = {
      runId: 'run_stream_err', sessionId: 'sess_1', startedAtMs: Date.now(),
      thinkingText: '', assistantText: '', activeTools: [], todos: [],
    };
    lastRunAborted = false;
    lastRunOutcome = undefined;

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4310',
      sessionId: 'sess_1',
      runIds: ['run_stream_err'],
      myEpoch: 2,
      runEpochRef: { current: 2 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: new AbortController().signal,
      sawTerminal: false,
      sawRunError: false,
      streamError: new Error('network reset'),
      processor: { cancelPendingDelta: vi.fn(), finalizeTail: vi.fn(), appendErrorTextIfEmpty: vi.fn() },
      streamingRunRef: { current: streamingRun },
      runAbortRef: { current: null },
      setStreamingRun: (next) => { streamingRun = typeof next === 'function' ? next(streamingRun) : next; },
      setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
      setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast: vi.fn(),
    });

    expect(lastRunOutcome).toBe('error');
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));
    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('suppresses reply notification on reattachActiveSessionRun detach and abort', async () => {
    const { postAlertNotification } = stubAndroidBridgeForReply();
    const encoder = new TextEncoder();

    const runScenario = async (mode: 'detach' | 'abort') => {
      resetHookState();
      let streamingRun: ActiveStreamingRun | null = null;
      let lastRunAborted = false;
      let lastRunOutcome: LastRunOutcome | undefined;
      const streamingRunRef = { current: null as ActiveStreamingRun | null };
      const runAbortRef = { current: null as AbortController | null };
      const manualAbortedRef = { current: false };
      const session = makeSession('sess_1');

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/runs/active')) {
          return new Response(
            JSON.stringify({ runs: [{ runId: 'run_reattach', sessionId: 'sess_1', startedAt: '2026-12-26T00:00:00.000Z', finished: false }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/v1/runs/run_reattach/events')) {
          if (mode === 'abort') {
            manualAbortedRef.current = true;
            runAbortRef.current?.abort();
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: run_start\ndata: {"type":"run_start","runId":"run_reattach","sessionId":"sess_1","modelId":"gpt-5.4","resolvedMode":"pi-sovereign","executionPlane":"cloud-hub","timestamp":"2026-12-26T00:00:00.000Z"}\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ session }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      vi.stubGlobal('fetch', fetchMock);

      const deps: ProductRunActionsDeps = {
        connectionMode: 'server-hub',
        settings: DEFAULT_PRODUCT_SETTINGS,
        hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
        models: [],
        selectedWorkspacePath: '/ws',
        selectedAgentId: 'osmat',
        strengthProfile: 'auto',
        selectedModelId: 'gpt-5.4',
        harnessMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        effortLevel: '',
        quotesByScopeRef: { current: {} },
        imagesByScopeRef: { current: {} },
        clearQuotes: vi.fn(),
        clearImageAttachments: vi.fn(),
        pendingApproval: null,
        pendingApprovals: [],
        setPendingApprovals: vi.fn(),
        setActivePageState: vi.fn(),
        setSessions: vi.fn(),
        setStreamingRun: (next) => {
          streamingRun = typeof next === 'function' ? next(streamingRun) : next;
          renderNotificationsHook(makeBaseParams({
            connectionMode: 'server-hub',
            notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
            streamingRun,
            lastRunAborted,
            lastRunOutcome,
          }));
        },
        setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
        setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
        setQueuedBySession: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setActiveSessionId: vi.fn(),
        enqueuePrompt: vi.fn(),
        removeQueuedPrompt: vi.fn(),
        pushToast: vi.fn(),
        refreshAgentHub: vi.fn(async () => {}),
        refreshBootstrap: vi.fn(async () => {}),
        activeSessionIdRef: { current: 'sess_1' },
        sessionsRef: { current: [session] },
        streamingRunRef,
        queuedBySessionRef: { current: {} },
        runAbortRef,
        manualAbortedRef,
        startingRunRef: { current: false },
        runEpochRef: { current: 0 },
        activeRunSettledRef: { current: null },
        deletedSessionIdsRef: { current: new Set() },
        sendPromptRef: { current: vi.fn(async () => true) },
      };

      const actions = useProductRunActions(deps);
      resetHookState();
      await actions.reattachActiveSessionRun('sess_1');
      return { lastRunAborted, lastRunOutcome };
    };

    const detached = await runScenario('detach');
    expect(detached.lastRunAborted).toBe(false);
    expect(detached.lastRunOutcome).toBe('detached');

    const aborted = await runScenario('abort');
    expect(aborted.lastRunAborted).toBe(true);
    expect(aborted.lastRunOutcome).toBe('aborted');

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('still emits 1 reply notification on clean run_done completion', async () => {
    const { postAlertNotification } = stubAndroidBridgeForReply();

    let streamingRun: ActiveStreamingRun | null = {
      runId: 'run_ok', sessionId: 'sess_1', startedAtMs: Date.now(),
      thinkingText: '', assistantText: 'All done.', activeTools: [], todos: [],
    };
    let lastRunAborted = false;
    let lastRunOutcome: LastRunOutcome | undefined;

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4310',
      sessionId: 'sess_1',
      runIds: ['run_ok'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: new AbortController().signal,
      sawTerminal: true,
      sawRunError: false,
      streamError: null,
      processor: { cancelPendingDelta: vi.fn(), finalizeTail: vi.fn(), appendErrorTextIfEmpty: vi.fn() },
      streamingRunRef: { current: streamingRun },
      runAbortRef: { current: null },
      setStreamingRun: (next) => { streamingRun = typeof next === 'function' ? next(streamingRun) : next; },
      setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
      setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast: vi.fn(),
    });

    expect(lastRunAborted).toBe(false);
    expect(lastRunOutcome).toBe('completed');

    renderNotificationsHook(makeBaseParams({
      connectionMode: 'server-hub',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
      streamingRun,
      lastRunAborted,
      lastRunOutcome,
    }));

    expect(postAlertNotification).toHaveBeenCalledTimes(1);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
  });
});
