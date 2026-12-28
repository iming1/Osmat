import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
  registerAgentHubFcmToken: vi.fn(async () => ({ ok: true })),
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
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

vi.mock('../src/lib/agenthubRemoteClient', () => ({
  registerAgentHubFcmToken: harness.registerAgentHubFcmToken,
}));

vi.mock('../src/state/productApiClient', () => ({
  getActiveConnectionInfo: () => ({
    mode: 'android-standalone',
    hubOrigin: 'http://127.0.0.1:4391',
    androidOrigin: 'http://127.0.0.1:4391',
  }),
  resolveHubApiUrl: (path: string) => `http://127.0.0.1:4391${path}`,
  withAndroidLoopbackAuth: (_url: string, init?: RequestInit) => init ?? {},
}));

import {
  DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS,
  resetAndroidPushSyncCacheForTest,
  useAndroidPushAndDeepLink,
} from '../src/state/androidPushSync';

type HookParams = Parameters<typeof useAndroidPushAndDeepLink>[0];

const ACCOUNT_A_SCOPE = {
  agentHubBaseUrl: 'https://hub-a.example.com',
  hasAgentHubAuth: true,
  agentHubTokenMasked: 'tok_***aaaa',
};

const ACCOUNT_B_SCOPE = {
  agentHubBaseUrl: 'https://hub-b.example.com',
  hasAgentHubAuth: true,
  agentHubTokenMasked: 'tok_***bbbb',
};

const LOGGED_OUT_SCOPE = {
  agentHubBaseUrl: 'https://hub-a.example.com',
  hasAgentHubAuth: false,
  agentHubTokenMasked: '',
};

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function createAndroidWindow(initialPendingDeepLink: string | null = null) {
  const listeners = new Map<string, Set<(evt: Event) => void>>();
  let pending = initialPendingDeepLink;
  const win = {
    addEventListener: (type: string, cb: (evt: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (evt: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatch: (type: string, detail?: Record<string, unknown>) => {
      const evt = { type, detail } as unknown as Event;
      for (const cb of [...(listeners.get(type) ?? [])]) cb(evt);
    },
    OsmatAndroidBridge: {
      consumePendingDeepLinkSession: () => {
        const value = pending;
        pending = null;
        return value ?? '';
      },
      getFcmStatusJson: () =>
        JSON.stringify({
          configured: true,
          available: true,
          hasToken: true,
          token: 'fcm-token-1',
          deviceName: 'Pixel-Test',
        }),
      refreshFcmToken: vi.fn(() => true),
    },
  };
  vi.stubGlobal('window', win);
  return win;
}

function renderHook(overrides: Partial<HookParams> = {}): HookParams {
  const params: HookParams = {
    connectionMode: 'android-standalone',
    agentHubConfigured: true,
    agentHubFcmEnabled: false,
    agentHubAccountScope: ACCOUNT_A_SCOPE,
    agentHubHydrated: false,
    floatingSessionKey: '',
    activeSessionKey: '',
    agentHubSessions: [],
    onOpenRemoteSession: vi.fn(),
    onOpenAgentHubLobby: vi.fn(),
    onOpenLocalSession: vi.fn(),
    onCloseSettings: vi.fn(),
    ...overrides,
  };
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAndroidPushAndDeepLink(params);
  return params;
}

afterEach(() => {
  resetHookState();
  resetAndroidPushSyncCacheForTest();
  harness.registerAgentHubFcmToken.mockReset();
  harness.registerAgentHubFcmToken.mockResolvedValue({ ok: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('androidPushSync deep-link account fencing', () => {
  it('clears pending deep link on accountScopeKey change and prevents cross-account session open or lobby fallback', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-shared-id');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    // Account A cold-start queues pending deep link before hydration finishes
    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Switch to Account B whose sessions even contain a matching hubSessionId
    renderHook({
      agentHubAccountScope: ACCOUNT_B_SCOPE,
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'pc-b-1', hubSessionId: 'hub-shared-id' }],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();

    // Advancing past the pending deep-link timeout must not bounce Account B to the lobby
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('clears pending deep link when observedSessionKey becomes empty on logout', () => {
    vi.useFakeTimers();
    const win = createAndroidWindow(null);
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    // User is actively viewing an Account A session
    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      activeSessionKey: 'ah:pc-a::hub-current',
      floatingSessionKey: 'ah:pc-a::hub-current',
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    // Warm notification tap arrives for another session not yet in agentHubSessions
    win.dispatch('osmat-open-session', { sessionKey: 'ah::hub-next' });

    // Logout clears observedSessionKey to empty string (even before accountScopeKey changes)
    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      activeSessionKey: '',
      floatingSessionKey: '',
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    // Subsequent hydration or timeout must not open the stale session or bounce to lobby
    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      activeSessionKey: '',
      floatingSessionKey: '',
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'pc-a', hubSessionId: 'hub-next' }],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });
    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('clears pending deep link on logout when accountScopeKey transitions to unauthenticated', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-logout');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    // Logout updates accountScopeKey to unauthenticated
    renderHook({
      agentHubAccountScope: LOGGED_OUT_SCOPE,
      agentHubConfigured: false,
      agentHubHydrated: true,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    vi.advanceTimersByTime(DEFAULT_PENDING_DEEP_LINK_TIMEOUT_MS + 1_000);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });

  it('still opens matching session when accountScopeKey and baseline stay unchanged', () => {
    vi.useFakeTimers();
    createAndroidWindow('ah::hub-ok');
    const onOpenRemoteSession = vi.fn();
    const onOpenAgentHubLobby = vi.fn();

    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      agentHubHydrated: false,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    renderHook({
      agentHubAccountScope: ACCOUNT_A_SCOPE,
      agentHubHydrated: true,
      agentHubSessions: [{ runnerId: 'pc-a-1', hubSessionId: 'hub-ok' }],
      onOpenRemoteSession,
      onOpenAgentHubLobby,
    });

    expect(onOpenRemoteSession).toHaveBeenCalledOnce();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('pc-a-1', 'hub-ok');
    expect(onOpenAgentHubLobby).not.toHaveBeenCalled();
  });
});
