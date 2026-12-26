/**
 * Regression suite verifying session deletion cascades checkpoint and blob cleanup
 * across memory, SQLite persistence, JSON fallback storage, and HTTP rollback routes.
 * Author: Tanner
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord, HarnessDecision, WorkspaceOperations } from '@osmat/protocol';
import { dispatchWorkspaceOrCodemodeTool } from '@osmat/harness';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { ProductStore } from '../src/product-store.js';
import { createRunCheckpointHandler } from '../src/product-store-helpers.js';
import { safeFileSlug } from '../src/product-store-io.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const BASE_TEST_DECISION: HarnessDecision = {
  requestedMode: 'pi-sovereign',
  resolvedMode: 'pi-sovereign',
  executionPlane: 'desktop-os',
  recommendedEffort: 'medium',
  activeTools: ['read_file', 'write_file'],
  deferredTools: [],
  enabledGuards: [],
  selfCompactionEnabled: false,
  hashlineEnabled: false,
  rationale: [],
  cacheStrategy: 'transcript-incremental-system',
};

function createDeferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createGatedWorkspace(base: NodeWorkspaceOperations): {
  workspace: WorkspaceOperations;
  writeStarted: Promise<void>;
  releaseWrite: () => void;
} {
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const workspace: WorkspaceOperations = {
    rootDir: base.rootDir,
    listFiles: (subPath, opts) => base.listFiles(subPath, opts),
    readFile: (params) => base.readFile(params),
    editFile: (input) => base.editFile(input),
    writeFile: async (params) => {
      started.resolve();
      await release.promise;
      return base.writeFile(params);
    },
  };
  return { workspace, writeStarted: started.promise, releaseWrite: () => release.resolve() };
}

function makeCheckpoint(
  sessionId: string,
  checkpointId: string,
  filePath: string,
  beforeContent: string,
  afterContent: string,
  workspacePath?: string,
): FileCheckpointRecord {
  return {
    checkpointId,
    sessionId,
    ...(workspacePath ? { workspacePath } : {}),
    filePath,
    existedBefore: true,
    existsAfter: true,
    beforeContent,
    afterContent,
    additions: 1,
    deletions: 1,
    diffPatch: `--- a/${filePath}\n+++ b/${filePath}\n`,
    createdAt: new Date().toISOString(),
    rolledBack: false,
  };
}

describe('deleteSession checkpoint cascade cleanup', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];
  const activeStores: Array<{ close: () => void }> = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (activeStores.length > 0) activeStores.pop()!.close();
    vi.restoreAllMocks();
    vi.resetModules();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('prunes matching checkpoints and compressed blobs in SQLite across restart while preserving other sessions', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const dataDir = await makeDir('osmat-del-cp-sqlite-');
    const wsDir = await makeDir('osmat-del-cp-ws-');
    writeFileSync(join(wsDir, 'keep.txt'), 'after-keep', 'utf8');

    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store1);

    const s1 = store1.createSession({ title: 'Delete target', workspacePath: wsDir });
    const s2 = store1.createSession({ title: 'Keep target', workspacePath: wsDir });
    const sEmpty = store1.createSession({ title: 'No checkpoints', workspacePath: wsDir });

    const largeBefore = 'A'.repeat(6000);
    const largeAfter = 'B'.repeat(6000);
    store1.addCheckpoint(makeCheckpoint(s1.sessionId, 'cp_s1_small', 'a.txt', 'before-1', 'after-1', wsDir));
    store1.addCheckpoint(makeCheckpoint(s1.sessionId, 'cp_s1_large', 'b.txt', largeBefore, largeAfter, wsDir));
    store1.addCheckpoint(makeCheckpoint(s2.sessionId, 'cp_s2_keep', 'keep.txt', 'before-keep', 'after-keep', wsDir));
    await store1.flush();

    expect(store1.deleteSession(sEmpty.sessionId)).toBe(true);
    expect(store1.deleteSession(s1.sessionId)).toBe(true);

    // Immediate in-memory cleanup
    expect(store1.listCheckpoints(s1.sessionId)).toEqual([]);
    expect(store1.getCheckpointMeta('cp_s1_small')).toBeUndefined();
    expect(store1.getCheckpoint('cp_s1_large')).toBeUndefined();
    expect(store1.listCheckpoints().map((c) => c.checkpointId)).toEqual(['cp_s2_keep']);

    await store1.flush();
    store1.close();
    activeStores.pop();

    // Direct SQLite verification: both checkpoints and cascaded checkpoint_blobs are gone
    const db = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      const s1Rows = db.prepare('SELECT COUNT(*) AS cnt FROM checkpoints WHERE session_id = ?').get(s1.sessionId) as { cnt: number };
      const s1Blobs = db
        .prepare("SELECT COUNT(*) AS cnt FROM checkpoint_blobs WHERE checkpoint_id IN ('cp_s1_small', 'cp_s1_large')")
        .get() as { cnt: number };
      const s2Rows = db.prepare('SELECT COUNT(*) AS cnt FROM checkpoints WHERE session_id = ?').get(s2.sessionId) as { cnt: number };
      const s2Blobs = db
        .prepare("SELECT COUNT(*) AS cnt FROM checkpoint_blobs WHERE checkpoint_id = 'cp_s2_keep'")
        .get() as { cnt: number };

      expect(s1Rows.cnt).toBe(0);
      expect(s1Blobs.cnt).toBe(0);
      expect(s2Rows.cnt).toBe(1);
      expect(s2Blobs.cnt).toBe(1);
    } finally {
      db.close();
    }

    // Reopen fresh ProductStore to verify persistence across restart and intact rollback for s2
    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store2);
    expect(store2.listCheckpoints().map((c) => c.checkpointId)).toEqual(['cp_s2_keep']);
    expect(store2.getCheckpoint('cp_s1_small')).toBeUndefined();

    const rb = await store2.rollbackCheckpoint('cp_s2_keep', new NodeWorkspaceOperations(wsDir));
    expect(rb.ok).toBe(true);
    expect(readFileSync(join(wsDir, 'keep.txt'), 'utf8')).toBe('before-keep');
  });

  it('removes deleted checkpoints from product-checkpoints.json and disk blob files in JSON fallback mode', async () => {
    const dataDir = await makeDir('osmat-del-cp-json-');
    const wsDir = await makeDir('osmat-del-cp-json-ws-');

    vi.resetModules();
    vi.doMock('../src/product-sqlite.js', async () => {
      const actual = await vi.importActual<typeof import('../src/product-sqlite.js')>('../src/product-sqlite.js');
      return {
        ...actual,
        tryLoadNodeSqlite: () => null,
      };
    });

    const { ProductStore: JsonProductStore } = await import('../src/product-store.js');
    const store1 = new JsonProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store1);

    const s1 = store1.createSession({ title: 'JSON delete target', workspacePath: wsDir });
    const s2 = store1.createSession({ title: 'JSON keep target', workspacePath: wsDir });
    const sEmpty = store1.createSession({ title: 'JSON empty target', workspacePath: wsDir });

    store1.addCheckpoint(makeCheckpoint(s1.sessionId, 'cp_json_s1', 'a.txt', 'old-a', 'new-a', wsDir));
    store1.addCheckpoint(makeCheckpoint(s2.sessionId, 'cp_json_s2', 'b.txt', 'old-b', 'new-b', wsDir));
    await store1.flush();

    const metaFile = join(dataDir, 'product-checkpoints.json');
    const blobS1 = join(dataDir, 'checkpoints', `${safeFileSlug('cp_json_s1')}.json`);
    const blobS2 = join(dataDir, 'checkpoints', `${safeFileSlug('cp_json_s2')}.json`);
    expect(existsSync(metaFile)).toBe(true);
    expect(existsSync(blobS1)).toBe(true);
    expect(existsSync(blobS2)).toBe(true);

    // Deleting a session with zero checkpoints is a fast no-op for checkpoint persistence
    expect(store1.deleteSession(sEmpty.sessionId)).toBe(true);
    expect(store1.listCheckpoints().map((c) => c.checkpointId)).toEqual(['cp_json_s2', 'cp_json_s1']);

    // Deleting s1 prunes metadata and external blob file on disk
    expect(store1.deleteSession(s1.sessionId)).toBe(true);
    await store1.flush();

    expect(existsSync(blobS1)).toBe(false);
    expect(existsSync(blobS2)).toBe(true);

    const persistedMeta = JSON.parse(readFileSync(metaFile, 'utf8')) as FileCheckpointRecord[];
    expect(persistedMeta.map((c) => c.checkpointId)).toEqual(['cp_json_s2']);

    store1.close();
    activeStores.pop();

    // Restart in JSON fallback mode and verify only s2 remains with intact blob content
    const store2 = new JsonProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store2);
    expect(store2.listCheckpoints().map((c) => c.checkpointId)).toEqual(['cp_json_s2']);
    expect(store2.getCheckpoint('cp_json_s1')).toBeUndefined();
    expect(store2.getCheckpoint('cp_json_s2')?.beforeContent).toBe('old-b');

    vi.doUnmock('../src/product-sqlite.js');
  });

  it('returns 404 when rolling back a checkpoint whose session was deleted via HTTP API', async () => {
    const dataDir = await makeDir('osmat-del-cp-http-data-');
    const workspaceDir = await makeDir('osmat-del-cp-http-ws-');
    writeFileSync(join(workspaceDir, 'target.txt'), 'modified', 'utf8');

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const session = srv.productStore.createSession({ title: 'HTTP delete session', workspacePath: workspaceDir });
    srv.productStore.addCheckpoint(
      makeCheckpoint(session.sessionId, 'cp_http_del', 'target.txt', 'original', 'modified', workspaceDir),
    );
    await srv.productStore.flush();

    const delRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(session.sessionId)}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()) as { deleted: boolean }).toMatchObject({ ok: true, deleted: true });

    const listRes = await fetch(`${url}/v1/checkpoints?sessionId=${encodeURIComponent(session.sessionId)}`);
    expect(listRes.status).toBe(200);
    expect((await listRes.json()) as { checkpoints: FileCheckpointRecord[] }).toMatchObject({ ok: true, checkpoints: [] });

    const rbRes = await fetch(`${url}/v1/checkpoints/cp_http_del/rollback`, { method: 'POST' });
    expect(rbRes.status).toBe(404);
    expect((await rbRes.json()) as { ok: boolean; error: string }).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('drops late checkpoints from in-flight write_file after abort + deleteSession in SQLite while preserving active session rollback', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const dataDir = await makeDir('osmat-del-cp-inflight-sqlite-');
    const wsDir = await makeDir('osmat-del-cp-inflight-ws-');
    writeFileSync(join(wsDir, 'secret.txt'), 'before-secret-sqlite', 'utf8');
    writeFileSync(join(wsDir, 'active.txt'), 'before-active-sqlite', 'utf8');

    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store1);

    const deletedSession = store1.createSession({ title: 'In-flight delete target', workspacePath: wsDir });
    const activeSession = store1.createSession({ title: 'Normal active session', workspacePath: wsDir });

    const delEpoch = store1.getSessionEpoch(deletedSession.sessionId);
    const delRunCtrl = store1.registerRun('run_inflight_sqlite', deletedSession.sessionId);
    const baseWs = new NodeWorkspaceOperations(wsDir);
    const gated = createGatedWorkspace(baseWs);

    const writePromise = dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_del_1', name: 'write_file', input: { path: 'secret.txt', content: 'after-secret-sqlite' } },
      decision: BASE_TEST_DECISION,
      workspace: gated.workspace,
      readTokensByPath: new Map(),
      sessionId: deletedSession.sessionId,
      nextCheckpointId: () => 'cp_inflight_sqlite',
      hostHandlers: {
        onCheckpointCreated: createRunCheckpointHandler({
          store: store1,
          sessionId: deletedSession.sessionId,
          runEpoch: delEpoch,
          runCtrl: delRunCtrl,
          workspacePath: wsDir,
        }),
      },
      signal: delRunCtrl.abortController.signal,
    });

    await gated.writeStarted;
    expect(store1.abortRun(delRunCtrl.runId)).toMatchObject({ ok: true, sessionId: deletedSession.sessionId });
    expect(store1.deleteSession(deletedSession.sessionId)).toBe(true);
    expect(store1.listCheckpoints(deletedSession.sessionId)).toEqual([]);

    gated.releaseWrite();
    const delOutcome = await writePromise;
    expect(delOutcome.toolStatus).toBe('completed');
    expect(store1.listCheckpoints(deletedSession.sessionId)).toEqual([]);
    expect(store1.getCheckpoint('cp_inflight_sqlite')).toBeUndefined();

    // Normal active run still records its checkpoint and supports rollback
    const activeEpoch = store1.getSessionEpoch(activeSession.sessionId);
    const activeRunCtrl = store1.registerRun('run_active_sqlite', activeSession.sessionId);
    const activeOutcome = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_keep_1', name: 'write_file', input: { path: 'active.txt', content: 'after-active-sqlite' } },
      decision: BASE_TEST_DECISION,
      workspace: baseWs,
      readTokensByPath: new Map(),
      sessionId: activeSession.sessionId,
      nextCheckpointId: () => 'cp_active_sqlite',
      hostHandlers: {
        onCheckpointCreated: createRunCheckpointHandler({
          store: store1,
          sessionId: activeSession.sessionId,
          runEpoch: activeEpoch,
          runCtrl: activeRunCtrl,
          workspacePath: wsDir,
        }),
      },
      signal: activeRunCtrl.abortController.signal,
    });
    expect(activeOutcome.toolStatus).toBe('completed');
    store1.finishRun(activeRunCtrl.runId, activeRunCtrl);

    await store1.flush();
    store1.close();
    activeStores.pop();

    const db = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      const delRows = db.prepare('SELECT COUNT(*) AS cnt FROM checkpoints WHERE session_id = ?').get(deletedSession.sessionId) as { cnt: number };
      const delBlobs = db.prepare("SELECT COUNT(*) AS cnt FROM checkpoint_blobs WHERE checkpoint_id = 'cp_inflight_sqlite'").get() as { cnt: number };
      expect(delRows.cnt).toBe(0);
      expect(delBlobs.cnt).toBe(0);
    } finally {
      db.close();
    }

    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store2);
    expect(store2.listCheckpoints(deletedSession.sessionId)).toEqual([]);
    expect(store2.getCheckpoint('cp_inflight_sqlite')).toBeUndefined();
    expect(store2.listCheckpoints(activeSession.sessionId).map((c) => c.checkpointId)).toEqual(['cp_active_sqlite']);

    const rb = await store2.rollbackCheckpoint('cp_active_sqlite', new NodeWorkspaceOperations(wsDir));
    expect(rb.ok).toBe(true);
    expect(readFileSync(join(wsDir, 'active.txt'), 'utf8')).toBe('before-active-sqlite');
  });

  it('drops late checkpoints from in-flight write_file after abort + deleteSession in JSON fallback mode while preserving active session rollback', async () => {
    const dataDir = await makeDir('osmat-del-cp-inflight-json-');
    const wsDir = await makeDir('osmat-del-cp-inflight-json-ws-');
    writeFileSync(join(wsDir, 'secret.txt'), 'before-secret-json', 'utf8');
    writeFileSync(join(wsDir, 'active.txt'), 'before-active-json', 'utf8');

    vi.resetModules();
    vi.doMock('../src/product-sqlite.js', async () => {
      const actual = await vi.importActual<typeof import('../src/product-sqlite.js')>('../src/product-sqlite.js');
      return {
        ...actual,
        tryLoadNodeSqlite: () => null,
      };
    });

    const { ProductStore: JsonProductStore } = await import('../src/product-store.js');
    const store1 = new JsonProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store1);

    const deletedSession = store1.createSession({ title: 'JSON in-flight delete', workspacePath: wsDir });
    const activeSession = store1.createSession({ title: 'JSON normal active', workspacePath: wsDir });

    const delEpoch = store1.getSessionEpoch(deletedSession.sessionId);
    const delRunCtrl = store1.registerRun('run_inflight_json', deletedSession.sessionId);
    const baseWs = new NodeWorkspaceOperations(wsDir);
    const gated = createGatedWorkspace(baseWs);

    const writePromise = dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_del_json', name: 'write_file', input: { path: 'secret.txt', content: 'after-secret-json' } },
      decision: BASE_TEST_DECISION,
      workspace: gated.workspace,
      readTokensByPath: new Map(),
      sessionId: deletedSession.sessionId,
      nextCheckpointId: () => 'cp_inflight_json',
      hostHandlers: {
        onCheckpointCreated: createRunCheckpointHandler({
          store: store1,
          sessionId: deletedSession.sessionId,
          runEpoch: delEpoch,
          runCtrl: delRunCtrl,
          workspacePath: wsDir,
        }),
      },
      signal: delRunCtrl.abortController.signal,
    });

    await gated.writeStarted;
    expect(store1.abortRun(delRunCtrl.runId)).toMatchObject({ ok: true, sessionId: deletedSession.sessionId });
    expect(store1.deleteSession(deletedSession.sessionId)).toBe(true);
    expect(store1.listCheckpoints(deletedSession.sessionId)).toEqual([]);

    gated.releaseWrite();
    const delOutcome = await writePromise;
    expect(delOutcome.toolStatus).toBe('completed');
    expect(store1.listCheckpoints(deletedSession.sessionId)).toEqual([]);
    expect(store1.getCheckpoint('cp_inflight_json')).toBeUndefined();

    // Active session still records and rolls back cleanly in JSON fallback mode
    const activeEpoch = store1.getSessionEpoch(activeSession.sessionId);
    const activeRunCtrl = store1.registerRun('run_active_json', activeSession.sessionId);
    const activeOutcome = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_keep_json', name: 'write_file', input: { path: 'active.txt', content: 'after-active-json' } },
      decision: BASE_TEST_DECISION,
      workspace: baseWs,
      readTokensByPath: new Map(),
      sessionId: activeSession.sessionId,
      nextCheckpointId: () => 'cp_active_json',
      hostHandlers: {
        onCheckpointCreated: createRunCheckpointHandler({
          store: store1,
          sessionId: activeSession.sessionId,
          runEpoch: activeEpoch,
          runCtrl: activeRunCtrl,
          workspacePath: wsDir,
        }),
      },
      signal: activeRunCtrl.abortController.signal,
    });
    expect(activeOutcome.toolStatus).toBe('completed');
    store1.finishRun(activeRunCtrl.runId, activeRunCtrl);

    await store1.flush();
    const deletedBlobFile = join(dataDir, 'checkpoints', `${safeFileSlug('cp_inflight_json')}.json`);
    expect(existsSync(deletedBlobFile)).toBe(false);
    const persistedMeta = JSON.parse(readFileSync(join(dataDir, 'product-checkpoints.json'), 'utf8')) as FileCheckpointRecord[];
    expect(persistedMeta.map((c) => c.checkpointId)).toEqual(['cp_active_json']);

    store1.close();
    activeStores.pop();

    const store2 = new JsonProductStore({ dataDir, workspaceRoot: wsDir });
    activeStores.push(store2);
    expect(store2.listCheckpoints(deletedSession.sessionId)).toEqual([]);
    expect(store2.getCheckpoint('cp_inflight_json')).toBeUndefined();
    expect(store2.listCheckpoints(activeSession.sessionId).map((c) => c.checkpointId)).toEqual(['cp_active_json']);

    const rb = await store2.rollbackCheckpoint('cp_active_json', new NodeWorkspaceOperations(wsDir));
    expect(rb.ok).toBe(true);
    expect(readFileSync(join(wsDir, 'active.txt'), 'utf8')).toBe('before-active-json');

    vi.doUnmock('../src/product-sqlite.js');
  });
});
