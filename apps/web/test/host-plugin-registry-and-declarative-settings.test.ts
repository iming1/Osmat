/**
 * Host Plugin UI Registry & Declarative Settings Renderer tests.
 * Covers synthetic declarative plugin fixtures, all 6 constrained field types,
 * validation & XSS safety, lazy sheet isolation, and disabled-plugin stage fallback.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSettingsFieldDescriptor } from '@osmat/protocol';
import {
  createHostPluginRegistry,
  type HostPluginEntry,
} from '../src/plugins/registry';
import {
  DeclarativePluginSettingsForm,
  buildInitialDeclarativeValues,
  isValidPluginHttpUrl,
  validateDeclarativePluginSettings,
} from '../src/plugins/DeclarativePluginSettingsForm';
import { SettingsPluginsPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import type { OsmatProductStore } from '../src/types/product';
import {
  pruneDisabledPluginStageTrail,
  resolveEffectivePrimaryStage,
  shouldResetDisabledPluginStage,
} from '../src/utils/pluginStageGuard';
import {
  readPersistedStageState,
  writePersistedStageState,
} from '../src/utils/experienceContinuity';

const ALL_SIX_FIELDS: PluginSettingsFieldDescriptor[] = [
  {
    key: 'enabled',
    type: 'boolean',
    label: '启用同步',
    labelEn: 'Enable Sync',
    description: '开启后定时拉取只读指标',
    descriptionEn: 'Poll read-only metrics periodically',
    defaultValue: true,
  },
  {
    key: 'workspaceTag',
    type: 'text',
    label: '工作区标签',
    labelEn: 'Workspace Tag',
    placeholder: 'default',
    required: true,
    defaultValue: 'alpha',
  },
  {
    key: 'endpointUrl',
    type: 'url',
    label: '服务地址',
    labelEn: 'Endpoint URL',
    required: true,
    allowHttp: false,
    defaultValue: 'https://plugin.example.test/api',
  },
  {
    key: 'apiToken',
    type: 'secret',
    label: '访问令牌',
    labelEn: 'API Token',
    placeholder: 'sk-...',
  },
  {
    key: 'region',
    type: 'select',
    label: '区域',
    labelEn: 'Region',
    defaultValue: 'cn',
    options: [
      { value: 'cn', label: '中国区', labelEn: 'China' },
      { value: 'global', label: '国际区', labelEn: 'Global' },
    ],
  },
  {
    key: 'pollIntervalSec',
    type: 'number',
    label: '轮询间隔（秒）',
    labelEn: 'Poll Interval (s)',
    min: 5,
    max: 300,
    step: 5,
    required: true,
    defaultValue: 30,
  },
];

function createSyntheticPluginEntry(overrides?: {
  id?: string;
  installed?: boolean;
  enabled?: boolean;
  configLoaded?: boolean;
  capabilities?: string[];
  order?: number;
}): HostPluginEntry {
  const id = overrides?.id ?? 'acme-radar';
  const enabled = overrides?.enabled ?? true;
  const order = overrides?.order ?? 15;
  return {
    id,
    configLoaded: overrides?.configLoaded ?? true,
    keywords: ['acme', 'radar', 'telemetry'],
    manifest: {
      id,
      name: 'Acme Radar Plugin',
      version: '1.2.0',
      category: 'observability',
      installed: overrides?.installed ?? true,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      description: 'Synthetic declarative plugin for host registry verification',
      capabilities: overrides?.capabilities ?? ['telemetry', 'stage'],
      settingsFields: ALL_SIX_FIELDS,
      uiSlots: [
        {
          slot: 'settings',
          label: 'Acme Radar 插件',
          labelEn: 'Acme Radar Plugin',
          description: '声明式配置示例插件',
          descriptionEn: 'Declarative settings fixture plugin',
          requiresEnabled: false,
          order,
        },
        {
          slot: 'usage',
          label: 'Acme Radar 用量',
          labelEn: 'Acme Radar Usage',
          description: '查看 Acme Radar 指标',
          descriptionEn: 'Inspect Acme Radar metrics',
          requiresEnabled: false,
          order,
        },
        {
          slot: 'header',
          label: 'Acme Radar',
          labelEn: 'Acme Radar',
          requiresEnabled: true,
          order,
        },
        {
          slot: 'stage',
          label: 'Acme Radar',
          labelEn: 'Acme Radar',
          requiresEnabled: true,
          order,
        },
      ],
    },
    settings: {
      values: {
        enabled: true,
        workspaceTag: 'prod-1',
        endpointUrl: 'https://radar.example.test',
        apiToken: 'secret-token-value',
        region: 'global',
        pollIntervalSec: 45,
      },
      onSaveValues: () => true,
    },
    usage: {
      badge: (isEn) => ({ value: isEn ? 'Active' : '运行中', tone: 'ok' }),
      render: ({ isEn }) =>
        createElement(
          'div',
          { 'data-synthetic-usage': id },
          isEn ? 'Acme Radar Telemetry Body' : 'Acme Radar 遥测内容',
        ),
    },
    header: {
      ariaLabel: '打开 Acme Radar',
      ariaLabelEn: 'Open Acme Radar',
      title: 'Acme Radar 控制台',
      titleEn: 'Acme Radar Console',
      stageTitle: 'Acme Radar',
      stageTitleEn: 'Acme Radar',
    },
    stage: {
      loadingLabel: '正在加载 Acme Radar…',
      loadingLabelEn: 'Loading Acme Radar…',
      render: () => createElement('div', { 'data-synthetic-stage': id }, 'Acme Radar Stage'),
    },
  };
}

describe('HostPluginRegistry', () => {
  it('resolves slots by installed state, enabled state, capability, and order', () => {
    const first = createSyntheticPluginEntry({ id: 'beta', enabled: true, order: 20, capabilities: ['stage'] });
    const second = createSyntheticPluginEntry({
      id: 'alpha',
      enabled: true,
      order: 5,
      capabilities: ['telemetry', 'stage'],
    });
    const disabled = createSyntheticPluginEntry({
      id: 'gamma',
      enabled: false,
      order: 1,
      capabilities: ['telemetry', 'stage'],
    });
    const uninstalled = createSyntheticPluginEntry({
      id: 'ghost',
      installed: false,
      enabled: true,
      order: 0,
      capabilities: ['telemetry', 'stage'],
    });

    const registry = createHostPluginRegistry([first, second, disabled, uninstalled]);

    expect(registry.listInstalled().map((p) => p.id)).toEqual(['beta', 'alpha', 'gamma']);
    expect(registry.listEnabled().map((p) => p.id)).toEqual(['beta', 'alpha']);
    expect(registry.resolveSlots('header').map((p) => p.id)).toEqual(['alpha', 'beta']);
    expect(registry.resolveSlots('stage', { requiredCapability: 'telemetry' }).map((p) => p.id)).toEqual(['alpha']);
    expect(registry.resolveSlots('settings').map((p) => p.id)).toEqual(['gamma', 'alpha', 'beta']);
    expect(registry.resolveSlots('header', { includeDisabled: true }).map((p) => p.id)).toEqual([
      'gamma',
      'alpha',
      'beta',
    ]);
    expect(registry.isPluginEnabled('alpha')).toBe(true);
    expect(registry.isPluginEnabled('gamma')).toBe(false);
    expect(registry.isPluginEnabled('ghost')).toBe(false);
    expect(registry.resolveStageDocumentTitle('alpha', 'en')).toBe('Acme Radar | Osmat');
  });

  it('supports dynamic register/unregister and nested settings subview lookup', () => {
    const registry = createHostPluginRegistry();
    const plugin = createSyntheticPluginEntry({ id: 'custom-sync' });
    plugin.settings = {
      ...plugin.settings,
      subViews: [
        {
          id: 'custom-sync-audit',
          parentId: 'custom-sync',
          title: '审计日志',
          titleEn: 'Audit Log',
          render: () => createElement('div', null, 'Audit'),
        },
      ],
    };

    const dispose = registry.register(plugin);
    expect(registry.findSettingsSubView('custom-sync')?.plugin.id).toBe('custom-sync');
    const nested = registry.findSettingsSubView('custom-sync-audit');
    expect(nested?.parentId).toBe('custom-sync');
    expect(nested?.subView?.id).toBe('custom-sync-audit');

    dispose();
    expect(registry.get('custom-sync')).toBeUndefined();
    expect(registry.findSettingsSubView('custom-sync-audit')).toBeNull();
  });
});

describe('DeclarativePluginSettingsForm & validation', () => {
  it('never echoes a stored secret, and rejects invalid types, lengths and credential URLs', () => {
    const fields: PluginSettingsFieldDescriptor[] = [
      { key: 'token', type: 'secret', label: 'Token', defaultValue: 'fixture-default' },
      { key: 'name', type: 'text', label: 'Name', minLength: 2, maxLength: 5 },
      { key: 'flag', type: 'boolean', label: 'Flag' },
      { key: 'count', type: 'number', label: 'Count' },
    ];
    const initialValues = { token: 'fixture-previous' };
    const html = renderToStaticMarkup(createElement(DeclarativePluginSettingsForm, {
      fields, initialValues, pluginId: 'test', isEn: true,
    }));
    expect(html).not.toContain('fixture-previous');
    expect(html).not.toContain('fixture-default');
    expect(html).toContain('Clear saved secret');
    expect(isValidPluginHttpUrl('https://name@example.com')).toBe(false);
    const errors = validateDeclarativePluginSettings(fields, { flag: 'false', name: 'x', count: true });
    expect(Object.keys(errors).sort()).toEqual(['count', 'flag', 'name']);
  });
  it('renders all 6 constrained field types with native primitives and escapes untrusted text', () => {
    const xssFields: PluginSettingsFieldDescriptor[] = [
      ...ALL_SIX_FIELDS,
      {
        key: 'untrustedNote',
        type: 'text',
        label: '<script>alert(1)</script>Note',
        description: '<img src=x onerror=alert(2)>',
        defaultValue: '<svg onload=alert(3)>',
      },
    ];
    const html = renderToStaticMarkup(
      createElement(DeclarativePluginSettingsForm, {
        pluginId: 'acme-radar',
        fields: xssFields,
        isEn: true,
        onSave: () => true,
      }),
    );

    expect(html).toContain('data-declarative-plugin-form="acme-radar"');
    expect(html).toContain('role="switch"');
    expect(html).toContain('type="text"');
    expect(html).toContain('type="url"');
    expect(html).toContain('type="password"');
    expect(html).toContain('<select');
    expect(html).toContain('type="number"');
    expect(html).toContain('Save Settings');
    // Verify HTML/script injection is escaped, never executed as raw HTML
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;Note');
  });

  it('validates required fields, HTTP(S) URL schemes, select options, and number bounds', () => {
    expect(isValidPluginHttpUrl('https://example.com', false)).toBe(true);
    expect(isValidPluginHttpUrl('http://example.com', false)).toBe(false);
    expect(isValidPluginHttpUrl('http://127.0.0.1:3425', true)).toBe(true);
    expect(isValidPluginHttpUrl('javascript:alert(1)', true)).toBe(false);

    const defaults = buildInitialDeclarativeValues(ALL_SIX_FIELDS);
    expect(validateDeclarativePluginSettings(ALL_SIX_FIELDS, defaults, true)).toEqual({});

    const badErrors = validateDeclarativePluginSettings(
      ALL_SIX_FIELDS,
      {
        enabled: true,
        workspaceTag: '   ',
        endpointUrl: 'http://insecure.example.test',
        apiToken: '',
        region: 'mars',
        pollIntervalSec: 999,
      },
      true,
    );

    expect(badErrors.workspaceTag).toContain('required');
    expect(badErrors.endpointUrl).toContain('HTTPS');
    expect(badErrors.region).toContain('Invalid option');
    expect(badErrors.pollIntervalSec).toContain('at most 300');
  });

  it('keeps apps/web/src/plugins free of raw HTML or dynamic code execution sinks', () => {
    const files = [
      'apps/web/src/plugins/registry.ts',
      'apps/web/src/plugins/DeclarativePluginSettingsForm.tsx',
      'apps/web/src/plugins/builtinAdapters.tsx',
      'apps/web/src/plugins/HostPluginStages.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(src).not.toMatch(/dangerouslySetInnerHTML|\beval\s*\(|new\s+Function\s*\(|<iframe\b/i);
    }
  });
});

describe('Host shell slot resolution with synthetic declarative plugin', () => {
  it('renders synthetic declarative plugin in SettingsPluginsPanel, SettingsUsagePanel, and OsmatRemoteHeader', () => {
    const synthetic = createSyntheticPluginEntry({ id: 'acme-radar', enabled: true });
    const registry = createHostPluginRegistry([synthetic]);
    const mockStore = {
      connectionMode: 'local-direct',
      hostCapabilities: { platform: 'web' },
      sessions: [],
      sessionMeta: {},
      selectedSessionId: null,
      activeSession: null,
      workspaces: [],
      connectionState: 'connected',
      busy: false,
      running: false,
      streaming: false,
      activeRun: null,
      lastRun: null,
      pendingApprovals: [],
      sidebarOpen: false,
      setSidebarOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      createSession: vi.fn(),
    } as unknown as OsmatProductStore;

    const listHtml = renderToStaticMarkup(
      createElement(SettingsPluginsPanel, {
        store: mockStore,
        initialSubView: 'root',
        pluginRegistry: registry,
      }),
    );
    expect(listHtml).toContain('Acme Radar');
    expect(listHtml).toContain('声明式配置示例插件');

    const detailHtml = renderToStaticMarkup(
      createElement(SettingsPluginsPanel, {
        store: mockStore,
        initialSubView: 'acme-radar',
        pluginRegistry: registry,
      }),
    );
    expect(detailHtml).toContain('data-declarative-plugin-form="acme-radar"');
    expect(detailHtml).toContain('https://radar.example.test');

    const usageHtml = renderToStaticMarkup(
      createElement(SettingsUsagePanel, {
        store: mockStore,
        subView: 'acme-radar',
        onNavigate: vi.fn(),
        pluginRegistry: registry,
        onOpenPluginConfig: vi.fn(),
      }),
    );
    expect(usageHtml).toContain('data-synthetic-usage="acme-radar"');
    expect(usageHtml).toContain('Acme Radar');

    const headerHtml = renderToStaticMarkup(
      createElement(OsmatRemoteHeader, {
        store: mockStore,
        pluginRegistry: registry,
        primaryStage: 'local',
        onSwitchStage: vi.fn(),
        onOpenRemoteSession: vi.fn(),
        isMobile: false,
        inTauriHost: false,
        themeMode: 'light',
        onToggleQuickTheme: vi.fn(),
      }),
    );
    expect(headerHtml).toContain('Acme Radar');
  });

  it('keeps plugin sheets and plugin CSS out of SettingsPluginsAndSystemPanels static imports', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'apps/web/src/components/SettingsPluginsAndSystemPanels.tsx'),
      'utf8',
    );
    expect(src).not.toContain('MagpiePluginSheet');
    expect(src).not.toContain('DovetPluginSheet');
    expect(src).not.toContain('magpie-plugin.css');
    expect(src).not.toContain('dovet-stage.css');
    expect(src).not.toContain('dovet-overlays.css');
  });
});

describe('Disabled-plugin stage fallback & persisted stage continuity', () => {
  it('falls back to local and prunes stageTrail when a synthetic plugin is disabled', () => {
    const enabledRegistry = createHostPluginRegistry([
      createSyntheticPluginEntry({ id: 'acme-radar', enabled: true, configLoaded: true }),
    ]);
    expect(resolveEffectivePrimaryStage('acme-radar', enabledRegistry)).toBe('acme-radar');

    const disabledRegistry = createHostPluginRegistry([
      createSyntheticPluginEntry({ id: 'acme-radar', enabled: false, configLoaded: true }),
    ]);
    expect(resolveEffectivePrimaryStage('acme-radar', disabledRegistry)).toBe('local');
    expect(shouldResetDisabledPluginStage('acme-radar', ['acme-radar'])).toBe(true);
    expect(shouldResetDisabledPluginStage('local', ['acme-radar'])).toBe(false);

    expect(
      pruneDisabledPluginStageTrail(
        [
          { stage: 'local' },
          { stage: 'acme-radar', plugin: 'acme-radar' },
          { stage: 'local' },
        ],
        new Set(['acme-radar']),
      ),
    ).toEqual([{ stage: 'local' }, { stage: 'local' }]);
  });

  it('preserves valid custom plugin stage IDs in persisted stage state and sanitizes unsafe strings', () => {
    const storeMap = new Map<string, string>();
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storeMap.set(k, v);
          },
          removeItem: (k: string) => {
            storeMap.delete(k);
          },
        },
      },
    });
    try {
      writePersistedStageState({
        stage: 'acme-radar',
        lastRemoteTarget: null,
        lastLocalSessionId: null,
      });
      expect(readPersistedStageState().stage).toBe('acme-radar');

      writePersistedStageState({
        stage: '<script>bad</script>',
        lastRemoteTarget: null,
        lastLocalSessionId: null,
      });
      expect(readPersistedStageState().stage).toBe('local');
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: prevWindow,
      });
    }
  });
});
