/**
 * Generation-fenced cursor recording & process-switch receipt reconciliation tests
 * (`local-runner-receipt-generation-fence.test.ts`).
 * - Verifies stale old-generation snapshot responses and persistent generation mismatches
 *   cannot pollute `lastKnownCursor` (`noteLocalCursor` gated by `allowCache && cacheGen`).
 * - Verifies old-to-new runner process switches (with and without explicit cache invalidation)
 *   and multi-page pending receipt continuation after switching generations.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const jsonReply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function makeBinding(hubId: string, gen: string, state = 'running', connected = true) {
  return {
    hub_session_id: hubId,
    agent: 'codex',
    provider_session_id: `01950000-0000-7000-8000-${hubId.slice(-12).padStart(12, '0')}`,
    host_generation: gen,
    execution_state: state,
    control_connected: connected,
  };
}

function makeReceiptEvent(cursor: number, hubId: string, clientCmdId: string, status: 'accepted' | 'rejected') {
  return {
    cursor,
    payload: {
      type: 'receipt',
      receipt: {
        client_cmd_id: clientCmdId,
        hub_session_id: hubId,
        status,
      },
    },
  };
}

function makeNoiseEvent(cursor: number, hubId = 'hub_other') {
  return {
    cursor,
    payload: {
      type: 'event',
      event: {
        kind: 'output/delta',
        hub_session_id: hubId,
        delta: `noise-${cursor}`,
      },
    },
  };
}

describe('LocalOsmatRunnerDirectClient noteLocalCursor generation fencing', () => {
  it('blocks late gen-1 light snapshot response from overwriting gen-2 cursor anchor', async () => {
    const runnerId = 'runner_late_light_fence';
    const hubId = 'hub_late_light';
    let currentGen = 'gen-1';
    let snapCalls = 0;
    let sawFirstSnap!: () => void;
    let releaseFirstSnap!: (res: Response) => void;
    const firstSnapStarted = new Promise<void>((resolve) => { sawFirstSnap = resolve; });
    const pendingFirstSnap = new Promise<Response>((resolve) => { releaseFirstSnap = resolve; });
    const eventAfters: number[] = [];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: 4201,
          deviceId: runnerId,
          deviceName: 'Dev PC',
          hostGeneration: currentGen,
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/csrf') return jsonReply({ token: 'csrf-1' });
        if (url.pathname === '/api/snapshot') {
          snapCalls += 1;
          if (snapCalls === 1) {
            sawFirstSnap();
            return pendingFirstSnap;
          }
          return jsonReply({
            cursor: 40,
            sessions: [makeBinding(hubId, 'gen-2', 'idle', false)],
            pending_approvals: [],
            pending_questions: [],
          });
        }
        if (url.pathname === '/api/execute') {
          return jsonReply({ error: 'command_timeout' }, 504);
        }
        if (url.pathname === '/api/events') {
          const after = Number(url.searchParams.get('after') ?? '0');
          eventAfters.push(after);
          return jsonReply({
            cursor: 45,
            events: [makeReceiptEvent(42, hubId, 'cmd_gen2_1', 'accepted')],
            has_more: false,
          });
        }
        return jsonReply({ result: {} });
      },
    });

    const cloudBody = {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    };

    // 1. Start in-flight gen-1 light snapshot.
    const gen1Promise = client.enrichRemoteSessionsResponse(200, cloudBody, false);
    await firstSnapStarted;

    // 2. Switch to gen-2; gen-2 light snapshot completes with cursor 40.
    currentGen = 'gen-2';
    const gen2Res = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(gen2Res.body.local_cursor).toBe(40);

    // 3. Late gen-1 response resolves with stale high cursor 900; must NOT overwrite gen-2 cursor.
    releaseFirstSnap(jsonReply({
      cursor: 900,
      sessions: [makeBinding(hubId, 'gen-1', 'running', true)],
      pending_approvals: [],
      pending_questions: [],
    }));
    await gen1Promise;

    // 4. Execute command on gen-2 (504 -> indeterminate) and reconcile detail.
    const execRes = await client.executeCommandDirect(runnerId, {
      hub_session_id: hubId,
      client_cmd_id: 'cmd_gen2_1',
      command: { type: 'send_input', text: 'hi' },
    });
    expect(execRes.body.ok).toBe(false);
    expect(execRes.body.indeterminate).toBe(true);

    const detail = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
    expect(detail.status).toBe(200);
    // Anchor must be 40 (gen-2) -> after=20, NOT 900 (stale gen-1) -> after=880.
    expect(eventAfters).toEqual([20]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands.find((c) => c.receipt.client_cmd_id === 'cmd_gen2_1')?.receipt.status).toBe('accepted');
  });

  it('does not record cursor from persistent generation mismatch (allowCache=false)', async () => {
    const runnerId = 'runner_persist_mismatch_cursor';
    const hubId = 'hub_persist_mismatch';
    let allowCleanSnap = false;
    const eventAfters: number[] = [];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: 4202,
          deviceId: runnerId,
          deviceName: 'Dev PC',
          hostGeneration: 'gen-2',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/csrf') return jsonReply({ token: 'csrf-2' });
        if (url.pathname === '/api/snapshot') {
          if (!allowCleanSnap) {
            return jsonReply({
              cursor: 950,
              sessions: [makeBinding('hub_dead_gen1', 'gen-1', 'running', true)],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          return jsonReply({
            cursor: 120,
            sessions: [makeBinding(hubId, 'gen-2', 'idle', false)],
            pending_approvals: [],
            pending_questions: [],
          });
        }
        if (url.pathname === '/api/execute') {
          return jsonReply({ error: 'command_timeout' }, 504);
        }
        if (url.pathname === '/api/events') {
          const after = Number(url.searchParams.get('after') ?? '0');
          eventAfters.push(after);
          return jsonReply({
            cursor: 125,
            events: [makeReceiptEvent(122, hubId, 'cmd_after_mismatch', 'accepted')],
            has_more: false,
          });
        }
        return jsonReply({ result: {} });
      },
    });

    const cloudBody = {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [],
    };
    await client.enrichRemoteSessionsResponse(200, cloudBody, false);

    // Execute while lastKnownCursor must still be null (mismatched cursor 950 was rejected).
    await client.executeCommandDirect(runnerId, {
      hub_session_id: hubId,
      client_cmd_id: 'cmd_after_mismatch',
      command: { type: 'send_input', text: 'check' },
    });

    allowCleanSnap = true;
    const detail = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
    expect(detail.status).toBe(200);
    // No anchor was recorded -> fallback lookback Math.max(0, 120 - 400) = 0 (NOT 930).
    expect(eventAfters).toEqual([0]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands.find((c) => c.receipt.client_cmd_id === 'cmd_after_mismatch')?.receipt.status).toBe('accepted');
  });

  it('ignores previous-process cursor anchor on port/generation switch without explicit invalidation', async () => {
    const runnerId = 'runner_process_switch';
    const hubId = 'hub_switch';
    let activePort = 4301;
    let activeGen = 'gen-1';
    const portBEvents: number[] = [];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: activePort,
          deviceId: runnerId,
          deviceName: 'Dev PC',
          hostGeneration: activeGen,
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const port = Number(url.port);
        if (url.pathname === '/api/csrf') return jsonReply({ token: `csrf-${port}` });
        if (url.pathname === '/api/snapshot') {
          if (port === 4301) {
            return jsonReply({
              cursor: 600,
              sessions: [makeBinding(hubId, 'gen-1', 'idle', false)],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          return jsonReply({
            cursor: 30,
            sessions: [makeBinding(hubId, 'gen-2', 'idle', false)],
            pending_approvals: [],
            pending_questions: [],
          });
        }
        if (url.pathname === '/api/execute') {
          return jsonReply({ error: 'command_timeout' }, 504);
        }
        if (url.pathname === '/api/events') {
          const after = Number(url.searchParams.get('after') ?? '0');
          if (port === 4302) portBEvents.push(after);
          return jsonReply({
            cursor: 35,
            events: [makeReceiptEvent(32, hubId, 'cmd_on_gen2', 'accepted')],
            has_more: false,
          });
        }
        return jsonReply({ result: {} });
      },
    });

    const cloudBody = {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    };
    // Warm gen-1 cursor (600) on port 4301.
    await client.enrichRemoteSessionsResponse(200, cloudBody, false);

    // Switch directly to gen-2 on port 4302 without calling invalidateRunnerStatusCache().
    activePort = 4302;
    activeGen = 'gen-2';
    await client.executeCommandDirect(runnerId, {
      hub_session_id: hubId,
      client_cmd_id: 'cmd_on_gen2',
      command: { type: 'send_input', text: 'after-restart' },
    });

    const detail = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
    expect(detail.status).toBe(200);
    // Gen-1's cursor 600 must NOT leak across process identity; fallback from light.cursor=30 starts at 0.
    expect(portBEvents).toEqual([0]);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands.find((c) => c.receipt.client_cmd_id === 'cmd_on_gen2')?.receipt.status).toBe('accepted');
  });

  it('recovers gen-1->gen-2 switch, blocks late gen-1 live response, and continues multi-page receipt scan', async () => {
    const runnerId = 'runner_switch_multipage';
    const hubId = 'hub_multipage';
    let activePort = 4401;
    let activeGen = 'gen-1';
    let lightCursor = 40;
    let executeCalls = 0;
    let liveGen1Calls = 0;
    let sawLiveGen1!: () => void;
    let releaseLiveGen1!: (res: Response) => void;
    const liveGen1Started = new Promise<void>((resolve) => { sawLiveGen1 = resolve; });
    const pendingLiveGen1 = new Promise<Response>((resolve) => { releaseLiveGen1 = resolve; });
    const portBEvents: number[] = [];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async (force?: boolean) => {
          if (force) {
            activePort = 4402;
            activeGen = 'gen-2';
          }
          return {
            running: true,
            port: activePort,
            deviceId: runnerId,
            deviceName: 'Dev PC',
            hostGeneration: activeGen,
          };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const port = Number(url.port);
        if (url.pathname === '/api/csrf') return jsonReply({ token: `csrf-${port}` });
        if (url.pathname === '/api/status') {
          return jsonReply({ result: { host_generation: activeGen, workspaces: [] } });
        }
        if (url.pathname === '/api/discover') {
          return jsonReply({ result: { candidates: [], available_agents: [] } });
        }
        if (url.pathname === '/api/snapshot') {
          if (port === 4401) {
            liveGen1Calls += 1;
            if (liveGen1Calls === 1) {
              sawLiveGen1();
              return pendingLiveGen1;
            }
            return jsonReply({
              cursor: 900,
              sessions: [makeBinding(hubId, 'gen-0-stale', 'running', true)],
              pending_approvals: [],
              pending_questions: [],
            });
          }
          return jsonReply({
            cursor: lightCursor,
            sessions: [makeBinding(hubId, 'gen-2', 'idle', false)],
            pending_approvals: [],
            pending_questions: [],
          });
        }
        if (url.pathname === '/api/execute') {
          executeCalls += 1;
          return jsonReply({ error: 'command_timeout' }, 504);
        }
        if (url.pathname === '/api/events') {
          const after = Number(url.searchParams.get('after') ?? '0');
          const limit = Number(url.searchParams.get('limit') ?? '200');
          if (port === 4402) portBEvents.push(after);
          const start = after + 1;
          const end = Math.min(1750, after + limit);
          const events: Array<Record<string, unknown>> = [];
          for (let c = start; c <= end; c += 1) {
            if (c === 1710) {
              events.push(makeReceiptEvent(1710, hubId, 'cmd_new', 'accepted'));
            } else {
              events.push(makeNoiseEvent(c));
            }
          }
          return jsonReply({ cursor: end >= start ? end : after, events, has_more: end < 1750 });
        }
        return jsonReply({ result: {} });
      },
    });

    // 1. Start an in-flight gen-1 live snapshot that will resolve late.
    const lateLiveGen1 = client.fetchLiveSnapshot();
    await liveGen1Started;

    // 2. Light snapshot hits mismatch on port 4401 -> force-refreshes to gen-2 on port 4402 (cursor=40).
    const cloudBody = {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-1' } }],
      sessions: [],
    };
    const switched = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(switched.body.local_cursor).toBe(40);

    // 3. Late gen-1 live snapshot resolves with cursor 9999 -> must be blocked from noteLocalCursor.
    releaseLiveGen1(jsonReply({
      cursor: 9999,
      sessions: [makeBinding(hubId, 'gen-1', 'running', true)],
      pending_approvals: [],
      pending_questions: [],
    }));
    await lateLiveGen1;

    // 4. Send cmd_old at anchor 40 (no receipt in journal).
    await client.executeCommandDirect(runnerId, {
      hub_session_id: hubId,
      client_cmd_id: 'cmd_old',
      command: { type: 'send_input', text: 'old' },
    });

    // 5. Advance gen-2 cursor to 1700 via clean snapshot and send cmd_new (accepted at 1710).
    lightCursor = 1700;
    client.invalidateRunnerStatusCache();
    await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    await client.executeCommandDirect(runnerId, {
      hub_session_id: hubId,
      client_cmd_id: 'cmd_new',
      command: { type: 'send_input', text: 'new' },
    });
    expect(executeCalls).toBe(2);

    // 6. Round 1 detail reconciliation: 7 forward pages from after=20 + reserved 8th page at after=1680.
    lightCursor = 1750;
    const round1 = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
    expect(round1.status).toBe(200);
    expect(portBEvents).toEqual([20, 220, 420, 620, 820, 1020, 1220, 1680]);
    const cmds1 = round1.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(cmds1.find((c) => c.receipt.client_cmd_id === 'cmd_new')?.receipt.status).toBe('accepted');
    expect(cmds1.find((c) => c.receipt.client_cmd_id === 'cmd_old')?.receipt.status).toBe('indeterminate');
    expect(executeCalls).toBe(2); // Zero command replays

    // 7. Round 2 detail reconciliation continues from after=1420 instead of rescanning from 20.
    portBEvents.length = 0;
    const round2 = await client.fetchLocalSessionDetailFallback(runnerId, hubId);
    expect(round2.status).toBe(200);
    expect(portBEvents).toEqual([1420, 1620]);
    const cmds2 = round2.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(cmds2.find((c) => c.receipt.client_cmd_id === 'cmd_old')?.receipt.status).toBe('indeterminate');
    expect(executeCalls).toBe(2);
  });
});
