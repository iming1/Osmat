/**
 * Behavioral regression tests for empty-page local readback cursor pinning (`readSessionDirect`)
 * and hydrated Cloud failover cursor preservation (`submitRunnerCommand`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { AgentHubGatewayClient, AgentHubProxyResponse } from '../src/agenthub-client.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer, readSessionDirect } from '../src/local-runner-readback.js';

function createFailoverHarness(params: {
  runnerId?: string;
  localCursor?: number;
  cloudWatermark: number;
  onPostCommand: (payload: Record<string, unknown> | undefined) => AgentHubProxyResponse;
}) {
  const runnerId = params.runnerId ?? 'runner-local-1';
  const agentHubClient = {
    proxyJson: async (
      method: string,
      path: string,
      payload?: Record<string, unknown>,
    ): Promise<AgentHubProxyResponse> => {
      if (method === 'GET' && path === '/v3/remote/sessions') {
        return {
          ok: true,
          status: 200,
          body: { ok: true, cursor: params.cloudWatermark, runners: [], sessions: [] },
        };
      }
      if (method === 'POST' && path.endsWith('/commands')) {
        return params.onPostCommand(payload);
      }
      return { ok: false, status: 404, code: 'NOT_FOUND', body: { ok: false } };
    },
  } as unknown as AgentHubGatewayClient;

  const localRunnerDirect = {
    matchesLocalRunnerId: async (id: string) => id === runnerId,
    enrichRemoteSessionsResponse: async () => ({
      status: 200,
      body: {
        local_cursor: params.localCursor ?? 450,
        runners: [
          {
            runner_id: runnerId,
            online: true,
            hello: {
              device_name: 'Local-PC',
              host_generation: 'gen-local-1',
              workspaces: ['ws-local-0123456789abcdef'],
              available_agents: [{ id: 'codex', available: true, launchable: true }],
            },
          },
        ],
        sessions: [],
      },
    }),
    executeCommandDirect: async () => ({
      handled: false,
      status: 503,
      body: { ok: false, error: 'local_sidecar_unavailable' },
    }),
  } as unknown as LocalOsmatRunnerDirectClient;

  return {
    runnerId,
    agentHubClient,
    localRunnerDirect,
    resolveRemoteControl: async () => ({ ok: false, message: 'unused' }),
  };
}

describe('readSessionDirect empty-page cursor pinning', () => {
  it('pins empty /api/events page to after when snapCursor > after so subsequent poll delivers unseen replies', async () => {
    const receiptBuffer = new LocalCommandReceiptBuffer();
    const after = 100;

    // Poll 1: /api/events returns empty page without top-level cursor while /api/snapshot already reports 105.
    const emptyPage = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return { ok: true, status: 200, json: { type: 'events', result: { events: [], has_more: false } } };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 105,
              sessions: [{ hub_session_id: 'hub-skip-guard', agent: 'codex', execution_state: 'running' }],
            },
          },
        };
      },
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-skip-guard',
      after,
    });

    expect(emptyPage.handled).toBe(true);
    expect(emptyPage.status).toBe(200);
    expect(emptyPage.body).toMatchObject({
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-skip-guard',
      cursor: after,
      state: 'running',
      replies: [],
      has_more: false,
      local: true,
    });

    // Poll 2 resumes from emptyPage.body.cursor (100) and must receive the reply at cursor 102.
    const followPage = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          const reqAfter = Number(new URL(`http://127.0.0.1${path}`).searchParams.get('after') ?? '0');
          const events =
            102 > reqAfter
              ? [
                  {
                    cursor: 102,
                    payload: {
                      type: 'event',
                      event: { kind: 'reply', hub_session_id: 'hub-skip-guard', text: 'unseen reply delivered' },
                    },
                  },
                ]
              : [];
          return { ok: true, status: 200, json: { type: 'events', result: { events, has_more: false } } };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 105,
              sessions: [{ hub_session_id: 'hub-skip-guard', agent: 'codex', execution_state: 'idle' }],
            },
          },
        };
      },
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-skip-guard',
      after: Number(emptyPage.body.cursor),
    });

    expect(followPage.status).toBe(200);
    expect(followPage.body.cursor).toBe(102);
    expect(followPage.body.replies).toEqual([{ cursor: 102, text: 'unseen reply delivered' }]);
  });

  it('pins empty /api/events page to after when snapCursor < after without triggering CURSOR_REGRESSION', async () => {
    const receiptBuffer = new LocalCommandReceiptBuffer();
    const after = 200;

    const res = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return { ok: true, status: 200, json: { type: 'events', result: { events: [], has_more: false } } };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 192,
              sessions: [{ hub_session_id: 'hub-reg-guard', agent: 'codex', execution_state: 'idle' }],
            },
          },
        };
      },
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-reg-guard',
      after,
    });

    expect(res.handled).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-reg-guard',
      cursor: after,
      state: 'idle',
      replies: [],
      has_more: false,
      local: true,
    });
  });

  it('preserves explicit eventsCursor advancement and truncated reset cursors', async () => {
    const receiptBuffer = new LocalCommandReceiptBuffer();

    const explicitRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: { type: 'events', result: { cursor: 130, events: [], has_more: false } },
          };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 999,
              sessions: [{ hub_session_id: 'hub-explicit', agent: 'codex', execution_state: 'idle' }],
            },
          },
        };
      },
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-explicit',
      after: 100,
    });
    expect(explicitRes.status).toBe(200);
    expect(explicitRes.body.cursor).toBe(130);

    const resetRes = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: {
              type: 'events',
              result: { status: 'snapshot_required', snapshot: { cursor: 4, sessions: [] } },
            },
          };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 50,
              sessions: [{ hub_session_id: 'hub-reset', agent: 'codex', execution_state: 'idle' }],
            },
          },
        };
      },
      receiptBuffer,
      port: 4200,
      runnerId: 'runner-local-1',
      hubSessionId: 'hub-reset',
      after: 100,
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body).toMatchObject({ cursor: 4, reset: true });
  });
});

describe('submitRunnerCommand local-to-Cloud failover receipt cursor preservation', () => {
  it('preserves hydrated resolvedCloudCursor on HTTP 200 normalized indeterminate receipts', async () => {
    const variants: Array<Record<string, unknown>> = [
      { ok: false, indeterminate: true, error: 'indeterminate' },
      { ok: true, receipt: { status: 'indeterminate', error: 'rpc_timeout' } },
    ];

    for (const [idx, responseBody] of variants.entries()) {
      const cloudWatermark = 720 + idx;
      const harness = createFailoverHarness({
        cloudWatermark,
        onPostCommand: (payload) => ({
          ok: true,
          status: 200,
          body: {
            ...responseBody,
            ...(responseBody.receipt && typeof responseBody.receipt === 'object'
              ? { receipt: { ...(responseBody.receipt as Record<string, unknown>), client_cmd_id: payload?.client_cmd_id } }
              : { client_cmd_id: payload?.client_cmd_id }),
          },
        }),
      });

      const res = await executePcControlAction({
        agentHubClient: harness.agentHubClient,
        localRunnerDirect: harness.localRunnerDirect,
        resolveRemoteControl: harness.resolveRemoteControl,
        input: {
          runnerId: harness.runnerId,
          action: 'dispatch_session',
          hubSessionId: `hub-indet-${idx}`,
          prompt: 'check indeterminate cursor',
        },
      });

      expect(res.ok).toBe(false);
      expect(res.code).toBe('COMMAND_OUTCOME_UNKNOWN');
      expect(res.data).toMatchObject({
        runnerId: harness.runnerId,
        hubSessionId: `hub-indet-${idx}`,
        cursor: cloudWatermark,
        status: 'indeterminate',
      });
    }
  });

  it('preserves hydrated resolvedCloudCursor on HTTP 200 normalized rejected and failed receipts', async () => {
    const cases: Array<{ status: 'rejected' | 'failed'; error: string; message: string }> = [
      { status: 'rejected', error: 'workspace_denied', message: 'Workspace access denied.' },
      { status: 'failed', error: 'execution_failed', message: 'Runner execution failed.' },
    ];

    for (const [idx, tc] of cases.entries()) {
      const cloudWatermark = 840 + idx;
      const harness = createFailoverHarness({
        cloudWatermark,
        onPostCommand: (payload) => ({
          ok: true,
          status: 200,
          body: {
            ok: false,
            error: tc.error,
            message: tc.message,
            receipt: {
              status: tc.status,
              error: tc.error,
              message: tc.message,
              client_cmd_id: payload?.client_cmd_id,
            },
          },
        }),
      });

      const res = await executePcControlAction({
        agentHubClient: harness.agentHubClient,
        localRunnerDirect: harness.localRunnerDirect,
        resolveRemoteControl: harness.resolveRemoteControl,
        input: {
          runnerId: harness.runnerId,
          action: 'dispatch_session',
          hubSessionId: `hub-${tc.status}`,
          prompt: `check ${tc.status} cursor`,
        },
      });

      expect(res.ok).toBe(false);
      expect(res.code).toBe(tc.error);
      expect(res.data).toMatchObject({
        runnerId: harness.runnerId,
        hubSessionId: `hub-${tc.status}`,
        cursor: cloudWatermark,
        status: tc.status,
      });
    }
  });
});
