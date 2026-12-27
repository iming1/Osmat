import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CompiledSystemPrompt, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

/**
 * Server E2E regressions for copy-on-write branch prompt cache slots
 * (fork / persistModel: false regeneration) and executionPlane cache invalidation
 * across `/v1/runs/stream` and `/v1/prompt/compile`.
 * Author: Tanner
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function parseSseData(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data:')))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

function okTurn(req: WireTurnRequest, text: string): WireTurnResult {
  return {
    ok: true,
    protocolUsed: req.model.preferredWireApi,
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 2,
    thinking: '',
    text,
    toolCalls: [],
    usage: { inputTokens: 140, outputTokens: 25, cacheReadTokens: 90, cacheWriteTokens: 0, reported: true },
  };
}

describe('Server prompt cache branch COW & executionPlane invalidation', () => {
  const tempDirs: string[] = [];
  let server: OsmatServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.shutdown();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('keeps ancestor a1 prompt cache intact after persistModel: false regeneration on Model B for preview and Model A follow-up', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-cow-regen-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-cow-regen-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => okTurn(req, `Reply from ${req.model.id}`),
    });
    const { url } = await server.start(0, '127.0.0.1');

    const sessionId = 'sess_cow_regen_e2e';
    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        disableApprovals: true,
        prompt: 'Initial question on Model A',
      }),
    });
    expect(r1.status).toBe(200);
    const events1 = parseSseData(await r1.text());
    const compiled1 = events1.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(compiled1.fromCache).toBe(false);
    const a1PrefixHash = compiled1.prompt.stablePrefixHash;

    const after1 = server.productStore.getSession(sessionId)!;
    const a1LeafId = after1.activeLeafId!;
    expect(a1LeafId).toBeTruthy();

    // Regenerate / fork from a1 with Model B and persistModel: false
    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        branchParentId: a1LeafId,
        modelId: 'openai/gpt-5.4',
        persistModel: false,
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        disableApprovals: true,
        prompt: 'Alternate branch on Model B',
      }),
    });
    expect(r2.status).toBe(200);
    const events2 = parseSseData(await r2.text());
    const compiled2 = events2.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(compiled2.fromCache).toBe(false);

    // /v1/prompt/compile preview on a1 with Model A must still hit cache and preserve prefix
    const previewRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        activeLeafId: a1LeafId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(previewJson.fromCache).toBe(true);
    expect(previewJson.prompt.stablePrefixHash).toBe(a1PrefixHash);
    expect(previewJson.prompt.cachePrefixPreserved).toBe(true);

    // Follow-up turn on a1 with Model A must also hit cache and preserve prefix
    const r3 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        branchParentId: a1LeafId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        disableApprovals: true,
        prompt: 'Follow-up on Model A branch',
      }),
    });
    expect(r3.status).toBe(200);
    const events3 = parseSseData(await r3.text());
    const compiled3 = events3.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(compiled3.fromCache).toBe(true);
    expect(compiled3.prompt.stablePrefixHash).toBe(a1PrefixHash);
    expect(compiled3.prompt.cachePrefixPreserved).toBe(true);
  });

  it('misses cache and renders executionPlane=pc-cli-only on both /v1/prompt/compile and /v1/runs/stream after switching from hybrid-auto', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-plane-e2e-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-plane-e2e-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => okTurn(req, `Reply from ${req.model.id}`),
    });
    const { url } = await server.start(0, '127.0.0.1');

    const sessionId = 'sess_plane_switch_e2e';
    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        disableApprovals: true,
        prompt: 'Run under hybrid-auto',
      }),
    });
    expect(r1.status).toBe(200);
    const events1 = parseSseData(await r1.text());
    const compiled1 = events1.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(compiled1.fromCache).toBe(false);
    expect(compiled1.prompt.systemBlocks[2]).toContain('executionPlane=workstation-remote');

    // Preview with pc-cli-only must miss cache and render pc-cli-only
    const previewRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'pc-cli-only',
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(previewJson.fromCache).toBe(false);
    expect(previewJson.prompt.systemBlocks[2]).toContain('executionPlane=pc-cli-only');
    expect(previewJson.prompt.systemBlocks[2]).not.toContain('executionPlane=workstation-remote');

    // Live run with pc-cli-only must also miss cache and render pc-cli-only
    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        executionPlane: 'pc-cli-only',
        disableApprovals: true,
        prompt: 'Run under pc-cli-only',
      }),
    });
    expect(r2.status).toBe(200);
    const events2 = parseSseData(await r2.text());
    const compiled2 = events2.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    expect(compiled2.fromCache).toBe(false);
    expect(compiled2.prompt.systemBlocks[2]).toContain('executionPlane=pc-cli-only');
    expect(compiled2.prompt.systemBlocks[2]).not.toContain('executionPlane=workstation-remote');
  });
});
