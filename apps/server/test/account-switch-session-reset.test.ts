/**
 * Regression Tests: AgentHub account-switch session fencing & HTTP 499 propagation
 * (`account-switch-session-reset.test.ts`).
 * - Settings account switch (`PATCH /v1/product/settings`) resets `agentHubClient` session state
 * - Config backup restore (`POST /v1/config/restore`) resets `agentHubClient` session state
 * - Concurrent `/v1/agenthub/login` superseded by Settings switch returns `409 LOGIN_SUPERSEDED`
 * - Logout (`POST /v1/agenthub/logout`) with an active local `osmat-runner` propagates HTTP `499 CLIENT_ABORTED`
 *   on `/v3/remote/sessions`, `/v3/remote/runners/:id/hello`, and `/v3/remote/events`
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { ProductStore } from '../src/product-store.js';

function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolveDone) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveDone({
        server,
        port,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

function createOnlineRunnerMock(cloudPort: number, deviceId = 'dev-local-fencing') {
  return startMockServer((req, res) => {
    const url = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url === '/api/status') {
      res.end(
        JSON.stringify({
          type: 'status',
          result: {
            host_generation: 'gen-fencing-1',
            remote_connected: true,
            device_id: deviceId,
            device_name: 'Local-Fencing-Runner',
            gateway_url: `http://127.0.0.1:${cloudPort}`,
          },
        }),
      );
      return;
    }
    if (url.startsWith('/api/snapshot')) {
      res.end(
        JSON.stringify({
          type: 'snapshot',
          result: {
            sessions: [],
            pending_approvals: [],
            pending_questions: [],
            cursor: 1,
          },
        }),
      );
      return;
    }
    if (url.startsWith('/api/discover')) {
      res.end(JSON.stringify({ type: 'discover', result: { candidates: [], workspaces: [] } }));
      return;
    }
    if (url.startsWith('/api/models')) {
      res.end(JSON.stringify({ type: 'models', result: { models: [] } }));
      return;
    }
    if (url.startsWith('/api/events')) {
      res.end(JSON.stringify({ type: 'events', result: { events: [], cursor: 0, truncated: false } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: {} }));
  });
}

describe('AgentHub account-switch session reset & HTTP 499 propagation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('aborts active SSE streams and in-flight /v3/remote/sessions on Settings account switch', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-switch-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let releaseSessions: (() => void) | undefined;
    let sseResRef: ServerResponse | undefined;
    let markSseEntered!: () => void;
    let markSessionsEntered!: () => void;
    const sseEntered = new Promise<void>((r) => { markSseEntered = r; });
    const sessionsEntered = new Promise<void>((r) => { markSessionsEntered = r; });

    const cloud = await startMockServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/v3/remote/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('event: connected\ndata: {"account":"A"}\n\n');
        sseResRef = res;
        markSseEntered();
        return;
      }
      if (url.startsWith('/v3/remote/sessions')) {
        markSessionsEntered();
        releaseSessions = () => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, runners: [], sessions: [{ id: 'leaked-from-A' }] }));
          }
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => cloud.close());

    const app = createOsmatServer({
      dataDir: tempDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: 1,
    });
    const { port } = await app.start(0, '127.0.0.1');
    cleanups.push(() => app.shutdown());
    const base = `http://127.0.0.1:${port}`;

    await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: `http://127.0.0.1:${cloud.port}`, agentHubToken: 'tok-A' }),
    });

    const sseAbort = new AbortController();
    const sseRespP = fetch(`${base}/v3/remote/stream`, { signal: sseAbort.signal });
    const sessRespP = fetch(`${base}/v3/remote/sessions`);
    await Promise.all([sseEntered, sessionsEntered]);

    const sseResp = await sseRespP;
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain('"account":"A"');

    // Switch account via Settings PATCH
    const patchRes = await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubToken: 'tok-B' }),
    });
    expect(patchRes.status).toBe(200);

    // Emit late old-account data after switch
    if (sseResRef && !sseResRef.writableEnded && !sseResRef.destroyed) {
      sseResRef.write('event: message\ndata: {"account":"leaked-A"}\n\n');
    }
    releaseSessions?.();

    const sessResp = await sessRespP;
    const sessBody = (await sessResp.json()) as Record<string, unknown>;
    expect(sessResp.status).toBe(499);
    expect(sessBody.error).toBe('CLIENT_ABORTED');

    const nextSse = await Promise.race([
      reader.read().then(({ done, value }) => ({ done, text: value ? decoder.decode(value) : '' })),
      new Promise<{ done: boolean; text: string }>((r) => setTimeout(() => r({ done: false, text: 'TIMEOUT' }), 300)),
    ]);
    expect(nextSse.done).toBe(true);
    expect(nextSse.text).not.toContain('leaked-A');
    sseAbort.abort();
    await reader.cancel().catch(() => {});
  });

  it('aborts active SSE streams and in-flight /v3/remote/sessions on config backup restore', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-restore-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let releaseSessions: (() => void) | undefined;
    let sseResRef: ServerResponse | undefined;
    let markSseEntered!: () => void;
    let markSessionsEntered!: () => void;
    const sseEntered = new Promise<void>((r) => { markSseEntered = r; });
    const sessionsEntered = new Promise<void>((r) => { markSessionsEntered = r; });

    const cloud = await startMockServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/v3/remote/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('event: connected\ndata: {"account":"A"}\n\n');
        sseResRef = res;
        markSseEntered();
        return;
      }
      if (url.startsWith('/v3/remote/sessions')) {
        markSessionsEntered();
        releaseSessions = () => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, runners: [], sessions: [{ id: 'leaked-restore-A' }] }));
          }
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => cloud.close());

    const app = createOsmatServer({
      dataDir: tempDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: 1,
    });
    const { port } = await app.start(0, '127.0.0.1');
    cleanups.push(() => app.shutdown());
    const base = `http://127.0.0.1:${port}`;

    await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: `http://127.0.0.1:${cloud.port}`, agentHubToken: 'tok-A' }),
    });

    // Export a valid backup bundle with secrets, then mutate token to account B
    const backupRes = await fetch(`${base}/v1/config/backup?includeSecrets=true`);
    expect(backupRes.status).toBe(200);
    const bundle = (await backupRes.json()) as {
      settings?: { agentHubToken?: string; agentHubBaseUrl?: string };
      [k: string]: unknown;
    };
    if (bundle.settings) {
      bundle.settings.agentHubToken = 'tok-B-from-backup';
    }

    const sseAbort = new AbortController();
    const sseRespP = fetch(`${base}/v3/remote/stream`, { signal: sseAbort.signal });
    const sessRespP = fetch(`${base}/v3/remote/sessions`);
    await Promise.all([sseEntered, sessionsEntered]);

    const sseResp = await sseRespP;
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read();

    const restoreRes = await fetch(`${base}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'merge', dryRun: false, bundle }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreJson = (await restoreRes.json()) as { applied?: boolean };
    expect(restoreJson.applied).toBe(true);

    if (sseResRef && !sseResRef.writableEnded && !sseResRef.destroyed) {
      sseResRef.write('event: message\ndata: {"account":"leaked-restore-A"}\n\n');
    }
    releaseSessions?.();

    const sessResp = await sessRespP;
    const sessBody = (await sessResp.json()) as Record<string, unknown>;
    expect(sessResp.status).toBe(499);
    expect(sessBody.error).toBe('CLIENT_ABORTED');

    const nextSse = await Promise.race([
      reader.read().then(({ done, value }) => ({ done, text: value ? decoder.decode(value) : '' })),
      new Promise<{ done: boolean; text: string }>((r) => setTimeout(() => r({ done: false, text: 'TIMEOUT' }), 300)),
    ]);
    expect(nextSse.done).toBe(true);
    expect(nextSse.text).not.toContain('leaked-restore-A');
    sseAbort.abort();
    await reader.cancel().catch(() => {});
  });

  it('supersedes an in-flight /v1/agenthub/login when Settings updates credentials', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-supersede-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let releaseLogin: (() => void) | undefined;
    let markLoginEntered!: () => void;
    const loginEntered = new Promise<void>((r) => { markLoginEntered = r; });

    const cloud = await startMockServer((req, res) => {
      if ((req.url ?? '').startsWith('/v1/auth/login')) {
        markLoginEntered();
        releaseLogin = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, token: 'stale-login-token', user: { email: 'old@example.com' } }));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => cloud.close());

    const app = createOsmatServer({
      dataDir: tempDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: 1,
    });
    const { port } = await app.start(0, '127.0.0.1');
    cleanups.push(() => app.shutdown());
    const base = `http://127.0.0.1:${port}`;

    const loginRespP = fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${cloud.port}`,
        email: 'old@example.com',
        password: 'secret-password',
      }),
    });
    await loginEntered;

    // Supersede the in-flight login via Settings PATCH
    const patchRes = await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentHubBaseUrl: `http://127.0.0.1:${cloud.port}`,
        agentHubToken: 'fresh-settings-token',
      }),
    });
    expect(patchRes.status).toBe(200);

    releaseLogin?.();
    const loginResp = await loginRespP;
    const loginBody = (await loginResp.json()) as Record<string, unknown>;
    expect(loginResp.status).toBe(409);
    expect(loginBody.error).toBe('LOGIN_SUPERSEDED');

    // Verify stored credentials were not overwritten by the superseded login
    const backupRes = await fetch(`${base}/v1/config/backup?includeSecrets=true`);
    const backup = (await backupRes.json()) as { settings?: { agentHubToken?: string } };
    expect(backup.settings?.agentHubToken).toBe('fresh-settings-token');
  });

  it('propagates HTTP 499 CLIENT_ABORTED on logout with an active local osmat-runner across sessions, hello, and events', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-logout-499-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    writeFileSync(
      join(runnerDir, 'local-web.token'),
      'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789\n',
      'utf8',
    );

    const deviceId = 'dev-local-499';
    let markSessions!: () => void;
    let markHello!: () => void;
    let markEvents!: () => void;
    const sessionsEntered = new Promise<void>((r) => { markSessions = r; });
    const helloEntered = new Promise<void>((r) => { markHello = r; });
    const eventsEntered = new Promise<void>((r) => { markEvents = r; });

    const cloud = await startMockServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/v3/remote/sessions')) { markSessions(); return; }
      if (url.startsWith(`/v3/remote/runners/${deviceId}/hello`)) { markHello(); return; }
      if (url.startsWith('/v3/remote/events')) { markEvents(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => cloud.close());

    const runner = await createOnlineRunnerMock(cloud.port, deviceId);
    cleanups.push(() => runner.close());

    const app = createOsmatServer({
      dataDir: tempDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: runner.port,
    });
    const { port } = await app.start(0, '127.0.0.1');
    cleanups.push(() => app.shutdown());
    const base = `http://127.0.0.1:${port}`;

    await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: `http://127.0.0.1:${cloud.port}`, agentHubToken: 'tok-active' }),
    });

    const sessionsP = fetch(`${base}/v3/remote/sessions`);
    const helloP = fetch(`${base}/v3/remote/runners/${deviceId}/hello`);
    const eventsP = fetch(`${base}/v3/remote/events?runner=${deviceId}&after=0&limit=50`);
    await Promise.all([sessionsEntered, helloEntered, eventsEntered]);

    const logoutRes = await fetch(`${base}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes.status).toBe(200);

    const [sessionsRes, helloRes, eventsRes] = await Promise.all([sessionsP, helloP, eventsP]);
    const [sessionsBody, helloBody, eventsBody] = await Promise.all([
      sessionsRes.json() as Promise<Record<string, unknown>>,
      helloRes.json() as Promise<Record<string, unknown>>,
      eventsRes.json() as Promise<Record<string, unknown>>,
    ]);

    expect(sessionsRes.status).toBe(499);
    expect(sessionsBody.error).toBe('CLIENT_ABORTED');
    expect(helloRes.status).toBe(499);
    expect(helloBody.error).toBe('CLIENT_ABORTED');
    expect(eventsRes.status).toBe(499);
    expect(eventsBody.error).toBe('CLIENT_ABORTED');
  });

  it('guards cloudStatus === 499 directly inside LocalOsmatRunnerDirectClient enrich methods', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-direct-499-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const productStore = new ProductStore(join(tempDir, 'product.sqlite'));
    cleanups.push(async () => productStore.close());
    const stubSidecar = {
      getStatus: async () => ({
        running: true,
        hostGeneration: 'gen-direct-499',
        port: 1,
        deviceId: 'dev-direct-499',
        deviceName: 'Stub-Runner',
      }),
    } as unknown as AgentHubRunnerSidecarManager;

    const direct = new LocalOsmatRunnerDirectClient({ runnerSidecar: stubSidecar, productStore });
    const abortBody = { ok: false, error: 'CLIENT_ABORTED', message: 'Account session changed.' };

    const sessionsOut = await direct.enrichRemoteSessionsResponse(499, abortBody);
    expect(sessionsOut).toEqual({ status: 499, body: abortBody });

    const helloOut = await direct.enrichRemoteRunnerHelloResponse('dev-direct-499', 499, abortBody, []);
    expect(helloOut).toEqual({ status: 499, body: abortBody });
  });
});
