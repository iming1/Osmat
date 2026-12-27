/**
 * Regressions for server active-branch reads (`ProductStore.getSessionPage` and
 * `GET /v1/sessions/:id?branch=active`) using `projectActiveBranchEntries`.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { InvalidActiveLeafIdError } from '../src/product-store-helpers.js';
import { buildSiblingBranchIndex } from '../../web/src/state/productSessionTree.js';

interface SessionResponse {
  ok: boolean;
  session: PersistentChatSession;
  totalEntries?: number;
  offset?: number;
  limit?: number;
}

interface ExportResponse {
  ok: boolean;
  sessionId: string;
  markdown: string;
  filename: string;
}

const NOW = '2026-12-25T00:00:00.000Z';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

describe('Server active-branch reads via projectActiveBranchEntries', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startServer(): Promise<{ srv: OsmatServerHandle; url: string }> {
    const dataDir = makeTempDir('osmat-legacy-flat-data-');
    const workspaceDir = makeTempDir('osmat-legacy-flat-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('preserves all entries of a legacy flat session across unpaginated, paginated, and export reads', async () => {
    const { srv, url } = await startServer();
    const entries: SessionTreeEntry[] = [
      makeEntry('f1', null, 'user', 'Legacy turn 1 user'),
      makeEntry('f2', null, 'assistant', 'Legacy turn 1 assistant'),
      makeEntry('f3', null, 'user', 'Legacy turn 2 user'),
      makeEntry('f4', null, 'assistant', 'Legacy turn 2 assistant'),
    ];
    srv.productStore.createSession({
      sessionId: 'sess_legacy_flat',
      title: 'Legacy Flat Session',
      entries,
    });

    const unpaginatedRes = await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active`);
    expect(unpaginatedRes.status).toBe(200);
    const etag = unpaginatedRes.headers.get('etag');
    expect(etag).toMatch(/^W\/"sia-/);
    const unpaginated = (await unpaginatedRes.json()) as SessionResponse;
    expect(unpaginated.ok).toBe(true);
    expect(unpaginated.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4']);

    // ETag / 304 conditional response continues to work for active-branch reads
    const notModifiedRes = await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active`, {
      headers: { 'If-None-Match': etag! },
    });
    expect(notModifiedRes.status).toBe(304);

    // Paginated active-branch read returns full totalEntries and accurate slices
    const page1 = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active&offset=0&limit=2`)).json()) as SessionResponse;
    expect(page1.ok).toBe(true);
    expect(page1.totalEntries).toBe(4);
    expect(page1.session.entries.map((e) => e.id)).toEqual(['f1', 'f2']);

    const page2 = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active&offset=2&limit=2`)).json()) as SessionResponse;
    expect(page2.ok).toBe(true);
    expect(page2.totalEntries).toBe(4);
    expect(page2.session.entries.map((e) => e.id)).toEqual(['f3', 'f4']);

    // Parity with markdown export
    const exported = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat/export`)).json()) as ExportResponse;
    expect(exported.ok).toBe(true);
    for (const entry of entries) {
      expect(exported.markdown).toContain(entry.content!);
    }
  });

  it('keeps branched tree sessions, branch=all reads, and pagination unchanged', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_branched',
      title: 'Branched Session',
      activeLeafId: 'b2',
      entries: [
        makeEntry('r1', null, 'user', 'Root user'),
        makeEntry('a1', 'r1', 'assistant', 'Branch A reply'),
        makeEntry('a2', 'a1', 'user', 'Branch A follow-up'),
        makeEntry('b1', 'r1', 'assistant', 'Branch B reply'),
        makeEntry('b2', 'b1', 'user', 'Branch B follow-up'),
      ],
    });

    const activeUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=active`)).json()) as SessionResponse;
    expect(activeUnpaginated.session.entries.map((e) => e.id)).toEqual(['r1', 'b1', 'b2']);

    const activePage = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=active&offset=1&limit=2`)).json()) as SessionResponse;
    expect(activePage.totalEntries).toBe(3);
    expect(activePage.session.entries.map((e) => e.id)).toEqual(['b1', 'b2']);

    const allUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=all`)).json()) as SessionResponse;
    expect(allUnpaginated.session.entries.map((e) => e.id)).toEqual(['r1', 'a1', 'a2', 'b1', 'b2']);

    const allPage = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=all&offset=1&limit=3`)).json()) as SessionResponse;
    expect(allPage.totalEntries).toBe(5);
    expect(allPage.session.entries.map((e) => e.id)).toEqual(['a1', 'a2', 'b1']);
  });

  it('returns empty entries for explicit activeLeafId: null and empty sessions', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_null_leaf',
      title: 'Explicit Root Leaf',
      activeLeafId: null,
      entries: [
        makeEntry('n1', null, 'user', 'First'),
        makeEntry('n2', null, 'assistant', 'Second'),
      ],
    });
    srv.productStore.createSession({
      sessionId: 'sess_empty',
      title: 'Empty Session',
      entries: [],
    });

    const nullUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_null_leaf?branch=active`)).json()) as SessionResponse;
    expect(nullUnpaginated.session.entries).toEqual([]);

    const nullPaginated = (await (await fetch(`${url}/v1/sessions/sess_null_leaf?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(nullPaginated.totalEntries).toBe(0);
    expect(nullPaginated.session.entries).toEqual([]);

    const emptyUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_empty?branch=active`)).json()) as SessionResponse;
    expect(emptyUnpaginated.session.entries).toEqual([]);

    const emptyPaginated = (await (await fetch(`${url}/v1/sessions/sess_empty?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(emptyPaginated.totalEntries).toBe(0);
    expect(emptyPaginated.session.entries).toEqual([]);
  });

  it('preserves leading legacy flat prefix before a branched subtree and guards against parent cycles', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_mixed_prefix',
      title: 'Mixed Legacy Prefix',
      activeLeafId: 't2',
      entries: [
        makeEntry('u1', null, 'user', 'Legacy prompt 1'),
        makeEntry('a1', null, 'assistant', 'Legacy reply 1'),
        makeEntry('t1', null, 'assistant', 'Tree root assistant'),
        makeEntry('t2', 't1', 'user', 'Tree follow-up'),
      ],
    });

    const mixedUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix?branch=active`)).json()) as SessionResponse;
    expect(mixedUnpaginated.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 't1', 't2']);

    const mixedPaginated = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(mixedPaginated.totalEntries).toBe(4);
    expect(mixedPaginated.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 't1', 't2']);

    const exported = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix/export`)).json()) as ExportResponse;
    expect(exported.markdown).toContain('Legacy prompt 1');
    expect(exported.markdown).toContain('Tree follow-up');

    srv.productStore.createSession({
      sessionId: 'sess_cyclic',
      title: 'Cyclic Parent Links',
      activeLeafId: 'c2',
      entries: [
        makeEntry('c1', 'c2', 'user', 'Cycle node 1'),
        makeEntry('c2', 'c1', 'assistant', 'Cycle node 2'),
      ],
    });

    const cyclicUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_cyclic?branch=active`)).json()) as SessionResponse;
    expect(cyclicUnpaginated.session.entries.map((e) => e.id)).toEqual(['c1', 'c2']);

    const cyclicPaginated = (await (await fetch(`${url}/v1/sessions/sess_cyclic?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(cyclicPaginated.totalEntries).toBe(2);
    expect(cyclicPaginated.session.entries.map((e) => e.id)).toEqual(['c1', 'c2']);
  });

  it('preserves full leading flat prefix when POST /v1/sessions/:id/branch forks a continued legacy flat session', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_continued_flat',
      title: 'Continued Legacy Flat',
      activeLeafId: 'a3',
      entries: [
        makeEntry('f1', null, 'user', 'Secret ALPHA-42'),
        makeEntry('f2', null, 'assistant', 'Noted ALPHA-42'),
        makeEntry('f3', null, 'user', 'Turn 2 flat user'),
        makeEntry('f4', null, 'assistant', 'Turn 2 flat assistant'),
        makeEntry('u3', 'f4', 'user', 'Turn 3 parent-linked user'),
        makeEntry('a3', 'u3', 'assistant', 'Turn 3 parent-linked assistant'),
      ],
    });

    const explicitRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'a3', newTitle: 'Forked Explicit' }),
    });
    expect(explicitRes.status).toBe(200);
    const explicitBody = (await explicitRes.json()) as SessionResponse;
    expect(explicitBody.ok).toBe(true);
    expect(explicitBody.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'u3', 'a3']);
    expect(explicitBody.session.activeLeafId).toBe('a3');

    const implicitRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newTitle: 'Forked Implicit' }),
    });
    expect(implicitRes.status).toBe(200);
    const implicitBody = (await implicitRes.json()) as SessionResponse;
    expect(implicitBody.ok).toBe(true);
    expect(implicitBody.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'u3', 'a3']);

    const missingRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'does-not-exist' }),
    });
    expect(missingRes.status).toBe(404);
  });

  it('preserves full prefix when branching pure flat [user1, assistant1, user2] at user2 and keeps branched active reads intact', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_pure_flat_user_leaf',
      title: 'Pure Flat User Leaf',
      entries: [
        makeEntry('user1', null, 'user', 'Turn 1 flat user'),
        makeEntry('assistant1', null, 'assistant', 'Turn 1 flat assistant'),
        makeEntry('user2', null, 'user', 'Turn 2 flat user'),
      ],
    });

    const branchRes = await fetch(`${url}/v1/sessions/sess_pure_flat_user_leaf/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'user2', newTitle: 'Forked Pure Flat User2' }),
    });
    expect(branchRes.status).toBe(200);
    const branchBody = (await branchRes.json()) as SessionResponse;
    expect(branchBody.ok).toBe(true);
    expect(branchBody.session.entries.map((e) => e.id)).toEqual(['user1', 'assistant1', 'user2']);
    expect(branchBody.session.activeLeafId).toBe('user2');

    // Subsequent active-branch read on the forked session (with activeLeafId: 'user2') preserves the full prefix
    const activeRes = await fetch(`${url}/v1/sessions/${branchBody.session.sessionId}?branch=active`);
    expect(activeRes.status).toBe(200);
    const activeBody = (await activeRes.json()) as SessionResponse;
    expect(activeBody.session.entries.map((e) => e.id)).toEqual(['user1', 'assistant1', 'user2']);
  });

  it('rejects unknown activeLeafId with HTTP 400 on PATCH /v1/sessions/:id while accepting null, empty reset, and valid entry IDs', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_patch_leaf',
      title: 'Original Title',
      activeLeafId: 'e3',
      entries: [
        makeEntry('e1', null, 'user', 'Turn 1 SECRET_PROJECT_OMEGA'),
        makeEntry('e2', 'e1', 'assistant', 'Turn 1 reply'),
        makeEntry('e3', 'e2', 'user', 'Turn 2 question'),
      ],
    });

    // Reject unknown activeLeafId atomically without mutating activeLeafId or title
    const badRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should Not Persist', activeLeafId: 'nonexistent-leaf-999' }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { ok: boolean; error: string; message: string };
    expect(badBody.ok).toBe(false);
    expect(badBody.error).toBe('invalid_active_leaf_id');
    expect(badBody.message).toContain('nonexistent-leaf-999');

    // Persisted session remains completely unchanged
    const afterBad = srv.productStore.getSession('sess_patch_leaf');
    expect(afterBad?.title).toBe('Original Title');
    expect(afterBad?.activeLeafId).toBe('e3');

    // Direct ProductStore.updateSession also throws InvalidActiveLeafIdError
    expect(() => srv.productStore.updateSession('sess_patch_leaf', { activeLeafId: 'missing-id' }))
      .toThrow(InvalidActiveLeafIdError);

    // Valid existing entry ID is accepted
    const validRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: 'e2' }),
    });
    expect(validRes.status).toBe(200);
    const validBody = (await validRes.json()) as SessionResponse;
    expect(validBody.session.activeLeafId).toBe('e2');

    // Explicit null (root branch) is accepted
    const nullRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: null }),
    });
    expect(nullRes.status).toBe(200);
    const nullBody = (await nullRes.json()) as SessionResponse;
    expect(nullBody.session.activeLeafId).toBeNull();

    // Active branch read returns [] for explicit null
    const nullActive = (await (await fetch(`${url}/v1/sessions/sess_patch_leaf?branch=active`)).json()) as SessionResponse;
    expect(nullActive.session.entries).toEqual([]);

    // Empty string clears activeLeafId back to undefined (follow latest)
    const resetRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: '' }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as SessionResponse;
    expect(resetBody.session.activeLeafId).toBeUndefined();
  });

  it('materializes legacy flat parents on Turn 2 edit/regenerate/retry, preserves Turn 1 ALPHA-42, and survives SQLite reload', async () => {
    const dataDir = makeTempDir('osmat-legacy-fork-t2-data-');
    const workspaceDir = makeTempDir('osmat-legacy-fork-t2-ws-');
    const capturedRequests: WireTurnRequest[] = [];
    const makeStreamOverride = () => async (req: WireTurnRequest): Promise<WireTurnResult> => {
      capturedRequests.push(req);
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        thinking: '',
        text: `Reply #${capturedRequests.length} acknowledging ALPHA-42`,
        toolCalls: [],
        usage: { inputTokens: 40, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv1 = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: makeStreamOverride(),
    });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    srv1.productStore.createSession({
      sessionId: 'sess_flat_turn2_fork',
      title: 'Legacy Flat Turn 2 Fork',
      entries: [
        makeEntry('u1', null, 'user', 'Remember secret code ALPHA-42'),
        makeEntry('a1', null, 'assistant', 'Confirmed, ALPHA-42 is saved.'),
        makeEntry('u2', null, 'user', 'Old Turn 2 prompt'),
        makeEntry('a2', null, 'assistant', 'Old Turn 2 reply'),
      ],
    });

    // 1. Edit-and-resend Turn 2 (client resolves branchParentId: 'a1')
    const editRes = await fetch(`${url1}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_flat_turn2_fork',
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Edited Turn 2: what was the secret code?',
        branchParentId: 'a1',
      }),
    });
    expect(editRes.status).toBe(200);
    await editRes.text();

    expect(capturedRequests).toHaveLength(1);
    const turn2EditText = capturedRequests[0]!.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(turn2EditText).toContain('ALPHA-42');
    expect(turn2EditText).not.toContain('Old Turn 2 prompt');

    const activeAfterEdit = (await (await fetch(`${url1}/v1/sessions/sess_flat_turn2_fork?branch=active`)).json()) as SessionResponse;
    const chatEntries = activeAfterEdit.session.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    expect(chatEntries).toHaveLength(4);
    expect(chatEntries.map((e) => e.content)).toEqual([
      'Remember secret code ALPHA-42',
      'Confirmed, ALPHA-42 is saved.',
      'Edited Turn 2: what was the secret code?',
      'Reply #1 acknowledging ALPHA-42',
    ]);
    expect(activeAfterEdit.session.entries.some((e) => e.id === 'u2' || e.id === 'a2')).toBe(false);

    // Sibling switcher exposes 2 sibling branches at parentId 'a1' (1/2 old u2, 2/2 new u2)
    const allAfterEdit = (await (await fetch(`${url1}/v1/sessions/sess_flat_turn2_fork?branch=all`)).json()) as SessionResponse;
    const newU2 = chatEntries[2]!;
    const siblings = buildSiblingBranchIndex(allAfterEdit.session.entries);
    expect(siblings.get('u2')).toMatchObject({ index: 0, total: 2 });
    expect(siblings.get(newU2.id)).toMatchObject({ index: 1, total: 2 });

    // 2. Regenerate/retry Turn 2 (also uses branchParentId: 'a1') preserves Turn 1 and adds 3rd sibling
    const regenRes = await fetch(`${url1}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_flat_turn2_fork',
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Edited Turn 2: what was the secret code?',
        branchParentId: 'a1',
      }),
    });
    expect(regenRes.status).toBe(200);
    await regenRes.text();
    expect(capturedRequests).toHaveLength(2);
    const regenText = capturedRequests[1]!.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(regenText).toContain('ALPHA-42');

    // 3. Persistence survives SQLite cold restart
    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const reloadedAll = (await (await fetch(`${url2}/v1/sessions/sess_flat_turn2_fork?branch=all`)).json()) as SessionResponse;
    expect(reloadedAll.session.entries.slice(0, 4).map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
    ]);
    const reloadedActive = (await (await fetch(`${url2}/v1/sessions/sess_flat_turn2_fork?branch=active`)).json()) as SessionResponse;
    const reloadedChat = reloadedActive.session.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    expect(reloadedChat).toHaveLength(4);
    expect(reloadedChat[3]?.content).toBe('Reply #2 acknowledging ALPHA-42');
  });

  it('materializes legacy flat parents on Turn 1 root fork, isolates to 2 chat entries, and keeps old branch switchable', async () => {
    const dataDir = makeTempDir('osmat-legacy-fork-t1-data-');
    const workspaceDir = makeTempDir('osmat-legacy-fork-t1-ws-');
    const capturedRequests: WireTurnRequest[] = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req): Promise<WireTurnResult> => {
        capturedRequests.push(req);
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          thinking: '',
          text: 'Fresh root reply',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    srv.productStore.createSession({
      sessionId: 'sess_flat_root_fork',
      title: 'Legacy Flat Root Fork',
      entries: [
        makeEntry('u1', null, 'user', 'Old root prompt ALPHA-42'),
        makeEntry('a1', null, 'assistant', 'Old root reply'),
        makeEntry('u2', null, 'user', 'Old turn 2'),
        makeEntry('a2', null, 'assistant', 'Old turn 2 reply'),
      ],
    });

    const rootForkRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_flat_root_fork',
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Brand new Turn 1 prompt',
        branchParentId: null,
      }),
    });
    expect(rootForkRes.status).toBe(200);
    await rootForkRes.text();

    const upstreamText = capturedRequests[0]!.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(upstreamText).toContain('Brand new Turn 1 prompt');
    expect(upstreamText).not.toContain('ALPHA-42');

    const active = (await (await fetch(`${url}/v1/sessions/sess_flat_root_fork?branch=active`)).json()) as SessionResponse;
    const chatEntries = active.session.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    expect(chatEntries).toHaveLength(2);
    expect(chatEntries.map((e) => e.content)).toEqual(['Brand new Turn 1 prompt', 'Fresh root reply']);

    const all = (await (await fetch(`${url}/v1/sessions/sess_flat_root_fork?branch=all`)).json()) as SessionResponse;
    const siblings = buildSiblingBranchIndex(all.session.entries);
    expect(siblings.get('u1')).toMatchObject({ index: 0, total: 2, nextLeafId: active.session.activeLeafId });
    expect(siblings.get(chatEntries[0]!.id)).toMatchObject({ index: 1, total: 2, prevLeafId: 'a2' });
  });

  it('preserves an existing independent root branch and todos when lazily materializing on a subsequent fork', async () => {
    const dataDir = makeTempDir('osmat-legacy-existing-root-data-');
    const workspaceDir = makeTempDir('osmat-legacy-existing-root-ws-');
    const capturedRequests: WireTurnRequest[] = [];
    const srv1 = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req): Promise<WireTurnResult> => {
        capturedRequests.push(req);
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          thinking: '',
          text: 'Follow-up on independent root',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const oldTodoEntry: SessionTreeEntry = {
      id: 't_old',
      parentId: null,
      timestamp: '2026-12-26T00:00:00.000Z',
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'todo_write',
      toolStatus: 'completed',
      content: JSON.stringify({
        ok: true,
        todos: [{ id: 'old-todo', title: 'Old flat task', status: 'in_progress' }],
      }),
    };

    srv1.productStore.createSession({
      sessionId: 'sess_existing_root_fork',
      title: 'Existing Root Fork After Legacy Flat',
      activeLeafId: 'aNew',
      entries: [
        makeEntry('u1', null, 'user', 'Old flat turn 1 ALPHA-42'),
        oldTodoEntry,
        makeEntry('a1', null, 'assistant', 'Old flat reply 1'),
        makeEntry('u2', null, 'user', 'Old flat turn 2'),
        makeEntry('a2', null, 'assistant', 'Old flat reply 2'),
        makeEntry('uNew', null, 'user', 'Independent root prompt'),
        makeEntry('aNew', 'uNew', 'assistant', 'Independent root reply'),
      ],
    });

    // Subsequent branch from `uNew` triggers materializeLegacyFlatSessionParents
    const forkRes = await fetch(`${url1}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_existing_root_fork',
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Follow-up after independent root',
        branchParentId: 'aNew',
      }),
    });
    expect(forkRes.status).toBe(200);
    await forkRes.text();

    // Upstream request must contain only the independent root branch, NOT old flat ALPHA-42
    const upstreamText = capturedRequests[0]!.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(upstreamText).toContain('Independent root prompt');
    expect(upstreamText).not.toContain('ALPHA-42');

    // Verify uNew stayed parentId: null while old flat prefix u1..a2 was materialized
    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const reloadedAll = (await (await fetch(`${url2}/v1/sessions/sess_existing_root_fork?branch=all`)).json()) as SessionResponse;
    expect(reloadedAll.session.entries.slice(0, 7).map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['t_old', 'u1'],
      ['a1', 't_old'],
      ['u2', 'a1'],
      ['a2', 'u2'],
      ['uNew', null],
      ['aNew', 'uNew'],
    ]);

    const reloadedActive = (await (await fetch(`${url2}/v1/sessions/sess_existing_root_fork?branch=active`)).json()) as SessionResponse;
    const activeChat = reloadedActive.session.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    expect(activeChat.map((e) => e.content)).toEqual([
      'Independent root prompt',
      'Independent root reply',
      'Follow-up after independent root',
      'Follow-up on independent root',
    ]);
    // Old flat branch todos must NOT leak onto the independent root branch
    expect(reloadedActive.session.todos).toEqual([]);
  });
});
