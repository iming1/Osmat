/**
 * Regression tests for `useDovetPluginStore` saveConfig mode/sequence fencing and
 * `DovetConfirmDialog` failure-preserving & busy-lock behavior.
 * Split from `dovet-mode-reset-and-room-errors.test.ts` to keep every test file well below 800 lines.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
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

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: 'en', t: { backToList: 'Back' }, setLocale: () => {} }),
}));

vi.mock('../src/utils/useNativeModalDialog', () => ({
  useNativeModalDialog: () => {},
}));

const clientMocks = vi.hoisted(() => ({
  fetchDovetPluginConfig: vi.fn(),
  updateDovetPluginConfig: vi.fn(),
  fetchDovetChannels: vi.fn(),
  fetchDovetMessages: vi.fn(),
  subscribeDovetLiveStream: vi.fn(),
}));

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: clientMocks.fetchDovetPluginConfig,
    updateDovetPluginConfig: clientMocks.updateDovetPluginConfig,
    fetchDovetChannels: clientMocks.fetchDovetChannels,
    fetchDovetMessages: clientMocks.fetchDovetMessages,
    subscribeDovetLiveStream: clientMocks.subscribeDovetLiveStream,
  };
});

import type { PublicDovetPluginConfig } from '@osmat/protocol';
import { DovetConfirmDialog } from '../src/components/DovetStageModals';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import { useDovetPluginStore } from '../src/state/useDovetPluginStore';

type AnyEl = ReactElement<Record<string, unknown>>;

function makeEnabledConfig(overrides: Partial<PublicDovetPluginConfig> = {}): PublicDovetPluginConfig {
  return {
    ...DEFAULT_DOVET_PUBLIC_CONFIG,
    enabled: true,
    serverUrl: 'https://relay-a.example.com',
    effectiveServerUrl: 'https://relay-a.example.com',
    defaultRoom: 'osmat',
    ...overrides,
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

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as AnyEl;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

describe('useDovetPluginStore saveConfig race & mode fencing', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(['platform-gateway', 'browser-local'] as const)(
    'rejects saveConfig immediately in %s mode and drops late responses after switching into it',
    async (blockedMode) => {
      const h = createHookHarness();
      const onToast = vi.fn();
      const onToolsChanged = vi.fn();
      let mode = 'server-hub';

      clientMocks.fetchDovetPluginConfig.mockResolvedValue(DEFAULT_DOVET_PUBLIC_CONFIG);
      clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, data: { channels: [] } });
      clientMocks.fetchDovetMessages.mockResolvedValue({
        ok: true,
        data: { room: 'osmat', items: [], hasMore: false },
      });
      clientMocks.subscribeDovetLiveStream.mockReturnValue(() => {});

      const render = () =>
        renderWithHarness(h, () =>
          useDovetPluginStore({
            connectionMode: mode,
            isDovetStageActive: false,
            onToast,
            onToolsChanged,
          }),
        );

      let store = render();
      flushEffects(h);
      await Promise.resolve();
      store = render();

      const pendingSave = deferred<{ ok: boolean; data?: { config: PublicDovetPluginConfig } }>();
      clientMocks.updateDovetPluginConfig.mockReturnValueOnce(pendingSave.promise);

      const savePromise = store.saveConfig({ enabled: true, serverUrl: 'https://relay-late.example.com' });
      store = render();
      expect(store.savingConfig).toBe(true);

      // Switch into blocked mode while saveConfig is still in flight
      mode = blockedMode;
      store = render();
      flushEffects(h);
      store = render();
      expect(store.savingConfig).toBe(false);
      expect(store.config.enabled).toBe(false);

      // Late save response arrives after entering blocked mode — MUST be dropped
      pendingSave.resolve({
        ok: true,
        data: { config: makeEnabledConfig({ serverUrl: 'https://relay-late.example.com' }) },
      });
      expect(await savePromise).toBe(false);

      store = render();
      expect(store.config.enabled).toBe(false);
      expect(store.savingConfig).toBe(false);
      expect(onToolsChanged).not.toHaveBeenCalled();

      // Direct saveConfig call while already in blocked mode MUST reject immediately without HTTP request
      clientMocks.updateDovetPluginConfig.mockClear();
      expect(await store.saveConfig({ enabled: true })).toBe(false);
      expect(clientMocks.updateDovetPluginConfig).not.toHaveBeenCalled();
      unmountHarness(h);
    },
  );

  it('fences overlapping saveConfig calls so an older save cannot overwrite a newer save or clear savingConfig early', async () => {
    const h = createHookHarness();
    const onToast = vi.fn();
    const onToolsChanged = vi.fn();

    const pendingLoad = deferred<PublicDovetPluginConfig | null>();
    let capturedLoadSignal: AbortSignal | undefined;
    clientMocks.fetchDovetPluginConfig.mockImplementationOnce((opts?: { signal?: AbortSignal }) => {
      capturedLoadSignal = opts?.signal;
      return pendingLoad.promise;
    });
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, data: { channels: [] } });
    clientMocks.fetchDovetMessages.mockResolvedValue({
      ok: true,
      data: { room: 'osmat', items: [], hasMore: false },
    });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(() => {});

    const render = () =>
      renderWithHarness(h, () =>
        useDovetPluginStore({
          connectionMode: 'server-hub',
          isDovetStageActive: false,
          onToast,
          onToolsChanged,
        }),
      );

    let store = render();
    flushEffects(h);
    expect(capturedLoadSignal?.aborted).toBe(false);

    const save1 = deferred<{ ok: boolean; data?: { config: PublicDovetPluginConfig } }>();
    const save2 = deferred<{ ok: boolean; data?: { config: PublicDovetPluginConfig } }>();
    clientMocks.updateDovetPluginConfig
      .mockReturnValueOnce(save1.promise)
      .mockReturnValueOnce(save2.promise);

    // Start save #1 — must abort the pending initial config load
    const p1 = store.saveConfig({ enabled: true, serverUrl: 'https://relay-old.example.com' });
    expect(capturedLoadSignal?.aborted).toBe(true);
    store = render();
    expect(store.savingConfig).toBe(true);

    // Start save #2 while save #1 is still in flight
    const p2 = store.saveConfig({ enabled: true, serverUrl: 'https://relay-new.example.com' });

    // Older save #1 resolves first — MUST be dropped and MUST NOT clear savingConfig while save #2 is in flight
    save1.resolve({
      ok: true,
      data: { config: makeEnabledConfig({ serverUrl: 'https://relay-old.example.com', effectiveServerUrl: 'https://relay-old.example.com' }) },
    });
    expect(await p1).toBe(false);
    store = render();
    expect(store.savingConfig).toBe(true);
    expect(store.config.serverUrl).toBe('');

    // Newer save #2 resolves — applies newer config and clears savingConfig
    save2.resolve({
      ok: true,
      data: { config: makeEnabledConfig({ serverUrl: 'https://relay-new.example.com', effectiveServerUrl: 'https://relay-new.example.com' }) },
    });
    expect(await p2).toBe(true);
    store = render();
    expect(store.savingConfig).toBe(false);
    expect(store.config.serverUrl).toBe('https://relay-new.example.com');
    expect(onToolsChanged).toHaveBeenCalledTimes(1);

    pendingLoad.resolve(DEFAULT_DOVET_PUBLIC_CONFIG);
    unmountHarness(h);
  });

  it('invalidates in-flight saveConfig on unmount', async () => {
    const h = createHookHarness();
    const onToast = vi.fn();
    const onToolsChanged = vi.fn();

    clientMocks.fetchDovetPluginConfig.mockResolvedValue(DEFAULT_DOVET_PUBLIC_CONFIG);
    const pendingSave = deferred<{ ok: boolean; data?: { config: PublicDovetPluginConfig } }>();
    clientMocks.updateDovetPluginConfig.mockReturnValueOnce(pendingSave.promise);

    const render = () =>
      renderWithHarness(h, () =>
        useDovetPluginStore({
          connectionMode: 'server-hub',
          isDovetStageActive: false,
          onToast,
          onToolsChanged,
        }),
      );

    const store = render();
    flushEffects(h);
    const p = store.saveConfig({ enabled: true });

    unmountHarness(h);

    pendingSave.resolve({ ok: true, data: { config: makeEnabledConfig() } });
    expect(await p).toBe(false);
    expect(onToolsChanged).not.toHaveBeenCalled();
  });
});

describe('DovetConfirmDialog confirmation & busy-lock guards', () => {
  it('stays open on false/rejection, disables close/cancel/light-dismiss while busy, and closes on true', async () => {
    const h = createHookHarness();
    const onCancel = vi.fn();
    let currentConfirm: () => Promise<boolean | void> | boolean | void = async () => false;

    const renderDialog = () =>
      renderWithHarness(h, () =>
        DovetConfirmDialog({
          open: true,
          title: 'Remove Channel?',
          description: 'Remove channel "ops"?',
          confirmLabel: 'Remove',
          onCancel,
          onConfirm: () => currentConfirm(),
        }),
      );

    // 1. In-flight confirm returning false: disables close/cancel/light-dismiss while busy and stays open after false
    const pendingFail = deferred<boolean>();
    currentConfirm = () => pendingFail.promise;

    let tree = renderDialog();
    const getButtons = (root: ReactNode) => collectElements(root, (el) => el.type === 'button');
    const getDialogWrapper = (root: ReactNode) => root as AnyEl;

    const initialButtons = getButtons(tree);
    expect(initialButtons).toHaveLength(3);
    const confirmBtn = initialButtons[2]!;
    const clickPromise = (confirmBtn.props.onClick as () => Promise<void>)();

    // Re-render while busy
    tree = renderDialog();
    const busyWrapper = getDialogWrapper(tree);
    expect(busyWrapper.props.dismissible).toBe(false);
    const busyButtons = getButtons(tree);
    expect(busyButtons.every((btn) => btn.props.disabled === true)).toBe(true);

    // Attempting to close/cancel while busy MUST NOT invoke onCancel
    (busyWrapper.props.onClose as () => void)();
    (busyButtons[0]!.props.onClick as () => void)();
    (busyButtons[1]!.props.onClick as () => void)();
    expect(onCancel).not.toHaveBeenCalled();

    // Resolve with false -> dialog MUST stay open and re-enable controls
    pendingFail.resolve(false);
    await clickPromise;
    expect(onCancel).not.toHaveBeenCalled();

    tree = renderDialog();
    expect(getDialogWrapper(tree).props.dismissible).toBe(true);
    expect(getButtons(tree).every((btn) => btn.props.disabled === false)).toBe(true);

    // 2. Rejecting onConfirm -> dialog MUST stay open and re-enable controls
    currentConfirm = async () => {
      throw new Error('network error');
    };
    await (getButtons(tree)[2]!.props.onClick as () => Promise<void>)();
    expect(onCancel).not.toHaveBeenCalled();
    tree = renderDialog();
    expect(getButtons(tree)[2]!.props.disabled).toBe(false);

    // 3. Returning true -> dialog closes via onCancel
    currentConfirm = async () => true;
    await (getButtons(tree)[2]!.props.onClick as () => Promise<void>)();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
