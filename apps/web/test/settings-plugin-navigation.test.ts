/**
 * Behavioral regression tests for registry-driven Settings plugin subview exit,
 * deferred optional runtime hydration, overlay Escape back-handler cleanup,
 * and Settings search / Usage summary aggregation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n/messages';
import {
  BUILTIN_PLUGIN_SETTINGS_SUBVIEWS,
  buildPluginsCategoryKeywordsFromRegistry,
  buildSettingsPluginCategoryMeta,
  buildUsageCategoryKeywordsFromRegistry,
  buildUsageCategorySummaryFromRegistry,
  createHostPluginRegistry,
  isBuiltinPluginSettingsSubView,
  resolveActiveSettingsPluginSubView,
  resolveExternalUsageSubView,
  resolveSettingsPluginSubViewFallback,
  shouldResetUsagePluginSubView,
} from '../src/plugins';
import { createDormantDovetPluginStore, createDormantMagpiePluginStore } from '../src/state/deferredPluginStubs';
import { isOptionalPluginRuntimePending, resolveOptionalPluginAvailability } from '../src/state/pluginAvailability';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import {
  collectText,
  findElement,
  makeCustomPlugin,
  makeDovetStore,
  makeMagpieStore,
  makeProductStore,
  setupHookTestEnv,
} from './helpers/settings-plugin-nav-harness';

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

describe('Deferred optional plugin runtime cold-boot deep links', () => {
  it('computes isOptionalPluginRuntimePending and usage subview fallback helpers accurately', () => {
    expect(isOptionalPluginRuntimePending({ connectionMode: 'server-hub' })).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: true },
      }),
    ).toBe(true);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: true },
        dovetPlugin: { configLoaded: false },
      }),
    ).toBe(true);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: true },
        dovetPlugin: { configLoaded: true },
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false, lifecycle: { installed: false } },
        dovetPlugin: { configLoaded: true },
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false, installed: false },
        dovetPlugin: { configLoaded: true },
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'platform-gateway',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: false },
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'browser-local',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: false },
      }),
    ).toBe(false);

    const enabledMagpie = [makeCustomPlugin({ id: 'magpie', enabled: true })];
    const disabledMagpie = [makeCustomPlugin({ id: 'magpie', enabled: false })];
    expect(resolveExternalUsageSubView('magpie', [], true)).toBe('magpie');
    expect(resolveExternalUsageSubView('magpie', [], false)).toBe('root');
    expect(resolveExternalUsageSubView('magpie', enabledMagpie, false)).toBe('magpie');
    expect(resolveExternalUsageSubView('local', [], false)).toBe('local');
    expect(shouldResetUsagePluginSubView('magpie', [], true)).toBe(false);
    expect(shouldResetUsagePluginSubView('magpie', [], false)).toBe(true);
    expect(shouldResetUsagePluginSubView('magpie', disabledMagpie, false)).toBe(true);
    expect(shouldResetUsagePluginSubView('magpie', enabledMagpie, false)).toBe(false);
    expect(shouldResetUsagePluginSubView('workstations', [], false)).toBe(false);
  });

  it.each([
    { target: 'magpie' as const, expectedText: 'Magpie 云端网关插件' },
    { target: 'dovet' as const, expectedText: 'Dovet' },
    { target: 'magpie-telemetry' as const, expectedText: 'Magpie 配额与用量看板' },
  ])('holds SettingsPluginsPanel cold-boot deep link "$target" until configLoaded transitions to true', async ({ target, expectedText }) => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const dormantDovet = createDormantDovetPluginStore('server-hub', () => {});
      const pendingAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: dormantMagpie,
        dovetPlugin: dormantDovet,
      });

      // Cold boot render while configLoaded === false: must not overwrite subView to root
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: dormantDovet,
          magpieAvailable: pendingAvail.magpieAvailable,
          dovetAvailable: pendingAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: target,
          initialSubViewSeq: 1,
        }),
      );

      // Once optional runtimes hydrate with configLoaded === true, deep link opens without seq change
      const liveMagpie = makeMagpieStore({ enabled: true }, { configLoaded: true });
      const liveDovet = makeDovetStore({ enabled: true }, { configLoaded: true });
      const loadedAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: liveMagpie,
        dovetPlugin: liveDovet,
      });
      const tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: liveMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: loadedAvail.magpieAvailable,
          dovetAvailable: loadedAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: target,
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain(expectedText);
      expect(collectText(tree)).not.toContain('本地 MCP 服务');
    } finally {
      env.cleanup();
    }
  });

  it('falls back to magpie when disabled and to root when uninstalled once configLoaded transitions to true', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const dormantDovet = createDormantDovetPluginStore('server-hub', () => {});

      // Cold boot deep link to magpie-telemetry while pending
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: dormantDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );

      // Loaded as installed but disabled -> falls back from magpie-telemetry to magpie
      const disabledMagpie = makeMagpieStore({ enabled: false }, { configLoaded: true });
      const liveDovet = makeDovetStore({ enabled: false }, { configLoaded: true });
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: disabledMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: true,
          dovetAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      let tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: disabledMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: true,
          dovetAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 云端网关插件');
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');

      // New cold-boot deep link to magpie that resolves as uninstalled -> falls back to root
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: dormantDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      const uninstalledMagpie = makeMagpieStore(
        { enabled: false },
        { configLoaded: false, lifecycle: { installed: false, enabled: false, source: 'none', configPath: '', hasLegacyConfig: false } },
      );
      const uninstalledAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: uninstalledMagpie,
        dovetPlugin: liveDovet,
      });
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: uninstalledMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: uninstalledAvail.magpieAvailable,
          dovetAvailable: uninstalledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: uninstalledMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: uninstalledAvail.magpieAvailable,
          dovetAvailable: uninstalledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      expect(collectText(tree)).toContain('本地 MCP 服务');
      expect(collectText(tree)).not.toContain('Magpie 云端网关插件');
    } finally {
      env.cleanup();
    }
  });

  it.each(['platform-gateway', 'browser-local'] as const)(
    'falls back immediately on unsupported host "%s" even when plugin stubs have configLoaded false',
    async (connectionMode) => {
      const env = await setupHookTestEnv('zh');
      try {
        const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
        const store = makeProductStore(connectionMode);
        const pendingMagpie = makeMagpieStore({ enabled: false }, { configLoaded: false });
        const pendingDovet = makeDovetStore({ enabled: false }, { configLoaded: false });

        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            magpiePlugin: pendingMagpie,
            dovetPlugin: pendingDovet,
            magpieAvailable: false,
            dovetAvailable: false,
            settingsOpen: true,
            initialSubView: 'magpie',
            initialSubViewSeq: 1,
          }),
        );
        // Even if stores later appear available on a same-mount re-render, subView was already reset to root
        const tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store: makeProductStore('server-hub'),
            magpiePlugin: makeMagpieStore({ enabled: true }, { configLoaded: true }),
            dovetPlugin: makeDovetStore({ enabled: true }, { configLoaded: true }),
            magpieAvailable: true,
            dovetAvailable: true,
            settingsOpen: true,
            initialSubView: 'magpie',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).toContain('本地 MCP 服务');
      } finally {
        env.cleanup();
      }
    },
  );

  it('preserves OsmatSettingsPage usage/magpie deep link across hydration and clears pending state on close, category switch, or navigateUsage', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const dormantDovet = createDormantDovetPluginStore('server-hub', () => {});
      const liveMagpie = makeMagpieStore({ enabled: true }, { configLoaded: true });
      const disabledMagpie = makeMagpieStore({ enabled: false }, { configLoaded: true });
      const liveDovet = makeDovetStore({ enabled: true }, { configLoaded: true });

      const renderPage = (opts: {
        open?: boolean;
        connectionMode?: 'server-hub' | 'platform-gateway' | 'browser-local';
        magpiePlugin?: typeof dormantMagpie;
        dovetPlugin?: typeof dormantDovet;
        externalNavTarget?: { category: 'usage' | 'plugins'; subView?: string; seq: number } | null;
      }) =>
        env.renderWithHarness(() =>
          OsmatSettingsPage({
            open: opts.open ?? true,
            store: opts.connectionMode ? makeProductStore(opts.connectionMode) : store,
            magpiePlugin: opts.magpiePlugin ?? dormantMagpie,
            dovetPlugin: opts.dovetPlugin ?? dormantDovet,
            isMobile: false,
            themeMode: 'light',
            onThemeModeChange: () => {},
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
            externalNavTarget: opts.externalNavTarget,
          }),
        );

      const getUsageSubView = (tree: ReturnType<typeof renderPage>) => {
        const panel = findElement(tree, (el) => el.type === SettingsUsagePanel);
        return panel?.props.subView as string | undefined;
      };

      // 1. Cold boot usage/magpie deep link while configLoaded === false
      const nav1 = { category: 'usage' as const, subView: 'magpie', seq: 1 };
      renderPage({ externalNavTarget: nav1 });
      let tree = renderPage({ externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('magpie');

      // Hydrate enabled -> stays on usage/magpie
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('magpie');

      // Hydrate disabled -> resets to root
      renderPage({ magpiePlugin: disabledMagpie, dovetPlugin: liveDovet, externalNavTarget: nav1 });
      tree = renderPage({ magpiePlugin: disabledMagpie, dovetPlugin: liveDovet, externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('root');

      // 2. Closing Settings while pending clears usage/magpie so it does not reopen when loaded
      const nav2 = { category: 'usage' as const, subView: 'magpie', seq: 2 };
      renderPage({ externalNavTarget: nav2 });
      renderPage({ open: false, externalNavTarget: nav2 });
      tree = renderPage({ open: true, magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav2 });
      expect(getUsageSubView(tree)).toBe('root');

      // 3. Selecting another category while pending clears usage/magpie
      const nav3 = { category: 'usage' as const, subView: 'magpie', seq: 3 };
      renderPage({ externalNavTarget: nav3 });
      tree = renderPage({ externalNavTarget: nav3 });
      const connBtn = findElement(
        tree,
        (el) => el.type === 'button' && collectText(el).includes('账号与模型'),
      );
      expect(connBtn).not.toBeNull();
      (connBtn!.props.onClick as () => void)();
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav3 });
      expect(findElement(tree, (el) => el.type === SettingsUsagePanel)).toBeNull();

      // 4. Calling navigateUsage while pending overwrites usage/magpie
      const nav4 = { category: 'usage' as const, subView: 'magpie', seq: 4 };
      renderPage({ externalNavTarget: nav4 });
      tree = renderPage({ externalNavTarget: nav4 });
      const usagePanel = findElement(tree, (el) => el.type === SettingsUsagePanel);
      expect(usagePanel).not.toBeNull();
      (usagePanel!.props.onNavigate as (v: string) => void)('local');
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav4 });
      expect(getUsageSubView(tree)).toBe('local');

      // 5. Unsupported host falls back immediately
      const nav5 = { category: 'usage' as const, subView: 'magpie', seq: 5 };
      renderPage({ connectionMode: 'browser-local', externalNavTarget: nav5 });
      tree = renderPage({ connectionMode: 'browser-local', externalNavTarget: nav5 });
      expect(getUsageSubView(tree)).toBe('root');

      // 6. Cold boot usage/magpie resolves as uninstalled (configLoaded: false + lifecycle.installed: false) -> resets to root
      const uninstalledMagpie = makeMagpieStore(
        { enabled: false },
        { configLoaded: false, lifecycle: { installed: false, enabled: false, source: 'none', configPath: '', hasLegacyConfig: false } },
      );
      const nav6 = { category: 'usage' as const, subView: 'magpie', seq: 6 };
      renderPage({ externalNavTarget: nav6 });
      tree = renderPage({ externalNavTarget: nav6 });
      expect(getUsageSubView(tree)).toBe('magpie');
      renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: liveDovet, externalNavTarget: nav6 });
      tree = renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: liveDovet, externalNavTarget: nav6 });
      expect(getUsageSubView(tree)).toBe('root');
    } finally {
      env.cleanup();
    }
  });
});
