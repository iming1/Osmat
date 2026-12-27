/**
 * Behavioral regression tests for cursor-anchored paginated local receipt
 * reconciliation and `snapshot_required` tail-window recovery
 * (`local-runner-receipt-pagination.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LocalCommandReceiptBuffer, type LocalApiRequester } from '../src/local-runner-readback.js';
import { reconcilePendingLocalReceipts } from '../src/local-runner-receipt-reconcile.js';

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

  it('converges newer accepted command while older indeterminate command lacks receipt without stalling or re-scanning from 0', async () => {
    const buffer = new LocalCommandReceiptBuffer();
    buffer.record({
      client_cmd_id: 'cmd-old-missing',
      hub_session_id: 'hub-dual',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 20,
    });
    buffer.record({
      client_cmd_id: 'cmd-new-1710',
      hub_session_id: 'hub-dual',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 1700,
    });

    const requestedAfters: number[] = [];
    const journalMax = 1750;
    const requestLocalApi: LocalApiRequester = async (_port, _method, path) => {
      const u = new URL(`http://127.0.0.1${path}`);
      const after = Number(u.searchParams.get('after') ?? '0');
      const limit = Number(u.searchParams.get('limit') ?? '200');
      requestedAfters.push(after);
      if (after >= journalMax) {
        return {
          ok: true,
          status: 200,
          json: { type: 'events', result: { cursor: journalMax, has_more: false, events: [] } },
        };
      }
      const end = Math.min(journalMax, after + limit);
      const events: Array<Record<string, unknown>> = [];
      for (let c = after + 1; c <= end; c += 1) {
        if (c === 1710) {
          events.push({
            cursor: c,
            payload: {
              type: 'receipt',
              receipt: {
                client_cmd_id: 'cmd-new-1710',
                hub_session_id: 'hub-dual',
                status: 'accepted',
                result: { turn_id: 't-1710' },
              },
            },
          });
        } else {
          events.push({
            cursor: c,
            payload: { type: 'event', event: { hub_session_id: 'hub-dual', kind: 'delta' } },
          });
        }
      }
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: { cursor: end, has_more: end < journalMax, events },
        },
      };
    };

    // Round 1: bounded to 8 pages total (7 forward + 1 reserved latest-anchor page at 1680)
    await reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-dual',
      lightCursor: journalMax,
    });
    expect(requestedAfters).toEqual([0, 200, 400, 600, 800, 1000, 1200, 1680]);
    expect(buffer.get('runner-1', 'cmd-new-1710')?.status).toBe('accepted');
    expect(buffer.get('runner-1', 'cmd-old-missing')?.status).toBe('indeterminate');

    // Round 2: resumes from cursor 1400 instead of restarting at 0, finishes at 1750 in 2 pages
    requestedAfters.length = 0;
    await reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-dual',
      lightCursor: journalMax,
    });
    expect(requestedAfters).toEqual([1400, 1600]);
    expect(buffer.get('runner-1', 'cmd-old-missing')?.status).toBe('indeterminate');

    // Round 3: stays at tail cursor 1750 (1 page) instead of repeating 0..1400
    requestedAfters.length = 0;
    await reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-dual',
      lightCursor: journalMax,
    });
    expect(requestedAfters).toEqual([1750]);
    expect(buffer.get('runner-1', 'cmd-old-missing')?.status).toBe('indeterminate');
  });

  it('resumes across rounds to reconcile a newer command whose receipt is more than one page past its anchor', async () => {
    const buffer = new LocalCommandReceiptBuffer();
    buffer.record({
      client_cmd_id: 'cmd-old-none',
      hub_session_id: 'hub-resume',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 20,
    });
    buffer.record({
      client_cmd_id: 'cmd-new-1950',
      hub_session_id: 'hub-resume',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 1700,
    });

    const requestedAfters: number[] = [];
    const journalMax = 2000;
    const requestLocalApi: LocalApiRequester = async (_port, _method, path) => {
      const u = new URL(`http://127.0.0.1${path}`);
      const after = Number(u.searchParams.get('after') ?? '0');
      const limit = Number(u.searchParams.get('limit') ?? '200');
      requestedAfters.push(after);
      const end = Math.min(journalMax, after + limit);
      const events: Array<Record<string, unknown>> = [];
      if (after < 1950 && end >= 1950) {
        events.push({
          cursor: 1950,
          payload: {
            type: 'receipt',
            receipt: {
              client_cmd_id: 'cmd-new-1950',
              hub_session_id: 'hub-resume',
              status: 'accepted',
            },
          },
        });
      } else if (end > after) {
        events.push({
          cursor: end,
          payload: { type: 'event', event: { hub_session_id: 'hub-resume', kind: 'delta' } },
        });
      }
      return {
        ok: true,
        status: 200,
        json: { type: 'events', result: { cursor: end, has_more: end < journalMax, events } },
      };
    };

    // Round 1: 7 forward pages (0..1200 -> 1400) + 1 reserved latest-anchor page (1680 -> 1880)
    await reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-resume',
      lightCursor: journalMax,
    });
    expect(requestedAfters).toHaveLength(8);
    expect(buffer.get('runner-1', 'cmd-new-1950')?.status).toBe('indeterminate');

    // Round 2: resumes from 1400 -> 1400, 1600, 1800 -> reaches 1950 and converges cmd-new-1950
    requestedAfters.length = 0;
    await reconcilePendingLocalReceipts({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-resume',
      lightCursor: journalMax,
    });
    expect(requestedAfters).toEqual([1400, 1600, 1800]);
    expect(buffer.get('runner-1', 'cmd-new-1950')?.status).toBe('accepted');
    expect(buffer.get('runner-1', 'cmd-old-none')?.status).toBe('indeterminate');
  });

  it('reconciles newer timed-out command via direct client without replaying the older unknown command', async () => {
    let executeCount = 0;
    let snapshotCursor = 20;
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        executeCount += 1;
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
            sessions: [{ hub_session_id: 'hub-dual-e2e', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        const after = Number(u.searchParams.get('after') ?? '0');
        const limit = Number(u.searchParams.get('limit') ?? '200');
        const end = Math.min(1750, after + limit);
        const events =
          after < 1710 && end >= 1710
            ? [{
                cursor: 1710,
                payload: {
                  type: 'receipt',
                  receipt: {
                    client_cmd_id: 'cmd-e2e-new',
                    hub_session_id: 'hub-dual-e2e',
                    status: 'accepted',
                  },
                },
              }]
            : [{ cursor: end, payload: { type: 'event', event: { hub_session_id: 'hub-dual-e2e', kind: 'delta' } } }];
        return new Response(JSON.stringify({
          type: 'events',
          result: { cursor: end, has_more: end < 1750, events },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    // Establish anchor 20 and execute cmd-e2e-old (no receipt ever appears)
    await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-dual-e2e');
    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-e2e-old',
      hub_session_id: 'hub-dual-e2e',
      command: { action: 'send_prompt', text: 'old-unknown' },
    });

    // Advance cursor to 1700 and execute cmd-e2e-new (accepted at 1710)
    snapshotCursor = 1700;
    await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-dual-e2e');
    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-e2e-new',
      hub_session_id: 'hub-dual-e2e',
      command: { action: 'send_prompt', text: 'new-confirmed' },
    });
    expect(executeCount).toBe(2);

    snapshotCursor = 1750;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-dual-e2e');
    expect(detail.status).toBe(200);
    expect(executeCount).toBe(2);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    const byId = new Map(commands.map((c) => [String(c.receipt.client_cmd_id), c.receipt]));
    expect(byId.get('cmd-e2e-new')).toMatchObject({ status: 'accepted' });
    expect(byId.get('cmd-e2e-old')).toMatchObject({ status: 'indeterminate' });
  });

  it('paginates past 256 raw cross-session events when Runner clamps limit to 256 and omits has_more', async () => {
    const journalMax = 300;
    const receiptCursor = 280;
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const makeRunnerEvents = (after: number, rawLimit: number) => {
      // Mirrors vendor/agenthub RemoteJournal::events_after: limit.clamp(1, 256) and no has_more.
      const clamped = Math.max(1, Math.min(256, rawLimit));
      const end = Math.min(journalMax, after + clamped);
      const events = Array.from({ length: Math.max(0, end - after) }, (_, idx) => {
        const cursor = after + idx + 1;
        return cursor === receiptCursor
          ? {
              cursor,
              payload: {
                type: 'receipt',
                receipt: {
                  client_cmd_id: 'cmd-past-256',
                  hub_session_id: 'hub-target',
                  status: 'accepted',
                  result: { turn_id: 't-280' },
                },
              },
            }
          : { cursor, payload: { type: 'event', event: { hub_session_id: 'hub-other-noisy', kind: 'delta' } } };
      });
      return { type: 'events', result: { cursor: events.length ? end : after, events } };
    };

    // Case 1: reconcilePendingLocalReceipts clamps pageLimit > 256 to 256 and advances past 256 raw events
    const requestedQueries: string[] = [];
    const buf = new LocalCommandReceiptBuffer();
    buf.record({
      client_cmd_id: 'cmd-past-256',
      hub_session_id: 'hub-target',
      runner_id: 'runner-1',
      status: 'indeterminate',
      anchor_cursor: 5,
    });
    const req: LocalApiRequester = async (_port, _method, path) => {
      const u = new URL(`http://127.0.0.1${path}`);
      requestedQueries.push(u.search);
      return {
        ok: true,
        status: 200,
        json: makeRunnerEvents(Number(u.searchParams.get('after') ?? '0'), Number(u.searchParams.get('limit') ?? '200')),
      };
    };
    await reconcilePendingLocalReceipts({
      requestLocalApi: req,
      receiptBuffer: buf,
      port: 4200,
      runnerId: 'runner-1',
      hubSessionId: 'hub-target',
      lightCursor: journalMax,
      pageLimit: 500,
    });
    expect(requestedQueries).toEqual(['?after=0&limit=256', '?after=256&limit=256']);
    expect(buf.get('runner-1', 'cmd-past-256')).toMatchObject({ status: 'accepted' });

    // Case 2: direct client default (limit=200) also paginates past 256 raw events with has_more omitted
    const directQueries: string[] = [];
    let snapCursor = 5;
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/') return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      if (u.pathname === '/api/execute') return jsonRes({ error: 'command_timeout' }, 504);
      if (u.pathname === '/api/snapshot') {
        return jsonRes({
          type: 'snapshot',
          result: {
            cursor: snapCursor,
            sessions: [{ hub_session_id: 'hub-target', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        });
      }
      if (u.pathname === '/api/events') {
        directQueries.push(u.search);
        return jsonRes(makeRunnerEvents(Number(u.searchParams.get('after') ?? '0'), Number(u.searchParams.get('limit') ?? '200')));
      }
      return new Response('{}', { status: 404 });
    });

    await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-target');
    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-past-256',
      hub_session_id: 'hub-target',
      command: { action: 'send_prompt', text: 'past-256' },
    });
    snapCursor = journalMax;
    directQueries.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-target');
    expect(detail.status).toBe(200);
    expect(directQueries).toEqual(['?after=0&limit=200', '?after=200&limit=200']);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-past-256',
      status: 'accepted',
      result: { turn_id: 't-280' },
    });
  });
});
