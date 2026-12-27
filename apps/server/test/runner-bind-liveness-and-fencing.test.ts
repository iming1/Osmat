/**
 * Behavioral regression suite for:
 * 1) Coalesced `autoBindToGateway` per-caller liveness decoupling (superseded Login #1 vs live Login #2 / manual bind)
 * 2) `POST /v1/desktop/osmat-runner/auto-bind` loginGeneration fencing against concurrent `POST /v1/agenthub/logout`
 * 3) Mid-probe `statusEpoch` bump before `doStart` without stale `portOccupiedByOther` / `runnerStarting` flags
 * 4) `POST /v1/agenthub/login` preflight skipping 9-second host-supervised wait when runner is stopped
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { readRunnerGatewayHintFromDir } from '../src/osmat-home.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('@osmat/server runner bind liveness, manual auto-bind fencing & stale status flags', () => {
  const tempDirs: string[] = [];
  const sidecars: AgentHubRunnerSidecarManager[] = [];
  const servers: OsmatServerHandle[] = [];
  const rawServers: Server[] = [];

  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  const listenServer = async (srv: Server): Promise<{ server: Server; port: number; url: string }> => {
    rawServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const { port } = srv.address() as AddressInfo;
    return { server: srv, port, url: `http://127.0.0.1:${port}` };
  };

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.shutdown();
    }
    while (sidecars.length > 0) {
      await sidecars.pop()!.shutdown().catch(() => undefined);
    }
    while (rawServers.length > 0) {
      const srv = rawServers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps coalesced autoBindToGateway alive when Login #1 is superseded by Login #2 and manual bind, and aborts when all callers become stale', async () => {
    const root = makeTmp('osmat-coalesce-live-');
    const osmatRunnerDir = join(root, 'osmat-runner');
    const legacyDir = join(root, 'legacy-agenthub');
    const bindCalls: Array<{ gateway: string; bindingCode: string }> = [];
    const statusEntered = createDeferred();
    const releaseStatus = createDeferred();
    let statusCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          statusEntered.resolve();
          await releaseStatus.promise;
        }
        return Response.json({ type: 'status', remote_connected: true });
      }
      if (url.endsWith('/')) {
        return new Response('', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_live_token_123456' } });
      }
      if (url.endsWith('/api/device/bind')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { gateway: string; binding_code: string };
        bindCalls.push({ gateway: body.gateway, bindingCode: body.binding_code });
        return Response.json({ binding: { device_id: 'dev-coalesced-ok' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      port: 46101,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl,
    });
    sidecars.push(sidecar);

    let generation = 1;
    const login1 = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_1', {
      authFingerprint: 'fp_same',
      isCurrent: () => generation === 1,
    });
    await statusEntered.promise;

    // Login #2 supersedes Login #1 on the same (gateway, authFingerprint, forceRebind) key
    generation = 2;
    const login2 = sidecar.autoBindToGateway('https://hub.example.test/', 'CODE_2', {
      authFingerprint: 'fp_same',
      isCurrent: () => generation === 2,
    });
    const manualBind = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_MANUAL', {
      authFingerprint: 'fp_same',
    });

    releaseStatus.resolve();
    const [res1, res2, resManual] = await Promise.all([login1, login2, manualBind]);

    expect(res1).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(res2).toMatchObject({
      ok: true,
      deviceId: 'dev-coalesced-ok',
      boundGateway: 'https://hub.example.test',
      authFingerprint: 'fp_same',
    });
    expect(resManual).toBe(res2);
    expect(bindCalls).toEqual([{ gateway: 'https://hub.example.test', bindingCode: 'CODE_1' }]);
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir)).toEqual({
      gatewayUrl: 'https://hub.example.test',
      authFingerprint: 'fp_same',
    });

    // If ALL attached callers become superseded before /api/device/bind, shared bind aborts cleanly
    const root2 = makeTmp('osmat-coalesce-all-stale-');
    const osmatRunnerDir2 = join(root2, 'osmat-runner');
    const bindCalls2: string[] = [];
    const csrfEntered = createDeferred();
    const releaseCsrf = createDeferred();
    const sidecar2 = new AgentHubRunnerSidecarManager({
      port: 46102,
      defaultWorkspaceRoot: root2,
      osmatRunnerDir: osmatRunnerDir2,
      agentHubHomeDir: join(root2, 'legacy'),
      fetchImpl: (async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/status')) return Response.json({ type: 'status', remote_connected: true });
        if (url.endsWith('/')) {
          csrfEntered.resolve();
          await releaseCsrf.promise;
          return new Response('', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_stale_token_123456' } });
        }
        if (url.endsWith('/api/device/bind')) {
          bindCalls2.push(url);
          return Response.json({ binding: { device_id: 'dev-should-not-bind' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch,
    });
    sidecars.push(sidecar2);

    let gen2 = 1;
    const staleA = sidecar2.autoBindToGateway('https://hub.example.test', 'CODE_A', {
      authFingerprint: 'fp_stale',
      isCurrent: () => gen2 === 1,
    });
    await csrfEntered.promise;
    gen2 = 2;
    const staleB = sidecar2.autoBindToGateway('https://hub.example.test', 'CODE_B', {
      authFingerprint: 'fp_stale',
      isCurrent: () => gen2 === 2,
    });
    gen2 = 3;
    releaseCsrf.resolve();

    const [outA, outB] = await Promise.all([staleA, staleB]);
    expect(outA).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(outB).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(bindCalls2).toEqual([]);
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir2)).toBeNull();
  });

  it('fences POST /v1/desktop/osmat-runner/auto-bind with loginGeneration when raced against POST /v1/agenthub/logout', async () => {
    const root = makeTmp('osmat-manual-bind-logout-race-');
    const dataDir = join(root, 'data');
    const osmatRunnerDir = join(root, 'osmat-runner');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let pauseStage: 'none' | 'binding-code' | 'csrf' = 'none';
    const bindingCodeEntered = createDeferred();
    const releaseBindingCode = createDeferred();
    const csrfEntered = createDeferred();
    const releaseCsrf = createDeferred();
    const runnerBindPayloads: Array<{ gateway?: string; binding_code?: string }> = [];

    const fakeGateway = await listenServer(
      createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/v1/auth/login') {
          res.writeHead(200, {
            ...JSON_HEADERS,
            'Set-Cookie': 'agent_pulse_session=session_account_a; Path=/; HttpOnly',
          });
          res.end(JSON.stringify({ ok: true, user: { email: 'account-a@example.test' } }));
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/device-bindings') {
          void (async () => {
            if (pauseStage === 'binding-code') {
              bindingCodeEntered.resolve();
              await releaseBindingCode.promise;
            }
            res.writeHead(200, JSON_HEADERS);
            res.end(JSON.stringify({ binding_code: 'CODE_FOR_ACCOUNT_A' }));
          })();
          return;
        }
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false }));
      }),
    );

    const fakeRunner = await listenServer(
      createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/status') {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ type: 'status', remote_connected: false }));
          return;
        }
        if (req.method === 'GET' && req.url === '/') {
          void (async () => {
            if (pauseStage === 'csrf') {
              csrfEntered.resolve();
              await releaseCsrf.promise;
            }
            res.writeHead(200, { 'x-agenthub-csrf': 'csrf_manual_race_123456' });
            res.end('ok');
          })();
          return;
        }
        if (req.method === 'POST' && req.url === '/api/device/bind') {
          let raw = '';
          req.on('data', (chunk) => { raw += String(chunk); });
          req.on('end', () => {
            runnerBindPayloads.push(JSON.parse(raw || '{}') as { gateway?: string; binding_code?: string });
            res.writeHead(200, JSON_HEADERS);
            res.end(JSON.stringify({ binding: { device_id: 'dev-account-a' } }));
          });
          return;
        }
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false }));
      }),
    );

    vi.stubEnv('OSMAT_RUNNER_DIR', osmatRunnerDir);
    vi.stubEnv('OSMAT_RUNNER_PORT', String(fakeRunner.port));
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      port: 0,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Stage 1: Logout arrives while manual auto-bind is awaiting createDeviceBindingCode
    const loginRes1 = await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: fakeGateway.url, email: 'account-a@example.test', password: 'pw' }),
    });
    expect(loginRes1.status).toBe(200);
    rmSync(join(osmatRunnerDir, 'gateway-sync.json'), { force: true });
    runnerBindPayloads.length = 0;

    pauseStage = 'binding-code';
    const bindReq1 = fetch(`${url}/v1/desktop/osmat-runner/auto-bind`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ forceRebind: true }),
    });
    await bindingCodeEntered.promise;

    const logoutRes1 = await fetch(`${url}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes1.status).toBe(200);
    releaseBindingCode.resolve();

    const bindRes1 = await bindReq1;
    expect(bindRes1.status).toBe(409);
    expect(await bindRes1.json()).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(runnerBindPayloads).toEqual([]);
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir)).toBeNull();

    // Stage 2: Logout arrives while manual auto-bind is inside runnerSidecar.autoBindToGateway (CSRF fetch)
    pauseStage = 'none';
    const loginRes2 = await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: fakeGateway.url, email: 'account-a@example.test', password: 'pw' }),
    });
    expect(loginRes2.status).toBe(200);
    rmSync(join(osmatRunnerDir, 'gateway-sync.json'), { force: true });
    runnerBindPayloads.length = 0;

    pauseStage = 'csrf';
    const bindReq2 = fetch(`${url}/v1/desktop/osmat-runner/auto-bind`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ forceRebind: true }),
    });
    await csrfEntered.promise;

    const logoutRes2 = await fetch(`${url}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutRes2.status).toBe(200);
    releaseCsrf.resolve();

    const bindRes2 = await bindReq2;
    expect(bindRes2.status).toBe(409);
    expect(await bindRes2.json()).toMatchObject({ ok: false, error: 'LOGIN_SUPERSEDED' });
    expect(runnerBindPayloads).toEqual([]);
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir)).toBeNull();
  });

  it('reads portOccupiedByOther and runnerStarting from fresh getStatus(true) snapshots across mid-probe statusEpoch bumps', async () => {
    const runEpochRaceCase = async (initialProbe: 'port-conflict' | 'daemon-starting') => {
      const wsDir = makeTmp(`osmat-epoch-race-${initialProbe}-`);
      const pidLog = join(wsDir, 'pids.log');
      writeFileSync(
        join(wsDir, 'web'),
        `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
setInterval(() => {}, 1000);
`,
        'utf8',
      );
      vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

      const readLatestPid = (): number => {
        if (!existsSync(pidLog)) return 0;
        const lines = readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean);
        return lines.length > 0 ? Number(lines[lines.length - 1]) : 0;
      };

      let probeCount = 0;
      let sidecar!: AgentHubRunnerSidecarManager;
      sidecar = new AgentHubRunnerSidecarManager({
        defaultWorkspaceRoot: wsDir,
        runnerBinPath: process.execPath,
        port: initialProbe === 'port-conflict' ? 46111 : 46112,
        osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
        agentHubHomeDir: join(wsDir, '.agenthub'),
        startupTimeoutMs: 2_000,
        fetchImpl: (async () => {
          probeCount += 1;
          if (probeCount === 1) {
            if (initialProbe === 'port-conflict') {
              return new Response('<html>other service</html>', {
                status: 200,
                headers: { 'Content-Type': 'text/html' },
              });
            }
            return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
          }
          if (probeCount === 2) {
            // Mid-probe statusEpoch bump while the port is now completely free/closed!
            sidecar.invalidateStatusCache();
            throw new Error('ECONNREFUSED');
          }
          const pid = readLatestPid();
          if (pid > 0 && isPidAlive(pid)) {
            return Response.json({ type: 'status', result: { host_generation: `pid-${pid}` } });
          }
          throw new Error('ECONNREFUSED');
        }) as typeof fetch,
      });
      sidecars.push(sidecar);

      const first = await sidecar.getStatus(true);
      if (initialProbe === 'port-conflict') {
        expect(first.portOccupiedByOther).toBe(true);
        expect(first.runnerStarting).toBe(false);
      } else {
        expect(first.portOccupiedByOther).toBe(false);
        expect(first.runnerStarting).toBe(true);
      }

      // doStart() runs probeCount === 2 (with mid-probe statusEpoch bump), sees free port, and starts cleanly
      const started = await sidecar.start(wsDir);
      expect(started.ok).toBe(true);
      expect(started.statusCode).toBe(200);
      expect(started.status.state).toBe('managed_running');
      expect(started.status.portOccupiedByOther).toBe(false);
      expect(started.status.runnerStarting).toBe(false);
    };

    await runEpochRaceCase('port-conflict');
    await runEpochRaceCase('daemon-starting');
  });

  it('skips the 9-second host-supervised wait on POST /v1/agenthub/login when runner is stopped', async () => {
    const root = makeTmp('osmat-login-host-stopped-');
    const dataDir = join(root, 'data');
    const osmatRunnerDir = join(root, 'osmat-runner');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let bindingCodeRequests = 0;
    const fakeGateway = await listenServer(
      createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/v1/auth/login') {
          res.writeHead(200, {
            ...JSON_HEADERS,
            'Set-Cookie': 'agent_pulse_session=session_host_stopped; Path=/; HttpOnly',
          });
          res.end(JSON.stringify({ ok: true, user: { email: 'desktop@example.test' } }));
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/device-bindings') {
          bindingCodeRequests += 1;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ binding_code: 'SHOULD_NOT_BE_REQUESTED' }));
          return;
        }
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false }));
      }),
    );

    // Reserve and immediately close an ephemeral port so the runner port is guaranteed closed
    const closedProbe = createServer();
    await new Promise<void>((resolve) => closedProbe.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (closedProbe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closedProbe.close(() => resolve()));

    vi.stubEnv('OSMAT_RUNNER_DIR', osmatRunnerDir);
    vi.stubEnv('OSMAT_RUNNER_PORT', String(closedPort));
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      port: 0,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const startedAt = Date.now();
    const loginRes = await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: fakeGateway.url, email: 'desktop@example.test', password: 'pw' }),
    });
    const elapsedMs = Date.now() - startedAt;

    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as {
      ok: boolean;
      runnerBinding?: { attempted: boolean; bound: boolean; reason?: string };
    };
    expect(body.ok).toBe(true);
    expect(body.runnerBinding).toEqual({
      attempted: false,
      bound: false,
      reason: 'RUNNER_NOT_RUNNING',
    });
    expect(bindingCodeRequests).toBe(0);
    expect(elapsedMs).toBeLessThan(3_000);
  });
});
