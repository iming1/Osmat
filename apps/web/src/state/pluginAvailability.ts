/**
 * Explicit optional plugin host compatibility, activation hint persistence,
 * and UI availability helpers (`pluginAvailability.ts`).
 * Keeps pure gating logic cohesive and out of large page components.
 * Author: Tanner
 */

export const OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY = 'osmat.optional-plugins.enabled-hint';

export interface OptionalPluginActivationHint {
  magpie: boolean;
  dovet: boolean;
}

export interface PluginAvailabilityState {
  config?: { enabled?: boolean };
  configLoaded?: boolean;
  installed?: boolean;
  lifecycle?: { installed?: boolean } | null;
}

export interface OptionalPluginAvailabilityInput {
  connectionMode: string;
  magpiePlugin?: PluginAvailabilityState | null;
  dovetPlugin?: PluginAvailabilityState | null;
}

export interface OptionalPluginAvailability {
  hostSupported: boolean;
  magpieAvailable: boolean;
  dovetAvailable: boolean;
}

const DEFAULT_ACTIVATION_HINT: OptionalPluginActivationHint = {
  magpie: false,
  dovet: false,
};

const BASE_PLUGINS_KEYWORDS =
  'plugin 插件 mcp local_mcp mcp.json 本地 runner osmat-runner 跨端 远程操控 手机操控电脑 电脑操控手机 定时任务 schedule cron 自动化 本机电脑状态 cpu 内存 磁盘 硬件 窗口巡检';

export function isOptionalPluginHostSupported(connectionMode: string): boolean {
  return connectionMode !== 'platform-gateway' && connectionMode !== 'browser-local';
}

export function isSettingsPluginTrigger(settingsOpen: boolean, settingsCategory?: string | null): boolean {
  return settingsOpen && (settingsCategory === 'plugins' || settingsCategory === 'usage');
}

export function readOptionalPluginActivationHint(): OptionalPluginActivationHint {
  if (typeof window === 'undefined') return DEFAULT_ACTIVATION_HINT;
  try {
    const storage = window.localStorage;
    if (!storage) return DEFAULT_ACTIVATION_HINT;
    const raw = storage.getItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY);
    if (!raw) return DEFAULT_ACTIVATION_HINT;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_ACTIVATION_HINT;
    }
    const record = parsed as Record<string, unknown>;
    return {
      magpie: record.magpie === true,
      dovet: record.dovet === true,
    };
  } catch {
    return DEFAULT_ACTIVATION_HINT;
  }
}

export function writeOptionalPluginActivationHint(hint: OptionalPluginActivationHint): void {
  if (typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    if (!storage) return;
    const magpie = hint.magpie === true;
    const dovet = hint.dovet === true;
    if (!magpie && !dovet) {
      storage.removeItem(OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY);
      return;
    }
    storage.setItem(
      OPTIONAL_PLUGIN_ACTIVATION_HINT_KEY,
      JSON.stringify({ magpie, dovet }),
    );
  } catch {
    /* ignore storage quota, SecurityError, or private-mode restrictions */
  }
}

export function hasPersistedOptionalPluginHint(
  hint: OptionalPluginActivationHint | null | undefined,
): boolean {
  return hint?.magpie === true || hint?.dovet === true;
}

function isSinglePluginAvailable(
  hostSupported: boolean,
  plugin: PluginAvailabilityState | null | undefined,
): boolean {
  if (!hostSupported || !plugin) return false;
  if (plugin.installed === false || plugin.lifecycle?.installed === false) return false;
  if (plugin.installed === true) return true;
  if (plugin.config?.enabled) return true;
  return plugin.configLoaded !== false;
}

export function resolveOptionalPluginAvailability({
  connectionMode,
  magpiePlugin,
  dovetPlugin,
}: OptionalPluginAvailabilityInput): OptionalPluginAvailability {
  const hostSupported = isOptionalPluginHostSupported(connectionMode);
  return {
    hostSupported,
    magpieAvailable: isSinglePluginAvailable(hostSupported, magpiePlugin),
    dovetAvailable: isSinglePluginAvailable(hostSupported, dovetPlugin),
  };
}

export function buildUsageCategorySummary(isEn: boolean, magpieAvailable: boolean): string {
  if (magpieAvailable) {
    return isEn ? 'Workstations · Magpie · Local' : '工作站 · Magpie · 本机';
  }
  return isEn ? 'Workstations · Local' : '工作站 · 本机';
}

export function buildPluginsCategoryKeywords(availability: {
  magpieAvailable: boolean;
  dovetAvailable: boolean;
}): string {
  const parts = [BASE_PLUGINS_KEYWORDS];
  if (availability.magpieAvailable) parts.push('magpie');
  if (availability.dovetAvailable) parts.push('dovet');
  return parts.join(' ');
}
