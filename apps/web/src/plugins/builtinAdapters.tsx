/**
 * Built-in Magpie and Dovet host plugin registry adapters (`plugins/builtinAdapters.tsx`).
 * Wraps `MagpiePluginStore` and `DovetPluginStore` without altering their local/remote store
 * contracts, and lazy-loads plugin sheets + stylesheets on demand behind `Suspense` skeletons.
 * Author: Tanner
 */
import { Suspense, lazy, useMemo, type ReactNode } from 'react';
import { getMessages } from '../i18n/messages';
import { deriveMagpieHealthStatus } from '../lib/magpieStageHelpers';
import { resolveOptionalPluginAvailability } from '../state/pluginAvailability';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import { preloadDovetStage, preloadMagpieStage } from '../utils/viewPreloader';
import {
  IconDovet,
  IconMagpie,
  IconPlug,
  IconPlugins,
  IconSpark,
} from '../components/Icons';
import { SettingsSection } from '../components/Primitives';
import {
  createHostPluginRegistry,
  type HostPluginBadge,
  type HostPluginEntry,
  type HostPluginRegistry,
} from './registry';

const LazyMagpiePluginSheet = lazy(() =>
  import('../components/MagpiePluginSheet').then((m) => ({ default: m.MagpiePluginSheet })),
);
const LazyMagpieTelemetrySheet = lazy(() =>
  import('../components/MagpieTelemetrySheet').then((m) => ({ default: m.MagpieTelemetrySheet })),
);
const LazyDovetPluginSheet = lazy(() =>
  import('../components/DovetPluginSheet').then((m) => ({ default: m.DovetPluginSheet })),
);
const LazyMagpieStage = lazy(() =>
  preloadMagpieStage().then((m) => ({ default: m.MagpieStage })),
);
const LazyDovetStage = lazy(() =>
  preloadDovetStage().then((m) => ({ default: m.DovetStage })),
);

const SHEET_SKELETON_HEIGHT = 320;
const TELEMETRY_SKELETON_HEIGHT = 240;

export function resolvePluginIcon(iconKey?: string, size = 15): ReactNode {
  switch (iconKey) {
    case 'dovet':
      return <IconDovet size={size} />;
    case 'magpie':
      return <IconMagpie size={size} />;
    case 'spark':
      return <IconSpark size={size} />;
    case 'plug':
      return <IconPlug size={size} />;
    default:
      return <IconPlugins size={size} />;
  }
}

function getMagpieUsageBadge(magpiePlugin: MagpiePluginStore, isEn: boolean): HostPluginBadge {
  if (!magpiePlugin.config?.enabled) {
    return { value: isEn ? 'Off' : '未启用', badgeTone: 'muted' };
  }
  const health = deriveMagpieHealthStatus(magpiePlugin);
  switch (health) {
    case 'disabled':
      return { value: isEn ? 'Off' : '未启用', badgeTone: 'muted' };
    case 'unconfigured':
      return { value: isEn ? 'Unconfigured' : '未配置', badgeTone: 'warn' };
    case 'sync_failed':
      return { value: isEn ? 'Sync Failed' : '同步失败', badgeTone: 'warn' };
    case 'stale':
      return { value: isEn ? 'Stale' : '数据过期', badgeTone: 'warn' };
    case 'degraded':
      return { value: isEn ? 'Degraded' : '部分降级', badgeTone: 'warn' };
    case 'connected':
      return { value: isEn ? 'Connected' : '已接入', badgeTone: 'ok' };
    case 'pending':
      return { value: isEn ? 'Pending' : '待同步', badgeTone: 'muted' };
  }
}

export function createMagpieHostPluginEntry(
  magpiePlugin: MagpiePluginStore,
  installed = true,
): HostPluginEntry {
  const enabled = Boolean(magpiePlugin.config?.enabled);
  const effectiveBaseUrl = magpiePlugin.config?.effectiveBaseUrl ?? '';
  const status = !enabled
    ? 'disabled'
    : magpiePlugin.dashboardError || magpiePlugin.statuslineError
      ? 'degraded'
      : effectiveBaseUrl
        ? 'ready'
        : 'disconnected';

  return {
    manifest: {
      id: 'magpie',
      name: 'Magpie Cloud Gateway',
      version: '2.5.6',
      category: 'gateway',
      installed,
      enabled,
      status,
      endpoint: effectiveBaseUrl || undefined,
      description: 'Read-only quotas, usage ledger, route tracing and cloud MCP',
      capabilities: ['gateway-telemetry', 'quota-ledger', 'cloud-mcp', 'stage-view'],
      redlineNote: 'Read-only data plane (:3425 only); never touches :3430 control plane.',
      uiSlots: [
        {
          slot: 'settings',
          title: 'Magpie 云端网关插件',
          titleEn: 'Magpie Cloud Gateway',
          detail: '只读查询配额、用量账本、路由追踪与云端 MCP',
          detailEn: 'Read-only quotas, usage ledger, route tracing and cloud MCP',
          icon: 'spark',
          order: 10,
          subViewId: 'magpie',
        },
        {
          slot: 'usage',
          title: 'Magpie 配额与用量账本',
          titleEn: 'Magpie Quotas & Ledger',
          detail: '查看 Magpie 云端网关配额余量、通道健康与每日调用账本',
          detailEn: 'Upstream gateway remaining quota, route latency & daily ledger',
          icon: 'spark',
          order: 10,
          requiredCapability: 'quota-ledger',
          subViewId: 'magpie',
        },
        {
          slot: 'header',
          title: 'Magpie 网关控制台',
          titleEn: 'Magpie Gateway Console',
          detail: '打开 Magpie 控制台',
          detailEn: 'Open Magpie Console',
          icon: 'magpie',
          order: 20,
          requiredCapability: 'stage-view',
          stageId: 'magpie',
        },
        {
          slot: 'stage',
          title: 'Magpie 控制台',
          titleEn: 'Magpie Gateway',
          icon: 'magpie',
          order: 20,
          requiredCapability: 'stage-view',
          stageId: 'magpie',
        },
      ],
    },
    configLoaded: magpiePlugin.configLoaded,
    settingsSubViewIds: ['magpie-telemetry'],
    getSettingsBadge: (isEn) => ({
      value: enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
      badgeTone: enabled ? 'ok' : 'muted',
    }),
    getUsageBadge: (isEn) => getMagpieUsageBadge(magpiePlugin, isEn),
    getHeaderIndicator: () =>
      magpiePlugin.config && deriveMagpieHealthStatus(magpiePlugin) === 'connected'
        ? { show: true, urgent: false }
        : null,
    preloadStage: preloadMagpieStage,
    stageLoadingLabel: (isEn) => getMessages(isEn ? 'en' : 'zh').lazyLoadingMagpie,
    stageTitle: (isEn) => (isEn ? 'Magpie Gateway' : 'Magpie 控制台'),
    renderSettings: (ctx) => (
      <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: SHEET_SKELETON_HEIGHT }} aria-busy="true" />}>
        <LazyMagpiePluginSheet
          open
          inline
          onClose={() => {}}
          magpiePlugin={magpiePlugin}
          onToast={ctx.onToast}
          onOpenTelemetry={() => ctx.onNavigateSubView('magpie-telemetry')}
        />
      </Suspense>
    ),
    renderSettingsSubView: (subViewId, ctx) => {
      if (subViewId !== 'magpie-telemetry') return null;
      const isEn = ctx.locale === 'en';
      return {
        title: isEn ? 'Magpie Quotas & Usage' : 'Magpie 配额与用量看板',
        backLabel: isEn ? 'Back to Magpie Plugin' : '返回 Magpie 插件',
        backSubView: 'magpie',
        sectionTitle: isEn ? 'Magpie Cloud Telemetry' : 'Magpie 云端只读遥测',
        content: (
          <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: TELEMETRY_SKELETON_HEIGHT }} aria-busy="true" />}>
            <LazyMagpieTelemetrySheet
              inline
              magpiePlugin={magpiePlugin}
              onOpenSettings={() => ctx.onNavigateSubView('magpie')}
            />
          </Suspense>
        ),
      };
    },
    renderUsage: (ctx) => {
      const isEn = ctx.locale === 'en';
      if (!magpiePlugin.config?.enabled) {
        return (
          <SettingsSection title={isEn ? 'Magpie Plugin Disabled' : 'Magpie 插件未启用'}>
            <div className="settings-inline-pad settings-inline-form">
              <p className="muted-text" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
                {isEn
                  ? 'Enable the Magpie plugin in Gateway Settings and test the connection to view live quotas and usage ledger here.'
                  : '请先在「网关配置」开启 Magpie 插件并测试连通性，随后即可在此实时查看额度与账本。'}
              </p>
              <div className="settings-inline-actions" style={{ justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  onClick={() => ctx.onOpenPluginConfig('magpie')}
                >
                  {isEn ? 'Configure Magpie' : '前往配置 Magpie'}
                </button>
              </div>
            </div>
          </SettingsSection>
        );
      }
      return (
        <SettingsSection title={isEn ? 'Magpie Cloud Telemetry' : 'Magpie 云端只读遥测'}>
          <div className="settings-inline-pad">
            <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} aria-busy="true" />}>
              <LazyMagpieTelemetrySheet
                inline
                magpiePlugin={magpiePlugin}
                onOpenSettings={() => ctx.onOpenPluginConfig('magpie')}
              />
            </Suspense>
          </div>
        </SettingsSection>
      );
    },
    renderStage: (ctx) => (
      <LazyMagpieStage
        store={ctx.store}
        magpiePlugin={magpiePlugin}
        visible={ctx.visible}
        onBackToChat={ctx.onBack}
        onScroll={ctx.onScroll}
      />
    ),
  };
}

export function createDovetHostPluginEntry(
  dovetPlugin: DovetPluginStore,
  installed = true,
): HostPluginEntry {
  const enabled = Boolean(dovetPlugin.config?.enabled);
  const effectiveServerUrl = dovetPlugin.config?.effectiveServerUrl ?? '';
  const status = !enabled
    ? 'disabled'
    : effectiveServerUrl
      ? 'ready'
      : 'disconnected';

  return {
    manifest: {
      id: 'dovet',
      name: 'Dovet Cross-Device Transfer',
      version: '2.5.4',
      category: 'artifact-bridge',
      installed,
      enabled,
      status,
      endpoint: effectiveServerUrl || undefined,
      description: 'Transfer finished deliverables and media between phone and PC',
      capabilities: ['cross-device-relay', 'file-delivery', 'stage-view'],
      uiSlots: [
        {
          slot: 'settings',
          title: 'Dovet 跨端互传插件',
          titleEn: 'Dovet Cross-Device Relay',
          detail: '跨设备收发最终成品文件、截图与手机分享素材',
          detailEn: 'Transfer finished deliverables and media between phone and PC',
          icon: 'dovet',
          order: 20,
          subViewId: 'dovet',
        },
        {
          slot: 'header',
          title: 'Dovet 跨端互传 (Alt+3)',
          titleEn: 'Dovet Transfer (Alt+3)',
          detail: '打开 Dovet 跨端互传',
          detailEn: 'Open Dovet Transfer',
          icon: 'dovet',
          order: 10,
          requiredCapability: 'stage-view',
          stageId: 'dovet',
          shortcutHint: 'Alt+3',
        },
        {
          slot: 'stage',
          title: 'Dovet 跨端互传',
          titleEn: 'Dovet Transfer',
          icon: 'dovet',
          order: 10,
          requiredCapability: 'stage-view',
          stageId: 'dovet',
        },
      ],
    },
    configLoaded: dovetPlugin.configLoaded,
    stageKey: dovetPlugin.serviceRevision,
    getSettingsBadge: (isEn) => ({
      value: enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
      badgeTone: enabled ? 'ok' : 'muted',
    }),
    getHeaderIndicator: () =>
      dovetPlugin.totalUnread > 0 ? { show: true, urgent: true } : null,
    preloadStage: preloadDovetStage,
    stageLoadingLabel: (isEn) => getMessages(isEn ? 'en' : 'zh').lazyLoadingDovet,
    stageTitle: (isEn) => (isEn ? 'Dovet Transfer' : 'Dovet 跨端互传'),
    renderSettings: (ctx) => (
      <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: SHEET_SKELETON_HEIGHT }} aria-busy="true" />}>
        <LazyDovetPluginSheet
          open
          inline
          onClose={() => {}}
          dovetPlugin={dovetPlugin}
          onToast={ctx.onToast}
          onOpenDovetStage={() => {
            ctx.onCloseSettings();
            ctx.onOpenStage?.('dovet');
          }}
        />
      </Suspense>
    ),
    renderStage: (ctx) => (
      <LazyDovetStage
        key={dovetPlugin.serviceRevision}
        store={ctx.store}
        dovetPlugin={dovetPlugin}
        isMobile={ctx.isMobile}
        onOpenSettings={ctx.onOpenSettings}
        onBringToChat={ctx.onBringToChat ?? (() => {})}
      />
    ),
  };
}

export function useBuiltinPluginRegistry(params: {
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  connectionMode?: string;
  magpieAvailable?: boolean;
  dovetAvailable?: boolean;
  extraEntries?: readonly HostPluginEntry[];
}): HostPluginRegistry {
  const { magpiePlugin, dovetPlugin, connectionMode, magpieAvailable, dovetAvailable, extraEntries } = params;
  return useMemo(() => {
    const availability = connectionMode
      ? resolveOptionalPluginAvailability({ connectionMode, magpiePlugin, dovetPlugin })
      : null;
    const entries: HostPluginEntry[] = [];
    if (magpiePlugin) {
      entries.push(
        createMagpieHostPluginEntry(magpiePlugin, magpieAvailable ?? availability?.magpieAvailable ?? true),
      );
    }
    if (dovetPlugin) {
      entries.push(
        createDovetHostPluginEntry(dovetPlugin, dovetAvailable ?? availability?.dovetAvailable ?? true),
      );
    }
    if (extraEntries) entries.push(...extraEntries);
    return createHostPluginRegistry(entries);
  }, [magpiePlugin, dovetPlugin, connectionMode, magpieAvailable, dovetAvailable, extraEntries]);
}

export function useResolvedPluginRegistry(params: {
  pluginRegistry?: HostPluginRegistry;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  connectionMode?: string;
  magpieAvailable?: boolean;
  dovetAvailable?: boolean;
}): HostPluginRegistry {
  const fallbackRegistry = useBuiltinPluginRegistry({
    magpiePlugin: params.pluginRegistry ? undefined : params.magpiePlugin,
    dovetPlugin: params.pluginRegistry ? undefined : params.dovetPlugin,
    connectionMode: params.pluginRegistry ? undefined : params.connectionMode,
    magpieAvailable: params.pluginRegistry ? undefined : params.magpieAvailable,
    dovetAvailable: params.pluginRegistry ? undefined : params.dovetAvailable,
  });
  return params.pluginRegistry ?? fallbackRegistry;
}
