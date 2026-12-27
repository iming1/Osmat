import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

function makeSeedEntries(): SessionTreeEntry[] {
  const ts = '2026-12-27T00:00:00.000Z';
  return [
    { id: 'e1', kind: 'user', content: 'Turn 1 user', timestamp: ts },
    { id: 'e2', parentId: 'e1', kind: 'assistant', content: 'Turn 1 assistant', timestamp: ts },
    { id: 'e3', parentId: 'e2', kind: 'user', content: 'Turn 2 user', timestamp: ts },
    { id: 'e4', parentId: 'e3', kind: 'assistant', content: 'Turn 2 assistant', timestamp: ts },
  ];
}

describe('POST /v1/runs/stream pre-mutation activeLeafId & truncation validation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootSeededServer() {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-stream-leaf-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-stream-leaf-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const hub: OsmatServerHandle = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
    });
    let closed = false;
    const closeHub = async () => {
      if (closed) return;
      closed = true;
      await hub.shutdown();
    };
    cleanups.push(closeHub);
    const started = await hub.start(0, '127.0.0.1');

    const created = hub.productStore.createSession({
      sessionId: 'sess_leaf_repro',
      title: 'Leaf Validation Session',
      entries: makeSeedEntries(),
      activeLeafId: 'e4',
    });
    await hub.productStore.flush();
    return { dataDir, wsDir, hub, url: started.url, sessionId: created.sessionId, closeHub };
  }

  it('rejects invalid activeLeafId without truncation with HTTP 400 and leaves SQLite untouched', async () => {
    const { dataDir, hub, url, sessionId, closeHub } = await bootSeededServer();

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Retry with unknown activeLeafId',
        activeLeafId: 'e_nonexistent',
      }),
    });
    const payload = (await res.json()) as { ok: boolean; error?: string; message?: string };

    expect(res.status).toBe(400);
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('invalid_active_leaf_id');

    const inMemory = hub.productStore.getSession(sessionId);
    expect(inMemory?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(inMemory?.activeLeafId).toBe('e4');

    // Also verify invalid activeLeafId on a non-existent session does not create a session.
    const missingSessionRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_should_not_exist',
        prompt: 'New session with invalid activeLeafId',
        activeLeafId: 'e_nonexistent',
      }),
    });
    const missingPayload = (await missingSessionRes.json()) as { ok: boolean; error?: string };
    expect(missingSessionRes.status).toBe(400);
    expect(missingPayload.error).toBe('invalid_active_leaf_id');
    expect(hub.productStore.getSession('sess_should_not_exist')).toBeUndefined();

    await closeHub();

    const reloadedStore = new ProductStore({ dataDir });
    cleanups.push(() => reloadedStore.close());
    const reloaded = reloadedStore.getSession(sessionId);
    expect(reloaded?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(reloaded?.activeLeafId).toBe('e4');
    expect(reloadedStore.getSession('sess_should_not_exist')).toBeUndefined();
  });

  it('rejects truncateBeforeEntryId paired with a pruned activeLeafId with HTTP 400 and preserves all 4 SQLite entries after cold-start reload', async () => {
    const { dataDir, hub, url, sessionId, closeHub } = await bootSeededServer();

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Edit turn 2 with stale pruned activeLeafId',
        truncateBeforeEntryId: 'e3',
        activeLeafId: 'e4',
      }),
    });
    const payload = (await res.json()) as { ok: boolean; error?: string; message?: string };

    expect(res.status).toBe(400);
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('invalid_active_leaf_id');

    const inMemory = hub.productStore.getSession(sessionId);
    expect(inMemory?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(inMemory?.activeLeafId).toBe('e4');

    await closeHub();

    const reloadedStore = new ProductStore({ dataDir });
    cleanups.push(() => reloadedStore.close());
    const reloaded = reloadedStore.getSession(sessionId);
    expect(reloaded?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(reloaded?.activeLeafId).toBe('e4');
  });

  it('treats nonexistent truncateBeforeEntryId as a no-op and accepts valid branchParentId', async () => {
    const { dataDir, hub, url, sessionId, closeHub } = await bootSeededServer();

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Branch from e2 with stale truncateBeforeEntryId',
        truncateBeforeEntryId: 'e_missing_anchor',
        branchParentId: 'e2',
      }),
    });
    const bodyText = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    expect(bodyText).not.toContain('invalid_active_leaf_id');

    const inMemory = hub.productStore.getSession(sessionId);
    expect(inMemory?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);

    await closeHub();

    const reloadedStore = new ProductStore({ dataDir });
    cleanups.push(() => reloadedStore.close());
    const reloaded = reloadedStore.getSession(sessionId);
    expect(reloaded?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
  });
});
