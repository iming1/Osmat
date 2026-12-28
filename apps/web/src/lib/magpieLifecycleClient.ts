/**
 * Dedicated Magpie Plugin Lifecycle HTTP Client (`magpieLifecycleClient.ts`).
 * Wraps `GET /v1/plugins/magpie/lifecycle` and `POST /v1/plugins/magpie/lifecycle/{install,migrate,uninstall}`
 * against the server lifecycle contract (`apps/server/src/magpie-plugin-lifecycle.ts`).
 * Strictly read-only `:3425` data-plane boundary; never calls `:3430` control plane or exposes credentials.
 * Author: Tanner
 */
import type { PublicMagpiePluginConfig } from '@osmat/protocol';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';

export type MagpiePluginLifecycleState =
  | 'not_installed'
  | 'installed_disabled'
  | 'installed_enabled';

export interface MagpiePluginLifecycleStatus {
  pluginId: 'magpie';
  state: MagpiePluginLifecycleState;
  installed: boolean;
  enabled: boolean;
  storeInitialized: boolean;
  hasLegacyConfig: boolean;
  migratedFromLegacy: boolean;
  updatedAt: string | null;
}

export interface MagpieLifecycleRequestOptions {
  signal?: AbortSignal;
}

export interface MagpieLifecycleMutationOptions extends MagpieLifecycleRequestOptions {
  enabled?: boolean;
}

export interface MagpieLifecycleFetchResult {
  ok: boolean;
  supported: boolean;
  status: number;
  lifecycle: MagpiePluginLifecycleStatus | null;
  error?: string;
  message?: string;
}

export interface MagpieLifecycleMutationResult {
  ok: boolean;
  status: number;
  lifecycle: MagpiePluginLifecycleStatus | null;
  config: PublicMagpiePluginConfig | null;
  error?: string;
  message?: string;
}

const VALID_LIFECYCLE_STATES = new Set<MagpiePluginLifecycleState>([
  'not_installed',
  'installed_disabled',
  'installed_enabled',
]);

export function parseMagpieLifecycleStatus(raw: unknown): MagpiePluginLifecycleStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.state !== 'string' || !VALID_LIFECYCLE_STATES.has(obj.state as MagpiePluginLifecycleState)) {
    return null;
  }
  const state = obj.state as MagpiePluginLifecycleState;
  const installed = typeof obj.installed === 'boolean' ? obj.installed : state !== 'not_installed';
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : state === 'installed_enabled';
  return {
    pluginId: 'magpie',
    state,
    installed,
    enabled,
    storeInitialized: obj.storeInitialized === true,
    hasLegacyConfig: obj.hasLegacyConfig === true,
    migratedFromLegacy: obj.migratedFromLegacy === true,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null,
  };
}

interface RawLifecycleResponse {
  ok?: boolean;
  lifecycle?: unknown;
  config?: PublicMagpiePluginConfig;
  error?: string;
  code?: string;
  message?: string;
}

async function fetchLifecycleJson(
  path: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: RawLifecycleResponse | null; error?: string; message?: string }> {
  try {
    const url = resolveHubApiUrl(path);
    const deadline = AbortSignal.timeout(15_000);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const res = await fetchWithAndroidLoopbackAuth(url, { ...init, signal });
    const raw = (await res.json().catch(() => null)) as RawLifecycleResponse | null;
    if (!raw || typeof raw !== 'object') {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: `HTTP_${res.status}`,
        message: `HTTP ${res.status}`,
      };
    }
    const errCode = typeof raw.code === 'string' && raw.code.trim()
      ? raw.code.trim()
      : typeof raw.error === 'string' && raw.error.trim()
        ? raw.error.trim()
        : undefined;
    const errMsg = typeof raw.message === 'string' && raw.message.trim()
      ? raw.message.trim()
      : errCode;
    if (!res.ok || raw.ok === false) {
      return {
        ok: false,
        status: res.status,
        data: raw,
        error: errCode ?? `HTTP_${res.status}`,
        message: errMsg ?? `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, data: raw };
  } catch (err) {
    const aborted = Boolean(init.signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
    return {
      ok: false,
      status: 0,
      data: null,
      error: aborted ? 'ABORTED' : 'NETWORK_ERROR',
      message: aborted ? '请求已取消' : (err instanceof Error ? err.message : '网络请求失败'),
    };
  }
}

export async function fetchMagpiePluginLifecycle(
  options?: MagpieLifecycleRequestOptions,
): Promise<MagpieLifecycleFetchResult> {
  const res = await fetchLifecycleJson('/v1/plugins/magpie/lifecycle', {
    signal: options?.signal,
  });
  const lifecycle = parseMagpieLifecycleStatus(res.data?.lifecycle);
  if (res.ok && lifecycle) {
    return {
      ok: true,
      supported: true,
      status: res.status,
      lifecycle,
    };
  }
  const isRouteMissing =
    (res.status === 404 || res.status === 405 || res.status === 501) &&
    !(res.error && res.error.startsWith('MAGPIE_'));
  return {
    ok: false,
    supported: !isRouteMissing && res.status !== 0,
    status: res.status,
    lifecycle: null,
    error: res.error ?? 'INVALID_LIFECYCLE_PAYLOAD',
    message: res.message ?? 'Invalid Magpie lifecycle response',
  };
}

async function postLifecycleTransition(
  path: string,
  body?: Record<string, unknown>,
  options?: MagpieLifecycleRequestOptions,
): Promise<MagpieLifecycleMutationResult> {
  const res = await fetchLifecycleJson(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: options?.signal,
  });
  const lifecycle = parseMagpieLifecycleStatus(res.data?.lifecycle);
  const config =
    res.data?.config && typeof res.data.config === 'object'
      ? res.data.config
      : null;
  if (res.ok && lifecycle) {
    return {
      ok: true,
      status: res.status,
      lifecycle,
      config,
    };
  }
  return {
    ok: false,
    status: res.status,
    lifecycle: null,
    config: null,
    error: res.error ?? 'LIFECYCLE_REQUEST_FAILED',
    message: res.message ?? res.error ?? 'Magpie lifecycle operation failed',
  };
}

export async function installMagpiePlugin(
  options?: MagpieLifecycleMutationOptions,
): Promise<MagpieLifecycleMutationResult> {
  const body = typeof options?.enabled === 'boolean' ? { enabled: options.enabled } : {};
  return postLifecycleTransition('/v1/plugins/magpie/lifecycle/install', body, options);
}

export async function migrateMagpieLegacyPlugin(
  options?: MagpieLifecycleMutationOptions,
): Promise<MagpieLifecycleMutationResult> {
  const body = typeof options?.enabled === 'boolean' ? { enabled: options.enabled } : {};
  return postLifecycleTransition('/v1/plugins/magpie/lifecycle/migrate', body, options);
}

export async function uninstallMagpiePlugin(
  options?: MagpieLifecycleRequestOptions,
): Promise<MagpieLifecycleMutationResult> {
  return postLifecycleTransition('/v1/plugins/magpie/lifecycle/uninstall', {}, options);
}
