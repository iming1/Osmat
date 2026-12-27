/**
 * Pure stage resolution & disabled-plugin reset helpers (`pluginStageGuard.ts`).
 * Keeps plugin stage fallback and trail pruning cohesive and under App.tsx line budget.
 * Author: Tanner
 */
import { useEffect, useRef, type MutableRefObject } from 'react';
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

export function useDisabledPluginStageReset(params: {
  primaryStage: PrimaryStageId;
  setPrimaryStage: (next: PrimaryStageId) => void;
  stageTrail: MutableRefObject<StageTrailEntry[]>;
  plugins?: Record<string, PluginStageResetState>;
  magpiePlugin?: PluginStageResetState;
  dovetPlugin?: PluginStageResetState;
}): void {
  const { primaryStage, setPrimaryStage, stageTrail, plugins, magpiePlugin, dovetPlugin } = params;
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
  const prevRef = useRef<Record<string, boolean>>({});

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
    if (shouldResetDisabledPluginStage(primaryStage, confirmed)) {
      setPrimaryStage('local');
    }
  }, [primaryStage, setPrimaryStage, stageTrail, signature]);
}
