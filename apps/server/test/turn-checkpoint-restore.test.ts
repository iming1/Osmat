/**
 * End-to-end turn-linked file checkpoints & batch restore regression suite (`turn-checkpoint-restore.test.ts`).
 * Covers:
 * - Turn linkage (`turnId` / `entryId`) in `checkpoint_created` SSE events, SQLite persistence + reload, and JSON store.
 * - `POST /v1/sessions/:id/turns/:turnId/restore` dry-run `preview: true` (multi-edit chain + conflict detection).
 * - Reverse chronological batch rollback for `files`, `conversation`, and `both` modes without destroying branch history.
 * - Legacy unlinked checkpoints left untouched, external-edit conflict 409 protection, and active-run 409 blocking.
 * Author: Tanner
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectActiveBranchEntries } from '@osmat/protocol';
import type {
  FileCheckpointRecord,
  PersistentChatSession,
  RunStreamSseEvent,
  SessionTreeEntry,
  TurnRestoreResponse,
  WireTurnRequest,
  WireTurnResult,
} from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { resolveTurnRestoreTarget } from '../src/turn-restore.js';

function parseSseFrames(rawSse: string): Array<{ event: string; data: RunStreamSseEvent & Record<string, unknown> }> {
  const frames: Array<{ event: string; data: RunStreamSseEvent & Record<string, unknown> }> = [];
  for (const block of rawSse.split('\n\n')) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const evLine = lines.find((l) => l.startsWith('event:'));
    const dataLine = lines.find((l) => l.startsWith('data:'));
    if (evLine && dataLine) {
      frames.push({
        event: evLine.slice('event:'.length).trim(),
        data: JSON.parse(dataLine.slice('data:'.length).trim()) as RunStreamSseEvent & Record<string, unknown>,
      });
    }
  }
  return frames;
}

const jsonHeaders = { 'Content-Type': 'application/json' };
const emptyUsage = { inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe('@osmat/server turn-linked checkpoints and batch restore', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('links checkpoints to user turns in SSE + SQLite, previews multi-edit chain cleanly, and restores both files & conversation', async () => {
    const dataDir = await makeDir('osmat-tr-data-');
    const workspaceDir = await makeDir('osmat-tr-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileA = join(workspaceDir, 'src/a.ts');
    const fileB = join(workspaceDir, 'src/b.ts');
    writeFileSync(fileA, 'export const a = "v0";\n', 'utf8');

    let step = 0;
    const streamOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      step += 1;
      if (step === 1) {
        // Turn 1: modify src/a.ts v0 -> v1
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [{ id: 'tc_1', name: 'write_file', inputJson: '{}', input: { path: 'src/a.ts', content: 'export const a = "v1";\n' } }],
          resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      if (step === 2) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Turn 1 done', thinking: '',
          toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      if (step === 3) {
        // Turn 2: modify src/a.ts v1 -> v2 AND create src/b.ts
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [
            { id: 'tc_2', name: 'write_file', inputJson: '{}', input: { path: 'src/a.ts', content: 'export const a = "v2";\n' } },
            { id: 'tc_3', name: 'write_file', inputJson: '{}', input: { path: 'src/b.ts', content: 'export const b = "created";\n' } },
          ],
          resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Turn 2 done', thinking: '',
        toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
      };
    };

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: streamOverride });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/sessions`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_turn_restore', title: 'Turn Restore', harnessMode: 'pi-sovereign' }),
    });

    // Inject a legacy unlinked checkpoint to verify it is never touched by turn restore.
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_legacy_unlinked',
      sessionId: 'sess_turn_restore',
      workspacePath: workspaceDir,
      filePath: 'src/legacy.ts',
      existedBefore: false,
      existsAfter: true,
      beforeContent: '',
      afterContent: 'legacy',
      additions: 1,
      deletions: 0,
      diffPatch: '',
      createdAt: new Date().toISOString(),
      rolledBack: false,
    });

    // Run Turn 1
    const sse1 = await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_turn_restore', modelId: 'anthropic/claude-opus-4-6', prompt: 'Update a to v1', harnessMode: 'pi-sovereign', disableApprovals: true }),
    })).text();
    const frames1 = parseSseFrames(sse1);
    const runStart1 = frames1.find((f) => f.event === 'run_start')?.data;
    const turn1Id = String(runStart1?.userEntryId ?? '');
    const cp1Event = frames1.find((f) => f.event === 'checkpoint_created')?.data.checkpoint as FileCheckpointRecord | undefined;
    expect(turn1Id).toBeTruthy();
    expect(cp1Event?.turnId).toBe(turn1Id);
    expect(cp1Event?.entryId).toBeTruthy();

    // Run Turn 2
    const sse2 = await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_turn_restore', modelId: 'anthropic/claude-opus-4-6', prompt: 'Update a to v2 and add b', harnessMode: 'pi-sovereign', disableApprovals: true }),
    })).text();
    const frames2 = parseSseFrames(sse2);
    const turn2Id = String(frames2.find((f) => f.event === 'run_start')?.data.userEntryId ?? '');
    const cp2Events = frames2
      .filter((f) => f.event === 'checkpoint_created')
      .map((f) => f.data.checkpoint as FileCheckpointRecord);
    expect(cp2Events).toHaveLength(2);
    expect(cp2Events.every((cp) => cp.turnId === turn2Id)).toBe(true);
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v2";\n');
    expect(existsSync(fileB)).toBe(true);

    // Flush SQLite and reopen a fresh ProductStore to verify turnId/entryId persisted cleanly in SQLite.
    await srv.productStore.flush();
    const reloadedStore = new ProductStore({ dataDir, defaultWorkspaceLabel: 'ws' });
    const reloadedCps = reloadedStore.listCheckpoints('sess_turn_restore');
    expect(reloadedCps.find((c) => c.checkpointId === cp1Event!.checkpointId)?.turnId).toBe(turn1Id);
    expect(reloadedCps.find((c) => c.checkpointId === cp2Events[0]!.checkpointId)?.turnId).toBe(turn2Id);
    reloadedStore.close();

    // Dry-run preview on Turn 1 (multi-edit chain: cp3(b), cp2(a v2->v1), cp1(a v1->v0))
    const previewRes = await fetch(`${url}/v1/sessions/sess_turn_restore/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', preview: true }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as TurnRestoreResponse;
    expect(previewBody.ok).toBe(true);
    expect(previewBody.preview).toBe(true);
    expect(previewBody.conflicts).toEqual([]);
    expect(previewBody.checkpointIds).toHaveLength(3);
    expect(previewBody.checkpointIds).not.toContain('cp_legacy_unlinked');
    expect(previewBody.affectedFiles.map((f) => f.filePath)).toEqual(['src/b.ts', 'src/a.ts', 'src/a.ts']);
    expect(previewBody.targetLeafId).toBeNull();
    // Preview must not mutate disk!
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v2";\n');
    expect(existsSync(fileB)).toBe(true);

    // Execute restore on Turn 1 with mode='both'
    const restoreRes = await fetch(`${url}/v1/sessions/sess_turn_restore/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both' }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as TurnRestoreResponse;
    expect(restoreBody.ok).toBe(true);
    expect(restoreBody.rolledBackIds).toHaveLength(3);
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v0";\n');
    expect(existsSync(fileB)).toBe(false);
    // Conversation rewound to root (null) WITHOUT destroying branch history!
    expect(restoreBody.session?.activeLeafId).toBeNull();
    expect((restoreBody.session?.entries.length ?? 0)).toBeGreaterThanOrEqual(4);
    // Legacy unlinked checkpoint remains untouched!
    expect(srv.productStore.getCheckpointMeta('cp_legacy_unlinked')?.rolledBack).toBe(false);
  });

  it('supports files-only and conversation-only modes, blocks external file conflicts and active streaming runs', async () => {
    const dataDir = await makeDir('osmat-tr-conflict-data-');
    const workspaceDir = await makeDir('osmat-tr-conflict-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileA = join(workspaceDir, 'src/a.ts');
    writeFileSync(fileA, 'export const a = "base";\n', 'utf8');

    let wrote = false;
    const streamOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      if (!wrote) {
        wrote = true;
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [{ id: 'tc_c1', name: 'write_file', inputJson: '{}', input: { path: 'src/a.ts', content: 'export const a = "agent-edit";\n' } }],
          resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Done', thinking: '',
        toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
      };
    };

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: streamOverride });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/sessions`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_conflict', title: 'Conflict Test', harnessMode: 'pi-sovereign' }),
    });

    const sse = await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_conflict', modelId: 'anthropic/claude-opus-4-6', prompt: 'Edit a', harnessMode: 'pi-sovereign', disableApprovals: true }),
    })).text();
    const frames = parseSseFrames(sse);
    const turnId = String(frames.find((f) => f.event === 'run_start')?.data.userEntryId ?? '');
    const beforeLeaf = srv.productStore.getSession('sess_conflict')?.activeLeafId;
    expect(beforeLeaf).toBeTruthy();

    // Block restore while a run is actively streaming on the same session
    const activeRun = srv.productStore.registerRun('run_busy_1', 'sess_conflict');
    const busyRes = await fetch(`${url}/v1/sessions/sess_conflict/turns/${encodeURIComponent(turnId)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both' }),
    });
    expect(busyRes.status).toBe(409);
    expect(((await busyRes.json()) as TurnRestoreResponse).error).toBe('run_active');
    srv.productStore.finishRun(activeRun.runId, activeRun);

    // User manually modifies src/a.ts externally after the turn
    writeFileSync(fileA, 'export const a = "user-manual-edit";\n', 'utf8');

    // Preview detects conflict
    const prevRes = await fetch(`${url}/v1/sessions/sess_conflict/turns/${encodeURIComponent(turnId)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', preview: true }),
    });
    const prevBody = (await prevRes.json()) as TurnRestoreResponse;
    expect(prevBody.conflicts).toHaveLength(1);
    expect(prevBody.conflicts[0]?.filePath).toBe('src/a.ts');

    // mode='files' aborts with 409 and preserves user's manual edit
    const conflictRes = await fetch(`${url}/v1/sessions/sess_conflict/turns/${encodeURIComponent(turnId)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'files' }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as TurnRestoreResponse;
    expect(conflictBody.error).toBe('restore_conflict');
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "user-manual-edit";\n');

    // mode='conversation' still succeeds without touching the conflicting file
    const convRes = await fetch(`${url}/v1/sessions/sess_conflict/turns/${encodeURIComponent(turnId)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'conversation' }),
    });
    expect(convRes.status).toBe(200);
    const convBody = (await convRes.json()) as TurnRestoreResponse;
    expect(convBody.ok).toBe(true);
    expect(convBody.session?.activeLeafId).toBeNull();
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "user-manual-edit";\n');

    // Restore disk back to agent-edit and test mode='files' leaves activeLeafId untouched
    srv.productStore.updateSession('sess_conflict', { activeLeafId: beforeLeaf });
    writeFileSync(fileA, 'export const a = "agent-edit";\n', 'utf8');
    const filesOnlyRes = await fetch(`${url}/v1/sessions/sess_conflict/turns/${encodeURIComponent(turnId)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'files' }),
    });
    expect(filesOnlyRes.status).toBe(200);
    const filesOnlyBody = (await filesOnlyRes.json()) as TurnRestoreResponse;
    expect(filesOnlyBody.ok).toBe(true);
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "base";\n');
    expect((filesOnlyBody.session as PersistentChatSession | undefined)?.activeLeafId).toBe(beforeLeaf);
  });

  it('persists turnId and entryId in JSON store fallback mode', async () => {
    const dataDir = await makeDir('osmat-tr-json-data-');
    const store1 = new ProductStore({ dataDir, defaultWorkspaceLabel: 'ws', useSqlite: false });
    store1.addCheckpoint({
      checkpointId: 'cp_json_1',
      sessionId: 'sess_json',
      turnId: 'turn_json_1',
      entryId: 'entry_json_1',
      filePath: 'src/json.ts',
      existedBefore: true,
      existsAfter: true,
      beforeContent: 'a',
      afterContent: 'b',
      additions: 1,
      deletions: 1,
      diffPatch: '@@ -1 +1 @@\n-a\n+b',
      createdAt: new Date().toISOString(),
      rolledBack: false,
    });
    await store1.flush();
    store1.close();

    const store2 = new ProductStore({ dataDir, defaultWorkspaceLabel: 'ws', useSqlite: false });
    const loaded = store2.getCheckpointMeta('cp_json_1');
    expect(loaded?.turnId).toBe('turn_json_1');
    expect(loaded?.entryId).toBe('entry_json_1');
    store2.close();
  });

  it('rejects stale preview with 409 without mutating files or session when another turn completes between preview and confirm', async () => {
    const dataDir = await makeDir('osmat-tr-stale-data-');
    const workspaceDir = await makeDir('osmat-tr-stale-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileA = join(workspaceDir, 'src/a.ts');
    const fileB = join(workspaceDir, 'src/b.ts');
    writeFileSync(fileA, 'export const a = "v0";\n', 'utf8');

    let step = 0;
    const streamOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      step += 1;
      if (step === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [{ id: 'tc_s1', name: 'write_file', inputJson: '{}', input: { path: 'src/a.ts', content: 'export const a = "v1";\n' } }],
          resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      if (step === 2) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Turn 1 done', thinking: '',
          toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      if (step === 3) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [
            { id: 'tc_s2', name: 'write_file', inputJson: '{}', input: { path: 'src/a.ts', content: 'export const a = "v2";\n' } },
            { id: 'tc_s3', name: 'write_file', inputJson: '{}', input: { path: 'src/b.ts', content: 'export const b = "created";\n' } },
          ],
          resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Turn 2 done', thinking: '',
        toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 5, usage: emptyUsage,
      };
    };

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: streamOverride });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/sessions`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_stale_preview', title: 'Stale Preview', harnessMode: 'pi-sovereign' }),
    });

    // Turn 1: only modifies src/a.ts
    const sse1 = await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_stale_preview', modelId: 'anthropic/claude-opus-4-6', prompt: 'Update a to v1', harnessMode: 'pi-sovereign', disableApprovals: true }),
    })).text();
    const turn1Id = String(parseSseFrames(sse1).find((f) => f.event === 'run_start')?.data.userEntryId ?? '');
    expect(turn1Id).toBeTruthy();

    // Client A previews restoring to Turn 1 -> sees only 1 checkpoint (src/a.ts)
    const preview1Res = await fetch(`${url}/v1/sessions/sess_stale_preview/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', preview: true }),
    });
    expect(preview1Res.status).toBe(200);
    const preview1 = (await preview1Res.json()) as TurnRestoreResponse;
    expect(preview1.ok).toBe(true);
    expect(preview1.checkpointIds).toHaveLength(1);
    expect(preview1.affectedFiles.map((f) => f.filePath)).toEqual(['src/a.ts']);
    expect(typeof preview1.previewToken).toBe('string');
    expect(preview1.previewToken!.length).toBeGreaterThan(0);

    // While Client A's dialog stays open, Client B completes Turn 2 (modifies a.ts, creates b.ts)
    await (await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ sessionId: 'sess_stale_preview', modelId: 'anthropic/claude-opus-4-6', prompt: 'Update a to v2 and create b', harnessMode: 'pi-sovereign', disableApprovals: true }),
    })).text();
    const leafAfterTurn2 = srv.productStore.getSession('sess_stale_preview')?.activeLeafId;
    expect(leafAfterTurn2).toBeTruthy();
    expect(srv.productStore.getActiveRun('sess_stale_preview')).toBeUndefined();
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v2";\n');
    expect(existsSync(fileB)).toBe(true);

    // Client A confirms with the stale previewToken -> must fail with 409 and touch nothing
    const staleConfirmRes = await fetch(`${url}/v1/sessions/sess_stale_preview/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', previewToken: preview1.previewToken }),
    });
    expect(staleConfirmRes.status).toBe(409);
    const staleConfirm = (await staleConfirmRes.json()) as TurnRestoreResponse;
    expect(staleConfirm.ok).toBe(false);
    expect(staleConfirm.error).toBe('stale_preview');
    expect(staleConfirm.previewToken).toBeTruthy();
    expect(staleConfirm.previewToken).not.toBe(preview1.previewToken);
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v2";\n');
    expect(existsSync(fileB)).toBe(true);
    expect(readFileSync(fileB, 'utf8')).toBe('export const b = "created";\n');
    expect(srv.productStore.getSession('sess_stale_preview')?.activeLeafId).toBe(leafAfterTurn2);
    expect(srv.productStore.listCheckpoints('sess_stale_preview').every((cp) => !cp.rolledBack)).toBe(true);

    // After refreshing preview, Client A sees all 3 checkpoints and confirms with the fresh token
    const preview2Res = await fetch(`${url}/v1/sessions/sess_stale_preview/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', preview: true }),
    });
    expect(preview2Res.status).toBe(200);
    const preview2 = (await preview2Res.json()) as TurnRestoreResponse;
    expect(preview2.checkpointIds).toHaveLength(3);
    expect(preview2.affectedFiles.map((f) => f.filePath)).toEqual(['src/b.ts', 'src/a.ts', 'src/a.ts']);
    expect(preview2.previewToken).toBe(staleConfirm.previewToken);

    const freshConfirmRes = await fetch(`${url}/v1/sessions/sess_stale_preview/turns/${encodeURIComponent(turn1Id)}/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', previewToken: preview2.previewToken }),
    });
    expect(freshConfirmRes.status).toBe(200);
    const freshConfirm = (await freshConfirmRes.json()) as TurnRestoreResponse;
    expect(freshConfirm.ok).toBe(true);
    expect(freshConfirm.rolledBackIds).toHaveLength(3);
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "v0";\n');
    expect(existsSync(fileB)).toBe(false);
    expect(freshConfirm.session?.activeLeafId).toBeNull();
  });

  it('restores legacy flat sessions to the preceding entry on user turn >= 2 without clearing prior history', async () => {
    const dataDir = await makeDir('osmat-tr-flat-data-');
    const workspaceDir = await makeDir('osmat-tr-flat-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileA = join(workspaceDir, 'src/flat.ts');
    writeFileSync(fileA, 'export const flat = "v2";\n', 'utf8');

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const now = new Date().toISOString();
    const flatEntries: SessionTreeEntry[] = [
      { id: 'u1', kind: 'user', content: 'First turn', createdAt: now },
      { id: 'a1', kind: 'assistant', content: 'First reply', createdAt: now },
      { id: 'u2', kind: 'user', content: 'Second turn', createdAt: now },
      { id: 'a2', kind: 'assistant', content: 'Second reply', createdAt: now },
    ];

    const seedFlatSession = (sessionId: string): void => {
      srv.productStore.createSession({
        sessionId,
        title: 'Legacy Flat Session',
        workspacePath: workspaceDir,
        entries: flatEntries,
      });
    };

    seedFlatSession('sess_flat_conv');
    seedFlatSession('sess_flat_both');
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_flat_u2',
      sessionId: 'sess_flat_both',
      turnId: 'u2',
      entryId: 'a2',
      workspacePath: workspaceDir,
      filePath: 'src/flat.ts',
      existedBefore: true,
      existsAfter: true,
      beforeContent: 'export const flat = "v1";\n',
      afterContent: 'export const flat = "v2";\n',
      additions: 1,
      deletions: 1,
      diffPatch: '@@ -1 +1 @@\n-export const flat = "v1";\n+export const flat = "v2";',
      createdAt: now,
      rolledBack: false,
    });

    // Dry-run preview on "u2" must target "a1" without mutating disk or session
    const previewRes = await fetch(`${url}/v1/sessions/sess_flat_both/turns/u2/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both', preview: true }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as TurnRestoreResponse;
    expect(previewBody.ok).toBe(true);
    expect(previewBody.targetLeafId).toBe('a1');
    expect(previewBody.checkpointIds).toEqual(['cp_flat_u2']);
    expect(readFileSync(fileA, 'utf8')).toBe('export const flat = "v2";\n');

    // mode='conversation' on "u2" persists activeLeafId="a1" and preserves ["u1", "a1"]
    const convRes = await fetch(`${url}/v1/sessions/sess_flat_conv/turns/u2/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'conversation' }),
    });
    expect(convRes.status).toBe(200);
    const convBody = (await convRes.json()) as TurnRestoreResponse;
    expect(convBody.ok).toBe(true);
    expect(convBody.targetLeafId).toBe('a1');
    expect(convBody.session?.activeLeafId).toBe('a1');
    expect(
      projectActiveBranchEntries(convBody.session!.entries, convBody.session!.activeLeafId).map((e) => e.id),
    ).toEqual(['u1', 'a1']);

    // mode='both' on "u2" rolls back the turn-2 checkpoint AND preserves ["u1", "a1"]
    const bothRes = await fetch(`${url}/v1/sessions/sess_flat_both/turns/u2/restore`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ mode: 'both' }),
    });
    expect(bothRes.status).toBe(200);
    const bothBody = (await bothRes.json()) as TurnRestoreResponse;
    expect(bothBody.ok).toBe(true);
    expect(bothBody.targetLeafId).toBe('a1');
    expect(bothBody.session?.activeLeafId).toBe('a1');
    expect(bothBody.rolledBackIds).toEqual(['cp_flat_u2']);
    expect(readFileSync(fileA, 'utf8')).toBe('export const flat = "v1";\n');
    expect(
      projectActiveBranchEntries(bothBody.session!.entries, bothBody.session!.activeLeafId).map((e) => e.id),
    ).toEqual(['u1', 'a1']);
  });

  it('preserves edge-case turn restore targets for first user turn, assistant entry, and tree-linked sessions', () => {
    const now = new Date().toISOString();
    const baseSession: Omit<PersistentChatSession, 'entries' | 'activeLeafId'> = {
      sessionId: 'sess_edge',
      title: 'Edge',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      agentId: 'osmat',
      strengthProfile: 'auto',
      effort: '',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'desktop',
      createdAt: now,
      updatedAt: now,
      todos: [],
    };

    const flatSession: PersistentChatSession = {
      ...baseSession,
      entries: [
        { id: 'u1', kind: 'user', content: 'First', createdAt: now },
        { id: 'a1', kind: 'assistant', content: 'Reply 1', createdAt: now },
        { id: 'u2', kind: 'user', content: 'Second', createdAt: now },
        { id: 'a2', kind: 'assistant', content: 'Reply 2', createdAt: now },
      ],
    };
    expect(resolveTurnRestoreTarget(flatSession, 'u1')?.targetLeafId).toBeNull();
    expect(resolveTurnRestoreTarget(flatSession, 'a1')?.targetLeafId).toBe('a1');
    expect(resolveTurnRestoreTarget(flatSession, 'u2')?.targetLeafId).toBe('a1');

    const treeSession: PersistentChatSession = {
      ...baseSession,
      activeLeafId: 'a2',
      entries: [
        { id: 'u1', kind: 'user', content: 'First', createdAt: now, parentId: null },
        { id: 'a1', kind: 'assistant', content: 'Reply 1', createdAt: now, parentId: 'u1' },
        { id: 'u2', kind: 'user', content: 'Second', createdAt: now, parentId: 'a1' },
        { id: 'a2', kind: 'assistant', content: 'Reply 2', createdAt: now, parentId: 'u2' },
      ],
    };
    expect(resolveTurnRestoreTarget(treeSession, 'u1')?.targetLeafId).toBeNull();
    expect(resolveTurnRestoreTarget(treeSession, 'a1')?.targetLeafId).toBe('a1');
    expect(resolveTurnRestoreTarget(treeSession, 'u2')?.targetLeafId).toBe('a1');
  });
});
