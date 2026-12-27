/**
 * Regression tests for `systemStatusDirect` and `executePcControlAction('system_status')`
 * transient local runner error classification (`local-runner-system-status.test.ts`).
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { LOCAL_UNBOUND_RUNNER_ID, LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { systemStatusDirect } from '../src/local-runner-readback.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const CSRF_TOKEN = '0123456789abcdef0123456789abcdef';

function makeLocalDirectClient(port: number, runnerId: string | null = null): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port,
        deviceId: runnerId,
        deviceName: 'Local-Workstation',
        hostGeneration: 'gen-status-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
  });
}

describe('Local runner systemStatusDirect transient HTTP 503 classification', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startMockRunner(
    getStatusPayload: () => { httpStatus: number; body: unknown },
  ): Promise<{ server: Server; port: number }> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-AgentHub-Csrf': CSRF_TOKEN });
        res.end('<html></html>');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const { httpStatus, body } = getStatusPayload();
        res.writeHead(httpStatus, JSON_HEADERS);
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, port: (server.address() as AddressInfo).port };
  }

  it('classifies transient pre-delivery runner error envelopes as HTTP 503 in systemStatusDirect and executePcControlAction', async () => {
    let nextPayload: { httpStatus: number; body: unknown } = { httpStatus: 200, body: {} };
    const { port } = await startMockRunner(() => nextPayload);
    const client = makeLocalDirectClient(port, 'runner-local-503');
    const proxyJson = vi.fn(async () => {
      throw new Error('cloud proxy must not be called when local runner handles system_status');
    });
    const gateway = { proxyJson } as unknown as AgentHubGatewayClient;

    const transientCases = [
      { code: 'daemon_starting', message: 'Local daemon is still warming up.' },
      { code: 'host_not_running', message: 'Host process is not running.' },
      { code: 'host_queue_timeout' },
      { code: 'host_queue_full', message: 'Host command queue is saturated.' },
      { code: 'host_unreachable' },
    ];

    for (const tc of transientCases) {
      nextPayload = {
        httpStatus: 200,
        body: {
          type: 'error',
          result: tc.message ? { code: tc.code, message: tc.message } : { code: tc.code },
        },
      };

      const direct = await client.systemStatusDirect('runner-local-503');
      expect(direct.handled).toBe(true);
      expect(direct.status).toBe(503);
      expect(direct.body).toEqual({
        ok: false,
        local_direct: true,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: tc.code,
        message: tc.message ?? `Local osmat-runner is temporarily unavailable (${tc.code}).`,
      });

      const actionRes = await executePcControlAction({
        agentHubClient: gateway,
        localRunnerDirect: client,
        resolveRemoteControl: async () => ({ ok: false, runnerId: 'runner-local-503', message: 'unused' }),
        input: { runnerId: 'runner-local-503', action: 'system_status' },
      });
      expect(actionRes).toEqual({
        ok: false,
        code: 'LOCAL_RUNNER_UNAVAILABLE',
        error: tc.code,
        status: 503,
        message: tc.message ?? `Local osmat-runner is temporarily unavailable (${tc.code}).`,
      });
    }

    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('keeps HTTP 501 UNSUPPORTED_GATEWAY_FEATURE for unsupported-command envelopes and malformed/missing error codes', async () => {
    let nextPayload: { httpStatus: number; body: unknown } = { httpStatus: 200, body: {} };
    const { port } = await startMockRunner(() => nextPayload);
    const client = makeLocalDirectClient(port);
    const proxyJson = vi.fn(async () => {
      throw new Error('cloud proxy must not be called');
    });
    const gateway = { proxyJson } as unknown as AgentHubGatewayClient;

    const unsupportedCases: Array<{ body: unknown; expectedMessage: string }> = [
      {
        body: { type: 'error', result: { code: 'unsupported_command', message: 'status command not supported' } },
        expectedMessage: 'status command not supported',
      },
      {
        body: { type: 'error', result: { code: 42 } },
        expectedMessage: 'Local osmat-runner returned an error for /api/status.',
      },
      {
        body: { type: 'error' },
        expectedMessage: 'Local osmat-runner returned an error for /api/status.',
      },
    ];

    for (const tc of unsupportedCases) {
      nextPayload = { httpStatus: 200, body: tc.body };

      const direct = await client.systemStatusDirect(LOCAL_UNBOUND_RUNNER_ID);
      expect(direct.handled).toBe(true);
      expect(direct.status).toBe(501);
      expect(direct.body).toEqual({
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: tc.expectedMessage,
      });

      const actionRes = await executePcControlAction({
        agentHubClient: gateway,
        localRunnerDirect: client,
        resolveRemoteControl: async () => ({ ok: false, runnerId: LOCAL_UNBOUND_RUNNER_ID, message: 'unused' }),
        input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'system_status' },
      });
      expect(actionRes).toEqual({
        ok: false,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        status: 501,
        message: tc.expectedMessage,
      });
    }

    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('preserves HTTP 200 telemetry payload parsing and HTTP 404/501 unsupported transport responses', async () => {
    const okRes = await systemStatusDirect({
      requestLocalApi: async () => ({
        ok: true,
        status: 200,
        json: { type: 'status', result: { hostname: 'LOCAL-PC', uptime_secs: 321 } },
      }),
      port: 4200,
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      deviceName: 'Local-Workstation',
    });
    expect(okRes).toEqual({
      handled: true,
      status: 200,
      body: {
        ok: true,
        local_direct: true,
        runner_id: LOCAL_UNBOUND_RUNNER_ID,
        device_name: 'Local-Workstation',
        hostname: 'LOCAL-PC',
        uptime_secs: 321,
      },
    });

    for (const status of [404, 501]) {
      const unsupportedRes = await systemStatusDirect({
        requestLocalApi: async () => ({ ok: false, status, json: null }),
        port: 4200,
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        deviceName: 'Local-Workstation',
      });
      expect(unsupportedRes.status).toBe(501);
      expect(unsupportedRes.body).toMatchObject({
        ok: false,
        local_direct: true,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        error: 'UNSUPPORTED_GATEWAY_FEATURE',
      });
    }
  });
});
