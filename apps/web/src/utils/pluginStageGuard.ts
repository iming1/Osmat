/**
 * Pure stage resolution & disabled-plugin reset helpers (`pluginStageGuard.ts`).
 * Keeps plugin stage fallback and trail pruning cohesive and under App.tsx line budget.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { PrimaryStageId } from './experienceContinuity';

export interface StageTrailEntry {
  stage: PrimaryStageId;
  plugin?: string;
}

export interface PluginStageFlags {
  magpieEnabled: boolean;
  dovetEnabled: boolean;
}

export interface PluginDisableConfirmation {
  magpieConfirmedDisabled: boolean;
  dovetConfirmedDisabled: boolean;
}

export type PluginStageEnabledMap = Record<string, boolean>;

function isLegacyStageFlags(
  flags: PluginStageFlags | PluginStageEnabledMap,
): flags is PluginStageFlags {
  return 'magpieEnabled' in flags || 'dovetEnabled' in flags;
}

function isLegacyDisableConfirmation(
  confirmed: PluginDisableConfirmation | PluginStageEnabledMap,
): confirmed is PluginDisableConfirmation {
  return 'magpieConfirmedDisabled' in confirmed || 'dovetConfirmedDisabled' in confirmed;
}

export function resolveEffectivePrimaryStage(
  primaryStage: PrimaryStageId,
  flags: PluginStageFlags | PluginStageEnabledMap,
): PrimaryStageId {
  if (primaryStage === 'local') return 'local';
  if (isLegacyStageFlags(flags)) {
    if (primaryStage === 'magpie' && !flags.magpieEnabled) return 'local';
    if (primaryStage === 'dovet' && !flags.dovetEnabled) return 'local';
    return primaryStage;
  }
  return flags[primaryStage] === true ? primaryStage : 'local';
}

export function shouldResetDisabledPluginStage(
  primaryStage: PrimaryStageId,
  confirmed: PluginDisableConfirmation | PluginStageEnabledMap,
): boolean {
  if (primaryStage === 'local') return false;
  if (isLegacyDisableConfirmation(confirmed)) {
    return (
      (primaryStage === 'magpie' && confirmed.magpieConfirmedDisabled) ||
      (primaryStage === 'dovet' && confirmed.dovetConfirmedDisabled)
    );
  }
  return confirmed[primaryStage] === true;
}

export function pruneDisabledPluginStageTrail(
  trail: readonly StageTrailEntry[],
  confirmed: PluginDisableConfirmation | PluginStageEnabledMap,
): StageTrailEntry[] {
  if (isLegacyDisableConfirmation(confirmed)) {
    if (!confirmed.magpieConfirmedDisabled && !confirmed.dovetConfirmedDisabled) {
      return [...trail];
    }
    return trail.filter((entry) => {
      if (confirmed.magpieConfirmedDisabled && entry.stage === 'magpie') return false;
      if (confirmed.dovetConfirmedDisabled && entry.stage === 'dovet') return false;
      return true;
    });
  }
  const hasDisabled = Object.values(confirmed).some(Boolean);
  if (!hasDisabled) return [...trail];
  return trail.filter((entry) => entry.stage === 'local' || confirmed[entry.stage] !== true);
}

export interface PluginStageResetState {
  config: { enabled: boolean };
  configLoaded?: boolean;
}

export interface PluginStageMountLatches {
  mountedPluginStages: Record<string, boolean>;
  dovetStageMounted: boolean;
  magpieStageMounted: boolean;
  markStageMounted: (stage: PrimaryStageId) => void;
}

export function useDisabledPluginStageReset(params: {
  primaryStage: PrimaryStageId;
  setPrimaryStage: (next: PrimaryStageId) => void;
  stageTrail: MutableRefObject<StageTrailEntry[]>;
  plugins?: Record<string, PluginStageResetState>;
  magpiePlugin?: PluginStageResetState;
  dovetPlugin?: PluginStageResetState;
  onResetStageMount?: (stageId: string) => void;
  onResetMagpieMount?: () => void;
  onResetDovetMount?: () => void;
}): PluginStageMountLatches {
  const {
    primaryStage,
    setPrimaryStage,
    stageTrail,
    plugins,
    magpiePlugin,
    dovetPlugin,
    onResetStageMount,
    onResetMagpieMount,
    onResetDovetMount,
  } = params;
  const resolvedPlugins: Record<string, PluginStageResetState> = plugins ?? {
    ...(magpiePlugin ? { magpie: magpiePlugin } : {}),
    ...(dovetPlugin ? { dovet: dovetPlugin } : {}),
  };
  const signature = Object.keys(resolvedPlugins)
    .sort()
    .map((id) => {
      const state = resolvedPlugins[id]!;
      return `${id}:${state.config.enabled ? 1 : 0}:${state.configLoaded ? 1 : 0}`;
    })
    .join('|');
  const [mountedPluginStages, setMountedPluginStages] = useState<Record<string, boolean>>(() =>
    primaryStage !== 'local' ? { [primaryStage]: true } : {},
  );
  const prevRef = useRef<Record<string, boolean>>({});
  const resetCallbacksRef = useRef({ onResetStageMount, onResetMagpieMount, onResetDovetMount });
  resetCallbacksRef.current = { onResetStageMount, onResetMagpieMount, onResetDovetMount };

  const markStageMounted = useCallback((stage: PrimaryStageId) => {
    if (stage === 'local') return;
    setMountedPluginStages((prev) => (prev[stage] ? prev : { ...prev, [stage]: true }));
  }, []);

  useEffect(() => {
    markStageMounted(primaryStage);
  }, [markStageMounted, primaryStage]);

  useEffect(() => {
    const prev = prevRef.current;
    const confirmed: PluginStageEnabledMap = {};
    const nextPrev: Record<string, boolean> = {};
    let anyConfirmed = false;

    for (const [id, state] of Object.entries(resolvedPlugins)) {
      const enabled = Boolean(state.config.enabled);
      const loaded = Boolean(state.configLoaded);
      const wasEnabled = Boolean(prev[id]);
      nextPrev[id] = enabled;
      if (!enabled && (wasEnabled || loaded)) {
        confirmed[id] = true;
        anyConfirmed = true;
      }
    }
    prevRef.current = nextPrev;

    if (!anyConfirmed) return;
    stageTrail.current = pruneDisabledPluginStageTrail(stageTrail.current, confirmed);
    const disabledIds = Object.keys(confirmed).filter((id) => confirmed[id]);
    setMountedPluginStages((prevMounted) => {
      let changed = false;
      const nextMounted = { ...prevMounted };
      for (const id of disabledIds) {
        if (nextMounted[id]) {
          delete nextMounted[id];
          changed = true;
        }
      }
      return changed ? nextMounted : prevMounted;
    });
    for (const id of disabledIds) {
      resetCallbacksRef.current.onResetStageMount?.(id);
      if (id === 'magpie') resetCallbacksRef.current.onResetMagpieMount?.();
      if (id === 'dovet') resetCallbacksRef.current.onResetDovetMount?.();
    }
    if (shouldResetDisabledPluginStage(primaryStage, confirmed)) {
      setPrimaryStage('local');
    }
  }, [primaryStage, setPrimaryStage, stageTrail, signature]);

  return {
    mountedPluginStages,
    dovetStageMounted: Boolean(mountedPluginStages.dovet),
    magpieStageMounted: Boolean(mountedPluginStages.magpie),
    markStageMounted,
  };
}
