/**
 * Host-owned Web Plugin UI Registry (`apps/web/src/plugins/registry.ts`).
 * Stores typed plugin entries, resolves active UI slots by capability and enabled state,
 * and supports synthetic declarative plugin fixtures without executing third-party code.
 * Author: Tanner
 */
import type { ReactNode } from 'react';
import type {
  OsmatPluginManifest,
  PluginSettingsValues,
  PluginUiSlotDescriptor,
  PluginUiSlotKind,
} from '@osmat/protocol';

export interface HostPluginBadge {
  value: string;
  tone?: 'ok' | 'warn' | 'muted';
}

export interface HostPluginSettingsRenderContext {
  isEn: boolean;
  onToast: (message: string) => void;
  onNavigateSubView: (subView: string) => void;
  onOpenStage: (stageId: string) => void;
  onCloseSettings: () => void;
}

export interface HostPluginSettingsSubView {
  id: string;
  parentId?: string;
  title: string;
  titleEn?: string;
  sectionTitle?: string;
  sectionTitleEn?: string;
  requiresEnabled?: boolean;
  render: (ctx: HostPluginSettingsRenderContext) => ReactNode;
}

export interface HostPluginSettingsSlot {
  title?: string;
  titleEn?: string;
  detail?: string;
  detailEn?: string;
  sectionTitle?: string;
  sectionTitleEn?: string;
  badge?: (isEn: boolean) => HostPluginBadge;
  showWhenNotInstalled?: boolean;
  renderCustom?: (ctx: HostPluginSettingsRenderContext) => ReactNode;
  subViews?: ReadonlyArray<HostPluginSettingsSubView>;
  values?: PluginSettingsValues;
  savedSecrets?: ReadonlyArray<string>;
  onSaveValues?: (next: PluginSettingsValues, clearedSecrets: readonly string[]) => Promise<boolean> | boolean;
  saving?: boolean;
}

export interface HostPluginUsageRenderContext {
  isEn: boolean;
  onOpenPluginConfig: (pluginId: string) => void;
}

export interface HostPluginUsageSlot {
  title?: string;
  titleEn?: string;
  detail?: string;
  detailEn?: string;
  sectionTitle?: string;
  sectionTitleEn?: string;
  badge?: (isEn: boolean) => HostPluginBadge;
  render: (ctx: HostPluginUsageRenderContext) => ReactNode;
}

export interface HostPluginHeaderSlot {
  ariaLabel: string;
  ariaLabelEn?: string;
  title: string;
  titleEn?: string;
  stageTitle: string;
  stageTitleEn?: string;
  documentTitle?: string;
  documentTitleEn?: string;
  icon?: ReactNode;
  statusDot?: 'ok' | 'urgent' | null;
  preload?: () => unknown;
}

export interface HostPluginStageRenderContext {
  isEn: boolean;
  visible: boolean;
  isMobile: boolean;
  onBackToChat: () => boolean;
  onOpenSettings: () => void;
  onBringToChat: (label: string, text: string) => void;
  onScroll: (event: React.UIEvent<HTMLDivElement>) => void;
}

export interface HostPluginStageSlot {
  loadingLabel?: string;
  loadingLabelEn?: string;
  preload?: () => unknown;
  render: (ctx: HostPluginStageRenderContext) => ReactNode;
}

export interface HostPluginEntry {
  id: string;
  manifest: OsmatPluginManifest;
  configLoaded?: boolean;
  icon?: ReactNode;
  keywords?: ReadonlyArray<string>;
  settings?: HostPluginSettingsSlot;
  usage?: HostPluginUsageSlot;
  header?: HostPluginHeaderSlot;
  stage?: HostPluginStageSlot;
}

export interface HostPluginStageStateSnapshot {
  enabled: boolean;
  configLoaded: boolean;
}

export interface ResolveSlotsOptions {
  includeDisabled?: boolean;
  requiredCapability?: string;
}

export interface ResolvedPluginSettingsSubView {
  plugin: HostPluginEntry;
  subView?: HostPluginSettingsSubView;
  parentId: string;
}

export interface HostPluginRegistry {
  register: (entry: HostPluginEntry) => () => void;
  unregister: (pluginId: string) => void;
  get: (pluginId: string) => HostPluginEntry | undefined;
  list: () => HostPluginEntry[];
  listInstalled: () => HostPluginEntry[];
  listEnabled: () => HostPluginEntry[];
  resolveSlots: (slot: PluginUiSlotKind, opts?: ResolveSlotsOptions) => HostPluginEntry[];
  findSettingsSubView: (subViewId: string) => ResolvedPluginSettingsSubView | null;
  isPluginEnabled: (pluginId: string) => boolean;
  isStagePlugin: (stageId: string) => boolean;
  getStageStateSnapshot: () => Record<string, HostPluginStageStateSnapshot>;
  resolveStageDocumentTitle: (stageId: string, locale: 'zh' | 'en') => string | undefined;
}

function getSlotDescriptor(
  entry: HostPluginEntry,
  slot: PluginUiSlotKind,
): PluginUiSlotDescriptor | undefined {
  return entry.manifest.uiSlots?.find((item) => item.slot === slot);
}

function hasSlotSupport(entry: HostPluginEntry, slot: PluginUiSlotKind): boolean {
  const descriptor = getSlotDescriptor(entry, slot);
  if (slot === 'settings') {
    return Boolean(entry.settings || entry.manifest.settingsFields?.length || descriptor);
  }
  if (slot === 'usage') return Boolean(entry.usage);
  if (slot === 'header') return Boolean(entry.header);
  if (slot === 'stage') return Boolean(entry.stage);
  return false;
}

function isSlotAllowedWhenDisabled(entry: HostPluginEntry, slot: PluginUiSlotKind): boolean {
  const descriptor = getSlotDescriptor(entry, slot);
  if (typeof descriptor?.requiresEnabled === 'boolean') {
    return !descriptor.requiresEnabled;
  }
  return slot === 'settings' || slot === 'usage';
}

export function isHostPluginInstalled(entry: HostPluginEntry): boolean {
  return entry.manifest.installed !== false;
}

export function createHostPluginRegistry(
  initialEntries: ReadonlyArray<HostPluginEntry> = [],
): HostPluginRegistry {
  const entries = new Map<string, HostPluginEntry>();
  for (const entry of initialEntries) {
    entries.set(entry.id, entry);
  }

  const register = (entry: HostPluginEntry): (() => void) => {
    entries.set(entry.id, entry);
    return () => {
      if (entries.get(entry.id) === entry) {
        entries.delete(entry.id);
      }
    };
  };

  const unregister = (pluginId: string): void => {
    entries.delete(pluginId);
  };

  const get = (pluginId: string): HostPluginEntry | undefined => entries.get(pluginId);

  const list = (): HostPluginEntry[] => Array.from(entries.values());

  const listInstalled = (): HostPluginEntry[] => list().filter(isHostPluginInstalled);

  const listEnabled = (): HostPluginEntry[] =>
    listInstalled().filter((entry) => entry.manifest.enabled);

  const resolveSlots = (
    slot: PluginUiSlotKind,
    opts?: ResolveSlotsOptions,
  ): HostPluginEntry[] => {
    const includeDisabled = opts?.includeDisabled ?? false;
    const requiredCapability = opts?.requiredCapability;
    const candidates =
      slot === 'settings'
        ? list().filter((entry) => isHostPluginInstalled(entry) || entry.settings?.showWhenNotInstalled === true)
        : listInstalled();
    return candidates
      .filter((entry) => {
        if (!hasSlotSupport(entry, slot)) return false;
        if (requiredCapability && !entry.manifest.capabilities.includes(requiredCapability)) {
          return false;
        }
        if (!entry.manifest.enabled && !includeDisabled && !isSlotAllowedWhenDisabled(entry, slot)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const orderA = getSlotDescriptor(a, slot)?.order ?? 100;
        const orderB = getSlotDescriptor(b, slot)?.order ?? 100;
        return orderA - orderB;
      });
  };

  const findSettingsSubView = (subViewId: string): ResolvedPluginSettingsSubView | null => {
    for (const plugin of resolveSlots('settings', { includeDisabled: true })) {
      if (plugin.id === subViewId) {
        return { plugin, parentId: 'root' };
      }
      const nested = plugin.settings?.subViews?.find((sv) => sv.id === subViewId);
      if (nested) {
        return { plugin, subView: nested, parentId: nested.parentId ?? plugin.id };
      }
    }
    return null;
  };

  const isPluginEnabled = (pluginId: string): boolean => {
    const entry = entries.get(pluginId);
    return Boolean(entry && isHostPluginInstalled(entry) && entry.manifest.enabled);
  };

  const isStagePlugin = (stageId: string): boolean => {
    if (!stageId || stageId === 'local') return false;
    const entry = entries.get(stageId);
    return Boolean(entry && hasSlotSupport(entry, 'stage'));
  };

  const getStageStateSnapshot = (): Record<string, HostPluginStageStateSnapshot> => {
    const snapshot: Record<string, HostPluginStageStateSnapshot> = {};
    for (const entry of list()) {
      if (!hasSlotSupport(entry, 'stage')) continue;
      snapshot[entry.id] = {
        enabled: isHostPluginInstalled(entry) && entry.manifest.enabled,
        configLoaded: Boolean(entry.configLoaded),
      };
    }
    return snapshot;
  };

  const resolveStageDocumentTitle = (
    stageId: string,
    locale: 'zh' | 'en',
  ): string | undefined => {
    const entry = entries.get(stageId);
    if (!entry?.header) return undefined;
    const isEn = locale === 'en';
    const base = isEn
      ? (entry.header.documentTitleEn ?? entry.header.stageTitleEn ?? entry.header.stageTitle)
      : (entry.header.documentTitle ?? entry.header.stageTitle);
    return `${base} | Osmat`;
  };

  return {
    register,
    unregister,
    get,
    list,
    listInstalled,
    listEnabled,
    resolveSlots,
    findSettingsSubView,
    isPluginEnabled,
    isStagePlugin,
    getStageStateSnapshot,
    resolveStageDocumentTitle,
  };
}
