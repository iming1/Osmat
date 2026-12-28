/**
 * Deferred optional plugin state coordinator (`useDeferredOptionalPlugins.ts`).
 * Keeps `useDovetPluginStore` and `useMagpiePluginStore` out of the initial web
 * entry chunk until enabled/active after first paint, while exposing dormant
 * fallback stores so first-paint chrome renders with zero layout shift.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import type { DovetMessageItem } from '@osmat/protocol';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { dispatchOsmatNotification, type OsmatUiPreferences } from './uiPreferences';
import { createDormantDovetPluginStore, createDormantMagpiePluginStore } from './deferredPluginStubs';
import {
  hasPersistedOptionalPluginHint,
  isOptionalPluginHostSupported,
  isSettingsPluginTrigger,
  readOptionalPluginActivationHint,
  writeOptionalPluginActivationHint,
  type OptionalPluginActivationHint,
} from './pluginAvailability';
import type { DovetPluginStore } from './useDovetPluginStore';
import type { MagpiePluginStore } from './useMagpiePluginStore';

export function useDeferredOptionalPlugins({
  initialStage,
  primaryStage,
  connectionMode,
  settingsOpen,
  settingsCategory,
  hostOptionalPlugins,
  refreshCompiledPrompt,
  prefsRef,
}: {
  initialStage: PrimaryStageId;
  primaryStage: PrimaryStageId;
  connectionMode: string;
  settingsOpen: boolean;
  settingsCategory?: string | null;
  hostOptionalPlugins?: OptionalPluginActivationHint | null;
  refreshCompiledPrompt: (force?: boolean) => Promise<void> | void;
  prefsRef: RefObject<OsmatUiPreferences>;
}) {
  const [runtimeRequested, setRuntimeRequested] = useState<boolean>(
    () =>
      initialStage !== 'local' ||
      hasPersistedOptionalPluginHint(readOptionalPluginActivationHint()) ||
      hasPersistedOptionalPluginHint(hostOptionalPlugins),
  );
  const activateRuntime = useCallback(() => setRuntimeRequested(true), []);
  const [liveMagpiePlugin, setLiveMagpiePlugin] = useState<MagpiePluginStore | null>(null);
  const [liveDovetPlugin, setLiveDovetPlugin] = useState<DovetPluginStore | null>(null);

  const dormantMagpiePlugin = useMemo(
    () => createDormantMagpiePluginStore(connectionMode, activateRuntime),
    [connectionMode, activateRuntime],
  );
  const dormantDovetPlugin = useMemo(
    () => createDormantDovetPluginStore(connectionMode, activateRuntime),
    [connectionMode, activateRuntime],
  );

  const canLoadOptionalPlugins = isOptionalPluginHostSupported(connectionMode);
  const settingsPluginTrigger = isSettingsPluginTrigger(settingsOpen, settingsCategory);
  const stagePluginTrigger = primaryStage !== 'local';
  const hostPluginTrigger = hasPersistedOptionalPluginHint(hostOptionalPlugins);
  const shouldMountPluginRuntimes =
    canLoadOptionalPlugins &&
    (runtimeRequested || stagePluginTrigger || settingsPluginTrigger || hostPluginTrigger);

  useEffect(() => {
    if (shouldMountPluginRuntimes) return;
    setLiveMagpiePlugin(null);
    setLiveDovetPlugin(null);
  }, [shouldMountPluginRuntimes]);

  useEffect(() => {
    if (!canLoadOptionalPlugins || runtimeRequested) return;
    if (stagePluginTrigger || settingsPluginTrigger || hostPluginTrigger) {
      setRuntimeRequested(true);
    }
  }, [canLoadOptionalPlugins, runtimeRequested, stagePluginTrigger, settingsPluginTrigger, hostPluginTrigger]);

  useEffect(() => {
    if (!canLoadOptionalPlugins) return;
    const magpieKnown = Boolean(liveMagpiePlugin?.configLoaded || liveMagpiePlugin?.lifecycle);
    const dovetKnown = Boolean(liveDovetPlugin?.configLoaded);
    if (!magpieKnown && !dovetKnown) return;
    const current = readOptionalPluginActivationHint();
    const next: OptionalPluginActivationHint = {
      magpie: magpieKnown
        ? Boolean(liveMagpiePlugin?.lifecycle?.installed !== false && liveMagpiePlugin?.config.enabled)
        : current.magpie,
      dovet: dovetKnown ? Boolean(liveDovetPlugin?.config.enabled) : current.dovet,
    };
    if (next.magpie !== current.magpie || next.dovet !== current.dovet) {
      writeOptionalPluginActivationHint(next);
    }
  }, [
    canLoadOptionalPlugins,
    liveMagpiePlugin?.configLoaded,
    liveMagpiePlugin?.lifecycle,
    liveMagpiePlugin?.config.enabled,
    liveDovetPlugin?.configLoaded,
    liveDovetPlugin?.config.enabled,
  ]);

  const handleToolsChanged = useCallback(() => {
    void refreshCompiledPrompt(true);
  }, [refreshCompiledPrompt]);

  const handleIncomingOsmatItem = useCallback((item: DovetMessageItem) => {
    if (!prefsRef.current.notifications.notifyReplies) return;
    const body = item.type === 'file' ? (item.name || '新文件') : (item.text || '').slice(0, 80);
    void dispatchOsmatNotification(
      `Dovet · ${item.senderName || item.sender}`,
      body,
      prefsRef.current.notifications,
    );
  }, [prefsRef]);

  return {
    magpiePlugin: shouldMountPluginRuntimes ? (liveMagpiePlugin ?? dormantMagpiePlugin) : dormantMagpiePlugin,
    dovetPlugin: shouldMountPluginRuntimes ? (liveDovetPlugin ?? dormantDovetPlugin) : dormantDovetPlugin,
    shouldMountPluginRuntimes,
    activateRuntime,
    setLiveMagpiePlugin,
    setLiveDovetPlugin,
    handleToolsChanged,
    handleIncomingOsmatItem,
  };
}
