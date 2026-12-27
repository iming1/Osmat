/**
 * Regression suite for HTTP 404 business not-found classification in `remoteDesktopClient.ts`.
 * Ensures `device_not_found`, `DEVICE_NOT_FOUND`, `runner_not_found`, and `session_not_found`
 * are not misclassified as outdated/unsupported runners, while genuine missing routes and
 * explicit unsupported responses continue to return `unsupported: true`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_AUTH_EXPIRED_EVENT } from '../src/lib/platformGateway';
import {
  describeDesktopError,
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  fetchRunnerDesktopScreenInfo,
  formatTelemetryError,
} from '../src/lib/remoteDesktopClient';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mockJsonResponse(body: unknown, status: number): void {
  globalThis.fetch = (async () => Response.json(body, { status })) as typeof fetch;
}

describe('remoteDesktopClient HTTP 404 business vs unsupported classification', () => {
  describe('callRunnerDesktopRpc (via fetchRunnerDesktopScreenInfo)', () => {
    it('does not mark business 404 codes as unsupported and preserves server message when present', async () => {
      for (const code of ['device_not_found', 'DEVICE_NOT_FOUND', 'runner_not_found', 'session_not_found']) {
        mockJsonResponse({ ok: false, error: code, message: `Server detail for ${code}` }, 404);
        const res = await fetchRunnerDesktopScreenInfo('ws-missing');
        expect(res.ok).toBe(false);
        expect(res.status).toBe(404);
        expect(res.unsupported).toBe(false);
        expect(res.errorCode).toBe(code);
        expect(res.error).toBe(`Server detail for ${code}`);
      }
    });

    it('falls back to clear Chinese not-found messages when business 404 omits message', async () => {
      mockJsonResponse({ ok: false, error: 'device_not_found' }, 404);
      const deviceRes = await fetchRunnerDesktopScreenInfo('ws-missing');
      expect(deviceRes.ok).toBe(false);
      expect(deviceRes.unsupported).toBe(false);
      expect(deviceRes.error).toContain('目标工作站不存在或已解绑');
      expect(deviceRes.error).not.toContain('升级本机 Osmat');

      mockJsonResponse({ ok: false, error: 'DEVICE_NOT_FOUND' }, 404);
      const upperDeviceRes = await fetchRunnerDesktopScreenInfo('ws-missing');
      expect(upperDeviceRes.ok).toBe(false);
      expect(upperDeviceRes.unsupported).toBe(false);
      expect(upperDeviceRes.error).toContain('目标工作站不存在或已解绑');

      mockJsonResponse({ ok: false, error: 'runner_not_found', message: '   ' }, 404);
      const runnerRes = await fetchRunnerDesktopScreenInfo('ws-missing');
      expect(runnerRes.ok).toBe(false);
      expect(runnerRes.unsupported).toBe(false);
      expect(runnerRes.error).toContain('目标工作站执行器不存在或已解绑');
      expect(runnerRes.error).not.toContain('升级本机 Osmat');
    });

    it('still classifies genuine route-missing 404, 501, and explicit unsupported codes as unsupported', async () => {
      // Empty 404 body
      globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
      const empty404 = await fetchRunnerDesktopScreenInfo('ws-old');
      expect(empty404.ok).toBe(false);
      expect(empty404.unsupported).toBe(true);
      expect(empty404.error).toContain('升级本机 Osmat');

      // Non-JSON 404 body
      globalThis.fetch = (async () =>
        new Response('<html>404 Not Found</html>', {
          status: 404,
          headers: { 'Content-Type': 'text/html' },
        })) as typeof fetch;
      const html404 = await fetchRunnerDesktopScreenInfo('ws-old');
      expect(html404.ok).toBe(false);
      expect(html404.unsupported).toBe(true);

      // Generic route not_found 404
      mockJsonResponse({ ok: false, error: 'not_found', message: 'Route not found' }, 404);
      const generic404 = await fetchRunnerDesktopScreenInfo('ws-old');
      expect(generic404.ok).toBe(false);
      expect(generic404.unsupported).toBe(true);
      expect(generic404.error).toContain('升级本机 Osmat');

      // HTTP 501
      mockJsonResponse({ ok: false, error: 'not_implemented' }, 501);
      const res501 = await fetchRunnerDesktopScreenInfo('ws-old');
      expect(res501.ok).toBe(false);
      expect(res501.unsupported).toBe(true);

      // Explicit unsupported error codes
      for (const code of ['host_rpc_unsupported', 'unsupported_platform', 'NOT_IMPLEMENTED']) {
        mockJsonResponse({ ok: false, error: code }, 400);
        const res = await fetchRunnerDesktopScreenInfo('ws-old');
        expect(res.ok).toBe(false);
        expect(res.unsupported).toBe(true);
        expect(res.error).toContain('升级本机 Osmat');
      }
    });
  });

  describe('fetchRemoteRunnerSystemStatus', () => {
    it('does not mark business 404 codes as unsupported and preserves server message when present', async () => {
      for (const code of ['device_not_found', 'DEVICE_NOT_FOUND', 'runner_not_found', 'session_not_found']) {
        mockJsonResponse({ ok: false, error: code, message: `Telemetry detail for ${code}` }, 404);
        const res = await fetchRemoteRunnerSystemStatus('ws-missing');
        expect(res.ok).toBe(false);
        expect(res.snapshot).toBeNull();
        expect(res.unsupported).toBe(false);
        expect(res.error).toBe(`Telemetry detail for ${code}`);
      }
    });

    it('falls back to clear Chinese not-found messages when business 404 omits message', async () => {
      mockJsonResponse({ ok: false, error: 'device_not_found' }, 404);
      const deviceRes = await fetchRemoteRunnerSystemStatus('ws-missing');
      expect(deviceRes.ok).toBe(false);
      expect(deviceRes.unsupported).toBe(false);
      expect(deviceRes.error).toContain('目标工作站不存在或已解绑');
      expect(deviceRes.error).not.toContain('硬件遥测');

      mockJsonResponse({ ok: false, error: 'DEVICE_NOT_FOUND' }, 404);
      const upperRes = await fetchRemoteRunnerSystemStatus('ws-missing');
      expect(upperRes.ok).toBe(false);
      expect(upperRes.unsupported).toBe(false);
      expect(upperRes.error).toContain('目标工作站不存在或已解绑');

      mockJsonResponse({ ok: false, error: 'runner_not_found', message: '' }, 404);
      const runnerRes = await fetchRemoteRunnerSystemStatus('ws-missing');
      expect(runnerRes.ok).toBe(false);
      expect(runnerRes.unsupported).toBe(false);
      expect(runnerRes.error).toContain('目标工作站执行器不存在或已解绑');
      expect(runnerRes.error).not.toContain('硬件遥测');
    });

    it('still classifies genuine route-missing 404, 501, and explicit unsupported codes as unsupported', async () => {
      // Empty 404 body
      globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
      const empty404 = await fetchRemoteRunnerSystemStatus('ws-old');
      expect(empty404.ok).toBe(false);
      expect(empty404.unsupported).toBe(true);
      expect(empty404.error).toContain('硬件遥测');

      // Non-JSON 404 body
      globalThis.fetch = (async () =>
        new Response('404 page not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain' },
        })) as typeof fetch;
      const text404 = await fetchRemoteRunnerSystemStatus('ws-old');
      expect(text404.ok).toBe(false);
      expect(text404.unsupported).toBe(true);

      // Generic route not_found 404
      mockJsonResponse({ ok: false, error: 'not_found' }, 404);
      const generic404 = await fetchRemoteRunnerSystemStatus('ws-old');
      expect(generic404.ok).toBe(false);
      expect(generic404.unsupported).toBe(true);
      expect(generic404.error).toContain('硬件遥测');

      // HTTP 501
      mockJsonResponse({ ok: false, error: 'not_implemented' }, 501);
      const res501 = await fetchRemoteRunnerSystemStatus('ws-old');
      expect(res501.ok).toBe(false);
      expect(res501.unsupported).toBe(true);

      // Explicit unsupported error codes
      for (const code of ['host_rpc_unsupported', 'unsupported_insights_action', 'NOT_IMPLEMENTED']) {
        mockJsonResponse({ ok: false, error: code }, 400);
        const res = await fetchRemoteRunnerSystemStatus('ws-old');
        expect(res.ok).toBe(false);
        expect(res.unsupported).toBe(true);
        expect(res.error).toContain('硬件遥测');
      }
    });
  });

  describe('describeDesktopError', () => {
    it('formats business not-found codes case-insensitively', () => {
      expect(describeDesktopError('device_not_found')).toContain('目标工作站不存在或已解绑');
      expect(describeDesktopError('DEVICE_NOT_FOUND')).toContain('目标工作站不存在或已解绑');
      expect(describeDesktopError('runner_not_found')).toContain('目标工作站执行器不存在或已解绑');
    });
  });

  describe('structured telemetry error metadata and formatTelemetryError', () => {
    it('populates structured metadata for business 404, 501 unsupported, 503 http, and network failures', async () => {
      mockJsonResponse({ ok: false, error: 'runner_not_found' }, 404);
      const notFound = await fetchRemoteRunnerSystemStatus('ws-missing');
      expect(notFound.unsupported).toBe(false);
      expect(notFound.errorKind).toBe('business_not_found');
      expect(notFound.httpStatus).toBe(404);
      expect(notFound.errorCode).toBe('runner_not_found');
      expect(notFound.serverMessage).toBeUndefined();
      expect(formatTelemetryError(notFound, { isLocalHost: false, isEn: true })).toContain('runner was not found');
      expect(formatTelemetryError(notFound, { isLocalHost: false, isEn: false })).toContain('目标工作站执行器不存在或已解绑');

      mockJsonResponse({ ok: false, error: 'device_not_found', message: 'Device unbound by admin' }, 404);
      const deviceNotFoundWithMsg = await fetchRemoteRunnerSystemStatus('ws-missing');
      expect(deviceNotFoundWithMsg.errorKind).toBe('business_not_found');
      expect(deviceNotFoundWithMsg.serverMessage).toBe('Device unbound by admin');
      expect(formatTelemetryError(deviceNotFoundWithMsg, { isLocalHost: false, isEn: true })).toBe('Device unbound by admin');

      mockJsonResponse({ ok: false, error: 'unsupported_insights_action' }, 501);
      const unsupported = await fetchRemoteRunnerSystemStatus('ws-old');
      expect(unsupported.unsupported).toBe(true);
      expect(unsupported.errorKind).toBe('unsupported');
      expect(unsupported.httpStatus).toBe(501);
      expect(unsupported.errorCode).toBe('unsupported_insights_action');
      expect(formatTelemetryError(unsupported, { isLocalHost: false, isEn: true })).toContain('does not report hardware telemetry');
      expect(formatTelemetryError(unsupported, { isLocalHost: false, isEn: false })).toContain('暂未上报硬件遥测');

      globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
      const http503 = await fetchRemoteRunnerSystemStatus('ws-busy');
      expect(http503.errorKind).toBe('http');
      expect(http503.httpStatus).toBe(503);
      expect(formatTelemetryError(http503, { isLocalHost: false, isEn: true })).toBe('Telemetry request failed (HTTP 503)');
      expect(formatTelemetryError(http503, { isLocalHost: false, isEn: false })).toBe('查询失败 (HTTP 503)');
      expect(formatTelemetryError(http503, { isLocalHost: false, isEn: true, online: false })).toContain('Workstation is offline');

      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch;
      const netErr = await fetchRemoteRunnerSystemStatus('ws-net');
      expect(netErr.errorKind).toBe('network');
      expect(formatTelemetryError(netErr, { isLocalHost: false, isEn: true })).toContain('Network error');
      expect(formatTelemetryError(netErr, { isLocalHost: false, isEn: false })).toContain('网络异常');
      expect(formatTelemetryError(netErr, { isLocalHost: false, isEn: true, online: false })).toContain('Workstation is offline');

      mockJsonResponse({ ok: false, message: 'Driver busy' }, 503);
      const localWithMsg = await fetchLocalDesktopSystemStatus(false);
      expect(localWithMsg.errorKind).toBe('http');
      expect(localWithMsg.httpStatus).toBe(503);
      expect(localWithMsg.serverMessage).toBe('Driver busy');
      expect(formatTelemetryError(localWithMsg, { isLocalHost: true, isEn: true })).toBe('Driver busy');

      globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
      const localHttp = await fetchLocalDesktopSystemStatus(false);
      expect(formatTelemetryError(localHttp, { isLocalHost: true, isEn: true })).toBe('Unable to read local host status (HTTP 503)');
      expect(formatTelemetryError(localHttp, { isLocalHost: true, isEn: false })).toBe('无法读取本机状态 (HTTP 503)');
    });
  });

  describe('HTTP 401 auth-expiry dispatch', () => {
    it('dispatches PLATFORM_AUTH_EXPIRED_EVENT on HTTP 401 in gateway mode for desktop RPC and telemetry', async () => {
      vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
      const dispatched: string[] = [];
      vi.stubGlobal('window', {
        location: new URL('http://localhost/'),
        dispatchEvent: (ev: Event) => {
          dispatched.push(ev.type);
          return true;
        },
      });

      mockJsonResponse({ ok: false, error: 'unauthorized' }, 401);
      const rpcRes = await fetchRunnerDesktopScreenInfo('ws-auth');
      expect(rpcRes.ok).toBe(false);
      expect(rpcRes.status).toBe(401);
      expect(rpcRes.unsupported).toBe(false);
      expect(rpcRes.errorCode).toBe('unauthorized');

      globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
      const rpcEmptyRes = await fetchRunnerDesktopScreenInfo('ws-auth');
      expect(rpcEmptyRes.ok).toBe(false);
      expect(rpcEmptyRes.status).toBe(401);
      expect(rpcEmptyRes.error).toContain('HTTP 401');

      globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
      const sysRes = await fetchRemoteRunnerSystemStatus('ws-auth');
      expect(sysRes.ok).toBe(false);
      expect(sysRes.snapshot).toBeNull();
      expect(sysRes.unsupported).toBe(false);
      expect(sysRes.error).toContain('HTTP 401');

      expect(dispatched).toEqual([
        PLATFORM_AUTH_EXPIRED_EVENT,
        PLATFORM_AUTH_EXPIRED_EVENT,
        PLATFORM_AUTH_EXPIRED_EVENT,
      ]);
    });

    it('keeps non-gateway mode as a no-op for PLATFORM_AUTH_EXPIRED_EVENT on HTTP 401', async () => {
      vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
      const dispatched: string[] = [];
      vi.stubGlobal('window', {
        location: new URL('http://localhost/'),
        dispatchEvent: (ev: Event) => {
          dispatched.push(ev.type);
          return true;
        },
      });

      mockJsonResponse({ ok: false, error: 'unauthorized' }, 401);
      const rpcRes = await fetchRunnerDesktopScreenInfo('ws-local');
      expect(rpcRes.ok).toBe(false);
      expect(rpcRes.status).toBe(401);

      const sysRes = await fetchRemoteRunnerSystemStatus('ws-local');
      expect(sysRes.ok).toBe(false);
      expect(dispatched).toEqual([]);
    });
  });
});
