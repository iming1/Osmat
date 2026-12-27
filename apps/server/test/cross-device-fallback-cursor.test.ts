/**
 * Regression tests for pre-POST Cloud cursor hydration on local-to-Cloud fallback in `submitRunnerCommand`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient, AgentHubProxyResponse } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

interface ProxyCall {
  method: string;
  path: string;
  payload?: Record<string, unknown>;
  options?: { timeoutMs?: number; maxRetries?: number; retryBaseDelayMs?: number; signal?: AbortSignal };
}

function makeLocalRunnerSnapshot(runnerId: string, localCursor?: number): { status: number; body: Record<string, unknown> } {
  return {
    status: 200,
    body: {
      ...(localCursor !== undefined ? { local_cursor: localCursor } : {}),
      runners: [
        {
          runner_id: runnerId,
          online: true,
          hello: {
            device_name: 'Local-PC',
            host_generation: 'gen-local-1',
            workspaces: ['ws-local-0123456789abcdef'],
            workspace_labels: { 'ws-local-0123456789abcdef': 'D:/Work/Osmat' },
            available_agents: [{ id: 'codex', available: true, launchable: true }],
          },
        },
      ],
      sessions: [],
    },
  };
}

function createHarness(params: {
  runnerId?: string;
  localCursor?: number;
  directHandled?: boolean;
  onProxyJson: (call: ProxyCall) => Promise<AgentHubProxyResponse>;
}) {
  const runnerId = params.runnerId ?? 'runner-local-1';
  const proxyCalls: ProxyCall[] = [];
  const agentHubClient = {
    proxyJson: async (
      method: ProxyCall['method'],
      path: string,
      payload?: Record<string, unknown>,
      options?: ProxyCall['options'],
    ): Promise<AgentHubProxyResponse> => {
      const call: ProxyCall = { method, path, payload, options };
      proxyCalls.push(call);
      return params.onProxyJson(call);
    },
  } as unknown as AgentHubGatewayClient;

  const localRunnerDirect = {
    matchesLocalRunnerId: async (id: string) => id === runnerId,
    enrichRemoteSessionsResponse: async () => makeLocalRunnerSnapshot(runnerId, params.localCursor),
    executeCommandDirect: async () =>
      params.directHandled
        ? { handled: true, status: 200, body: { ok: true, status: 'accepted' } }
        : { handled: false, status: 503, body: { ok: false, error: 'local_sidecar_unavailable' } },
  } as unknown as LocalOsmatRunnerDirectClient;

  const resolveRemoteControl = async () => ({ ok: false, message: 'unused' });

  return { runnerId, proxyCalls, agentHubClient, localRunnerDirect, resolveRemoteControl };
}

describe('submitRunnerCommand local-to-Cloud fallback cursor hydration', () => {
  it('captures pre-POST Cloud watermark so fast reply written right after POST is readable via read_session', async () => {
    let cloudCursor = 610;
    const replies: Array<{ cursor: number; text: string; commandId: string }> = [];
    const harness = createHarness({
      localCursor: 450,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          return { ok: true, status: 200, body: { ok: true, cursor: cloudCursor, runners: [], sessions: [] } };
        }
        if (call.method === 'POST' && call.path.endsWith('/commands')) {
          const cmdId = String(call.payload?.client_cmd_id ?? '');
          // Simulate a fast reply landing on Cloud immediately when POST is queued (cursor 610 -> 611).
          cloudCursor = 611;
          replies.push({ cursor: 611, text: 'fast first reply', commandId: cmdId });
          return {
            ok: true,
            status: 202,
            body: { ok: true, status: 'queued', client_cmd_id: cmdId },
          };
        }
        if (call.method === 'GET' && call.path.includes('/replies?')) {
          const url = new URL(`http://cloud.local${call.path}`);
          const after = Number(url.searchParams.get('after') ?? '0');
          const commandId = url.searchParams.get('commandId') ?? '';
          const matched = replies.filter((r) => r.cursor > after);
          return {
            ok: true,
            status: 200,
            body: {
              ok: true,
              cursor: cloudCursor,
              commandId,
              status: 'accepted',
              replies: matched,
            },
          };
        }
        return { ok: false, status: 404, code: 'NOT_FOUND', body: { ok: false } };
      },
    });

    const dispatchRes = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'dispatch_session',
        hubSessionId: 'hub-fast-reply',
        prompt: 'quick ping',
      },
    });

    expect(dispatchRes.ok).toBe(true);
    const dispatchData = dispatchRes.data as { cursor: number; commandId: string; status: string };
    expect(dispatchData).toMatchObject({
      runnerId: harness.runnerId,
      hubSessionId: 'hub-fast-reply',
      status: 'queued',
      cursor: 610,
    });
    expect(harness.proxyCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v3/remote/sessions',
      `POST /v3/remote/runners/${harness.runnerId}/commands`,
    ]);

    const readRes = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'read_session',
        hubSessionId: 'hub-fast-reply',
        after: dispatchData.cursor,
        commandId: dispatchData.commandId,
      },
    });
    expect(readRes.ok).toBe(true);
    expect((readRes.data as { replies: unknown[] }).replies).toEqual([
      { cursor: 611, text: 'fast first reply', commandId: dispatchData.commandId },
    ]);

    // Contrast: reading with after=611 (the post-reply cursor) skips the fast reply and returns 0 items.
    const skippedRes = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'read_session',
        hubSessionId: 'hub-fast-reply',
        after: 611,
        commandId: dispatchData.commandId,
      },
    });
    expect(skippedRes.ok).toBe(true);
    expect((skippedRes.data as { replies: unknown[] }).replies).toHaveLength(0);
  });

  it('hydrates pre-POST Cloud watermark via GET /v3/remote/sessions across 20/20 fallback dispatch_session trials', async () => {
    const ac = new AbortController();
    let cloudCursor = 610;
    const harness = createHarness({
      localCursor: 450,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          cloudCursor += 1;
          return { ok: true, status: 200, body: { ok: true, cursor: cloudCursor, runners: [], sessions: [] } };
        }
        if (call.method === 'POST' && call.path.endsWith('/commands')) {
          return {
            ok: true,
            status: 202,
            body: { ok: true, status: 'queued', client_cmd_id: call.payload?.client_cmd_id },
          };
        }
        return { ok: false, status: 404, code: 'NOT_FOUND', body: { ok: false } };
      },
    });

    for (let i = 0; i < 20; i += 1) {
      const startIdx = harness.proxyCalls.length;
      const res = await executePcControlAction({
        agentHubClient: harness.agentHubClient,
        localRunnerDirect: harness.localRunnerDirect,
        resolveRemoteControl: harness.resolveRemoteControl,
        input: {
          runnerId: harness.runnerId,
          action: 'dispatch_session',
          hubSessionId: 'hub-continued-1',
          prompt: `follow up ${i}`,
        },
        signal: ac.signal,
      });
      expect(res.ok).toBe(true);
      expect(res.data).toMatchObject({
        runnerId: harness.runnerId,
        hubSessionId: 'hub-continued-1',
        status: 'queued',
        cursor: 611 + i,
      });
      expect(harness.proxyCalls.slice(startIdx).map((c) => c.method)).toEqual(['GET', 'POST']);
    }

    const sessionFetches = harness.proxyCalls.filter((c) => c.method === 'GET' && c.path === '/v3/remote/sessions');
    expect(sessionFetches).toHaveLength(20);
    for (const fetchCall of sessionFetches) {
      expect(fetchCall.options).toEqual({ timeoutMs: 3_000, maxRetries: 0, signal: ac.signal });
    }
  });

  it('preserves pre-POST Cloud watermark even if POST /commands returns an unguaranteed higher cursor', async () => {
    const harness = createHarness({
      localCursor: 450,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          return { ok: true, status: 200, body: { ok: true, cursor: 610, runners: [], sessions: [] } };
        }
        if (call.method === 'POST' && call.path.endsWith('/commands')) {
          return {
            ok: true,
            status: 202,
            body: { ok: true, status: 'queued', client_cmd_id: call.payload?.client_cmd_id, cursor: 612 },
          };
        }
        throw new Error(`Unexpected Cloud call: ${call.method} ${call.path}`);
      },
    });

    const res = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'dispatch_session',
        hubSessionId: 'hub-continued-2',
        prompt: 'continue',
      },
    });

    expect(res).toMatchObject({
      ok: true,
      data: { runnerId: harness.runnerId, hubSessionId: 'hub-continued-2', cursor: 610, status: 'queued' },
    });
    expect(harness.proxyCalls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });

  it('hydrates Cloud cursor on cancel_session fallback even when localCursor is absent', async () => {
    const harness = createHarness({
      localCursor: undefined,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          return { ok: true, status: 200, body: { ok: true, cursor: 321, runners: [], sessions: [] } };
        }
        if (call.method === 'POST' && call.path.endsWith('/commands')) {
          return {
            ok: true,
            status: 200,
            body: { ok: true, status: 'accepted', client_cmd_id: call.payload?.client_cmd_id },
          };
        }
        return { ok: false, status: 404, code: 'NOT_FOUND', body: { ok: false } };
      },
    });

    const res = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'cancel_session',
        hubSessionId: 'hub-active-cancel',
      },
    });

    expect(res).toMatchObject({
      ok: true,
      data: { runnerId: harness.runnerId, hubSessionId: 'hub-active-cancel', cursor: 321, status: 'accepted' },
    });
    expect(harness.proxyCalls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });

  it('keeps zero Cloud requests on healthy local direct dispatch_session and cancel_session', async () => {
    const harness = createHarness({
      localCursor: 450,
      directHandled: true,
      onProxyJson: async (call) => {
        throw new Error(`Healthy local path must not call Cloud: ${call.method} ${call.path}`);
      },
    });

    const dispatchRes = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'dispatch_session',
        hubSessionId: 'hub-local-fast',
        prompt: 'fast local',
      },
    });
    const cancelRes = await executePcControlAction({
      agentHubClient: harness.agentHubClient,
      localRunnerDirect: harness.localRunnerDirect,
      resolveRemoteControl: harness.resolveRemoteControl,
      input: {
        runnerId: harness.runnerId,
        action: 'cancel_session',
        hubSessionId: 'hub-local-fast',
      },
    });

    expect(dispatchRes).toMatchObject({
      ok: true,
      data: { runnerId: harness.runnerId, hubSessionId: 'hub-local-fast', cursor: 450, status: 'accepted', local: true },
    });
    expect(cancelRes).toMatchObject({
      ok: true,
      data: { runnerId: harness.runnerId, hubSessionId: 'hub-local-fast', cursor: 450, status: 'accepted', local: true },
    });
    expect(harness.proxyCalls).toHaveLength(0);
  });

  it('keeps accepted Cloud receipt non-fatal when pre-POST GET /v3/remote/sessions fails, throws, or returns invalid cursor', async () => {
    const failureModes: Array<() => Promise<AgentHubProxyResponse>> = [
      async () => ({ ok: false, status: 503, code: 'UNAVAILABLE', body: { ok: false, error: 'unavailable' } }),
      async () => ({ ok: false, status: 502, code: 'AGENTHUB_UNREACHABLE', body: { ok: false, error: 'timeout' } }),
      async () => {
        throw new Error('socket hang up');
      },
      async () => ({ ok: true, status: 200, body: { ok: true, cursor: -1 } }),
      async () => ({ ok: true, status: 200, body: { ok: true, cursor: 'not-a-number' } }),
    ];

    for (const failSessionFetch of failureModes) {
      let sentCmdId = '';
      const harness = createHarness({
        localCursor: 450,
        directHandled: false,
        onProxyJson: async (call) => {
          if (call.method === 'POST' && call.path.endsWith('/commands')) {
            sentCmdId = String(call.payload?.client_cmd_id ?? '');
            return {
              ok: true,
              status: 202,
              body: { ok: true, status: 'queued', client_cmd_id: sentCmdId },
            };
          }
          return failSessionFetch();
        },
      });

      const res = await executePcControlAction({
        agentHubClient: harness.agentHubClient,
        localRunnerDirect: harness.localRunnerDirect,
        resolveRemoteControl: harness.resolveRemoteControl,
        input: {
          runnerId: harness.runnerId,
          action: 'dispatch_session',
          hubSessionId: 'hub-nonfatal',
          prompt: 'stay accepted',
        },
      });

      expect(res).toMatchObject({
        ok: true,
        data: {
          runnerId: harness.runnerId,
          hubSessionId: 'hub-nonfatal',
          commandId: sentCmdId,
          status: 'queued',
          cursor: 0,
        },
      });
    }
  });

  it('hydrates pre-POST cursor on indeterminate Cloud outcomes and handles pre-POST vs mid-POST abort cleanly', async () => {
    for (const status of [408, 429, 499, 503]) {
      let sentCmdId = '';
      const harness = createHarness({
        localCursor: 450,
        directHandled: false,
        onProxyJson: async (call) => {
          if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
            return { ok: true, status: 200, body: { ok: true, cursor: 700 + status } };
          }
          if (call.method === 'POST' && call.path.endsWith('/commands')) {
            sentCmdId = String(call.payload?.client_cmd_id ?? '');
            return { ok: false, status, code: `HTTP_${status}`, body: { ok: false, message: 'indeterminate' } };
          }
          return { ok: false, status: 404, code: 'NOT_FOUND', body: { ok: false } };
        },
      });

      const res = await executePcControlAction({
        agentHubClient: harness.agentHubClient,
        localRunnerDirect: harness.localRunnerDirect,
        resolveRemoteControl: harness.resolveRemoteControl,
        input: {
          runnerId: harness.runnerId,
          action: 'dispatch_session',
          hubSessionId: `hub-indet-${status}`,
          prompt: 'check indeterminate',
        },
      });

      expect(res).toMatchObject({
        ok: false,
        code: 'COMMAND_OUTCOME_UNKNOWN',
        status,
        data: {
          runnerId: harness.runnerId,
          hubSessionId: `hub-indet-${status}`,
          commandId: sentCmdId,
          cursor: 700 + status,
          status: 'indeterminate',
        },
      });
    }

    // Pre-POST abort during GET /v3/remote/sessions -> return CLIENT_ABORTED (499) and never send POST.
    const prePostAbort = new AbortController();
    const preAbortHarness = createHarness({
      localCursor: 450,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          prePostAbort.abort();
          return { ok: false, status: 499, code: 'CLIENT_ABORTED', body: { ok: false, message: 'aborted' } };
        }
        throw new Error(`Aborted before POST must not call ${call.method} ${call.path}`);
      },
    });
    const preAbortRes = await executePcControlAction({
      agentHubClient: preAbortHarness.agentHubClient,
      localRunnerDirect: preAbortHarness.localRunnerDirect,
      resolveRemoteControl: preAbortHarness.resolveRemoteControl,
      input: {
        runnerId: preAbortHarness.runnerId,
        action: 'dispatch_session',
        hubSessionId: 'hub-pre-abort',
        prompt: 'abort before post',
      },
      signal: prePostAbort.signal,
    });
    expect(preAbortRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(preAbortHarness.proxyCalls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Mid-POST client abort: signal aborts during POST -> returns indeterminate with pre-POST cursor and no post-POST GET.
    const midAbort = new AbortController();
    let abortedCmdId = '';
    const abortedHarness = createHarness({
      localCursor: 450,
      directHandled: false,
      onProxyJson: async (call) => {
        if (call.method === 'GET' && call.path === '/v3/remote/sessions') {
          return { ok: true, status: 200, body: { ok: true, cursor: 610 } };
        }
        if (call.method === 'POST' && call.path.endsWith('/commands')) {
          abortedCmdId = String(call.payload?.client_cmd_id ?? '');
          midAbort.abort();
          return { ok: false, status: 499, code: 'CLIENT_ABORTED', body: { ok: false, message: 'aborted' } };
        }
        throw new Error(`Aborted request must not call ${call.method} ${call.path}`);
      },
    });

    const abortedRes = await executePcControlAction({
      agentHubClient: abortedHarness.agentHubClient,
      localRunnerDirect: abortedHarness.localRunnerDirect,
      resolveRemoteControl: abortedHarness.resolveRemoteControl,
      input: {
        runnerId: abortedHarness.runnerId,
        action: 'dispatch_session',
        hubSessionId: 'hub-aborted-499',
        prompt: 'abort mid-flight',
      },
      signal: midAbort.signal,
    });

    expect(abortedRes).toMatchObject({
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      status: 499,
      data: {
        runnerId: abortedHarness.runnerId,
        hubSessionId: 'hub-aborted-499',
        commandId: abortedCmdId,
        cursor: 610,
        status: 'indeterminate',
      },
    });
    expect(abortedHarness.proxyCalls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });
});
