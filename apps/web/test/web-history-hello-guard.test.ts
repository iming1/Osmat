/**
 * Regression tests for auth (401/403) and rate-limit (headered/headerless 429) read guards
 * across `remoteReadGuard`, `readRemoteHistory`, `fetchRemoteRunnerHello`, `hydrateRunnersHello`,
 * `createRemotePreloader`, and `dispatchRemoteCommand` control using dual local HTTP endpoints.
 * Author: Tanner
 */
import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RETRY_AFTER_CAP_MS } from '@osmat/plugins';
import {
  dispatchRemoteCommand,
  fetchRemoteRunnerHello,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { bindRateLimitCooldown, createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import {
  applyRemoteReadGuard,
  classifyRemoteReadGuard,
  DEFAULT_HEADERLESS_429_BACKOFF_MS,
  resolveRateLimitRetryAfterMs,
} from '../src/lib/remoteReadGuard';
import { createAuthPauseGuard, HUB_TOKEN_READY_EVENT } from '../src/lib/remoteStreamGuard';
import { readRemoteHistory } from '../src/state/agentHubHistory';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import { clearCachedRemoteSessionEvents, createRemotePreloader, peekRemoteSession } from '../src/state/agentHubPreload';
import { hydrateRunnersHello, type RunnerHelloHydrationDeps } from '../src/state/agentHubRunnerHello';
import { createTimerBag } from '../src/state/ephemeralStores';

type FaultMode =
  | { kind: 'ok' }
  | { kind: 'status'; status: number; retryAfter?: string }
  | { kind: 'events-status'; status: number; retryAfter?: string }
  | { kind: 'slow'; delayMs: number }
  | { kind: 'indeterminate-cmd' };

function makeRunner(id: string, localDirect: boolean): RemoteRunnerInfo {
  return {
    id,
    online: true,
    localDirect,
    hostGeneration: 'gen-1',
    workspaces: ['/ws'],
    workspaceLabels: { '/ws': 'ws' },
    remoteFsSupported: true,
    codexTurnSteer: false,
    candidates: [],
    pendingApprovals: [],
    pendingQuestions: [],
    hasFullDiscovery: true,
  };
}

function makeSession(runnerId: string, hubSessionId: string, opts?: { gatewayHistory?: boolean; providerSessionId?: string }): RemoteSessionInfo {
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
    gatewayHistory: opts?.gatewayHistory ?? true,
    providerSessionId: opts?.providerSessionId ?? `prov-${hubSessionId}`,
  };
}

function snapshotEvent(text: string, cursor = 1) {
  return {
    cursor,
    runner_id: 'r-dual',
    payload: {
      event: {
        kind: 'history/snapshot',
        raw: { params: { items: [{ role: 'user', text, turn_id: 't1', phase: 'final_answer' }] } },
      },
    },
  };
}

async function flushAsync(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('remoteReadGuard classification', () => {
  it('classifies 401/403 as auth, 429 as rate_limit with cap and headerless fallback, and ignores non-guarded statuses', () => {
    expect(classifyRemoteReadGuard({ status: 401 })).toEqual({ kind: 'auth', status: 401 });
    expect(classifyRemoteReadGuard({ status: 403 })).toEqual({ kind: 'auth', status: 403 });
    expect(classifyRemoteReadGuard({ status: 429, retryAfterMs: 12_000 })).toEqual({
      kind: 'rate_limit',
      status: 429,
      retryAfterMs: 12_000,
    });
    expect(classifyRemoteReadGuard({ status: 429 })).toEqual({
      kind: 'rate_limit',
      status: 429,
      retryAfterMs: DEFAULT_HEADERLESS_429_BACKOFF_MS,
    });
    expect(resolveRateLimitRetryAfterMs(DEFAULT_RETRY_AFTER_CAP_MS * 10)).toBe(DEFAULT_RETRY_AFTER_CAP_MS);
    expect(classifyRemoteReadGuard({ status: 200 })).toBeNull();
    expect(classifyRemoteReadGuard({ status: 404 })).toBeNull();
    expect(classifyRemoteReadGuard({ status: 502 })).toBeNull();
    expect(classifyRemoteReadGuard(null)).toBeNull();

    const onAuthError = vi.fn();
    const onRateLimited = vi.fn();
    applyRemoteReadGuard({ status: 403 }, { onAuthError, onRateLimited });
    applyRemoteReadGuard({ status: 429 }, { onAuthError, onRateLimited });
    applyRemoteReadGuard({ status: 500 }, { onAuthError, onRateLimited });
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(onAuthError).toHaveBeenCalledWith(403);
    expect(onRateLimited).toHaveBeenCalledTimes(1);
    expect(onRateLimited).toHaveBeenCalledWith(DEFAULT_HEADERLESS_429_BACKOFF_MS);
  });
});

describe('dual-endpoint auth and rate-limit guards for history, /hello, and preloader', () => {
  let gwServer: http.Server;
  let localServer: http.Server;
  let gwBase = '';
  let localBase = '';
  let gwFault: FaultMode = { kind: 'ok' };
  let gwPaths: string[] = [];
  let localPaths: string[] = [];
  let commandPosts = 0;
  const origFetch = globalThis.fetch;

  beforeAll(async () => {
    gwServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      gwPaths.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === 'POST' && url.pathname.endsWith('/commands')) {
        commandPosts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (gwFault.kind === 'indeterminate-cmd') {
          res.end(JSON.stringify({ indeterminate: true, status: 'indeterminate', client_cmd_id: 'cmd-indet' }));
          return;
        }
        res.end(JSON.stringify({ status: 'accepted', client_cmd_id: 'cmd-ok' }));
        return;
      }
      if (gwFault.kind === 'slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          }
        }, gwFault.delayMs);
        return;
      }
      if (gwFault.kind === 'status') {
        res.writeHead(gwFault.status, {
          'Content-Type': 'application/json',
          ...(gwFault.retryAfter ? { 'Retry-After': gwFault.retryAfter } : {}),
        });
        res.end(JSON.stringify({ error: `http_${gwFault.status}` }));
        return;
      }
      if (gwFault.kind === 'events-status' && url.pathname === '/v3/remote/events') {
        res.writeHead(gwFault.status, {
          'Content-Type': 'application/json',
          ...(gwFault.retryAfter ? { 'Retry-After': gwFault.retryAfter } : {}),
        });
        res.end(JSON.stringify({ error: `http_${gwFault.status}` }));
        return;
      }
      if (url.pathname.endsWith('/hello')) {
        const runnerId = url.pathname.split('/')[4] ?? 'r-dual';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          runner_id: runnerId,
          online: true,
          host_generation: 'gen-1',
          hello: { discovery: { candidates: [] }, models: { codex: ['gpt-5'] } },
        }));
        return;
      }
      if (url.pathname.startsWith('/v3/remote/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          provider: 'codex',
          cursor: 10,
          replay_epoch: 'ep-1',
          binding: { hub_session_id: 'h1', provider_session_id: 'prov-h1', host_generation: 'gen-1' },
          commands: [],
        }));
        return;
      }
      if (url.pathname === '/v3/remote/events') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          events: [snapshotEvent('from-gateway', 10)],
          cursor: 10,
          has_more: false,
          truncated: false,
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    localServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      localPaths.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === '/v3/remote/events') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          local_direct: true,
          events: [snapshotEvent('from-local-direct', 0)],
          cursor: 0,
          has_more: false,
          truncated: false,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ local_direct: true, provider: 'codex', cursor: 0, commands: [] }));
    });

    await new Promise<void>((r) => gwServer.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => localServer.listen(0, '127.0.0.1', r));
    gwBase = `http://127.0.0.1:${(gwServer.address() as { port: number }).port}`;
    localBase = `http://127.0.0.1:${(localServer.address() as { port: number }).port}`;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathAndSearch = raw.startsWith('http') ? (() => { const u = new URL(raw); return `${u.pathname}${u.search}`; })() : raw;
      const isLocalRoute =
        pathAndSearch.includes('osmat_local=1') ||
        pathAndSearch.includes('osmat_snapshot=1') ||
        (pathAndSearch.includes('/v3/remote/sessions/r-dual/') && !pathAndSearch.includes('osmat_gateway=1')) ||
        (pathAndSearch.includes('/v3/remote/events') && pathAndSearch.includes('runner=r-dual') && !pathAndSearch.includes('osmat_gateway=1'));
      return origFetch(`${isLocalRoute ? localBase : gwBase}${pathAndSearch}`, init);
    }) as typeof fetch;
  });

  afterAll(async () => {
    globalThis.fetch = origFetch;
    await new Promise<void>((r) => gwServer.close(() => r()));
    await new Promise<void>((r) => localServer.close(() => r()));
  });

  beforeEach(() => {
    gwFault = { kind: 'ok' };
    gwPaths = [];
    localPaths = [];
    commandPosts = 0;
    clearCachedRemoteSessionEvents();
  });

  afterEach(() => {
    clearCachedRemoteSessionEvents();
  });

  function freshDualCache() {
    return {
      events: [snapshotEvent('cached', 1)],
      commands: [],
      cursor: 1,
      cursorMeta: { cursor: 1, lastPolledGlobalCursor: 0 },
      fetchedAt: Date.now(),
      direct: false,
    };
  }

  it('aborts readRemoteHistory on gateway 401/403 without local-direct fallback or readEvents', async () => {
    const runner = makeRunner('r-dual', true);
    const session = makeSession('r-dual', 'h1', { gatewayHistory: true });
    const source = () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set<string>(), streamConnected: true });

    for (const status of [401, 403] as const) {
      gwPaths = [];
      localPaths = [];
      gwFault = { kind: 'status', status };
      const onAuthError = vi.fn();
      const onRateLimited = vi.fn();
      const res = await readRemoteHistory(
        { runnerId: 'r-dual', hubSessionId: 'h1' },
        freshDualCache(),
        new AbortController().signal,
        source,
        undefined,
        false,
        false,
        false,
        { onAuthError, onRateLimited },
      );
      expect(res).toBeNull();
      expect(onAuthError).toHaveBeenCalledTimes(1);
      expect(onAuthError).toHaveBeenCalledWith(status);
      expect(onRateLimited).not.toHaveBeenCalled();
      expect(gwPaths).toHaveLength(1);
      expect(localPaths).toHaveLength(0);
    }

    // 403 during readEvents after 200 readDetail also aborts with 0 local-direct fallback
    gwPaths = [];
    localPaths = [];
    gwFault = { kind: 'events-status', status: 403 };
    const onAuthError = vi.fn();
    const res = await readRemoteHistory(
      { runnerId: 'r-dual', hubSessionId: 'h1' },
      freshDualCache(),
      new AbortController().signal,
      source,
      undefined,
      false,
      false,
      false,
      { onAuthError },
    );
    expect(res).toBeNull();
    expect(onAuthError).toHaveBeenCalledWith(403);
    expect(gwPaths).toHaveLength(2);
    expect(localPaths).toHaveLength(0);
  });

  it('enforces cooldown and aborts readRemoteHistory on headered and headerless 429', async () => {
    const runner = makeRunner('r-dual', true);
    const session = makeSession('r-dual', 'h1', { gatewayHistory: true });
    const source = () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set<string>(), streamConnected: true });

    // Headered 429 on readDetail
    gwFault = { kind: 'status', status: 429, retryAfter: '12' };
    const onRateLimitedHeader = vi.fn();
    expect(await readRemoteHistory(
      { runnerId: 'r-dual', hubSessionId: 'h1' },
      freshDualCache(),
      new AbortController().signal,
      source,
      undefined,
      false,
      false,
      false,
      { onRateLimited: onRateLimitedHeader },
    )).toBeNull();
    expect(onRateLimitedHeader).toHaveBeenCalledTimes(1);
    expect(onRateLimitedHeader).toHaveBeenCalledWith(12_000);
    expect(gwPaths).toHaveLength(1);
    expect(localPaths).toHaveLength(0);

    // Headerless 429 on readDetail
    gwPaths = [];
    localPaths = [];
    gwFault = { kind: 'status', status: 429 };
    const onRateLimitedHeaderless = vi.fn();
    expect(await readRemoteHistory(
      { runnerId: 'r-dual', hubSessionId: 'h1' },
      freshDualCache(),
      new AbortController().signal,
      source,
      undefined,
      false,
      false,
      false,
      { onRateLimited: onRateLimitedHeaderless },
    )).toBeNull();
    expect(onRateLimitedHeaderless).toHaveBeenCalledTimes(1);
    expect(onRateLimitedHeaderless).toHaveBeenCalledWith(DEFAULT_HEADERLESS_429_BACKOFF_MS);
    expect(gwPaths).toHaveLength(1);
    expect(localPaths).toHaveLength(0);

    // Headerless 429 on readEvents
    gwPaths = [];
    localPaths = [];
    gwFault = { kind: 'events-status', status: 429 };
    const onRateLimitedEvents = vi.fn();
    expect(await readRemoteHistory(
      { runnerId: 'r-dual', hubSessionId: 'h1' },
      freshDualCache(),
      new AbortController().signal,
      source,
      undefined,
      false,
      false,
      false,
      { onRateLimited: onRateLimitedEvents },
    )).toBeNull();
    expect(onRateLimitedEvents).toHaveBeenCalledTimes(1);
    expect(onRateLimitedEvents).toHaveBeenCalledWith(DEFAULT_HEADERLESS_429_BACKOFF_MS);
    expect(gwPaths).toHaveLength(2);
    expect(localPaths).toHaveLength(0);
  });

  it('preserves retryAfterMs in fetchRemoteRunnerHello and guards hydrateRunnersHello on 401/403 and 429', async () => {
    gwFault = { kind: 'status', status: 429, retryAfter: '60' };
    const helloRes = await fetchRemoteRunnerHello('r-cloud');
    expect(helloRes.ok).toBe(false);
    expect(helloRes.status).toBe(429);
    expect('retryAfterMs' in helloRes ? helloRes.retryAfterMs : undefined).toBe(60_000);

    // 429 headered: 20 invocations produce only 1 /hello request and cancel trailing timer
    gwPaths = [];
    const authGuard = createAuthPauseGuard();
    const rlTracker = createRateLimitCooldownTracker();
    const timers = createTimerBag();
    const runner = makeRunner('r-cloud', false);
    const deps: RunnerHelloHydrationDeps = {
      helloEpochRef: { current: 1 },
      helloTrackerRef: { current: createRunnerHelloTracker(1_500, 20_000) },
      timersRef: { current: timers },
      runnersRef: { current: [runner] },
      sessionsRef: { current: [] },
      globalCursorRef: { current: 0 },
      fromCacheRef: { current: false },
      shouldSkipRemote: () => authGuard.isPaused() || rlTracker.isCoolingDown('ep-1'),
      onAuthError: () => authGuard.setPaused(true),
      onRateLimited: (ms) => { rlTracker.record('ep-1', ms); },
      setRunners: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      writeCache: vi.fn(),
    };
    // Queue a trailing timer via rapid second non-force call, then wait for first 429 to cancel it
    hydrateRunnersHello(['r-cloud'], false, false, deps);
    hydrateRunnersHello(['r-cloud'], false, false, deps);
    await flushAsync(40);
    expect(rlTracker.isCoolingDown('ep-1')).toBe(true);
    expect(rlTracker.getRemainingMs('ep-1')).toBeGreaterThan(50_000);
    for (let i = 0; i < 19; i += 1) {
      hydrateRunnersHello(['r-cloud'], true, false, deps);
    }
    await flushAsync(30);
    expect(gwPaths).toHaveLength(1);

    // Headerless 429 also records fallback cooldown
    rlTracker.clear();
    gwPaths = [];
    gwFault = { kind: 'status', status: 429 };
    hydrateRunnersHello(['r-cloud'], true, false, deps);
    await flushAsync(40);
    expect(rlTracker.isCoolingDown('ep-1')).toBe(true);
    expect(rlTracker.getRemainingMs('ep-1')).toBeGreaterThan(3_000);
    hydrateRunnersHello(['r-cloud'], true, false, deps);
    await flushAsync(20);
    expect(gwPaths).toHaveLength(1);

    // 401 pauses AuthPauseGuard and stops subsequent /hello calls
    rlTracker.clear();
    gwPaths = [];
    gwFault = { kind: 'status', status: 401 };
    hydrateRunnersHello(['r-cloud'], true, false, deps);
    await flushAsync(40);
    expect(authGuard.isPaused()).toBe(true);
    hydrateRunnersHello(['r-cloud'], true, false, deps);
    await flushAsync(20);
    expect(gwPaths).toHaveLength(1);
    timers.clearAll();
  });

  it('gates createRemotePreloader on authPaused and rateLimited while keeping pure local-direct sessions readable', async () => {
    const authGuard = createAuthPauseGuard();
    const rlTracker = createRateLimitCooldownTracker();
    const cloudRunner = makeRunner('r-cloud', false);
    const localRunner = makeRunner('r-dual', true);
    const cloudSession = makeSession('r-cloud', 'h-cloud', { gatewayHistory: true });
    const localSession = makeSession('r-dual', 'h-local', { gatewayHistory: true });
    const source = () => ({
      runners: [cloudRunner, localRunner],
      sessions: [cloudSession, localSession],
      alreadyPreviewed: new Set<string>(),
      streamConnected: true,
    });
    const preloader = createRemotePreloader(source, {
      ...bindRateLimitCooldown(rlTracker, 'ep-1'),
      isAuthPaused: () => authGuard.isPaused(),
      onAuthError: () => authGuard.setPaused(true),
    });

    // Trigger 401 from cloud preload -> pauses authGuard and blocks further cloud preloads
    gwFault = { kind: 'status', status: 401 };
    preloader.warm({ runnerId: 'r-cloud', hubSessionId: 'h-cloud' });
    await flushAsync(50);
    expect(authGuard.isPaused()).toBe(true);
    expect(gwPaths).toHaveLength(1);

    // While authPaused, cloud session is blocked (0 new gw calls), but pure local-direct session succeeds via localOnly
    preloader.warm({ runnerId: 'r-cloud', hubSessionId: 'h-cloud' });
    preloader.warm({ runnerId: 'r-dual', hubSessionId: 'h-local' });
    await flushAsync(50);
    expect(gwPaths).toHaveLength(1);
    expect(localPaths.length).toBeGreaterThanOrEqual(1);
    expect(peekRemoteSession({ runnerId: 'r-dual', hubSessionId: 'h-local' })?.direct).toBe(true);
    preloader.clear();
  });

  it('bounds slow/timeout responses and recovers after osmat:hub-token-ready and cooldown expiry', async () => {
    const runner = makeRunner('r-dual', true);
    const session = makeSession('r-dual', 'h1', { gatewayHistory: true });
    const source = () => ({ runners: [runner], sessions: [session], alreadyPreviewed: new Set<string>(), streamConnected: true });

    // Slow gateway response aborts within caller timeout bound with 0 local-direct fallback
    gwFault = { kind: 'slow', delayMs: 5_000 };
    const t0 = Date.now();
    const slowRes = await readRemoteHistory({ runnerId: 'r-dual', hubSessionId: 'h1' }, freshDualCache(), AbortSignal.timeout(80), source);
    expect(slowRes).toBeNull();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(localPaths).toHaveLength(0);

    // Recovery after osmat:hub-token-ready
    const listeners = new Map<string, Set<() => void>>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1', href: 'http://127.0.0.1/', protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: '', pathname: '/' },
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn();
        return true;
      },
    };
    try {
      const authGuard = createAuthPauseGuard();
      const rlTracker = createRateLimitCooldownTracker();
      const resumed = vi.fn();
      const unbind = authGuard.bindTokenReady(() => {
        rlTracker.clear('ep-1');
        resumed();
      });

      gwFault = { kind: 'status', status: 401 };
      await readRemoteHistory({ runnerId: 'r-dual', hubSessionId: 'h1' }, freshDualCache(), new AbortController().signal, source, undefined, false, false, false, {
        onAuthError: () => authGuard.setPaused(true),
      });
      expect(authGuard.isPaused()).toBe(true);

      gwFault = { kind: 'ok' };
      ((globalThis as { window: { dispatchEvent: (e: { type: string }) => boolean } }).window).dispatchEvent({ type: HUB_TOKEN_READY_EVENT });
      expect(authGuard.isPaused()).toBe(false);
      expect(resumed).toHaveBeenCalledTimes(1);

      const recovered = await readRemoteHistory({ runnerId: 'r-dual', hubSessionId: 'h1' }, freshDualCache(), new AbortController().signal, source);
      expect(recovered).not.toBeNull();
      expect(recovered?.direct).toBe(false);

      // Recovery after cooldown expiry
      const now = Date.now();
      rlTracker.record('ep-1', 5_000, now);
      expect(rlTracker.isCoolingDown('ep-1', now + 1_000)).toBe(true);
      expect(rlTracker.isCoolingDown('ep-1', now + 5_001)).toBe(false);
      unbind();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('keeps dispatchRemoteCommand single-POST write-once with indeterminate receipt intact', async () => {
    gwFault = { kind: 'ok' };
    const okRes = await dispatchRemoteCommand('r-cloud', 'h1', 'gen-1', { action: 'send_prompt', text: 'hello' }, 'cmd-ok');
    expect(okRes.ok).toBe(true);
    expect(commandPosts).toBe(1);

    gwFault = { kind: 'indeterminate-cmd' };
    const indetRes = await dispatchRemoteCommand('r-cloud', 'h1', 'gen-1', { action: 'send_prompt', text: 'hello' }, 'cmd-indet');
    expect(indetRes.ok).toBe(false);
    expect(indetRes.outcome).toBe('indeterminate');
    expect(commandPosts).toBe(2);
  });
});
