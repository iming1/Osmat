/**
 * Behavioral regression tests for local Runner snapshot host_generation retry
 * and cache fencing (`local-runner-direct-snapshot-generation.test.ts`).
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  extractLocalSnapshotPayload,
  filterBindingsMatchingHostGeneration,
} from '../src/local-runner-snapshot-helpers.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function startMockRunner(
  handler: (url: URL) => { status: number; body: Record<string, unknown> },
): Promise<number> {
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reply = handler(url);
    res.writeHead(reply.status, JSON_HEADERS);
    res.end(JSON.stringify(reply.body));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  return (srv.address() as AddressInfo).port;
}

function makeBinding(hubId: string, gen: string | undefined, state = 'running', connected = true) {
  return {
    hub_session_id: hubId,
    agent: 'codex',
    provider_session_id: `01950000-0000-7000-8000-${hubId.slice(-12).padStart(12, '0')}`,
    ...(gen !== undefined ? { host_generation: gen } : {}),
    execution_state: state,
    control_connected: connected,
  };
}

describe('local-runner-snapshot-helpers generation utilities', () => {
  it('extractLocalSnapshotPayload unwraps daemon envelopes and validates sessions array', () => {
    expect(extractLocalSnapshotPayload({ result: { sessions: 'bad' } })).toBeNull();
    const payload = extractLocalSnapshotPayload({
      result: {
        cursor: 42,
        sessions: [makeBinding('hub_1', 'gen-2', 'idle', false), 'ignored'],
        pending_approvals: [{ id: 'ap-1' }, null],
        pending_questions: [{ id: 'q-1' }],
      },
    });
    expect(payload).toEqual({
      cursor: 42,
      sessions: [makeBinding('hub_1', 'gen-2', 'idle', false)],
      pendingApprovals: [{ id: 'ap-1' }],
      pendingQuestions: [{ id: 'q-1' }],
    });
  });

  it('filterBindingsMatchingHostGeneration drops mismatched generations and keeps matching or blank ones', () => {
    const filtered = filterBindingsMatchingHostGeneration(' gen-2 ', [
      makeBinding('hub_stale', 'gen-1', 'running', true),
      makeBinding('hub_fresh', ' gen-2 ', 'idle', false),
      makeBinding('hub_legacy_blank', '   ', 'idle', false),
      makeBinding('hub_legacy_none', undefined, 'idle', false),
    ]);
    expect(filtered.map((s) => s.hub_session_id)).toEqual(['hub_fresh', 'hub_legacy_blank', 'hub_legacy_none']);
  });
});

describe('LocalOsmatRunnerDirectClient snapshot generation retry and cache fencing', () => {
  it('retries GET /api/snapshot once on refreshed port and caches when gen-2 bindings converge', async () => {
    const runnerId = 'runner_retry_ok';
    let oldPortSnapshots = 0;
    let newPortSnapshots = 0;

    const oldPort = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-2', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        oldPortSnapshots += 1;
        return {
          status: 200,
          body: { cursor: 11, sessions: [makeBinding('hub_stale', 'gen-1', 'running', true)], pending_approvals: [], pending_questions: [] },
        };
      }
      return { status: 200, body: { result: {} } };
    });

    const newPort = await startMockRunner((url) => {
      if (url.pathname === '/api/snapshot') {
        newPortSnapshots += 1;
        return {
          status: 200,
          body: {
            cursor: 25,
            sessions: [makeBinding('hub_fresh', 'gen-2', 'idle', false)],
            pending_approvals: [{ id: 'ap-gen2' }],
            pending_questions: [],
          },
        };
      }
      return { status: 200, body: { result: {} } };
    });

    let activePort = oldPort;
    let activeGen = 'gen-1';
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async (force?: boolean) => {
          if (force) {
            activePort = newPort;
            activeGen = 'gen-2';
          }
          return { running: true, port: activePort, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: activeGen };
        },
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const first = await client.fetchLiveSnapshot();
    expect(first?.hostGeneration).toBe('gen-2');
    expect(first?.port).toBe(newPort);
    expect(first?.cursor).toBe(25);
    expect(first?.pendingApprovals).toEqual([{ id: 'ap-gen2' }]);
    expect(first?.sessions).toEqual([makeBinding('hub_fresh', 'gen-2', 'idle', false)]);
    expect(oldPortSnapshots).toBe(1);
    expect(newPortSnapshots).toBe(1);

    // Clean gen-2 snapshot is cached so immediate second read issues zero extra fetches
    const second = await client.fetchLiveSnapshot();
    expect(second?.sessions).toEqual([makeBinding('hub_fresh', 'gen-2', 'idle', false)]);
    expect(newPortSnapshots).toBe(1);
  });

  it('refuses to cache and strips stale gen-1 bindings when mismatch persists after single retry', async () => {
    const runnerId = 'runner_persistent_mismatch';
    let snapshotFetches = 0;
    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-2', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        snapshotFetches += 1;
        return {
          status: 200,
          body: {
            cursor: 30 + snapshotFetches,
            sessions: [
              makeBinding('hub_dead_gen1', 'gen-1', 'running', true),
              makeBinding('hub_live_gen2', 'gen-2', 'idle', false),
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      return { status: 200, body: { result: {} } };
    });

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const first = await client.fetchLiveSnapshot();
    expect(snapshotFetches).toBe(2); // initial + 1 bounded retry
    expect(first?.hostGeneration).toBe('gen-2');
    expect(first?.sessions).toEqual([makeBinding('hub_live_gen2', 'gen-2', 'idle', false)]);

    // Second read must NOT hit cachedLiveSnap (fetches > 0)
    const afterFirst = snapshotFetches;
    const second = await client.fetchLiveSnapshot();
    expect(snapshotFetches).toBeGreaterThan(afterFirst);
    expect(second?.sessions).toEqual([makeBinding('hub_live_gen2', 'gen-2', 'idle', false)]);
  });

  it('bounds retry on HTTP 503 failure, refuses cache population, and strips stale gen-1 bindings', async () => {
    const runnerId = 'runner_retry_503';
    let snapshotFetches = 0;
    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-2', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        snapshotFetches += 1;
        if (snapshotFetches % 2 === 0) {
          return { status: 503, body: { error: 'restarting' } };
        }
        return {
          status: 200,
          body: { cursor: 10, sessions: [makeBinding('hub_dead_503', 'gen-1', 'running', true)], pending_approvals: [], pending_questions: [] },
        };
      }
      return { status: 200, body: { result: {} } };
    });

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const snap = await client.fetchLiveSnapshot();
    expect(snapshotFetches).toBe(2);
    expect(snap?.hostGeneration).toBe('gen-2');
    expect(snap?.sessions).toEqual([]);

    const afterFirst = snapshotFetches;
    await client.fetchLiveSnapshot();
    expect(snapshotFetches).toBe(afterFirst + 2);
  });

  it('applies single-retry recovery and persistent-mismatch cache fencing in fetchLocalSnapshotLight', async () => {
    const runnerId = 'runner_light_fence';
    let mode: 'recover' | 'persist' = 'persist';
    let snapshotFetches = 0;

    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/snapshot') {
        snapshotFetches += 1;
        const sessions =
          mode === 'recover' && snapshotFetches >= 2
            ? [makeBinding('hub_light_ok', 'gen-2', 'idle', false)]
            : [makeBinding('hub_light_stale', 'gen-1', 'running', true)];
        return { status: 200, body: { cursor: 50 + snapshotFetches, sessions, pending_approvals: [], pending_questions: [] } };
      }
      return { status: 200, body: { result: {} } };
    });

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, deviceName: 'Dev PC', hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    const cloudBody = {
      ok: true,
      runners: [{ runner_id: runnerId, online: true, hello: { host_generation: 'gen-2' } }],
      sessions: [],
    };

    // 1. Persistent mismatch in light snapshot: single retry, stale gen-1 stripped, cachedLightSnap not populated
    const r1 = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(snapshotFetches).toBe(2);
    expect(r1.body.sessions).toEqual([]);

    const afterFirst = snapshotFetches;
    const r2 = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(snapshotFetches).toBeGreaterThan(afterFirst);
    expect(r2.body.sessions).toEqual([]);

    // 2. Single retry succeeds on gen-2: returns gen-2 binding and caches light snapshot cleanly
    mode = 'recover';
    snapshotFetches = 0;
    const r3 = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(snapshotFetches).toBe(2);
    const sessions3 = r3.body.sessions as Array<Record<string, unknown>>;
    expect(sessions3).toHaveLength(1);
    expect(sessions3[0]).toMatchObject({
      hub_session_id: 'hub_light_ok',
      host_generation: 'gen-2',
      execution_state: 'idle',
      control_connected: false,
    });

    const afterThird = snapshotFetches;
    const r4 = await client.enrichRemoteSessionsResponse(200, cloudBody, false);
    expect(snapshotFetches).toBe(afterThird);
    expect((r4.body.sessions as Array<Record<string, unknown>>)[0]?.hub_session_id).toBe('hub_light_ok');
  });
});
