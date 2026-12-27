/**
 * Unit & component tests for the unified host plugin UI registry,
 * declarative settings renderer (all 6 field types), lazy built-in sheet adapters,
 * and registry-driven disabled-plugin stage fallback.
 * Author: Tanner
 */
import { createElement, isValidElement, Suspense, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { OsmatPluginManifest, OsmatPluginSettingsField } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { SettingsPluginsPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import {
  buildInitialDeclarativeDraft,
  createDovetHostPluginEntry,
  createHostPluginRegistry,
  createMagpieHostPluginEntry,
  DeclarativePluginSettingsForm,
  validateDeclarativeSettings,
  type HostPluginEntry,
} from '../src/plugins';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';
import { readPersistedStageState } from '../src/utils/experienceContinuity';
import {
  pruneDisabledPluginStageTrail,
  resolveEffectivePrimaryStage,
  shouldResetDisabledPluginStage,
} from '../src/utils/pluginStageGuard';

const ALL_SIX_FIELDS_SCHEMA: readonly OsmatPluginSettingsField[] = [
  {
    key: 'enabled',
    type: 'boolean',
    label: '启用同步',
    labelEn: 'Enable Sync',
    defaultValue: true,
  },
  {
    key: 'workspaceTag',
    type: 'text',
    label: '工作区标签',
    labelEn: 'Workspace Tag',
    required: true,
    minLength: 2,
    maxLength: 24,
    pattern: '^[a-z0-9-]+$',
    defaultValue: 'prod-main',
  },
  {
    key: 'endpointUrl',
    type: 'url',
    label: '服务端地址',
    labelEn: 'Endpoint URL',
    required: true,
    allowedProtocols: ['https:'],
    defaultValue: 'https://relay.example.com',
  },
  {
    key: 'apiToken',
    type: 'secret',
    label: '访问令牌',
    labelEn: 'Access Token',
    hasValue: true,
    maskedPreview: 'tok-***8',
    allowClear: true,
  },
  {
    key: 'syncMode',
    type: 'select',
    label: '同步策略',
    labelEn: 'Sync Mode',
    defaultValue: 'incremental',
    options: [
      { value: 'incremental', label: '增量同步', labelEn: 'Incremental' },
      { value: 'full', label: '全量同步', labelEn: 'Full' },
    ],
  },
  {
    key: 'pollIntervalSec',
    type: 'number',
    label: '轮询间隔（秒）',
    labelEn: 'Poll Interval (s)',
    required: true,
    min: 5,
    max: 300,
    step: 5,
    integer: true,
    defaultValue: 30,
  },
];

function createSyntheticPluginEntry(overrides: Partial<HostPluginEntry> = {}): HostPluginEntry {
  const manifest: OsmatPluginManifest = {
    id: 'synthetic-sync',
    name: 'Synthetic Sync Extension',
    version: '1.0.0',
    category: 'mcp-capability',
    installed: true,
    enabled: true,
    status: 'ready',
    description: 'Declarative synthetic plugin fixture',
    capabilities: ['declarative-settings', 'usage-metrics', 'stage-view'],
    redlineNote: 'Host-rendered only; zero third-party script execution.',
    settingsSchema: ALL_SIX_FIELDS_SCHEMA,
    uiSlots: [
      {
        slot: 'settings',
        title: '合成同步插件',
        titleEn: 'Synthetic Sync Plugin',
        detail: '声明式配置测试插件',
        detailEn: 'Declarative settings fixture',
        icon: 'plug',
        order: 5,
      },
      {
        slot: 'usage',
        title: '合成插件用量',
        titleEn: 'Synthetic Usage',
        detail: '展示合成插件统计',
        detailEn: 'Show synthetic plugin metrics',
        icon: 'spark',
        order: 5,
        requiredCapability: 'usage-metrics',
      },
      {
        slot: 'header',
        title: '合成控制台',
        titleEn: 'Synthetic Console',
        detail: '打开合成控制台',
        detailEn: 'Open Synthetic Console',
        icon: 'plugins',
        order: 5,
        requiredCapability: 'stage-view',
      },
      {
        slot: 'stage',
        title: '合成工作区',
        titleEn: 'Synthetic Workspace',
        icon: 'plugins',
        order: 5,
        requiredCapability: 'stage-view',
      },
    ],
  };

  return {
    manifest,
    configLoaded: true,
    settingsValues: {
      enabled: true,
      workspaceTag: 'prod-main',
      endpointUrl: 'https://relay.example.com',
      syncMode: 'incremental',
      pollIntervalSec: 30,
    },
    getHeaderIndicator: () => ({ show: true, urgent: false }),
    renderUsage: ({ locale }) =>
      createElement('div', { 'data-synthetic-usage': 'true' }, locale === 'en' ? 'Synthetic Usage Body' : '合成用量内容'),
    onSaveSettings: vi.fn(async () => true),
    ...overrides,
  };
}

function makeMinimalStore(): OsmatProductStore {
  return {
    activeSession: { sessionId: 'sess-1', title: '本地会话' },
    sessions: [],
    checkpoints: [],
    models: [],
    pendingApproval: null,
    streamingRun: null,
    sidebarCollapsed: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'overview',
    findInChatOpen: false,
    drawerOpen: false,
    settingsOpen: true,
    hostCapabilities: { platform: 'linux' },
    connectionMode: 'server-hub',
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    pushToast: vi.fn(),
    setSettingsOpen: vi.fn(),
    setFindInChatOpen: vi.fn(),
    exportSessionMarkdown: vi.fn(async () => {}),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    setDrawerOpen: vi.fn(),
  } as unknown as OsmatProductStore;
}

function makeMagpieStore(enabled = true): MagpiePluginStore {
  return {
    config: { ...DEFAULT_MAGPIE_PUBLIC_CONFIG, enabled, effectiveBaseUrl: 'https://magpie.example.com' },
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
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true, modelsCount: 1, baseUrl: 'https://magpie.example.com' }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
  };
}

function makeDovetStore(enabled = true): DovetPluginStore {
  return {
    config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled, effectiveServerUrl: 'https://dovet.example.com' },
    configLoaded: true,
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:test',
    roomPages: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 2,
    osmatUnread: 2,
    streamState: 'idle',
    loadingRoom: false,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: () => {},
    reloadConfig: async () => {},
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true, serverUrl: 'https://dovet.example.com', latencyMs: 10, protocolVersion: 2, roomsCount: 1 }),
    refreshRoom: async () => {},
    refreshChannels: async () => {},
    loadOlderMessages: async () => {},
    sendText: async () => true,
    deliverFile: async () => true,
    uploadFiles: async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] }),
    pullMessageToWorkspace: async () => null,
    createChannel: async () => true,
    deleteChannel: async () => true,
    revokeMessage: async () => true,
    markRoomRead: () => {},
  };
}

describe('HostPluginRegistry slot resolution & capability filtering', () => {
  it('filters by installed, enabled, capability, and sorts deterministically by order', () => {
    const enabledPlugin = createSyntheticPluginEntry();
    const disabledPlugin = createSyntheticPluginEntry({
      manifest: {
        ...enabledPlugin.manifest,
        id: 'disabled-plugin',
        enabled: false,
        uiSlots: [
          { slot: 'settings', title: '禁用插件', order: 1 },
          { slot: 'header', title: '禁用顶栏', order: 1, requiredCapability: 'stage-view' },
        ],
      },
    });
    const uninstalledPlugin = createSyntheticPluginEntry({
      manifest: {
        ...enabledPlugin.manifest,
        id: 'uninstalled-plugin',
        installed: false,
        enabled: true,
        uiSlots: [{ slot: 'settings', title: '未安装插件', order: 0 }],
      },
    });
    const missingCapPlugin = createSyntheticPluginEntry({
      manifest: {
        ...enabledPlugin.manifest,
        id: 'missing-cap',
        enabled: true,
        capabilities: ['declarative-settings'],
        uiSlots: [{ slot: 'usage', title: '无权限用量', order: 2, requiredCapability: 'usage-metrics' }],
      },
    });

    const registry = createHostPluginRegistry([
      enabledPlugin,
      disabledPlugin,
      uninstalledPlugin,
      missingCapPlugin,
    ]);

    expect(registry.getInstalled().map((e) => e.manifest.id)).toEqual([
      'synthetic-sync',
      'disabled-plugin',
      'missing-cap',
    ]);
    expect(registry.isEnabled('synthetic-sync')).toBe(true);
    expect(registry.isEnabled('disabled-plugin')).toBe(false);
    expect(registry.isEnabled('uninstalled-plugin')).toBe(false);

    // Settings slot with includeDisabled shows disabled & enabled installed plugins, ordered by `order`
    expect(registry.resolveSlots('settings', { includeDisabled: true }).map((s) => s.entry.manifest.id)).toEqual([
      'disabled-plugin',
      'synthetic-sync',
    ]);
    // Header slot without includeDisabled excludes disabled plugin
    expect(registry.resolveSlots('header').map((s) => s.entry.manifest.id)).toEqual(['synthetic-sync']);
    // Usage slot filters out plugin lacking `usage-metrics` capability
    expect(registry.resolveSlots('usage', { includeDisabled: true }).map((s) => s.entry.manifest.id)).toEqual([
      'synthetic-sync',
    ]);
    expect(registry.getStageEnabledMap()).toEqual({ 'synthetic-sync': true });
  });
});

describe('DeclarativePluginSettingsForm & validation for all 6 field types', () => {
  it('validates boolean, text, url, secret, select, and number fields accurately', () => {
    const validDraft = buildInitialDeclarativeDraft(ALL_SIX_FIELDS_SCHEMA);
    const okResult = validateDeclarativeSettings(ALL_SIX_FIELDS_SCHEMA, validDraft, new Set(), true);
    expect(okResult.valid).toBe(true);
    expect(okResult.values).toEqual({
      enabled: true,
      workspaceTag: 'prod-main',
      endpointUrl: 'https://relay.example.com',
      syncMode: 'incremental',
      pollIntervalSec: 30,
    });
    expect(okResult.clearedSecrets).toEqual([]);

    const invalidDraft = {
      enabled: false,
      workspaceTag: 'BAD TAG!',
      endpointUrl: 'http://insecure.example.com',
      apiToken: '',
      syncMode: 'unknown-mode',
      pollIntervalSec: '2.5',
    };
    const errResult = validateDeclarativeSettings(ALL_SIX_FIELDS_SCHEMA, invalidDraft, new Set(['apiToken']), true);
    expect(errResult.valid).toBe(false);
    expect(errResult.errors.workspaceTag).toContain('format is invalid');
    expect(errResult.errors.endpointUrl).toContain('valid http(s) URL');
    expect(errResult.errors.syncMode).toContain('Invalid selection');
    expect(errResult.errors.pollIntervalSec).toContain('integer');
    expect(errResult.clearedSecrets).toEqual(['apiToken']);
  });

  it('renders all 6 field types with native host primitives and escapes untrusted markup', () => {
    const xssSchema: OsmatPluginSettingsField[] = [
      ...ALL_SIX_FIELDS_SCHEMA,
      {
        key: 'xssProbe',
        type: 'text',
        label: '<img src=x onerror=alert(1)>',
        defaultValue: '<script>alert(1)</script>',
      },
    ];
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(DeclarativePluginSettingsForm, {
          pluginId: 'synthetic-sync',
          schema: xssSchema,
          locale: 'en',
          onSave: async () => true,
        }),
      ),
    );

    expect(html).toContain('role="switch"');
    expect(html).toContain('type="text"');
    expect(html).toContain('type="url"');
    expect(html).toContain('type="password"');
    expect(html).toContain('<select');
    expect(html).toContain('type="number"');
    expect(html).toContain('Clear Saved Secret');
    expect(html).toContain('Save Settings');
    // Untrusted markup must be escaped, never injected as raw HTML or iframe/script
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('Synthetic plugin mounting in Settings, Usage, and Header without host switch edits', () => {
  it('mounts synthetic declarative plugin in SettingsPluginsPanel, SettingsUsagePanel, and OsmatRemoteHeader', () => {
    const synthetic = createSyntheticPluginEntry();
    const registry = createHostPluginRegistry([synthetic]);
    const store = makeMinimalStore();

    // 1. Settings root lists synthetic plugin
    const rootHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store,
          pluginRegistry: registry,
          settingsOpen: true,
        }),
      ),
    );
    expect(rootHtml).toContain('Synthetic Sync Plugin');
    expect(rootHtml).toContain('Enabled');

    // 2. Settings plugin subview renders DeclarativePluginSettingsForm automatically
    const detailHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsPluginsPanel, {
          store,
          pluginRegistry: registry,
          settingsOpen: true,
          initialSubView: 'synthetic-sync',
        }),
      ),
    );
    expect(detailHtml).toContain('data-plugin-declarative-form="synthetic-sync"');
    expect(detailHtml).toContain('Workspace Tag');
    expect(detailHtml).toContain('Endpoint URL');
    expect(detailHtml).toContain('Poll Interval (s)');

    // 3. SettingsUsagePanel lists and renders synthetic usage view
    const usageRootHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsUsagePanel, {
          store,
          pluginRegistry: registry,
          subView: 'root',
          onNavigate: () => {},
        }),
      ),
    );
    expect(usageRootHtml).toContain('Synthetic Usage');

    const usageDetailHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsUsagePanel, {
          store,
          pluginRegistry: registry,
          subView: 'synthetic-sync',
          onNavigate: () => {},
        }),
      ),
    );
    expect(usageDetailHtml).toContain('Synthetic Usage Body');

    // 4. OsmatRemoteHeader renders synthetic header button and active stage title
    const headerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store,
          pluginRegistry: registry,
          primaryStage: 'synthetic-sync',
          onSwitchStage: () => {},
          onOpenRemoteSession: () => {},
          isMobile: false,
          inTauriHost: false,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(headerHtml).toContain('Synthetic Workspace');
    expect(headerHtml).toContain('Open Synthetic Console');
    expect(headerHtml).toContain('mp-header-status-dot');
  });
});

describe('Built-in Magpie/Dovet lazy sheet adapters and disabled-plugin stage fallback', () => {
  it('wraps MagpiePluginSheet and DovetPluginSheet in Suspense with skeleton fallback', () => {
    const magpieEntry = createMagpieHostPluginEntry(makeMagpieStore(true));
    const dovetEntry = createDovetHostPluginEntry(makeDovetStore(true));
    const ctx = {
      locale: 'en' as const,
      onToast: () => {},
      onNavigateSubView: () => {},
      onCloseSettings: () => {},
      onOpenStage: () => {},
    };

    const magpieNode = magpieEntry.renderSettings?.(ctx) as ReactElement<{ fallback?: ReactNode }>;
    const dovetNode = dovetEntry.renderSettings?.(ctx) as ReactElement<{ fallback?: ReactNode }>;
    expect(isValidElement(magpieNode)).toBe(true);
    expect(isValidElement(dovetNode)).toBe(true);
    expect(magpieNode.type).toBe(Suspense);
    expect(dovetNode.type).toBe(Suspense);
    expect(renderToStaticMarkup(magpieNode.props.fallback as ReactElement)).toContain('osmat-skeleton-card');
    expect(renderToStaticMarkup(dovetNode.props.fallback as ReactElement)).toContain('osmat-skeleton-card');
  });

  it('resolves disabled synthetic plugin stages to local and prunes stage trail', () => {
    expect(resolveEffectivePrimaryStage('synthetic-sync', { 'synthetic-sync': false })).toBe('local');
    expect(resolveEffectivePrimaryStage('synthetic-sync', { 'synthetic-sync': true })).toBe('synthetic-sync');
    expect(resolveEffectivePrimaryStage('unknown-plugin', { 'synthetic-sync': true })).toBe('local');
    expect(shouldResetDisabledPluginStage('synthetic-sync', { 'synthetic-sync': true })).toBe(true);
    expect(shouldResetDisabledPluginStage('local', { 'synthetic-sync': true })).toBe(false);
    expect(
      pruneDisabledPluginStageTrail(
        [{ stage: 'local' }, { stage: 'synthetic-sync' }, { stage: 'dovet' }],
        { 'synthetic-sync': true },
      ),
    ).toEqual([{ stage: 'local' }, { stage: 'dovet' }]);

    // Verify persisted stage state accepts valid synthetic stage ids and sanitizes invalid ones
    const origWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => storageMap.get(k) ?? null,
          setItem: (k: string, v: string) => storageMap.set(k, v),
        },
      },
    });
    try {
      storageMap.set('osmat.v25.stage-state', JSON.stringify({ stage: 'synthetic-sync', lastRemoteTarget: null, lastLocalSessionId: null }));
      expect(readPersistedStageState().stage).toBe('synthetic-sync');
      storageMap.set('osmat.v25.stage-state', JSON.stringify({ stage: '<script>bad</script>', lastRemoteTarget: null, lastLocalSessionId: null }));
      expect(readPersistedStageState().stage).toBe('local');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });
});
