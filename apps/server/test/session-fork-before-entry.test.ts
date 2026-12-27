/**
 * Server tests for session forking with `beforeEntryId`, full-session fork,
 * tool-bearing turns, root turn slicing, and HTTP route validation.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Server session fork with beforeEntryId', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function makeToolBearingEntries(now: string): SessionTreeEntry[] {
    return [
      { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Inspect auth.ts' },
      {
        id: 'tc1', parentId: 'u1', timestamp: now, kind: 'tool_call', harnessMode: 'pi-sovereign',
        toolCallId: 'call_1', toolName: 'read_file', toolInput: { path: 'auth.ts' },
      },
      {
        id: 'tr1', parentId: 'tc1', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'call_1', toolName: 'read_file', toolStatus: 'completed', content: 'export const ok = true;',
      },
      { id: 'a1', parentId: 'tr1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reviewed auth.ts.' },
      { id: 'u2', parentId: 'a1', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Now refactor login flow' },
      {
        id: 'tc2', parentId: 'u2', timestamp: now, kind: 'tool_call', harnessMode: 'pi-sovereign',
        toolCallId: 'call_2', toolName: 'todo_write', toolInput: { todos: [{ id: 't2', title: 'Turn 2 task', status: 'in_progress' }] },
      },
      {
        id: 'tr2', parentId: 'tc2', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'call_2', toolName: 'todo_write', toolStatus: 'completed',
        content: JSON.stringify({ todos: [{ id: 't2', title: 'Turn 2 task', status: 'in_progress' }] }),
      },
      { id: 'a2', parentId: 'tr2', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Refactored login.' },
    ];
  }

  it('slices strictly before beforeEntryId (including prior tool-bearing turns) and handles root cut', () => {
    const dataDir = makeTempDir('osmat-fork-store-');
    const wsDir = makeTempDir('osmat-fork-ws-');
    const now = '2026-12-27T10:00:00.000Z';
    const store = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      store.createSession({
        sessionId: 'sess_src',
        title: 'Auth Refactor',
        entries: makeToolBearingEntries(now),
      });

      const beforeU2 = store.branchSession('sess_src', undefined, 'Auth Refactor (fork)', { beforeEntryId: 'u2' });
      expect(beforeU2).toBeDefined();
      expect(beforeU2!.title).toBe('Auth Refactor (fork)');
      expect(beforeU2!.parentSessionId).toBe('sess_src');
      expect(beforeU2!.branchedFromEntryId).toBe('a1');
      expect(beforeU2!.activeLeafId).toBe('a1');
      expect(beforeU2!.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1']);
      expect(beforeU2!.todos).toEqual([]);

      const beforeRoot = store.branchSession('sess_src', undefined, 'Fresh Start (fork)', { beforeEntryId: 'u1' });
      expect(beforeRoot).toBeDefined();
      expect(beforeRoot!.entries).toEqual([]);
      expect(beforeRoot!.activeLeafId).toBeNull();
      expect(beforeRoot!.branchedFromEntryId).toBeUndefined();
      expect(beforeRoot!.todos).toEqual([]);

      const fullFork = store.branchSession('sess_src', undefined, 'Auth Refactor Full (fork)');
      expect(fullFork).toBeDefined();
      expect(fullFork!.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1', 'u2', 'tc2', 'tr2', 'a2']);
      expect(fullFork!.activeLeafId).toBe('a2');
      expect(fullFork!.todos).toEqual([{ id: 't2', title: 'Turn 2 task', status: 'in_progress' }]);

      expect(store.branchSession('sess_src', undefined, 'Missing', { beforeEntryId: 'nonexistent' })).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('supports POST /v1/sessions/:id/branch with full session, beforeEntryId, 400 blank, and 404 unknown', async () => {
    const dataDir = makeTempDir('osmat-fork-http-');
    const wsDir = makeTempDir('osmat-fork-http-ws-');
    const now = '2026-12-27T10:05:00.000Z';
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url: base } = await srv.start(0, '127.0.0.1');

    srv.productStore.createSession({
      sessionId: 'sess_http',
      title: 'HTTP Fork Session',
      entries: makeToolBearingEntries(now),
    });

    // 1. Blank beforeEntryId -> 400 invalid_entry_id (matches Android standalone contract)
    const blankRes = await fetch(`${base}/v1/sessions/sess_http/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ beforeEntryId: '   ' }),
    });
    expect(blankRes.status).toBe(400);
    const blankJson = (await blankRes.json()) as { ok: boolean; error: string };
    expect(blankJson.ok).toBe(false);
    expect(blankJson.error).toBe('invalid_entry_id');

    const malformed = await fetch(`${base}/v1/sessions/sess_http/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ beforeEntryId: 42 }),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: 'invalid_entry_id' });

    // 2. Unknown beforeEntryId -> 404 not_found
    const missingRes = await fetch(`${base}/v1/sessions/sess_http/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ beforeEntryId: 'does_not_exist' }),
    });
    expect(missingRes.status).toBe(404);

    // 3. Valid beforeEntryId + custom newTitle
    const beforeRes = await fetch(`${base}/v1/sessions/sess_http/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ beforeEntryId: 'u2', newTitle: 'Try Alt Login (fork)' }),
    });
    expect(beforeRes.status).toBe(200);
    const beforeJson = (await beforeRes.json()) as { ok: boolean; session: PersistentChatSession };
    expect(beforeJson.ok).toBe(true);
    expect(beforeJson.session.title).toBe('Try Alt Login (fork)');
    expect(beforeJson.session.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1']);
    expect(beforeJson.session.activeLeafId).toBe('a1');

    // 4. Full session fork (no entryId, no beforeEntryId)
    const fullRes = await fetch(`${base}/v1/sessions/sess_http/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ newTitle: 'Full Clone (分支)' }),
    });
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as { ok: boolean; session: PersistentChatSession };
    expect(fullJson.ok).toBe(true);
    expect(fullJson.session.title).toBe('Full Clone (分支)');
    expect(fullJson.session.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1', 'u2', 'tc2', 'tr2', 'a2']);
  });
});
