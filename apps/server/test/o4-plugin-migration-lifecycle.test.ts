/**
 * Isolated O4 server plugin migration lifecycle and cross-restart settings preservation regression.
 * Locks the currently merged contract:
 * - Phase 1: No-plugin cold startup (Magpie disabled by default, 403 + zero outbound upstream calls,
 *   direct non-Magpie `/v1/runs/stream` turn completes cleanly).
 * - Phase 2: Enable & read-only `:3425` cloud data (`/dashboard?window=24h`, `/models`), while
 *   `:3430` control-plane writes are rejected with HTTP 400.
 * - Phase 3: Disable & non-Magpie continuity (403 + zero upstream traffic, non-Magpie runs omit
 *   `magpie_mcp` and `X-Magpie-Account`).
 * - Phase 4: Cross-restart upgrade preservation on the same `dataDir` / `workspaceDir`
 *   (`productStore` model profiles, `startInstruction`, and `magpie-plugin.json` masked secrets
 *   and disabled/enabled state survive restart without leaking plaintext secrets).
 *
 * Note: Dynamic plugin install/uninstall cases from upstream A1/A2/P2/O1-O3 are intentionally
 * omitted here and will extend this suite once those upstream contracts merge.
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicMagpiePluginConfig, WireStreamFn } from '@osmat/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import type { PublicProductSettings } from '../src/product-settings-helpers.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const MAGPIE_FIXTURE_URL = 'https://magpie-fixture.example.test:3425';
const MAGPIE_CONTROL_URL = 'http://127.0.0.1:3430';
const MAGPIE_API_KEY = 'mp-o4-secret-key-9876';
const MAGPIE_CF_CLIENT_ID = 'cf-o4-client-id';
const MAGPIE_CF_CLIENT_SECRET = 'cf-o4-client-secret-5432';
const OPENAI_PROFILE_API_KEY = 'sk-openai-o4-non-magpie-4321';
const NON_MAGPIE_MODEL_ID = 'gpt-5-mini';
const START_INSTRUCTION = 'Respond concisely and keep non-Magpie runs isolated.';

interface UpstreamCall {
  url: string;
  method: string;
  auth: string | null;
  cfId: string | null;
  cfSecret: string | null;
}

interface CapturedTurn {
  modelId: string;
  toolNames: string[];
  extraHeaders?: Record<string, string>;
}

function createReadOnlyMagpieFixture(calls: UpstreamCall[]): typeof fetch {
  return (async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: headers.Authorization ?? null,
      cfId: headers['CF-Access-Client-Id'] ?? null,
      cfSecret: headers['CF-Access-Client-Secret'] ?? null,
    });

    if (url.endsWith('/api/hello')) {
      return new Response(
        JSON.stringify({ service: 'magpie', version: '0.1.5568', models_count: 2 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/limit')) {
      return new Response(
        JSON.stringify({ full: true, daily_budget_usd: 25, daily_spent_usd: 3.5 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.includes('/v1/magpie/statusline')) {
      return new Response(
        JSON.stringify({ text: 'Codex 88% · $3.50 today', compact: '88% · $3.50', active_requests: 0 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/quotas/cards')) {
      return new Response(
        JSON.stringify({
          cards: [{ id: 'card-o4', provider: 'openai', label: 'Codex Plus', remaining_pct: 88 }],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' },
            { id: 'openai/gpt-5', owned_by: 'openai' },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/mcp')) {
      return new Response(
        JSON.stringify({ servers: ['web-search', 'docs'] }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
  }) as typeof fetch;
}

function createNonMagpieStreamOverride(captured: CapturedTurn[]): WireStreamFn {
  return async (req) => {
    captured.push({
      modelId: req.model.id,
      toolNames: req.tools.map((t) => t.name),
      extraHeaders: req.extraHeaders ? { ...req.extraHeaders } : undefined,
    });
    const reply = `DIRECT_NON_MAGPIE_OK:${req.model.id}`;
    req.onEvent?.({ type: 'text_delta', delta: reply });
    return {
      ok: true,
      protocolUsed: 'openai-completions',
      stopReason: 'end_turn',
      text: reply,
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: 'openai',
      ttftMs: 5,
      usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  };
}

function assertNoPlaintextSecrets(serialized: string): void {
  expect(serialized).not.toContain(MAGPIE_API_KEY);
  expect(serialized).not.toContain(MAGPIE_CF_CLIENT_SECRET);
  expect(serialized).not.toContain(OPENAI_PROFILE_API_KEY);
}

describe('@osmat/server O4 plugin migration lifecycle and cross-restart settings preservation', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.shutdown().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function bootIsolatedServer(opts: {
    dataDir: string;
    workspaceDir: string;
    fetchImpl: typeof fetch;
    capturedTurns: CapturedTurn[];
  }): Promise<{ srv: OsmatServerHandle; url: string }> {
    const srv = createOsmatServer({
      port: 0,
      dataDir: opts.dataDir,
      workspaceDir: opts.workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: opts.fetchImpl,
      streamTurnOverride: createNonMagpieStreamOverride(opts.capturedTurns),
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  async function seedNonMagpieSettings(baseUrl: string): Promise<void> {
    const res = await fetch(`${baseUrl}/v1/product/settings`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        startInstruction: START_INSTRUCTION,
        modelProfiles: [
          {
            id: 'prof_openai_direct',
            name: 'OpenAI Direct',
            presetId: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: OPENAI_PROFILE_API_KEY,
            defaultModelId: NON_MAGPIE_MODEL_ID,
          },
        ],
        activeModelProfileId: 'prof_openai_direct',
      }),
    });
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    assertNoPlaintextSecrets(bodyText);
  }

  it('locks Phase 1-4 lifecycle: cold startup -> enable :3425 & reject :3430 -> disable & non-Magpie continuity -> cross-restart preservation', async () => {
    const dataDir = makeTempDir('osmat-o4-data-');
    const workspaceDir = makeTempDir('osmat-o4-ws-');
    const upstreamCalls: UpstreamCall[] = [];
    const capturedTurns: CapturedTurn[] = [];
    const mockFetch = createReadOnlyMagpieFixture(upstreamCalls);

    const { srv: srv1, url: url1 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    await seedNonMagpieSettings(url1);

    // Phase 1: No-plugin cold startup (not_installed -> 404, then installed_disabled -> 403)
    const uninstalledCfgRes = await fetch(`${url1}/v1/plugins/magpie/config`);
    expect(uninstalledCfgRes.status).toBe(404);
    const uninstalledCfgJson = (await uninstalledCfgRes.json()) as { ok: boolean; code: string };
    expect(uninstalledCfgJson).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_NOT_INSTALLED' });
    expect(upstreamCalls).toEqual([]);

    const installRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(installRes.status).toBe(200);

    const coldCfgRes = await fetch(`${url1}/v1/plugins/magpie/config`);
    expect(coldCfgRes.status).toBe(200);
    const coldCfgJson = (await coldCfgRes.json()) as { ok: boolean; config: PublicMagpiePluginConfig };
    expect(coldCfgJson.ok).toBe(true);
    expect(coldCfgJson.config.enabled).toBe(false);

    const coldDashRes = await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`);
    expect(coldDashRes.status).toBe(403);
    const coldDashJson = (await coldDashRes.json()) as { ok: boolean; code: string; enabled: boolean };
    expect(coldDashJson).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_DISABLED', enabled: false });

    const coldModelsRes = await fetch(`${url1}/v1/plugins/magpie/models`);
    expect(coldModelsRes.status).toBe(403);
    const coldModelsJson = (await coldModelsRes.json()) as { ok: boolean; code: string; enabled: boolean };
    expect(coldModelsJson).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_DISABLED', enabled: false });
    expect(upstreamCalls).toEqual([]);

    const coldRunRes = await fetch(`${url1}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'hello without magpie', modelId: NON_MAGPIE_MODEL_ID }),
    });
    expect(coldRunRes.status).toBe(200);
    const coldSse = await coldRunRes.text();
    expect(coldSse).toContain(`DIRECT_NON_MAGPIE_OK:${NON_MAGPIE_MODEL_ID}`);
    expect(capturedTurns).toHaveLength(1);
    expect(capturedTurns[0]!.toolNames).not.toContain('magpie_mcp');
    expect(capturedTurns[0]!.extraHeaders?.['X-Magpie-Account']).toBeUndefined();

    // Phase 2: Enable & read-only :3425 cloud data + reject :3430 writes
    const enableRes = await fetch(`${url1}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: MAGPIE_FIXTURE_URL,
        apiKey: MAGPIE_API_KEY,
        cfClientId: MAGPIE_CF_CLIENT_ID,
        cfClientSecret: MAGPIE_CF_CLIENT_SECRET,
        pinnedAccount: 'acct-readonly-1',
        enabledMcpServers: ['web-search'],
      }),
    });
    expect(enableRes.status).toBe(200);
    const enableBodyText = await enableRes.text();
    assertNoPlaintextSecrets(enableBodyText);
    const enableJson = JSON.parse(enableBodyText) as { ok: boolean; config: PublicMagpiePluginConfig };
    expect(enableJson.ok).toBe(true);
    expect(enableJson.config).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_FIXTURE_URL,
      effectiveBaseUrl: MAGPIE_FIXTURE_URL,
      hasApiKey: true,
      cfClientId: MAGPIE_CF_CLIENT_ID,
      hasCfSecret: true,
      pinnedAccount: 'acct-readonly-1',
      enabledMcpServers: ['web-search'],
    });
    expect(enableJson.config.apiKeyMasked).toMatch(/^mp-o.*9876$/);

    upstreamCalls.length = 0;
    const dashRes = await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`);
    expect(dashRes.status).toBe(200);
    const dashJson = (await dashRes.json()) as {
      ok: boolean;
      enabled: boolean;
      heldKeyMode: boolean;
      hello?: { version?: string };
      quotas?: { cards: Array<{ id: string; remainingPct?: number; remaining_pct?: number }> };
      mcpServers?: Array<{ name: string }>;
    };
    expect(dashJson.ok).toBe(true);
    expect(dashJson.enabled).toBe(true);
    expect(dashJson.heldKeyMode).toBe(false);
    expect(dashJson.hello?.version).toBe('0.1.5568');
    expect(dashJson.quotas?.cards).toHaveLength(1);
    expect(dashJson.mcpServers?.some((s) => s.name === 'web-search')).toBe(true);
    const magpieCalls = upstreamCalls.filter((c) => !c.url.startsWith('https://api.openai.com'));
    expect(magpieCalls.length).toBeGreaterThan(0);
    expect(magpieCalls.every((c) => c.url.startsWith(MAGPIE_FIXTURE_URL))).toBe(true);
    expect(magpieCalls.every((c) => c.auth === `Bearer ${MAGPIE_API_KEY}`)).toBe(true);
    expect(magpieCalls.every((c) => c.cfId === MAGPIE_CF_CLIENT_ID && c.cfSecret === MAGPIE_CF_CLIENT_SECRET)).toBe(true);

    const modelsRes = await fetch(`${url1}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      ok: boolean;
      count: number;
      models: Array<{ id: string }>;
    };
    expect(modelsJson.ok).toBe(true);
    expect(modelsJson.count).toBe(2);
    expect(modelsJson.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5']);

    // `:3430` control-plane write must be rejected with HTTP 400 and zero outbound traffic
    upstreamCalls.length = 0;
    const reject3430Res = await fetch(`${url1}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: false,
        baseUrl: MAGPIE_CONTROL_URL,
      }),
    });
    expect(reject3430Res.status).toBe(400);
    const reject3430Json = (await reject3430Res.json()) as { ok: boolean; code: string };
    expect(reject3430Json).toMatchObject({ ok: false, code: 'MAGPIE_CONTROL_PORT_FORBIDDEN' });
    expect(upstreamCalls).toEqual([]);

    // Phase 3: Disable & non-Magpie continuity
    const disableRes = await fetch(`${url1}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const disableJson = (await disableRes.json()) as { ok: boolean; config: PublicMagpiePluginConfig };
    expect(disableJson.config.enabled).toBe(false);

    upstreamCalls.length = 0;
    const disabledDashRes = await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`);
    expect(disabledDashRes.status).toBe(403);
    expect(upstreamCalls).toEqual([]);

    const disabledModelsRes = await fetch(`${url1}/v1/plugins/magpie/models`);
    expect(disabledModelsRes.status).toBe(403);
    expect(upstreamCalls).toEqual([]);

    capturedTurns.length = 0;
    const nonMagpieRunRes = await fetch(`${url1}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'continue on direct openai', modelId: NON_MAGPIE_MODEL_ID }),
    });
    expect(nonMagpieRunRes.status).toBe(200);
    const nonMagpieSse = await nonMagpieRunRes.text();
    expect(nonMagpieSse).toContain(`DIRECT_NON_MAGPIE_OK:${NON_MAGPIE_MODEL_ID}`);
    expect(capturedTurns).toHaveLength(1);
    expect(capturedTurns[0]!.toolNames).not.toContain('magpie_mcp');
    expect(capturedTurns[0]!.extraHeaders?.['X-Magpie-Account']).toBeUndefined();

    // Phase 4: Cross-restart upgrade preservation on exact same dataDir & workspaceDir
    await srv1.productStore.flush();
    await srv1.shutdown();
    servers.pop();

    const pluginFile = join(dataDir, 'magpie-plugin.json');
    expect(existsSync(pluginFile)).toBe(true);
    const rawDiskPlugin = JSON.parse(readFileSync(pluginFile, 'utf8')) as {
      enabled: boolean;
      baseUrl: string;
      enabledMcpServers: string[];
    };
    expect(rawDiskPlugin.enabled).toBe(false);
    expect(rawDiskPlugin.baseUrl).toBe(MAGPIE_FIXTURE_URL);
    expect(rawDiskPlugin.enabledMcpServers).toEqual(['web-search']);

    const { url: url2 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    const settingsAfterRestartRes = await fetch(`${url2}/v1/product/settings`);
    expect(settingsAfterRestartRes.status).toBe(200);
    const settingsAfterRestartText = await settingsAfterRestartRes.text();
    assertNoPlaintextSecrets(settingsAfterRestartText);
    const settingsAfterRestart = (JSON.parse(settingsAfterRestartText) as {
      ok: boolean;
      settings: PublicProductSettings;
    }).settings;
    expect(settingsAfterRestart.startInstruction).toBe(START_INSTRUCTION);
    expect(settingsAfterRestart.activeModelProfileId).toBe('prof_openai_direct');
    expect(settingsAfterRestart.modelProfiles).toHaveLength(1);
    expect(settingsAfterRestart.modelProfiles[0]).toMatchObject({
      id: 'prof_openai_direct',
      name: 'OpenAI Direct',
      presetId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      defaultModelId: NON_MAGPIE_MODEL_ID,
      hasApiKey: true,
    });

    const pluginAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/config`);
    expect(pluginAfterRestartRes.status).toBe(200);
    const pluginAfterRestartText = await pluginAfterRestartRes.text();
    assertNoPlaintextSecrets(pluginAfterRestartText);
    const pluginAfterRestart = (JSON.parse(pluginAfterRestartText) as {
      ok: boolean;
      config: PublicMagpiePluginConfig;
    }).config;
    expect(pluginAfterRestart).toMatchObject({
      enabled: false,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_FIXTURE_URL,
      effectiveBaseUrl: MAGPIE_FIXTURE_URL,
      hasApiKey: true,
      cfClientId: MAGPIE_CF_CLIENT_ID,
      hasCfSecret: true,
      pinnedAccount: 'acct-readonly-1',
      enabledMcpServers: ['web-search'],
    });
    expect(pluginAfterRestart.apiKeyMasked).toMatch(/^mp-o.*9876$/);

    // Disabled state remains enforced after restart with zero outbound traffic
    upstreamCalls.length = 0;
    const postRestartDashRes = await fetch(`${url2}/v1/plugins/magpie/dashboard?window=24h`);
    expect(postRestartDashRes.status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });

  it('preserves enabled Magpie plugin state and masked credentials across server restart', async () => {
    const dataDir = makeTempDir('osmat-o4-enabled-data-');
    const workspaceDir = makeTempDir('osmat-o4-enabled-ws-');
    const upstreamCalls: UpstreamCall[] = [];
    const capturedTurns: CapturedTurn[] = [];
    const mockFetch = createReadOnlyMagpieFixture(upstreamCalls);

    const { srv: srv1, url: url1 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    await seedNonMagpieSettings(url1);

    const installRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(installRes.status).toBe(200);

    const enableRes = await fetch(`${url1}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: MAGPIE_FIXTURE_URL,
        apiKey: MAGPIE_API_KEY,
        cfClientId: MAGPIE_CF_CLIENT_ID,
        cfClientSecret: MAGPIE_CF_CLIENT_SECRET,
        pinnedAccount: 'acct-persist-enabled',
        enabledMcpServers: ['docs'],
      }),
    });
    expect(enableRes.status).toBe(200);

    await srv1.productStore.flush();
    await srv1.shutdown();
    servers.pop();

    const { url: url2 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    const cfgRes = await fetch(`${url2}/v1/plugins/magpie/config`);
    expect(cfgRes.status).toBe(200);
    const cfgText = await cfgRes.text();
    assertNoPlaintextSecrets(cfgText);
    const cfg = (JSON.parse(cfgText) as { ok: boolean; config: PublicMagpiePluginConfig }).config;
    expect(cfg).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_FIXTURE_URL,
      hasApiKey: true,
      cfClientId: MAGPIE_CF_CLIENT_ID,
      hasCfSecret: true,
      pinnedAccount: 'acct-persist-enabled',
      enabledMcpServers: ['docs'],
    });
    expect(cfg.apiKeyMasked).toMatch(/^mp-o.*9876$/);

    // Persisted enabled state + stored credentials work immediately after restart
    upstreamCalls.length = 0;
    const dashRes = await fetch(`${url2}/v1/plugins/magpie/dashboard?window=24h`);
    expect(dashRes.status).toBe(200);
    const dashJson = (await dashRes.json()) as { ok: boolean; enabled: boolean; hello?: { version?: string } };
    expect(dashJson.ok).toBe(true);
    expect(dashJson.enabled).toBe(true);
    expect(dashJson.hello?.version).toBe('0.1.5568');
    expect(upstreamCalls.length).toBeGreaterThan(0);
    expect(upstreamCalls.every((c) => c.auth === `Bearer ${MAGPIE_API_KEY}`)).toBe(true);
  });
});
