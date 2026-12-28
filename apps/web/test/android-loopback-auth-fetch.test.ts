/**
 * Regression tests for canonical `fetchWithAndroidLoopbackAuth` and all migrated web callers:
 * - Workspace, skills, model probing, Magpie/Dovet plugins, and sidecar callers recover with HTTP 200
 *   after `OsmatAndroidBridge.getLoopbackToken` rotates.
 * - Concurrent 401 refreshes coordinate via single-flight semantics per stale token value.
 * - Caller `AbortSignal` is preserved across attempts and isolated from shared refresh state.
 * - Non-replayable `ReadableStream` bodies, unchanged/empty tokens, and non-matching 401s fail fast.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestAutoBindRunner } from '../src/components/runnerSidecarHelpers';
import { fetchDovetPluginConfig } from '../src/lib/dovetPluginClient';
import { fetchMagpiePluginConfig } from '../src/lib/magpiePluginClient';
import { fetchRemoteRunnerSystemStatus } from '../src/lib/remoteDesktopClient';
import { fetchWithAndroidLoopbackAuth } from '../src/state/productApiClient';
import {
  getAndroidLoopbackToken,
  resetAndroidLoopbackTokenCacheForTest,
  withAndroidLoopbackAuth,
} from '../src/state/productAndroidBridge';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import { probeEndpointModels } from '../src/state/productConfigActions';
import { fetchProductSkills } from '../src/state/productSkillsApi';
import { runAttachActiveRunLoop } from '../src/state/productSseReplayRecovery';
import { fetchProductWorkspaceFiles } from '../src/state/productWorkspaceApi';

const HUB_ORIGIN = 'http://127.0.0.1:4391';

function createLoopbackWindow(getToken: () => string) {
  const dispatched: string[] = [];
  const getLoopbackToken = vi.fn(() => getToken());
  return {
    dispatched,
    getLoopbackToken,
    OsmatAndroidBridge: { getLoopbackToken },
    location: {
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: '4391',
      origin: HUB_ORIGIN,
      pathname: '/',
      search: '',
      hash: '',
    },
    history: { state: null, replaceState: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent(event: Event) {
      dispatched.push(event.type);
      return true;
    },
  };
}

function loopbackTokenRequiredResponse(): Response {
  return new Response(
    JSON.stringify({ code: 'LOOPBACK_TOKEN_REQUIRED', message: 'Loopback token required' }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );
}

function primeRotatedLoopbackWindow(stale: string, fresh: string) {
  let active = stale;
  const win = createLoopbackWindow(() => active);
  vi.stubGlobal('window', win);
  expect(getAndroidLoopbackToken()).toBe(stale);
  win.getLoopbackToken.mockClear();
  active = fresh;
  return win;
}

describe('fetchWithAndroidLoopbackAuth & migrated web callers', () => {
  afterEach(() => {
    resetAndroidLoopbackTokenCacheForTest();
    resetActiveConnectionInfo();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('recovers workspace, skills, model probe, plugin clients, and sidecar callers after token rotation', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: HUB_ORIGIN, androidOrigin: HUB_ORIGIN });

    // 1) fetchProductWorkspaceFiles
    primeRotatedLoopbackWindow('stale-ws-1', 'fresh-ws-2');
    const wsTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
        wsTokens.push(tok);
        if (tok !== 'fresh-ws-2') return loopbackTokenRequiredResponse();
        return new Response(
          JSON.stringify({ ok: true, files: [{ path: 'README.md', kind: 'file', size: 42 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const files = await fetchProductWorkspaceFiles('/repo');
    expect(wsTokens).toEqual(['stale-ws-1', 'fresh-ws-2']);
    expect(files.map((f) => f.path)).toEqual(['README.md']);

    // 2) fetchProductSkills
    resetAndroidLoopbackTokenCacheForTest();
    primeRotatedLoopbackWindow('stale-skills-1', 'fresh-skills-2');
    const skillsTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
        skillsTokens.push(tok);
        if (tok !== 'fresh-skills-2') return loopbackTokenRequiredResponse();
        return new Response(
          JSON.stringify({
            skills: [{ id: 's-1', name: 'Lint', enabled: true, builtin: false, source: 'user' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const skills = await fetchProductSkills('/repo');
    expect(skillsTokens).toEqual(['stale-skills-1', 'fresh-skills-2']);
    expect(skills?.map((s) => s.id)).toEqual(['s-1']);

    // 3) probeEndpointModels
    resetAndroidLoopbackTokenCacheForTest();
    primeRotatedLoopbackWindow('stale-probe-1', 'fresh-probe-2');
    const probeTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
        probeTokens.push(tok);
        if (tok !== 'fresh-probe-2') return loopbackTokenRequiredResponse();
        return new Response(
          JSON.stringify({
            ok: true,
            endpoint: 'https://api.example.com/v1',
            models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const probe = await probeEndpointModels({ baseUrl: 'https://api.example.com/v1' });
    expect(probeTokens).toEqual(['stale-probe-1', 'fresh-probe-2']);
    expect(probe.ok).toBe(true);
    expect(probe.models.map((m) => m.id)).toEqual(['gpt-5']);

    // 4) Plugin clients: fetchMagpiePluginConfig & fetchDovetPluginConfig
    resetAndroidLoopbackTokenCacheForTest();
    primeRotatedLoopbackWindow('stale-magpie-1', 'fresh-magpie-2');
    const magpieTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
        magpieTokens.push(tok);
        if (tok !== 'fresh-magpie-2') return loopbackTokenRequiredResponse();
        return new Response(
          JSON.stringify({ ok: true, config: { enabled: true, reusePrimaryEndpoint: true, baseUrl: '' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const magpieCfg = await fetchMagpiePluginConfig();
    expect(magpieTokens).toEqual(['stale-magpie-1', 'fresh-magpie-2']);
    expect(magpieCfg?.enabled).toBe(true);

    resetAndroidLoopbackTokenCacheForTest();
    primeRotatedLoopbackWindow('stale-dovet-1', 'fresh-dovet-2');
    const dovetTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => {
        const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
        dovetTokens.push(tok);
        if (tok !== 'fresh-dovet-2') return loopbackTokenRequiredResponse();
        return new Response(
          JSON.stringify({ ok: true, config: { enabled: true, defaultRoom: 'osmat' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const dovetCfg = await fetchDovetPluginConfig();
    expect(dovetTokens).toEqual(['stale-dovet-1', 'fresh-dovet-2']);
    expect(dovetCfg?.enabled).toBe(true);

    // 5) Sidecar caller: requestAutoBindRunner (with custom fetchImpl)
    resetAndroidLoopbackTokenCacheForTest();
    primeRotatedLoopbackWindow('stale-sidecar-1', 'fresh-sidecar-2');
    const sidecarTokens: string[] = [];
    const customFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      sidecarTokens.push(tok);
      if (tok !== 'fresh-sidecar-2') return loopbackTokenRequiredResponse();
      return new Response(
        JSON.stringify({ ok: true, message: 'Bound' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const bindOutcome = await requestAutoBindRunner(false, customFetch);
    expect(sidecarTokens).toEqual(['stale-sidecar-1', 'fresh-sidecar-2']);
    expect(bindOutcome.ok).toBe(true);
    expect(bindOutcome.statusCode).toBe(200);
  });

  it('coordinates concurrent 401 refreshes with single-flight semantics', async () => {
    const win = primeRotatedLoopbackWindow('stale-concurrent-1', 'fresh-concurrent-2');
    const seenTokens: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      seenTokens.push(tok);
      if (tok !== 'fresh-concurrent-2') return loopbackTokenRequiredResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const responses = await Promise.all([
      fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/a`, {}, mockFetch),
      fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/b`, {}, mockFetch),
      fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/c`, {}, mockFetch),
    ]);

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(win.getLoopbackToken).toHaveBeenCalledTimes(1);
    expect(seenTokens.filter((t) => t === 'stale-concurrent-1')).toHaveLength(3);
    expect(seenTokens.filter((t) => t === 'fresh-concurrent-2')).toHaveLength(3);
  });

  it('isolates caller AbortSignal from shared refresh state and skips retry when already aborted', async () => {
    const win = primeRotatedLoopbackWindow('stale-abort-1', 'fresh-abort-2');
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const callsA: string[] = [];
    const callsB: string[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const tok = new Headers(init?.headers).get('x-osmat-token') ?? '';
      if (url.endsWith('/v1/a')) {
        callsA.push(tok);
        if (tok === 'stale-abort-1') {
          // Caller A aborts right as its 401 arrives, while caller B shares the refresh
          ctrlA.abort(new DOMException('Caller A canceled', 'AbortError'));
          return loopbackTokenRequiredResponse();
        }
      } else {
        callsB.push(tok);
        if (tok === 'stale-abort-1') return loopbackTokenRequiredResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const [resA, resB] = await Promise.all([
      fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/a`, { signal: ctrlA.signal }, mockFetch),
      fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/b`, { signal: ctrlB.signal }, mockFetch),
    ]);

    // Caller A was aborted before retry -> returned 401 without second attempt
    expect(resA.status).toBe(401);
    expect(callsA).toEqual(['stale-abort-1']);
    // Caller B still completed shared refresh and retried with HTTP 200
    expect(resB.status).toBe(200);
    expect(callsB).toEqual(['stale-abort-1', 'fresh-abort-2']);
    expect(win.getLoopbackToken).toHaveBeenCalledTimes(1);
  });

  it('fails fast without retrying for non-replayable ReadableStream bodies', async () => {
    const win = primeRotatedLoopbackWindow('stale-stream-body-1', 'fresh-stream-body-2');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
        controller.close();
      },
    });
    const mockFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());

    const res = await fetchWithAndroidLoopbackAuth(
      `${HUB_ORIGIN}/v1/upload`,
      { method: 'POST', body },
      mockFetch,
    );

    expect(res.status).toBe(401);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(win.getLoopbackToken).not.toHaveBeenCalled();
  });

  it('fails fast without retrying when refreshed token is unchanged or empty', async () => {
    // Unchanged token
    const unchangedWin = primeRotatedLoopbackWindow('stuck-tok', 'stuck-tok');
    const unchangedFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    const unchangedRes = await fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/status`, {}, unchangedFetch);
    expect(unchangedRes.status).toBe(401);
    expect(unchangedFetch).toHaveBeenCalledTimes(1);
    expect(unchangedWin.getLoopbackToken).toHaveBeenCalledTimes(1);

    // Empty token
    resetAndroidLoopbackTokenCacheForTest();
    const emptyWin = primeRotatedLoopbackWindow('stale-before-empty', '');
    const emptyFetch = vi.fn<typeof fetch>(async () => loopbackTokenRequiredResponse());
    const emptyRes = await fetchWithAndroidLoopbackAuth(`${HUB_ORIGIN}/v1/status`, {}, emptyFetch);
    expect(emptyRes.status).toBe(401);
    expect(emptyFetch).toHaveBeenCalledTimes(1);
    expect(emptyWin.getLoopbackToken).toHaveBeenCalledTimes(1);
  });

  it('preserves dispatchPlatformAuthExpired for non-loopback 401 and aligns runAttachActiveRunLoop on single-flight refresh', async () => {
    // Non-loopback 401 triggers platform auth expired event without loopback retry
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const dispatched: string[] = [];
    vi.stubGlobal('window', {
      location: {
        protocol: 'https:',
        hostname: 'gateway.example.com',
        port: '',
        origin: 'https://gateway.example.com',
        pathname: '/',
        search: '',
        hash: '',
      },
      dispatchEvent(event: Event) {
        dispatched.push(event.type);
        return true;
      },
    });
    setActiveConnectionInfo({
      mode: 'server-hub',
      hubOrigin: 'https://gateway.example.com',
      androidOrigin: null,
    });
    const remoteFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', remoteFetch);
    const telemetry = await fetchRemoteRunnerSystemStatus('runner-1');
    expect(telemetry.ok).toBe(false);
    expect(telemetry.httpStatus).toBe(401);
    expect(remoteFetch).toHaveBeenCalledTimes(1);
    expect(dispatched).toContain('osmat:platform-auth-expired');
    vi.unstubAllEnvs();

    // runAttachActiveRunLoop recovers from 401 LOOPBACK_TOKEN_REQUIRED via shared single-flight refresh
    resetAndroidLoopbackTokenCacheForTest();
    const win = primeRotatedLoopbackWindow('stale-attach-1', 'fresh-attach-2');
    const attachTokens: string[] = [];
    const completed = await runAttachActiveRunLoop({
      eventsUrl: `${HUB_ORIGIN}/v1/runs/r1/events`,
      sessionId: 's1',
      modelId: 'm1',
      signal: new AbortController().signal,
      defaultIdleTimeoutMs: 10_000,
      onEvent: () => {},
      buildRequestInit: (url, _lastSeq, signal) => withAndroidLoopbackAuth(url, { method: 'GET', signal }),
      fetchWithTimeout: async (_url, init) => {
        const tok = new Headers(init.headers).get('x-osmat-token') ?? '';
        attachTokens.push(tok);
        if (tok !== 'fresh-attach-2') return loopbackTokenRequiredResponse();
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      consumeSse: async (_res, _sid, _model, emit) => {
        emit({ type: 'run_done' });
      },
    });
    expect(completed).toBe(true);
    expect(attachTokens).toEqual(['stale-attach-1', 'fresh-attach-2']);
    expect(win.getLoopbackToken).toHaveBeenCalledTimes(1);
  });
});
