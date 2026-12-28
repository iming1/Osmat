/**
 * Osmat — Canonical Android loopback authenticated fetch helper (`androidLoopbackFetch.ts`).
 * - Attaches `X-Osmat-Token` via `withAndroidLoopbackAuth` on Android loopback / local desktop hub URLs.
 * - On HTTP 401 `LOOPBACK_TOKEN_REQUIRED` from Android loopback URLs, coordinates a single-flight
 *   token refresh via `getAndroidLoopbackToken(true)` and retries the request at most once.
 * - Preserves each caller's `AbortSignal` across attempts without binding shared refresh state to any caller.
 * - Fails fast (returns original 401) for non-replayable bodies, non-matching 401s, or unchanged/empty tokens.
 * Author: Tanner
 */
import {
  getAndroidLoopbackToken,
  isAndroidLoopbackRequestUrl,
  withAndroidLoopbackAuth,
} from './productAndroidBridge';

let inFlightRefresh: { failedToken: string; promise: Promise<string> } | null = null;

export function isAndroidLoopbackTokenRequiredError(
  status: number,
  data: Record<string, unknown> | null,
  url: string,
): boolean {
  return status === 401 && isAndroidLoopbackRequestUrl(url) && data?.code === 'LOOPBACK_TOKEN_REQUIRED';
}

export function readLoopbackAuthTokenHeader(init: RequestInit): string {
  return new Headers(init.headers).get('X-Osmat-Token')?.trim() ?? '';
}

export async function readJsonObjectSafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isNonReplayableBody(body: BodyInit | null | undefined): boolean {
  if (body == null) return false;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return true;
  return typeof body === 'object' && typeof (body as { getReader?: unknown }).getReader === 'function';
}

/**
 * Coordinates concurrent Android loopback token refreshes with single-flight semantics per stale token.
 * Never binds shared refresh state to any individual caller's `AbortSignal`.
 */
export function refreshAndroidLoopbackTokenSingleFlight(failedToken: string): Promise<string> {
  if (inFlightRefresh && inFlightRefresh.failedToken === failedToken) {
    return inFlightRefresh.promise;
  }
  if (failedToken) {
    const cached = getAndroidLoopbackToken(false);
    if (cached && cached !== failedToken) {
      return Promise.resolve(cached);
    }
  }
  const promise = Promise.resolve()
    .then(() => getAndroidLoopbackToken(true))
    .finally(() => {
      if (inFlightRefresh?.promise === promise) {
        inFlightRefresh = null;
      }
    });
  inFlightRefresh = { failedToken, promise };
  return promise;
}

async function retryAndroidLoopbackAuthResponse(
  url: string,
  baseInit: RequestInit,
  authedInit: RequestInit,
  res: Response,
  doFetch: (targetUrl: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  if (res.status !== 401 || baseInit.signal?.aborted || isNonReplayableBody(baseInit.body)) {
    return res;
  }

  const data = await readJsonObjectSafe(res.clone());
  if (baseInit.signal?.aborted || !isAndroidLoopbackTokenRequiredError(res.status, data, url)) {
    return res;
  }

  const failedToken = readLoopbackAuthTokenHeader(authedInit);
  const refreshedToken = await refreshAndroidLoopbackTokenSingleFlight(failedToken);
  if (baseInit.signal?.aborted || !refreshedToken || refreshedToken === failedToken) {
    return res;
  }

  const retryHeaders = new Headers(baseInit.headers);
  retryHeaders.set('X-Osmat-Token', refreshedToken);
  return doFetch(url, { ...baseInit, headers: retryHeaders });
}

export function fetchWithAndroidLoopbackAuth(
  url: string,
  baseInit: RequestInit = {},
  doFetch: (targetUrl: string, init: RequestInit) => Promise<Response> = (targetUrl, init) =>
    globalThis.fetch(targetUrl, init),
): Promise<Response> {
  const authedInit = withAndroidLoopbackAuth(url, baseInit);
  const firstAttempt = doFetch(url, authedInit);
  if (!isAndroidLoopbackRequestUrl(url)) return firstAttempt;
  return firstAttempt.then((res) =>
    res.status === 401
      ? retryAndroidLoopbackAuthResponse(url, baseInit, authedInit, res, doFetch)
      : res,
  );
}
