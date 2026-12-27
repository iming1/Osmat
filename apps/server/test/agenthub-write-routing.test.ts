/**
 * Dual-endpoint regression tests for AgentHub non-GET write routing,
 * unverified Tailnet gating, and post-5xx cooldown without write replay.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { ProductStore } from '../src/product-store.js';

const publicOrigin = 'https://gateway.example.org';
const tailnetOriginUrl = 'https://station.example.ts.net:3443';

type TailnetMode =
  | 'ok'
  | 'status502'
  | 'status503'
  | 'status504'
  | 'status401'
  | 'status403'
  | 'status429'
  | 'hang'
  | 'slowFirstByte'
  | 'streamDrop'
  | 'refused';

interface DualHarness {
  store: ProductStore;
  client: AgentHubGatewayClient;
  setTailnetMode: (mode: TailnetMode) => void;
  setSlowDelayMs: (ms: number) => void;
  counts: {
    tailnetGets: number;
    tailnetWrites: number;
    publicGets: number;
    publicWrites: number;
    writtenIds: Map<string, number>;
  };
  duplicateWriteCount: () => number;
  cleanup: () => Promise<void>;
}

function listen(srv: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(srv: Server): Promise<void> {
  return new Promise((resolve) => srv.close(() => resolve()));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => resolve(raw));
  });
}

function recordWriteId(writtenIds: Map<string, number>, rawBody: string): void {
  if (!rawBody) return;
  try {
    const parsed = JSON.parse(rawBody) as { id?: unknown };
    if (typeof parsed.id === 'string' && parsed.id) {
      writtenIds.set(parsed.id, (writtenIds.get(parsed.id) ?? 0) + 1);
    }
  } catch {
    // Ignore non-JSON payloads
  }
}

async function createDualHarness(): Promise<DualHarness> {
  const root = mkdtempSync(join(tmpdir(), 'osmat-write-routing-'));
  const store = new ProductStore(root);
  store.updateSettings({
    agentHubBaseUrl: publicOrigin,
    agentHubToken: 'fixture-token',
    agentHubCookie: '',
    agentHubCfClientId: 'public-cf-id',
    agentHubCfClientSecret: 'public-cf-secret',
  });

  let tailnetMode: TailnetMode = 'ok';
  let slowDelayMs = 2_200;
  const pendingRes = new Set<ServerResponse>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const counts = {
    tailnetGets: 0,
    tailnetWrites: 0,
    publicGets: 0,
    publicWrites: 0,
    writtenIds: new Map<string, number>(),
  };

  const tailnetServer = createServer(async (req, res) => {
    const isGet = req.method === 'GET';
    if (isGet) counts.tailnetGets += 1;
    else counts.tailnetWrites += 1;
    const rawBody = await readBody(req);
    if (!isGet) recordWriteId(counts.writtenIds, rawBody);

    if (tailnetMode === 'hang') {
      pendingRes.add(res);
      res.on('close', () => { pendingRes.delete(res); });
      return;
    }
    if (tailnetMode === 'slowFirstByte') {
      const t = setTimeout(() => {
        timers.delete(t);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ origin: 'tailnet', method: req.method, path: req.url }));
      }, slowDelayMs);
      timers.add(t);
      res.on('close', () => {
        if (!res.writableEnded) { clearTimeout(t); timers.delete(t); }
      });
      return;
    }
    if (tailnetMode === 'streamDrop') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
      res.write('{"partial":');
      const t = setTimeout(() => {
        timers.delete(t);
        res.socket?.destroy();
      }, 5);
      timers.add(t);
      return;
    }
    if (tailnetMode === 'status502' || tailnetMode === 'status503' || tailnetMode === 'status504') {
      const status = Number(tailnetMode.slice('status'.length));
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `tailnet_${status}` }));
      return;
    }
    if (tailnetMode === 'status401' || tailnetMode === 'status403') {
      const status = Number(tailnetMode.slice('status'.length));
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 401 ? 'unauthorized' : 'forbidden' }));
      return;
    }
    if (tailnetMode === 'status429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '17' });
      res.end(JSON.stringify({ error: 'rate_limited', message: 'Slow down' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ origin: 'tailnet', method: req.method, path: req.url }));
  });

  const publicServer = createServer(async (req, res) => {
    const isGet = req.method === 'GET';
    if (isGet) counts.publicGets += 1;
    else counts.publicWrites += 1;
    const rawBody = await readBody(req);
    if (!isGet) recordWriteId(counts.writtenIds, rawBody);

    if (req.url === '/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, token: 'next-account-token', account: { email: 'next@example.org' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ origin: 'public', method: req.method, path: req.url }));
  });

  const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);

  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    if (url.origin === tailnetOriginUrl && tailnetMode === 'refused') {
      return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    }
    const target = url.origin === tailnetOriginUrl ? tailnetLocal : publicLocal;
    return fetch(`${target}${url.pathname}${url.search}`, init);
  };

  const client = new AgentHubGatewayClient(store, fetchImpl, () => [tailnetOriginUrl]);

  return {
    store,
    client,
    setTailnetMode: (mode) => { tailnetMode = mode; },
    setSlowDelayMs: (ms) => { slowDelayMs = ms; },
    counts,
    duplicateWriteCount: () => {
      let dupes = 0;
      for (const n of counts.writtenIds.values()) {
        if (n > 1) dupes += n - 1;
      }
      return dupes;
    },
    cleanup: async () => {
      for (const t of timers) clearTimeout(t);
      for (const res of pendingRes) res.destroy();
      await Promise.all([closeServer(tailnetServer), closeServer(publicServer)]);
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('AgentHub non-GET write routing and Tailnet 5xx cooldown', () => {
  let harness: DualHarness | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (harness) {
      await harness.cleanup();
      harness = undefined;
    }
  });

  it('routes cold-start non-GET writes directly to Public across 502, connection refused, and blackhole without stalling or duplicating', async () => {
    harness = await createDualHarness();

    // 1. Tailnet returning 502: 10 sequential cold-start POST writes all succeed via Public with 0 Tailnet hits
    harness.setTailnetMode('status502');
    for (let i = 0; i < 10; i += 1) {
      const res = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `cold-502-${i}` });
      expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
    }
    expect(harness.counts.tailnetWrites).toBe(0);
    expect(harness.counts.publicWrites).toBe(10);
    expect(harness.duplicateWriteCount()).toBe(0);

    // 2. Concurrent burst of 5 cold-start POST writes with Tailnet refusing connections
    harness.setTailnetMode('refused');
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        harness!.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `burst-refused-${i}` }),
      ),
    );
    for (const res of burst) {
      expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
    }
    expect(harness.counts.tailnetWrites).toBe(0);
    expect(harness.counts.publicWrites).toBe(15);

    // 3. Blackholed Tailnet does not stall cold-start POST/PUT/PATCH/DELETE writes
    harness.setTailnetMode('hang');
    const start = Date.now();
    const methods = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
    for (const method of methods) {
      const res = await harness.client.proxyJson(method, '/v3/remote/runners/desk/commands', { id: `cold-${method}` }, { timeoutMs: 2_000 });
      expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public', method } });
    }
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(harness.counts.tailnetWrites).toBe(0);
    expect(harness.counts.publicWrites).toBe(19);
    expect(harness.duplicateWriteCount()).toBe(0);
  });

  it('routes writes via Tailnet only after GET verifies it, keeping slow verified-Tailnet POST exemption and timeoutMs', async () => {
    harness = await createDualHarness();
    harness.setTailnetMode('ok');

    // Warm up Tailnet with a GET
    const warmup = await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
    expect(warmup).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
    expect(harness.counts.tailnetGets).toBe(1);

    // Slow first-byte POST (>2s TAILNET_CONNECT_MS) on verified Tailnet succeeds without Public fallback
    harness.setTailnetMode('slowFirstByte');
    harness.setSlowDelayMs(2_150);
    const slowRes = await harness.client.proxyJson(
      'POST',
      '/v3/remote/runners/desk/commands',
      { id: 'verified-slow-post' },
      { timeoutMs: 6_000 },
    );
    expect(slowRes).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
    expect(harness.counts.tailnetWrites).toBe(1);
    expect(harness.counts.publicWrites).toBe(0);
    expect(harness.duplicateWriteCount()).toBe(0);

    // Verified-Tailnet POST exceeding timeoutMs aborts cleanly without Public replay and cools down Tailnet
    harness.setTailnetMode('hang');
    const timedOut = await harness.client.proxyJson(
      'POST',
      '/v3/remote/runners/desk/commands',
      { id: 'verified-timeout-post' },
      { timeoutMs: 1_000 },
    );
    expect(timedOut).toMatchObject({
      ok: false,
      status: 502,
      code: 'AGENTHUB_UNREACHABLE',
      body: { causeCode: 'AGENTHUB_TIMEOUT' },
    });
    expect(harness.counts.tailnetWrites).toBe(2);
    expect(harness.counts.publicWrites).toBe(0);
    expect(harness.duplicateWriteCount()).toBe(0);

    // Subsequent retry routes to Public during cooldown
    const retry = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-timeout-retry' });
    expect(retry).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
    expect(harness.counts.tailnetWrites).toBe(2);
    expect(harness.counts.publicWrites).toBe(1);
  }, 15_000);

  it('enters Tailnet cooldown on non-GET 502/503/504 without replay and routes retries to Public until GET recovers', async () => {
    for (const status of [502, 503, 504] as const) {
      harness = await createDualHarness();
      harness.setTailnetMode('ok');

      // 1. Verify Tailnet with GET
      const warmup = await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
      expect(warmup).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });

      // 2. Inject gateway 5xx on POST: returns upstream 5xx directly without Public replay
      harness.setTailnetMode(`status${status}`);
      const failedWrite = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `fail-${status}` });
      expect(failedWrite).toMatchObject({ ok: false, status, code: `tailnet_${status}` });
      expect(harness.counts.tailnetWrites).toBe(1);
      expect(harness.counts.publicWrites).toBe(0);
      expect(harness.duplicateWriteCount()).toBe(0);

      // 3. Five subsequent retries route directly to Public during 60s cooldown (0 extra Tailnet hits)
      for (let i = 0; i < 5; i += 1) {
        const retryRes = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `retry-${status}-${i}` });
        expect(retryRes).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      }
      expect(harness.counts.tailnetWrites).toBe(1);
      expect(harness.counts.publicWrites).toBe(5);
      expect(harness.duplicateWriteCount()).toBe(0);

      // 4. After cooldown expires, a POST still goes to Public until a GET reprobes Tailnet
      harness.setTailnetMode('ok');
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      try {
        const postBeforeProbe = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `post-before-probe-${status}` });
        expect(postBeforeProbe).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
        expect(harness.counts.tailnetWrites).toBe(1);
        expect(harness.counts.publicWrites).toBe(6);

        const probeGet = await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
        expect(probeGet).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });

        const postAfterRecover = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: `post-recovered-${status}` });
        expect(postAfterRecover).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
        expect(harness.counts.tailnetWrites).toBe(2);
        expect(harness.duplicateWriteCount()).toBe(0);
      } finally {
        nowSpy.mockRestore();
      }

      await harness.cleanup();
      harness = undefined;
    }
  });

  it('cools down on verified-Tailnet POST stream drop without replaying the in-flight write', async () => {
    harness = await createDualHarness();
    harness.setTailnetMode('ok');
    expect((await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 })).body).toMatchObject({ origin: 'tailnet' });

    harness.setTailnetMode('streamDrop');
    const dropped = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'stream-drop-once' });
    expect(dropped.ok).toBe(false);
    expect(dropped.status).toBe(502);
    expect(harness.counts.tailnetWrites).toBe(1);
    expect(harness.counts.publicWrites).toBe(0);
    expect(harness.duplicateWriteCount()).toBe(0);

    const followUp = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-stream-drop' });
    expect(followUp).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
    expect(harness.counts.tailnetWrites).toBe(1);
    expect(harness.counts.publicWrites).toBe(1);
  });

  it('preserves 401/403 non-bypass and 429 Retry-After headers without triggering Tailnet cooldown', async () => {
    harness = await createDualHarness();
    harness.setTailnetMode('ok');
    expect((await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 })).body).toMatchObject({ origin: 'tailnet' });

    harness.setTailnetMode('status401');
    const res401 = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'auth-401' });
    expect(res401).toMatchObject({ ok: false, status: 401, code: 'unauthorized' });

    harness.setTailnetMode('status403');
    const res403 = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'auth-403' });
    expect(res403).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    harness.setTailnetMode('status429');
    const res429 = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'rate-429' });
    expect(res429).toMatchObject({
      ok: false,
      status: 429,
      code: 'rate_limited',
      retryAfter: '17',
      retryAfterMs: 17_000,
    });

    // Tailnet remains verified (not cooled down), so the next POST still hits Tailnet
    harness.setTailnetMode('ok');
    const okWrite = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-429-ok' });
    expect(okWrite).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
    expect(harness.counts.tailnetWrites).toBe(4);
    expect(harness.counts.publicWrites).toBe(0);
    expect(harness.duplicateWriteCount()).toBe(0);
  });

  it('resets Tailnet verification on account switch/login so post-switch writes gate on a new GET', async () => {
    harness = await createDualHarness();
    harness.setTailnetMode('ok');

    // Verify Tailnet under initial account
    expect((await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 })).body).toMatchObject({ origin: 'tailnet' });
    expect((await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'before-switch' })).body).toMatchObject({ origin: 'tailnet' });
    expect(harness.counts.tailnetWrites).toBe(1);

    // Switch account via login -> resetSessionState clears verifiedRoutes and advances accountEpoch
    const loginRes = await harness.client.login({
      baseUrl: publicOrigin,
      email: 'next@example.org',
      password: 'secret-password',
    });
    expect(loginRes).toMatchObject({ ok: true, status: 200 });

    // Immediate POST after account switch goes to Public (unverified under new session)
    harness.setTailnetMode('status503');
    const postAfterSwitch = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-switch' });
    expect(postAfterSwitch).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
    expect(harness.counts.tailnetWrites).toBe(1);
    expect(harness.counts.publicWrites).toBe(2); // 1 login POST + 1 remote POST

    // Once a new GET verifies Tailnet under the new account, POST resumes on Tailnet
    harness.setTailnetMode('ok');
    expect((await harness.client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 })).body).toMatchObject({ origin: 'tailnet' });
    const postReverified = await harness.client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'reverified-post' });
    expect(postReverified).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
    expect(harness.counts.tailnetWrites).toBe(2);
    expect(harness.duplicateWriteCount()).toBe(0);
  });

  it('does not let a late pre-cooldown 200 clear an active cooldown before a post-cooldown GET probe', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-write-routing-interleave-'));
    const store = new ProductStore(root);
    store.updateSettings({
      agentHubBaseUrl: publicOrigin,
      agentHubToken: 'fixture-token',
      agentHubCookie: '',
    });

    const writtenIds = new Map<string, number>();
    let tailnetWrites = 0;
    let publicWrites = 0;
    let resolvePostA: ((res: Response) => void) | undefined;
    let markPostAInFlight: (() => void) | undefined;
    const postAInFlight = new Promise<void>((resolve) => { markPostAInFlight = resolve; });

    const fetchImpl: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const isTailnet = url.origin === tailnetOriginUrl;
      if (method !== 'GET') {
        if (isTailnet) tailnetWrites += 1;
        else publicWrites += 1;
        recordWriteId(writtenIds, typeof init?.body === 'string' ? init.body : '');
      }

      if (isTailnet && method === 'GET') {
        return Promise.resolve(
          new Response(JSON.stringify({ origin: 'tailnet' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (isTailnet && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { id?: string };
        if (parsed.id === 'post-a') {
          markPostAInFlight?.();
          return new Promise<Response>((resolve) => { resolvePostA = resolve; });
        }
        if (parsed.id === 'post-b') {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'tailnet_503' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ origin: 'tailnet', id: parsed.id }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ origin: 'public' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const client = new AgentHubGatewayClient(store, fetchImpl, () => [tailnetOriginUrl]);
    try {
      // 1. Verify Tailnet with GET
      const warmup = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
      expect(warmup).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });

      // 2. Dispatch concurrent POST A (held) and POST B (returns 503 first)
      const postAPromise = client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'post-a' });
      await postAInFlight;
      const postBRes = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'post-b' });
      expect(postBRes).toMatchObject({ ok: false, status: 503, code: 'tailnet_503' });
      expect(tailnetWrites).toBe(2);
      expect(publicWrites).toBe(0);

      // 3. Control write immediately after B's 503 routes to Public
      const controlWrite = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'control-before-a' });
      expect(controlWrite).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(publicWrites).toBe(1);

      // 4. Release delayed 200 for A: A succeeds without replay, but MUST NOT clear cooldown
      resolvePostA?.(
        new Response(JSON.stringify({ origin: 'tailnet', id: 'post-a' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const postARes = await postAPromise;
      expect(postARes).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet', id: 'post-a' } });

      // 5. Next write MUST still route to Public (no recovery probe has occurred)
      const writeAfterLateA = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-late-a' });
      expect(writeAfterLateA).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(tailnetWrites).toBe(2);
      expect(publicWrites).toBe(2);

      // 6. After cooldown expires, writes stay on Public until an approved GET probe succeeds
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      try {
        const writeBeforeProbe = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'before-probe' });
        expect(writeBeforeProbe).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
        expect(tailnetWrites).toBe(2);
        expect(publicWrites).toBe(3);

        const recoveryGet = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
        expect(recoveryGet).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });

        const writeAfterProbe = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'after-probe' });
        expect(writeAfterProbe).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet', id: 'after-probe' } });
        expect(tailnetWrites).toBe(3);
      } finally {
        nowSpy.mockRestore();
      }

      // Neither A nor B (nor any other write) was replayed
      for (const [id, count] of writtenIds) {
        expect(count, `write ${id} should not be replayed`).toBe(1);
      }
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('registers non-GET 503 cooldown on response headers before a slow response body closes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-write-routing-slow-503-'));
    const store = new ProductStore(root);
    store.updateSettings({
      agentHubBaseUrl: publicOrigin,
      agentHubToken: 'fixture-token',
      agentHubCookie: '',
    });

    const encoder = new TextEncoder();
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const writtenIds = new Map<string, number>();
    let tailnetWrites = 0;
    let publicWrites = 0;
    let markHeadersReturned: (() => void) | undefined;
    const headersReturned = new Promise<void>((resolve) => { markHeadersReturned = resolve; });

    const fetchImpl: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const isTailnet = url.origin === tailnetOriginUrl;
      if (method !== 'GET') {
        if (isTailnet) tailnetWrites += 1;
        else publicWrites += 1;
        recordWriteId(writtenIds, typeof init?.body === 'string' ? init.body : '');
      }

      if (isTailnet && method === 'GET') {
        return Promise.resolve(
          new Response(JSON.stringify({ origin: 'tailnet' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (isTailnet && method === 'POST') {
        void writer.write(encoder.encode('{"error":"tailnet_503","detail":"'));
        markHeadersReturned?.();
        return Promise.resolve(
          new Response(stream.readable, {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ origin: 'public' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const client = new AgentHubGatewayClient(store, fetchImpl, () => [tailnetOriginUrl]);
    try {
      // 1. Verify Tailnet with GET
      const warmup = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { maxRetries: 0 });
      expect(warmup).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });

      // 2. First POST receives 503 headers while its body stays open with partial JSON
      const firstPostPromise = client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'slow-503-first' });
      await headersReturned;
      await new Promise((resolve) => setTimeout(resolve, 10));

      // 3. Before the first POST body closes, a second independent POST must already route to Public
      const secondPost = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'second-while-open' });
      expect(secondPost).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(tailnetWrites).toBe(1);
      expect(publicWrites).toBe(1);

      // 4. Finish and close the first POST's 503 response body: original response returns without replay
      await writer.write(encoder.encode('slow body"}'));
      await writer.close();
      const firstPost = await firstPostPromise;
      expect(firstPost).toMatchObject({
        ok: false,
        status: 503,
        code: 'tailnet_503',
        body: { ok: false, error: 'tailnet_503', detail: 'slow body' },
      });
      expect(tailnetWrites).toBe(1);
      expect(publicWrites).toBe(1);

      // 5. Third POST continues routing to Public during cooldown
      const thirdPost = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { id: 'third-after-close' });
      expect(thirdPost).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
      expect(tailnetWrites).toBe(1);
      expect(publicWrites).toBe(2);

      for (const [id, count] of writtenIds) {
        expect(count, `write ${id} should not be replayed`).toBe(1);
      }
    } finally {
      await writer.close().catch(() => undefined);
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
