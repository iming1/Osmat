import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { computeTailnetBudgetMs, computeTailnetPhaseTimeoutMs } from '../src/agenthub-client-helpers.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const publicGateway = 'https://gateway.example.org';
const tailnetPrimary = 'https://station-a.example.ts.net:3443';
const tailnetSecondary = 'https://station-b.example.ts.net:3443';
const settings = {
  agentHubBaseUrl: publicGateway,
  agentHubToken: 'fixture',
  agentHubCookie: '',
  agentHubCfClientId: 'public-only',
  agentHubCfClientSecret: 'test',
};

function listen(srv: Server): Promise<string> {
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function close(srv: Server): Promise<void> {
  return new Promise((resolve) => {
    srv.close(() => resolve());
    srv.closeAllConnections?.();
  });
}

describe('Tailnet failover budget helpers', () => {
  it('reserves public failover headroom and clamps phase timeouts to the shared deadline', () => {
    expect(computeTailnetBudgetMs(1_000)).toBe(600);
    expect(computeTailnetBudgetMs(2_500)).toBe(1_500);
    expect(computeTailnetBudgetMs(10_000)).toBe(9_000);
    expect(computeTailnetBudgetMs(300)).toBe(250);

    expect(computeTailnetPhaseTimeoutMs(2_000, 10_000, 8_500)).toBe(1_500);
    expect(computeTailnetPhaseTimeoutMs(2_000, 10_000, 5_000)).toBe(2_000);
    expect(computeTailnetPhaseTimeoutMs(5_000, 10_000, 9_650)).toBe(350);
    expect(computeTailnetPhaseTimeoutMs(5_000, 10_000, 10_000)).toBe(0);
    expect(computeTailnetPhaseTimeoutMs(5_000, 10_000, 10_500)).toBe(0);
    expect(computeTailnetPhaseTimeoutMs(0, 10_000, 9_000)).toBe(0);
  });
});

describe('AgentHub Tailnet failover budget (timeoutMs=2500, maxRetries=0)', () => {
  let server: OsmatServerHandle | undefined;
  let root = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  function initStore() {
    root = mkdtempSync(join(tmpdir(), 'osmat-tailnet-budget-'));
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: async () => new Response(null, { status: 404 }),
    });
    server.productStore.updateSettings(settings);
    return server.productStore;
  }

  it('fails over slow headers (1150ms) + body stall to public gateway and applies 60s cooldown', async () => {
    const store = initStore();
    let tailnetHits = 0;
    let publicHits = 0;
    const pendingRes = new Set<ServerResponse>();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const tailnetSrv = createServer((req, res) => {
      tailnetHits += 1;
      req.resume();
      const t = setTimeout(() => {
        timers.delete(t);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
        res.write('{"partial":');
        pendingRes.add(res);
        res.on('close', () => { pendingRes.delete(res); });
      }, 1_150);
      timers.add(t);
      res.on('close', () => {
        if (!res.writableEnded) { clearTimeout(t); timers.delete(t); }
      });
    });
    const publicSrv = createServer((req, res) => {
      publicHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', hit: publicHits }));
    });

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetSrv), listen(publicSrv)]);
    const client = new AgentHubGatewayClient(
      store,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnetPrimary ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnetPrimary],
    );

    try {
      const start = Date.now();
      const res = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
      const elapsed = Date.now() - start;
      expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public', hit: 1 } });
      expect(elapsed).toBeLessThan(2_400);
      expect(tailnetHits).toBe(1);
      expect(publicHits).toBe(1);

      // Subsequent GET skips Tailnet during 60s cooldown
      const followUp = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
      expect(followUp).toMatchObject({ ok: true, status: 200, body: { origin: 'public', hit: 2 } });
      expect(tailnetHits).toBe(1);
      expect(publicHits).toBe(2);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetSrv), close(publicSrv)]);
    }
  }, 10_000);

  it('breaks to public gateway when two Tailnet routes are blackholed', async () => {
    const store = initStore();
    let tailnet1Hits = 0;
    let tailnet2Hits = 0;
    let publicHits = 0;
    const pendingRes = new Set<ServerResponse>();

    const makeBlackhole = (onHit: () => void) => createServer((req, res) => {
      onHit();
      req.resume();
      pendingRes.add(res);
      res.on('close', () => { pendingRes.delete(res); });
    });
    const tailnet1Srv = makeBlackhole(() => { tailnet1Hits += 1; });
    const tailnet2Srv = makeBlackhole(() => { tailnet2Hits += 1; });
    const publicSrv = createServer((req, res) => {
      publicHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', hit: publicHits }));
    });

    const [t1Local, t2Local, publicLocal] = await Promise.all([
      listen(tailnet1Srv), listen(tailnet2Srv), listen(publicSrv),
    ]);
    const client = new AgentHubGatewayClient(
      store,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnetPrimary
          ? t1Local
          : url.origin === tailnetSecondary
            ? t2Local
            : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnetPrimary, tailnetSecondary],
    );

    try {
      const start = Date.now();
      const res = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
      const elapsed = Date.now() - start;
      expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public', hit: 1 } });
      expect(elapsed).toBeLessThan(2_400);
      expect(tailnet1Hits).toBe(1);
      expect(tailnet2Hits).toBe(0);
      expect(publicHits).toBe(1);
    } finally {
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnet1Srv), close(tailnet2Srv), close(publicSrv)]);
    }
  }, 10_000);

  it('preserves 401/403 and 429 when headers arrive as the Tailnet deadline expires', async () => {
    const store = initStore();
    let publicHits = 0;
    let status = 401;
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const client = new AgentHubGatewayClient(
      store,
      async (input) => {
        const url = new URL(String(input));
        if (url.origin === publicGateway) {
          publicHits += 1;
          return Response.json({ origin: 'public' });
        }
        // Advance clock to exact tailnetDeadlineMs (computeTailnetBudgetMs(2500) === 1500)
        fakeNow += 1_500;
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
        });
      },
      () => [tailnetPrimary],
    );

    status = 401;
    const res401 = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
    expect(res401.ok).toBe(false);
    expect(res401.status).toBe(401);

    status = 403;
    const res403 = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
    expect(res403.ok).toBe(false);
    expect(res403.status).toBe(403);
    status = 429;
    const limited = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
    expect(limited).toMatchObject({ ok: false, status: 429, retryAfter: '45' });
    expect(publicHits).toBe(0);
  });

  it('forwards 429 Retry-After from Tailnet directly and from public after Tailnet failover', async () => {
    const store = initStore();
    let tailnetMode: '429' | 'stall' = '429';
    let publicHits = 0;
    const pendingRes = new Set<ServerResponse>();

    const tailnetSrv = createServer((req, res) => {
      req.resume();
      if (tailnetMode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '45' });
        res.end(JSON.stringify({ error: 'rate_limited', origin: 'tailnet' }));
        return;
      }
      pendingRes.add(res);
      res.on('close', () => { pendingRes.delete(res); });
    });
    const publicSrv = createServer((req, res) => {
      publicHits += 1;
      req.resume();
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: 'rate_limited', origin: 'public' }));
    });

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetSrv), listen(publicSrv)]);
    const client = new AgentHubGatewayClient(
      store,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnetPrimary ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnetPrimary],
    );

    try {
      const direct429 = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
      expect(direct429).toMatchObject({ ok: false, status: 429, retryAfter: '45', retryAfterMs: 45_000 });
      expect(publicHits).toBe(0);

      tailnetMode = 'stall';
      const fallback429 = await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 });
      expect(fallback429).toMatchObject({ ok: false, status: 429, retryAfter: '30', retryAfterMs: 30_000 });
      expect(publicHits).toBe(1);
    } finally {
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetSrv), close(publicSrv)]);
    }
  }, 10_000);

  it('keeps POST write-once safety (0 duplicate writes) and caller AbortSignal 499 handling', async () => {
    const store = initStore();
    let tailnetMode: 'ok' | 'slowPost' | 'stallPost' | 'stallGet' = 'ok';
    let tailnetHits = 0;
    let tailnetPostHits = 0;
    let publicPostHits = 0;
    const pendingRes = new Set<ServerResponse>();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const tailnetSrv = createServer((req, res) => {
      tailnetHits += 1;
      if (req.method === 'POST') tailnetPostHits += 1;
      req.resume();
      if (tailnetMode === 'slowPost' && req.method === 'POST') {
        const t = setTimeout(() => {
          timers.delete(t);
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ origin: 'tailnet', accepted: true }));
        }, 1_800);
        timers.add(t);
        res.on('close', () => {
          if (!res.writableEnded) { clearTimeout(t); timers.delete(t); }
        });
        return;
      }
      if ((tailnetMode === 'stallPost' && req.method === 'POST') || (tailnetMode === 'stallGet' && req.method === 'GET')) {
        pendingRes.add(res);
        res.on('close', () => { pendingRes.delete(res); });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'tailnet', method: req.method }));
    });
    const publicSrv = createServer((req, res) => {
      if (req.method === 'POST') publicPostHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin: 'public', method: req.method }));
    });

    const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetSrv), listen(publicSrv)]);
    const client = new AgentHubGatewayClient(
      store,
      (input, init) => {
        const url = new URL(String(input));
        const target = url.origin === tailnetPrimary ? tailnetLocal : publicLocal;
        return fetch(`${target}${url.pathname}${url.search}`, init);
      },
      () => [tailnetPrimary],
    );

    try {
      // Verify Tailnet first so POST uses Tailnet directly
      expect((await client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 })).body)
        .toMatchObject({ origin: 'tailnet' });

      // Slow POST (1800ms > 1500ms GET Tailnet budget) still succeeds on Tailnet with full timeoutMs=2500
      tailnetMode = 'slowPost';
      const slowPost = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'once' }, { timeoutMs: 2_500 });
      expect(slowPost).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet', accepted: true } });
      expect(tailnetPostHits).toBe(1);
      expect(publicPostHits).toBe(0);

      // Caller abort during stalled GET returns 499 without marking Tailnet cooldown
      tailnetMode = 'stallGet';
      const ac = new AbortController();
      const hitsBeforeAbort = tailnetHits;
      const aborted = client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0, signal: ac.signal });
      await vi.waitFor(() => expect(tailnetHits).toBe(hitsBeforeAbort + 1));
      ac.abort();
      expect(await aborted).toMatchObject({ ok: false, status: 499, code: 'CLIENT_ABORTED' });

      // Stalled POST on verified Tailnet aborts at timeoutMs=2500 with 0 duplicate writes on public
      tailnetMode = 'stallPost';
      const timedOutPost = await client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'hang' }, { timeoutMs: 2_500 });
      expect(timedOutPost).toMatchObject({
        ok: false, status: 502, code: 'AGENTHUB_UNREACHABLE', body: { causeCode: 'AGENTHUB_TIMEOUT' },
      });
      expect(tailnetPostHits).toBe(2);
      expect(publicPostHits).toBe(0);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const res of pendingRes) res.destroy();
      await Promise.all([close(tailnetSrv), close(publicSrv)]);
    }
  }, 12_000);
});
