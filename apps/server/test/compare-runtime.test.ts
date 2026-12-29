/**
 * Osmat Server — Parallel Model Compare Runtime Tests (`compare-runtime.test.ts`).
 * Verifies:
 * 1. `ProductRunRegistry` group concurrency: runs sharing `compareGroupId` execute concurrently
 *    without `SUPERSEDED_IN_SESSION`; new single runs or new compare groups supersede older runs;
 *    single-target abort isolates siblings; `abortCompareGroup` cancels only that group.
 * 2. Full HTTP/SSE `POST /v1/runs/compare` & `POST /v1/runs/compare/:compareGroupId/abort`:
 *    - Validation (2–4 models), single shared user entry, sibling assistant persistence with
 *      shared `parentId` & `compareGroupId`, `persistModel: false` preserving session default model.
 *    - Read-only tool gating (no mutating/shell tools sent to upstream models).
 *    - Partial failure isolation (one model 500 does not interrupt sibling; honest error entry, no fake metrics).
 *    - Independent per-target abort isolates sibling models.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectActiveBranchEntries, type SessionTreeEntry } from '@osmat/protocol';
import { projectSessionBranch } from '@osmat/harness';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { createCompareEntryRemapper } from '../src/routes-compare-runtime.js';
import { updateProjectRule } from '../src/rules-sync.js';

const cleanupDirs: string[] = [];
const cleanupStores: ProductStore[] = [];
const cleanupHubServers: OsmatServerHandle[] = [];
const cleanupWireServers: Server[] = [];

afterEach(async () => {
  for (const hub of cleanupHubServers.splice(0)) {
    await hub.shutdown();
  }
  for (const st of cleanupStores.splice(0)) {
    st.close();
  }
  for (const srv of cleanupWireServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempProductStore(): { dir: string; productStore: ProductStore } {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-compare-reg-'));
  cleanupDirs.push(dir);
  const productStore = new ProductStore({ dataDir: dir, workspaceRoot: dir });
  cleanupStores.push(productStore);
  return { dir, productStore };
}

interface CapturedWireRequest {
  model: string;
  toolNames: string[];
  systemMessages: string[];
}

async function startMockWireServer(handler: (
  model: string,
  req: IncomingMessage,
  res: ServerResponse,
  captured: CapturedWireRequest,
) => Promise<void> | void): Promise<{ baseUrl: string; captured: CapturedWireRequest[] }> {
  const captured: CapturedWireRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string;
          messages?: Array<{ role?: string; content?: unknown }>;
          tools?: Array<{ function?: { name?: string }; name?: string }>;
        };
        const model = String(body.model ?? 'unknown');
        const toolNames = (body.tools ?? [])
          .map((t) => t.function?.name || t.name || '')
          .filter(Boolean);
        const systemMessages = (body.messages ?? [])
          .filter((m) => m.role === 'system')
          .map((m) => {
            if (typeof m.content === 'string') return m.content;
            if (Array.isArray(m.content)) {
              return m.content
                .map((part) => (typeof part === 'object' && part && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
                .join('\n');
            }
            return '';
          })
          .filter(Boolean);
        const rec: CapturedWireRequest = { model, toolNames, systemMessages };
        captured.push(rec);
        void handler(model, req, res, rec);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad json' }));
      }
    });
  });
  cleanupWireServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, captured };
}

function writeOpenAiSse(
  res: ServerResponse,
  model: string,
  chunks: string[],
  usage?: { prompt_tokens: number; completion_tokens: number },
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const text of chunks) {
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${model}`,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    ...(usage ? { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } } : {}),
  })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startTempHubServer(opts?: {
  dataDir?: string;
  workspaceDir?: string;
}): Promise<{ hubUrl: string; srv: OsmatServerHandle }> {
  const fallbackDir = !opts?.dataDir || !opts?.workspaceDir
    ? mkdtempSync(join(tmpdir(), 'osmat-compare-hub-'))
    : undefined;
  if (fallbackDir) cleanupDirs.push(fallbackDir);
  const srv = createOsmatServer({
    dataDir: opts?.dataDir ?? fallbackDir!,
    workspaceDir: opts?.workspaceDir ?? fallbackDir!,
  });
  cleanupHubServers.push(srv);
  const { url } = await srv.start(0, '127.0.0.1');
  return { hubUrl: url, srv };
}

function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const block of raw.split('\n\n')) {
    const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
    } catch { /* ignore non-JSON */ }
  }
  return events;
}

describe('ProductRunRegistry compareGroupId concurrency', () => {
  it('allows runs sharing compareGroupId to execute concurrently and isolates single-target abort', () => {
    const { productStore } = createTempProductStore();
    const a = productStore.registerRun('run_a', 'sess_cmp', { compareGroupId: 'cmp_1' });
    const b = productStore.registerRun('run_b', 'sess_cmp', { compareGroupId: 'cmp_1' });

    expect(a.abortController.signal.aborted).toBe(false);
    expect(b.abortController.signal.aborted).toBe(false);
    expect(productStore.getActiveRun('run_a')).toBe(a);
    expect(productStore.getActiveRun('run_b')).toBe(b);

    const abortRes = productStore.abortRun('run_a');
    expect(abortRes).toEqual({ ok: true, sessionId: 'sess_cmp' });
    expect(a.abortController.signal.aborted).toBe(true);
    expect(b.abortController.signal.aborted).toBe(false);

    const single = productStore.registerRun('run_single', 'sess_cmp');
    expect(b.abortController.signal.aborted).toBe(true);
    expect(single.abortController.signal.aborted).toBe(false);
    productStore.finishRun('run_single', single);
  });

  it('supersedes an older compareGroupId when a new compareGroupId starts and supports abortCompareGroup', () => {
    const { productStore } = createTempProductStore();
    const g1a = productStore.registerRun('run_g1a', 'sess_cmp2', { compareGroupId: 'cmp_old' });
    const g1b = productStore.registerRun('run_g1b', 'sess_cmp2', { compareGroupId: 'cmp_old' });
    const otherSess = productStore.registerRun('run_other', 'sess_other', { compareGroupId: 'cmp_other' });

    const g2a = productStore.registerRun('run_g2a', 'sess_cmp2', { compareGroupId: 'cmp_new' });
    const g2b = productStore.registerRun('run_g2b', 'sess_cmp2', { compareGroupId: 'cmp_new' });

    expect(g1a.abortController.signal.aborted).toBe(true);
    expect(g1b.abortController.signal.aborted).toBe(true);
    expect(g2a.abortController.signal.aborted).toBe(false);
    expect(g2b.abortController.signal.aborted).toBe(false);
    expect(otherSess.abortController.signal.aborted).toBe(false);

    const abortGroupRes = productStore.abortCompareGroup('cmp_new');
    expect(abortGroupRes).toEqual({
      ok: true,
      sessionId: 'sess_cmp2',
      abortedRunIds: ['run_g2a', 'run_g2b'],
    });
    expect(g2a.abortController.signal.aborted).toBe(true);
    expect(g2b.abortController.signal.aborted).toBe(true);
    expect(otherSess.abortController.signal.aborted).toBe(false);
  });
});

describe('POST /v1/runs/compare multiplexed SSE & persistence', () => {
  it('validates 2–4 model count and rejects invalid requests', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const session = srv.productStore.createSession({ title: 'Compare Validation' });

    const tooFew = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, prompt: 'Hi', modelIds: ['only-one'] }),
    });
    expect(tooFew.status).toBe(400);

    const tooMany = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, prompt: 'Hi', modelIds: ['m1', 'm2', 'm3', 'm4', 'm5'] }),
    });
    expect(tooMany.status).toBe(400);

    const withDocument = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, prompt: 'Read this', modelIds: ['m1', 'm2'], documents: [{}] }),
    });
    expect(withDocument.status).toBe(400);
    expect(await withDocument.json()).toMatchObject({ error: 'compare_documents_unsupported' });
    expect(srv.productStore.getSession(session.sessionId)?.entries).toEqual([]);
  });

  it('streams 2 models in parallel with read-only tools, 1 shared user entry, sibling assistant entries, and preserves default model', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl, captured } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-alpha') {
        writeOpenAiSse(res, model, ['Alpha ', 'reply'], { prompt_tokens: 12, completion_tokens: 5 });
      } else {
        writeOpenAiSse(res, model, ['Beta ', 'answer'], { prompt_tokens: 15, completion_tokens: 7 });
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const session = srv.productStore.createSession({ title: 'Compare Parallel', modelId: 'model-default' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Explain event loop briefly',
        modelIds: ['model-alpha', 'model-beta'],
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const startEv = events.find((e) => e.type === 'compare_start');
    const doneEv = events.find((e) => e.type === 'compare_done');
    const targetDones = events.filter((e) => e.type === 'compare_target_done');
    expect(startEv).toBeDefined();
    expect(doneEv).toBeDefined();
    expect(targetDones).toHaveLength(2);
    expect(targetDones.every((e) => e.ok === true)).toBe(true);

    // Read-only tool gating: no write/shell tools exposed
    expect(captured).toHaveLength(2);
    for (const req of captured) {
      expect(req.toolNames).not.toContain('write_file');
      expect(req.toolNames).not.toContain('edit_file');
      expect(req.toolNames).not.toContain('exec_shell');
      expect(req.toolNames).not.toContain('run_shell_command');
    }

    // Persistence invariants: 1 shared user entry, 2 sibling assistant entries, default model unchanged
    const updated = srv.productStore.getSession(session.sessionId)!;
    expect(updated.modelId).toBe('model-default');
    const userEntries = updated.entries.filter((e) => e.kind === 'user');
    const assistantEntries = updated.entries.filter((e) => e.kind === 'assistant');
    expect(userEntries).toHaveLength(1);
    expect(assistantEntries).toHaveLength(2);
    const sharedUserId = userEntries[0]!.id;
    const compareGroupId = String(startEv!.compareGroupId);
    for (const a of assistantEntries) {
      expect(a.parentId).toBe(sharedUserId);
      expect(a.compareGroupId).toBe(compareGroupId);
    }
    expect(assistantEntries.map((a) => a.content).sort()).toEqual(['Alpha reply', 'Beta answer']);
    expect(assistantEntries.map((a) => a.id)).toContain(updated.activeLeafId);
  });

  it('isolates single-model upstream failure without interrupting sibling and emits honest error with no fake metrics', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-fail') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream 500 overloaded' } }));
      } else {
        writeOpenAiSse(res, model, ['Healthy sibling output']);
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const session = srv.productStore.createSession({ title: 'Compare Partial Failure' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Test failure isolation',
        modelIds: ['model-ok', 'model-fail'],
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const okDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-ok');
    const failDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-fail');
    expect(okDone?.ok).toBe(true);
    expect(failDone?.ok).toBe(false);
    expect(typeof failDone?.errorMessage).toBe('string');
    expect(failDone?.usage ?? null).toBeNull();

    const updated = srv.productStore.getSession(session.sessionId)!;
    const assistantEntries = updated.entries.filter((e) => e.kind === 'assistant');
    expect(assistantEntries).toHaveLength(2);
    const failedEntry = assistantEntries.find((e) => e.modelId === 'model-fail');
    expect(failedEntry?.isError).toBe(true);
    const okEntry = assistantEntries.find((e) => e.modelId === 'model-ok');
    expect(okEntry?.content).toBe('Healthy sibling output');
  });

  it('loads custom global rules and omits disabled workspace AGENTS.md rules from custom osmatHomeDir across compare targets', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-compare-rules-'));
    cleanupDirs.push(tmpRoot);
    const customHomeDir = join(tmpRoot, 'custom-home');
    const wsDir = join(tmpRoot, 'workspace');
    mkdirSync(join(customHomeDir, 'rules'), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    writeFileSync(join(customHomeDir, 'rules', 'custom-global.md'), 'CUSTOM_GLOBAL_COMPARE_RULE_ACTIVE\n', 'utf8');
    writeFileSync(join(wsDir, 'AGENTS.md'), 'DISABLED_WORKSPACE_AGENTS_RULE_SHOULD_NOT_APPEAR\n', 'utf8');
    const toggleRes = updateProjectRule({
      osmatHomeDir: customHomeDir,
      workspaceRoot: wsDir,
      id: 'workspace-root:AGENTS.md',
      enabled: false,
    });
    expect(toggleRes.ok).toBe(true);

    const { hubUrl, srv } = await startTempHubServer({ dataDir: customHomeDir, workspaceDir: wsDir });
    const { baseUrl, captured } = await startMockWireServer((model, _req, res) => {
      writeOpenAiSse(res, model, [`Reply from ${model}`]);
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const session = srv.productStore.createSession({ title: 'Compare Custom Home Rules' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Check active project rules',
        modelIds: ['model-alpha', 'model-beta'],
        workspacePath: wsDir,
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const targetDones = events.filter((e) => e.type === 'compare_target_done');
    expect(targetDones).toHaveLength(2);
    expect(targetDones.every((e) => e.ok === true)).toBe(true);

    expect(captured).toHaveLength(2);
    expect(captured.map((r) => r.model).sort()).toEqual(['model-alpha', 'model-beta']);
    for (const req of captured) {
      const combinedSystem = req.systemMessages.join('\n');
      expect(combinedSystem).toContain('CUSTOM_GLOBAL_COMPARE_RULE_ACTIVE');
      expect(combinedSystem).not.toContain('DISABLED_WORKSPACE_AGENTS_RULE_SHOULD_NOT_APPEAR');
    }
  });

  function assertNoDanglingSessionReferences(entries: readonly SessionTreeEntry[]): void {
    const allIds = new Set(entries.map((e) => e.id));
    for (const entry of entries) {
      if (entry.parentId !== null) {
        expect(allIds.has(entry.parentId), `entry ${entry.id} has dangling parentId ${entry.parentId}`).toBe(true);
      }
      if (entry.compaction && entry.compaction.firstKeptEntryId !== null) {
        expect(
          allIds.has(entry.compaction.firstKeptEntryId),
          `compaction ${entry.id} has dangling firstKeptEntryId ${entry.compaction.firstKeptEntryId}`,
        ).toBe(true);
      }
      if (entry.contextEdit) {
        expect(
          allIds.has(entry.contextEdit.targetEntryId),
          `context_edit ${entry.id} has dangling targetEntryId ${entry.contextEdit.targetEntryId}`,
        ).toBe(true);
      }
    }
  }

  it('preserves mid-run guard nudge entries and full ancestor history on compare branches (Case A)', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    let nudgeCalls = 0;
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-nudge') {
        nudgeCalls += 1;
        if (nudgeCalls === 1) {
          writeOpenAiSse(res, model, ["I'll inspect the workspace next."]);
        } else {
          writeOpenAiSse(res, model, ['Final answer after guard nudge.']);
        }
      } else {
        writeOpenAiSse(res, model, ['Healthy single-turn sibling answer.']);
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const now = new Date().toISOString();
    const session = srv.productStore.createSession({ title: 'Compare Guard Nudge History' });
    srv.productStore.appendSessionEntries(session.sessionId, [
      { id: 'prior_u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'omo-guarded', content: 'Prior turn question' },
      { id: 'prior_a1', parentId: 'prior_u1', timestamp: now, kind: 'assistant', harnessMode: 'omo-guarded', modelId: 'model-prior', content: 'Prior turn reply' },
    ]);

    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Compare both answers with prior history intact',
        modelIds: ['model-nudge', 'model-healthy'],
        harnessMode: 'omo-guarded',
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const startEv = events.find((e) => e.type === 'compare_start');
    const nudgeDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-nudge');
    const healthyDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-healthy');
    expect(nudgeCalls).toBe(2);
    expect(nudgeDone?.ok).toBe(true);
    expect(healthyDone?.ok).toBe(true);

    const updated = srv.productStore.getSession(session.sessionId)!;
    assertNoDanglingSessionReferences(updated.entries);

    const sharedUserId = String(startEv!.userEntryId);
    const nudgeLeafId = String(nudgeDone!.entryId);
    const healthyLeafId = String(healthyDone!.entryId);

    const nudgedBranch = projectActiveBranchEntries(updated.entries, nudgeLeafId);
    expect(nudgedBranch.map((e) => e.id).slice(0, 3)).toEqual(['prior_u1', 'prior_a1', sharedUserId]);
    expect(nudgedBranch.some((e) => e.kind === 'user' && e.title === 'Announced Step Gate')).toBe(true);
    expect(nudgedBranch.at(-1)?.content).toBe('Final answer after guard nudge.');

    const healthyBranch = projectActiveBranchEntries(updated.entries, healthyLeafId);
    expect(healthyBranch.map((e) => e.id).slice(0, 3)).toEqual(['prior_u1', 'prior_a1', sharedUserId]);
    expect(healthyBranch.at(-1)?.content).toBe('Healthy single-turn sibling answer.');
  });

  it('remaps mid-run compaction.firstKeptEntryId to sharedUserEntryId so projectBranchEntries retains it (Case B)', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    let compactCalls = 0;
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-compact') {
        compactCalls += 1;
        if (compactCalls === 1) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'maximum context length exceeded (context_length_exceeded)' } }));
        } else {
          writeOpenAiSse(res, model, ['Compacted branch final answer.']);
        }
      } else {
        writeOpenAiSse(res, model, ['Steady sibling final answer.']);
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const now = new Date().toISOString();
    const longHistory = 'Historical context detail. '.repeat(240);
    const session = srv.productStore.createSession({ title: 'Compare Mid-Run Compaction' });
    srv.productStore.appendSessionEntries(session.sessionId, [
      { id: 'hist_u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: `Turn 1: ${longHistory}` },
      { id: 'hist_a1', parentId: 'hist_u1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', modelId: 'model-prior', content: `Reply 1: ${longHistory}` },
      { id: 'hist_u2', parentId: 'hist_a1', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: `Turn 2: ${longHistory}` },
      { id: 'hist_a2', parentId: 'hist_u2', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', modelId: 'model-prior', content: `Reply 2: ${longHistory}` },
    ]);

    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Summarize the latest requirement concisely',
        modelIds: ['model-compact', 'model-steady'],
        harnessMode: 'pi-sovereign',
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const startEv = events.find((e) => e.type === 'compare_start');
    const compactDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-compact');
    const steadyDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-steady');
    expect(compactCalls).toBe(2);
    expect(compactDone?.ok).toBe(true);
    expect(steadyDone?.ok).toBe(true);

    const updated = srv.productStore.getSession(session.sessionId)!;
    assertNoDanglingSessionReferences(updated.entries);

    const sharedUserId = String(startEv!.userEntryId);
    const compactLeafId = String(compactDone!.entryId);
    const compactBranch = projectActiveBranchEntries(updated.entries, compactLeafId);
    const compactionEntry = compactBranch.find((e) => e.kind === 'compaction');
    expect(compactionEntry).toBeDefined();
    expect(compactionEntry!.compaction?.firstKeptEntryId).toBe(sharedUserId);

    const projected = projectSessionBranch(updated.entries, compactLeafId);
    expect(projected.compactionApplied).toBe(true);
    expect(projected.activeEntries.some((e) => e.id === sharedUserId)).toBe(true);
    expect(projected.activeEntries.some((e) => e.id === compactLeafId)).toBe(true);
  });

  it('remaps context_edit targetEntryId, drops out-of-tree context_edit, preserves mid-run system_delta, and is idempotent across passes (Case C)', () => {
    const now = new Date().toISOString();
    const base = { timestamp: now, harnessMode: 'pi-sovereign' as const };
    const sharedUserId = 'cmp_test_user';
    const remapper = createCompareEntryRemapper({
      sharedUserEntryId: sharedUserId,
      compareGroupId: 'cmp_test',
      requestedModelId: 'model-x',
      priorEntryIds: ['prior_u1', 'prior_a1'],
    });

    const rawDelta: SessionTreeEntry[] = [
      { ...base, id: 'syn_u0', parentId: 'prior_a1', kind: 'user', title: 'User Prompt', content: 'Hello' },
      { ...base, id: 'syn_sd0', parentId: 'syn_u0', kind: 'system_delta', title: 'System Delta', content: 'init' },
      {
        ...base,
        id: 'ce_syn',
        parentId: 'syn_sd0',
        kind: 'context_edit',
        contextEdit: { targetEntryId: 'syn_u0', action: 'fold', foldedSummary: '[folded]', savedTokens: 50 },
      },
      {
        ...base,
        id: 'ce_orphan',
        parentId: 'ce_syn',
        kind: 'context_edit',
        contextEdit: { targetEntryId: 'outside_missing_id', action: 'omit', savedTokens: 30 },
      },
      {
        ...base,
        id: 'cmp_mid',
        parentId: 'ce_orphan',
        kind: 'compaction',
        content: 'Checkpoint',
        compaction: {
          trigger: 'overflow-recovery',
          goal: 'Compare',
          constraints: [],
          done: [],
          inProgress: [],
          keyDecisions: [],
          nextSteps: [],
          readFiles: [],
          modifiedFiles: [],
          tokensBefore: 2000,
          tokensAfter: 400,
          firstKeptEntryId: 'syn_sd0',
        },
      },
      { ...base, id: 'mid_sd', parentId: 'cmp_mid', kind: 'system_delta', title: 'Tool Surface Update', content: 'mid-run' },
      { ...base, id: 'mid_nudge', parentId: 'mid_sd', kind: 'user', title: 'Announced Step Gate', content: 'Continue', toolStatus: 'blocked' },
      { ...base, id: 'a_final', parentId: 'mid_nudge', kind: 'assistant', content: 'Final answer' },
    ];

    // Pass 1: incremental (simulating onEntry)
    const pass1 = rawDelta.flatMap((entry) => remapper.remap([entry]));
    // Pass 2: full batch (simulating final deltaEntries)
    const pass2 = remapper.remap(rawDelta);

    expect(pass2).toEqual(pass1);
    expect(pass1.map((e) => e.id)).toEqual(['ce_syn', 'cmp_mid', 'mid_sd', 'mid_nudge', 'a_final']);
    expect(pass1.find((e) => e.id === 'ce_syn')?.parentId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'ce_syn')?.contextEdit?.targetEntryId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'cmp_mid')?.parentId).toBe('ce_syn');
    expect(pass1.find((e) => e.id === 'cmp_mid')?.compaction?.firstKeptEntryId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'mid_sd')?.parentId).toBe('cmp_mid');
    expect(pass1.find((e) => e.id === 'mid_nudge')?.parentId).toBe('mid_sd');
    expect(pass1.find((e) => e.id === 'a_final')?.parentId).toBe('mid_nudge');

    const fullTree: SessionTreeEntry[] = [
      { ...base, id: 'prior_u1', parentId: null, kind: 'user', content: 'Prior' },
      { ...base, id: 'prior_a1', parentId: 'prior_u1', kind: 'assistant', content: 'Prior reply' },
      { ...base, id: sharedUserId, parentId: 'prior_a1', kind: 'user', content: 'Hello', compareGroupId: 'cmp_test' },
      ...pass1,
    ];
    assertNoDanglingSessionReferences(fullTree);
    const branch = projectActiveBranchEntries(fullTree, 'a_final');
    expect(branch.map((e) => e.id)).toEqual(['prior_u1', 'prior_a1', sharedUserId, 'ce_syn', 'cmp_mid', 'mid_sd', 'mid_nudge', 'a_final']);
  });
});
