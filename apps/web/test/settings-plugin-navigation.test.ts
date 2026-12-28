/**
 * Behavioral regression tests for registry-driven Settings plugin subview exit,
 * overlay Escape back-handler cleanup, and Settings search / Usage summary aggregation.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';
import { MESSAGES } from '../src/i18n/messages';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import {
  BUILTIN_PLUGIN_SETTINGS_SUBVIEWS,
  buildPluginsCategoryKeywordsFromRegistry,
  buildSettingsPluginCategoryMeta,
  buildUsageCategoryKeywordsFromRegistry,
  buildUsageCategorySummaryFromRegistry,
  createHostPluginRegistry,
  isBuiltinPluginSettingsSubView,
  resolveActiveSettingsPluginSubView,
  resolveSettingsPluginSubViewFallback,
  type HostPluginEntry,
} from '../src/plugins';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

interface MockHookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps?: unknown[]; value: unknown }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effectIdx: number;
  idIdx: number;
}

function createHarness(): MockHookHarness {
  return {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    prevDeps: [],
    cleanups: [],
    stateIdx: 0,
    refIdx: 0,
    memoIdx: 0,
    effectIdx: 0,
    idIdx: 0,
  };
}

function flushEffects(h: MockHookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function unmountHarness(h: MockHookHarness): void {
  for (const cleanup of h.cleanups) cleanup?.();
  h.cleanups = [];
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<{ children?: ReactNode; title?: unknown }>).props;
    const titlePart = typeof props?.title === 'string' ? `${props.title} ` : '';
    return `${titlePart}${collectText(props?.children)}`;
  }
  return '';
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

function makeProductStore(): OsmatProductStore {
  return {
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux' },
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    sessions: [],
    checkpoints: [],
    models: [],
    serverVersion: '2.11.7',
    gatewayBaseUrl: '',
    osmatHome: { rootDir: '~/.Osmat' },
    pushToast: vi.fn(),
    refreshAndroidStatus: vi.fn(async () => {}),
    invokeShizukuAction: vi.fn(async () => ({ ok: false })),
  } as unknown as OsmatProductStore;
}

function makeMagpieStore(overrides: Partial<PublicMagpiePluginConfig> = {}): MagpiePluginStore {
  return {
    config: {
      ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://magpie.example.test',
      effectiveBaseUrl: 'https://magpie.example.test',
      hasApiKey: true,
      apiKeyMasked: 'mp-***9',
      ...overrides,
    },
    configLoaded: true,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: false,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 1, baseUrl: 'https://magpie.example.test' })),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
  };
}

function makeCustomPlugin(opts?: {
  id?: string;
  installed?: boolean;
  enabled?: boolean;
  withUsage?: boolean;
  nestedRequiresEnabled?: boolean;
  keywords?: string[];
}): HostPluginEntry {
  const id = opts?.id ?? 'acme-radar';
  const enabled = opts?.enabled ?? true;
  const installed = opts?.installed ?? true;
  const withUsage = opts?.withUsage ?? true;
  return {
    id,
    configLoaded: true,
    keywords: opts?.keywords ?? ['quartz-beacon', 'observability'],
    manifest: {
      id,
      name: 'Acme Radar Plugin',
      version: '1.0.0',
      category: 'observability',
      installed,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      description: 'Custom observability plugin',
      capabilities: ['telemetry'],
      uiSlots: [
        {
          slot: 'settings',
          label: 'Acme Radar 插件',
          labelEn: 'Acme Radar Plugin',
          description: '自定义观测插件配置',
          descriptionEn: 'Custom observability settings',
          requiresEnabled: false,
          order: 30,
        },
        ...(withUsage
          ? [
              {
                slot: 'usage' as const,
                label: 'Acme Radar 用量',
                labelEn: 'Acme Radar Usage',
                description: '查看 Acme Radar 指标',
                descriptionEn: 'Inspect Acme Radar metrics',
                requiresEnabled: false,
                order: 30,
              },
            ]
          : []),
      ],
    },
    settings: {
      title: 'Acme Radar 插件',
      titleEn: 'Acme Radar Plugin',
      renderCustom: () => createElement('div', null, 'ACME_ROOT_BODY'),
      subViews: [
        {
          id: `${id}-audit`,
          parentId: id,
          title: 'Acme Radar 审计',
          titleEn: 'Acme Radar Audit',
          requiresEnabled: opts?.nestedRequiresEnabled,
          render: () => createElement('div', null, 'ACME_NESTED_AUDIT_BODY'),
        },
      ],
    },
    usage: withUsage
      ? {
          title: 'Acme Radar 用量',
          titleEn: 'Acme Radar Usage',
          render: () => createElement('div', null, 'ACME_USAGE_BODY'),
        }
      : undefined,
  };
}

async function setupHookTestEnv(locale: 'zh' | 'en' = 'zh') {
  vi.resetModules();
  const h = createHarness();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origHTMLElement = globalThis.HTMLElement;
  if (typeof globalThis.HTMLElement === 'undefined') {
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: class FakeHTMLElement {},
      configurable: true,
    });
  }
  Object.defineProperty(globalThis, 'document', {
    value: {
      body: {},
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
    configurable: true,
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      memo: <T,>(fn: T) => fn,
      useId: () => `test-id-${h.idIdx++}`,
      useState: <T,>(init: T | (() => T)) => {
        const idx = h.stateIdx++;
        if (!(idx in h.states)) {
          h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          h.states[idx] = typeof next === 'function'
            ? (next as (prev: T) => T)(h.states[idx] as T)
            : next;
        };
        return [h.states[idx] as T, setState] as const;
      },
      useRef: <T,>(init: T) => {
        const idx = h.refIdx++;
        if (!(idx in h.refs)) h.refs[idx] = { current: init };
        return h.refs[idx] as { current: T };
      },
      useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
        const idx = h.memoIdx++;
        const prev = h.memos[idx];
        const same =
          prev &&
          deps &&
          prev.deps &&
          deps.length === prev.deps.length &&
          deps.every((v, i) => Object.is(v, prev.deps![i]));
        if (same) return prev.value as T;
        const value = fn();
        h.memos[idx] = { deps: deps ? [...deps] : undefined, value };
        return value;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
    };
  });

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return {
      ...actual,
      createPortal: (node: ReactNode) => node,
    };
  });

  vi.doMock('../src/i18n/messages', async () => {
    const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
    return {
      ...actual,
      useI18n: () => ({
        locale,
        t: actual.MESSAGES[locale],
        m: actual.MESSAGES[locale],
      }),
    };
  });

  vi.doMock('../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
    return {
      ...actual,
      usePlatformGateway: () => ({ account: null }),
    };
  });

  const renderWithHarness = <T,>(renderFn: () => T): T => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.memoIdx = 0;
    h.effectIdx = 0;
    h.idIdx = 0;
    h.effects = [];
    const tree = renderFn();
    flushEffects(h);
    return tree;
  };

  return {
    renderWithHarness,
    cleanup: () => {
      unmountHarness(h);
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'HTMLElement', { value: origHTMLElement, configurable: true });
      vi.doUnmock('react');
      vi.doUnmock('react-dom');
      vi.doUnmock('../src/i18n/messages');
      vi.doUnmock('../src/lib/platformGateway');
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('settingsPluginNavigation pure helpers', () => {
  it('recognizes all built-in Settings subviews and resolves plugin subview fallbacks', () => {
    const plugin = makeCustomPlugin({ id: 'acme-radar', enabled: true });
    const registry = createHostPluginRegistry([plugin]);

    for (const builtin of BUILTIN_PLUGIN_SETTINGS_SUBVIEWS) {
      expect(isBuiltinPluginSettingsSubView(builtin)).toBe(true);
      expect(resolveActiveSettingsPluginSubView(registry, builtin)).toBeNull();
      expect(resolveSettingsPluginSubViewFallback(registry, builtin)).toBeNull();
    }

    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')?.plugin.id).toBe('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBeNull();
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')?.subView?.id).toBe('acme-radar-audit');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBeNull();

    // Installed but disabled: root config view remains valid, nested view exits to parentId
    registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')?.plugin.id).toBe('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBeNull();
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')).toBeNull();
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('acme-radar');

    // Nested subview explicitly opting out of requiresEnabled remains accessible while disabled
    registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false, nestedRequiresEnabled: false }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')?.subView?.id).toBe('acme-radar-audit');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBeNull();

    // Uninstalled or unregistered: both root and nested resolve to null and fall back to root
    registry.register(makeCustomPlugin({ id: 'acme-radar', installed: false, enabled: true }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')).toBeNull();
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBe('root');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('root');

    registry.unregister('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBe('root');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('root');
  });

  it('aggregates Usage summary and Settings search keywords from registered plugin slots', () => {
    const registry = createHostPluginRegistry([
      makeCustomPlugin({
        id: 'acme-radar',
        enabled: true,
        withUsage: true,
        keywords: ['quartz-beacon', 'radar-trace'],
      }),
      makeCustomPlugin({
        id: 'relay-only',
        enabled: false,
        withUsage: false,
        keywords: ['packet-bridge'],
      }),
    ]);

    expect(buildUsageCategorySummaryFromRegistry(registry, true)).toBe('Workstations · Acme Radar · Local');
    expect(buildUsageCategorySummaryFromRegistry(registry, false)).toBe('工作站 · Acme Radar · 本机');

    const usageKeywords = buildUsageCategoryKeywordsFromRegistry(registry).toLowerCase();
    expect(usageKeywords).toContain('quartz-beacon');
    expect(usageKeywords).toContain('acme radar usage');
    expect(usageKeywords).not.toContain('packet-bridge');

    const pluginsKeywords = buildPluginsCategoryKeywordsFromRegistry(registry).toLowerCase();
    expect(pluginsKeywords).toContain('quartz-beacon');
    expect(pluginsKeywords).toContain('packet-bridge');
    expect(pluginsKeywords).toContain('acme radar audit');

    const meta = buildSettingsPluginCategoryMeta(registry, true);
    expect(meta.usageSummary).toBe('Workstations · Acme Radar · Local');
    expect(meta.usageKeywords.toLowerCase()).toContain('radar-trace');
    expect(meta.pluginsKeywords.toLowerCase()).toContain('packet-bridge');
  });
});

describe('SettingsPluginsPanel generic plugin subview exit and Escape back-handler cleanup', () => {
  it('resets active non-Magpie root & nested subviews to root on unregister/uninstall, clears overlay back handler, and stays at root on re-register', async () => {
    const env = await setupHookTestEnv('en');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const { consumeTopOverlayBack, registerOverlayBackHandler } = await import('../src/components/Primitives');
      const store = makeProductStore();
      const registry = createHostPluginRegistry([makeCustomPlugin({ id: 'acme-radar', enabled: true })]);
      const outerEscapeSpy = vi.fn();
      const releaseOuter = registerOverlayBackHandler(outerEscapeSpy);

      try {
        // 1. Open custom plugin root subview
        let tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).toContain('Acme Radar Plugin');
        expect(collectText(tree)).toContain('ACME_ROOT_BODY');

        // 2. Unregister plugin in-place -> exits to root and removes overlay back handler
        registry.unregister('acme-radar');
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).toContain('Local MCP');

        // Escape must hit the outer Settings handler, not a stale plugin back handler
        expect(consumeTopOverlayBack()).toBe(true);
        expect(outerEscapeSpy).toHaveBeenCalledTimes(1);

        // 3. Re-register plugin -> panel stays at root instead of reopening stale subview
        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: true }));
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).toContain('Acme Radar Plugin');
        expect(collectText(tree)).toContain('Local MCP');

        // 4. Open nested subview, disable plugin -> exits to parentId (acme-radar), Escape returns to root
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        expect(collectText(tree)).toContain('ACME_NESTED_AUDIT_BODY');

        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        expect(collectText(tree)).toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).not.toContain('ACME_NESTED_AUDIT_BODY');

        // 5. Uninstall plugin while nested subview is active -> resets to root and clears back handler
        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: true }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        registry.register(makeCustomPlugin({ id: 'acme-radar', installed: false, enabled: true }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_NESTED_AUDIT_BODY');
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(consumeTopOverlayBack()).toBe(true);
        expect(outerEscapeSpy).toHaveBeenCalledTimes(2);
      } finally {
        releaseOuter();
      }
    } finally {
      env.cleanup();
    }
  });

  it('exits magpie-telemetry to magpie when Magpie is disabled and to root when uninstalled', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore();

      let tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: true }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 配额与用量看板');

      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 云端网关插件');
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');

      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).not.toContain('Magpie 云端网关插件');
      expect(collectText(tree)).toContain('本地 MCP 服务');
    } finally {
      env.cleanup();
    }
  });
});

describe('OsmatSettingsPage registry-driven search and Usage summary', () => {
  it('matches custom plugin keywords in Plugins & Usage categories and updates when registry changes', async () => {
    const env = await setupHookTestEnv('en');
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const store = makeProductStore();
      const registry = createHostPluginRegistry([
        makeCustomPlugin({
          id: 'acme-radar',
          enabled: true,
          withUsage: true,
          keywords: ['quartz-beacon'],
        }),
      ]);

      const renderPage = () =>
        env.renderWithHarness(() =>
          OsmatSettingsPage({
            open: true,
            store,
            pluginRegistry: registry,
            isMobile: true,
            themeMode: 'light',
            onThemeModeChange: () => {},
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
          }),
        );

      let tree = renderPage();
      expect(collectText(tree)).toContain('Workstations · Acme Radar · Local');

      const searchInput = findElement(tree, (el) => el.type === 'input' && el.props.type === 'search');
      expect(searchInput).not.toBeNull();
      const onChange = searchInput!.props.onChange as (e: { target: { value: string } }) => void;

      onChange({ target: { value: 'quartz-beacon' } });
      tree = renderPage();
      const matchedText = collectText(tree);
      expect(matchedText).toContain('Runner, Devices & Plugins');
      expect(matchedText).toContain('Usage & Insights');
      expect(matchedText).not.toContain(MESSAGES.en.settingsNoMatch);

      // Unregister in-place on the same registry instance -> refreshes memoized summary & search results
      registry.unregister('acme-radar');
      tree = renderPage();
      expect(collectText(tree)).toContain(MESSAGES.en.settingsNoMatch);

      onChange({ target: { value: '' } });
      tree = renderPage();
      expect(collectText(tree)).toContain('Workstations · Local');
      expect(collectText(tree)).not.toContain('Acme Radar');
    } finally {
      env.cleanup();
    }
  });
});
