/**
 * Regression tests for unified read-guard headerless 429 exponential backoff,
 * longer-cooldown preservation, stale-request fencing across account/endpoint switches,
 * SSE 401/403 auth propagation, and Android loopback token refresh.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  bindRateLimitCooldown,
  createRateLimitCooldownTracker,
  DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS,
} from '../src/lib/rateLimitCooldown';
import { applyRemoteReadGuard } from '../src/lib/remoteReadGuard';
import { createGuardedStreamFetch, HUB_TOKEN_READY_EVENT } from '../src/lib/remoteStreamGuard';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import { readRemoteHistory } from '../src/state/agentHubHistory';
import { clearCachedRemoteSessionEvents, createRemotePreloader } from '../src/state/agentHubPreload';
import { hydrateRunnersHello, type RunnerHelloHydrationDeps } from '../src/state/agentHubRunnerHello';
import { createTimerBag } from '../src/state/ephemeralStores';
import { getAndroidLoopbackToken } from '../src/state/productAndroidBridge';

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    online: true,
    localDirect: false,
    hostGeneration: 'gen-1',
    workspaces: ['/ws'],
    workspaceLabels: { '/ws': 'ws' },
    remoteFsSupported: true,
    codexTurnSteer: false,
    candidates: [],
    pendingApprovals: [],
    pendingQuestions: [],
    hasFullDiscovery: false,
  };
}

function makeSession(runnerId: string, hubSessionId: string): RemoteSessionInfo {
  return {
    hubSessionId,
    runnerId,
    title: `Session ${hubSessionId}`,
    agent: 'codex',
    workspacePath: '/ws',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    gatewayHistory: true,
    providerSessionId: `prov-${hubSessionId}`,
    lastActivityAtMs: 1_700_000_000_000,
  };
}

function createLoopbackWindow(getToken: () => string) {
  const listeners = new Map<string, Set<{ fn: EventListener; once: boolean }>>();
  return {
    OsmatAndroidBridge: { getLoopbackToken: () => getToken() },
    location: {
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: '4391',
      origin: 'http://127.0.0.1:4391',
      pathname: '/',
      search: '',
      hash: '',
    },
    history: { state: null, replaceState: vi.fn() },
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

describe('unified remoteReadGuard 429 backoff, stale-request fencing, SSE auth, and loopback refresh', () => {
  afterEach(() => {
    clearCachedRemoteSessionEvents();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('escalates consecutive headerless 429s through applyRemoteReadGuard without duplicate accounting and preserves longer cooldowns', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const tracker = createRateLimitCooldownTracker();
    const bound = bindRateLimitCooldown(tracker, 'ep-a');
    const onRateLimited = vi.fn((ms: number) => { bound.onRateLimited(ms); });
    const onHeaderlessRateLimited = vi.fn(() => { bound.onHeaderlessRateLimited(); });

    // Consecutive headerless 429s: 5s -> 10s -> 20s, calling only onHeaderlessRateLimited
    applyRemoteReadGuard({ status: 429 }, { onRateLimited, onHeaderlessRateLimited });
    expect(onRateLimited).not.toHaveBeenCalled();
    expect(onHeaderlessRateLimited).toHaveBeenCalledTimes(1);
    expect(tracker.getRemainingMs('ep-a')).toBe(DEFAULT_HEADERLESS_RATE_LIMIT_BASE_MS);

    vi.advanceTimersByTime(5_000);
    applyRemoteReadGuard({ status: 429 }, { onRateLimited, onHeaderlessRateLimited });
    expect(onRateLimited).not.toHaveBeenCalled();
    expect(onHeaderlessRateLimited).toHaveBeenCalledTimes(2);
    expect(tracker.getRemainingMs('ep-a')).toBe(10_000);

    vi.advanceTimersByTime(10_000);
    applyRemoteReadGuard({ status: 429 }, { onRateLimited, onHeaderlessRateLimited });
    expect(onHeaderlessRateLimited).toHaveBeenCalledTimes(3);
    expect(tracker.getRemainingMs('ep-a')).toBe(20_000);

    // Explicit longer Retry-After (60s) is preserved even if a headerless or shorter 429 follows
    applyRemoteReadGuard({ status: 429, retryAfterMs: 60_000 }, { onRateLimited, onHeaderlessRateLimited });
    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(onRateLimited).toHaveBeenCalledWith(60_000);
    expect(tracker.getRemainingMs('ep-a')).toBe(60_000);

    vi.advanceTimersByTime(2_000);
    applyRemoteReadGuard({ status: 429 }, { onRateLimited, onHeaderlessRateLimited });
    expect(tracker.getRemainingMs('ep-a')).toBe(58_000);

    applyRemoteReadGuard({ status: 429, retryAfterMs: 5_000 }, { onRateLimited, onHeaderlessRateLimited });
    expect(tracker.getRemainingMs('ep-a')).toBe(58_000);
  });

  it('escalates consecutive headerless 429s through hydrateRunnersHello and readRemoteHistory', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const tracker = createRateLimitCooldownTracker();
    const bound = bindRateLimitCooldown(tracker, 'ep-read');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'rate_limited' }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )));

    const runner = makeRunner('r-1');
    const session = makeSession('r-1', 'h-1');
    const deps: RunnerHelloHydrationDeps = {
      helloEpochRef: { current: 1 },
      helloTrackerRef: { current: createRunnerHelloTracker() },
      timersRef: { current: createTimerBag() },
      runnersRef: { current: [runner] },
      sessionsRef: { current: [session] },
      globalCursorRef: { current: 0 },
      fromCacheRef: { current: false },
      shouldSkipRemote: () => false,
      onRateLimited: (ms) => { bound.onRateLimited(ms); },
      onHeaderlessRateLimited: () => { bound.onHeaderlessRateLimited(); },
      setRunners: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      writeCache: vi.fn(),
    };

    hydrateRunnersHello(['r-1'], true, false, deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getRemainingMs('ep-read')).toBe(5_000);

    vi.advanceTimersByTime(5_000);
    const histRes = await readRemoteHistory(
      { runnerId: 'r-1', hubSessionId: 'h-1' },
      null,
      new AbortController().signal,
      () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set(), streamConnected: true }),
      undefined,
      false,
      false,
      false,
      {
        onRateLimited: (ms) => { bound.onRateLimited(ms); },
        onHeaderlessRateLimited: () => { bound.onHeaderlessRateLimited(); },
      },
    );
    expect(histRes).toBeNull();
    expect(tracker.getRemainingMs('ep-read')).toBe(10_000);
  });

  it('ignores late 401/429 responses from /hello, history, preloader, and SSE after account switch or abort', async () => {
    const onAuthError = vi.fn();
    const onRateLimited = vi.fn();
    const onHeaderlessRateLimited = vi.fn();

    // 1) Late /hello 401 after helloEpochRef bumps
    let resolveHello!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveHello = resolve; })));
    const helloEpochRef = { current: 1 };
    const runner = makeRunner('r-stale');
    const session = makeSession('r-stale', 'h-stale');
    hydrateRunnersHello(['r-stale'], true, false, {
      helloEpochRef,
      helloTrackerRef: { current: createRunnerHelloTracker() },
      timersRef: { current: createTimerBag() },
      runnersRef: { current: [runner] },
      sessionsRef: { current: [session] },
      globalCursorRef: { current: 0 },
      fromCacheRef: { current: false },
      shouldSkipRemote: () => false,
      onAuthError,
      onRateLimited,
      onHeaderlessRateLimited,
      setRunners: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      writeCache: vi.fn(),
    });
    helloEpochRef.current = 2; // Account switched while /hello in flight
    resolveHello(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(onAuthError).not.toHaveBeenCalled();

    // 2) Late readRemoteHistory 429 after AbortController aborts
    let resolveHist!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveHist = resolve; })));
    const histCtrl = new AbortController();
    const histPromise = readRemoteHistory(
      { runnerId: 'r-stale', hubSessionId: 'h-stale' },
      null,
      histCtrl.signal,
      () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set(), streamConnected: true }),
      undefined,
      false,
      false,
      false,
      { onAuthError, onRateLimited, onHeaderlessRateLimited },
    );
    histCtrl.abort();
    resolveHist(new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json' } }));
    expect(await histPromise).toBeNull();
    expect(onHeaderlessRateLimited).not.toHaveBeenCalled();

    // 3) Late createRemotePreloader 401 after clearCachedRemoteSessionEvents() (account switch)
    let resolvePreload!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolvePreload = resolve; })));
    const preloader = createRemotePreloader(
      () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set(), streamConnected: true }),
      { isCoolingDown: () => false, isAuthPaused: () => false, onAuthError, onRateLimited, onHeaderlessRateLimited },
    );
    preloader.warm({ runnerId: 'r-stale', hubSessionId: 'h-stale' });
    clearCachedRemoteSessionEvents();
    resolvePreload(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(onAuthError).not.toHaveBeenCalled();

    // 4) Late createGuardedStreamFetch 401/429 after resetAuthBlock()
    const onStreamAuth = vi.fn();
    const onStreamRateLimit = vi.fn();
    let resolveStream!: (res: Response) => void;
    const streamFetch = createGuardedStreamFetch(
      () => new Promise<Response>((resolve) => { resolveStream = resolve; }),
      { onAuthStatus: onStreamAuth, onRateLimited: onStreamRateLimit },
    );
    const pendingStream = streamFetch('https://gw.example/v3/remote/stream', { headers: { authorization: 'Bearer old' } });
    streamFetch.resetAuthBlock();
    onStreamAuth.mockClear();
    resolveStream(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }));
    const lateRes = await pendingStream;
    expect(lateRes.status).toBe(401);
    expect(onStreamAuth).not.toHaveBeenCalled();
    expect(onStreamRateLimit).not.toHaveBeenCalled();
  });

  it('propagates SSE 401/403 auth pause and recovers via Android loopback token refresh without false auth pause', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    // 1) Android loopback 401 LOOPBACK_TOKEN_REQUIRED refreshes token and succeeds with 200 (no auth pause)
    let token = 'loopback-v1';
    const win = createLoopbackWindow(() => token);
    vi.stubGlobal('window', win);
    expect(getAndroidLoopbackToken()).toBe('loopback-v1');
    token = 'loopback-v2';

    const onAuthStatus = vi.fn();
    const seenTokens: string[] = [];
    const guarded = createGuardedStreamFetch(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      seenTokens.push(tok);
      if (tok !== 'loopback-v2') {
        return new Response(
          JSON.stringify({ code: 'LOOPBACK_TOKEN_REQUIRED', message: 'Loopback token required' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, { onAuthStatus });

    const okRes = await guarded('http://127.0.0.1:4391/v3/remote/stream', {});
    expect(okRes.status).toBe(200);
    expect(seenTokens).toEqual(['loopback-v1', 'loopback-v2']);
    expect(onAuthStatus).not.toHaveBeenCalledWith(true);

    // 2) Persistent 403 pauses auth and resumes on osmat:hub-token-ready
    onAuthStatus.mockClear();
    const failingGuarded = createGuardedStreamFetch(
      async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } }),
      { onAuthStatus },
    );
    const res403 = await failingGuarded('https://gw.example/v3/remote/stream', { headers: { authorization: 'Bearer bad' } });
    expect(res403.status).toBe(403);
    expect(onAuthStatus).toHaveBeenCalledWith(true);

    const blockedAttempt = failingGuarded('https://gw.example/v3/remote/stream', { headers: { authorization: 'Bearer bad' } });
    await Promise.resolve();
    win.dispatchEvent(new Event(HUB_TOKEN_READY_EVENT));
    await expect(blockedAttempt).rejects.toThrow(/Stream auth refreshed/);
    expect(onAuthStatus).toHaveBeenLastCalledWith(false);
  });
});
