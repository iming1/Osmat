/**
 * Behavioral regression tests for cursor-anchored paginated local receipt
 * reconciliation and `snapshot_required` tail-window recovery
 * (`local-runner-receipt-pagination.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer } from '../src/local-runner-readback.js';

const CSRF_TOKEN = '0123456789abcdef0123456789abcdef';

function makeDirectClient(fetchImpl: typeof fetch, runnerId = 'runner-local-1'): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port: 4200,
        deviceId: runnerId,
        deviceName: 'Local-Workstation',
        hostGeneration: 'gen-local-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
}

describe('cursor-anchored paginated receipt reconciliation with tail fallback', () => {
  it('tracks earliest pending indeterminate anchor_cursor without leaking it in listForSession', () => {
    const buf = new LocalCommandReceiptBuffer();
    buf.record({
      client_cmd_id: 'cmd-1',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 280,
    });
    buf.record({
      client_cmd_id: 'cmd-2',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 240,
    });
    buf.record({
      client_cmd_id: 'cmd-3',
      hub_session_id: 'hub-other',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 100,
    });
    expect(buf.getEarliestPendingAnchorCursor('runner-1', 'hub-1')).toBe(240);

    // Resolving cmd-2 moves earliest anchor to cmd-1 (280)
    buf.record({
      client_cmd_id: 'cmd-2',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'accepted',
    });
    expect(buf.getEarliestPendingAnchorCursor('runner-1', 'hub-1')).toBe(280);

    const listed = buf.listForSession('runner-1', 'hub-1');
    for (const item of listed) {
      expect(item.receipt).not.toHaveProperty('anchor_cursor');
      expect(item.command).not.toHaveProperty('anchor_cursor');
    }
  });

  it('paginates forward beyond 200 events to reconcile a timed-out command at cursor >= 250', async () => {
    const requestedPaths: string[] = [];
    let snapshotCursor = 10;
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({ error: 'command_timeout', message: 'Timed out' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: snapshotCursor,
            sessions: [{ hub_session_id: 'hub-page', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        const after = Number(u.searchParams.get('after') ?? '0');
        if (after === 0) {
          const events = Array.from({ length: 200 }, (_, idx) => ({
            cursor: idx + 1,
            payload: { type: 'event', event: { hub_session_id: 'hub-page', kind: 'delta' } },
          }));
          return new Response(JSON.stringify({
            type: 'events',
            result: { cursor: 200, has_more: true, events },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (after === 200) {
          return new Response(JSON.stringify({
            type: 'events',
            result: {
              cursor: 260,
              has_more: false,
              events: [{
                cursor: 260,
                payload: {
                  type: 'receipt',
                  receipt: {
                    client_cmd_id: 'cmd-page-260',
                    hub_session_id: 'hub-page',
                    status: 'accepted',
                    result: { turn_id: 't-260' },
                  },
                },
              }],
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return new Response('{}', { status: 404 });
    });

    // Establish anchor cursor 10 before executing
    await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-page');
    const execRes = await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-page-260',
      hub_session_id: 'hub-page',
      command: { action: 'send_prompt', text: 'hello' },
    });
    expect(execRes.status).toBe(502);
    expect(execRes.body.ok).toBe(false);
    expect(execRes.body.indeterminate).toBe(true);

    snapshotCursor = 260;
    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-page');
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual([
      '/api/snapshot',
      '/api/events?after=0&limit=200',
      '/api/events?after=200&limit=200',
    ]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-page-260',
      status: 'accepted',
      result: { turn_id: 't-260' },
    });
  });

  it('starts reconciliation near the recorded anchor cursor on high-cursor journals', async () => {
    const requestedPaths: string[] = [];
    let snapshotCursor = 250;
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({ error: 'command_timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: snapshotCursor,
            sessions: [{ hub_session_id: 'hub-anchor', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        return new Response(JSON.stringify({
          type: 'events',
          result: {
            cursor: 270,
            has_more: false,
            events: [{
              cursor: 270,
              payload: {
                type: 'receipt',
                receipt: { client_cmd_id: 'cmd-anchor-270', hub_session_id: 'hub-anchor', status: 'accepted' },
              },
            }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-anchor');
    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-anchor-270',
      hub_session_id: 'hub-anchor',
      command: { action: 'send_prompt', text: 'anchored' },
    });

    snapshotCursor = 270;
    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-anchor');
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot', '/api/events?after=230&limit=200']);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-anchor-270',
      status: 'accepted',
    });
  });

  it('recovers from snapshot_required via bounded tail window and single lookback shrink', async () => {
    const requestedPaths: string[] = [];
    const earliestRetained = 951;
    const latestCursor = 1000;
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({ error: 'command_timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: latestCursor,
            sessions: [{ hub_session_id: 'hub-compact', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        const after = Number(u.searchParams.get('after') ?? '0');
        if (after < earliestRetained - 1) {
          return new Response(JSON.stringify({
            type: 'events',
            result: {
              status: 'snapshot_required',
              snapshot: { cursor: latestCursor, sessions: [] },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          type: 'events',
          result: {
            cursor: latestCursor,
            has_more: false,
            events: [{
              cursor: 985,
              payload: {
                type: 'receipt',
                receipt: {
                  client_cmd_id: 'cmd-compact-985',
                  hub_session_id: 'hub-compact',
                  status: 'accepted',
                },
              },
            }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const execRes = await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-compact-985',
      hub_session_id: 'hub-compact',
      command: { action: 'send_prompt', text: 'compacted' },
    });
    expect(execRes.body.ok).toBe(false);
    expect(execRes.body.indeterminate).toBe(true);

    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-compact');
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual([
      '/api/snapshot',
      '/api/events?after=600&limit=200',
      '/api/events?after=800&limit=200',
      '/api/events?after=950&limit=200',
    ]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-compact-985',
      status: 'accepted',
    });
  });

  it('stops cleanly when shrunk tail window still returns snapshot_required and preserves indeterminate', async () => {
    const requestedPaths: string[] = [];
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({ error: 'command_timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 1000,
            sessions: [{ hub_session_id: 'hub-evicted-snap', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        return new Response(JSON.stringify({
          type: 'events',
          result: { status: 'snapshot_required', snapshot: { cursor: 1000, sessions: [] } },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-evicted-snap',
      hub_session_id: 'hub-evicted-snap',
      command: { action: 'send_prompt', text: 'evicted' },
    });

    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-evicted-snap');
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual([
      '/api/snapshot',
      '/api/events?after=600&limit=200',
      '/api/events?after=800&limit=200',
      '/api/events?after=950&limit=200',
    ]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands[0]?.receipt).toMatchObject({
      client_cmd_id: 'cmd-evicted-snap',
      status: 'indeterminate',
    });
  });

  it('stops within page cap and preserves indeterminate status when receipt is absent', async () => {
    const requestedPaths: string[] = [];
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({ error: 'command_timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 3000,
            sessions: [{ hub_session_id: 'hub-missing', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        const after = Number(u.searchParams.get('after') ?? '0');
        const next = after + 200;
        return new Response(JSON.stringify({
          type: 'events',
          result: {
            cursor: next,
            has_more: true,
            events: [{ cursor: next, payload: { type: 'event', event: { hub_session_id: 'hub-missing', kind: 'delta' } } }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-evicted-1',
      hub_session_id: 'hub-missing',
      command: { action: 'send_prompt', text: 'never-confirmed' },
    });

    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-missing');
    expect(detail.status).toBe(200);
    const eventCalls = requestedPaths.filter((p) => p.startsWith('/api/events'));
    expect(eventCalls).toHaveLength(8);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.receipt).toMatchObject({
      client_cmd_id: 'cmd-evicted-1',
      status: 'indeterminate',
    });
  });
});
