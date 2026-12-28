/**
 * Component regression tests for `SettingsCrossDevicePanel`:
 * - Initial `osmat-skeleton-card` loading placeholders (`role="status"`, `aria-busy="true"`)
 * - Retryable `InlineErrorBanner` (`role="alert"`) on config load failure with disabled switches and recovery
 * - Explicit peer loading/error/empty states reserving `暂无在线手机节点` / `None online yet` for confirmed empty peers
 * - Unmount abort of active `GET` requests via `AbortController` and stale `GET` suppression after user toggles
 * - Busy switch locking during in-flight `PUT /v1/cross-device/config`
 * - Rollback to last server-confirmed config (`confirmedCrossRef`) and localized error toast on failed `PUT`
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  callbackCursor: number;
  effectCursor: number;
  idCounter: number;
  active: boolean;
}

const h = vi.hoisted((): HarnessState => ({
  states: [],
  refs: [],
  memos: [],
  callbacks: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  memoCursor: 0,
  callbackCursor: 0,
  effectCursor: 0,
  idCounter: 0,
  active: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!h.active) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!h.active) return actual.useRef(initial);
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!h.active) return actual.useMemo(factory, deps);
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      if (!h.active) return actual.useCallback(fn, deps ?? []);
      const idx = h.callbackCursor++;
      const prev = h.callbacks[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.fn as T;
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!h.active) return actual.useId();
      return `:cross-dev-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { SettingsCrossDevicePanel } from '../src/components/SettingsCrossDevicePanel';
import { InlineErrorBanner, SettingsSwitchRow } from '../src/components/Primitives';
import { DEFAULT_UI_PREFS, type OsmatCrossDevicePrefs, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

function resetHarness(): void {
  h.states = [];
  h.refs = [];
  h.memos = [];
  h.callbacks = [];
  h.effects = [];
  h.pendingEffects = [];
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.callbackCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.active = false;
}

function renderWithHarness(renderFn: () => ReactElement): { tree: ReactElement; html: string } {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.callbackCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.pendingEffects = [];
  h.active = true;
  const tree = renderFn();
  h.active = false;
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function flushEffects(): void {
  const pending = h.pendingEffects.splice(0);
  for (const item of pending) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = {
      deps: item.deps,
      cleanup: typeof cleanup === 'function' ? cleanup : undefined,
    };
  }
}

function unmountHarness(): void {
  for (const eff of h.effects) eff?.cleanup?.();
  resetHarness();
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node) return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) acc.push(node);
    findElements(node.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makeStore(): OsmatProductStore {
  return {
    hostCapabilities: { platform: 'win32', workspaceRoot: '/tmp/workspace' },
    connectionMode: 'server-hub',
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function makePrefs(crossOverrides: Partial<OsmatCrossDevicePrefs> = {}): OsmatUiPreferences {
  return {
    ...DEFAULT_UI_PREFS,
    crossDevice: {
      ...DEFAULT_UI_PREFS.crossDevice!,
      ...crossOverrides,
    },
  };
}

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origDocument = globalThis.document;

function installBrowserGlobals(): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {
        origin: 'http://localhost:3430',
        protocol: 'http:',
        host: 'localhost:3430',
        hostname: 'localhost',
        port: '3430',
        pathname: '/',
        search: '',
        href: 'http://localhost:3430/',
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { lang: 'zh-CN' },
    },
  });
}

beforeEach(() => {
  resetHarness();
});

afterEach(() => {
  unmountHarness();
  globalThis.fetch = origFetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
});

describe('SettingsCrossDevicePanel', () => {
  it('renders osmat-skeleton-card placeholders while initial config loads and hydrates live config + phones', async () => {
    installBrowserGlobals();
    const configDeferred = createDeferred<Response>();
    const peersDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/cross-device/config')) return configDeferred.promise;
      if (url.includes('/v1/cross-device/peers')) return peersDeferred.promise;
      return Promise.resolve(jsonRes({}, 404));
    }) as typeof fetch;

    const store = makeStore();
    let prefs = makePrefs({ enablePhoneControlTools: false, allowRemoteDeviceControl: false });
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };
    const render = () => SettingsCrossDevicePanel({ store, prefs, updateUiPrefs, onBack: vi.fn() });

    let view = renderWithHarness(render);
    flushEffects();

    expect(view.html).toContain('role="status"');
    expect(view.html).toContain('aria-busy="true"');
    expect(view.html).toContain('osmat-skeleton-card');
    expect(view.html).not.toContain('role="alert"');

    configDeferred.resolve(
      jsonRes({
        ok: true,
        config: {
          enablePcControlTools: true,
          enablePhoneControlTools: true,
          allowRemoteDeviceControl: false,
          reuseRunnerForRemoteControl: true,
        },
      }),
    );
    await flushMicrotasks();

    // Config ready while peers are still loading -> phone row must show loading state, not "暂无在线手机节点"
    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    expect(view.html).toContain('加载中…');
    expect(view.html).not.toContain('暂无在线手机节点');
    expect(prefs.crossDevice?.enablePhoneControlTools).toBe(true);

    peersDeferred.resolve(
      jsonRes({
        ok: true,
        pcs: [],
        phones: [
          { id: 'phone-1', name: 'Pixel 9', online: true },
          { id: 'phone-2', name: 'Offline Phone', online: false },
        ],
      }),
    );
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).toContain('Pixel 9');
    expect(view.html).not.toContain('Offline Phone');
    const switches = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    expect(switches.length).toBe(3);
    expect(switches.every((sw) => sw.props.disabled === false)).toBe(true);
  });

  it('renders retryable InlineErrorBanner on config load failure, disables switches, and recovers on retry', async () => {
    installBrowserGlobals();
    const retryConfigDeferred = createDeferred<Response>();
    let configCalls = 0;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/cross-device/config')) {
        configCalls += 1;
        if (configCalls === 1) return Promise.resolve(jsonRes({ message: 'hub down' }, 503));
        return retryConfigDeferred.promise;
      }
      return Promise.resolve(jsonRes({ ok: true, pcs: [], phones: [] }));
    }) as typeof fetch;

    const store = makeStore();
    let prefs = makePrefs({ enablePhoneControlTools: false });
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };
    const render = () => SettingsCrossDevicePanel({ store, prefs, updateUiPrefs, onBack: vi.fn() });

    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    const banners = findElements(view.tree, (el) => el.type === InlineErrorBanner);
    expect(banners).toHaveLength(1);
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('重试');

    // Switches must remain disabled against stale defaults while config load is in error state
    const switches = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    expect(switches.length).toBe(3);
    expect(switches.every((sw) => sw.props.disabled === true)).toBe(true);

    // Click Retry -> retrying state shows while request is in flight
    (banners[0].props.onRetry as () => void)();
    view = renderWithHarness(render);
    const retryingBanner = findElements(view.tree, (el) => el.type === InlineErrorBanner)[0];
    expect(retryingBanner.props.retrying).toBe(true);
    expect(view.html).toContain('重试中…');

    retryConfigDeferred.resolve(
      jsonRes({
        ok: true,
        config: {
          enablePcControlTools: true,
          enablePhoneControlTools: true,
          allowRemoteDeviceControl: true,
          reuseRunnerForRemoteControl: true,
        },
      }),
    );
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(prefs.crossDevice?.enablePhoneControlTools).toBe(true);
    const recoveredSwitches = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    expect(recoveredSwitches.every((sw) => sw.props.disabled === false)).toBe(true);
  });

  it('does not show None online yet when peers load fails and recovers with Retry', async () => {
    installBrowserGlobals();
    let peersCalls = 0;
    const retryPeersDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/cross-device/config')) {
        return Promise.resolve(
          jsonRes({
            ok: true,
            config: {
              enablePcControlTools: true,
              enablePhoneControlTools: true,
              allowRemoteDeviceControl: true,
              reuseRunnerForRemoteControl: true,
            },
          }),
        );
      }
      peersCalls += 1;
      if (peersCalls === 1) return Promise.reject(new Error('ECONNREFUSED'));
      return retryPeersDeferred.promise;
    }) as typeof fetch;

    const store = makeStore();
    let prefs = makePrefs();
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };
    const render = () => SettingsCrossDevicePanel({ store, prefs, updateUiPrefs, onBack: vi.fn() });

    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).toContain('读取失败');
    expect(view.html).not.toContain('暂无在线手机节点');
    const banners = findElements(view.tree, (el) => el.type === InlineErrorBanner);
    expect(banners).toHaveLength(1);

    // Retry peers -> resolves with confirmed empty peer list -> now shows "暂无在线手机节点"
    (banners[0].props.onRetry as () => void)();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)[0].props.retrying).toBe(true);

    retryPeersDeferred.resolve(jsonRes({ ok: true, pcs: [], phones: [] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('暂无在线手机节点');
  });

  it('aborts active GET requests on unmount and ignores stale config GET after a newer request or user toggle', async () => {
    installBrowserGlobals();
    const signals: Array<{ url: string; signal?: AbortSignal | null }> = [];
    const pendingConfig = createDeferred<Response>();
    const pendingPeers = createDeferred<Response>();

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      signals.push({ url, signal: init?.signal });
      if (url.includes('/v1/cross-device/config')) return pendingConfig.promise;
      return pendingPeers.promise;
    }) as typeof fetch;

    const store = makeStore();
    let prefs = makePrefs();
    const updateUiPrefs = vi.fn((fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    });

    renderWithHarness(() => SettingsCrossDevicePanel({ store, prefs, updateUiPrefs, onBack: vi.fn() }));
    flushEffects();
    expect(signals).toHaveLength(2);
    expect(signals.every((entry) => entry.signal && !entry.signal.aborted)).toBe(true);

    // Unmount aborts both in-flight GETs
    unmountHarness();
    expect(signals.every((entry) => entry.signal?.aborted === true)).toBe(true);

    // Resolving aborted GETs after unmount must not hydrate prefs
    pendingConfig.resolve(
      jsonRes({
        ok: true,
        config: {
          enablePcControlTools: false,
          enablePhoneControlTools: false,
          allowRemoteDeviceControl: false,
          reuseRunnerForRemoteControl: false,
        },
      }),
    );
    pendingPeers.resolve(jsonRes({ ok: true, pcs: [], phones: [{ id: 'p1', name: 'Late Phone', online: true }] }));
    await flushMicrotasks();
    expect(updateUiPrefs).not.toHaveBeenCalled();

    // Now test stale GET suppression: a re-triggered GET hangs while user toggles a switch, then the late GET resolves with old data
    resetHarness();
    const lateConfigGet = createDeferred<Response>();
    let cfgGetAttempt = 0;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/cross-device/config') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as OsmatCrossDevicePrefs;
        return Promise.resolve(jsonRes({ ok: true, config: body }));
      }
      if (url.includes('/v1/cross-device/config')) {
        cfgGetAttempt += 1;
        if (cfgGetAttempt === 1) {
          return Promise.resolve(
            jsonRes({
              ok: true,
              config: {
                enablePcControlTools: true,
                enablePhoneControlTools: true,
                allowRemoteDeviceControl: true,
                reuseRunnerForRemoteControl: true,
              },
            }),
          );
        }
        return lateConfigGet.promise;
      }
      return Promise.resolve(jsonRes({ ok: true, pcs: [], phones: [] }));
    }) as typeof fetch;

    let prefs2 = makePrefs({ enablePhoneControlTools: true });
    let updateUiPrefs2 = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs2 = fn(prefs2);
    };
    const render2 = () => SettingsCrossDevicePanel({ store, prefs: prefs2, updateUiPrefs: updateUiPrefs2, onBack: vi.fn() });

    let view2 = renderWithHarness(render2);
    flushEffects();
    await flushMicrotasks();
    view2 = renderWithHarness(render2);
    expect(prefs2.crossDevice?.enablePhoneControlTools).toBe(true);

    // Trigger a second GET (e.g. parent re-creates updateUiPrefs) that stays in flight
    updateUiPrefs2 = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs2 = fn(prefs2);
    };
    view2 = renderWithHarness(render2);
    flushEffects();
    expect(cfgGetAttempt).toBe(2);

    // User toggles switch off while second GET is still in flight -> PUT succeeds with false
    const firstSwitch = findElements(view2.tree, (el) => el.type === SettingsSwitchRow)[0];
    (firstSwitch.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks();
    expect(prefs2.crossDevice?.enablePhoneControlTools).toBe(false);

    // Late GET resolves with stale `true` -> must be discarded and never overwrite user's `false`
    lateConfigGet.resolve(
      jsonRes({
        ok: true,
        config: {
          enablePcControlTools: true,
          enablePhoneControlTools: true,
          allowRemoteDeviceControl: true,
          reuseRunnerForRemoteControl: true,
        },
      }),
    );
    await flushMicrotasks();
    expect(prefs2.crossDevice?.enablePhoneControlTools).toBe(false);
  });

  it('disables all switches while PUT is in flight and rolls back to confirmedCrossRef with toast on PUT failure', async () => {
    installBrowserGlobals();
    let putDeferred = createDeferred<Response>();
    const putBodies: OsmatCrossDevicePrefs[] = [];

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/cross-device/config') && method === 'GET') {
        return Promise.resolve(
          jsonRes({
            ok: true,
            config: {
              enablePcControlTools: true,
              enablePhoneControlTools: true,
              allowRemoteDeviceControl: false,
              reuseRunnerForRemoteControl: true,
            },
          }),
        );
      }
      if (url.includes('/v1/cross-device/config') && method === 'PUT') {
        putBodies.push(JSON.parse(String(init?.body ?? '{}')) as OsmatCrossDevicePrefs);
        return putDeferred.promise;
      }
      return Promise.resolve(jsonRes({ ok: true, pcs: [], phones: [] }));
    }) as typeof fetch;

    const store = makeStore();
    let prefs = makePrefs();
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };
    const render = () => SettingsCrossDevicePanel({ store, prefs, updateUiPrefs, onBack: vi.fn() });

    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(prefs.crossDevice?.enablePhoneControlTools).toBe(true);
    expect(prefs.crossDevice?.allowRemoteDeviceControl).toBe(false);

    // Toggle first switch off -> optimistic update + all switches disabled while PUT is in flight
    const switches = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    (switches[0].props.onChange as (next: boolean) => void)(false);

    view = renderWithHarness(render);
    expect(prefs.crossDevice?.enablePhoneControlTools).toBe(false);
    const busySwitches = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    expect(busySwitches.every((sw) => sw.props.disabled === true)).toBe(true);

    // Attempting a second overlapping toggle while PUT is in flight must be ignored
    (busySwitches[1].props.onChange as (next: boolean) => void)(true);
    expect(putBodies).toHaveLength(1);

    // Fail PUT with HTTP 500 -> rolls back to server-confirmed config and pushes toast
    putDeferred.resolve(jsonRes({ message: 'Bridge write rejected' }, 500));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(prefs.crossDevice?.enablePhoneControlTools).toBe(true);
    expect(prefs.crossDevice?.allowRemoteDeviceControl).toBe(false);
    expect(store.pushToast).toHaveBeenCalledWith('Bridge write rejected');
    expect(findElements(view.tree, (el) => el.type === SettingsSwitchRow).every((sw) => sw.props.disabled === false)).toBe(true);

    // Now test network error rollback (status 0)
    putDeferred = createDeferred<Response>();
    const switchesAfter = findElements(view.tree, (el) => el.type === SettingsSwitchRow);
    (switchesAfter[1].props.onChange as (next: boolean) => void)(true);
    expect(prefs.crossDevice?.allowRemoteDeviceControl).toBe(true);

    putDeferred.reject(new Error('network reset'));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(prefs.crossDevice?.allowRemoteDeviceControl).toBe(false);
    expect(store.pushToast).toHaveBeenCalledWith('保存跨端配置失败，请检查本机服务连接');
  });
});
