/**
 * Host-owned Web plugin UI registry (`plugins/registry.ts`).
 * Stores typed plugin entries, resolves active UI slots by capability and enabled state,
 * and supports synthetic plugin fixtures for tests without modifying host shell components.
 * Author: Tanner
 */
import { createContext, createElement, useContext, type ReactNode, type UIEvent } from 'react';
import type {
  OsmatPluginManifest,
  OsmatPluginSettingsValues,
  OsmatPluginUiSlotDescriptor,
  OsmatPluginUiSlotKind,
} from '@osmat/protocol';
import type { OsmatProductStore } from '../types/product';
import type { PluginStageResetState } from '../utils/pluginStageGuard';

export interface HostPluginBadge {
  value: string;
  badgeTone: 'ok' | 'warn' | 'muted';
}

export interface HostPluginHeaderIndicator {
  show: boolean;
  urgent?: boolean;
}

export interface HostPluginSettingsContext {
  locale: 'zh' | 'en';
  onToast: (message: string) => void;
  onNavigateSubView: (subView: string) => void;
  onCloseSettings: () => void;
  onOpenStage?: (stageId: string) => void;
}

export interface HostPluginSettingsSubViewResult {
  title: string;
  backLabel: string;
  backSubView: string;
  sectionTitle?: string;
  content: ReactNode;
}

export interface HostPluginUsageContext {
  locale: 'zh' | 'en';
  onOpenPluginConfig: (pluginId: string) => void;
}

export interface HostPluginStageContext {
  store: OsmatProductStore;
  isMobile: boolean;
  visible: boolean;
  onBack: () => void;
  onOpenSettings: () => void;
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
  onBringToChat?: (label: string, text: string) => void;
}

export interface HostPluginEntry {
  manifest: OsmatPluginManifest;
  configLoaded?: boolean;
  stageKey?: string | number;
  getSettingsBadge?: (isEn: boolean) => HostPluginBadge;
  getUsageBadge?: (isEn: boolean) => HostPluginBadge;
  getHeaderIndicator?: () => HostPluginHeaderIndicator | null;
  preloadStage?: () => Promise<unknown>;
  renderSettings?: (ctx: HostPluginSettingsContext) => ReactNode;
  settingsSubViewIds?: readonly string[];
  renderSettingsSubView?: (
    subViewId: string,
    ctx: HostPluginSettingsContext,
  ) => HostPluginSettingsSubViewResult | null;
  renderUsage?: (ctx: HostPluginUsageContext) => ReactNode;
  renderStage?: (ctx: HostPluginStageContext) => ReactNode;
  stageLoadingLabel?: (isEn: boolean) => string;
  stageTitle?: (isEn: boolean) => string;
  settingsValues?: OsmatPluginSettingsValues;
  savingSettings?: boolean;
  onSaveSettings?: (
    next: OsmatPluginSettingsValues,
    clearedSecrets: readonly string[],
  ) => Promise<boolean> | boolean;
}

export interface ResolvedPluginSlot {
  entry: HostPluginEntry;
  descriptor: OsmatPluginUiSlotDescriptor;
}

export interface ResolveSlotsOptions {
  includeDisabled?: boolean;
  capability?: string;
}

export interface ResolvedSettingsSubView {
  entry: HostPluginEntry;
  descriptor?: OsmatPluginUiSlotDescriptor;
  isRootPluginView: boolean;
}

export interface HostPluginRegistry {
  register(entry: HostPluginEntry): () => void;
  unregister(pluginId: string): void;
  clear(): void;
  get(pluginId: string): HostPluginEntry | undefined;
  getAll(): HostPluginEntry[];
  getInstalled(): HostPluginEntry[];
  isEnabled(pluginId: string): boolean;
  resolveSlots(slot: OsmatPluginUiSlotKind, options?: ResolveSlotsOptions): ResolvedPluginSlot[];
  resolveStagePlugin(stageId: string): ResolvedPluginSlot | undefined;
  resolveSettingsSubView(subViewId: string): ResolvedSettingsSubView | undefined;
  resolveUsageSubView(subViewId: string): ResolvedPluginSlot | undefined;
  getStageEnabledMap(): Record<string, boolean>;
  getStageResetStateMap(): Record<string, PluginStageResetState>;
}

export function isPluginInstalled(manifest: OsmatPluginManifest): boolean {
  return manifest.installed !== false;
}

export function resolveSlotText(
  descriptor: Pick<OsmatPluginUiSlotDescriptor, 'title' | 'titleEn' | 'detail' | 'detailEn'>,
  isEn: boolean,
): { title: string; detail?: string } {
  return {
    title: isEn ? (descriptor.titleEn ?? descriptor.title) : descriptor.title,
    detail: isEn ? (descriptor.detailEn ?? descriptor.detail) : descriptor.detail,
  };
}

export function resolvePluginStageTitle(
  registry: HostPluginRegistry,
  stageId: string,
  isEn: boolean,
): string | null {
  if (!stageId || stageId === 'local') return null;
  const activeSlot = registry.resolveStagePlugin(stageId);
  if (!activeSlot) return null;
  return activeSlot.entry.stageTitle?.(isEn) ?? resolveSlotText(activeSlot.descriptor, isEn).title;
}

export function createHostPluginRegistry(
  initialEntries: readonly HostPluginEntry[] = [],
): HostPluginRegistry {
  const entries = new Map<string, HostPluginEntry>();

  const register = (entry: HostPluginEntry): (() => void) => {
    const id = entry.manifest.id.trim();
    if (!id) {
      throw new Error('Plugin manifest id must be a non-empty string');
    }
    entries.set(id, entry);
    return () => {
      if (entries.get(id) === entry) {
        entries.delete(id);
      }
    };
  };

  for (const item of initialEntries) {
    register(item);
  }

  const getAll = (): HostPluginEntry[] => Array.from(entries.values());

  const getInstalled = (): HostPluginEntry[] =>
    getAll().filter((entry) => isPluginInstalled(entry.manifest));

  const isEnabled = (pluginId: string): boolean => {
    const entry = entries.get(pluginId);
    return Boolean(entry && isPluginInstalled(entry.manifest) && entry.manifest.enabled);
  };

  const resolveSlots = (
    slot: OsmatPluginUiSlotKind,
    options?: ResolveSlotsOptions,
  ): ResolvedPluginSlot[] => {
    const includeDisabled = Boolean(options?.includeDisabled);
    const requiredCapability = options?.capability;
    const matched: ResolvedPluginSlot[] = [];

    for (const entry of entries.values()) {
      const { manifest } = entry;
      if (!isPluginInstalled(manifest)) continue;
      if (!includeDisabled && !manifest.enabled) continue;
      if (requiredCapability && !manifest.capabilities.includes(requiredCapability)) continue;

      const slots = manifest.uiSlots ?? [];
      for (const descriptor of slots) {
        if (descriptor.slot !== slot) continue;
        if (
          descriptor.requiredCapability &&
          !manifest.capabilities.includes(descriptor.requiredCapability)
        ) {
          continue;
        }
        matched.push({ entry, descriptor });
      }
    }

    matched.sort((a, b) => {
      const orderDiff = (a.descriptor.order ?? 100) - (b.descriptor.order ?? 100);
      if (orderDiff !== 0) return orderDiff;
      return a.entry.manifest.id.localeCompare(b.entry.manifest.id);
    });

    return matched;
  };

  const resolveStagePlugin = (stageId: string): ResolvedPluginSlot | undefined => {
    if (!stageId || stageId === 'local') return undefined;
    for (const item of resolveSlots('stage', { includeDisabled: true })) {
      const id = item.descriptor.stageId ?? item.entry.manifest.id;
      if (id === stageId) return item;
    }
    return undefined;
  };

  const resolveSettingsSubView = (subViewId: string): ResolvedSettingsSubView | undefined => {
    if (!subViewId || subViewId === 'root') return undefined;
    for (const item of resolveSlots('settings', { includeDisabled: true })) {
      const rootId = item.descriptor.subViewId ?? item.entry.manifest.id;
      if (rootId === subViewId) {
        return { entry: item.entry, descriptor: item.descriptor, isRootPluginView: true };
      }
      if (item.entry.settingsSubViewIds?.includes(subViewId)) {
        return { entry: item.entry, descriptor: item.descriptor, isRootPluginView: false };
      }
    }
    return undefined;
  };

  const resolveUsageSubView = (subViewId: string): ResolvedPluginSlot | undefined => {
    if (!subViewId || subViewId === 'root') return undefined;
    for (const item of resolveSlots('usage', { includeDisabled: true })) {
      const id = item.descriptor.subViewId ?? item.entry.manifest.id;
      if (id === subViewId) return item;
    }
    return undefined;
  };

  const getStageEnabledMap = (): Record<string, boolean> => {
    const map: Record<string, boolean> = {};
    for (const item of resolveSlots('stage', { includeDisabled: true })) {
      const stageId = item.descriptor.stageId ?? item.entry.manifest.id;
      map[stageId] = Boolean(item.entry.manifest.enabled);
    }
    return map;
  };

  const getStageResetStateMap = (): Record<string, PluginStageResetState> => {
    const map: Record<string, PluginStageResetState> = {};
    for (const item of resolveSlots('stage', { includeDisabled: true })) {
      const stageId = item.descriptor.stageId ?? item.entry.manifest.id;
      map[stageId] = {
        config: { enabled: Boolean(item.entry.manifest.enabled) },
        configLoaded: item.entry.configLoaded,
      };
    }
    return map;
  };

  return {
    register,
    unregister: (pluginId: string) => {
      entries.delete(pluginId);
    },
    clear: () => {
      entries.clear();
    },
    get: (pluginId: string) => entries.get(pluginId),
    getAll,
    getInstalled,
    isEnabled,
    resolveSlots,
    resolveStagePlugin,
    resolveSettingsSubView,
    resolveUsageSubView,
    getStageEnabledMap,
    getStageResetStateMap,
  };
}

const HostPluginRegistryContext = createContext<HostPluginRegistry | null>(null);

export function HostPluginRegistryProvider({
  registry,
  children,
}: {
  registry: HostPluginRegistry;
  children: ReactNode;
}) {
  return createElement(HostPluginRegistryContext.Provider, { value: registry }, children);
}

export function useHostPluginRegistry(): HostPluginRegistry | null {
  return useContext(HostPluginRegistryContext);
}
