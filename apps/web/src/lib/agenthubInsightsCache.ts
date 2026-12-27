/**
 * Osmat v2.5.0 — AgentHub-Style Module SWR Cache & Low-Priority Background Preloader (`agenthubInsightsCache.ts`).
 * Mirrors AgentHub v2.8.37 `remote-insights-client.ts`:
 * - 60s fresh cache + 10m stale-while-revalidate + single-flight request coalescing
 * - Monotonic per-key generations + cacheEpoch so slow non-force or pre-clear requests never overwrite newer data
 * - Low-priority background preload (`preloadRemoteUsageSummary`) triggered on online runners
 * Author: Tanner
 */
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';
import {
  fetchRemotePlugins,
  fetchRemoteRunnerCapabilities,
  fetchRemoteRunnerUsage,
  fetchRemoteUsageSummary,
  type RemoteCapabilitiesResponse,
  type RemotePluginsResponse,
  type RemoteRunnerUsageResponse,
  type RemoteUsageSummaryResponse,
  type UsagePeriod,
} from './agenthubRemoteClient';

export interface InsightsApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  fetchedAt?: number;
  fresh?: boolean;
  superseded?: boolean;
  aborted?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface CachedInsightsMeta<T> {
  data: T;
  fetchedAt: number;
  fresh: boolean;
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

interface InFlightEntry<T> {
  scope: string;
  promise: Promise<InsightsApiResult<T>>;
  controller: AbortController;
  subscribers: number;
  invalidated: boolean;
}

export interface ClearInsightsCacheOptions {
  exceptScope?: string;
}

export const INSIGHTS_FRESH_TTL_MS = 60_000;
const STALE_MAX_MS = 10 * 60_000;
const DEFAULT_INSIGHTS_SCOPE = '__default__';

const summaryCache = new Map<string, CacheEntry<RemoteUsageSummaryResponse>>();
const runnerUsageCache = new Map<string, CacheEntry<RemoteRunnerUsageResponse>>();
const capsCache = new Map<string, CacheEntry<RemoteCapabilitiesResponse>>();
const pluginsCache = new Map<string, CacheEntry<RemotePluginsResponse>>();
const inFlight = new Map<string, InFlightEntry<unknown>>();
const nextGeneration = new Map<string, number>();
const committedGeneration = new Map<string, number>();
const scopeEpoch = new Map<string, number>();
let cacheEpoch = 0;

function normalizeInsightsScopeKey(scopeKey?: string): string {
  const trimmed = scopeKey?.trim();
  return trimmed ? trimmed : DEFAULT_INSIGHTS_SCOPE;
}

function scopedKey(scope: string, key: string): string {
  return `${scope}\0${key}`;
}

function keyScope(compositeKey: string): string {
  const sep = compositeKey.indexOf('\0');
  return sep === -1 ? DEFAULT_INSIGHTS_SCOPE : compositeKey.slice(0, sep);
}

function supersededResult<T>(): InsightsApiResult<T> {
  return { ok: false, status: 0, data: null, fresh: false, superseded: true, errorCode: 'SUPERSEDED' };
}

function abortedResult<T>(): InsightsApiResult<T> {
  return { ok: false, status: 0, data: null, fresh: false, aborted: true, errorCode: 'ABORTED' };
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

function readCache<T>(map: Map<string, CacheEntry<T>>, key: string): CachedInsightsMeta<T> | null {
  const hit = map.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.fetchedAt;
  if (age > STALE_MAX_MS) {
    map.delete(key);
    return null;
  }
  return { data: hit.data, fetchedAt: hit.fetchedAt, fresh: age <= INSIGHTS_FRESH_TTL_MS };
}

function allocateGeneration(scope: string, logicalKey: string): { epoch: number; sEpoch: number; gen: number } {
  const gen = (nextGeneration.get(logicalKey) ?? 0) + 1;
  nextGeneration.set(logicalKey, gen);
  return { epoch: cacheEpoch, sEpoch: scopeEpoch.get(scope) ?? 0, gen };
}

function commitIfLatest<T>(
  scope: string,
  logicalKey: string,
  token: { epoch: number; sEpoch: number; gen: number },
  map: Map<string, CacheEntry<T>>,
  cacheKey: string,
  res: InsightsApiResult<T>,
): InsightsApiResult<T> {
  if (!res.ok || !res.data) return { ...res, fresh: false };
  const latestCommitted = committedGeneration.get(logicalKey) ?? 0;
  if (token.epoch !== cacheEpoch || token.sEpoch !== (scopeEpoch.get(scope) ?? 0) || token.gen < latestCommitted) {
    return supersededResult<T>();
  }
  const fetchedAt = Date.now();
  committedGeneration.set(logicalKey, token.gen);
  map.set(cacheKey, { data: res.data, fetchedAt });
  return { ...res, fetchedAt, fresh: true };
}

function resolveFlightKey(logicalKey: string, force: boolean): string {
  const forceKey = `${logicalKey}:1`;
  return force || inFlight.has(forceKey) ? forceKey : `${logicalKey}:0`;
}

function coalesce<T>(
  scope: string,
  key: string,
  run: (signal: AbortSignal) => Promise<InsightsApiResult<T>>,
  signal?: AbortSignal,
): Promise<InsightsApiResult<T>> {
  if (signal?.aborted) return Promise.resolve(abortedResult<T>());

  let entry = inFlight.get(key) as InFlightEntry<T> | undefined;
  if (entry) {
    entry.subscribers += 1;
  } else {
    const controller = new AbortController();
    const created: InFlightEntry<T> = {
      scope,
      promise: null as unknown as Promise<InsightsApiResult<T>>,
      controller,
      subscribers: 1,
      invalidated: false,
    };
    created.promise = run(controller.signal)
      .catch((err): InsightsApiResult<T> => {
        if (created.invalidated) return supersededResult<T>();
        if (controller.signal.aborted || isAbortError(err)) return abortedResult<T>();
        throw err;
      })
      .finally(() => {
        if (inFlight.get(key) === created) inFlight.delete(key);
      });
    inFlight.set(key, created as InFlightEntry<unknown>);
    entry = created;
  }

  if (!signal) {
    return entry.promise.finally(() => {
      entry.subscribers = Math.max(0, entry.subscribers - 1);
    });
  }

  return new Promise<InsightsApiResult<T>>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && !entry.controller.signal.aborted) {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        entry.controller.abort();
      }
      resolve(abortedResult<T>());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        reject(err);
      },
    );
  });
}

export function getCachedUsageSummaryMeta(
  period: UsagePeriod,
  scopeKey?: string,
): CachedInsightsMeta<RemoteUsageSummaryResponse> | null {
  return readCache(summaryCache, scopedKey(normalizeInsightsScopeKey(scopeKey), period));
}

export function getCachedRunnerUsageMeta(
  runnerId: string,
  period: UsagePeriod,
  scopeKey?: string,
): CachedInsightsMeta<RemoteRunnerUsageResponse> | null {
  return readCache(runnerUsageCache, scopedKey(normalizeInsightsScopeKey(scopeKey), `${runnerId}::${period}`));
}

export function getCachedRunnerCapabilitiesMeta(
  runnerId: string,
  scopeKey?: string,
): CachedInsightsMeta<RemoteCapabilitiesResponse> | null {
  return readCache(capsCache, scopedKey(normalizeInsightsScopeKey(scopeKey), runnerId));
}

export function getCachedRemotePluginsMeta(
  runnerId?: string,
  scopeKey?: string,
): CachedInsightsMeta<RemotePluginsResponse> | null {
  return readCache(pluginsCache, scopedKey(normalizeInsightsScopeKey(scopeKey), runnerId || '__all__'));
}

export function getCachedUsageSummary(period: UsagePeriod, scopeKey?: string): RemoteUsageSummaryResponse | null {
  return getCachedUsageSummaryMeta(period, scopeKey)?.data ?? null;
}

export function getCachedRunnerUsage(
  runnerId: string,
  period: UsagePeriod,
  scopeKey?: string,
): RemoteRunnerUsageResponse | null {
  return getCachedRunnerUsageMeta(runnerId, period, scopeKey)?.data ?? null;
}

export function getCachedRunnerCapabilities(runnerId: string, scopeKey?: string): RemoteCapabilitiesResponse | null {
  return getCachedRunnerCapabilitiesMeta(runnerId, scopeKey)?.data ?? null;
}

export function getCachedRemotePlugins(runnerId?: string, scopeKey?: string): RemotePluginsResponse | null {
  return getCachedRemotePluginsMeta(runnerId, scopeKey)?.data ?? null;
}

export async function fetchCachedUsageSummary(
  period: UsagePeriod,
  force = false,
  signal?: AbortSignal,
  scopeKey?: string,
): Promise<InsightsApiResult<RemoteUsageSummaryResponse>> {
  if (signal?.aborted) return abortedResult<RemoteUsageSummaryResponse>();
  const scope = normalizeInsightsScopeKey(scopeKey);
  const cacheKey = scopedKey(scope, period);
  if (!force) {
    const hit = readCache(summaryCache, cacheKey);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = scopedKey(scope, `summary:${period}`);
  return coalesce(
    scope,
    resolveFlightKey(logicalKey, force),
    async (upstreamSignal) => {
      const token = allocateGeneration(scope, logicalKey);
      const res = await fetchRemoteUsageSummary(period, force, upstreamSignal);
      return commitIfLatest(scope, logicalKey, token, summaryCache, cacheKey, res);
    },
    signal,
  );
}

export async function fetchCachedRunnerUsage(
  runnerId: string,
  period: UsagePeriod,
  force = false,
  signal?: AbortSignal,
  scopeKey?: string,
): Promise<InsightsApiResult<RemoteRunnerUsageResponse>> {
  if (signal?.aborted) return abortedResult<RemoteRunnerUsageResponse>();
  const scope = normalizeInsightsScopeKey(scopeKey);
  const rawKey = `${runnerId}::${period}`;
  const cacheKey = scopedKey(scope, rawKey);
  if (!force) {
    const hit = readCache(runnerUsageCache, cacheKey);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = scopedKey(scope, `runnerUsage:${rawKey}`);
  return coalesce(
    scope,
    resolveFlightKey(logicalKey, force),
    async (upstreamSignal) => {
      const token = allocateGeneration(scope, logicalKey);
      const res = await fetchRemoteRunnerUsage(runnerId, period, force, upstreamSignal);
      return commitIfLatest(scope, logicalKey, token, runnerUsageCache, cacheKey, res);
    },
    signal,
  );
}

export async function fetchCachedRunnerCapabilities(
  runnerId: string,
  force = false,
  signal?: AbortSignal,
  scopeKey?: string,
): Promise<InsightsApiResult<RemoteCapabilitiesResponse>> {
  if (signal?.aborted) return abortedResult<RemoteCapabilitiesResponse>();
  const scope = normalizeInsightsScopeKey(scopeKey);
  const cacheKey = scopedKey(scope, runnerId);
  if (!force) {
    const hit = readCache(capsCache, cacheKey);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = scopedKey(scope, `caps:${runnerId}`);
  return coalesce(
    scope,
    resolveFlightKey(logicalKey, force),
    async (upstreamSignal) => {
      const token = allocateGeneration(scope, logicalKey);
      const res = await fetchRemoteRunnerCapabilities(runnerId, force, upstreamSignal);
      return commitIfLatest(scope, logicalKey, token, capsCache, cacheKey, res);
    },
    signal,
  );
}

export async function fetchCachedRemotePlugins(
  runnerId?: string,
  force = false,
  signal?: AbortSignal,
  scopeKey?: string,
): Promise<InsightsApiResult<RemotePluginsResponse>> {
  if (signal?.aborted) return abortedResult<RemotePluginsResponse>();
  const scope = normalizeInsightsScopeKey(scopeKey);
  const rawKey = runnerId || '__all__';
  const cacheKey = scopedKey(scope, rawKey);
  if (!force) {
    const hit = readCache(pluginsCache, cacheKey);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = scopedKey(scope, `plugins:${rawKey}`);
  return coalesce(
    scope,
    resolveFlightKey(logicalKey, force),
    async (upstreamSignal) => {
      const token = allocateGeneration(scope, logicalKey);
      const res = await fetchRemotePlugins(runnerId, force, upstreamSignal);
      return commitIfLatest(scope, logicalKey, token, pluginsCache, cacheKey, res);
    },
    signal,
  );
}

export function invalidateRemotePluginsCache(runnerId?: string, scopeKey?: string): void {
  const scope = normalizeInsightsScopeKey(scopeKey);
  const scopePrefix = `${scope}\0plugins:`;
  const scoped = Boolean(runnerId);
  const pluginLogicalKeys = new Set<string>([scopedKey(scope, 'plugins:__all__')]);
  if (scoped) {
    pluginLogicalKeys.add(scopedKey(scope, `plugins:${runnerId}`));
  } else {
    for (const cacheKey of pluginsCache.keys()) {
      if (keyScope(cacheKey) !== scope) continue;
      pluginLogicalKeys.add(scopedKey(scope, `plugins:${cacheKey.slice(scope.length + 1)}`));
    }
    for (const key of nextGeneration.keys()) {
      if (key.startsWith(scopePrefix)) pluginLogicalKeys.add(key);
    }
    for (const key of committedGeneration.keys()) {
      if (key.startsWith(scopePrefix)) pluginLogicalKeys.add(key);
    }
  }
  const toAbort: InFlightEntry<unknown>[] = [];
  for (const [flightKey, entry] of [...inFlight.entries()]) {
    if (!flightKey.startsWith(scopePrefix)) continue;
    const logicalKey = flightKey.replace(/:[01]$/, '');
    if (scoped && !pluginLogicalKeys.has(logicalKey)) continue;
    pluginLogicalKeys.add(logicalKey);
    entry.invalidated = true;
    inFlight.delete(flightKey);
    toAbort.push(entry);
  }
  if (scoped) {
    pluginsCache.delete(scopedKey(scope, '__all__'));
    pluginsCache.delete(scopedKey(scope, runnerId!));
  } else {
    for (const cacheKey of [...pluginsCache.keys()]) {
      if (keyScope(cacheKey) === scope) pluginsCache.delete(cacheKey);
    }
  }
  for (const logicalKey of pluginLogicalKeys) {
    const next = Math.max(nextGeneration.get(logicalKey) ?? 0, committedGeneration.get(logicalKey) ?? 0) + 1;
    nextGeneration.set(logicalKey, next);
    committedGeneration.set(logicalKey, next);
  }
  for (const entry of toAbort) {
    if (!entry.controller.signal.aborted) entry.controller.abort();
  }
}

/**
 * Speculatively warms usage summary in the background (AgentHub v2.8.37 pattern)
 * so switching to Insights is instant with zero spinner stall.
 */
export function preloadRemoteUsageSummary(period: UsagePeriod = '7d', scopeKey?: string): void {
  const hit = getCachedUsageSummaryMeta(period, scopeKey);
  if (hit?.fresh) return;
  void fetchCachedUsageSummary(period, false, undefined, scopeKey).catch(() => { /* silent background warm */ });
}

function clearMapExceptScope<T>(map: Map<string, T>, keepScope: string): void {
  for (const key of [...map.keys()]) {
    if (keyScope(key) !== keepScope) map.delete(key);
  }
}

export function clearAgentHubInsightsCache(options?: ClearInsightsCacheOptions): void {
  const keepScope = options?.exceptScope !== undefined ? normalizeInsightsScopeKey(options.exceptScope) : null;
  if (keepScope === null) {
    cacheEpoch += 1;
    summaryCache.clear();
    runnerUsageCache.clear();
    capsCache.clear();
    pluginsCache.clear();
    const entries = [...inFlight.values()];
    inFlight.clear();
    nextGeneration.clear();
    committedGeneration.clear();
    scopeEpoch.clear();
    for (const entry of entries) {
      entry.invalidated = true;
      if (!entry.controller.signal.aborted) entry.controller.abort();
    }
    return;
  }

  const clearedScopes = new Set<string>();
  const recordCleared = (key: string) => {
    const s = keyScope(key);
    if (s !== keepScope) clearedScopes.add(s);
  };
  for (const k of summaryCache.keys()) recordCleared(k);
  for (const k of runnerUsageCache.keys()) recordCleared(k);
  for (const k of capsCache.keys()) recordCleared(k);
  for (const k of pluginsCache.keys()) recordCleared(k);
  for (const k of nextGeneration.keys()) recordCleared(k);
  for (const k of committedGeneration.keys()) recordCleared(k);

  clearMapExceptScope(summaryCache, keepScope);
  clearMapExceptScope(runnerUsageCache, keepScope);
  clearMapExceptScope(capsCache, keepScope);
  clearMapExceptScope(pluginsCache, keepScope);
  clearMapExceptScope(nextGeneration, keepScope);
  clearMapExceptScope(committedGeneration, keepScope);

  const toAbort: InFlightEntry<unknown>[] = [];
  for (const [flightKey, entry] of [...inFlight.entries()]) {
    if (entry.scope === keepScope) continue;
    clearedScopes.add(entry.scope);
    entry.invalidated = true;
    inFlight.delete(flightKey);
    toAbort.push(entry);
  }
  for (const scope of clearedScopes) {
    scopeEpoch.set(scope, (scopeEpoch.get(scope) ?? 0) + 1);
  }
  for (const entry of toAbort) {
    if (!entry.controller.signal.aborted) entry.controller.abort();
  }
}

registerPlatformTenantCacheResetHook(() => clearAgentHubInsightsCache());
