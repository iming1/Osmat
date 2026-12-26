/**
 * Lightweight Gateway Boot Auth-Hint & Single-Flight Sessions Preload (`gatewayBootPreload.ts`).
 * - Stores only a non-sensitive boolean hint in `localStorage` (never reads HttpOnly cookies).
 * - Overlaps `GET /v3/remote/sessions` with `GET /v1/auth/me` for returning signed-in browsers.
 * - Never binds the shared preload `fetch` to a single consumer `AbortSignal`.
 * - Enforces strict tenant isolation by binding to the verified tenant scope and discarding on
 *   sign-out, 401, auth expiry, or `clearPlatformTenantCaches()`.
 * - Intentionally free of store, i18n, and `@xiaoran7/agenthub-remote-core` imports to keep the
 *   pre-auth gateway entry chunk minimal.
 * Author: Tanner
 */
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

export const GATEWAY_AUTH_HINT_STORAGE_KEY = 'osmat.v1.gateway-auth-hint';
const PRELOAD_TIMEOUT_MS = 22_000;

export interface GatewayPreloadedSessionsResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
}

interface PendingPreloadEntry {
  generation: number;
  promise: Promise<GatewayPreloadedSessionsResponse | null>;
  scope: string;
  consumed: boolean;
}

let preloadGeneration = 0;
let pendingPreload: PendingPreloadEntry | null = null;

function safeLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function isGatewayAuthTokenRoute(pathname: string): boolean {
  return (
    pathname === '/verify-email' ||
    pathname.startsWith('/verify-email/') ||
    pathname === '/reset-password' ||
    pathname.startsWith('/reset-password/')
  );
}

export function hasGatewayAuthHint(): boolean {
  try {
    return safeLocalStorage()?.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markGatewayAuthHint(): void {
  try {
    safeLocalStorage()?.setItem(GATEWAY_AUTH_HINT_STORAGE_KEY, '1');
  } catch { /* ignore storage restrictions */ }
}

export function clearGatewayAuthHint(): void {
  try {
    safeLocalStorage()?.removeItem(GATEWAY_AUTH_HINT_STORAGE_KEY);
  } catch { /* ignore storage restrictions */ }
}

export function discardGatewayBootPreload(): void {
  preloadGeneration += 1;
  pendingPreload = null;
}

export function startGatewaySessionsPreload(): Promise<GatewayPreloadedSessionsResponse | null> {
  if (pendingPreload && !pendingPreload.consumed && pendingPreload.generation === preloadGeneration) {
    return pendingPreload.promise;
  }
  const generation = preloadGeneration;
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(PRELOAD_TIMEOUT_MS)
      : undefined;

  const promise = (async (): Promise<GatewayPreloadedSessionsResponse | null> => {
    try {
      const res = await fetch('/v3/remote/sessions', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      if (generation !== preloadGeneration) return null;
      if (!res.ok) {
        return { ok: false, status: res.status, data: null };
      }
      const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      if (contentType && !contentType.includes('application/json')) {
        return { ok: false, status: res.status, data: null };
      }
      const raw = (await res.json()) as Record<string, unknown> | null;
      if (generation !== preloadGeneration || !raw || typeof raw !== 'object') return null;
      return { ok: true, status: res.status, data: raw };
    } catch {
      return null;
    }
  })();

  pendingPreload = { generation, promise, scope: '', consumed: false };
  return promise;
}

export function bindGatewaySessionsPreloadScope(scope: string): void {
  if (!scope) {
    discardGatewayBootPreload();
    return;
  }
  if (pendingPreload && pendingPreload.generation === preloadGeneration && !pendingPreload.consumed) {
    pendingPreload.scope = scope;
  }
}

function awaitWithCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? null : value);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

export function hasMatchingGatewaySessionsPreload(expectedScope: string): boolean {
  if (!expectedScope) return false;
  const entry = pendingPreload;
  return Boolean(entry && !entry.consumed && entry.generation === preloadGeneration && entry.scope === expectedScope);
}

export async function consumeGatewaySessionsPreload(
  expectedScope: string,
  signal?: AbortSignal,
): Promise<GatewayPreloadedSessionsResponse | null> {
  if (!expectedScope || signal?.aborted) return null;
  const entry = pendingPreload;
  if (!entry || entry.consumed || entry.generation !== preloadGeneration || entry.scope !== expectedScope) {
    return null;
  }
  entry.consumed = true;
  pendingPreload = null;
  const result = await awaitWithCallerAbort(entry.promise, signal);
  if (entry.generation !== preloadGeneration || !result?.ok || !result.data) {
    return null;
  }
  return result;
}

export function maybeStartGatewayBootPreload(pathname: string, onBootPreload?: () => unknown): boolean {
  if (isGatewayAuthTokenRoute(pathname) || !hasGatewayAuthHint()) return false;
  void onBootPreload?.();
  void startGatewaySessionsPreload();
  return true;
}

registerPlatformTenantCacheResetHook(() => {
  clearGatewayAuthHint();
  discardGatewayBootPreload();
});
