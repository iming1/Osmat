/**
 * Shared React hook to resolve the active `HostPluginRegistry` from prop, context,
 * or built-in store adapters (`useResolvedHostPluginRegistry.ts`).
 * Author: Tanner
 */
import { useMemo } from 'react';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { createBuiltinHostPluginRegistry, type BuiltinPluginMessages } from './builtinAdapters';
import type { HostPluginEntry, HostPluginRegistry } from './registry';

export interface UseResolvedHostPluginRegistryParams {
  pluginRegistry?: HostPluginRegistry;
  connectionMode: string;
  store?: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  magpieAvailable?: boolean;
  dovetAvailable?: boolean;
  messages?: BuiltinPluginMessages;
  extraEntries?: ReadonlyArray<HostPluginEntry>;
}

export function useResolvedHostPluginRegistry({
  pluginRegistry,
  connectionMode,
  store,
  magpiePlugin,
  dovetPlugin,
  magpieAvailable,
  dovetAvailable,
  messages,
  extraEntries,
}: UseResolvedHostPluginRegistryParams): HostPluginRegistry {
  const fallbackRegistry = useMemo(
    () =>
      pluginRegistry
        ? null
        : createBuiltinHostPluginRegistry({
            connectionMode,
            store,
            magpiePlugin,
            dovetPlugin,
            magpieAvailable,
            dovetAvailable,
            messages,
            extraEntries,
          }),
    [
      pluginRegistry,
      connectionMode,
      store,
      magpiePlugin,
      dovetPlugin,
      magpieAvailable,
      dovetAvailable,
      messages,
      extraEntries,
    ],
  );
  return pluginRegistry ?? fallbackRegistry!;
}
