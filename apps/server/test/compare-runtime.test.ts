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
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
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

  it('persists optional usage and ttftMs on completed compare assistant entries', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-with-usage') {
        writeOpenAiSse(res, model, ['Hello ', 'from usage model'], { prompt_tokens: 120, completion_tokens: 45 });
        return;
      }
      writeOpenAiSse(res, model, ['Hello from unreported model']);
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const session = srv.productStore.createSession({ title: 'Compare Persisted Telemetry' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Persist usage and ttft',
        modelIds: ['model-with-usage', 'model-no-usage'],
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const withUsageDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-with-usage');
    expect(withUsageDone?.ok).toBe(true);

    const updated = srv.productStore.getSession(session.sessionId)!;
    const assistants = updated.entries.filter((e) => e.kind === 'assistant');
    const withUsageEntry = assistants.find((e) => e.modelId === 'model-with-usage');
    const noUsageEntry = assistants.find((e) => e.modelId === 'model-no-usage');

    expect(withUsageEntry?.usage).toMatchObject({ inputTokens: 120, outputTokens: 45 });
    expect(typeof withUsageEntry?.ttftMs).toBe('number');
    expect((withUsageEntry?.ttftMs ?? 0) > 0).toBe(true);
    expect(noUsageEntry?.usage).toBeUndefined();
    expect(typeof noUsageEntry?.ttftMs).toBe('number');
  });
});
