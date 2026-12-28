import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoApproveCategory, AutoApproveSettings } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  unmounted: boolean;
  setStateAfterUnmountCount: number;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((d, i) => !Object.is(d, prev[i]));
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    unmounted: false,
    setStateAfterUnmountCount: 0,
  };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness) {
  h.unmounted = true;
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    return fn();
  } finally {
    activeHarness = prev;
  }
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
        if (h.unmounted) h.setStateAfterUnmountCount += 1;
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
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import {
  AUTO_APPROVE_CATEGORIES,
  COMPOSER_PERMISSIONS,
  composerPermission,
  countEnabledAutoApprove,
  localComposerPermission,
  remotePermissionSettings,
} from '../src/lib/composerPermissions';
import { ComposerPermissionButton } from '../src/components/ComposerToolbar';
import { ComposerPermissionPopover } from '../src/components/ComposerToolsPopovers';
import { resolveHubApiUrl, setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import { captureGatewayScopeGuard } from '../src/state/productGatewaySwitch';
import type { OsmatProductStore } from '../src/types/product';

/**
 * Unit tests for composer permission modes (strict / auto / bypassPermissions),
 * remote AgentHub mapping, and permission button badge rendering.
 * Author: Tanner
 */

describe('@osmat/web — composer strict mode and auto-approve matrix', () => {
  it('exposes strict, auto, and bypassPermissions with omo-guarded mapping', () => {
    expect(COMPOSER_PERMISSIONS.map((m) => m.id)).toEqual(['plan', 'strict', 'auto', 'bypassPermissions']);
    expect(localComposerPermission('omo-guarded').id).toBe('strict');
    expect(localComposerPermission('auto').id).toBe('auto');
    expect(localComposerPermission('pi-sovereign').id).toBe('bypassPermissions');
    expect(composerPermission('strict').harnessMode).toBe('omo-guarded');
  });

  it('maps strict, auto, and bypassPermissions cleanly for AgentHub remote sessions', () => {
    expect(remotePermissionSettings('strict')).toEqual({
      permission_mode: 'default',
      sandbox: 'workspace-write',
      approval_policy: 'untrusted',
    });
    expect(remotePermissionSettings('auto')).toEqual({
      permission_mode: 'acceptEdits',
      sandbox: 'workspace-write',
      approval_policy: 'on-request',
    });
    expect(remotePermissionSettings('bypassPermissions')).toEqual({
      permission_mode: 'bypassPermissions',
      sandbox: 'danger-full-access',
      approval_policy: 'never',
    });
  });

  it('defines five bilingual auto-approve categories and counts enabled toggles accurately', () => {
    expect(AUTO_APPROVE_CATEGORIES.map((c) => c.key)).toEqual([
      'readOnlyFiles',
      'workspaceEdits',
      'safeShellCommands',
      'webAccess',
      'mcpTools',
    ]);
    expect(countEnabledAutoApprove(undefined)).toBe(5);
    expect(
      countEnabledAutoApprove({
        readOnlyFiles: true,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: false,
        mcpTools: false,
      }),
    ).toBe(3);
  });

  it('renders category count badge on ComposerPermissionButton only in auto mode', () => {
    const autoHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'auto',
        autoApproveCount: 3,
        autoApproveTotal: 5,
        isEn: true,
        open: false,
        onClick: () => {},
      }),
    );
    expect(autoHtml).toContain('3/5');
    expect(autoHtml).toContain('aria-label="Permissions · Auto Mode · 3/5"');

    const strictHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'strict',
        autoApproveCount: 5,
        autoApproveTotal: 5,
        isEn: false,
        open: false,
        onClick: () => {},
      }),
    );
    expect(strictHtml).toContain('严格模式');
    expect(strictHtml).not.toContain('5/5');
    expect(strictHtml).toContain('aria-label="权限 · 严格模式"');

    const bypassHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'bypassPermissions',
        autoApproveCount: 3,
        autoApproveTotal: 5,
        isEn: true,
        open: false,
        onClick: () => {},
      }),
    );
    expect(bypassHtml).not.toContain('3/5');
    expect(bypassHtml).toContain('aria-label="Permissions · Bypass"');
  });
});

type SwitchProps = {
  'data-auto-approve-toggle'?: AutoApproveCategory;
  'aria-checked'?: boolean;
  onClick?: () => void;
};

function findSwitchButton(node: unknown, category: AutoApproveCategory): ReactElement<SwitchProps> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findSwitchButton(child, category);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<SwitchProps & { children?: unknown }>;
  if (el.props?.['data-auto-approve-toggle'] === category) return el;
  return findSwitchButton(el.props?.children, category);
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

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('@osmat/web — ComposerPermissionPopover auto-approve rollback', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    setStoredGatewayBaseUrl('');
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  function mountPopover(
    initialAutoApprove: AutoApproveSettings,
    updateSettings: (patch: { autoApprove?: AutoApproveSettings }) => Promise<boolean>,
  ) {
    const storage = new Map<string, string>();
    const existingStorage = (globalThis.window as { localStorage?: Storage } | undefined)?.localStorage;
    const localStorage = existingStorage ?? {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    };
    (globalThis as { document?: unknown }).document = {
      body: {},
      documentElement: { style: {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { origin: 'https://web.osmat.test', hostname: 'web.osmat.test', protocol: 'https:', port: '', pathname: '/' },
      localStorage,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const harness = createHookHarness();
    const store = {
      harnessMode: 'auto',
      settings: { autoApprove: { ...initialAutoApprove } },
      setHarnessMode: vi.fn(),
      updateSettings,
    } as unknown as OsmatProductStore;
    const anchorRef = { current: null };
    const composerCardRef = { current: null };
    const onClose = vi.fn();

    const render = () => {
      const tree = renderWithHarness(harness, () =>
        ComposerPermissionPopover({ store, isMobile: false, anchorRef, composerCardRef, onClose }),
      );
      flushEffects(harness);
      return tree;
    };

    return { harness, store, render };
  }

  const allEnabled: AutoApproveSettings = {
    readOnlyFiles: true,
    workspaceEdits: true,
    safeShellCommands: true,
    webAccess: true,
    mcpTools: true,
  };

  it('rolls back failed single toggle and prevents stale draft leakage on next toggle', async () => {
    const calls: AutoApproveSettings[] = [];
    const deferred1 = createDeferred<boolean>();
    const deferred2 = createDeferred<boolean>();
    const deferred3 = createDeferred<boolean>();
    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      calls.push({ ...patch.autoApprove! });
      if (calls.length === 1) return deferred1.promise;
      if (calls.length === 2) return deferred2.promise;
      return deferred3.promise;
    });

    const { render } = mountPopover(allEnabled, updateSettings);
    let tree = render();

    findSwitchButton(tree, 'webAccess')?.props.onClick?.();
    tree = render();
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);

    deferred1.resolve(false);
    await flushMicrotasks();
    tree = render();
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(true);

    findSwitchButton(tree, 'mcpTools')?.props.onClick?.();
    tree = render();
    expect(calls[1]).toEqual({ ...allEnabled, webAccess: true, mcpTools: false });

    deferred2.reject(new Error('network down'));
    await flushMicrotasks();
    tree = render();
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(true);

    findSwitchButton(tree, 'safeShellCommands')?.props.onClick?.();
    deferred3.resolve(true);
    await flushMicrotasks();
    expect(calls[2]).toEqual({ ...allEnabled, safeShellCommands: false });
  });

  it('ignores stale failure during rapid sequential toggles and restores persisted settings if latest fails', async () => {
    const deferred1 = createDeferred<boolean>();
    const deferred2 = createDeferred<boolean>();
    const calls: AutoApproveSettings[] = [];
    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      calls.push({ ...patch.autoApprove! });
      return calls.length === 1 ? deferred1.promise : deferred2.promise;
    });

    const { render } = mountPopover(allEnabled, updateSettings);
    let tree = render();

    findSwitchButton(tree, 'webAccess')?.props.onClick?.();
    findSwitchButton(tree, 'mcpTools')?.props.onClick?.();
    tree = render();
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(false);
    expect(calls).toHaveLength(1);

    deferred1.resolve(false);
    await flushMicrotasks();
    tree = render();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ ...allEnabled, webAccess: false, mcpTools: false });
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(false);

    deferred2.resolve(false);
    await flushMicrotasks();
    tree = render();
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(true);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(true);
  });

  it('keeps in-flight toggles disabled across three sequential saves with real store backfill', async () => {
    const deferreds = [createDeferred<boolean>(), createDeferred<boolean>(), createDeferred<boolean>()];
    const calls: AutoApproveSettings[] = [];
    let storeRef!: OsmatProductStore;
    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      const snapshot = { ...patch.autoApprove! };
      const idx = calls.length;
      calls.push(snapshot);
      const ok = await deferreds[idx].promise;
      if (ok && storeRef.settings) {
        storeRef.settings = { ...storeRef.settings, autoApprove: snapshot };
      }
      return ok;
    });

    const { store, render } = mountPopover(allEnabled, updateSettings);
    storeRef = store;
    let tree = render();

    findSwitchButton(tree, 'webAccess')?.props.onClick?.();
    findSwitchButton(tree, 'mcpTools')?.props.onClick?.();
    tree = render();
    expect(calls).toHaveLength(1);
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(false);

    deferreds[0].resolve(true);
    await flushMicrotasks();
    tree = render();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ ...allEnabled, webAccess: false, mcpTools: false });
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(false);

    findSwitchButton(tree, 'safeShellCommands')?.props.onClick?.();
    tree = render();
    expect(findSwitchButton(tree, 'safeShellCommands')?.props['aria-checked']).toBe(false);

    deferreds[1].resolve(true);
    await flushMicrotasks();
    tree = render();
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      ...allEnabled,
      webAccess: false,
      mcpTools: false,
      safeShellCommands: false,
    });
    expect(findSwitchButton(tree, 'safeShellCommands')?.props['aria-checked']).toBe(false);

    deferreds[2].resolve(true);
    await flushMicrotasks();
    tree = render();
    expect(store.settings?.autoApprove).toEqual({
      ...allEnabled,
      webAccess: false,
      mcpTools: false,
      safeShellCommands: false,
    });
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'safeShellCommands')?.props['aria-checked']).toBe(false);
  });

  it('rolls back only the failed follow-up toggle after an earlier save succeeded and backfilled store', async () => {
    const deferred1 = createDeferred<boolean>();
    const deferred2 = createDeferred<boolean>();
    const calls: AutoApproveSettings[] = [];
    let storeRef!: OsmatProductStore;
    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      const snapshot = { ...patch.autoApprove! };
      const idx = calls.length;
      calls.push(snapshot);
      const ok = await (idx === 0 ? deferred1.promise : deferred2.promise);
      if (ok && storeRef.settings) {
        storeRef.settings = { ...storeRef.settings, autoApprove: snapshot };
      }
      return ok;
    });

    const { store, render } = mountPopover(allEnabled, updateSettings);
    storeRef = store;
    let tree = render();

    findSwitchButton(tree, 'webAccess')?.props.onClick?.();
    findSwitchButton(tree, 'mcpTools')?.props.onClick?.();
    tree = render();

    deferred1.resolve(true);
    await flushMicrotasks();
    tree = render();
    expect(calls[1]).toEqual({ ...allEnabled, webAccess: false, mcpTools: false });

    deferred2.resolve(false);
    await flushMicrotasks();
    tree = render();
    expect(findSwitchButton(tree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(tree, 'mcpTools')?.props['aria-checked']).toBe(true);
  });

  it('settles safely without updating state after popover unmount', async () => {
    const deferred = createDeferred<boolean>();
    const updateSettings = vi.fn(() => deferred.promise);

    const { harness, render } = mountPopover(allEnabled, updateSettings);
    const tree = render();
    findSwitchButton(tree, 'webAccess')?.props.onClick?.();

    unmountHarness(harness);
    deferred.resolve(false);
    await flushMicrotasks();
    expect(harness.setStateAfterUnmountCount).toBe(0);

    const rejected = createDeferred<boolean>();
    const unmountReject = mountPopover(allEnabled, vi.fn(() => rejected.promise));
    const tree2 = unmountReject.render();
    findSwitchButton(tree2, 'mcpTools')?.props.onClick?.();

    unmountHarness(unmountReject.harness);
    rejected.reject(new Error('gateway unreachable'));
    await flushMicrotasks();
    expect(unmountReject.harness.setStateAfterUnmountCount).toBe(0);
  });

  it('drops queued auto-approve writes after switching from gateway A to gateway B', async () => {
    const gatewayA = 'https://gateway-a.example';
    const gatewayB = 'https://gateway-b.example';
    const gatewayScopeSeqRef = { current: 1 };
    const firstSave = createDeferred<boolean>();
    const writes: Array<{ url: string; autoApprove: AutoApproveSettings }> = [];

    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
      const url = resolveHubApiUrl('/v1/product/settings');
      writes.push({ url, autoApprove: { ...patch.autoApprove! } });
      const ok = writes.length === 1 ? await firstSave.promise : true;
      return scopeGuard.isCurrent() ? ok : false;
    });

    const initialOnA: AutoApproveSettings = {
      readOnlyFiles: true,
      workspaceEdits: true,
      safeShellCommands: true,
      webAccess: false,
      mcpTools: false,
    };

    const { harness, render } = mountPopover(initialOnA, updateSettings);
    setStoredGatewayBaseUrl(gatewayA);
    let tree = render();

    findSwitchButton(tree, 'webAccess')?.props.onClick?.();
    findSwitchButton(tree, 'mcpTools')?.props.onClick?.();
    tree = render();

    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      url: `${gatewayA}/v1/product/settings`,
      autoApprove: { ...initialOnA, webAccess: true, mcpTools: false },
    });

    unmountHarness(harness);
    gatewayScopeSeqRef.current += 1;
    setStoredGatewayBaseUrl(gatewayB);

    firstSave.resolve(true);
    await flushMicrotasks();

    const gatewayBWrites = writes.filter((w) => w.url.startsWith(gatewayB));
    expect(gatewayBWrites).toHaveLength(0);
    expect(writes).toHaveLength(1);
    expect(harness.setStateAfterUnmountCount).toBe(0);
  });

  it('preserves all three disabled toggles across close and reopen on the same gateway', async () => {
    const firstSave = createDeferred<boolean>();
    const secondSave = createDeferred<boolean>();
    const calls: AutoApproveSettings[] = [];
    let persistedSettings: AutoApproveSettings = { ...allEnabled };
    let activeStore: OsmatProductStore | null = null;

    const updateSettings = vi.fn(async (patch: { autoApprove?: AutoApproveSettings }) => {
      const snapshot = { ...patch.autoApprove! };
      const idx = calls.length;
      calls.push(snapshot);
      const ok = idx === 0 ? await firstSave.promise : await secondSave.promise;
      if (ok) {
        persistedSettings = snapshot;
        if (activeStore?.settings) {
          activeStore.settings = { ...activeStore.settings, autoApprove: snapshot };
        }
      }
      return ok;
    });

    const first = mountPopover(persistedSettings, updateSettings);
    activeStore = first.store;
    let firstTree = first.render();

    findSwitchButton(firstTree, 'webAccess')?.props.onClick?.();
    findSwitchButton(firstTree, 'mcpTools')?.props.onClick?.();
    firstTree = first.render();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ ...allEnabled, webAccess: false, mcpTools: true, safeShellCommands: true });

    unmountHarness(first.harness);

    // Reopen before first save receipt arrives; store still has unbackfilled all-enabled settings.
    expect(persistedSettings).toEqual(allEnabled);
    const reopened = mountPopover(persistedSettings, updateSettings);
    activeStore = reopened.store;
    let reopenedTree = reopened.render();
    expect(findSwitchButton(reopenedTree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(reopenedTree, 'mcpTools')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(reopenedTree, 'safeShellCommands')?.props['aria-checked']).toBe(true);

    findSwitchButton(reopenedTree, 'safeShellCommands')?.props.onClick?.();
    reopenedTree = reopened.render();
    expect(findSwitchButton(reopenedTree, 'safeShellCommands')?.props['aria-checked']).toBe(false);
    expect(calls).toHaveLength(1);

    firstSave.resolve(true);
    await flushMicrotasks();
    reopenedTree = reopened.render();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      ...allEnabled,
      webAccess: false,
      mcpTools: false,
      safeShellCommands: false,
    });

    secondSave.resolve(true);
    await flushMicrotasks();
    reopenedTree = reopened.render();

    expect(persistedSettings).toEqual({
      ...allEnabled,
      webAccess: false,
      mcpTools: false,
      safeShellCommands: false,
    });
    expect(findSwitchButton(reopenedTree, 'webAccess')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(reopenedTree, 'mcpTools')?.props['aria-checked']).toBe(false);
    expect(findSwitchButton(reopenedTree, 'safeShellCommands')?.props['aria-checked']).toBe(false);
    expect(first.harness.setStateAfterUnmountCount).toBe(0);
  });
});
