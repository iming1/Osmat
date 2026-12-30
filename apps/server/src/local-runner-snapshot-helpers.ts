/**
 * Pure snapshot parsing, cache TTL selection & runner list upsert helpers for
 * `LocalOsmatRunnerDirectClient` (`local-runner-snapshot-helpers.ts`).
 * - Extracted from `local-runner-direct.ts` to keep every file strictly `<= 800` lines.
 * Author: Tanner
 */
import type { DesktopRunnerStatus } from './agenthub-runner-sidecar.js';
import {
  asObj,
  buildGatewayDegradationMeta,
  buildLocalDirectDiscovery,
  buildLocalSessionEnvelope,
  buildWorkspacePathToIdMap,
  localWorkspaces,
  mergeDedupedRemoteSessions,
  mergeLocalRunnerHelloCapabilities,
  mergeRunnerWorkspaces,
  projectLocalRunnerCapabilities,
  sanitizeCloudWorkspaceLabels,
  unwrapDaemonResult,
} from './local-runner-merge.js';
import { mergeModelCatalogs, normalizeModelsPayload } from './local-runner-models.js';
import {
  detectBindingHostGenerationMismatch,
  isLocalBindingTurnActive,
  LOCAL_UNBOUND_RUNNER_ID,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import { buildRunnerHostGenerationMap } from './local-runner-session-dedup.js';

export const LOCAL_SNAPSHOT_TTL_MS = 2_000;

export type VerifiedLocalRunnerStatus = DesktopRunnerStatus & { hostGeneration: string };

export interface LocalRunnerIdentity {
  runnerId: string;
  hostGeneration: string;
  port: number;
}

export interface CachedSnapshotEntry<T> {
  at: number;
  snap: T;
}

export interface InFlightSnapshotEntry<T> {
  identity: LocalRunnerIdentity;
  promise: Promise<T | null>;
}

export interface LocalRunnerLiveSnapshot {
  runnerId: string;
  deviceName: string;
  port: number;
  hostGeneration: string;
  remoteEnabled: boolean;
  remoteConnected: boolean;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: Array<Record<string, unknown>>;
  pendingQuestions: Array<Record<string, unknown>>;
  candidates: Array<Record<string, unknown>> | null;
  discoveryPartial: boolean;
  availableAgents: Array<Record<string, unknown>>;
  codexGoal?: boolean;
  codexTurnSteer?: boolean;
  models: Record<string, unknown> | null;
  cursor: number;
}

export interface LocalRunnerLightSnapshot {
  runnerId: string;
  deviceName: string;
  hostGeneration: string;
  port: number;
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: unknown[];
  pendingQuestions: unknown[];
  cursor: number;
}

export interface LocalRunnerSessionSnapshot extends LocalRunnerLightSnapshot {
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  codexTurnSteer?: boolean;
}

export type LocalRunnerWorkspaceMeta = Pick<LocalRunnerSessionSnapshot, 'workspaces' | 'workspaceLabels'> &
  Partial<Pick<LocalRunnerLiveSnapshot, 'availableAgents' | 'codexTurnSteer'>>;

export const ABORT_RACE_SIGNAL = Symbol('abort_race_signal');

export async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof ABORT_RACE_SIGNAL> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return ABORT_RACE_SIGNAL;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<typeof ABORT_RACE_SIGNAL>((resolve) => {
    onAbort = () => {
      void promise.catch(() => undefined);
      resolve(ABORT_RACE_SIGNAL);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function buildLocalRunnerIdentity(
  status: VerifiedLocalRunnerStatus,
  defaultRunnerId = LOCAL_UNBOUND_RUNNER_ID,
): LocalRunnerIdentity {
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    hostGeneration: status.hostGeneration,
    port: status.port,
  };
}

export function matchesLocalRunnerIdentity(
  candidate: LocalRunnerIdentity | null | undefined,
  expected: LocalRunnerIdentity | null | undefined,
): boolean {
  if (!candidate || !expected) return false;
  return (
    candidate.runnerId === expected.runnerId &&
    candidate.hostGeneration === expected.hostGeneration &&
    candidate.port === expected.port
  );
}

export function isCacheableLocalLiveSnapshot(snap: LocalRunnerLiveSnapshot | null | undefined): boolean {
  if (!snap) return false;
  if (snap.candidates === null) return false;
  if (detectBindingHostGenerationMismatch(snap.hostGeneration, snap.sessions)) return false;
  return true;
}

export function isCacheableLocalSessionSnapshot(snap: LocalRunnerSessionSnapshot | null | undefined): boolean {
  if (!snap) return false;
  if (detectBindingHostGenerationMismatch(snap.hostGeneration, snap.sessions)) return false;
  return true;
}

export function toLocalLightSnapshot(snap: LocalRunnerLightSnapshot): LocalRunnerLightSnapshot {
  return {
    runnerId: snap.runnerId,
    deviceName: snap.deviceName,
    hostGeneration: snap.hostGeneration,
    port: snap.port,
    sessions: snap.sessions,
    pendingApprovals: snap.pendingApprovals,
    pendingQuestions: snap.pendingQuestions,
    cursor: snap.cursor,
  };
}

export function selectFreshCachedSessionSnapshot(
  cachedSession: CachedSnapshotEntry<LocalRunnerSessionSnapshot> | null,
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerSessionSnapshot | null {
  const session =
    cachedSession &&
    now - cachedSession.at < LOCAL_SNAPSHOT_TTL_MS &&
    isCacheableLocalSessionSnapshot(cachedSession.snap) &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedSession.snap, expectedIdentity))
      ? cachedSession
      : null;
  const live =
    cachedLive &&
    now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS &&
    isCacheableLocalSessionSnapshot(cachedLive.snap) &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity))
      ? cachedLive
      : null;
  if (session && (!live || session.at >= live.at)) return session.snap;
  if (live) {
    const s = live.snap;
    return {
      runnerId: s.runnerId,
      deviceName: s.deviceName,
      hostGeneration: s.hostGeneration,
      port: s.port,
      workspaces: s.workspaces,
      workspaceLabels: s.workspaceLabels,
      sessions: s.sessions,
      pendingApprovals: s.pendingApprovals,
      pendingQuestions: s.pendingQuestions,
      cursor: s.cursor,
      ...(typeof s.codexTurnSteer === 'boolean' ? { codexTurnSteer: s.codexTurnSteer } : {}),
    };
  }
  return null;
}

export function getFreshCachedLiveCatalog(
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerLiveSnapshot | undefined {
  if (!cachedLive || now - cachedLive.at >= LOCAL_SNAPSHOT_TTL_MS) return undefined;
  if (!isCacheableLocalLiveSnapshot(cachedLive.snap)) return undefined;
  if (expectedIdentity && !matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity)) return undefined;
  return cachedLive.snap;
}

export function selectFreshCachedLightSnapshot(
  cachedLight: CachedSnapshotEntry<LocalRunnerLightSnapshot> | null,
  cachedLive: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null,
  expectedIdentity?: LocalRunnerIdentity | null,
  now = Date.now(),
): LocalRunnerLightSnapshot | null {
  const light =
    cachedLight &&
    now - cachedLight.at < LOCAL_SNAPSHOT_TTL_MS &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLight.snap, expectedIdentity))
      ? cachedLight
      : null;
  const live =
    cachedLive &&
    now - cachedLive.at < LOCAL_SNAPSHOT_TTL_MS &&
    (!expectedIdentity || matchesLocalRunnerIdentity(cachedLive.snap, expectedIdentity))
      ? cachedLive
      : null;
  if (light && (!live || light.at >= live.at)) return light.snap;
  if (live) return toLocalLightSnapshot(live.snap);
  return null;
}

export interface LocalSnapshotPayload {
  sessions: Array<Record<string, unknown>>;
  pendingApprovals: Array<Record<string, unknown>>;
  pendingQuestions: Array<Record<string, unknown>>;
  cursor: number;
}

export function extractLocalSnapshotPayload(snapResJson: unknown): LocalSnapshotPayload | null {
  const snapObj = unwrapDaemonResult(snapResJson) ?? {};
  if (!Array.isArray(snapObj.sessions)) return null;
  const sessions = snapObj.sessions.map(asObj).filter((s): s is Record<string, unknown> => Boolean(s));
  const pendingApprovals = Array.isArray(snapObj.pending_approvals)
    ? snapObj.pending_approvals.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
    : [];
  const pendingQuestions = Array.isArray(snapObj.pending_questions)
    ? snapObj.pending_questions.map((q) => asObj(q)).filter((q): q is Record<string, unknown> => Boolean(q))
    : [];
  return {
    sessions,
    pendingApprovals,
    pendingQuestions,
    cursor: typeof snapObj.cursor === 'number' ? snapObj.cursor : 0,
  };
}

export function filterBindingsMatchingHostGeneration(
  hostGeneration: string,
  sessions: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const expected = hostGeneration.trim();
  return sessions.filter((session) => {
    const raw = session.host_generation;
    if (typeof raw !== 'string') return true;
    const gen = raw.trim();
    return !gen || gen === expected;
  });
}

export function buildLocalLightSnapshot(
  status: VerifiedLocalRunnerStatus,
  payload: LocalSnapshotPayload,
  defaultRunnerId: string,
): LocalRunnerLightSnapshot {
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    hostGeneration: status.hostGeneration,
    port: status.port,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
}

export async function reconcileLocalSnapshotGenerationMismatch(params: {
  currentStatus: VerifiedLocalRunnerStatus;
  payload: LocalSnapshotPayload;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  fetchSnapshot: (port: number) => Promise<{ ok: boolean; json: unknown | null }>;
  filterOnPersistentMismatch?: boolean;
}): Promise<{ status: VerifiedLocalRunnerStatus; payload: LocalSnapshotPayload; allowCache: boolean }> {
  const { currentStatus, payload, getVerifiedStatus, fetchSnapshot, filterOnPersistentMismatch = true } = params;
  let nextPayload: LocalSnapshotPayload = {
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
  const refreshed = await getVerifiedStatus();
  if (!refreshed) {
    return {
      status: currentStatus,
      payload: filterOnPersistentMismatch
        ? { ...nextPayload, sessions: filterBindingsMatchingHostGeneration(currentStatus.hostGeneration, nextPayload.sessions) }
        : nextPayload,
      allowCache: false,
    };
  }
  let allowCache = true;
  if (detectBindingHostGenerationMismatch(refreshed.hostGeneration, nextPayload.sessions)) {
    const retryRes = await fetchSnapshot(refreshed.port);
    const retryPayload = retryRes.ok ? extractLocalSnapshotPayload(retryRes.json) : null;
    if (retryPayload) nextPayload = retryPayload;
    if (!retryPayload || detectBindingHostGenerationMismatch(refreshed.hostGeneration, nextPayload.sessions)) {
      allowCache = false;
      if (filterOnPersistentMismatch) {
        nextPayload = {
          ...nextPayload,
          sessions: filterBindingsMatchingHostGeneration(refreshed.hostGeneration, nextPayload.sessions),
        };
      }
    }
  }
  return { status: refreshed, payload: nextPayload, allowCache };
}

export function parseLocalSessionSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  statusResJson: unknown;
  snapResJson: unknown;
  defaultRunnerId?: string;
}): LocalRunnerSessionSnapshot | null {
  const { status, statusResJson, snapResJson, defaultRunnerId = LOCAL_UNBOUND_RUNNER_ID } = params;
  const payload = extractLocalSnapshotPayload(snapResJson);
  if (!payload) return null;
  const statusObj = unwrapDaemonResult(statusResJson) ?? {};
  const hostGeneration =
    typeof statusObj.host_generation === 'string' && statusObj.host_generation.trim()
      ? statusObj.host_generation.trim()
      : status.hostGeneration;
  const { workspaces, workspaceLabels } = localWorkspaces(statusObj.workspaces);
  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    port: status.port,
    hostGeneration,
    workspaces,
    workspaceLabels,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    cursor: payload.cursor,
  };
}

async function reconcileStatusSnapshotCore<T extends LocalRunnerLightSnapshot>(params: {
  initialStatus: VerifiedLocalRunnerStatus;
  parsed: T;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  refetch: (refreshed: VerifiedLocalRunnerStatus) => Promise<T | null>;
  filterOnPersistentMismatch: boolean;
  defaultRunnerId: string;
}): Promise<{ snapshot: T; stable: boolean }> {
  const { initialStatus, parsed, getVerifiedStatus, refetch, filterOnPersistentMismatch, defaultRunnerId } = params;
  const refreshed = await getVerifiedStatus();
  if (!refreshed) {
    return {
      snapshot: filterOnPersistentMismatch
        ? { ...parsed, sessions: filterBindingsMatchingHostGeneration(parsed.hostGeneration, parsed.sessions) }
        : parsed,
      stable: false,
    };
  }
  const initialRunnerId = initialStatus.deviceId?.trim() || defaultRunnerId;
  const refreshedRunnerId = refreshed.deviceId?.trim() || defaultRunnerId;
  const needsRetry =
    refreshed.port !== initialStatus.port ||
    refreshed.hostGeneration !== initialStatus.hostGeneration ||
    refreshedRunnerId !== initialRunnerId ||
    parsed.hostGeneration !== initialStatus.hostGeneration ||
    parsed.hostGeneration !== refreshed.hostGeneration ||
    detectBindingHostGenerationMismatch(refreshed.hostGeneration, parsed.sessions);
  if (!needsRetry) return { snapshot: parsed, stable: true };

  const retryParsed = await refetch(refreshed);
  if (!retryParsed) {
    const sessions = filterOnPersistentMismatch
      ? filterBindingsMatchingHostGeneration(refreshed.hostGeneration, parsed.sessions)
      : parsed.sessions;
    return {
      snapshot: {
        ...parsed,
        runnerId: refreshedRunnerId,
        deviceName: refreshed.deviceName?.trim() || '本机 osmat-runner',
        port: refreshed.port,
        hostGeneration: refreshed.hostGeneration,
        sessions,
      },
      stable: false,
    };
  }
  const retryDrifted = retryParsed.hostGeneration !== refreshed.hostGeneration;
  const retryMismatch =
    detectBindingHostGenerationMismatch(refreshed.hostGeneration, retryParsed.sessions) ||
    detectBindingHostGenerationMismatch(retryParsed.hostGeneration, retryParsed.sessions);
  if (retryDrifted || retryMismatch) {
    const sessions = filterOnPersistentMismatch
      ? filterBindingsMatchingHostGeneration(refreshed.hostGeneration, retryParsed.sessions)
      : retryParsed.sessions;
    return { snapshot: { ...retryParsed, sessions }, stable: false };
  }
  return { snapshot: retryParsed, stable: true };
}

export async function loadLocalSessionSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  fetchSessionResponses: (port: number) => Promise<{
    statusRes: { ok: boolean; json: unknown | null };
    snapRes: { ok: boolean; json: unknown | null };
  }>;
  getVerifiedStatus: (force: boolean) => Promise<VerifiedLocalRunnerStatus | null>;
  onMismatchBeforeReconcile: () => { isCurrent: boolean; beforeInv: number; afterInv: number };
  defaultRunnerId?: string;
}): Promise<{ snapshot: LocalRunnerSessionSnapshot; allowCache: boolean; selfInv?: { beforeInv: number; afterInv: number } } | null> {
  const defaultRunnerId = params.defaultRunnerId ?? LOCAL_UNBOUND_RUNNER_ID;
  const { statusRes, snapRes } = await params.fetchSessionResponses(params.status.port);
  if (!snapRes.ok) return null;
  const parsed = parseLocalSessionSnapshot({
    status: params.status,
    statusResJson: statusRes.ok ? statusRes.json : null,
    snapResJson: snapRes.json,
    defaultRunnerId,
  });
  if (!parsed) return null;
  const drifted = parsed.hostGeneration !== params.status.hostGeneration;
  const mismatch = detectBindingHostGenerationMismatch(parsed.hostGeneration, parsed.sessions);
  if (!drifted && !mismatch) {
    return { snapshot: parsed, allowCache: isCacheableLocalSessionSnapshot(parsed) };
  }
  const { isCurrent, beforeInv, afterInv } = params.onMismatchBeforeReconcile();
  const { snapshot, stable } = await reconcileStatusSnapshotCore({
    initialStatus: params.status,
    parsed,
    getVerifiedStatus: () => params.getVerifiedStatus(!isCurrent),
    filterOnPersistentMismatch: true,
    defaultRunnerId,
    refetch: async (refreshed) => {
      const retry = await params.fetchSessionResponses(refreshed.port);
      if (!retry.snapRes.ok) return null;
      return parseLocalSessionSnapshot({
        status: refreshed,
        statusResJson: retry.statusRes.ok ? retry.statusRes.json : null,
        snapResJson: retry.snapRes.json,
        defaultRunnerId,
      });
    },
  });
  return {
    snapshot,
    allowCache: isCurrent && stable && isCacheableLocalSessionSnapshot(snapshot),
    selfInv: { beforeInv, afterInv },
  };
}

export function parseLocalLiveSnapshot(params: {
  status: VerifiedLocalRunnerStatus;
  statusResJson: unknown;
  snapResJson: unknown;
  discoverResOk: boolean;
  discoverResJson: unknown;
  modelsResJson: unknown;
  defaultRunnerId: string;
}): LocalRunnerLiveSnapshot | null {
  const { status, statusResJson, snapResJson, discoverResOk, discoverResJson, modelsResJson, defaultRunnerId } = params;
  const statusObj = unwrapDaemonResult(statusResJson) ?? {};
  const discoverObj = unwrapDaemonResult(discoverResJson) ?? {};

  const hostGeneration =
    typeof statusObj.host_generation === 'string' && statusObj.host_generation.trim()
      ? statusObj.host_generation.trim()
      : status.hostGeneration;
  const { workspaces, workspaceLabels } = localWorkspaces(statusObj.workspaces);

  const payload = extractLocalSnapshotPayload(snapResJson);
  if (!payload) return null;
  const candidates = discoverResOk && Array.isArray(discoverObj.candidates)
    ? discoverObj.candidates.map(asObj).filter((c): c is Record<string, unknown> => Boolean(c))
    : null;
  const availableAgents = Array.isArray(discoverObj.available_agents)
    ? discoverObj.available_agents.map(asObj).filter((agent): agent is Record<string, unknown> => typeof agent?.id === 'string')
    : [];

  return {
    runnerId: status.deviceId?.trim() || defaultRunnerId,
    deviceName: status.deviceName?.trim() || '本机 osmat-runner',
    port: status.port,
    hostGeneration,
    remoteEnabled: statusObj.remote_enabled === true,
    remoteConnected: statusObj.remote_connected === true,
    workspaces,
    workspaceLabels,
    sessions: payload.sessions,
    pendingApprovals: payload.pendingApprovals,
    pendingQuestions: payload.pendingQuestions,
    candidates,
    discoveryPartial: candidates === null || discoverObj.has_more === true || discoverObj.truncated === true,
    availableAgents,
    codexGoal: discoverResOk && typeof discoverObj.codex_goal === 'boolean' ? discoverObj.codex_goal : undefined,
    codexTurnSteer: discoverResOk && typeof discoverObj.codex_turn_steer === 'boolean' ? discoverObj.codex_turn_steer : undefined,
    models: normalizeModelsPayload(modelsResJson),
    cursor: payload.cursor,
  };
}

export interface LocalLiveCatalogFetchResult {
  statusRes: { ok: boolean; json: unknown | null };
  snapRes: { ok: boolean; json: unknown | null };
  discoverRes: { ok: boolean; json: unknown | null };
  modelsRes: { ok: boolean; json: unknown | null } | null;
}

export async function reconcileLocalLiveCatalogMismatch(params: {
  initialStatus: VerifiedLocalRunnerStatus;
  parsed: LocalRunnerLiveSnapshot;
  getVerifiedStatus: () => Promise<VerifiedLocalRunnerStatus | null>;
  fetchCatalog: (port: number) => Promise<LocalLiveCatalogFetchResult>;
  filterOnPersistentMismatch?: boolean;
  defaultRunnerId?: string;
}): Promise<{
  snapshot: LocalRunnerLiveSnapshot;
  allowLiveCache: boolean;
  allowLightCache: boolean;
}> {
  const defaultRunnerId = params.defaultRunnerId ?? LOCAL_UNBOUND_RUNNER_ID;
  const { snapshot, stable } = await reconcileStatusSnapshotCore({
    initialStatus: params.initialStatus,
    parsed: params.parsed,
    getVerifiedStatus: params.getVerifiedStatus,
    filterOnPersistentMismatch: params.filterOnPersistentMismatch ?? true,
    defaultRunnerId,
    refetch: async (refreshed) => {
      const retry = await params.fetchCatalog(refreshed.port);
      if (!retry.snapRes.ok) return null;
      return parseLocalLiveSnapshot({
        status: refreshed,
        statusResJson: retry.statusRes.json,
        snapResJson: retry.snapRes.json,
        discoverResOk: retry.discoverRes.ok,
        discoverResJson: retry.discoverRes.json,
        modelsResJson: retry.modelsRes?.json,
        defaultRunnerId,
      });
    },
  });
  return {
    snapshot,
    allowLiveCache: stable && isCacheableLocalLiveSnapshot(snapshot),
    allowLightCache: stable,
  };
}

export function syncCachedCloudWorkspaceLabels(
  cache: Map<string, string>,
  cloudWorkspaces: unknown,
  cloudLabels?: Record<string, string> | null,
): Record<string, string> | null {
  if (Array.isArray(cloudWorkspaces)) {
    const activeIds = new Set<string>();
    for (const item of cloudWorkspaces) {
      if (typeof item !== 'string') continue;
      const ws = item.trim();
      if (ws) activeIds.add(ws);
    }
    for (const [pathKey, wsId] of cache.entries()) {
      if (!activeIds.has(wsId)) cache.delete(pathKey);
    }
  }
  const sanitized = sanitizeCloudWorkspaceLabels(cloudWorkspaces, cloudLabels);
  for (const [pathKey, wsId] of buildWorkspacePathToIdMap(sanitized)) {
    cache.set(pathKey, wsId);
  }
  return sanitized;
}

export function upsertLocalRunnerEntry(params: {
  baseRunners: Array<Record<string, unknown>>;
  live: LocalRunnerLightSnapshot;
  local?: LocalRunnerWorkspaceMeta;
  fresh?: LocalRunnerLiveSnapshot;
}): { prevCloudLabels: Record<string, string> | null; prevCloudWorkspaces: string[] | null } {
  const { baseRunners, live, local, fresh } = params;
  const existingRunnerIdx = baseRunners.findIndex((r) => String(r.runner_id ?? r.id ?? '') === live.runnerId);
  const localCaps = projectLocalRunnerCapabilities(local?.codexTurnSteer);
  if (existingRunnerIdx >= 0) {
    const prev = baseRunners[existingRunnerIdx]!;
    const prevHello = asObj(prev.hello);
    const prevCloudWorkspaces = Array.isArray(prevHello?.workspaces)
      ? prevHello.workspaces.filter((w): w is string => typeof w === 'string')
      : null;
    const prevLabels = asObj(prevHello?.workspace_labels) as Record<string, string> | null;
    const prevCloudLabels = sanitizeCloudWorkspaceLabels(prevCloudWorkspaces, prevLabels);
    const mergedWs = local
      ? mergeRunnerWorkspaces(prevHello?.workspaces, prevCloudLabels, local.workspaces, local.workspaceLabels)
      : null;
    baseRunners[existingRunnerIdx] = {
      ...prev,
      online: true,
      local_direct: true,
      ...localCaps,
      host_generation: live.hostGeneration,
      device_name: prev.device_name ?? live.deviceName,
      hello: {
        ...mergeLocalRunnerHelloCapabilities(prevHello, local?.codexTurnSteer),
        host_generation: live.hostGeneration,
        pending_approvals: live.pendingApprovals,
        pending_questions: live.pendingQuestions,
        ...(mergedWs ? { workspaces: mergedWs.workspaces, workspace_labels: mergedWs.workspaceLabels } : {}),
        ...(local?.availableAgents?.length ? { available_agents: local.availableAgents } : {}),
      },
    };
    return { prevCloudLabels, prevCloudWorkspaces };
  }

  baseRunners.unshift({
    runner_id: live.runnerId,
    online: true,
    local_direct: true,
    host_generation: live.hostGeneration,
    device_name: live.deviceName,
    ...localCaps,
    hello: {
      host_generation: live.hostGeneration,
      device_name: live.deviceName,
      workspaces: local?.workspaces,
      workspace_labels: local?.workspaceLabels,
      available_agents: local?.availableAgents,
      pending_approvals: live.pendingApprovals,
      pending_questions: live.pendingQuestions,
      ...(fresh?.candidates ? { discovery: { candidates: fresh.candidates, has_more: fresh.discoveryPartial } } : {}),
    },
  });
  return { prevCloudLabels: null, prevCloudWorkspaces: null };
}

export function buildEnrichedRemoteSessionsResponse(params: {
  cloudStatus: number;
  cloudBody: Record<string, unknown>;
  mode: boolean | 'live' | 'catalog';
  cloudRetryAfterMs?: number;
  baseRunners: Array<Record<string, unknown>>;
  live: LocalRunnerLightSnapshot;
  local?: LocalRunnerWorkspaceMeta;
  fresh?: LocalRunnerLiveSnapshot;
  cachedPathToWsId: Map<string, string>;
}): { status: number; body: Record<string, unknown> } {
  const { cloudStatus, cloudBody, mode, cloudRetryAfterMs, baseRunners, live, local, fresh, cachedPathToWsId } = params;
  const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
  const baseSessions = cloudOk && Array.isArray(cloudBody.sessions)
    ? (cloudBody.sessions as Array<Record<string, unknown>>).map((session) => ({
        ...session,
        gateway_history: session.runner_id === live.runnerId,
      }))
    : [];
  const { prevCloudLabels, prevCloudWorkspaces } = upsertLocalRunnerEntry({ baseRunners, live, local, fresh });
  if (prevCloudWorkspaces !== null) {
    syncCachedCloudWorkspaceLabels(cachedPathToWsId, prevCloudWorkspaces, prevCloudLabels);
  }
  const pathToWsId = new Map([...buildWorkspacePathToIdMap(local?.workspaceLabels), ...cachedPathToWsId]);
  // Sidebar deduplication can hide a busy binding behind an idle preview of the same thread.
  const runnerHostGenerations = buildRunnerHostGenerationMap(baseRunners);
  const sessions = fresh
    ? fresh.sessions.map((binding) =>
        buildLocalSessionEnvelope(fresh.runnerId, fresh.hostGeneration, binding, pathToWsId),
      )
    : mergeDedupedRemoteSessions(baseSessions, live.runnerId, live.hostGeneration, live.sessions, pathToWsId, runnerHostGenerations);
  const localOnly = mode === true || mode === 'live';
  const gatewayMeta = buildGatewayDegradationMeta(cloudStatus, cloudBody, localOnly, cloudRetryAfterMs);
  const cloudCursor = cloudOk && typeof cloudBody.cursor === 'number' ? cloudBody.cursor : 0;
  const localCursor = Number.isSafeInteger(live.cursor) && live.cursor >= 0 ? live.cursor : 0;
  return {
    status: 200,
    body: {
      ...(cloudOk ? cloudBody : {}),
      ok: true,
      local_direct: true,
      local_cursor: localCursor,
      ...(gatewayMeta ?? { cursor: cloudCursor }),
      runners: baseRunners,
      sessions,
    },
  };
}

export function buildLocalConversationSnapshotResponse(params: {
  localId: string;
  cleanHub: string;
  matchedBinding: Record<string, unknown> | null;
  liveCursor: number;
  items: unknown[];
}): LocalDirectHttpResult {
  const { localId, cleanHub, matchedBinding, liveCursor, items } = params;
  const snapshotCursor = isLocalBindingTurnActive(matchedBinding) ? 0 : liveCursor;
  const snapshotEnvelope = {
    cursor: snapshotCursor,
    runner_id: localId,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: cleanHub,
        ...(matchedBinding ? { binding: matchedBinding } : {}),
        raw: { params: { items } },
      },
    },
  };
  return {
    handled: true,
    status: 200,
    body: {
      ok: true,
      local_direct: true,
      events: [snapshotEnvelope],
      cursor: snapshotCursor,
      server_cursor: snapshotCursor,
      has_more: false,
    },
  };
}

export function buildEnrichedRunnerHelloResponse(params: {
  cloudStatus: number;
  cloudBody: Record<string, unknown>;
  cloudHello: Record<string, unknown>;
  cloudDiscovery: Record<string, unknown> | null;
  live: LocalRunnerLiveSnapshot;
  mergedWorkspaces: string[];
  mergedLabels: Record<string, string>;
  mergedCandidates: Array<Record<string, unknown>> | undefined;
  osmatModels: Array<Record<string, unknown>>;
  localOnly: boolean;
  cloudRetryAfterMs?: number;
}): { status: number; body: Record<string, unknown> } {
  const {
    cloudStatus, cloudBody, cloudHello, cloudDiscovery, live,
    mergedWorkspaces, mergedLabels, mergedCandidates, osmatModels, localOnly, cloudRetryAfterMs,
  } = params;
  const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
  const cloudAgents = Array.isArray(cloudHello.available_agents)
    ? cloudHello.available_agents.map((a) => asObj(a)).filter((a): a is Record<string, unknown> => Boolean(a))
    : [];
  const availableAgents = live.availableAgents.length ? [...live.availableAgents] : cloudAgents;
  if (!availableAgents.some((a) => String(a.id ?? '').toLowerCase() === 'osmat')) {
    availableAgents.push({ id: 'osmat', label: 'Osmat', kind: 'plugin', available: true, launchable: true });
  }
  const mergedModels = mergeModelCatalogs(normalizeModelsPayload(cloudHello.models), live.models, osmatModels);
  const gatewayMeta = buildGatewayDegradationMeta(cloudStatus, cloudBody, localOnly, cloudRetryAfterMs);
  return {
    status: 200,
    body: {
      ...(cloudOk ? cloudBody : {}),
      ok: true,
      local_direct: true,
      ...(gatewayMeta ?? {}),
      runner_id: live.runnerId,
      online: true,
      ...projectLocalRunnerCapabilities(live.codexTurnSteer),
      hello: {
        ...mergeLocalRunnerHelloCapabilities(cloudHello, live.codexTurnSteer),
        host_generation: live.hostGeneration,
        device_name: typeof cloudHello.device_name === 'string' && cloudHello.device_name ? cloudHello.device_name : live.deviceName,
        workspaces: mergedWorkspaces,
        workspace_labels: mergedLabels,
        available_agents: availableAgents,
        ...(mergedModels ? { models: mergedModels } : {}),
        pending_approvals: live.pendingApprovals,
        pending_questions: live.pendingQuestions,
        discovery: buildLocalDirectDiscovery(cloudDiscovery, live, mergedCandidates),
      },
    },
  };
}
