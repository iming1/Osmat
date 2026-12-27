/**
 * Cross-device PC command receipt normalization & HTTP 409 preservation regression tests.
 * Verifies Cloud Gateway nested `body.receipt` envelopes, flat legacy receipts,
 * `indeterminate` safety, and HTTP 409 conflict preservation through `/v1/cross-device/invoke`.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { crossDeviceToolErrorStatus } from '../src/cross-device-session-helpers.js';

const RUNNER_ID = 'pc-cloud-receipt';
const WS_ID = 'ws-receipt-0123456789abcdef';

function makeStubClient(
  commandHandler: (body: Record<string, unknown>) => {
    ok: boolean;
    status: number;
    code?: string;
    body: Record<string, unknown>;
  },
) {
  return {
    proxyJson: async (method: string, path: string, body?: unknown) => {
      if (method === 'GET' && path === '/v3/remote/sessions') {
        return {
          ok: true,
          status: 200,
          body: {
            cursor: 7,
            runners: [
              {
                runner_id: RUNNER_ID,
                online: true,
                hello: {
                  device_name: 'Cloud-PC',
                  host_generation: 'gen-receipt-1',
                  workspaces: [WS_ID],
                  available_agents: [{ id: 'osmat', available: true, launchable: true }],
                },
              },
            ],
            sessions: [],
          },
        };
      }
      if (method === 'POST' && path === `/v3/remote/runners/${RUNNER_ID}/commands`) {
        return commandHandler((body ?? {}) as Record<string, unknown>);
      }
      return { ok: false, status: 404, body: {} };
    },
  } as unknown as Parameters<typeof executePcControlAction>[0]['agentHubClient'];
}

const noopResolveRemoteControl: Parameters<typeof executePcControlAction>[0]['resolveRemoteControl'] = async () => ({
  ok: false,
  source: 'manual',
  runnerId: RUNNER_ID,
  deviceName: '',
  deviceCode: '',
  tailnetCoordUrl: '',
  tailnetRelayUrl: '',
  publicCoordUrl: '',
  publicRelayUrl: '',
  hostRunning: false,
  requiresPin: false,
});

function startJsonServer(
  handler: (method: string, url: string, body: Record<string, unknown>) => {
    status: number;
    headers?: Record<string, string | string[]>;
    body: unknown;
  },
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolveDone) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.trim()) parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const out = handler((req.method ?? 'GET').toUpperCase(), req.url ?? '/', parsed);
        res.writeHead(out.status, { 'Content-Type': 'application/json', ...(out.headers ?? {}) });
        res.end(JSON.stringify(out.body));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveDone({
        server,
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('cross-device PC command receipt normalization & HTTP 409 preservation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it.each(['accepted', 'running', 'succeeded'] as const)(
    'accepts nested Cloud receipt status "%s" with matching receipt.client_cmd_id, top-level fallback, or omitted client_cmd_id',
    async (status) => {
      for (const variant of ['receipt-id', 'top-level-id', 'no-id'] as const) {
        const res = await executePcControlAction({
          agentHubClient: makeStubClient((body) => {
            const cmdId = String(body.client_cmd_id ?? '');
            return {
              ok: true,
              status: 200,
              body: {
                ok: true,
                ...(variant === 'top-level-id' ? { client_cmd_id: cmdId } : {}),
                receipt: {
                  status,
                  ...(variant === 'receipt-id' ? { client_cmd_id: cmdId } : {}),
                },
              },
            };
          }),
          resolveRemoteControl: noopResolveRemoteControl,
          input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: `run ${status} ${variant}` },
        });
        expect(res.ok).toBe(true);
        expect(crossDeviceToolErrorStatus(res)).toBe(200);
        expect(res.data).toMatchObject({
          runnerId: RUNNER_ID,
          workspaceId: WS_ID,
          cursor: 7,
          status,
        });
        expect(typeof (res.data as Record<string, unknown>).commandId).toBe('string');
      }
    },
  );

  it('classifies nested rejected host_generation_mismatch & stale_host_generation as HTTP 409 and generic rejected as HTTP 400', async () => {
    for (const mismatchCode of ['host_generation_mismatch', 'stale_host_generation'] as const) {
      const res = await executePcControlAction({
        agentHubClient: makeStubClient((body) => ({
          ok: true,
          status: 200,
          body: {
            ok: true,
            receipt: {
              status: 'rejected',
              client_cmd_id: body.client_cmd_id,
              code: mismatchCode,
              message: `Remote host restarted (${mismatchCode})`,
            },
          },
        })),
        resolveRemoteControl: noopResolveRemoteControl,
        input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'run tests' },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(mismatchCode);
      expect(res.status).toBe(409);
      expect(res.message).toBe(`Remote host restarted (${mismatchCode})`);
      expect(res.data).toMatchObject({ runnerId: RUNNER_ID, status: 'rejected', cursor: 7 });
      expect(crossDeviceToolErrorStatus(res)).toBe(409);
    }

    const genericRejected = await executePcControlAction({
      agentHubClient: makeStubClient((body) => ({
        ok: true,
        status: 200,
        body: {
          ok: true,
          receipt: {
            status: 'rejected',
            client_cmd_id: body.client_cmd_id,
            code: 'workspace_not_authorized',
            message: 'Workspace rejected by runner',
          },
        },
      })),
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: RUNNER_ID, action: 'cancel_session', hubSessionId: 'hub-1' },
    });
    expect(genericRejected.ok).toBe(false);
    expect(genericRejected.code).toBe('workspace_not_authorized');
    expect(genericRejected.status).toBe(400);
    expect(genericRejected.message).toBe('Workspace rejected by runner');
    expect(genericRejected.data).toMatchObject({ runnerId: RUNNER_ID, hubSessionId: 'hub-1', status: 'rejected' });
    expect(crossDeviceToolErrorStatus(genericRejected)).toBe(400);
  });

  it('classifies nested failed receipt as deterministic HTTP 400 with receipt status and error details', async () => {
    const res = await executePcControlAction({
      agentHubClient: makeStubClient((body) => ({
        ok: true,
        status: 200,
        body: {
          ok: true,
          receipt: {
            status: 'failed',
            client_cmd_id: body.client_cmd_id,
            code: 'agent_crashed',
            message: 'Child process exited unexpectedly',
          },
        },
      })),
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'run build' },
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('agent_crashed');
    expect(res.status).toBe(400);
    expect(res.message).toBe('Child process exited unexpectedly');
    expect(res.data).toMatchObject({ runnerId: RUNNER_ID, status: 'failed' });
    expect(crossDeviceToolErrorStatus(res)).toBe(400);
  });

  it('never returns ok:true for nested indeterminate receipts and guides read_session reconciliation', async () => {
    const res = await executePcControlAction({
      agentHubClient: makeStubClient((body) => ({
        ok: true,
        status: 200,
        body: {
          ok: true,
          receipt: {
            status: 'indeterminate',
            client_cmd_id: body.client_cmd_id,
          },
        },
      })),
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'check status' },
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('COMMAND_OUTCOME_UNKNOWN');
    expect(res.data).toMatchObject({ runnerId: RUNNER_ID, status: 'indeterminate' });
    expect(res.message).toContain('read_session');
    expect(res.message).toContain('commandId');
    expect(crossDeviceToolErrorStatus(res)).toBe(502);
  });

  it('rejects mismatched client_cmd_id and malformed/missing receipts as COMMAND_OUTCOME_UNKNOWN', async () => {
    const badPayloads: Array<Record<string, unknown>> = [
      { ok: true, receipt: { status: 'accepted', client_cmd_id: 'wrong-cmd-id' } },
      { ok: true, client_cmd_id: 'wrong-top-id', receipt: { status: 'running' } },
      { ok: true },
      { ok: true, receipt: null },
      { ok: true, receipt: { foo: 'bar' } },
      { ok: true, receipt: { status: 'mystery_status' } },
      { status: 'queued' },
      { status: 'queued', client_cmd_id: 'wrong-flat-id' },
    ];

    for (const payload of badPayloads) {
      const res = await executePcControlAction({
        agentHubClient: makeStubClient(() => ({ ok: true, status: 200, body: payload })),
        resolveRemoteControl: noopResolveRemoteControl,
        input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'run check' },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('COMMAND_OUTCOME_UNKNOWN');
      expect(res.data).toMatchObject({ runnerId: RUNNER_ID, status: 'indeterminate' });
    }
  });

  it('preserves flat legacy queued (matching client_cmd_id) and flat accepted receipts', async () => {
    const queued = await executePcControlAction({
      agentHubClient: makeStubClient((body) => ({
        ok: true,
        status: 202,
        body: { status: 'queued', seq: 1, client_cmd_id: body.client_cmd_id },
      })),
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'legacy queued' },
    });
    expect(queued.ok).toBe(true);
    expect(queued.data).toMatchObject({ runnerId: RUNNER_ID, status: 'queued' });

    const accepted = await executePcControlAction({
      agentHubClient: makeStubClient(() => ({
        ok: true,
        status: 200,
        body: { status: 'accepted' },
      })),
      resolveRemoteControl: noopResolveRemoteControl,
      input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'legacy accepted' },
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.data).toMatchObject({ runnerId: RUNNER_ID, status: 'accepted' });
  });

  it('preserves HTTP 409 end-to-end on /v1/cross-device/invoke for both nested mismatch receipts and upstream 409', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-receipt-409-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let mode: 'nested-409' | 'upstream-409' | 'nested-accepted' = 'nested-409';
    const fakePlatform = await startJsonServer((method, url, body) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        return {
          status: 200,
          headers: { 'Set-Cookie': ['agent_pulse_session=sess-409; Path=/; HttpOnly'] },
          body: { ok: true, user: { email: 'tanner@example.test' } },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        return {
          status: 200,
          body: {
            cursor: 12,
            runners: [
              {
                runner_id: RUNNER_ID,
                online: true,
                hello: {
                  device_name: 'Cloud-PC',
                  host_generation: 'gen-409-1',
                  workspaces: [WS_ID],
                  available_agents: [{ id: 'osmat', available: true, launchable: true }],
                },
              },
            ],
            sessions: [],
          },
        };
      }
      if (method === 'POST' && url === `/v3/remote/runners/${RUNNER_ID}/commands`) {
        if (mode === 'nested-409') {
          return {
            status: 200,
            body: {
              ok: true,
              receipt: {
                status: 'rejected',
                client_cmd_id: body.client_cmd_id,
                code: 'host_generation_mismatch',
                message: 'Host generation changed',
              },
            },
          };
        }
        if (mode === 'upstream-409') {
          return {
            status: 409,
            body: {
              ok: false,
              error: 'host_generation_mismatch',
              message: 'Stale host_generation header',
            },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            receipt: {
              status: 'accepted',
              client_cmd_id: body.client_cmd_id,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(fakePlatform.close);

    const hub = createOsmatServer({
      workspaceDir: tempDir,
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());

    const loginResp = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${fakePlatform.port}`,
        email: 'tanner@example.test',
        password: 'demo-password',
      }),
    });
    expect(loginResp.status).toBe(200);

    const invoke = () =>
      fetch(`${started.url}/v1/cross-device/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tool: 'pc_control',
          input: { runnerId: RUNNER_ID, action: 'dispatch_session', prompt: 'run tests' },
        }),
      });

    mode = 'nested-409';
    const nestedResp = await invoke();
    expect(nestedResp.status).toBe(409);
    const nestedJson = (await nestedResp.json()) as { ok: boolean; code?: string; data?: { status?: string } };
    expect(nestedJson.ok).toBe(false);
    expect(nestedJson.code).toBe('host_generation_mismatch');
    expect(nestedJson.data?.status).toBe('rejected');

    mode = 'upstream-409';
    const upstreamResp = await invoke();
    expect(upstreamResp.status).toBe(409);
    const upstreamJson = (await upstreamResp.json()) as { ok: boolean; code?: string };
    expect(upstreamJson.ok).toBe(false);
    expect(upstreamJson.code).toBe('host_generation_mismatch');

    mode = 'nested-accepted';
    const acceptedResp = await invoke();
    expect(acceptedResp.status).toBe(200);
    const acceptedJson = (await acceptedResp.json()) as { ok: boolean; data?: { status?: string } };
    expect(acceptedJson.ok).toBe(true);
    expect(acceptedJson.data?.status).toBe('accepted');
  });
});
