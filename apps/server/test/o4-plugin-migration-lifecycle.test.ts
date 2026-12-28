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
 * - Phase 5: Cross-restart uninstall continuity (`POST /v1/plugins/magpie/lifecycle/uninstall`
 *   deletes `magpie-plugin.json`, enforces 404 + zero outbound traffic across restart, preserves
 *   `productStore` profiles/instructions, and keeps direct non-Magpie `/v1/runs/stream` working).
 * - Phase 6: Cross-restart explicit legacy migration (`POST /v1/plugins/magpie/lifecycle/migrate`
 *   from seeded `magpie-plugin.json` preserves `migratedFromLegacy: true`, masked credentials, and
 *   same-origin read-only `:3425` `/v1/plugins/magpie/models` access across restart).
 *
 * Note: Merged O1 install/migrate/uninstall lifecycle contracts are locked here; external dynamic
 * plugin packaging remains pending upstream sync.
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import type { PublicProductSettings } from '../src/product-settings-helpers.js';
import {
  assertNoPlaintextSecrets,
  createNonMagpieStreamOverride,
  createReadOnlyMagpieFixture,
  filterMagpieCalls,
  JSON_HEADERS,
  MAGPIE_API_KEY,
  MAGPIE_CF_CLIENT_ID,
  MAGPIE_CF_CLIENT_SECRET,
  MAGPIE_CONTROL_URL,
  MAGPIE_FIXTURE_URL,
  NON_MAGPIE_MODEL_ID,
  OPENAI_PROFILE_API_KEY,
  START_INSTRUCTION,
  type CapturedTurn,
  type MagpieLifecycleSnapshot,
  type UpstreamCall,
} from './o4-plugin-migration-helpers.js';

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

  async function assertNonMagpieSettingsPreserved(baseUrl: string): Promise<void> {
    const res = await fetch(`${baseUrl}/v1/product/settings`);
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    assertNoPlaintextSecrets(bodyText);
    const settings = (JSON.parse(bodyText) as {
      ok: boolean;
      settings: PublicProductSettings;
    }).settings;
    expect(settings.startInstruction).toBe(START_INSTRUCTION);
    expect(settings.activeModelProfileId).toBe('prof_openai_direct');
    expect(settings.modelProfiles).toHaveLength(1);
    expect(settings.modelProfiles[0]).toMatchObject({
      id: 'prof_openai_direct',
      name: 'OpenAI Direct',
      presetId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      defaultModelId: NON_MAGPIE_MODEL_ID,
      hasApiKey: true,
    });
  }

  async function assertDirectNonMagpieRun(
    baseUrl: string,
    prompt: string,
    capturedTurns: CapturedTurn[],
  ): Promise<void> {
    capturedTurns.length = 0;
    const runRes = await fetch(`${baseUrl}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt, modelId: NON_MAGPIE_MODEL_ID }),
    });
    expect(runRes.status).toBe(200);
    const sse = await runRes.text();
    assertNoPlaintextSecrets(sse);
    expect(sse).toContain(`DIRECT_NON_MAGPIE_OK:${NON_MAGPIE_MODEL_ID}`);
    expect(capturedTurns).toHaveLength(1);
    expect(capturedTurns[0]!.toolNames).not.toContain('magpie_mcp');
    expect(capturedTurns[0]!.extraHeaders?.['X-Magpie-Account']).toBeUndefined();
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

  it('persists Magpie uninstall across server restart without resurrecting config or disrupting non-Magpie runs', async () => {
    const dataDir = makeTempDir('osmat-o4-uninstall-data-');
    const workspaceDir = makeTempDir('osmat-o4-uninstall-ws-');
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
        pinnedAccount: 'acct-uninstall-check',
        enabledMcpServers: ['web-search'],
      }),
    });
    expect(enableRes.status).toBe(200);
    assertNoPlaintextSecrets(await enableRes.text());

    const pluginFile = join(dataDir, 'magpie-plugin.json');
    expect(existsSync(pluginFile)).toBe(true);

    const uninstallRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle/uninstall`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(uninstallRes.status).toBe(200);
    const uninstallText = await uninstallRes.text();
    assertNoPlaintextSecrets(uninstallText);
    const uninstallJson = JSON.parse(uninstallText) as {
      ok: boolean;
      lifecycle: MagpieLifecycleSnapshot;
    };
    expect(uninstallJson.ok).toBe(true);
    expect(uninstallJson.lifecycle).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      hasLegacyConfig: false,
      migratedFromLegacy: false,
    });
    expect(existsSync(pluginFile)).toBe(false);

    upstreamCalls.length = 0;
    const postUninstallCfgRes = await fetch(`${url1}/v1/plugins/magpie/config`);
    expect(postUninstallCfgRes.status).toBe(404);
    const postUninstallCfgText = await postUninstallCfgRes.text();
    assertNoPlaintextSecrets(postUninstallCfgText);
    expect(JSON.parse(postUninstallCfgText)).toMatchObject({
      ok: false,
      code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
    });
    expect(upstreamCalls).toEqual([]);

    await assertDirectNonMagpieRun(url1, 'run after uninstall before restart', capturedTurns);
    expect(filterMagpieCalls(upstreamCalls)).toEqual([]);

    await srv1.productStore.flush();
    await srv1.shutdown();
    servers.pop();

    const { url: url2 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    upstreamCalls.length = 0;
    const lifecycleAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/lifecycle`);
    expect(lifecycleAfterRestartRes.status).toBe(200);
    const lifecycleAfterRestartText = await lifecycleAfterRestartRes.text();
    assertNoPlaintextSecrets(lifecycleAfterRestartText);
    const lifecycleAfterRestart = (JSON.parse(lifecycleAfterRestartText) as {
      ok: boolean;
      lifecycle: MagpieLifecycleSnapshot;
    }).lifecycle;
    expect(lifecycleAfterRestart).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      hasLegacyConfig: false,
      migratedFromLegacy: false,
    });
    expect(existsSync(pluginFile)).toBe(false);

    const cfgAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/config`);
    expect(cfgAfterRestartRes.status).toBe(404);
    expect(await cfgAfterRestartRes.json()).toMatchObject({
      ok: false,
      code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
    });

    await assertNonMagpieSettingsPreserved(url2);
    await assertDirectNonMagpieRun(url2, 'run after uninstall and restart', capturedTurns);
    expect(filterMagpieCalls(upstreamCalls)).toEqual([]);
  });

  it('persists explicit legacy magpie-plugin.json migration and read-only :3425 credentials across server restart', async () => {
    const dataDir = makeTempDir('osmat-o4-migrate-data-');
    const workspaceDir = makeTempDir('osmat-o4-migrate-ws-');
    const upstreamCalls: UpstreamCall[] = [];
    const capturedTurns: CapturedTurn[] = [];
    const mockFetch = createReadOnlyMagpieFixture(upstreamCalls);

    writeFileSync(
      join(dataDir, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: MAGPIE_FIXTURE_URL,
        apiKey: MAGPIE_API_KEY,
        cfClientId: MAGPIE_CF_CLIENT_ID,
        cfClientSecret: MAGPIE_CF_CLIENT_SECRET,
        pinnedAccount: 'acct-legacy-migrate',
        enabledMcpServers: ['docs'],
      }),
      'utf8',
    );

    const { srv: srv1, url: url1 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    await seedNonMagpieSettings(url1);

    // Cold boot must not auto-load legacy config or make outbound calls
    const coldLifecycleRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle`);
    expect(coldLifecycleRes.status).toBe(200);
    const coldLifecycleText = await coldLifecycleRes.text();
    assertNoPlaintextSecrets(coldLifecycleText);
    expect((JSON.parse(coldLifecycleText) as { lifecycle: Record<string, unknown> }).lifecycle).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      hasLegacyConfig: true,
      migratedFromLegacy: false,
    });

    const coldCfgRes = await fetch(`${url1}/v1/plugins/magpie/config`);
    expect(coldCfgRes.status).toBe(404);
    expect(await coldCfgRes.json()).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_NOT_INSTALLED' });
    expect(upstreamCalls).toEqual([]);

    // Explicit legacy migration activates the plugin and masks credentials
    const migrateRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(migrateRes.status).toBe(200);
    const migrateText = await migrateRes.text();
    assertNoPlaintextSecrets(migrateText);
    const migrateJson = JSON.parse(migrateText) as {
      ok: boolean;
      lifecycle: { state: string; installed: boolean; enabled: boolean; migratedFromLegacy: boolean; storeInitialized: boolean };
      config: PublicMagpiePluginConfig;
    };
    expect(migrateJson.ok).toBe(true);
    expect(migrateJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      migratedFromLegacy: true,
      storeInitialized: true,
    });
    expect(migrateJson.config).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_FIXTURE_URL,
      hasApiKey: true,
      cfClientId: MAGPIE_CF_CLIENT_ID,
      hasCfSecret: true,
      pinnedAccount: 'acct-legacy-migrate',
      enabledMcpServers: ['docs'],
    });
    expect(migrateJson.config.apiKeyMasked).toMatch(/^mp-o.*9876$/);

    await srv1.productStore.flush();
    await srv1.shutdown();
    servers.pop();

    const { url: url2 } = await bootIsolatedServer({
      dataDir,
      workspaceDir,
      fetchImpl: mockFetch,
      capturedTurns,
    });

    const lifecycleAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/lifecycle`);
    expect(lifecycleAfterRestartRes.status).toBe(200);
    const lifecycleAfterRestartText = await lifecycleAfterRestartRes.text();
    assertNoPlaintextSecrets(lifecycleAfterRestartText);
    expect((JSON.parse(lifecycleAfterRestartText) as { lifecycle: Record<string, unknown> }).lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      migratedFromLegacy: true,
    });

    const cfgAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/config`);
    expect(cfgAfterRestartRes.status).toBe(200);
    const cfgAfterRestartText = await cfgAfterRestartRes.text();
    assertNoPlaintextSecrets(cfgAfterRestartText);
    const cfgAfterRestart = (JSON.parse(cfgAfterRestartText) as { ok: boolean; config: PublicMagpiePluginConfig }).config;
    expect(cfgAfterRestart).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_FIXTURE_URL,
      effectiveBaseUrl: MAGPIE_FIXTURE_URL,
      hasApiKey: true,
      cfClientId: MAGPIE_CF_CLIENT_ID,
      hasCfSecret: true,
      pinnedAccount: 'acct-legacy-migrate',
      enabledMcpServers: ['docs'],
    });
    expect(cfgAfterRestart.apiKeyMasked).toMatch(/^mp-o.*9876$/);

    await assertNonMagpieSettingsPreserved(url2);

    // Same-origin read-only :3425 /v1/plugins/magpie/models works immediately after restart
    upstreamCalls.length = 0;
    const modelsAfterRestartRes = await fetch(`${url2}/v1/plugins/magpie/models`);
    expect(modelsAfterRestartRes.status).toBe(200);
    const modelsAfterRestartText = await modelsAfterRestartRes.text();
    assertNoPlaintextSecrets(modelsAfterRestartText);
    const modelsAfterRestart = JSON.parse(modelsAfterRestartText) as {
      ok: boolean;
      count: number;
      models: Array<{ id: string }>;
    };
    expect(modelsAfterRestart.ok).toBe(true);
    expect(modelsAfterRestart.count).toBe(2);
    expect(modelsAfterRestart.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5']);
    expect(upstreamCalls).toEqual([
      {
        url: `${MAGPIE_FIXTURE_URL}/v1/models`,
        method: 'GET',
        auth: `Bearer ${MAGPIE_API_KEY}`,
        cfId: MAGPIE_CF_CLIENT_ID,
        cfSecret: MAGPIE_CF_CLIENT_SECRET,
      },
    ]);
  });
});
