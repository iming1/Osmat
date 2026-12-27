/**
 * Regression suite for AgentHub gateway proxy HTML/JSON/stream validation,
 * bounded SSE error body reads, account-switch session resets (settings & backup restore),
 * local-first light snapshot fallback during cloud 503, and /v1/agenthub/overview 429 metadata.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const deskIdentity = makeSyntheticRunnerIdentity();
const PUBLIC_A = 'https://gateway-a.example.org';
const TAILNET_A = 'https://station-a.example.ts.net:3443';
const PUBLIC_B = 'https://gateway-b.example.org';
const TAILNET_B = 'https://station-b.example.ts.net:3443';
const CAPTIVE_HTML = '<!DOCTYPE html><html><head><title>Sign in</title></head><body>Cloudflare Access</body></html>';

function makeHtmlResponse(status = 200): Response {
  return new Response(CAPTIVE_HTML, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

describe('AgentHub gateway proxy validation, account reset, and local fallback', () => {
  let server: OsmatServerHandle | undefined;
  let root = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  async function startServer(
    fetchImpl: typeof fetch,
    opts: { gateway?: string; tailnet?: string; token?: string } = {},
  ): Promise<string> {
    const gateway = opts.gateway ?? PUBLIC_A;
    const tailnet = opts.tailnet ?? TAILNET_A;
    const token = opts.token ?? 'tok-account-a';
    root = mkdtempSync(join(tmpdir(), 'osmat-gw-html-'));
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'));
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(deskIdentity));
    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: deskIdentity.device_id,
      registered: true,
      gateway,
      preferred_gateways: [tailnet],
    }));
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl,
    });
    server.productStore.updateSettings({
      agentHubBaseUrl: gateway,
      agentHubToken: token,
      agentHubCookie: '',
      agentHubCfClientId: 'cf-public',
      agentHubCfClientSecret: 'cf-secret',
    });
    server.runnerSidecar.syncGatewayHint(gateway, server.productStore.getPublicSettings().agentHubAuthFingerprint);
    return (await server.start(0, '127.0.0.1')).url;
  }

  it('rejects HTTP 200 HTML captive portals on Tailnet with GET failover + cooldown, rejects Public HTML with 502, and allows HTTP 204', async () => {
    const hits: string[] = [];
    let publicReturnsHtml = false;
    const base = await startServer(async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      hits.push(`${url.origin}${url.pathname}`);
      if (url.origin === TAILNET_A) return makeHtmlResponse(200);
      if (url.pathname === '/v3/remote/sessions/empty-204') return new Response(null, { status: 204 });
      if (publicReturnsHtml) return makeHtmlResponse(200);
      return Response.json({
        ok: true,
        cursor: 11,
        runners: [{ runner_id: 'r-pub', online: true }],
        sessions: [{ hub_session_id: 's-pub' }],
      });
    });

    // 1. Tailnet returns 200 text/html -> cools down Tailnet and fails over GET to Public
    const res1 = await fetch(`${base}/v3/remote/sessions`);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({
      ok: true,
      cursor: 11,
      sessions: [{ hub_session_id: 's-pub' }],
    });
    expect(hits).toEqual([`${TAILNET_A}/v3/remote/sessions`, `${PUBLIC_A}/v3/remote/sessions`]);

    // 2. Subsequent GET skips cooled-down Tailnet and goes straight to Public
    hits.length = 0;
    const res2 = await fetch(`${base}/v3/remote/sessions`);
    expect(res2.status).toBe(200);
    expect(hits).toEqual([`${PUBLIC_A}/v3/remote/sessions`]);

    // 3. HTTP 204 / empty non-HTML 2xx still succeeds on JSON proxy
    const res204 = await fetch(`${base}/v3/remote/sessions/empty-204`);
    expect(res204.status).toBe(204);

    // 4. Public returning 200 HTML never reports connected: true or wipes sessions with { ok: true }
    publicReturnsHtml = true;
    const statusRes = await fetch(`${base}/v1/agenthub/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      configured: true,
      connected: false,
      statusCode: 502,
      code: 'AGENTHUB_INVALID_RESPONSE',
    });

    const sessionsRes = await fetch(`${base}/v3/remote/sessions`);
    expect(sessionsRes.status).toBe(502);
    expect(await sessionsRes.json()).toMatchObject({
      ok: false,
      error: 'AGENTHUB_INVALID_RESPONSE',
    });
  });

  it('enforces POST write-once safety (duplicateWriteCount = 0) when Tailnet returns HTTP 200 HTML', async () => {
    let tailnetPosts = 0;
    let publicPosts = 0;
    const base = await startServer(async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      if ((init?.method ?? 'GET') === 'POST') {
        if (url.origin === TAILNET_A) {
          tailnetPosts += 1;
          return makeHtmlResponse(200);
        }
        publicPosts += 1;
        return Response.json({ ok: true, accepted: true });
      }
      return Response.json({ ok: true, runners: [], sessions: [] });
    });

    // Warm up Tailnet via GET so subsequent POST is routed to verified Tailnet
    const warmupRes = await fetch(`${base}/v3/remote/sessions`);
    expect(warmupRes.status).toBe(200);

    const postRes = await fetch(`${base}/v3/remote/runners/remote-desk/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: { action: 'send', text: 'hello' } }),
    });
    expect(postRes.status).toBe(502);
    expect(await postRes.json()).toMatchObject({ ok: false, error: 'command_outcome_unknown', indeterminate: true });
    expect(tailnetPosts).toBe(1);
    expect(publicPosts).toBe(0);

    // Tailnet is now in cooldown, so the next GET goes directly to Public
    const getHits: string[] = [];
    let tailnetDirectHtml = false;
    const client = new AgentHubGatewayClient(
      server!.productStore,
      async (input) => {
        const u = new URL(String(input));
        getHits.push(u.origin);
        return u.origin === TAILNET_A && tailnetDirectHtml ? makeHtmlResponse(200) : Response.json({ ok: true });
      },
      () => [TAILNET_A],
    );
    const warmupDirect = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(warmupDirect.status).toBe(200);
    expect(getHits).toEqual([TAILNET_A]);
    getHits.length = 0;
    tailnetDirectHtml = true;

    const postDirect = await client.proxyJson('POST', '/v3/remote/runners/remote-desk/commands', { x: 1 });
    expect(postDirect.status).toBe(502);
    expect(postDirect.code).toBe('command_outcome_unknown');
    expect(postDirect.body.indeterminate).toBe(true);
    expect(getHits).toEqual([TAILNET_A]);
    getHits.length = 0;
    const getAfter = await client.proxyJson('GET', '/v3/remote/sessions');
    expect(getAfter.status).toBe(200);
    expect(getHits).toEqual([PUBLIC_A]);
  });

  it('rejects HTML on SSE and desktop streams on Tailnet failover and Public, and handles slow first-byte + mid-stream drop', async () => {
    const hits: string[] = [];
    let publicSseMode: 'ok' | 'html' = 'ok';
    let tailnetSseMode: 'html' | 'slow-first-byte' | 'mid-stream-drop' = 'html';
    const base = await startServer(async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      hits.push(`${url.origin}${url.pathname}`);
      if (url.pathname.endsWith('/desktop/stream')) {
        if (url.origin === TAILNET_A) return makeHtmlResponse(200);
        if (publicSseMode === 'html') return makeHtmlResponse(200);
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (url.origin === TAILNET_A) {
        if (tailnetSseMode === 'html') return makeHtmlResponse(200);
        if (tailnetSseMode === 'slow-first-byte') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* noop */ }
              }, { once: true });
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: 1\ndata: {"ok":true}\n\n'));
            setTimeout(() => controller.error(Object.assign(new Error('premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })), 15);
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (publicSseMode === 'html') return makeHtmlResponse(200);
      return new Response('id: 42\ndata: {"source":"public"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    // 1. Tailnet 200 HTML on /v3/remote/stream -> fails over to Public SSE
    const sseRes = await fetch(`${base}/v3/remote/stream`);
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toContain('"source":"public"');
    expect(hits).toEqual([`${TAILNET_A}/v3/remote/stream`, `${PUBLIC_A}/v3/remote/stream`]);

    // 2. Public 200 HTML on /v3/remote/stream -> returns 502 AGENTHUB_INVALID_RESPONSE (never relays HTML)
    publicSseMode = 'html';
    const htmlSseRes = await fetch(`${base}/v3/remote/stream`);
    expect(htmlSseRes.status).toBe(502);
    expect(await htmlSseRes.json()).toMatchObject({ ok: false, error: 'AGENTHUB_INVALID_RESPONSE' });

    // 3. Desktop stream: Tailnet 200 HTML fails over to Public octet-stream; Public HTML preserves 501 desktop_stream_unsupported
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 65_000);
    publicSseMode = 'ok';
    hits.length = 0;
    const desktopOk = await fetch(`${base}/v3/remote/runners/remote-desk/desktop/stream`, {
      headers: { Origin: base },
    });
    expect(desktopOk.status).toBe(200);
    expect(desktopOk.headers.get('content-type')).toBe('application/octet-stream');
    expect(hits).toEqual([
      `${TAILNET_A}/v3/remote/runners/remote-desk/desktop/stream`,
      `${PUBLIC_A}/v3/remote/runners/remote-desk/desktop/stream`,
    ]);

    publicSseMode = 'html';
    const desktop501 = await fetch(`${base}/v3/remote/runners/remote-desk/desktop/stream`, {
      headers: { Origin: base },
    });
    expect(desktop501.status).toBe(501);
    expect(await desktop501.json()).toMatchObject({ ok: false, error: 'desktop_stream_unsupported' });

    // 4. Slow first-byte on Tailnet SSE -> fails over to Public within ~2s
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 130_000);
    publicSseMode = 'ok';
    tailnetSseMode = 'slow-first-byte';
    hits.length = 0;
    const slowRes = await fetch(`${base}/v3/remote/stream`);
    expect(slowRes.status).toBe(200);
    expect(await slowRes.text()).toContain('"source":"public"');
    expect(hits).toEqual([`${TAILNET_A}/v3/remote/stream`, `${PUBLIC_A}/v3/remote/stream`]);

    // 5. Mid-stream drop on Tailnet SSE -> marks Tailnet cooldown so next request skips Tailnet
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 195_000);
    tailnetSseMode = 'mid-stream-drop';
    hits.length = 0;
    const dropRes = await fetch(`${base}/v3/remote/stream`);
    expect(dropRes.status).toBe(200);
    await dropRes.text().catch(() => '');
    hits.length = 0;
    const afterDrop = await fetch(`${base}/v3/remote/stream`);
    expect(afterDrop.status).toBe(200);
    expect(await afterDrop.text()).toContain('"source":"public"');
    expect(hits).toEqual([`${PUBLIC_A}/v3/remote/stream`]);
  });

  it('bounds stalled non-2xx SSE error body reads and preserves HTTP status + Retry-After', async () => {
    let bodyCancelled = false;
    const base = await startServer(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v3/remote/stream') return new Response(null, { status: 404 });
      const stalledBody = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });
      return new Response(stalledBody, {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
      });
    });

    const t0 = Date.now();
    const res = await fetch(`${base}/v3/remote/stream`);
    const elapsed = Date.now() - t0;
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(await res.json()).toMatchObject({ ok: false, error: 'HTTP_429' });
    expect(bodyCancelled).toBe(true);
    expect(elapsed).toBeLessThan(4_500);
  });

  it('preserves 401/403 non-bypass on Tailnet and forwards HTTP 429 statusCode, retryAfterMs, and Retry-After on /v1/agenthub/overview', async () => {
    const hits: string[] = [];
    let statusToReturn = 401;
    const base = await startServer(async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      hits.push(url.origin);
      if (statusToReturn === 429) {
        return new Response(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
        });
      }
      return Response.json({ ok: false, error: statusToReturn === 401 ? 'unauthorized' : 'forbidden' }, { status: statusToReturn });
    });

    // 401 and 403 stay on Tailnet (zero Public bypass)
    const r401 = await fetch(`${base}/v3/remote/sessions`);
    expect(r401.status).toBe(401);
    expect(hits).toEqual([TAILNET_A]);

    hits.length = 0;
    statusToReturn = 403;
    const r403 = await fetch(`${base}/v3/remote/sessions`);
    expect(r403.status).toBe(403);
    expect(hits).toEqual([TAILNET_A]);

    // GET /v1/agenthub/overview forwards 429 statusCode, retryAfterMs, and Retry-After header
    hits.length = 0;
    statusToReturn = 429;
    const overviewRes = await fetch(`${base}/v1/agenthub/overview`);
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.headers.get('retry-after')).toBe('45');
    expect(await overviewRes.json()).toMatchObject({
      ok: true,
      configured: true,
      connected: false,
      statusCode: 429,
      code: 'rate_limited',
      retryAfterMs: 45_000,
    });
  });

  it('resets gateway state on account switch via PATCH /v1/product/settings and POST /v1/config/restore', async () => {
    let releaseSlowLogin!: () => void;
    let sseAborted = false;
    let sseConnected!: () => void;
    const sseReady = new Promise<void>((resolve) => { sseConnected = resolve; });
    const hits: string[] = [];

    const base = await startServer(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/auth/login') {
        await new Promise<void>((resolve) => { releaseSlowLogin = resolve; });
        return Response.json({ ok: true, token: 'stale-slow-login-token', user: { email: 'a@example.org' } });
      }
      if (!url.pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      hits.push(`${url.origin}${url.pathname}`);
      if (url.pathname === '/v3/remote/stream') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: 1\ndata: {"account":"A"}\n\n'));
            sseConnected();
            init?.signal?.addEventListener('abort', () => {
              sseAborted = true;
              try { controller.close(); } catch { /* noop */ }
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.origin === TAILNET_A && url.pathname === '/v3/remote/sessions') {
        return makeHtmlResponse(200);
      }
      return Response.json({ ok: true, cursor: 5, runners: [], sessions: [] });
    });

    // Export a backup bundle for Account B first
    server!.productStore.updateSettings({ agentHubBaseUrl: PUBLIC_B, agentHubToken: 'tok-account-b' });
    const backupBundle = await (await fetch(`${base}/v1/config/backup?includeSecrets=true`)).json();

    // Switch back to Account A
    server!.productStore.updateSettings({ agentHubBaseUrl: PUBLIC_A, agentHubToken: 'tok-account-a' });
    server!.runnerSidecar.syncGatewayHint(PUBLIC_A, server!.productStore.getPublicSettings().agentHubAuthFingerprint);

    // Trigger Tailnet cooldown on Account A via 200 HTML
    expect((await fetch(`${base}/v3/remote/sessions`)).status).toBe(200);
    // Start active SSE stream on Account A (goes to Public because Tailnet is in cooldown)
    const ssePromise = fetch(`${base}/v3/remote/stream`);
    await sseReady;
    // Start slow login for Account A
    const slowLoginPromise = fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: PUBLIC_A, email: 'a@example.org', password: 'secret' }),
    });
    await vi.waitFor(() => expect(releaseSlowLogin).toBeTypeOf('function'));

    // Switch account via PATCH /v1/product/settings -> must abort SSE, clear Tailnet cooldown, supersede slow login
    const patchRes = await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: PUBLIC_B, agentHubToken: 'tok-account-b-settings' }),
    });
    expect(patchRes.status).toBe(200);
    await vi.waitFor(() => expect(sseAborted).toBe(true));
    const sseStreamRes = await ssePromise;
    await sseStreamRes.text().catch(() => '');

    releaseSlowLogin();
    const slowLoginRes = await slowLoginPromise;
    expect(slowLoginRes.status).toBe(409);
    expect(await slowLoginRes.json()).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(server!.productStore.getSettings().agentHubToken).toBe('tok-account-b-settings');

    // Bind Account B to TAILNET_B and verify Tailnet cooldown was cleared (Account B hits TAILNET_B immediately)
    writeFileSync(join(root, 'data', 'runner', 'binding.json'), JSON.stringify({
      device_id: deskIdentity.device_id,
      registered: true,
      gateway: PUBLIC_B,
      preferred_gateways: [TAILNET_B],
    }));
    server!.runnerSidecar.syncGatewayHint(PUBLIC_B, server!.productStore.getPublicSettings().agentHubAuthFingerprint);
    hits.length = 0;
    const bRes = await fetch(`${base}/v3/remote/sessions`);
    expect(bRes.status).toBe(200);
    expect(hits).toEqual([`${TAILNET_B}/v3/remote/sessions`]);

    // Now test account switch via POST /v1/config/restore also resets gateway state & supersedes slow login
    let releaseSecondLogin!: () => void;
    releaseSlowLogin = () => { releaseSecondLogin?.(); };
    const slowLogin2 = fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: PUBLIC_A, email: 'a@example.org', password: 'secret' }),
    });
    await vi.waitFor(() => expect(releaseSlowLogin).toBeTypeOf('function'));

    const restoreRes = await fetch(`${base}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: backupBundle, mode: 'merge', dryRun: false }),
    });
    expect(restoreRes.status).toBe(200);
    releaseSlowLogin();
    const slowLogin2Res = await slowLogin2;
    expect(slowLogin2Res.status).toBe(409);
    expect(server!.productStore.getSettings().agentHubToken).toBe('tok-account-b');
  });

  it('keeps prefetched local light snapshots during cloud 503 when catalog fails, and rejects mismatched host generation', async () => {
    let currentGen = 'gen-ok';
    let failSnapshot = false;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: 4210,
          deviceId: 'runner-local-1',
          deviceName: 'local-pc',
          hostGeneration: currentGen,
        }),
        getCandidateLocalWebTokens: () => ['tok-local'],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/api/snapshot') {
          if (failSnapshot) {
            return Response.json({ ok: false, error: 'snapshot_timeout' }, { status: 503 });
          }
          return Response.json({
            cursor: 9,
            sessions: [
              {
                hub_session_id: 'hub-local-1',
                provider_session_id: 'prov-1',
                host_generation: 'gen-ok',
                title: 'Local Session',
                execution_state: 'idle',
              },
            ],
          });
        }
        return Response.json({ ok: true });
      },
    });

    // 1. Prefetch a valid light snapshot into cache
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-local-1');
    expect(detail.handled).toBe(true);
    expect(detail.status).toBe(200);

    // 2. Cloud 503 + transient catalog failure (fetchLiveSnapshot returns null) -> falls back to prefetched light snapshot
    failSnapshot = true;
    const recovered = await client.enrichRemoteSessionsResponse(503, { ok: false, error: 'gateway_down' });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: 503,
      sessions: [{ hub_session_id: 'hub-local-1' }],
    });

    // 3. Host-generation changes while cached light snapshot is stale -> verification guard rejects and returns original 503
    currentGen = 'gen-new';
    const rejected = await client.enrichRemoteSessionsResponse(503, { ok: false, error: 'gateway_down' });
    expect(rejected.status).toBe(503);
    expect(rejected.body).toEqual({ ok: false, error: 'gateway_down' });
  });
});
