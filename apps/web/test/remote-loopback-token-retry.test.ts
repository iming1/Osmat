/**
 * Regression tests for Android loopback 401 `LOOPBACK_TOKEN_REQUIRED` refresh & retry
 * across `fetchRemoteSessionsSnapshot`, `fetchWakeSessionSummaries`, and `createGuardedStreamFetch`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';
import { createGuardedStreamFetch, HUB_TOKEN_READY_EVENT } from '../src/lib/remoteStreamGuard';
import { getAndroidLoopbackToken } from '../src/state/productAndroidBridge';
import { fetchWakeSessionSummaries } from '../src/state/useProductStoreAux';

function createLoopbackWindow(getToken: () => string) {
  const listeners = new Map<string, Set<{ fn: EventListener; once: boolean }>>();
  const dispatched: string[] = [];
  const bridge = {
    getLoopbackToken: () => getToken(),
  };
  return {
    dispatched,
    OsmatAndroidBridge: bridge,
    location: {
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: '4391',
      origin: 'http://127.0.0.1:4391',
      pathname: '/',
      search: '',
      hash: '',
    },
    history: {
      state: null,
      replaceState: vi.fn(),
    },
    addEventListener(type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add({ fn, once: typeof opts === 'object' ? Boolean(opts?.once) : false });
    },
    removeEventListener(type: string, fn: EventListener) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    dispatchEvent(event: Event) {
      dispatched.push(event.type);
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(event);
      }
      return true;
    },
  };
}

function loopbackTokenRequiredResponse(): Response {
  return new Response(
    JSON.stringify({ code: 'LOOPBACK_TOKEN_REQUIRED', message: 'Loopback token required' }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );
}

describe('Android loopback token retry across remote fetch, wake sync, and SSE guard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rotates and recovers with HTTP 200 across fetchRemoteSessionsSnapshot, fetchWakeSessionSummaries, and createGuardedStreamFetch', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    // 1) fetchRemoteSessionsSnapshot recovers after token rotation
    let remoteToken = 'stale-remote-1';
    const remoteWin = createLoopbackWindow(() => remoteToken);
    vi.stubGlobal('window', remoteWin);
    expect(getAndroidLoopbackToken()).toBe('stale-remote-1');
    remoteToken = 'fresh-remote-2';

    const remoteSeenTokens: string[] = [];
    const remoteFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      remoteSeenTokens.push(tok);
      if (tok !== 'fresh-remote-2') return loopbackTokenRequiredResponse();
      return new Response(
        JSON.stringify({
          cursor: 12,
          runners: [{ runner_id: 'r-1', online: true }],
          sessions: [{ hub_session_id: 'hs-1', runner_id: 'r-1', title: 'Recovered Remote' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', remoteFetch);

    const snapshot = await fetchRemoteSessionsSnapshot();
    expect(remoteSeenTokens).toEqual(['stale-remote-1', 'fresh-remote-2']);
    expect(snapshot.configured).toBe(true);
    expect(snapshot.gateway).toBeUndefined();
    expect(snapshot.sessions.map((s) => s.hubSessionId)).toEqual(['hs-1']);
    expect(remoteWin.dispatched).toContain(HUB_TOKEN_READY_EVENT);

    // 2) fetchWakeSessionSummaries recovers after token rotation
    let wakeToken = 'stale-wake-1';
    const wakeWin = createLoopbackWindow(() => wakeToken);
    vi.stubGlobal('window', wakeWin);
    expect(getAndroidLoopbackToken()).toBe('stale-wake-1');
    wakeToken = 'fresh-wake-2';

    const wakeSeenTokens: string[] = [];
    const wakeFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      wakeSeenTokens.push(tok);
      if (tok !== 'fresh-wake-2') return loopbackTokenRequiredResponse();
      return new Response(
        JSON.stringify({
          sessions: [{ id: 'android-s1', title: 'Wake Synced', updatedAt: 1_700_000_000_000 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', wakeFetch);

    const summaries = await fetchWakeSessionSummaries('android-standalone');
    expect(wakeSeenTokens).toEqual(['stale-wake-1', 'fresh-wake-2']);
    expect(summaries).not.toBeNull();
    expect(summaries?.map((s) => s.sessionId)).toEqual(['android-s1']);
    expect(wakeWin.dispatched).toContain(HUB_TOKEN_READY_EVENT);

    // 3) createGuardedStreamFetch recovers after token rotation
    let streamToken = 'stale-stream-1';
    const streamWin = createLoopbackWindow(() => streamToken);
    vi.stubGlobal('window', streamWin);
    expect(getAndroidLoopbackToken()).toBe('stale-stream-1');
    streamToken = 'fresh-stream-2';

    const streamSeenTokens: string[] = [];
    const streamBaseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      streamSeenTokens.push(tok);
      if (tok !== 'fresh-stream-2') return loopbackTokenRequiredResponse();
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const guarded = createGuardedStreamFetch(streamBaseFetch);
    const streamRes = await guarded('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'stale-stream-1' },
    });
    expect(streamRes.status).toBe(200);
    expect(streamSeenTokens).toEqual(['stale-stream-1', 'fresh-stream-2']);
    expect(streamWin.dispatched).toContain(HUB_TOKEN_READY_EVENT);
  });

  it('fails fast with 401 without extra retries when bridge token is unchanged or empty', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    // Case A: unchanged bridge token across all three paths
    const unchangedWin = createLoopbackWindow(() => 'stuck-token');
    vi.stubGlobal('window', unchangedWin);
    expect(getAndroidLoopbackToken()).toBe('stuck-token');

    const unchangedFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    vi.stubGlobal('fetch', unchangedFetch);

    const snapUnchanged = await fetchRemoteSessionsSnapshot();
    expect(unchangedFetch).toHaveBeenCalledTimes(1);
    expect(snapUnchanged.gateway).toMatchObject({
      state: 'unavailable',
      status: 401,
      error: 'LOOPBACK_TOKEN_REQUIRED',
      authError: true,
    });

    unchangedFetch.mockClear();
    const wakeUnchanged = await fetchWakeSessionSummaries('android-standalone');
    expect(unchangedFetch).toHaveBeenCalledTimes(1);
    expect(wakeUnchanged).toBeNull();

    const streamUnchangedBase = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    const guardedUnchanged = createGuardedStreamFetch(streamUnchangedBase);
    const streamUnchangedRes = await guardedUnchanged('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'stuck-token' },
    });
    expect(streamUnchangedBase).toHaveBeenCalledTimes(1);
    expect(streamUnchangedRes.status).toBe(401);

    // Case B: empty bridge token on refresh fails fast across all three paths
    let rotatingToEmpty = 'stale-before-empty';
    const emptyWin = createLoopbackWindow(() => rotatingToEmpty);
    vi.stubGlobal('window', emptyWin);
    expect(getAndroidLoopbackToken()).toBe('stale-before-empty');
    rotatingToEmpty = '';

    const emptyFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    vi.stubGlobal('fetch', emptyFetch);

    const snapEmpty = await fetchRemoteSessionsSnapshot();
    expect(emptyFetch).toHaveBeenCalledTimes(1);
    expect(snapEmpty.gateway).toMatchObject({
      state: 'unavailable',
      status: 401,
      error: 'LOOPBACK_TOKEN_REQUIRED',
      authError: true,
    });

    emptyFetch.mockClear();
    const wakeEmpty = await fetchWakeSessionSummaries('android-standalone');
    expect(emptyFetch).toHaveBeenCalledTimes(1);
    expect(wakeEmpty).toBeNull();

    const streamEmptyBase = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    const guardedEmpty = createGuardedStreamFetch(streamEmptyBase);
    const streamEmptyRes = await guardedEmpty('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'stale-before-empty' },
    });
    expect(streamEmptyBase).toHaveBeenCalledTimes(1);
    expect(streamEmptyRes.status).toBe(401);
  });

  it('keeps auth pause behavior for non-loopback 401 responses without loopback retry', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    vi.stubGlobal('window', {
      location: {
        protocol: 'https:',
        hostname: 'gateway.example.com',
        port: '',
        origin: 'https://gateway.example.com',
        pathname: '/',
        search: '',
        hash: '',
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    const remoteFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    vi.stubGlobal('fetch', remoteFetch);

    const snapshot = await fetchRemoteSessionsSnapshot();
    expect(remoteFetch).toHaveBeenCalledTimes(1);
    expect(snapshot.gateway).toMatchObject({
      state: 'unavailable',
      status: 401,
      authError: true,
    });

    const streamBaseFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const guarded = createGuardedStreamFetch(streamBaseFetch);

    const first = await guarded('https://gateway.example.com/v3/remote/stream', {
      headers: { Authorization: 'Bearer remote-jwt' },
    });
    expect(first.status).toBe(401);
    expect(streamBaseFetch).toHaveBeenCalledTimes(1);

    const secondPromise = guarded('https://gateway.example.com/v3/remote/stream', {
      headers: { Authorization: 'Bearer remote-jwt' },
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(streamBaseFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const second = await secondPromise;
    expect(second.status).toBe(401);
    expect(streamBaseFetch).toHaveBeenCalledTimes(2);
  });

  it('blocks subsequent stream attempts on the refreshed signature (effectiveSig) when the retried request still returns 401', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    let currentToken = 'stale-sig-1';
    const win = createLoopbackWindow(() => currentToken);
    vi.stubGlobal('window', win);
    expect(getAndroidLoopbackToken()).toBe('stale-sig-1');
    currentToken = 'refreshed-sig-2';

    const seenTokens: string[] = [];
    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      seenTokens.push(new Headers(init?.headers).get('x-osmat-token') ?? '');
      return loopbackTokenRequiredResponse();
    });
    const guarded = createGuardedStreamFetch(baseFetch);

    // Attempt 1 sends stale-sig-1 -> 401 -> rotates to refreshed-sig-2 -> retry also returns 401.
    const first = await guarded('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'stale-sig-1' },
    });
    expect(first.status).toBe(401);
    expect(seenTokens).toEqual(['stale-sig-1', 'refreshed-sig-2']);

    // Next attempt carrying refreshed-sig-2 matches effectiveSig and must pause for 45s.
    const pausedPromise = guarded('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'refreshed-sig-2' },
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(baseFetch).toHaveBeenCalledTimes(2);

    // Bounded probe fires at 45s with refreshed-sig-2 (token unchanged -> fails fast with 1 call).
    await vi.advanceTimersByTimeAsync(1);
    const probeRes = await pausedPromise;
    expect(probeRes.status).toBe(401);
    expect(baseFetch).toHaveBeenCalledTimes(3);
    expect(seenTokens).toEqual(['stale-sig-1', 'refreshed-sig-2', 'refreshed-sig-2']);

    // A genuinely new token signature bypasses the block immediately.
    currentToken = 'newest-sig-3';
    baseFetch.mockImplementationOnce(async (_input, init) => {
      seenTokens.push(new Headers(init?.headers).get('x-osmat-token') ?? '');
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const recovered = await guarded('http://127.0.0.1:4391/v3/remote/stream', {
      headers: { 'X-Osmat-Token': 'newest-sig-3' },
    });
    expect(recovered.status).toBe(200);
    expect(seenTokens).toEqual(['stale-sig-1', 'refreshed-sig-2', 'refreshed-sig-2', 'newest-sig-3']);
  });
});
