import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAndroidLoopbackToken,
  resetAndroidLoopbackTokenCacheForTest,
} from '../src/state/productAndroidBridge';
import { setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import { searchProductSessions } from '../src/state/sessionSearchClient';

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installAndroidWindow(getLoopbackToken: () => string) {
  const storage = createMockStorage();
  const win = {
    location: {
      origin: 'http://127.0.0.1:4391',
      hostname: '127.0.0.1',
      protocol: 'http:',
      port: '4391',
      pathname: '/',
      search: '',
      hash: '',
    },
    history: { state: null, replaceState: vi.fn() },
    localStorage: storage,
    dispatchEvent: vi.fn(() => true),
    OsmatAndroidBridge: { getLoopbackToken },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', win);
  return { win, storage };
}

function installDesktopWindow(origin = 'https://hub.example.test') {
  const parsed = new URL(origin);
  const storage = createMockStorage();
  const win = {
    location: {
      origin: parsed.origin,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
      port: parsed.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    history: { state: null, replaceState: vi.fn() },
    localStorage: storage,
    dispatchEvent: vi.fn(() => true),
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', win);
  return { win, storage };
}

afterEach(() => {
  vi.useRealTimers();
  setStoredGatewayBaseUrl('');
  resetAndroidLoopbackTokenCacheForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('searchProductSessions Android loopback 401 token retry', () => {
  it('refreshes rotated Android loopback token and retries once after 401 LOOPBACK_TOKEN_REQUIRED', async () => {
    let bridgeToken = 'tok-stale-v1';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-stale-v1');
    bridgeToken = 'tok-rotated-v2';

    const seenTokens: Array<string | null> = [];
    const seenMethods: Array<string | undefined> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tok = new Headers(init?.headers).get('X-Osmat-Token');
      seenTokens.push(tok);
      seenMethods.push(init?.method);
      if (tok === 'tok-stale-v1') {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return makeJsonResponse({
        ok: true,
        query: 'SQLite',
        hits: [
          {
            sessionId: 'sess-android-1',
            title: 'Android 回环搜索恢复',
            updatedAt: '2026-12-26T10:00:00.000Z',
            snippet: 'SQLite FTS5 命中',
            entryId: 'entry-7',
          },
        ],
        count: 1,
        offset: 0,
        limit: 20,
      }, 200);
    }));

    const res = await searchProductSessions({
      query: 'SQLite',
      connectionMode: 'android-standalone',
    });

    expect(seenTokens).toEqual(['tok-stale-v1', 'tok-rotated-v2']);
    expect(seenMethods).toEqual(['GET', 'GET']);
    expect(res).toEqual({
      ok: true,
      query: 'SQLite',
      hits: [
        {
          sessionId: 'sess-android-1',
          title: 'Android 回环搜索恢复',
          updatedAt: '2026-12-26T10:00:00.000Z',
          snippet: 'SQLite FTS5 命中',
          entryId: 'entry-7',
        },
      ],
      count: 1,
      offset: 0,
      limit: 20,
      status: 200,
    });
  });

  it('does not retry when the bridge token is unchanged and caps retry to once when still 401', async () => {
    let bridgeToken = 'tok-unchanged';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-unchanged');

    const unchangedCalls: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      unchangedCalls.push(new Headers(init?.headers).get('X-Osmat-Token'));
      return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
    }));

    const failSame = await searchProductSessions({
      query: 'keepalive',
      connectionMode: 'android-standalone',
    });
    expect(failSame.ok).toBe(false);
    expect(failSame.status).toBe(401);
    expect(failSame.hits).toEqual([]);
    expect(unchangedCalls).toEqual(['tok-unchanged']);

    bridgeToken = 'tok-still-invalid';
    const boundedCalls: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      boundedCalls.push(new Headers(init?.headers).get('X-Osmat-Token'));
      return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
    }));

    const failBounded = await searchProductSessions({
      query: 'keepalive',
      connectionMode: 'android-standalone',
    });
    expect(failBounded.ok).toBe(false);
    expect(failBounded.status).toBe(401);
    expect(boundedCalls).toEqual(['tok-unchanged', 'tok-still-invalid']);
  });

  it('does not retry on non-loopback 401 or Android loopback 401 without LOOPBACK_TOKEN_REQUIRED', async () => {
    installDesktopWindow('https://hub.example.test');
    const desktopFetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401),
    );
    vi.stubGlobal('fetch', desktopFetch);

    const desktopRes = await searchProductSessions({
      query: 'remote',
      connectionMode: 'server-hub',
    });
    expect(desktopRes.ok).toBe(false);
    expect(desktopRes.status).toBe(401);
    expect(desktopFetch).toHaveBeenCalledTimes(1);

    let bridgeToken = 'tok-a';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-a');
    bridgeToken = 'tok-b';

    const nonLoopbackCodeFetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, error: 'unauthorized', code: 'OTHER_AUTH_ERROR' }, 401),
    );
    vi.stubGlobal('fetch', nonLoopbackCodeFetch);

    const otherErrRes = await searchProductSessions({
      query: 'remote',
      connectionMode: 'android-standalone',
    });
    expect(otherErrRes.ok).toBe(false);
    expect(otherErrRes.status).toBe(401);
    expect(nonLoopbackCodeFetch).toHaveBeenCalledTimes(1);
  });

  it('preserves caller AbortSignal during retry and respects SEARCH_TIMEOUT_MS', async () => {
    let bridgeToken = 'tok-abort-v1';
    installAndroidWindow(() => bridgeToken);
    expect(getAndroidLoopbackToken()).toBe('tok-abort-v1');
    bridgeToken = 'tok-abort-v2';

    const callerCtrl = new AbortController();
    let callIdx = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callIdx += 1;
      if (callIdx === 1) {
        return makeJsonResponse({ ok: false, error: 'unauthorized', code: 'LOOPBACK_TOKEN_REQUIRED' }, 401);
      }
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        callerCtrl.abort();
      });
    }));

    const abortedRes = await searchProductSessions({
      query: 'abort-during-retry',
      connectionMode: 'android-standalone',
      signal: callerCtrl.signal,
    });
    expect(callIdx).toBe(2);
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.status).toBe(0);
    expect(abortedRes.aborted).toBe(true);

    vi.useFakeTimers();
    let timeoutSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      timeoutSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true });
      });
    }));

    const pending = searchProductSessions({
      query: 'slow-search',
      connectionMode: 'android-standalone',
    });
    expect(timeoutSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    const timedOutRes = await pending;
    expect(timeoutSignal?.aborted).toBe(true);
    expect(timedOutRes.ok).toBe(false);
    expect(timedOutRes.status).toBe(0);
    expect(timedOutRes.aborted).toBe(false);
  });
});
