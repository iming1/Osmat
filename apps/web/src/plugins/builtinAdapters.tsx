/**
 * Built-in Host Plugin Registry Adapters (`apps/web/src/plugins/builtinAdapters.tsx`).
 * Wraps `MagpiePluginStore` and `DovetPluginStore` into typed `HostPluginEntry` descriptors
 * with `React.lazy` sheet/stage loading so plugin code and stylesheets stay out of the Settings chunk.
 * Author: Tanner
 */
import { Suspense, lazy } from 'react';
import { IconDovet, IconMagpie, IconSpark } from '../components/Icons';
import { SettingsSection } from '../components/Primitives';
import { deriveMagpieHealthStatus } from '../lib/magpieStageHelpers';
import { resolveOptionalPluginAvailability } from '../state/pluginAvailability';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { preloadDovetStage, preloadMagpieStage } from '../utils/viewPreloader';
import { createHostPluginRegistry, type HostPluginEntry, type HostPluginRegistry } from './registry';

export interface BuiltinPluginMessages {
  mpStaleData?: string;
  mpSyncFailed?: string;
  mpUnconfiguredStatus?: string;
  mpDegradedStatus?: string;
  mpEnableInSettingsHint?: string;
}

const LazyMagpiePluginSheet = lazy(() =>
  import('../components/MagpiePluginSheet').then((m) => ({ default: m.MagpiePluginSheet })),
);
const LazyMagpiePluginLifecycleCard = lazy(() =>
  import('./MagpiePluginLifecycleCard').then((m) => ({ default: m.MagpiePluginLifecycleCard })),
);
const LazyDovetPluginSheet = lazy(() =>
  import('../components/DovetPluginSheet').then((m) => ({ default: m.DovetPluginSheet })),
);
const LazyMagpieTelemetrySheet = lazy(() =>
  import('../components/MagpieTelemetrySheet').then((m) => ({ default: m.MagpieTelemetrySheet })),
);
const LazyMagpieStage = lazy(() =>
  preloadMagpieStage().then((m) => ({ default: m.MagpieStage })),
);
const LazyDovetStage = lazy(() =>
  preloadDovetStage().then((m) => ({ default: m.DovetStage })),
);

function getMagpieUsageBadge(
  magpiePlugin: MagpiePluginStore,
  isEn: boolean,
  m?: BuiltinPluginMessages,
): { value: string; tone: 'ok' | 'warn' | 'muted' } {
  if (!magpiePlugin.config?.enabled) {
    return { value: isEn ? 'Off' : '未启用', tone: 'muted' };
  }
  const health = deriveMagpieHealthStatus(magpiePlugin);
  switch (health) {
    case 'disabled':
      return { value: isEn ? 'Off' : '未启用', tone: 'muted' };
    case 'unconfigured':
      return { value: m?.mpUnconfiguredStatus ?? (isEn ? 'Unconfigured' : '未配置'), tone: 'warn' };
    case 'sync_failed':
      return { value: m?.mpSyncFailed ?? (isEn ? 'Sync failed' : '同步失败'), tone: 'warn' };
    case 'stale':
      return { value: m?.mpStaleData ?? (isEn ? 'Stale data' : '数据已过期'), tone: 'warn' };
    case 'degraded':
      return { value: m?.mpDegradedStatus ?? (isEn ? 'Degraded' : '部分降级'), tone: 'warn' };
    case 'connected':
      return { value: isEn ? 'Connected' : '已接入', tone: 'ok' };
    case 'pending':
      return { value: isEn ? 'Pending' : '待同步', tone: 'muted' };
  }
}

export function createMagpiePluginEntry(params: {
  magpiePlugin: MagpiePluginStore;
  available: boolean;
  store?: OsmatProductStore;
  messages?: BuiltinPluginMessages;
}): HostPluginEntry {
  const { magpiePlugin, available, store, messages } = params;
  const lifecycle = magpiePlugin.lifecycle ?? null;
  const isLifecycleNotInstalled = lifecycle?.state === 'not_installed';
  const installed = available && !isLifecycleNotInstalled;
  const enabled = installed && Boolean(magpiePlugin.config?.enabled);
  const healthyDot = enabled && deriveMagpieHealthStatus(magpiePlugin) === 'connected';

  return {
    id: 'magpie',
    configLoaded: Boolean(magpiePlugin.configLoaded || lifecycle !== null),
    icon: <IconSpark size={15} />,
    keywords: ['magpie', 'quota', '配额', '账本', '云端网关'],
    manifest: {
      id: 'magpie',
      name: 'Magpie Cloud Gateway',
      version: '1.0.0',
      category: 'gateway',
      installed,
      enabled,
      status: enabled ? (healthyDot ? 'ready' : 'degraded') : 'disabled',
      endpoint: magpiePlugin.config?.effectiveBaseUrl || undefined,
      description: 'Read-only quotas, usage ledger, route tracing and cloud MCP',
      capabilities: ['telemetry', 'usage-ledger', 'cloud-mcp', 'stage'],
      redlineNote: 'Strictly read-only data plane; never touches :3430 control plane.',
      uiSlots: [
        {
          slot: 'settings',
          label: 'Magpie 云端网关插件',
          labelEn: 'Magpie Cloud Gateway',
          description: '只读查询配额、用量账本、路由追踪与云端 MCP',
          descriptionEn: 'Read-only quotas, usage ledger, route tracing and cloud MCP',
          requiresEnabled: false,
          order: 10,
        },
        {
          slot: 'usage',
          label: 'Magpie 配额与用量账本',
          labelEn: 'Magpie Quotas & Ledger',
          description: '查看 Magpie 云端网关配额余量、通道健康与每日调用账本',
          descriptionEn: 'Upstream gateway remaining quota, route latency & daily ledger',
          requiresEnabled: false,
          order: 10,
        },
        {
          slot: 'header',
          label: 'Magpie 控制台',
          labelEn: 'Magpie Gateway',
          requiresEnabled: true,
          order: 20,
        },
        {
          slot: 'stage',
          label: 'Magpie 控制台',
          labelEn: 'Magpie Gateway',
          requiresEnabled: true,
          order: 20,
        },
      ],
    },
    settings: {
      title: 'Magpie 云端网关插件',
      titleEn: 'Magpie Cloud Gateway',
      detail: '只读查询配额、用量账本、路由追踪与云端 MCP',
      detailEn: 'Read-only quotas, usage ledger, route tracing and cloud MCP',
      sectionTitle: 'Magpie 云端网关插件',
      sectionTitleEn: 'Magpie Cloud Gateway Plugin',
      showWhenNotInstalled: isLifecycleNotInstalled,
      badge: (isEn) =>
        isLifecycleNotInstalled
          ? { value: isEn ? 'Not installed' : '未安装', tone: 'muted' }
          : {
              value: enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
              tone: enabled ? 'ok' : 'muted',
            },
      renderCustom: ({ onToast, onNavigateSubView }) => (
        <div className="mp-settings-stack">
          <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 112 }} />}>
            <LazyMagpiePluginLifecycleCard magpiePlugin={magpiePlugin} onToast={onToast} />
          </Suspense>
          {installed ? (
            <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 320 }} />}>
              <LazyMagpiePluginSheet
                open
                inline
                onClose={() => {}}
                magpiePlugin={magpiePlugin}
                onToast={onToast}
                onOpenTelemetry={() => onNavigateSubView('magpie-telemetry')}
              />
            </Suspense>
          ) : null}
        </div>
      ),
      subViews: [
        {
          id: 'magpie-telemetry',
          parentId: 'magpie',
          title: 'Magpie 配额与用量看板',
          titleEn: 'Magpie Quotas & Usage',
          sectionTitle: 'Magpie 云端只读遥测',
          sectionTitleEn: 'Magpie Cloud Telemetry',
          render: ({ onNavigateSubView }) => (
            <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 240 }} />}>
              <LazyMagpieTelemetrySheet
                inline
                magpiePlugin={magpiePlugin}
                onOpenSettings={() => onNavigateSubView('magpie')}
              />
            </Suspense>
          ),
        },
      ],
    },
    usage: {
      title: 'Magpie 配额与用量账本',
      titleEn: 'Magpie Quotas & Ledger',
      detail: '查看 Magpie 云端网关配额余量、通道健康与每日调用账本',
      detailEn: 'Upstream gateway remaining quota, route latency & daily ledger',
      sectionTitle: 'Magpie 云端只读遥测',
      sectionTitleEn: 'Magpie Cloud Telemetry',
      badge: (isEn) => getMagpieUsageBadge(magpiePlugin, isEn, messages),
      render: ({ isEn, onOpenPluginConfig }) =>
        !enabled ? (
          <SettingsSection title={isEn ? 'Magpie Plugin Disabled' : 'Magpie 插件未启用'}>
            <div className="settings-inline-pad settings-inline-form">
              <p className="muted-text" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
                {messages?.mpEnableInSettingsHint ??
                  (isEn
                    ? 'Enable the Magpie plugin in Settings to view cloud quotas and ledger.'
                    : '请在设置中启用 Magpie 插件以查看云端配额与用量账本。')}
              </p>
              <div className="settings-inline-actions" style={{ justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  onClick={() => onOpenPluginConfig('magpie')}
                >
                  {isEn ? 'Configure Magpie' : '前往配置 Magpie'}
                </button>
              </div>
            </div>
          </SettingsSection>
        ) : (
          <SettingsSection title={isEn ? 'Magpie Cloud Telemetry' : 'Magpie 云端只读遥测'}>
            <div className="settings-inline-pad">
              <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} />}>
                <LazyMagpieTelemetrySheet
                  inline
                  magpiePlugin={magpiePlugin}
                  onOpenSettings={() => onOpenPluginConfig('magpie')}
                />
              </Suspense>
            </div>
          </SettingsSection>
        ),
    },
    header: {
      ariaLabel: '打开 Magpie 控制台',
      ariaLabelEn: 'Open Magpie Console',
      title: 'Magpie 网关控制台',
      titleEn: 'Magpie Gateway Console',
      stageTitle: 'Magpie 控制台',
      stageTitleEn: 'Magpie Gateway',
      icon: <IconMagpie size={17} />,
      statusDot: healthyDot ? 'ok' : null,
      preload: preloadMagpieStage,
    },
    stage: {
      loadingLabel: '正在加载 Magpie 控制台…',
      loadingLabelEn: 'Loading Magpie Gateway…',
      preload: preloadMagpieStage,
      render: ({ visible, onBackToChat, onScroll }) =>
        store ? (
          <LazyMagpieStage
            store={store}
            magpiePlugin={magpiePlugin}
            visible={visible}
            onBackToChat={onBackToChat}
            onScroll={onScroll}
          />
        ) : null,
    },
  };
}

export function createDovetPluginEntry(params: {
  dovetPlugin: DovetPluginStore;
  available: boolean;
  store?: OsmatProductStore;
}): HostPluginEntry {
  const { dovetPlugin, available, store } = params;
  const enabled = Boolean(dovetPlugin.config?.enabled);

  return {
    id: 'dovet',
    configLoaded: Boolean(dovetPlugin.configLoaded),
    icon: <IconDovet size={15} />,
    keywords: ['dovet', '跨端互传', 'transfer', 'relay'],
    manifest: {
      id: 'dovet',
      name: 'Dovet Cross-Device Relay',
      version: '2.0.0',
      category: 'artifact-bridge',
      installed: available,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      endpoint: dovetPlugin.config?.effectiveServerUrl || undefined,
      description: 'Transfer finished deliverables and media between phone and PC',
      capabilities: ['artifact-transfer', 'cross-device-relay', 'stage'],
      uiSlots: [
        {
          slot: 'settings',
          label: 'Dovet 跨端互传插件',
          labelEn: 'Dovet Cross-Device Relay',
          description: '跨设备收发最终成品文件、截图与手机分享素材',
          descriptionEn: 'Transfer finished deliverables and media between phone and PC',
          requiresEnabled: false,
          order: 20,
        },
        {
          slot: 'header',
          label: 'Dovet 跨端互传',
          labelEn: 'Dovet Transfer',
          shortcutHint: 'Alt+3',
          requiresEnabled: true,
          order: 10,
        },
        {
          slot: 'stage',
          label: 'Dovet 跨端互传',
          labelEn: 'Dovet Transfer',
          requiresEnabled: true,
          order: 10,
        },
      ],
    },
    settings: {
      title: 'Dovet 跨端互传插件',
      titleEn: 'Dovet Cross-Device Relay',
      detail: '跨设备收发最终成品文件、截图与手机分享素材',
      detailEn: 'Transfer finished deliverables and media between phone and PC',
      sectionTitle: 'Dovet 跨端互传插件',
      sectionTitleEn: 'Dovet Cross-Device Transfer',
      badge: (isEn) => ({
        value: enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
        tone: enabled ? 'ok' : 'muted',
      }),
      renderCustom: ({ onToast, onOpenStage, onCloseSettings }) => (
        <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 320 }} />}>
          <LazyDovetPluginSheet
            open
            inline
            onClose={() => {}}
            dovetPlugin={dovetPlugin}
            onToast={onToast}
            onOpenDovetStage={() => {
              onCloseSettings();
              onOpenStage('dovet');
            }}
          />
        </Suspense>
      ),
    },
    header: {
      ariaLabel: '打开 Dovet 跨端互传',
      ariaLabelEn: 'Open Dovet Transfer',
      title: 'Dovet 跨端互传 (Alt+3)',
      titleEn: 'Dovet Transfer (Alt+3)',
      stageTitle: 'Dovet 跨端互传',
      stageTitleEn: 'Dovet Transfer',
      icon: <IconDovet size={16} />,
      statusDot: dovetPlugin.totalUnread > 0 ? 'urgent' : null,
      preload: preloadDovetStage,
    },
    stage: {
      loadingLabel: '正在加载 Dovet 跨端互传…',
      loadingLabelEn: 'Loading Dovet Transfer…',
      preload: preloadDovetStage,
      render: ({ isMobile, onOpenSettings, onBringToChat }) =>
        store ? (
          <LazyDovetStage
            key={dovetPlugin.serviceRevision}
            store={store}
            dovetPlugin={dovetPlugin}
            isMobile={isMobile}
            onOpenSettings={onOpenSettings}
            onBringToChat={onBringToChat}
          />
        ) : null,
    },
  };
}

export function createBuiltinHostPluginRegistry(params: {
  connectionMode: string;
  store?: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  magpieAvailable?: boolean;
  dovetAvailable?: boolean;
  messages?: BuiltinPluginMessages;
  extraEntries?: ReadonlyArray<HostPluginEntry>;
}): HostPluginRegistry {
  const {
    connectionMode,
    store,
    magpiePlugin,
    dovetPlugin,
    magpieAvailable,
    dovetAvailable,
    messages,
    extraEntries = [],
  } = params;

  const fallbackAvailability = resolveOptionalPluginAvailability({
    connectionMode,
    magpiePlugin,
    dovetPlugin,
  });

  const entries: HostPluginEntry[] = [];
  if (magpiePlugin) {
    entries.push(
      createMagpiePluginEntry({
        magpiePlugin,
        available: magpieAvailable ?? fallbackAvailability.magpieAvailable,
        store,
        messages,
      }),
    );
  }
  if (dovetPlugin) {
    entries.push(
      createDovetPluginEntry({
        dovetPlugin,
        available: dovetAvailable ?? fallbackAvailability.dovetAvailable,
        store,
      }),
    );
  }
  for (const extra of extraEntries) {
    entries.push(extra);
  }
  return createHostPluginRegistry(entries);
}
