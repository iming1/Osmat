/**
 * Behavioral Regression Tests for Workspace Switch Tenant Scope Isolation,
 * Immediate Overlay Teardown, Single Snapshot Refresh & 401/Retry Safety
 * (`platform-workspace-switch-isolation.test.ts`).
 * Author: Tanner
 */
import type { Context, ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  contexts: Map<unknown, unknown>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(contexts?: Array<[unknown, unknown]>): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    contexts: new Map(contexts ?? []),
  };
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      const idx = h.cursor++;
      return `:r${idx}:`;
    },
    useContext<T>(ctx: Context<T>): T {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      if (h.contexts.has(ctx)) return h.contexts.get(ctx) as T;
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

import {
  PlatformGatewayContext,
  type PlatformAccountView,
  type PlatformGatewayContextValue,
} from '../src/lib/platformGateway';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { PlatformAccountPanel, PlatformInlineErrorBanner } from '../src/components/PlatformAccountPanel';
import { OsmatSettingsPage } from '../src/components/OsmatSettingsPage';
import { readCachedAgentHubSnapshot } from '../src/state/agentHubFsm';
import { computeAgentHubAccountIdentity, useAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';
import type { OsmatProductStore } from '../src/types/product';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';

function renderHook<T>(fn: () => T, harness: HookHarness): T {
  harness.cursor = 0;
  harness.pendingEffects = [];
  activeHarness = harness;
  let result: T;
  try {
    result = fn();
  } finally {
    activeHarness = null;
  }
  for (const eff of harness.pendingEffects) {
    const prev = harness.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      harness.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  return result;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if ('type' in el && 'props' in el) {
    if (predicate(el)) acc.push(el);
    if (el.props && 'children' in el.props) {
      findElements(el.props.children, predicate, acc);
    }
  }
  return acc;
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textContent).join('');
  const el = node as ReactElement<Record<string, unknown>>;
  return el.props && 'children' in el.props ? textContent(el.props.children) : '';
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.get(key) ?? null; },
    key(index: number) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(key, String(value)); },
  };
}

function stubBrowserEnv() {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    location: { pathname: '/', search: '', hash: '', origin: 'https://osmat.example.com', protocol: 'https:' },
    localStorage,
    sessionStorage,
    navigator: { onLine: true, language: 'zh-CN' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('document', {
    title: '',
    documentElement: { lang: 'zh-CN', dataset: {} as Record<string, string>, setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    body: { style: {} },
    querySelector: () => null,
    createElement: () => ({}),
  });
  return { localStorage, sessionStorage };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAccount(
  activeWorkspace: 'ws-a' | 'ws-b',
  overrides?: Partial<PlatformAccountView>,
): PlatformAccountView {
  const workspaces = [
    { workspace_owner_id: 'ws-a', name: 'Workspace A', role: 'owner' as const, current: activeWorkspace === 'ws-a' },
    { workspace_owner_id: 'ws-b', name: 'Workspace B', role: 'admin' as const, current: activeWorkspace === 'ws-b' },
  ];
  return {
    user: {
      user_id: 'u-1',
      email: 'alice@example.com',
      display_name: 'Alice',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: activeWorkspace === 'ws-b' ? 'team' : 'pro', status: 'active' },
    entitlements: {
      max_devices: activeWorkspace === 'ws-b' ? 20 : 5,
      max_concurrent_tasks: 8,
      history_days: 30,
      remote_tasks: true,
      team_members: activeWorkspace === 'ws-b' ? 10 : 1,
    },
    workspace: workspaces.find((w) => w.current),
    workspaces,
    ...overrides,
  };
}

function extractGatewayContext(tree: ReactElement | null): PlatformGatewayContextValue {
  const provider = findElements(tree, (el) => el.type === PlatformGatewayContext.Provider)[0];
  if (!provider) throw new Error('Expected PlatformGatewayContext.Provider to be rendered');
  return provider.props.value as PlatformGatewayContextValue;
}

describe('Workspace switch scope isolation, immediate overlay teardown, retry & 401 safety', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('commits ws-b immediately on partial switch 502, bumps endpointKey, runs resetConnection, and prevents ws-a cache poisoning', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const { localStorage } = stubBrowserEnv();

    let authMeCalls = 0;
    let switchPosts = 0;
    let meShouldFail = false;
    let activeServerWorkspace: 'ws-a' | 'ws-b' = 'ws-a';

    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/me')) {
        authMeCalls += 1;
        if (meShouldFail) return Promise.resolve(jsonResponse({ error: 'bad_gateway' }, 502));
        return Promise.resolve(jsonResponse(makeAccount(activeServerWorkspace)));
      }
      if (url.endsWith('/v1/auth/sessions')) {
        return Promise.resolve(jsonResponse({ sessions: [] }));
      }
      if (url.endsWith('/v1/team/workspace') && init?.method === 'POST') {
        switchPosts += 1;
        activeServerWorkspace = 'ws-b';
        return Promise.resolve(jsonResponse({ switched: true, workspaces: makeAccount('ws-b').workspaces }));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    const shellHarness = createHookHarness();
    const panelHarness = createHookHarness();
    const endpointHarness = createHookHarness();

    const renderShell = () => renderHook(() => PlatformGatewayShell({ children: null }), shellHarness);
    renderShell();
    await flushMicrotasks();
    let gatewayCtx = extractGatewayContext(renderShell());
    expect(gatewayCtx.account?.workspace?.workspace_owner_id).toBe('ws-a');

    const resetConnection = vi.fn();
    const renderEndpoint = (ctx: PlatformGatewayContextValue) => {
      endpointHarness.contexts.set(PlatformGatewayContext, ctx);
      return renderHook(() => useAgentHubEndpoint({}, resetConnection), endpointHarness);
    };

    const epA = renderEndpoint(gatewayCtx);
    expect(epA.endpointKey).toBe('0');
    const wsAHash = computeAgentHubAccountIdentity({}, { enabled: true, userId: 'u-1', workspaceOwnerId: 'ws-a' });
    const wsBHash = computeAgentHubAccountIdentity({}, { enabled: true, userId: 'u-1', workspaceOwnerId: 'ws-b' });
    expect(wsAHash).toBeTruthy();
    expect(wsBHash).toBeTruthy();
    expect(wsAHash).not.toBe(wsBHash);

    // Seed Workspace A cached snapshot
    epA.writeCache({
      cachedAt: Date.now(),
      configured: true,
      cursor: 10,
      runners: [{ id: 'runner-a', name: 'Runner A', online: true, workspaces: [] } as never],
      sessions: [],
    });
    expect(readCachedAgentHubSnapshot()?.endpoint?.account).toBe(wsAHash);

    const toasts: string[] = [];
    const store = { pushToast: vi.fn((msg: string) => { toasts.push(msg); }) } as unknown as OsmatProductStore;
    const onWorkspaceSwitched = vi.fn();
    const renderPanel = (ctx: PlatformGatewayContextValue) => {
      panelHarness.contexts.set(PlatformGatewayContext, ctx);
      return renderHook(() => PlatformAccountPanel({ store, onWorkspaceSwitched }), panelHarness);
    };

    const initialPanel = renderPanel(gatewayCtx);
    await flushMicrotasks();

    // Trigger switch to ws-b while /v1/auth/me returns 502
    meShouldFail = true;
    const switchBtn = findElements(initialPanel, (el) => el.type === 'button' && textContent(el) === '切换')[0]!;
    (switchBtn.props.onClick as () => void)();
    await flushMicrotasks();

    // Re-render shell & endpoint after partial switch failure
    gatewayCtx = extractGatewayContext(renderShell());
    const epAfterPartial = renderEndpoint(gatewayCtx);

    expect(switchPosts).toBe(1);
    expect(authMeCalls).toBe(2);
    // Client scope must already be committed to ws-b despite 502 on refreshAccount
    expect(gatewayCtx.account?.workspace?.workspace_owner_id).toBe('ws-b');
    expect(epAfterPartial.endpointKey).toBe('1');
    expect(resetConnection).toHaveBeenCalledTimes(1);
    // Overlay / target cleanup must have run immediately on commit
    expect(onWorkspaceSwitched).toHaveBeenCalledTimes(1);
    // Success toast must NOT appear while refreshAccount failed
    expect(toasts.some((t) => t.includes('已切换工作区') || t.includes('Workspace switched'))).toBe(false);

    // Simulate a background poll writing Workspace B runners into local cache
    epAfterPartial.writeCache({
      cachedAt: Date.now(),
      configured: true,
      cursor: 20,
      runners: [{ id: 'runner-b', name: 'Runner B', online: true, workspaces: [] } as never],
      sessions: [],
    });
    const cachedAfterPoll = readCachedAgentHubSnapshot();
    expect(cachedAfterPoll?.endpoint?.account).toBe(wsBHash);
    expect(cachedAfterPoll?.endpoint?.account).not.toBe(wsAHash);

    // Now click Retry on PlatformInlineErrorBanner with /v1/auth/me recovered
    meShouldFail = false;
    const errorPanel = renderPanel(gatewayCtx);
    const banners = findElements(errorPanel, (el) => el.type === PlatformInlineErrorBanner);
    expect(banners).toHaveLength(1);

    // Seed a stale tenant cache key to confirm retry clears tenant caches safely
    localStorage.setItem('osmat.v25.bootstrap-swr', JSON.stringify({ stale: true }));
    (banners[0]!.props.onRetry as () => void)();
    await flushMicrotasks();

    gatewayCtx = extractGatewayContext(renderShell());
    const epAfterRetry = renderEndpoint(gatewayCtx);

    // Retry must NOT re-post /v1/team/workspace, must reconcile full metadata, and must not re-bump endpointKey
    expect(switchPosts).toBe(1);
    expect(authMeCalls).toBe(3);
    expect(gatewayCtx.account?.workspace?.workspace_owner_id).toBe('ws-b');
    expect(gatewayCtx.account?.entitlements.max_devices).toBe(20);
    expect(gatewayCtx.account?.subscription.plan).toBe('team');
    expect(epAfterRetry.endpointKey).toBe('1');
    expect(localStorage.getItem('osmat.v25.bootstrap-swr')).toBeNull();
    expect(toasts.some((t) => t.includes('已切换工作区'))).toBe(true);

    const settledPanel = renderPanel(gatewayCtx);
    expect(findElements(settledPanel, (el) => el.type === PlatformInlineErrorBanner)).toHaveLength(0);

    unmountHarness(panelHarness);
    unmountHarness(endpointHarness);
    unmountHarness(shellHarness);
  });

  it('happy-path switch via OsmatSettingsPage dismisses overlays, clears remote target, and avoids duplicate refreshSnapshot', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    stubBrowserEnv();

    const refreshSnapshot = vi.fn(async () => {});
    const clearRemoteTarget = vi.fn();
    const dismissAllOverlays = vi.fn();

    const agentHub = {
      configured: true,
      endpointKey: '0',
      runners: [],
      sessions: [],
      loading: false,
      error: '',
      clearRemoteTarget,
      refreshSnapshot,
    } as unknown as AgentHubGlobalStore;

    const remoteDesktop = {
      detailTarget: { deviceKey: 'dev-a', deviceName: 'Dev A', online: true, runningTaskCount: 0 },
      activeDesktopTarget: { deviceKey: 'dev-a', deviceName: 'Dev A', online: true, runningTaskCount: 0 },
      openDeviceDetail: vi.fn(),
      closeDeviceDetail: vi.fn(),
      openRemoteDesktop: vi.fn(),
      closeRemoteDesktop: vi.fn(),
      dismissAllOverlays,
    } as unknown as RemoteDesktopStore;

    const store = {
      serverVersion: '2.11.7',
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'web' },
      settings: { agentHubBaseUrl: '', hasAgentHubAuth: false },
      pushToast: vi.fn(),
      connectionState: 'connected',
    } as unknown as OsmatProductStore;

    const gatewayCtx: PlatformGatewayContextValue = {
      enabled: true,
      account: makeAccount('ws-a'),
      setAccount: vi.fn(),
      refreshAccount: vi.fn(async () => makeAccount('ws-b')),
      signOut: vi.fn(async () => {}),
      notifyAuthExpired: vi.fn(),
    };

    const settingsHarness = createHookHarness([[PlatformGatewayContext, gatewayCtx]]);
    const SettingsPageComponent = (OsmatSettingsPage as unknown as { type: (props: Record<string, unknown>) => ReactElement | null }).type;
    const settingsTree = renderHook(
      () => SettingsPageComponent({
        isOpen: true,
        onClose: vi.fn(),
        store,
        agentHub,
        remoteDesktop,
        themeMode: 'light',
        onThemeModeChange: vi.fn(),
        prefs: {
          surfaceStyle: 'solid',
          notifications: { ntfyEnabled: false },
        } as never,
        updateUiPrefs: vi.fn(),
        customMediaObjectUrl: null,
        setCustomMediaObjectUrl: vi.fn(),
        resetAppearance: vi.fn(),
        isMobile: false,
        onOpenShortcuts: vi.fn(),
      }),
      settingsHarness,
    );

    const panels = findElements(settingsTree, (el) => el.type === PlatformAccountPanel);
    expect(panels).toHaveLength(1);
    const onWorkspaceSwitched = panels[0]!.props.onWorkspaceSwitched as (() => void) | undefined;
    expect(typeof onWorkspaceSwitched).toBe('function');

    // Invoke onWorkspaceSwitched as PlatformAccountPanel does on commit
    onWorkspaceSwitched!();

    expect(dismissAllOverlays).toHaveBeenCalledTimes(1);
    expect(clearRemoteTarget).toHaveBeenCalledTimes(1);
    // Must NOT call refreshSnapshot synchronously (useAgentHubStore endpointKey effect owns the single call)
    expect(refreshSnapshot).not.toHaveBeenCalled();

    unmountHarness(settingsHarness);
  });

  it('clears tenant caches and suppresses success toast when refreshAccount returns 401', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const { localStorage } = stubBrowserEnv();

    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/me')) {
        meCalls += 1;
        if (meCalls === 1) return Promise.resolve(jsonResponse(makeAccount('ws-a')));
        return Promise.resolve(jsonResponse({ error: 'unauthorized' }, 401));
      }
      if (url.endsWith('/v1/auth/sessions')) return Promise.resolve(jsonResponse({ sessions: [] }));
      if (url.endsWith('/v1/team/workspace') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ switched: true, workspaces: makeAccount('ws-b').workspaces }));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    const shellHarness = createHookHarness();
    const panelHarness = createHookHarness();

    const renderShell = () => renderHook(() => PlatformGatewayShell({ children: null }), shellHarness);
    renderShell();
    await flushMicrotasks();
    let gatewayCtx = extractGatewayContext(renderShell());

    localStorage.setItem('osmat.v25.agenthub-snapshot-cache', JSON.stringify({ stale: 'ws-a' }));
    localStorage.setItem('osmat.v25.bootstrap-swr', JSON.stringify({ stale: 'ws-a' }));
    localStorage.setItem('osmat-theme', 'dark');

    const toasts: string[] = [];
    const store = { pushToast: vi.fn((msg: string) => { toasts.push(msg); }) } as unknown as OsmatProductStore;
    const onWorkspaceSwitched = vi.fn();

    panelHarness.contexts.set(PlatformGatewayContext, gatewayCtx);
    const panelTree = renderHook(() => PlatformAccountPanel({ store, onWorkspaceSwitched }), panelHarness);
    await flushMicrotasks();

    const switchBtn = findElements(panelTree, (el) => el.type === 'button' && textContent(el) === '切换')[0]!;
    (switchBtn.props.onClick as () => void)();
    await flushMicrotasks();

    // Shell should have transitioned to signed-out gate (account === null)
    const afterShellTree = renderShell();
    expect(findElements(afterShellTree, (el) => el.type === PlatformGatewayContext.Provider)).toHaveLength(0);
    expect(localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
    expect(localStorage.getItem('osmat.v25.bootstrap-swr')).toBeNull();
    // Non-tenant UI preference preserved
    expect(localStorage.getItem('osmat-theme')).toBe('dark');
    expect(toasts).toEqual([]);

    unmountHarness(panelHarness);
    unmountHarness(shellHarness);
  });

  it('supports legacy gateways returning empty workspaces array while still committing ws-b scope on 502', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    stubBrowserEnv();

    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/me')) {
        meCalls += 1;
        if (meCalls === 1) return Promise.resolve(jsonResponse(makeAccount('ws-a')));
        return Promise.resolve(jsonResponse({ error: 'timeout' }, 504));
      }
      if (url.endsWith('/v1/auth/sessions')) return Promise.resolve(jsonResponse({ sessions: [] }));
      if (url.endsWith('/v1/team/workspace') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ switched: true, workspaces: [] }));
      }
      return Promise.resolve(jsonResponse({}));
    }));

    const shellHarness = createHookHarness();
    const panelHarness = createHookHarness();
    const renderShell = () => renderHook(() => PlatformGatewayShell({ children: null }), shellHarness);
    renderShell();
    await flushMicrotasks();
    let gatewayCtx = extractGatewayContext(renderShell());

    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    panelHarness.contexts.set(PlatformGatewayContext, gatewayCtx);
    const panelTree = renderHook(() => PlatformAccountPanel({ store }), panelHarness);
    await flushMicrotasks();

    const switchBtn = findElements(panelTree, (el) => el.type === 'button' && textContent(el) === '切换')[0]!;
    (switchBtn.props.onClick as () => void)();
    await flushMicrotasks();

    gatewayCtx = extractGatewayContext(renderShell());
    expect(gatewayCtx.account?.workspace?.workspace_owner_id).toBe('ws-b');
    expect(gatewayCtx.account?.workspaces?.find((w) => w.workspace_owner_id === 'ws-b')?.current).toBe(true);
    expect(gatewayCtx.account?.workspaces?.find((w) => w.workspace_owner_id === 'ws-a')?.current).toBe(false);

    unmountHarness(panelHarness);
    unmountHarness(shellHarness);
  });
});
