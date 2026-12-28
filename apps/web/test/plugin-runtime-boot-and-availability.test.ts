/**
 * Behavioral regression suite for explicit optional plugin runtime boot gating,
 * host/install availability flags, Settings/Usage row visibility, and dynamic search keywords.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import {
  createDormantDovetPluginStore,
  createDormantMagpiePluginStore,
} from '../src/state/deferredPluginStubs';
import {
  createBuiltinHostPluginRegistry,
  buildPluginsCategoryKeywordsFromRegistry,
  buildUsageCategorySummaryFromRegistry,
} from '../src/plugins';
import {
  OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY,
  readOptionalPluginActivationHint,
  resolveOptionalPluginAvailability,
  writeOptionalPluginActivationHint,
} from '../src/state/pluginAvailability';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => {
      data.clear();
    },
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

function makeProductStore(connectionMode: OsmatProductStore['connectionMode']): OsmatProductStore {
  return {
    sessions: [],
    checkpoints: [],
    models: [],
    connectionMode,
    connectionLabel: connectionMode === 'browser-local' ? 'Browser Local' : 'Local Hub',
    hostCapabilities: { platform: connectionMode === 'android-standalone' ? 'android' : 'linux', workspaceRoot: '/tmp/ws' },
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
      upstreamBaseUrl: '',
    },
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    serverVersion: '2.11.7',
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

async function mountDeferredPluginsHook(opts?: {
  localStorageThrowsSecurityError?: boolean;
  initialHintRaw?: string;
}) {
  vi.resetModules();
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let stateIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;

  const storage = createMemoryStorage();
  if (opts?.initialHintRaw !== undefined) {
    storage.setItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY, opts.initialHintRaw);
  }
  const origWindow = globalThis.window;
  const setTimeoutSpy = vi.fn(globalThis.setTimeout.bind(globalThis));
  const clearTimeoutSpy = vi.fn(globalThis.clearTimeout.bind(globalThis));
  const fetchSpy = vi.fn();
  const origFetch = globalThis.fetch;

  const fakeWindow: Record<string, unknown> = {
    setTimeout: setTimeoutSpy,
    clearTimeout: clearTimeoutSpy,
  };
  if (opts?.localStorageThrowsSecurityError) {
    Object.defineProperty(fakeWindow, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
  } else {
    fakeWindow.localStorage = storage;
  }
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).fetch = fetchSpy;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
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
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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
  });

  const { useDeferredOptionalPlugins } = await import('../src/state/useDeferredOptionalPlugins');

  const render = (params: {
    initialStage?: PrimaryStageId;
    primaryStage?: PrimaryStageId;
    connectionMode?: string;
    settingsOpen?: boolean;
    settingsCategory?: string | null;
  } = {}) => {
    stateIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    const result = useDeferredOptionalPlugins({
      initialStage: params.initialStage ?? 'local',
      primaryStage: params.primaryStage ?? 'local',
      connectionMode: params.connectionMode ?? 'server-hub',
      settingsOpen: params.settingsOpen ?? false,
      settingsCategory: params.settingsCategory,
      refreshCompiledPrompt: vi.fn(),
      prefsRef: { current: DEFAULT_UI_PREFS },
    });
    for (const run of pendingEffects) run();
    return result;
  };

  const unmount = () => {
    for (const eff of effects) eff?.cleanup?.();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origFetch === undefined) delete (globalThis as { fetch?: unknown }).fetch;
    else (globalThis as { fetch?: unknown }).fetch = origFetch;
    vi.doUnmock('react');
  };

  return { render, unmount, storage, setTimeoutSpy, fetchSpy };
}

async function mountSettingsPageHarness(opts: {
  connectionMode: OsmatProductStore['connectionMode'];
  locale?: OsmatLocale;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
}) {
  vi.resetModules();
  const locale: OsmatLocale = opts.locale ?? 'en';
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
  (globalThis as Record<string, unknown>).HTMLElement = class {};
  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  (globalThis as Record<string, unknown>).document = { body: {}, activeElement: null };

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return { ...actual, createPortal: (children: ReactNode) => children };
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      memo: <T,>(comp: T) => comp,
      useId: () => `:settings-avail-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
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
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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
      useLayoutEffect: () => {},
    };
  });

  vi.doMock('../src/i18n/messages', async () => {
    const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
    return {
      ...actual,
      useI18n: () => ({ locale, setLocale: () => {}, t: MESSAGES[locale], m: MESSAGES[locale] }),
    };
  });

  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return {
      ...actual,
      usePlatformGateway: () => ({ account: null }),
    };
  });

  const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
  const store = makeProductStore(opts.connectionMode);

  const render = () => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    idIdx = 0;
    pendingEffects = [];
    const tree = (OsmatSettingsPage as unknown as (p: Record<string, unknown>) => ReactElement)({
      open: true,
      store,
      magpiePlugin: opts.magpiePlugin,
      dovetPlugin: opts.dovetPlugin,
      isMobile: true,
      inTauriHost: false,
      themeMode: 'light',
      onThemeModeChange: vi.fn(),
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: vi.fn(),
      resetAppearance: vi.fn(async () => {}),
      customMediaObjectUrl: '',
      setCustomMediaObjectUrl: vi.fn(),
    });
    for (const run of pendingEffects) run();
    const elements = collectElements(tree);
    const searchInput = elements.find((e) => e.type === 'input' && e.props.type === 'search');
    return { tree, elements, searchInput };
  };

  const unmount = () => {
    for (const eff of effects) eff?.cleanup?.();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
    if (origHTMLElement === undefined) delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
    else (globalThis as { HTMLElement?: unknown }).HTMLElement = origHTMLElement;
    vi.doUnmock('react');
    vi.doUnmock('react-dom');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/lib/platformGateway');
  };

  return { render, unmount };
}

describe('useDeferredOptionalPlugins explicit trigger gating', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never mounts DeferredPluginRuntimes or schedules 120ms timers on default initial load', async () => {
    vi.useFakeTimers();
    for (const connectionMode of ['server-hub', 'android-standalone'] as const) {
      const h = await mountDeferredPluginsHook();
      try {
        let state = h.render({ connectionMode, initialStage: 'local', primaryStage: 'local', settingsOpen: false });
        expect(state.shouldMountPluginRuntimes).toBe(false);
        expect(h.setTimeoutSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(500);
        state = h.render({ connectionMode, initialStage: 'local', primaryStage: 'local', settingsOpen: false });
        expect(state.shouldMountPluginRuntimes).toBe(false);
        expect(h.fetchSpy).not.toHaveBeenCalled();
      } finally {
        h.unmount();
      }
    }
  });

  it('mounts only on explicit plugins/usage settings, plugin stage, activateRuntime, or persisted hint', async () => {
    const h = await mountDeferredPluginsHook();
    try {
      // Opening Settings on connection does NOT mount runtimes
      let state = h.render({ connectionMode: 'server-hub', settingsOpen: true, settingsCategory: 'connection' });
      expect(state.shouldMountPluginRuntimes).toBe(false);

      // Opening Settings on plugins DOES mount runtimes and latches when settings close
      state = h.render({ connectionMode: 'server-hub', settingsOpen: true, settingsCategory: 'plugins' });
      expect(state.shouldMountPluginRuntimes).toBe(true);
      state = h.render({ connectionMode: 'server-hub', settingsOpen: false, settingsCategory: 'connection' });
      expect(state.shouldMountPluginRuntimes).toBe(true);

      // Blocked modes never mount even after activation
      state = h.render({ connectionMode: 'browser-local', settingsOpen: true, settingsCategory: 'plugins' });
      expect(state.shouldMountPluginRuntimes).toBe(false);
      state = h.render({ connectionMode: 'platform-gateway', primaryStage: 'magpie' });
      expect(state.shouldMountPluginRuntimes).toBe(false);
    } finally {
      h.unmount();
    }

    // Opening Settings on usage triggers mount
    const hUsage = await mountDeferredPluginsHook();
    try {
      const state = hUsage.render({ connectionMode: 'android-standalone', settingsOpen: true, settingsCategory: 'usage' });
      expect(state.shouldMountPluginRuntimes).toBe(true);
    } finally {
      hUsage.unmount();
    }

    // Entering magpie or dovet stage triggers mount
    const hStage = await mountDeferredPluginsHook();
    try {
      let state = hStage.render({ connectionMode: 'server-hub', primaryStage: 'local' });
      expect(state.shouldMountPluginRuntimes).toBe(false);
      state = hStage.render({ connectionMode: 'server-hub', primaryStage: 'dovet' });
      expect(state.shouldMountPluginRuntimes).toBe(true);
    } finally {
      hStage.unmount();
    }

    // Invoking activateRuntime triggers mount
    const hActivate = await mountDeferredPluginsHook();
    try {
      let state = hActivate.render({ connectionMode: 'server-hub' });
      expect(state.shouldMountPluginRuntimes).toBe(false);
      state.activateRuntime();
      state = hActivate.render({ connectionMode: 'server-hub' });
      expect(state.shouldMountPluginRuntimes).toBe(true);
    } finally {
      hActivate.unmount();
    }

    // Persisted local enabled hint triggers mount on reload and clears when disabled
    const hPersisted = await mountDeferredPluginsHook();
    try {
      writeOptionalPluginActivationHint({ magpie: true, dovet: false });
      expect(readOptionalPluginActivationHint()).toEqual({ magpie: true, dovet: false });
      let state = hPersisted.render({ connectionMode: 'server-hub' });
      expect(state.shouldMountPluginRuntimes).toBe(true);

      // Simulate live config reporting disabled -> hint is cleared
      state.setLiveMagpiePlugin({
        ...createDormantMagpiePluginStore('server-hub', () => {}),
        configLoaded: true,
        config: { ...createDormantMagpiePluginStore('server-hub', () => {}).config, enabled: false },
      });
      hPersisted.render({ connectionMode: 'server-hub' });
      expect(hPersisted.storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY)).toBeNull();
    } finally {
      hPersisted.unmount();
    }
  });

  it('handles window.localStorage getter SecurityError without throwing or preloading on home render', async () => {
    const h = await mountDeferredPluginsHook({ localStorageThrowsSecurityError: true });
    try {
      expect(() => readOptionalPluginActivationHint()).not.toThrow();
      expect(readOptionalPluginActivationHint()).toEqual({ magpie: false, dovet: false });
      expect(() => writeOptionalPluginActivationHint({ magpie: true, dovet: false })).not.toThrow();
      expect(() => writeOptionalPluginActivationHint({ magpie: false, dovet: false })).not.toThrow();

      let state = h.render({
        connectionMode: 'server-hub',
        initialStage: 'local',
        primaryStage: 'local',
        settingsOpen: false,
      });
      expect(state.shouldMountPluginRuntimes).toBe(false);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.fetchSpy).not.toHaveBeenCalled();

      // Syncing live config back to storage must also ignore SecurityError
      state.setLiveMagpiePlugin({
        ...createDormantMagpiePluginStore('server-hub', () => {}),
        configLoaded: true,
        config: { ...createDormantMagpiePluginStore('server-hub', () => {}).config, enabled: true },
      });
      expect(() =>
        h.render({
          connectionMode: 'server-hub',
          initialStage: 'local',
          primaryStage: 'local',
          settingsOpen: false,
        }),
      ).not.toThrow();
    } finally {
      h.unmount();
    }
  });

  it('rejects non-boolean persisted hint values and only preloads when fields are strictly true', async () => {
    const hNonBool = await mountDeferredPluginsHook({
      initialHintRaw: '{"magpie":"false","dovet":[]}',
    });
    try {
      expect(readOptionalPluginActivationHint()).toEqual({ magpie: false, dovet: false });

      const state = hNonBool.render({
        connectionMode: 'server-hub',
        initialStage: 'local',
        primaryStage: 'local',
        settingsOpen: false,
      });
      expect(state.shouldMountPluginRuntimes).toBe(false);
      expect(hNonBool.setTimeoutSpy).not.toHaveBeenCalled();
      expect(hNonBool.fetchSpy).not.toHaveBeenCalled();

      // Other truthy non-boolean shapes must also evaluate to false
      for (const raw of ['{"magpie":1,"dovet":"true"}', '[true]', 'true', 'null']) {
        hNonBool.storage.setItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY, raw);
        expect(readOptionalPluginActivationHint()).toEqual({ magpie: false, dovet: false });
      }

      // Only strict boolean true activates the corresponding plugin
      hNonBool.storage.setItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY, '{"magpie":true,"dovet":"false"}');
      expect(readOptionalPluginActivationHint()).toEqual({ magpie: true, dovet: false });
    } finally {
      hNonBool.unmount();
    }
  });
});

describe('plugin availability and Settings/Usage row gating', () => {
  it('hides Magpie and Dovet rows in SettingsPluginsPanel and SettingsUsagePanel when unavailable', async () => {
    vi.resetModules();
    const { I18nProvider: LiveI18nProvider } = await import('../src/i18n/messages');
    const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
    const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');

    const dormantServerMagpie = createDormantMagpiePluginStore('server-hub', () => {});
    const dormantServerDovet = createDormantDovetPluginStore('server-hub', () => {});
    const dormantBrowserMagpie = createDormantMagpiePluginStore('browser-local', () => {});
    const dormantBrowserDovet = createDormantDovetPluginStore('browser-local', () => {});

    expect(
      resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: dormantServerMagpie,
        dovetPlugin: dormantServerDovet,
      }),
    ).toEqual({ hostSupported: true, magpieAvailable: false, dovetAvailable: false });

    expect(
      resolveOptionalPluginAvailability({
        connectionMode: 'browser-local',
        magpiePlugin: dormantBrowserMagpie,
        dovetPlugin: dormantBrowserDovet,
      }),
    ).toEqual({ hostSupported: false, magpieAvailable: false, dovetAvailable: false });

    // Server-hub with dormant stubs -> hidden
    const pluginsDormantHtml = renderToStaticMarkup(
      createElement(
        LiveI18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store: makeProductStore('server-hub'),
          magpiePlugin: dormantServerMagpie,
          dovetPlugin: dormantServerDovet,
        }),
      ),
    );
    expect(pluginsDormantHtml).not.toContain('Magpie Cloud Gateway');
    expect(pluginsDormantHtml).not.toContain('Dovet Cross-Device Relay');

    // Browser-local -> hidden
    const pluginsBrowserHtml = renderToStaticMarkup(
      createElement(
        LiveI18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store: makeProductStore('browser-local'),
          magpiePlugin: dormantBrowserMagpie,
          dovetPlugin: dormantBrowserDovet,
        }),
      ),
    );
    expect(pluginsBrowserHtml).not.toContain('Magpie Cloud Gateway');
    expect(pluginsBrowserHtml).not.toContain('Dovet Cross-Device Relay');

    // Usage panel hides Magpie row when dormant or browser-local
    for (const [mode, stub] of [
      ['server-hub', dormantServerMagpie],
      ['browser-local', dormantBrowserMagpie],
    ] as const) {
      const usageHiddenHtml = renderToStaticMarkup(
        createElement(
          LiveI18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(SettingsUsagePanel, {
            store: makeProductStore(mode),
            magpiePlugin: stub,
            subView: 'root',
            onNavigate: () => {},
          }),
        ),
      );
      expect(usageHiddenHtml).not.toContain('Magpie Quotas &amp; Ledger');
      expect(usageHiddenHtml).not.toContain('Magpie Quotas & Ledger');
    }

    // Server-hub with loaded plugin configs -> rendered
    const loadedMagpie: MagpiePluginStore = { ...dormantServerMagpie, configLoaded: true };
    const loadedDovet: DovetPluginStore = { ...dormantServerDovet, configLoaded: true };
    const pluginsLoadedHtml = renderToStaticMarkup(
      createElement(
        LiveI18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store: makeProductStore('server-hub'),
          magpiePlugin: loadedMagpie,
          dovetPlugin: loadedDovet,
        }),
      ),
    );
    expect(pluginsLoadedHtml).toContain('Magpie Cloud Gateway');
    expect(pluginsLoadedHtml).toContain('Dovet Cross-Device Relay');

    const usageLoadedHtml = renderToStaticMarkup(
      createElement(
        LiveI18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsUsagePanel, {
          store: makeProductStore('server-hub'),
          magpiePlugin: loadedMagpie,
          subView: 'root',
          onNavigate: () => {},
        }),
      ),
    );
    expect(usageLoadedHtml).toContain('Magpie Quotas &amp; Ledger');
  });

  it('omits Magpie/Dovet from OsmatSettingsPage Usage summary and search results when unavailable, and includes them when available', async () => {
    const emptyRegistry = createBuiltinHostPluginRegistry({
      connectionMode: 'server-hub',
      magpiePlugin: createDormantMagpiePluginStore('server-hub', () => {}),
      dovetPlugin: createDormantDovetPluginStore('server-hub', () => {}),
      magpieAvailable: false,
      dovetAvailable: false,
    });
    const magpieOnlyRegistry = createBuiltinHostPluginRegistry({
      connectionMode: 'server-hub',
      magpiePlugin: createDormantMagpiePluginStore('server-hub', () => {}),
      dovetPlugin: createDormantDovetPluginStore('server-hub', () => {}),
      magpieAvailable: true,
      dovetAvailable: false,
    });
    expect(buildUsageCategorySummaryFromRegistry(emptyRegistry, true)).toBe('Workstations · Local');
    expect(buildUsageCategorySummaryFromRegistry(magpieOnlyRegistry, true)).toBe('Workstations · Magpie · Local');
    expect(buildUsageCategorySummaryFromRegistry(emptyRegistry, false)).toBe('工作站 · 本机');
    expect(buildUsageCategorySummaryFromRegistry(magpieOnlyRegistry, false)).toBe('工作站 · Magpie · 本机');
    expect(buildPluginsCategoryKeywordsFromRegistry(emptyRegistry).toLowerCase()).not.toContain('magpie');
    expect(buildPluginsCategoryKeywordsFromRegistry(emptyRegistry).toLowerCase()).not.toContain('dovet');
    expect(buildPluginsCategoryKeywordsFromRegistry(magpieOnlyRegistry).toLowerCase()).toContain('magpie');
    expect(buildPluginsCategoryKeywordsFromRegistry(magpieOnlyRegistry).toLowerCase()).not.toContain('dovet');

    // Unavailable (dormant stubs in server-hub)
    const dormantH = await mountSettingsPageHarness({
      connectionMode: 'server-hub',
      locale: 'en',
      magpiePlugin: createDormantMagpiePluginStore('server-hub', () => {}),
      dovetPlugin: createDormantDovetPluginStore('server-hub', () => {}),
    });
    try {
      let view = dormantH.render();
      expect(textContent(view.tree)).toContain('Workstations · Local');
      expect(textContent(view.tree)).not.toContain('Magpie');

      const onChange = view.searchInput!.props.onChange as (e: { target: { value: string } }) => void;
      onChange({ target: { value: 'magpie' } });
      view = dormantH.render();
      expect(textContent(view.tree)).toContain(MESSAGES.en.settingsNoMatch);

      (view.searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'dovet' } });
      view = dormantH.render();
      expect(textContent(view.tree)).toContain(MESSAGES.en.settingsNoMatch);
    } finally {
      dormantH.unmount();
    }

    // Available (loaded plugins in server-hub)
    const loadedMagpie: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      configLoaded: true,
    };
    const loadedDovet: DovetPluginStore = {
      ...createDormantDovetPluginStore('server-hub', () => {}),
      configLoaded: true,
    };
    const availableH = await mountSettingsPageHarness({
      connectionMode: 'server-hub',
      locale: 'en',
      magpiePlugin: loadedMagpie,
      dovetPlugin: loadedDovet,
    });
    try {
      let view = availableH.render();
      expect(textContent(view.tree)).toContain('Workstations · Magpie · Local');

      (view.searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'magpie' } });
      view = availableH.render();
      expect(textContent(view.tree)).toContain('Runner, Devices & Plugins');
      expect(textContent(view.tree)).not.toContain(MESSAGES.en.settingsNoMatch);

      (view.searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'dovet' } });
      view = availableH.render();
      expect(textContent(view.tree)).toContain('Runner, Devices & Plugins');
      expect(textContent(view.tree)).not.toContain(MESSAGES.en.settingsNoMatch);
    } finally {
      availableH.unmount();
    }
  });
});
