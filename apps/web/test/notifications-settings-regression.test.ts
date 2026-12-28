/**
 * Focused regression suite for:
 * 1. Desktop web blocked permission banner, hidden no-op button, and master detail copy
 * 2. ntfy fetch AbortController timeout (10s) and busy button release
 * 3. ntfy test push channel isolation (no local Notification, sound, Android/Tauri, or FCM)
 * 4. SettingsFcmPushPanel request sequence fencing, unmount guard, and server-hub mode gating
 * 5. AgentHub gateway fetch error (network/401/5xx) vs Gateway FCM Disabled pill
 * 6. Per-device removal busy guard and error toast feedback
 * 7. AgentHub FCM unsubscribe verification (missing token & !res.ok keep toggle enabled)
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

const hookSlots: unknown[] = [];
const effectCleanups = new Map<number, () => void>();
let hookCursor = 0;

function resetHooks(): void {
  for (const cleanup of effectCleanups.values()) cleanup();
  effectCleanups.clear();
  hookSlots.length = 0;
  hookCursor = 0;
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useId: () => ':reg:',
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const cur = hookSlots[idx] as T;
        hookSlots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(cur) : next;
      };
      return [hookSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx] as { current: T };
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { deps?: unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        effectCleanups.get(idx)?.();
        effectCleanups.delete(idx);
        hookSlots[idx] = { deps };
        const cleanup = effect();
        if (typeof cleanup === 'function') effectCleanups.set(idx, cleanup);
      }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { fn: T; deps?: unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookSlots[idx] = { fn, deps };
      }
      return (hookSlots[idx] as { fn: T }).fn;
    },
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

const mocks = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'zh',
  playDesktopAlertSound: vi.fn(),
  fetchFcmPushStatus: vi.fn(),
  readAndroidFcmBridgeStatus: vi.fn(() => null),
  registerFcmDeviceToken: vi.fn(),
  removeFcmDeviceToken: vi.fn(),
  sendFcmPushNotification: vi.fn(),
  fetchAgentHubFcmStatus: vi.fn(),
  registerAgentHubFcmToken: vi.fn(),
  unregisterAgentHubFcmToken: vi.fn(),
  sendAgentHubFcmTestPush: vi.fn(),
  waitForAndroidFcmToken: vi.fn(),
}));

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return {
    ...actual,
    useI18n: () => ({
      locale: mocks.locale,
      t: actual.getMessages(mocks.locale),
      setLocale: () => {},
    }),
  };
});

vi.mock('../src/state/desktopAlertSound', async () => {
  const actual = await vi.importActual<typeof import('../src/state/desktopAlertSound')>('../src/state/desktopAlertSound');
  return {
    ...actual,
    playDesktopAlertSound: (...args: unknown[]) => mocks.playDesktopAlertSound(...args),
  };
});

vi.mock('../src/state/productConfigActions', () => ({
  fetchFcmPushStatus: (...args: unknown[]) => mocks.fetchFcmPushStatus(...args),
  readAndroidFcmBridgeStatus: () => mocks.readAndroidFcmBridgeStatus(),
  registerFcmDeviceToken: (...args: unknown[]) => mocks.registerFcmDeviceToken(...args),
  removeFcmDeviceToken: (...args: unknown[]) => mocks.removeFcmDeviceToken(...args),
  sendFcmPushNotification: (...args: unknown[]) => mocks.sendFcmPushNotification(...args),
}));

vi.mock('../src/lib/agenthubRemoteClient', () => ({
  fetchAgentHubFcmStatus: (...args: unknown[]) => mocks.fetchAgentHubFcmStatus(...args),
  registerAgentHubFcmToken: (...args: unknown[]) => mocks.registerAgentHubFcmToken(...args),
  unregisterAgentHubFcmToken: (...args: unknown[]) => mocks.unregisterAgentHubFcmToken(...args),
  sendAgentHubFcmTestPush: (...args: unknown[]) => mocks.sendAgentHubFcmTestPush(...args),
}));

vi.mock('../src/state/androidPushSync', () => ({
  waitForAndroidFcmToken: (...args: unknown[]) => mocks.waitForAndroidFcmToken(...args),
}));

import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { SettingsNtfySubPanel } from '../src/components/SettingsNtfySubPanel';
import { SettingsFcmPushPanel } from '../src/components/SettingsFcmPushPanel';
import { SettingsNavRow, SettingsSwitchRow } from '../src/components/Primitives';
import {
  prepareTestPushNotification,
  resolveMasterNotificationDetail,
} from '../src/state/notificationValidation';
import {
  dispatchOsmatNotification,
  NTFY_FETCH_TIMEOUT_MS,
} from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';
import type { OsmatProductStore } from '../src/types/product';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origDocument = globalThis.document;
const origNotification = (globalThis as { Notification?: unknown }).Notification;

function stubBrowserEnv(extraWindow: Record<string, unknown> = {}, notificationPerm?: NotificationPermission): void {
  const notifCtor = notificationPerm
    ? Object.assign(vi.fn(), {
        permission: notificationPerm,
        requestPermission: vi.fn(async () => notificationPerm),
      })
    : undefined;
  const winObj: Record<string, unknown> = {
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    focus: () => {},
    ...extraWindow,
  };
  if (notifCtor) {
    winObj.Notification = notifCtor;
    (globalThis as { Notification?: unknown }).Notification = notifCtor;
  } else {
    delete (globalThis as { Notification?: unknown }).Notification;
  }
  (globalThis as unknown as { window?: unknown }).window = winObj;
  (globalThis as unknown as { document?: unknown }).document = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<Record<string, unknown>>).props;
    return collectText(props?.children as ReactNode);
  }
  return '';
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if ('type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function makeFakeStore(overrides: Partial<OsmatProductStore> = {}) {
  const toasts: string[] = [];
  const updateSettings = vi.fn(async () => true);
  const store = {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'web' },
    settings: { smartPcActiveMute: true, fcmEnabled: true, notificationsEnabled: true },
    pushToast: (msg: string) => {
      toasts.push(msg);
    },
    updateSettings,
    ...overrides,
  } as unknown as OsmatProductStore;
  return { store, toasts, updateSettings };
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('Web notifications settings regressions', () => {
  beforeEach(() => {
    resetHooks();
    mocks.locale = 'en';
    mocks.playDesktopAlertSound.mockReset();
    mocks.fetchFcmPushStatus.mockReset();
    mocks.readAndroidFcmBridgeStatus.mockReset().mockReturnValue(null);
    mocks.registerFcmDeviceToken.mockReset();
    mocks.removeFcmDeviceToken.mockReset();
    mocks.sendFcmPushNotification.mockReset().mockResolvedValue({ ok: true, sent: 1, failed: 0, pruned: 0, message: 'ok' });
    mocks.fetchAgentHubFcmStatus.mockReset();
    mocks.registerAgentHubFcmToken.mockReset();
    mocks.unregisterAgentHubFcmToken.mockReset();
    mocks.sendAgentHubFcmTestPush.mockReset();
    mocks.waitForAndroidFcmToken.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetHooks();
    while (hasActiveOverlayBack()) consumeTopOverlayBack();
    globalThis.fetch = origFetch;
    (globalThis as unknown as { window?: unknown }).window = origWindow;
    (globalThis as unknown as { document?: unknown }).document = origDocument;
    (globalThis as { Notification?: unknown }).Notification = origNotification;
    vi.restoreAllMocks();
  });

  it('shows Browser Blocked banner and address-bar guidance on desktop web without Grant Permission button', () => {
    stubBrowserEnv({}, 'denied');
    const { store } = makeFakeStore({
      connectionMode: 'browser-local',
      hostCapabilities: { platform: 'web' } as OsmatProductStore['hostCapabilities'],
    });
    const prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: { ...DEFAULT_UI_PREFS.notifications, enabled: true },
    };

    hookCursor = 0;
    const tree = SettingsNotificationsPanel({
      store,
      prefs,
      updateUiPrefs: () => {},
      settingsOpen: true,
      isMobile: false,
    });

    const banners = findElements(tree, (el) => el.props.className === 'settings-status-banner');
    expect(banners).toHaveLength(1);
    const bannerText = collectText(banners[0]);
    expect(bannerText).toContain('Browser Blocked');
    expect(bannerText).toContain('Allow notifications in your browser address bar');
    expect(findElements(banners[0], (el) => el.type === 'button')).toHaveLength(0);

    const detailEn = resolveMasterNotificationDetail({
      inTauriDesktop: false,
      showMobileOnly: false,
      effectivePermState: 'blocked',
      masterNotifChecked: true,
      isEn: true,
    });
    const detailZh = resolveMasterNotificationDetail({
      inTauriDesktop: false,
      showMobileOnly: false,
      effectivePermState: 'blocked',
      masterNotifChecked: true,
      isEn: false,
    });
    expect(detailEn).toContain('address bar');
    expect(detailZh).toContain('地址栏');

    // Android bridge blocked state must still expose Open System Settings button
    resetHooks();
    stubBrowserEnv({
      OsmatAndroidBridge: {
        getNotificationPermissionState: () => 'blocked',
        openNotificationSettings: () => true,
      },
    });
    const mobileStore = makeFakeStore({
      connectionMode: 'android-standalone',
      hostCapabilities: { platform: 'android' } as OsmatProductStore['hostCapabilities'],
    }).store;
    hookCursor = 0;
    const mobileTree = SettingsNotificationsPanel({
      store: mobileStore,
      prefs,
      updateUiPrefs: () => {},
      settingsOpen: true,
      isMobile: true,
    });
    const mobileBanner = findElements(mobileTree, (el) => el.props.className === 'settings-status-banner')[0]!;
    const mobileBtns = findElements(mobileBanner, (el) => el.type === 'button');
    expect(mobileBtns).toHaveLength(1);
    expect(collectText(mobileBtns[0])).toContain('Open System Settings');
  });

  it('aborts stalled ntfy stub requests after timeout and unlocks test buttons', async () => {
    vi.useFakeTimers();
    stubBrowserEnv({}, 'granted');

    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: true,
        soundEnabled: true,
        ntfyEnabled: true,
        ntfyServer: 'http://127.0.0.1:18999',
        ntfyTopic: 'stalled-topic',
      },
    };
    const { store, toasts } = makeFakeStore();
    const render = () => {
      hookCursor = 0;
      return SettingsNotificationsPanel({
        store,
        prefs,
        updateUiPrefs: (fn) => { prefs = fn(prefs); },
        settingsOpen: true,
        isMobile: false,
      });
    };

    // Enter ntfy sub-view
    let tree = render();
    const ntfyNav = findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!;
    (ntfyNav.props.onClick as () => void)();
    tree = render();
    let subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.busy).toBe(false);

    // Trigger stalled ntfy test
    (subPanel.props.onSendTest as () => void)();
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.busy).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.signal).toBeDefined();

    // Advance past the 10s AbortController timeout
    await vi.advanceTimersByTimeAsync(NTFY_FETCH_TIMEOUT_MS + 50);
    await flushMicrotasks();

    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.busy).toBe(false);
    expect(toasts.at(-1)).toContain('timed out');
  });

  it('isolates ntfy test dispatches from local Notification, sound, Android/Tauri alerts, and FCM', async () => {
    const notifCtor = vi.fn();
    Object.assign(notifCtor, { permission: 'granted', requestPermission: vi.fn(async () => 'granted') });
    const tauriInvoke = vi.fn(async () => true);
    stubBrowserEnv({ __TAURI_INTERNALS__: { invoke: tauriInvoke } });
    (globalThis as { Notification?: unknown }).Notification = notifCtor;
    (globalThis.window as unknown as { Notification?: unknown }).Notification = notifCtor;

    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const prepared = prepareTestPushNotification({
      mode: 'ntfy',
      savedNotif: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: true,
        soundEnabled: true,
      },
      drafts: {
        ntfyServer: 'http://127.0.0.1:18998',
        ntfyTopic: 'isolated-topic',
        ntfyToken: 'tk_test',
      },
      isEn: true,
    });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.nextNotif.fcmEnabled).toBe(false);
      expect(prepared.nextNotif.soundEnabled).toBe(false);
    }

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: true,
        soundEnabled: true,
        ntfyEnabled: true,
        ntfyServer: 'http://127.0.0.1:18998',
        ntfyTopic: 'isolated-topic',
      },
    };
    const { store, toasts } = makeFakeStore();
    const render = () => {
      hookCursor = 0;
      return SettingsNotificationsPanel({
        store,
        prefs,
        updateUiPrefs: (fn) => { prefs = fn(prefs); },
        settingsOpen: true,
        isMobile: false,
      });
    };

    let tree = render();
    const ntfyNav = findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!;
    (ntfyNav.props.onClick as () => void)();
    tree = render();
    const subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onSendTest as () => void)();
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(notifCtor).not.toHaveBeenCalled();
    expect(tauriInvoke).not.toHaveBeenCalled();
    expect(mocks.playDesktopAlertSound).not.toHaveBeenCalled();
    expect(mocks.sendFcmPushNotification).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toBe('ntfy push delivered');

    // Direct dispatchOsmatNotification with skipLocalAlerts also skips Android bridge alerts
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    stubBrowserEnv({ OsmatAndroidBridge: { postAlertNotification, playAlertSound } });
    const res = await dispatchOsmatNotification(
      'Test',
      'Body',
      {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        soundEnabled: false,
        ntfyEnabled: true,
        ntfyServer: 'http://127.0.0.1:18998',
        ntfyTopic: 'isolated-topic',
      },
      true,
      undefined,
      false,
      { type: 'test', skipLocalAlerts: true },
    );
    expect(res.ntfySent).toBe(true);
    expect(res.localShown).toBe(false);
    expect(postAlertNotification).not.toHaveBeenCalled();
    expect(playAlertSound).not.toHaveBeenCalled();
  });

  it('clears stale Hub FCM status when leaving server-hub and ignores out-of-order refreshAll responses', async () => {
    stubBrowserEnv();
    const hubStatusPayload = {
      configured: true,
      projectId: 'osmat-prod',
      deviceCount: 1,
      devices: [{ id: 'dev-1', deviceName: 'Pixel 9', tokenPreview: 'tok_1234', platform: 'android', updatedAt: '2026-12-27T00:00:00Z' }],
    };
    const firstHubReq = makeDeferred<typeof hubStatusPayload | null>();
    mocks.fetchFcmPushStatus
      .mockResolvedValueOnce(hubStatusPayload)
      .mockReturnValueOnce(firstHubReq.promise);
    mocks.fetchAgentHubFcmStatus.mockResolvedValue({ ok: true, data: { enabled: true, registered_devices: 1 } });

    const { store } = makeFakeStore({ connectionMode: 'server-hub' });
    const prefs: OsmatUiPreferences = { ...DEFAULT_UI_PREFS };
    const render = () => {
      hookCursor = 0;
      return SettingsFcmPushPanel({ store, prefs, updateUiPrefs: () => {}, onBack: () => {} });
    };

    // Initial server-hub load succeeds
    render();
    await flushMicrotasks();
    let tree = render();
    expect(collectText(tree)).toContain('Ready · osmat-prod');
    expect(collectText(tree)).toContain('Pixel 9');
    let testBtn = findElements(tree, (el) => el.type === 'button' && collectText(el).includes('Send Firebase Test Push'))[0]!;
    expect(testBtn.props.disabled).toBe(false);

    // Trigger a slow server-hub refresh, then switch to browser-local before it settles
    const refreshBtn = findElements(tree, (el) => el.type === 'button' && collectText(el).includes('Refresh'))[0]!;
    (refreshBtn.props.onClick as () => void)();
    (store as { connectionMode: string }).connectionMode = 'browser-local';
    tree = render();
    await flushMicrotasks();

    // Even before/after the stale server-hub promise resolves, Hub UI must stay cleared
    firstHubReq.resolve(hubStatusPayload);
    await flushMicrotasks();
    tree = render();
    const text = collectText(tree);
    expect(text).toContain('Local Hub Offline');
    expect(text).not.toContain('Ready · osmat-prod');
    expect(text).not.toContain('Pixel 9');
    testBtn = findElements(tree, (el) => el.type === 'button' && collectText(el).includes('Send Firebase Test Push'))[0]!;
    expect(testBtn.props.disabled).toBe(true);

    // Returning to server-hub and receiving null from fetchFcmPushStatus clears stale status
    mocks.fetchFcmPushStatus.mockResolvedValueOnce(hubStatusPayload).mockResolvedValueOnce(null);
    (store as { connectionMode: string }).connectionMode = 'server-hub';
    render();
    await flushMicrotasks();
    tree = render();
    expect(collectText(tree)).toContain('Ready · osmat-prod');

    const refreshAgainBtn = findElements(tree, (el) => el.type === 'button' && collectText(el).includes('Refresh'))[0]!;
    (refreshAgainBtn.props.onClick as () => void)();
    await flushMicrotasks();
    tree = render();
    expect(collectText(tree)).toContain('Service Account Missing');
    expect(collectText(tree)).not.toContain('Pixel 9');

    // Unmounting while refreshAll is in-flight ignores late resolution
    const lateReq = makeDeferred<typeof hubStatusPayload | null>();
    mocks.fetchFcmPushStatus.mockReturnValueOnce(lateReq.promise);
    const refreshBeforeUnmount = findElements(tree, (el) => el.type === 'button' && collectText(el).includes('Refresh'))[0]!;
    (refreshBeforeUnmount.props.onClick as () => void)();
    resetHooks();
    lateReq.resolve(hubStatusPayload);
    await flushMicrotasks();
  });

  it('renders Gateway Unreachable on AgentHub fetch errors instead of Gateway FCM Disabled', async () => {
    stubBrowserEnv();
    mocks.fetchFcmPushStatus.mockResolvedValue(null);

    // 1. Non-AGENTHUB_NOT_CONFIGURED error (e.g. 502 / 401)
    mocks.fetchAgentHubFcmStatus.mockResolvedValueOnce({
      ok: false,
      status: 502,
      errorCode: 'UPSTREAM_502',
      errorMessage: 'Bad Gateway',
    });
    const { store } = makeFakeStore({ connectionMode: 'server-hub' });
    const render = () => {
      hookCursor = 0;
      return SettingsFcmPushPanel({ store, prefs: DEFAULT_UI_PREFS, updateUiPrefs: () => {}, onBack: () => {} });
    };

    render();
    await flushMicrotasks();
    let tree = render();
    expect(collectText(tree)).toContain('Gateway Unreachable');
    expect(collectText(tree)).not.toContain('Gateway FCM Disabled');

    // 2. Network rejection also renders Gateway Unreachable
    resetHooks();
    mocks.fetchAgentHubFcmStatus.mockRejectedValueOnce(new Error('network down'));
    render();
    await flushMicrotasks();
    tree = render();
    expect(collectText(tree)).toContain('Gateway Unreachable');
    expect(collectText(tree)).not.toContain('Gateway FCM Disabled');

    // 3. Explicit enabled: false renders Gateway FCM Disabled
    resetHooks();
    mocks.fetchAgentHubFcmStatus.mockResolvedValueOnce({
      ok: true,
      data: { enabled: false, registered_devices: 0 },
    });
    render();
    await flushMicrotasks();
    tree = render();
    expect(collectText(tree)).toContain('Gateway FCM Disabled');
    expect(collectText(tree)).not.toContain('Gateway Unreachable');
  });

  it('tracks per-device removal busy state and shows an error toast when removal fails', async () => {
    stubBrowserEnv();
    mocks.fetchFcmPushStatus.mockResolvedValue({
      configured: true,
      projectId: 'osmat-prod',
      deviceCount: 2,
      devices: [
        { id: 'dev-1', deviceName: 'Phone A', tokenPreview: 'tok_a', platform: 'android', updatedAt: '2026-12-27T00:00:00Z' },
        { id: 'dev-2', deviceName: 'Phone B', tokenPreview: 'tok_b', platform: 'android', updatedAt: '2026-12-27T00:00:00Z' },
      ],
    });
    mocks.fetchAgentHubFcmStatus.mockResolvedValue({ ok: false, errorCode: 'AGENTHUB_NOT_CONFIGURED' });

    const removeDeferred = makeDeferred<{ ok: boolean }>();
    mocks.removeFcmDeviceToken.mockReturnValueOnce(removeDeferred.promise);

    const { store, toasts } = makeFakeStore({ connectionMode: 'server-hub' });
    const render = () => {
      hookCursor = 0;
      return SettingsFcmPushPanel({ store, prefs: DEFAULT_UI_PREFS, updateUiPrefs: () => {}, onBack: () => {} });
    };

    render();
    await flushMicrotasks();
    let tree = render();
    let removeBtns = findElements(tree, (el) => el.type === 'button' && el.props['aria-label'] === 'Remove device');
    expect(removeBtns).toHaveLength(2);
    expect(removeBtns[0]!.props.disabled).toBe(false);
    expect(removeBtns[1]!.props.disabled).toBe(false);

    // Start removing dev-1; dev-1 button disables while dev-2 remains enabled
    (removeBtns[0]!.props.onClick as () => void)();
    (removeBtns[0]!.props.onClick as () => void)();
    expect(mocks.removeFcmDeviceToken).toHaveBeenCalledTimes(1);

    tree = render();
    removeBtns = findElements(tree, (el) => el.type === 'button' && el.props['aria-label'] === 'Remove device');
    expect(removeBtns[0]!.props.disabled).toBe(true);
    expect(removeBtns[1]!.props.disabled).toBe(false);

    // Resolve with failure: error toast shown and button re-enabled
    removeDeferred.resolve({ ok: false });
    await flushMicrotasks();
    tree = render();
    removeBtns = findElements(tree, (el) => el.type === 'button' && el.props['aria-label'] === 'Remove device');
    expect(removeBtns[0]!.props.disabled).toBe(false);
    expect(toasts.at(-1)).toContain('Failed to remove push device');
  });

  it('keeps agentHubFcmEnabled true and shows error toast when unsubscribe lacks token or fails', async () => {
    stubBrowserEnv();
    mocks.fetchFcmPushStatus.mockResolvedValue(null);
    mocks.fetchAgentHubFcmStatus.mockResolvedValue({ ok: true, data: { enabled: true, registered_devices: 1 } });

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: { ...DEFAULT_UI_PREFS.notifications, agentHubFcmEnabled: true },
    };
    const { store, toasts } = makeFakeStore({ connectionMode: 'server-hub' });
    const render = () => {
      hookCursor = 0;
      return SettingsFcmPushPanel({
        store,
        prefs,
        updateUiPrefs: (fn) => { prefs = fn(prefs); },
        onBack: () => {},
      });
    };

    render();
    await flushMicrotasks();
    let tree = render();
    const ahSwitch = findElements(
      tree,
      (el) => el.type === SettingsSwitchRow && el.props.title === 'Receive AgentHub Gateway FCM Push',
    )[0]!;

    // 1. Missing token: must not disable toggle
    mocks.waitForAndroidFcmToken.mockResolvedValueOnce(null);
    (ahSwitch.props.onChange as (on: boolean) => void)(false);
    await flushMicrotasks();
    expect(mocks.unregisterAgentHubFcmToken).not.toHaveBeenCalled();
    expect(prefs.notifications.agentHubFcmEnabled).toBe(true);
    expect(toasts.at(-1)).toContain('No Android FCM token');

    // 2. Failed unregister (!res.ok): must not disable toggle
    mocks.waitForAndroidFcmToken.mockResolvedValueOnce({
      configured: true,
      hasToken: true,
      token: 'fcm-tok-1',
      tokenPreview: 'fcm-…1',
      deviceName: 'Pixel 9',
      appVersion: '2.6.3',
    });
    mocks.unregisterAgentHubFcmToken.mockResolvedValueOnce({
      ok: false,
      status: 503,
      errorMessage: 'Gateway unavailable',
    });
    tree = render();
    const ahSwitch2 = findElements(
      tree,
      (el) => el.type === SettingsSwitchRow && el.props.title === 'Receive AgentHub Gateway FCM Push',
    )[0]!;
    (ahSwitch2.props.onChange as (on: boolean) => void)(false);
    await flushMicrotasks();
    expect(mocks.unregisterAgentHubFcmToken).toHaveBeenCalledWith('fcm-tok-1');
    expect(prefs.notifications.agentHubFcmEnabled).toBe(true);
    expect(toasts.at(-1)).toBe('Gateway unavailable');

    // 3. Successful unregister: disables toggle and updates toast
    mocks.waitForAndroidFcmToken.mockResolvedValueOnce({
      configured: true,
      hasToken: true,
      token: 'fcm-tok-1',
      tokenPreview: 'fcm-…1',
      deviceName: 'Pixel 9',
      appVersion: '2.6.3',
    });
    mocks.unregisterAgentHubFcmToken.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, removed: true, registered_devices: 0 },
    });
    tree = render();
    const ahSwitch3 = findElements(
      tree,
      (el) => el.type === SettingsSwitchRow && el.props.title === 'Receive AgentHub Gateway FCM Push',
    )[0]!;
    (ahSwitch3.props.onChange as (on: boolean) => void)(false);
    await flushMicrotasks();
    expect(prefs.notifications.agentHubFcmEnabled).toBe(false);
    expect(toasts.at(-1)).toContain('Unsubscribed');
  });
});
