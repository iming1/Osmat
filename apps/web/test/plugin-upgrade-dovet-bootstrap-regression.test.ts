/**
 * Regression suite for upgraded server-hub users without local optional-plugin hint:
 * - Legacy enabled Dovet user on chat page receives incoming message via bootstrap optionalPlugins
 * - Never-enabled user stays unloaded with zero plugin config fetches or live stream subscriptions
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DovetLiveEvent, DovetMessageItem, PublicDovetPluginConfig } from '@osmat/protocol';
import {
  OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY,
  type OptionalPluginActivationHint,
} from '../src/state/pluginAvailability';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

interface HookSlotHarness {
  runWithHooks: <T>(fn: () => T) => T;
  cleanup: () => void;
  reactMock: Record<string, unknown>;
}

function createReactHookHarness(actual: typeof import('react')): HookSlotHarness {
  const states: Array<{ value: unknown }> = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let callbackIdx = 0;
  let effectIdx = 0;

  const reactMock: Record<string, unknown> = {
    ...actual,
    useRef: <T,>(init: T) => {
      const idx = refIdx++;
      if (!refs[idx]) refs[idx] = { current: init };
      return refs[idx];
    },
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateIdx++;
      if (!states[idx]) {
        states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
      }
      return [
        states[idx]!.value as T,
        (next: T | ((prev: T) => T)) => {
          states[idx]!.value =
            typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
        },
      ] as const;
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const idx = memoIdx++;
      const prev = memos[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) memos[idx] = { deps, value: factory() };
      return memos[idx]!.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = callbackIdx++;
      const prev = callbacks[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) callbacks[idx] = { deps, value: fn };
      return callbacks[idx]!.value as T;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = effectIdx++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        pendingEffects.push(() => {
          prev?.cleanup?.();
          effects[idx] = { deps, cleanup: fn() };
        });
      }
    },
  };

  return {
    reactMock,
    runWithHooks: <T,>(fn: () => T): T => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const out = fn();
      for (const run of pendingEffects) run();
      return out;
    },
    cleanup: () => {
      for (const eff of effects) eff?.cleanup?.();
    },
  };
}

async function setupChatUpgradeHarness(opts: { dovetEnabledOnServer: boolean }) {
  vi.resetModules();
  const storage = createMemoryStorage();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  (globalThis as Record<string, unknown>).window = {
    localStorage: storage,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  (globalThis as Record<string, unknown>).document = { hidden: false };

  const actualReact = await vi.importActual<typeof import('react')>('react');
  const deferredHooks = createReactHookHarness(actualReact);
  const dovetHooks = createReactHookHarness(actualReact);
  let activeHooks = deferredHooks;

  vi.doMock('react', () => ({
    ...actualReact,
    useRef: (...args: unknown[]) => (activeHooks.reactMock.useRef as (...a: unknown[]) => unknown)(...args),
    useState: (...args: unknown[]) => (activeHooks.reactMock.useState as (...a: unknown[]) => unknown)(...args),
    useMemo: (...args: unknown[]) => (activeHooks.reactMock.useMemo as (...a: unknown[]) => unknown)(...args),
    useCallback: (...args: unknown[]) => (activeHooks.reactMock.useCallback as (...a: unknown[]) => unknown)(...args),
    useEffect: (...args: unknown[]) => (activeHooks.reactMock.useEffect as (...a: unknown[]) => unknown)(...args),
  }));

  const dispatchNotificationSpy = vi.fn(async () => {});
  vi.doMock('../src/state/uiPreferences', async () => {
    const actual = await vi.importActual<typeof import('../src/state/uiPreferences')>('../src/state/uiPreferences');
    return {
      ...actual,
      dispatchOsmatNotification: dispatchNotificationSpy,
    };
  });

  const serverConfig: PublicDovetPluginConfig = {
    enabled: opts.dovetEnabledOnServer,
    serverUrl: 'https://relay.example.invalid',
    hasAuthCode: opts.dovetEnabledOnServer,
    authCodeMasked: opts.dovetEnabledOnServer ? '••••••' : '',
    defaultRoom: 'osmat',
    senderId: 'self-desktop',
    senderName: 'My Desktop',
    autoDiscoverLocalConfig: false,
    enableAgentTools: true,
    localConfigDetected: false,
    effectiveReady: opts.dovetEnabledOnServer,
  };

  let capturedOnEvent: ((ev: DovetLiveEvent) => void) | null = null;
  const fetchDovetConfigSpy = vi.fn(async () => serverConfig);
  const fetchDovetChannelsSpy = vi.fn(async () => ({ ok: true as const, data: { channels: [] } }));
  const fetchDovetMessagesSpy = vi.fn(async () => ({
    ok: true as const,
    data: { room: 'osmat', items: [], hasMore: false, total: 0 },
  }));
  const subscribeDovetLiveStreamSpy = vi.fn((handlers: { onEvent: (ev: DovetLiveEvent) => void }) => {
    capturedOnEvent = handlers.onEvent;
    return () => {
      capturedOnEvent = null;
    };
  });

  vi.doMock('../src/lib/dovetPluginClient', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/dovetPluginClient')>('../src/lib/dovetPluginClient');
    return {
      ...actual,
      fetchDovetPluginConfig: fetchDovetConfigSpy,
      fetchDovetChannels: fetchDovetChannelsSpy,
      fetchDovetMessages: fetchDovetMessagesSpy,
      subscribeDovetLiveStream: subscribeDovetLiveStreamSpy,
    };
  });

  const { useDeferredOptionalPlugins } = await import('../src/state/useDeferredOptionalPlugins');
  const { useDovetPluginStore } = await import('../src/state/useDovetPluginStore');

  const prefsRef = {
    current: {
      ...DEFAULT_UI_PREFS,
      notifications: { ...DEFAULT_UI_PREFS.notifications, notifyReplies: true },
    },
  };

  const renderFlow = (params: {
    connectionMode?: string;
    primaryStage?: PrimaryStageId;
    hostOptionalPlugins?: OptionalPluginActivationHint | null;
  } = {}) => {
    const connectionMode = params.connectionMode ?? 'server-hub';
    const primaryStage = params.primaryStage ?? 'local';
    activeHooks = deferredHooks;
    const deferred = deferredHooks.runWithHooks(() =>
      useDeferredOptionalPlugins({
        initialStage: 'local',
        primaryStage,
        connectionMode,
        settingsOpen: false,
        settingsCategory: 'connection',
        hostOptionalPlugins: params.hostOptionalPlugins,
        refreshCompiledPrompt: vi.fn(),
        prefsRef,
      }),
    );

    if (deferred.shouldMountPluginRuntimes) {
      activeHooks = dovetHooks;
      const liveDovet = dovetHooks.runWithHooks(() =>
        useDovetPluginStore({
          connectionMode,
          isDovetStageActive: primaryStage === 'dovet',
          onToast: vi.fn(),
          onIncomingOsmatItem: deferred.handleIncomingOsmatItem,
          onToolsChanged: deferred.handleToolsChanged,
        }),
      );
      deferred.setLiveDovetPlugin(liveDovet);
    }

    return deferred;
  };

  const emitDovetEvent = (ev: DovetLiveEvent) => {
    if (!capturedOnEvent) throw new Error('Dovet live stream is not subscribed');
    capturedOnEvent(ev);
  };

  const unmount = () => {
    dovetHooks.cleanup();
    deferredHooks.cleanup();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
    vi.doUnmock('react');
    vi.doUnmock('../src/state/uiPreferences');
    vi.doUnmock('../src/lib/dovetPluginClient');
  };

  return {
    storage,
    renderFlow,
    emitDovetEvent,
    unmount,
    dispatchNotificationSpy,
    fetchDovetConfigSpy,
    subscribeDovetLiveStreamSpy,
  };
}

describe('upgraded server-hub Dovet bootstrap without local hint', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('legacy Dovet-enabled user with no local hint stays on chat stage, mounts via bootstrap state, and receives one incoming message', async () => {
    const h = await setupChatUpgradeHarness({ dovetEnabledOnServer: true });
    try {
      // No localStorage hint exists after upgrading from an older version
      expect(h.storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBeNull();

      // 1. Before /v1/product/bootstrap resolves, do NOT unconditionally mount runtimes
      let deferred = h.renderFlow({ connectionMode: 'server-hub', primaryStage: 'local', hostOptionalPlugins: undefined });
      expect(deferred.shouldMountPluginRuntimes).toBe(false);
      expect(h.fetchDovetConfigSpy).not.toHaveBeenCalled();
      expect(h.subscribeDovetLiveStreamSpy).not.toHaveBeenCalled();

      // 2. /v1/product/bootstrap arrives with lightweight enabled state { magpie: false, dovet: true }
      deferred = h.renderFlow({
        connectionMode: 'server-hub',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: false, dovet: true },
      });
      expect(deferred.shouldMountPluginRuntimes).toBe(true);
      expect(h.fetchDovetConfigSpy).toHaveBeenCalledTimes(1);

      // Flush async fetchDovetPluginConfig resolution, then re-render so live stream effect & hint sync run
      await Promise.resolve();
      await Promise.resolve();
      deferred = h.renderFlow({
        connectionMode: 'server-hub',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: false, dovet: true },
      });
      // Second render flushes setLiveDovetPlugin(configLoaded: true) into hint persistence effect
      deferred = h.renderFlow({
        connectionMode: 'server-hub',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: false, dovet: true },
      });

      expect(h.subscribeDovetLiveStreamSpy).toHaveBeenCalledTimes(1);
      expect(h.storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBe(
        JSON.stringify({ magpie: false, dovet: true }),
      );

      // 3. While still staying on the chat stage (primaryStage='local'), receive an incoming osmat message
      const incoming: DovetMessageItem = {
        id: 101,
        room: 'osmat',
        type: 'text',
        text: 'Upgrade check: message delivered on chat stage',
        sender: 'peer-phone',
        senderName: 'Peer Phone',
        createdAt: '2026-12-27T06:30:00.000Z',
      };
      h.emitDovetEvent({ type: 'receive', message: incoming });

      expect(h.dispatchNotificationSpy).toHaveBeenCalledTimes(1);
      expect(h.dispatchNotificationSpy).toHaveBeenCalledWith(
        'Dovet · Peer Phone',
        'Upgrade check: message delivered on chat stage',
        expect.objectContaining({ notifyReplies: true }),
      );
    } finally {
      h.unmount();
    }
  });

  it('control: never-enabled server-hub user with no local hint stays unloaded after bootstrap confirms disabled', async () => {
    const h = await setupChatUpgradeHarness({ dovetEnabledOnServer: false });
    try {
      expect(h.storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBeNull();

      // Before bootstrap
      let deferred = h.renderFlow({ connectionMode: 'server-hub', primaryStage: 'local', hostOptionalPlugins: undefined });
      expect(deferred.shouldMountPluginRuntimes).toBe(false);

      // Bootstrap confirms neither optional plugin is enabled
      deferred = h.renderFlow({
        connectionMode: 'server-hub',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: false, dovet: false },
      });
      expect(deferred.shouldMountPluginRuntimes).toBe(false);
      expect(h.fetchDovetConfigSpy).not.toHaveBeenCalled();
      expect(h.subscribeDovetLiveStreamSpy).not.toHaveBeenCalled();
      expect(h.dispatchNotificationSpy).not.toHaveBeenCalled();
      expect(h.storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBeNull();

      // Blocked host modes & malformed non-boolean host hints must also stay unloaded
      deferred = h.renderFlow({
        connectionMode: 'browser-local',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: true, dovet: true },
      });
      expect(deferred.shouldMountPluginRuntimes).toBe(false);

      deferred = h.renderFlow({
        connectionMode: 'server-hub',
        primaryStage: 'local',
        hostOptionalPlugins: { magpie: 'false', dovet: [] } as unknown as OptionalPluginActivationHint,
      });
      expect(deferred.shouldMountPluginRuntimes).toBe(false);
      expect(h.fetchDovetConfigSpy).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });
});
