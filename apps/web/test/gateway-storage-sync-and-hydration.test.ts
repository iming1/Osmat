/**
 * Behavioral regression tests for cross-tab `osmat-gateway-base` storage sync
 * and cold-boot hydration-aware endpoint comparison (`gateway-storage-sync-and-hydration.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';
import type { OsmatProductStore } from '../src/types/product';

type StorageListener = (event: StorageEvent) => void;

interface HookHarness {
  cursor: number;
  slots: unknown[];
  pendingLayoutEffects: Array<{ idx: number; deps?: readonly unknown[]; fn: () => void | (() => void) }>;
  pendingEffects: Array<{ idx: number; deps?: readonly unknown[]; fn: () => void | (() => void) }>;
  effectCleanups: Map<number, (() => void) | undefined>;
  effectDeps: Map<number, readonly unknown[] | undefined>;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    slots: [],
    pendingLayoutEffects: [],
    pendingEffects: [],
    effectCleanups: new Map(),
    effectDeps: new Map(),
  };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushEffects(h: HookHarness, queue: HookHarness['pendingEffects']): void {
  while (queue.length > 0) {
    const item = queue.shift()!;
    const prevDeps = h.effectDeps.get(item.idx);
    if (h.effectDeps.has(item.idx) && !depsChanged(prevDeps, item.deps)) continue;
    h.effectCleanups.get(item.idx)?.();
    h.effectDeps.set(item.idx, item.deps);
    const cleanup = item.fn();
    h.effectCleanups.set(item.idx, typeof cleanup === 'function' ? cleanup : undefined);
  }
}

function unmountHarness(h: HookHarness): void {
  for (const cleanup of h.effectCleanups.values()) cleanup?.();
  h.effectCleanups.clear();
  h.effectDeps.clear();
}

function createTrackedStorage() {
  const store = new Map<string, string>();
  const setCalls: Array<[string, string]> = [];
  const removeCalls: string[] = [];
  const storage: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) {
      removeCalls.push(key);
      store.delete(key);
    },
    setItem(key: string, value: string) {
      const str = String(value);
      setCalls.push([key, str]);
      store.set(key, str);
    },
  };
  return {
    storage,
    setCalls,
    removeCalls,
    clearWriteCounts() {
      setCalls.length = 0;
      removeCalls.length = 0;
    },
    setRawExternal(key: string, value: string | null) {
      if (value === null) store.delete(key);
      else store.set(key, value);
    },
    clearRawExternal() {
      store.clear();
    },
  };
}

function installBrowserWindow(origin = 'http://127.0.0.1:4390') {
  const local = createTrackedStorage();
  const session = createTrackedStorage();
  const listeners = new Map<string, Set<EventListener>>();
  const url = new URL(origin);
  const win = {
    localStorage: local.storage,
    sessionStorage: session.storage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    navigator: { onLine: true },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: (type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', local.storage);
  vi.stubGlobal('sessionStorage', session.storage);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  const dispatchStorage = (init: { key: string | null; newValue?: string | null; storageArea?: Storage | null }) => {
    const event = {
      key: init.key,
      newValue: init.newValue ?? null,
      storageArea: init.storageArea === undefined ? local.storage : init.storageArea,
    } as StorageEvent;
    for (const fn of Array.from(listeners.get('storage') ?? [])) {
      (fn as StorageListener)(event);
    }
  };

  return { win, local, session, listeners, dispatchStorage };
}

function makeSession(sessionId: string, title: string): PersistentChatSession {
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'model-A',
    harnessMode: 'auto',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-26T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    entries: [],
    todos: [],
  };
}

function makeBootstrapResponse(label: string, session: PersistentChatSession) {
  return Response.json({
    ok: true,
    version: `2.11.7-${label}`,
    sessions: [session],
    models: [{ id: `model-${label}`, label: `Model ${label}`, provider: label, modalities: { input: ['text'], output: ['text'] } }],
    settings: { defaultModelId: `model-${label}`, startInstruction: `prompt-${label}` },
    workspaces: [{ id: `ws-${label}`, path: `/repo-${label}`, label, exists: true }],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true, description: 'osmat' }],
  });
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    name: id,
    online: true,
    hostGeneration: `gen-${id}`,
    lastSeenAt: Date.now(),
    workspaces: [],
    candidates: [],
  };
}

function makeRemoteSession(runnerId: string, hubSessionId: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    providerSessionId: `prov-${hubSessionId}`,
    agent: 'codex',
    title: `Session ${hubSessionId}`,
    workspacePath: '/repo',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    updatedAt: new Date().toISOString(),
  };
}

function installReactMock(harnessRef: { current: HookHarness }) {
  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        if (!(idx in h.slots)) {
          h.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          h.slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.slots[idx] as T) : next;
        };
        return [h.slots[idx] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        if (!(idx in h.slots)) h.slots[idx] = { current: initial };
        return h.slots[idx] as { current: T };
      },
      useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        const prev = h.slots[idx] as { value: T; deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = fn();
          h.slots[idx] = { value, deps };
          return value;
        }
        return prev.value;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        const prev = h.slots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          h.slots[idx] = { fn, deps };
          return fn;
        }
        return prev.fn;
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        h.pendingLayoutEffects.push({ idx, deps, fn });
      },
      useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
        const h = harnessRef.current;
        const idx = h.cursor++;
        h.pendingEffects.push({ idx, deps, fn });
      },
      useSyncExternalStore: <T,>(_sub: (onStoreChange: () => void) => () => void, getSnapshot: () => T) => getSnapshot(),
    };
  });
}

function mockNonPlatformGateway() {
  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return {
      ...actual,
      isPlatformGatewayBuild: () => false,
      usePlatformGateway: () => ({ enabled: false, account: null }),
    };
  });
}

afterEach(() => {
  vi.doUnmock('react');
  vi.doUnmock('../src/lib/platformGateway');
  vi.doUnmock('../src/lib/agenthubRemoteClient');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('Cross-tab osmat-gateway-base storage sync', () => {
  it('syncs useProductStore on cross-tab storage change and clear without echoing localStorage writes', async () => {
    const env = installBrowserWindow('http://127.0.0.1:4390');
    const bootstrapUrls: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        bootstrapUrls.push(url);
        if (url.startsWith('https://gateway-b.example.com')) {
          return Promise.resolve(makeBootstrapResponse('B', makeSession('sess_b', 'Gateway B Session')));
        }
        if (url.startsWith('https://gateway-a.example.com')) {
          return Promise.resolve(makeBootstrapResponse('A', makeSession('sess_a', 'Gateway A Session')));
        }
        return Promise.resolve(makeBootstrapResponse('LOCAL', makeSession('sess_local', 'Local Session')));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    vi.resetModules();
    const harness = createHookHarness();
    const harnessRef = { current: harness };
    installReactMock(harnessRef);

    const storeMod = await import('../src/state/useProductStore');
    const apiMod = await import('../src/state/productApiClient');

    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');
    const renderStore = (): OsmatProductStore => {
      harness.cursor = 0;
      const res = storeMod.useProductStore();
      flushEffects(harness, harness.pendingLayoutEffects);
      flushEffects(harness, harness.pendingEffects);
      return res;
    };

    let store = renderStore();
    await vi.waitFor(() => {
      store = renderStore();
      expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_a']);
    });
    expect(bootstrapUrls.some((u) => u.startsWith('https://gateway-a.example.com/v1/product/bootstrap'))).toBe(true);
    expect(store.gatewayBaseUrl).toBe('https://gateway-a.example.com');

    // Unrelated key and non-localStorage events must be ignored
    env.local.clearWriteCounts();
    const countBeforeIgnore = bootstrapUrls.length;
    env.dispatchStorage({ key: 'unrelated-key', newValue: '1' });
    env.dispatchStorage({ key: apiMod.GATEWAY_BASE_STORAGE_KEY, newValue: 'https://gateway-b.example.com', storageArea: env.session.storage });
    expect(bootstrapUrls.length).toBe(countBeforeIgnore);

    // Tab B writes osmat-gateway-base -> Tab A receives storage event
    env.local.setRawExternal(apiMod.GATEWAY_BASE_STORAGE_KEY, 'https://gateway-b.example.com');
    env.local.clearWriteCounts();
    env.dispatchStorage({ key: apiMod.GATEWAY_BASE_STORAGE_KEY, newValue: 'https://gateway-b.example.com' });

    await vi.waitFor(() => {
      store = renderStore();
      expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    });
    expect(bootstrapUrls.some((u) => u.startsWith('https://gateway-b.example.com/v1/product/bootstrap'))).toBe(true);

    // Must NOT echo setItem/removeItem for osmat-gateway-base
    expect(env.local.setCalls.filter(([k]) => k === apiMod.GATEWAY_BASE_STORAGE_KEY)).toEqual([]);
    expect(env.local.removeCalls.filter((k) => k === apiMod.GATEWAY_BASE_STORAGE_KEY)).toEqual([]);
    expect(store.gatewayBaseUrl).toBe('https://gateway-b.example.com');

    // Tab B clears localStorage (event.key === null) -> Tab A resets to default without echoing storage writes
    env.local.clearRawExternal();
    env.local.clearWriteCounts();
    env.dispatchStorage({ key: null, newValue: null });

    await vi.waitFor(() => {
      store = renderStore();
      expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_local']);
    });
    expect(bootstrapUrls.some((u) => u.startsWith('/v1/product/bootstrap'))).toBe(true);
    expect(env.local.setCalls.filter(([k]) => k === apiMod.GATEWAY_BASE_STORAGE_KEY)).toEqual([]);
    expect(env.local.removeCalls.filter((k) => k === apiMod.GATEWAY_BASE_STORAGE_KEY)).toEqual([]);
    expect(store.gatewayBaseUrl).toBe('');

    // Unmount removes window storage listener cleanly
    unmountHarness(harness);
    expect(env.listeners.get('storage')?.size ?? 0).toBe(0);
  });

  it('re-binds SSE stream to Gateway B and blocks poisoned cache writes across 20 cross-tab switch trials (0/20 split-brain, 0/20 poisoned writes)', async () => {
    let splitBrainCount = 0;
    let poisonedCacheWrites = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      const env = installBrowserWindow('http://127.0.0.1:4390');
      const streamUrls: string[] = [];
      let streamCloseCount = 0;

      vi.resetModules();
      const harness = createHookHarness();
      const harnessRef = { current: harness };
      installReactMock(harnessRef);
      mockNonPlatformGateway();

      const apiMod = await import('../src/state/productApiClient');
      const fsmMod = await import('../src/state/agentHubFsm');

      vi.doMock('../src/lib/agenthubRemoteClient', async () => {
        const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
        return {
          ...actual,
          fetchRemoteSessionsSnapshot: vi.fn(async (): Promise<RemoteSessionsSnapshot> => {
            const url = apiMod.resolveHubApiUrl('/v3/remote/snapshot');
            const isB = url.startsWith('https://gateway-b.example.com');
            return {
              configured: true,
              cursor: isB ? 20 : 10,
              runners: [makeRunner(isB ? 'runner-B' : 'runner-A')],
              sessions: [makeRemoteSession(isB ? 'runner-B' : 'runner-A', isB ? 'sess-B' : 'sess-A')],
            };
          }),
          subscribeRemoteStream: vi.fn((_afterCursor: number, _onEvent: unknown, onStatus?: (s: 'connected' | 'disconnected') => void) => {
            streamUrls.push(apiMod.resolveHubApiUrl('/v3/remote/stream'));
            onStatus?.('connected');
            return () => { streamCloseCount += 1; };
          }),
          resetRemoteStreamAuthBlocks: vi.fn(),
          reviveRemoteStreams: vi.fn(),
        };
      });

      const endpointMod = await import('../src/state/useAgentHubEndpoint');
      const hubStoreMod = await import('../src/state/useAgentHubStore');

      apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');
      const endpointA = endpointMod.computeAgentHubEndpoint({
        gatewayBaseUrl: 'https://gateway-a.example.com',
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-a',
      });

      // 1. Mount useAgentHubStore on Gateway A and establish SSE stream on Gateway A
      const params = {
        gatewayBaseUrl: 'https://gateway-a.example.com',
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-a',
        onToast: vi.fn(),
      };
      const renderHub = () => {
        harness.cursor = 0;
        const res = hubStoreMod.useAgentHubStore(params);
        flushEffects(harness, harness.pendingLayoutEffects);
        flushEffects(harness, harness.pendingEffects);
        return res;
      };

      let hub = renderHub();
      await new Promise((r) => setTimeout(r, 0));
      hub = renderHub();
      expect(streamUrls[0]).toBe('https://gateway-a.example.com/v3/remote/stream');

      // Also mount a standalone endpoint hook to capture Gateway A's writeCache closure before the switch
      const epHarness = createHookHarness();
      harnessRef.current = epHarness;
      epHarness.cursor = 0;
      const epBefore = endpointMod.useAgentHubEndpoint({
        gatewayBaseUrl: 'https://gateway-a.example.com',
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-a',
      });
      flushEffects(epHarness, epHarness.pendingLayoutEffects);
      flushEffects(epHarness, epHarness.pendingEffects);

      // 2. Tab B switches osmat-gateway-base to Gateway B in localStorage
      env.local.setRawExternal(apiMod.GATEWAY_BASE_STORAGE_KEY, 'https://gateway-b.example.com');

      // During the cross-tab race window (before storage event re-render), stale Gateway A writeCache fires with Gateway B data
      env.local.storage.removeItem('osmat.v25.agenthub-snapshot-cache');
      epBefore.writeCache({
        cachedAt: Date.now(),
        configured: true,
        cursor: 20,
        runners: [makeRunner('runner-B')],
        sessions: [makeRemoteSession('runner-B', 'sess-B')],
      });
      const poisoned = fsmMod.readCachedAgentHubSnapshot();
      if (poisoned && poisoned.endpoint?.hub === endpointA.hub && poisoned.runners.some((r) => r.id === 'runner-B')) {
        poisonedCacheWrites += 1;
      }

      // 3. Storage event arrives in Tab A -> useAgentHubEndpoint bumps revision -> useAgentHubStore resets & re-binds SSE to Gateway B
      harnessRef.current = harness;
      env.dispatchStorage({ key: apiMod.GATEWAY_BASE_STORAGE_KEY, newValue: 'https://gateway-b.example.com' });
      hub = renderHub();
      await new Promise((r) => setTimeout(r, 0));
      hub = renderHub();

      const latestStreamUrl = streamUrls[streamUrls.length - 1];
      const liveHttpUrl = apiMod.resolveHubApiUrl('/v3/remote/snapshot');
      if (
        !latestStreamUrl?.startsWith('https://gateway-b.example.com') ||
        !liveHttpUrl.startsWith('https://gateway-b.example.com') ||
        streamCloseCount < 1 ||
        hub.endpointKey === '0'
      ) {
        splitBrainCount += 1;
      }

      unmountHarness(epHarness);
      unmountHarness(harness);
    }

    expect(poisonedCacheWrites).toBe(0);
    expect(splitBrainCount).toBe(0);
  });

  async function setupEndpointTest() {
    const env = installBrowserWindow('http://127.0.0.1:4390');
    vi.resetModules();
    const h = createHookHarness();
    const harnessRef = { current: h };
    installReactMock(harnessRef);
    mockNonPlatformGateway();
    const [apiMod, fsmMod, endpointMod] = await Promise.all([
      import('../src/state/productApiClient'),
      import('../src/state/agentHubFsm'),
      import('../src/state/useAgentHubEndpoint'),
    ]);
    const onEndpointChange = vi.fn();
    const renderEp = (gatewayBaseUrl: string) => {
      h.cursor = 0;
      const res = endpointMod.useAgentHubEndpoint({ gatewayBaseUrl }, onEndpointChange);
      flushEffects(h, h.pendingLayoutEffects);
      flushEffects(h, h.pendingEffects);
      return res;
    };
    return { env, h, apiMod, fsmMod, endpointMod, onEndpointChange, renderEp };
  }

  it('resets remote endpoint and resumes snapshot cache writes on same-tab custom gateway clear', async () => {
    const { h, apiMod, fsmMod, endpointMod, onEndpointChange, renderEp } = await setupEndpointTest();

    apiMod.setStoredGatewayBaseUrl('https://gw-a.example');
    const before = renderEp('https://gw-a.example');
    expect(before.endpointKey).toBe('0');
    expect(before.draftScope.endpoint).toBe('https://gw-a.example');
    expect(onEndpointChange).toHaveBeenCalledTimes(0);

    // Same-tab clear updates localStorage without firing a window storage event
    apiMod.setStoredGatewayBaseUrl('');
    const after = renderEp('');
    expect(after.endpointKey).toBe('1');
    expect(onEndpointChange).toHaveBeenCalledTimes(1);
    expect(after.draftScope.endpoint).toBe('http://127.0.0.1:4390');

    after.writeCache({
      cachedAt: Date.now(),
      configured: true,
      cursor: 5,
      runners: [makeRunner('runner-local')],
      sessions: [makeRemoteSession('runner-local', 'sess-local')],
    });
    const persisted = fsmMod.readCachedAgentHubSnapshot();
    expect(Boolean(persisted)).toBe(true);
    expect(persisted?.endpoint?.hub).toBe(endpointMod.computeAgentHubEndpoint({ gatewayBaseUrl: '' }).hub);
    expect(persisted?.runners.map((r) => r.id)).toEqual(['runner-local']);

    unmountHarness(h);
  });

  it('does not resurrect an old gateway from stale storageOverride after mixed cross-tab switch and same-tab reset', async () => {
    const { env, h, apiMod, fsmMod, endpointMod, onEndpointChange, renderEp } = await setupEndpointTest();

    const initial = renderEp('');
    expect(initial.endpointKey).toBe('0');
    expect(initial.draftScope.endpoint).toBe('http://127.0.0.1:4390');

    // Cross-tab switch records storageOverride with propValue === ''
    env.local.setRawExternal(apiMod.GATEWAY_BASE_STORAGE_KEY, 'https://gw-b.example');
    env.dispatchStorage({ key: apiMod.GATEWAY_BASE_STORAGE_KEY, newValue: 'https://gw-b.example' });
    const afterStorage = renderEp('');
    expect(afterStorage.endpointKey).toBe('1');
    expect(afterStorage.draftScope.endpoint).toBe('https://gw-b.example');

    const synced = renderEp('https://gw-b.example');
    expect(synced.endpointKey).toBe('1');
    expect(synced.draftScope.endpoint).toBe('https://gw-b.example');

    // Same-tab reset back to initial propValue ('') must ignore stale storageOverride
    apiMod.setStoredGatewayBaseUrl('');
    const reset = renderEp('');
    expect(reset.endpointKey).toBe('2');
    expect(onEndpointChange).toHaveBeenCalledTimes(2);
    expect(reset.draftScope.endpoint).toBe('http://127.0.0.1:4390');

    reset.writeCache({
      cachedAt: Date.now(),
      configured: true,
      cursor: 7,
      runners: [makeRunner('runner-reset')],
      sessions: [makeRemoteSession('runner-reset', 'sess-reset')],
    });
    const persisted = fsmMod.readCachedAgentHubSnapshot();
    expect(Boolean(persisted)).toBe(true);
    expect(persisted?.endpoint?.hub).toBe(endpointMod.computeAgentHubEndpoint({ gatewayBaseUrl: '' }).hub);
    expect(persisted?.runners.map((r) => r.id)).toEqual(['runner-reset']);

    unmountHarness(h);
  });
});

describe('Cold-boot hydration-aware endpoint comparison', () => {
  it('preserves warm cache and activeTarget with 0 resets on matching account hydration (20/20 trials) and triggers 1 reset on real account switch or logout', async () => {
    let warmCacheDiscards = 0;
    let sameAccountResets = 0;
    let realSwitchResets = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      installBrowserWindow('http://127.0.0.1:4390');
      vi.resetModules();
      const h1 = createHookHarness();
      const harnessRef = { current: h1 };
      installReactMock(harnessRef);
      mockNonPlatformGateway();

      vi.doMock('../src/lib/agenthubRemoteClient', async () => {
        const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
        return {
          ...actual,
          fetchRemoteSessionsSnapshot: vi.fn(() => new Promise<RemoteSessionsSnapshot>(() => {})),
          subscribeRemoteStream: vi.fn(() => () => {}),
          resetRemoteStreamAuthBlocks: vi.fn(),
          reviveRemoteStreams: vi.fn(),
        };
      });

      const apiMod = await import('../src/state/productApiClient');
      const fsmMod = await import('../src/state/agentHubFsm');
      const epFresh = await import('../src/state/useAgentHubEndpoint');
      const storeFresh = await import('../src/state/useAgentHubStore');

      apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');
      const accountASettings = {
        gatewayBaseUrl: 'https://gateway-a.example.com',
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-a',
      };
      const accountBSettings = {
        gatewayBaseUrl: 'https://gateway-a.example.com',
        agentHubBaseUrl: 'https://hub-a.example.com',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-b',
      };
      const unhydratedSettings = {
        gatewayBaseUrl: 'https://gateway-a.example.com',
      };

      const endpointA = epFresh.computeAgentHubEndpoint(accountASettings);
      fsmMod.writeCachedAgentHubSnapshot({
        endpoint: endpointA,
        cachedAt: Date.now(),
        configured: true,
        cursor: 42,
        runners: [makeRunner('runner-warm-A')],
        sessions: [makeRemoteSession('runner-warm-A', 'sess-warm-A')],
      });

      // --- Part 1: Matching account hydration (must preserve warm cache & activeTarget, 0 resets) ---

      const initialTarget = { runnerId: 'runner-warm-A', hubSessionId: 'sess-warm-A' };
      const renderStore1 = (settings: typeof unhydratedSettings | typeof accountASettings) => {
        harnessRef.current = h1;
        h1.cursor = 0;
        const res = storeFresh.useAgentHubStore({
          ...settings,
          initialTarget,
          onToast: vi.fn(),
        });
        flushEffects(h1, h1.pendingLayoutEffects);
        flushEffects(h1, h1.pendingEffects);
        return res;
      };

      const onEndpointChange1 = vi.fn();
      const epH1 = createHookHarness();
      const renderEp1 = (settings: typeof unhydratedSettings | typeof accountASettings) => {
        harnessRef.current = epH1;
        epH1.cursor = 0;
        const res = epFresh.useAgentHubEndpoint(settings, onEndpointChange1);
        flushEffects(epH1, epH1.pendingLayoutEffects);
        flushEffects(epH1, epH1.pendingEffects);
        return res;
      };

      // Initial mount with unhydrated settings (account === undefined)
      const epMount = renderEp1(unhydratedSettings);
      const storeMount = renderStore1(unhydratedSettings);
      if (
        !epMount.initial.cache ||
        epMount.initial.changed ||
        storeMount.runners.length === 0 ||
        storeMount.activeTarget?.hubSessionId !== 'sess-warm-A'
      ) {
        warmCacheDiscards += 1;
      }

      // Bootstrap hydrates the matching account
      const epHydrated = renderEp1(accountASettings);
      const storeHydrated = renderStore1(accountASettings);
      if (epHydrated.endpointKey !== '0' || storeHydrated.endpointKey !== '0' || onEndpointChange1.mock.calls.length !== 0) {
        sameAccountResets += 1;
      }
      expect(storeHydrated.activeTarget).toEqual(initialTarget);

      // Logout after hydration (accountHash -> undefined) must trigger 1 reset
      const epLoggedOut = renderEp1(unhydratedSettings);
      expect(epLoggedOut.endpointKey).toBe('1');
      expect(onEndpointChange1).toHaveBeenCalledTimes(1);

      unmountHarness(epH1);
      unmountHarness(h1);

      // --- Part 2: Real account switch on hydration (must trigger exactly 1 reset and clear activeTarget) ---
      fsmMod.writeCachedAgentHubSnapshot({
        endpoint: endpointA,
        cachedAt: Date.now(),
        configured: true,
        cursor: 42,
        runners: [makeRunner('runner-warm-A')],
        sessions: [makeRemoteSession('runner-warm-A', 'sess-warm-A')],
      });
      const h2 = createHookHarness();
      const renderStore2 = (settings: typeof unhydratedSettings | typeof accountBSettings) => {
        harnessRef.current = h2;
        h2.cursor = 0;
        const res = storeFresh.useAgentHubStore({
          ...settings,
          initialTarget,
          onToast: vi.fn(),
        });
        flushEffects(h2, h2.pendingLayoutEffects);
        flushEffects(h2, h2.pendingEffects);
        return res;
      };

      const mount2 = renderStore2(unhydratedSettings);
      expect(mount2.activeTarget).toEqual(initialTarget);
      expect(mount2.endpointKey).toBe('0');

      const switched2 = renderStore2(accountBSettings);
      const settled2 = renderStore2(accountBSettings);
      if (switched2.endpointKey === '1' && settled2.activeTarget === null) {
        realSwitchResets += 1;
      }

      unmountHarness(h2);
    }

    expect(warmCacheDiscards).toBe(0);
    expect(sameAccountResets).toBe(0);
    expect(realSwitchResets).toBe(20);
  });

  it('discards warm cache and clears activeTarget on mount when cached endpoint.hub belongs to a different gateway', async () => {
    installBrowserWindow('http://127.0.0.1:4390');
    vi.resetModules();

    const h = createHookHarness();
    const harnessRef = { current: h };
    installReactMock(harnessRef);
    mockNonPlatformGateway();

    const apiMod = await import('../src/state/productApiClient');
    const fsmMod = await import('../src/state/agentHubFsm');
    const endpointMod = await import('../src/state/useAgentHubEndpoint');

    const endpointOldGateway = endpointMod.computeAgentHubEndpoint({
      gatewayBaseUrl: 'https://gateway-old.example.com',
      agentHubBaseUrl: 'https://hub.example.com',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-a',
    });
    fsmMod.writeCachedAgentHubSnapshot({
      endpoint: endpointOldGateway,
      cachedAt: Date.now(),
      configured: true,
      cursor: 10,
      runners: [makeRunner('runner-old')],
      sessions: [makeRemoteSession('runner-old', 'sess-old')],
    });

    apiMod.setStoredGatewayBaseUrl('https://gateway-new.example.com');
    h.cursor = 0;
    const ep = endpointMod.useAgentHubEndpoint({ gatewayBaseUrl: 'https://gateway-new.example.com' });
    flushEffects(h, h.pendingLayoutEffects);
    flushEffects(h, h.pendingEffects);

    expect(ep.initial.changed).toBe(true);
    expect(ep.initial.cache).toBeNull();
    unmountHarness(h);
  });
});
