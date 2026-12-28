/**
 * Behavioral regression tests for deferred optional plugin handle gating,
 * runtime host unmount cleanup, and dormant stub alignment (`deferred-optional-plugins.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  setters: Array<(next: unknown) => void>;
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

function createHarness(): HookHarness {
  return { cursor: 0, states: [], setters: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderHook<T>(h: HookHarness, fn: () => T): T {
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
  const toRun = pending.filter((eff) => {
    const prev = h.effects[eff.index];
    return !prev || depsChanged(prev.deps, eff.deps);
  });
  for (const eff of toRun) {
    const prev = h.effects[eff.index];
    if (typeof prev?.cleanup === 'function') prev.cleanup();
  }
  for (const eff of toRun) {
    const cleanup = eff.create();
    h.effects[eff.index] = { deps: eff.deps, cleanup };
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
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
        };
      }
      return [h.states[idx] as T, h.setters[idx] as (next: T | ((prev: T) => T)) => void] as const;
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
  };
});

const dovetMocks = vi.hoisted(() => ({
  fetchDovetPluginConfig: vi.fn(),
  updateDovetPluginConfig: vi.fn(),
  probeDovetPlugin: vi.fn(),
  fetchDovetChannels: vi.fn(),
  fetchDovetMessages: vi.fn(),
  subscribeDovetLiveStream: vi.fn(),
}));

const magpieMocks = vi.hoisted(() => ({
  fetchMagpiePluginLifecycle: vi.fn(),
  fetchMagpiePluginConfig: vi.fn(),
  updateMagpiePluginConfig: vi.fn(),
  probeMagpiePlugin: vi.fn(),
  fetchMagpieStatusline: vi.fn(),
  fetchMagpieDashboard: vi.fn(),
  callMagpieMcpRemote: vi.fn(),
}));

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: dovetMocks.fetchDovetPluginConfig,
    updateDovetPluginConfig: dovetMocks.updateDovetPluginConfig,
    probeDovetPlugin: dovetMocks.probeDovetPlugin,
    fetchDovetChannels: dovetMocks.fetchDovetChannels,
    fetchDovetMessages: dovetMocks.fetchDovetMessages,
    subscribeDovetLiveStream: dovetMocks.subscribeDovetLiveStream,
  };
});

vi.mock('../src/lib/magpieLifecycleClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/magpieLifecycleClient')>();
  return {
    ...actual,
    fetchMagpiePluginLifecycle: magpieMocks.fetchMagpiePluginLifecycle,
  };
});

vi.mock('../src/lib/magpiePluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/magpiePluginClient')>();
  return {
    ...actual,
    fetchMagpiePluginConfig: magpieMocks.fetchMagpiePluginConfig,
    updateMagpiePluginConfig: magpieMocks.updateMagpiePluginConfig,
    probeMagpiePlugin: magpieMocks.probeMagpiePlugin,
    fetchMagpieStatusline: magpieMocks.fetchMagpieStatusline,
    fetchMagpieDashboard: magpieMocks.fetchMagpieDashboard,
    callMagpieMcpRemote: magpieMocks.callMagpieMcpRemote,
  };
});

import type { PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';
import { DovetPluginRuntimeHost, MagpiePluginRuntimeHost } from '../src/components/DeferredPluginRuntimes';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { createDormantDovetPluginStore, createDormantMagpiePluginStore } from '../src/state/deferredPluginStubs';
import { DEFAULT_UI_PREFERENCES } from '../src/state/uiPreferences';
import { useDeferredOptionalPlugins } from '../src/state/useDeferredOptionalPlugins';
import { useDisabledPluginStageReset, type StageTrailEntry } from '../src/utils/pluginStageGuard';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';

const ENABLED_DOVET_CONFIG: PublicDovetPluginConfig = {
  ...DEFAULT_DOVET_PUBLIC_CONFIG,
  enabled: true,
  serverUrl: 'http://127.0.0.1:4310',
  effectiveServerUrl: 'http://127.0.0.1:4310',
};

const ENABLED_MAGPIE_CONFIG: PublicMagpiePluginConfig = {
  ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
  enabled: true,
  reusePrimaryEndpoint: false,
  baseUrl: 'http://127.0.0.1:3425',
  effectiveBaseUrl: 'http://127.0.0.1:3425',
};

function setupEnabledHubMocks(): void {
  dovetMocks.fetchDovetPluginConfig.mockResolvedValue(ENABLED_DOVET_CONFIG);
  dovetMocks.updateDovetPluginConfig.mockResolvedValue(ENABLED_DOVET_CONFIG);
  dovetMocks.probeDovetPlugin.mockResolvedValue({
    ok: true,
    status: 200,
    latencyMs: 5,
    serverUrl: ENABLED_DOVET_CONFIG.effectiveServerUrl,
    rooms: ['osmat'],
  });
  dovetMocks.fetchDovetChannels.mockResolvedValue({ ok: true, data: { channels: [] } });
  dovetMocks.fetchDovetMessages.mockResolvedValue({ ok: true, data: { items: [], hasMore: false } });
  dovetMocks.subscribeDovetLiveStream.mockReturnValue(() => {});

  magpieMocks.fetchMagpiePluginLifecycle.mockResolvedValue({
    ok: true,
    supported: true,
    status: 200,
    lifecycle: {
      pluginId: 'magpie',
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      storeInitialized: true,
      hasLegacyConfig: false,
      migratedFromLegacy: false,
      updatedAt: null,
    },
  });
  magpieMocks.fetchMagpiePluginConfig.mockResolvedValue(ENABLED_MAGPIE_CONFIG);
  magpieMocks.updateMagpiePluginConfig.mockResolvedValue(ENABLED_MAGPIE_CONFIG);
  magpieMocks.probeMagpiePlugin.mockResolvedValue({ ok: true, status: 200, latencyMs: 5 });
  magpieMocks.fetchMagpieStatusline.mockResolvedValue(null);
  magpieMocks.fetchMagpieDashboard.mockResolvedValue(null);
  magpieMocks.callMagpieMcpRemote.mockResolvedValue({ ok: true, server: 'srv', tool: 'ping', contentText: 'ok' });
}

function resetAllMocks(): void {
  for (const fn of Object.values(dovetMocks)) fn.mockReset();
  for (const fn of Object.values(magpieMocks)) fn.mockReset();
}

function totalHubRequests(): number {
  return (
    Object.values(dovetMocks).reduce((sum, fn) => sum + fn.mock.calls.length, 0) +
    Object.values(magpieMocks).reduce((sum, fn) => sum + fn.mock.calls.length, 0)
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetAllMocks();
});

describe('deferred optional plugin handle gating and dormant stubs', () => {
  for (const blockedMode of ['browser-local', 'platform-gateway'] as const) {
    it(`immediately clears live handles on switch from server-hub to ${blockedMode}, makes 0 hub requests, and remounts cleanly`, async () => {
      vi.stubGlobal('window', {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      });
      setupEnabledHubMocks();
      const prefsRef = { current: DEFAULT_UI_PREFERENCES };
      const coordHarness = createHarness();
      let dovetHostHarness = createHarness();
      let magpieHostHarness = createHarness();
      let connectionMode: string = 'server-hub';

      const renderCycle = () => {
        const coord = renderHook(coordHarness, () =>
          useDeferredOptionalPlugins({
            initialStage: 'magpie',
            primaryStage: 'magpie',
            connectionMode,
            settingsOpen: false,
            refreshCompiledPrompt: () => {},
            prefsRef,
          }),
        );
        flushEffects(coordHarness);
        if (coord.shouldMountPluginRuntimes) {
          renderHook(dovetHostHarness, () =>
            DovetPluginRuntimeHost({
              connectionMode,
              isDovetStageActive: false,
              onToast: () => {},
              onToolsChanged: coord.handleToolsChanged,
              onIncomingOsmatItem: coord.handleIncomingOsmatItem,
              onStoreChange: coord.setLiveDovetPlugin,
            }),
          );
          flushEffects(dovetHostHarness);
          renderHook(magpieHostHarness, () =>
            MagpiePluginRuntimeHost({
              connectionMode,
              primaryBaseUrl: 'http://127.0.0.1:3425',
              onToast: () => {},
              onToolsChanged: coord.handleToolsChanged,
              onStoreChange: coord.setLiveMagpiePlugin,
            }),
          );
          flushEffects(magpieHostHarness);
        }
        return coord;
      };

      // Initial mount in server-hub loads live stores
      renderCycle();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      renderCycle();
      const liveCoord = renderCycle();
      expect(liveCoord.shouldMountPluginRuntimes).toBe(true);
      expect(liveCoord.magpiePlugin.config.enabled).toBe(true);
      expect(liveCoord.dovetPlugin.config.enabled).toBe(true);

      // Switch to blocked mode: render-time gating must return dormant stubs immediately
      connectionMode = blockedMode;
      resetAllMocks();
      setupEnabledHubMocks();

      const switchedCoord = renderHook(coordHarness, () =>
        useDeferredOptionalPlugins({
          initialStage: 'magpie',
          primaryStage: 'magpie',
          connectionMode,
          settingsOpen: false,
          refreshCompiledPrompt: () => {},
          prefsRef,
        }),
      );
      expect(switchedCoord.shouldMountPluginRuntimes).toBe(false);
      expect(switchedCoord.magpiePlugin.config.enabled).toBe(false);
      expect(switchedCoord.dovetPlugin.config.enabled).toBe(false);
      expect(switchedCoord.magpiePlugin.configLoaded).toBe(blockedMode === 'platform-gateway');
      expect(switchedCoord.dovetPlugin.configLoaded).toBe(blockedMode === 'platform-gateway');

      // Unmount hosts and flush coordinator effect
      unmountHarness(dovetHostHarness);
      unmountHarness(magpieHostHarness);
      flushEffects(coordHarness);

      // Subsequent actions on returned stores must yield 0 hub requests and honest unavailability
      await switchedCoord.dovetPlugin.reloadConfig();
      const dovetSaveOk = await switchedCoord.dovetPlugin.saveConfig({ enabled: true });
      const dovetProbe = await switchedCoord.dovetPlugin.probeConnection();
      await switchedCoord.magpiePlugin.reloadConfig();
      const magpieSaveOk = await switchedCoord.magpiePlugin.saveConfig({ enabled: true });
      const magpieProbe = await switchedCoord.magpiePlugin.probeConnection();
      const mcpRes = await switchedCoord.magpiePlugin.invokeMcpTool('srv', 'ping');

      expect(dovetSaveOk).toBe(false);
      expect(magpieSaveOk).toBe(false);
      expect(dovetProbe.ok).toBe(false);
      expect(dovetProbe.error).not.toBe('Plugin runtime loading');
      expect(magpieProbe.ok).toBe(false);
      expect(magpieProbe.error).not.toBe('Plugin runtime loading');
      expect(mcpRes.ok).toBe(false);
      expect(mcpRes.error).not.toBe('Plugin runtime loading');
      expect(totalHubRequests()).toBe(0);

      // Reconnect to server-hub: fresh hosts mount and restore live stores cleanly
      connectionMode = 'server-hub';
      dovetHostHarness = createHarness();
      magpieHostHarness = createHarness();
      const reconnectingCoord = renderHook(coordHarness, () =>
        useDeferredOptionalPlugins({
          initialStage: 'magpie',
          primaryStage: 'magpie',
          connectionMode,
          settingsOpen: false,
          refreshCompiledPrompt: () => {},
          prefsRef,
        }),
      );
      // Live handles were cleared to null while unmounted, so pre-mount reconnect falls back to dormant (not stale)
      expect(reconnectingCoord.shouldMountPluginRuntimes).toBe(true);
      expect(reconnectingCoord.magpiePlugin.config.enabled).toBe(false);
      expect(reconnectingCoord.dovetPlugin.config.enabled).toBe(false);

      renderCycle();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      renderCycle();
      const restoredCoord = renderCycle();
      expect(restoredCoord.magpiePlugin.config.enabled).toBe(true);
      expect(restoredCoord.dovetPlugin.config.enabled).toBe(true);
      expect(dovetMocks.fetchDovetPluginConfig).toHaveBeenCalledTimes(1);
      expect(magpieMocks.fetchMagpiePluginConfig).toHaveBeenCalledTimes(1);

      unmountHarness(dovetHostHarness);
      unmountHarness(magpieHostHarness);
      unmountHarness(coordHarness);
    });
  }

  it('keeps configLoaded false on cold-boot browser-local and preserves persisted magpie/dovet stages', () => {
    for (const savedStage of ['magpie', 'dovet'] as const) {
      const prefsRef = { current: DEFAULT_UI_PREFERENCES };
      const coordHarness = createHarness();
      const guardHarness = createHarness();
      let primaryStage: PrimaryStageId = savedStage;
      const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
        primaryStage = next;
      });
      const stageTrail = { current: [{ stage: 'local' as PrimaryStageId }, { stage: savedStage }] as StageTrailEntry[] };

      const coord = renderHook(coordHarness, () =>
        useDeferredOptionalPlugins({
          initialStage: savedStage,
          primaryStage,
          connectionMode: 'browser-local',
          settingsOpen: false,
          refreshCompiledPrompt: () => {},
          prefsRef,
        }),
      );
      flushEffects(coordHarness);

      expect(coord.shouldMountPluginRuntimes).toBe(false);
      expect(coord.magpiePlugin.configLoaded).toBe(false);
      expect(coord.dovetPlugin.configLoaded).toBe(false);

      renderHook(guardHarness, () => {
        useDisabledPluginStageReset({
          primaryStage,
          setPrimaryStage,
          stageTrail,
          magpiePlugin: coord.magpiePlugin,
          dovetPlugin: coord.dovetPlugin,
        });
      });
      flushEffects(guardHarness);

      expect(setPrimaryStage).not.toHaveBeenCalled();
      expect(primaryStage).toBe(savedStage);
      expect(stageTrail.current.map((e) => e.stage)).toEqual(['local', savedStage]);

      unmountHarness(guardHarness);
      unmountHarness(coordHarness);
    }
  });

  it('keeps configLoaded true in platform-gateway and resets persisted disabled plugin stages', () => {
    for (const savedStage of ['magpie', 'dovet'] as const) {
      const prefsRef = { current: DEFAULT_UI_PREFERENCES };
      const coordHarness = createHarness();
      const guardHarness = createHarness();
      let primaryStage: PrimaryStageId = savedStage;
      const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
        primaryStage = next;
      });
      const stageTrail = { current: [{ stage: 'local' as PrimaryStageId }, { stage: savedStage }] as StageTrailEntry[] };

      const coord = renderHook(coordHarness, () =>
        useDeferredOptionalPlugins({
          initialStage: savedStage,
          primaryStage,
          connectionMode: 'platform-gateway',
          settingsOpen: false,
          refreshCompiledPrompt: () => {},
          prefsRef,
        }),
      );
      flushEffects(coordHarness);

      expect(coord.magpiePlugin.configLoaded).toBe(true);
      expect(coord.dovetPlugin.configLoaded).toBe(true);

      renderHook(guardHarness, () => {
        useDisabledPluginStageReset({
          primaryStage,
          setPrimaryStage,
          stageTrail,
          magpiePlugin: coord.magpiePlugin,
          dovetPlugin: coord.dovetPlugin,
        });
      });
      flushEffects(guardHarness);

      expect(setPrimaryStage).toHaveBeenCalledWith('local');
      expect(primaryStage).toBe('local');
      expect(stageTrail.current.map((e) => e.stage)).toEqual(['local']);

      unmountHarness(guardHarness);
      unmountHarness(coordHarness);
    }
  });

  it('distinguishes blocked modes from loading state in dormant stubs without activating runtime when blocked', async () => {
    const blockedActivate = vi.fn();
    const blockedDovet = createDormantDovetPluginStore('browser-local', blockedActivate);
    const blockedMagpie = createDormantMagpiePluginStore('platform-gateway', blockedActivate);

    await blockedDovet.reloadConfig();
    await blockedDovet.saveConfig({ enabled: true });
    await blockedMagpie.reloadConfig();
    await blockedMagpie.saveConfig({ enabled: true });
    expect(blockedActivate).not.toHaveBeenCalled();

    expect((await blockedDovet.probeConnection()).error).not.toBe('Plugin runtime loading');
    expect((await blockedMagpie.probeConnection()).error).not.toBe('Plugin runtime loading');
    expect((await blockedMagpie.invokeMcpTool('srv', 'ping')).error).not.toBe('Plugin runtime loading');

    const loadingActivate = vi.fn();
    const loadingDovet = createDormantDovetPluginStore('server-hub', loadingActivate);
    const loadingMagpie = createDormantMagpiePluginStore('server-hub', loadingActivate);

    expect(loadingDovet.configLoaded).toBe(false);
    expect(loadingMagpie.configLoaded).toBe(false);
    await loadingDovet.reloadConfig();
    await loadingDovet.saveConfig({ enabled: true });
    await loadingMagpie.reloadConfig();
    await loadingMagpie.saveConfig({ enabled: true });
    expect(loadingActivate).toHaveBeenCalledTimes(4);

    expect((await loadingDovet.probeConnection()).error).toBe('Plugin runtime loading');
    expect((await loadingMagpie.probeConnection()).error).toBe('Plugin runtime loading');
    expect((await loadingMagpie.invokeMcpTool('srv', 'ping')).error).toBe('Plugin runtime loading');
  });
});
