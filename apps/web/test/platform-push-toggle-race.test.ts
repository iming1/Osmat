/**
 * Behavioral regression tests for PlatformNotificationsPanel Web Push switch
 * disabled state, rapid-click serialization, account-switch/unmount fencing,
 * and permission prompt dismissal toast copy (`platform-push-toggle-race.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccountView } from '../src/lib/platformGateway';
import type { PlatformWebPushStatus } from '../src/lib/platformPush';
import type { OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
};

const harnessState = vi.hoisted(() => ({
  active: null as HookHarness | null,
}));

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  harnessState.active = h;
  h.cursor = 0;
  try {
    return renderFn();
  } finally {
    harnessState.active = null;
  }
}

function flushEffects(h: HookHarness): void {
  const items = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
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
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

const mocks = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'zh',
  account: null as PlatformAccountView | null,
  inspectPlatformWebPush: vi.fn<(userId?: string) => Promise<PlatformWebPushStatus>>(),
  enablePlatformWebPush: vi.fn<(userId?: string) => Promise<PlatformWebPushStatus>>(),
  disablePlatformWebPush: vi.fn<() => Promise<PlatformWebPushStatus>>(),
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mocks.locale }),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => ({
      enabled: true,
      account: mocks.account,
      setAccount: vi.fn(),
      refreshAccount: vi.fn(),
      signOut: vi.fn(),
      notifyAuthExpired: vi.fn(),
    }),
  };
});

vi.mock('../src/lib/platformPush', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformPush')>();
  return {
    ...actual,
    inspectPlatformWebPush: mocks.inspectPlatformWebPush,
    enablePlatformWebPush: mocks.enablePlatformWebPush,
    disablePlatformWebPush: mocks.disablePlatformWebPush,
  };
});

import { PlatformNotificationsPanel } from '../src/components/PlatformDevicesAndAuditPanels';
import { SettingsSwitchRow } from '../src/components/Primitives';
import { formatPlatformWebPushToast } from '../src/lib/platformPush';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeAccount(userId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: userId,
      role: 'user',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    active_workspace: {
      owner_user_id: userId,
      role: 'owner',
      is_personal: true,
      owner_email: `${userId}@example.com`,
      owner_display_name: userId,
    },
    workspaces: [],
  };
}

interface SwitchRowProps {
  title: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

function findWebPushSwitch(node: ReactNode): ReactElement<SwitchRowProps> {
  const stack: ReactNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.shift();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      stack.unshift(...cur);
      continue;
    }
    const el = cur as ReactElement<{ children?: ReactNode; title?: string }>;
    if (
      el.type === SettingsSwitchRow &&
      (el.props.title === 'Web Push Notifications' || el.props.title === '开启 Web Push 推送')
    ) {
      return el as unknown as ReactElement<SwitchRowProps>;
    }
    if (el.props?.children) stack.push(el.props.children);
  }
  throw new Error('Web Push SettingsSwitchRow not found');
}

describe('PlatformNotificationsPanel Web Push toggle state and toast copy', () => {
  const pushToast = vi.fn<(msg: string) => void>();
  const store = { pushToast } as unknown as OsmatProductStore;
  const updateUiPrefs = vi.fn();

  beforeEach(() => {
    mocks.locale = 'en';
    mocks.account = makeAccount('user-a');
    mocks.inspectPlatformWebPush.mockReset();
    mocks.enablePlatformWebPush.mockReset();
    mocks.disablePlatformWebPush.mockReset();
    pushToast.mockReset();
    updateUiPrefs.mockReset();
  });

  const testPrefs = {
    notifications: {
      inAppBanner: true,
      notifyApprovals: true,
      notifyReplies: true,
    },
  } as OsmatUiPreferences;

  const renderPanel = (h: HookHarness) =>
    renderWithHarness(h, () =>
      PlatformNotificationsPanel({ store, prefs: testPrefs, updateUiPrefs }),
    );

  it('passes disabled={true} during loading, unsupported, disabled, and in-flight toggles, and disabled={false} when interactive (including error and denied)', async () => {
    const h = createHookHarness();
    const initialInspect = deferred<PlatformWebPushStatus>();
    mocks.inspectPlatformWebPush.mockReturnValueOnce(initialInspect.promise);

    let tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(true);
    flushEffects(h);

    for (const status of ['unsupported', 'disabled'] as const) {
      mocks.account = makeAccount(`user-${status}`);
      mocks.inspectPlatformWebPush.mockResolvedValueOnce(status);
      renderPanel(h);
      flushEffects(h);
      await flushMicrotasks();
      tree = renderPanel(h);
      expect(findWebPushSwitch(tree).props.disabled).toBe(true);
    }

    for (const status of ['unsubscribed', 'subscribed', 'error', 'denied'] as const) {
      mocks.account = makeAccount(`user-${status}`);
      mocks.inspectPlatformWebPush.mockResolvedValueOnce(status);
      renderPanel(h);
      flushEffects(h);
      await flushMicrotasks();
      tree = renderPanel(h);
      expect(findWebPushSwitch(tree).props.disabled).toBe(false);
    }

    // In-flight toggle disables the switch until settled
    const pendingEnable = deferred<PlatformWebPushStatus>();
    mocks.enablePlatformWebPush.mockReturnValueOnce(pendingEnable.promise);
    findWebPushSwitch(tree).props.onChange(true);
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(true);

    pendingEnable.resolve('subscribed');
    await flushMicrotasks();
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(false);
    expect(findWebPushSwitch(tree).props.checked).toBe(true);
  });

  it('serializes rapid double clicks so enablePlatformWebPush is invoked only once', async () => {
    const h = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    const pendingEnable = deferred<PlatformWebPushStatus>();
    mocks.enablePlatformWebPush.mockReturnValue(pendingEnable.promise);

    renderPanel(h);
    flushEffects(h);
    await flushMicrotasks();
    const tree = renderPanel(h);
    const sw = findWebPushSwitch(tree);

    // Fire two clicks synchronously before React re-renders with pushBusy=true
    sw.props.onChange(true);
    sw.props.onChange(true);

    expect(mocks.enablePlatformWebPush).toHaveBeenCalledTimes(1);
    expect(mocks.enablePlatformWebPush).toHaveBeenCalledWith('user-a');

    pendingEnable.resolve('subscribed');
    await flushMicrotasks();
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Browser push notifications enabled');
  });

  it('drops stale status updates and toasts on currentUserId switch and leaves the new user able to toggle', async () => {
    const h = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    const userAEnable = deferred<PlatformWebPushStatus>();
    const userBEnable = deferred<PlatformWebPushStatus>();
    mocks.enablePlatformWebPush
      .mockReturnValueOnce(userAEnable.promise)
      .mockReturnValueOnce(userBEnable.promise);

    renderPanel(h);
    flushEffects(h);
    await flushMicrotasks();
    let tree = renderPanel(h);

    // User A starts enabling
    findWebPushSwitch(tree).props.onChange(true);
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(true);

    // Switch to User B while User A's request is still in-flight
    mocks.account = makeAccount('user-b');
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    renderPanel(h);
    flushEffects(h);
    await flushMicrotasks();
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(false);
    expect(findWebPushSwitch(tree).props.checked).toBe(false);

    // User B starts enabling; User A's stale request then settles
    findWebPushSwitch(tree).props.onChange(true);
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.disabled).toBe(true);

    userAEnable.resolve('subscribed');
    await flushMicrotasks();
    tree = renderPanel(h);
    // Stale completion must NOT update status, emit toast, or clear User B's busy state
    expect(findWebPushSwitch(tree).props.checked).toBe(false);
    expect(findWebPushSwitch(tree).props.disabled).toBe(true);
    expect(pushToast).not.toHaveBeenCalled();

    // Now User B's request completes
    userBEnable.resolve('subscribed');
    await flushMicrotasks();
    tree = renderPanel(h);
    expect(findWebPushSwitch(tree).props.checked).toBe(true);
    expect(findWebPushSwitch(tree).props.disabled).toBe(false);
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Browser push notifications enabled');
  });

  it('drops stale status updates and toasts when unmounted while a toggle is pending', async () => {
    const h = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    const pendingEnable = deferred<PlatformWebPushStatus>();
    mocks.enablePlatformWebPush.mockReturnValueOnce(pendingEnable.promise);

    renderPanel(h);
    flushEffects(h);
    await flushMicrotasks();
    const tree = renderPanel(h);

    findWebPushSwitch(tree).props.onChange(true);
    unmountHarness(h);

    pendingEnable.resolve('subscribed');
    await flushMicrotasks();
    expect(pushToast).not.toHaveBeenCalled();

    // Also verify rejected pending promise after unmount does not emit error toast
    const h2 = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    const pendingReject = deferred<PlatformWebPushStatus>();
    mocks.enablePlatformWebPush.mockReturnValueOnce(pendingReject.promise);

    renderPanel(h2);
    flushEffects(h2);
    await flushMicrotasks();
    findWebPushSwitch(renderPanel(h2)).props.onChange(true);
    unmountHarness(h2);

    pendingReject.reject(new Error('network_down'));
    await flushMicrotasks();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('emits permission-not-granted toast on prompt dismissal and disabled toast on explicit disable (EN & ZH)', async () => {
    expect(formatPlatformWebPushToast('unsubscribed', true, true)).toBe('Notification permission was not granted');
    expect(formatPlatformWebPushToast('unsubscribed', true, false)).toBe('未授予浏览器通知权限');
    expect(formatPlatformWebPushToast('unsubscribed', false, true)).toBe('Browser push notifications disabled');
    expect(formatPlatformWebPushToast('unsubscribed', false, false)).toBe('已关闭浏览器后台推送');
    expect(formatPlatformWebPushToast('subscribed', true, true)).toBe('Browser push notifications enabled');
    expect(formatPlatformWebPushToast('denied', true, false)).toBe('浏览器通知权限被拒绝，请在站点设置中允许');
    expect(formatPlatformWebPushToast('disabled', true, true)).toBe('Server Web Push is not configured');

    // Behavioral check through PlatformNotificationsPanel in ZH
    mocks.locale = 'zh';
    const h = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    mocks.enablePlatformWebPush.mockResolvedValueOnce('unsubscribed');

    renderPanel(h);
    flushEffects(h);
    await flushMicrotasks();
    findWebPushSwitch(renderPanel(h)).props.onChange(true);
    await flushMicrotasks();
    expect(pushToast).toHaveBeenLastCalledWith('未授予浏览器通知权限');

    // Explicit disable in EN emits disabled toast
    mocks.locale = 'en';
    mocks.disablePlatformWebPush.mockResolvedValueOnce('unsubscribed');
    findWebPushSwitch(renderPanel(h)).props.onChange(false);
    await flushMicrotasks();
    expect(pushToast).toHaveBeenLastCalledWith('Browser push notifications disabled');
  });
});
