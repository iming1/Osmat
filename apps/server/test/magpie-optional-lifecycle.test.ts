/**
 * Isolated integration tests for the optional Magpie plugin lifecycle host.
 * Covers all 5 optional-loading lifecycle invariants:
 * 1. Uninstalled zero-init (no MagpiePluginStore, 404 on /v1/plugins/magpie/*, 0 outbound calls)
 * 2. Generic model endpoints and local Agent execution without Magpie installed
 * 3. Opt-in legacy magpie-plugin.json migration (0 auto-loads on cold boot, preserves origin-bound creds)
 * 4. Disable isolation (403 on proxy & implicit /probe, cache invalidation, magpie_mcp removed, 0 outbound calls)
 * 5. Uninstall teardown and in-process reinstall
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE, getDefaultPluginManifests } from '@osmat/plugins';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server optional Magpie plugin lifecycle invariants', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('1. boots uninstalled with zero MagpiePluginStore init, disabled capabilities, 404 plugin routes, and 0 outbound calls', async () => {
    const dataDir = makeDir('osmat-mp-opt1-data-');
    const wsDir = makeDir('osmat-mp-opt1-ws-');
    const outboundRequests: string[] = [];

    const stubFetch: typeof fetch = (async (input) => {
      outboundRequests.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    expect(DEFAULT_DIY_PROFILE.enabledPlugins).not.toContain('magpie');
    expect(getDefaultPluginManifests().find((p) => p.id === 'magpie')?.enabled).toBe(false);

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.com:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);

    const { url } = await srv.start(0, '127.0.0.1');

    // Lifecycle status reports not_installed and storeInitialized=false
    const statusRes = await fetch(`${url}/v1/plugins/magpie/lifecycle`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      lifecycle: { state: string; installed: boolean; enabled: boolean; storeInitialized: boolean; hasLegacyConfig: boolean };
    };
    expect(statusJson.lifecycle).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      hasLegacyConfig: false,
    });

    // Capabilities reports magpie disabled
    const capRes = await fetch(`${url}/v1/capabilities`);
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as {
      plugins: Array<{ id: string; enabled: boolean; status: string }>;
      magpieLifecycle: { state: string };
    };
    const magpieManifest = capJson.plugins.find((p) => p.id === 'magpie');
    expect(magpieManifest?.enabled).toBe(false);
    expect(magpieManifest?.status).toBe('disabled');
    expect(capJson.magpieLifecycle.state).toBe('not_installed');

    // Plugin routes return HTTP 404 with MAGPIE_PLUGIN_NOT_INSTALLED
    for (const [method, path, body] of [
      ['GET', '/v1/plugins/magpie/config', undefined],
      ['PATCH', '/v1/plugins/magpie/config', JSON.stringify({ enabled: true })],
      ['POST', '/v1/plugins/magpie/probe', '{}'],
      ['GET', '/v1/plugins/magpie/dashboard', undefined],
    ] as const) {
      const res = await fetch(`${url}${path}`, {
        method,
        ...(body ? { headers: JSON_HEADERS, body } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
      const json = (await res.json()) as { ok: boolean; code: string };
      expect(json.ok).toBe(false);
      expect(json.code).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');
    }

    // /v1/product/bootstrap and /v1/magpie/discover make 0 outbound requests when uninstalled
    const bootRes = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { magpieConnected: boolean; models: unknown[] };
    expect(bootJson.magpieConnected).toBe(false);
    expect(bootJson.models).toEqual([]);

    const discRes = await fetch(`${url}/v1/magpie/discover`);
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { connected: boolean; models: unknown[] };
    expect(discJson.connected).toBe(false);
    expect(discJson.models).toEqual([]);

    expect(outboundRequests).toEqual([]);
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);
  });

  it('2. supports generic model endpoints and local Agent execution cleanly while Magpie is uninstalled', async () => {
    const dataDir = makeDir('osmat-mp-opt2-data-');
    const wsDir = makeDir('osmat-mp-opt2-ws-');
    const seenDiscoveryRequests: Array<{ url: string; headers: Headers }> = [];
    let seenExtraHeaders: Record<string, string> | undefined;
    let seenToolNames: string[] = [];

    const stubFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      seenDiscoveryRequests.push({ url: u, headers: new Headers(init?.headers) });
      if (u === 'https://generic-llm.example.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'openai/gpt-5-mini', owned_by: 'openai' }] }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.com:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
      streamTurnOverride: async (req) => {
        seenExtraHeaders = req.extraHeaders;
        seenToolNames = req.tools.map((t) => t.name);
        return {
          ok: true,
          protocolUsed: 'openai-completions',
          stopReason: 'end_turn',
          text: 'generic-agent-reply-ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 5,
          usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Configure generic upstream endpoint
    const settingsRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: 'https://generic-llm.example.com/v1',
        upstreamApiKey: 'sk-generic-1234',
        defaultModelId: 'openai/gpt-5-mini',
      }),
    });
    expect(settingsRes.status).toBe(200);

    // Bootstrap discovers from user-configured generic endpoint (not stub magpieUrl)
    const bootRes = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { magpieConnected: boolean; models: Array<{ id: string }> };
    expect(bootJson.magpieConnected).toBe(true);
    expect(bootJson.models.map((m) => m.id)).toEqual(['openai/gpt-5-mini']);
    expect(seenDiscoveryRequests.every((r) => r.url.startsWith('https://generic-llm.example.com/'))).toBe(true);
    expect(seenDiscoveryRequests.every((r) => !r.headers.get('x-magpie-account') && !r.headers.get('cf-access-client-id'))).toBe(true);

    // Local Agent turn succeeds without Magpie headers or magpie_mcp tools
    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'generic-local-agent',
        prompt: 'Say hello from local agent',
        modelId: 'openai/gpt-5-mini',
        disableApprovals: true,
      }),
    });
    expect(runRes.status).toBe(200);
    const sseText = await runRes.text();
    expect(sseText).toContain('event: run_done');
    expect(sseText).not.toContain('run_error');
    const sessRes = await fetch(`${url}/v1/sessions/generic-local-agent`);
    expect(sessRes.status).toBe(200);
    expect(await sessRes.text()).toContain('generic-agent-reply-ok');
    expect(seenExtraHeaders).toBeUndefined();
    expect(seenToolNames).not.toContain('magpie_mcp');
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);
  });

  it('3. ignores legacy magpie-plugin.json on cold boot and migrates explicitly while preserving origin-bound credentials', async () => {
    const dataDir = makeDir('osmat-mp-opt3-data-');
    const wsDir = makeDir('osmat-mp-opt3-ws-');
    const emptyDataDir = makeDir('osmat-mp-opt3-empty-');
    const seenHeaders: Array<{ url: string; auth: string | null; cfId: string | null; cfSec: string | null }> = [];

    writeFileSync(
      join(dataDir, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://legacy-magpie.example.com',
        apiKey: 'mp-legacy-secret-9999',
        cfClientId: 'cf-legacy-id',
        cfClientSecret: 'cf-legacy-secret',
        pinnedAccount: 'acct-legacy',
        enabledMcpServers: ['docs'],
      }),
      'utf8',
    );

    const stubFetch: typeof fetch = (async (input, init) => {
      const hdrs = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: hdrs.get('Authorization'),
        cfId: hdrs.get('CF-Access-Client-Id'),
        cfSec: hdrs.get('CF-Access-Client-Secret'),
      });
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    // Empty dir migration returns 404 MAGPIE_LEGACY_CONFIG_NOT_FOUND
    const emptySrv = createOsmatServer({ port: 0, dataDir: emptyDataDir, workspaceDir: wsDir, autoStartRunner: false, skipAdbProbe: true });
    servers.push(emptySrv);
    const { url: emptyUrl } = await emptySrv.start(0, '127.0.0.1');
    const missingMigrate = await fetch(`${emptyUrl}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(missingMigrate.status).toBe(404);
    expect(((await missingMigrate.json()) as { code: string }).code).toBe('MAGPIE_LEGACY_CONFIG_NOT_FOUND');

    // Legacy dir cold boot must NOT auto-load magpie-plugin.json
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.com:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);

    const { url } = await srv.start(0, '127.0.0.1');
    expect((await fetch(`${url}/v1/plugins/magpie/config`)).status).toBe(404);
    expect(seenHeaders).toEqual([]);

    const preStatus = (await (await fetch(`${url}/v1/plugins/magpie/lifecycle`)).json()) as {
      lifecycle: { state: string; hasLegacyConfig: boolean; storeInitialized: boolean };
    };
    expect(preStatus.lifecycle).toMatchObject({
      state: 'not_installed',
      hasLegacyConfig: true,
      storeInitialized: false,
    });

    // Explicit migration loads legacy config, preserves origin-bound credentials, and activates lifecycle
    const migrateRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(migrateRes.status).toBe(200);
    const migrateText = await migrateRes.text();
    expect(migrateText).not.toContain('mp-legacy-secret-9999');
    expect(migrateText).not.toContain('cf-legacy-secret');
    const migrateJson = JSON.parse(migrateText) as {
      ok: boolean;
      lifecycle: { state: string; migratedFromLegacy: boolean; storeInitialized: boolean };
      config: { enabled: boolean; baseUrl: string; hasApiKey: boolean; hasCfSecret: boolean; enabledMcpServers: string[] };
    };
    expect(migrateJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      migratedFromLegacy: true,
      storeInitialized: true,
    });
    expect(migrateJson.config).toMatchObject({
      enabled: true,
      baseUrl: 'https://legacy-magpie.example.com',
      hasApiKey: true,
      hasCfSecret: true,
      enabledMcpServers: ['docs'],
    });

    // Same-origin call uses preserved credentials
    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    expect(seenHeaders.at(-1)).toEqual({
      url: 'https://legacy-magpie.example.com/v1/models',
      auth: 'Bearer mp-legacy-secret-9999',
      cfId: 'cf-legacy-id',
      cfSec: 'cf-legacy-secret',
    });

    // Changing origin wipes migrated credentials
    const switchOriginRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://other-magpie.example.com' }),
    });
    expect(switchOriginRes.status).toBe(200);
    const switchJson = (await switchOriginRes.json()) as { config: { hasApiKey: boolean; hasCfSecret: boolean } };
    expect(switchJson.config.hasApiKey).toBe(false);
    expect(switchJson.config.hasCfSecret).toBe(false);
  });

  it('4. isolates disabled Magpie plugins: blocks proxy & implicit probe, removes magpie_mcp, clears caches, and makes 0 outbound calls', async () => {
    const dataDir = makeDir('osmat-mp-opt4-data-');
    const wsDir = makeDir('osmat-mp-opt4-ws-');
    const outboundRequests: string[] = [];

    const stubFetch: typeof fetch = (async (input) => {
      const u = String(input);
      outboundRequests.push(u);
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.3.0' }), { status: 200, headers: JSON_HEADERS });
      }
      if (u.endsWith('/v1/magpie/quotas/cards')) {
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: 'Active' }] }), { status: 200, headers: JSON_HEADERS });
      }
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.com:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Install and enable with MCP server
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: true, enabledMcpServers: ['docs'] }),
    });

    // Warm dashboard, discovery, and prompt caches
    expect((await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).status).toBe(200);
    expect((await fetch(`${url}/v1/magpie/discover?cached=1`)).status).toBe(200);

    const sessionRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: 'Disable Test', workspacePath: wsDir }),
    });
    const { session } = (await sessionRes.json()) as { session: { sessionId: string } };
    const compilePrompt = async () => {
      const res = await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId: session.sessionId, workspacePath: wsDir }),
      });
      return (await res.json()) as { ok: boolean; fromCache: boolean; prompt: { registeredTools?: Array<{ name: string }> } };
    };
    const p1 = await compilePrompt();
    expect(p1.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(true);
    const p2 = await compilePrompt();
    expect(p2.fromCache).toBe(true);

    // Disable via lifecycle endpoint
    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(disableRes.status).toBe(200);
    const disableJson = (await disableRes.json()) as { lifecycle: { state: string; enabled: boolean } };
    expect(disableJson.lifecycle).toMatchObject({ state: 'installed_disabled', enabled: false });

    // Zero outbound requests after disable
    outboundRequests.length = 0;

    for (const [method, path, body] of [
      ['GET', '/v1/plugins/magpie/dashboard?window=24h', undefined],
      ['GET', '/v1/plugins/magpie/models', undefined],
      ['POST', '/v1/plugins/magpie/mcp/call', JSON.stringify({ server: 'docs', tool: 'search', arguments: {} })],
      ['POST', '/v1/plugins/magpie/probe', '{}'],
    ] as const) {
      const res = await fetch(`${url}${path}`, {
        method,
        ...(body ? { headers: JSON_HEADERS, body } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      const json = (await res.json()) as { code: string };
      expect(json.code).toBe('MAGPIE_PLUGIN_DISABLED');
    }

    // Bootstrap & discover must not probe fallback magpieUrl while disabled
    const bootDisabled = (await (await fetch(`${url}/v1/product/bootstrap?refresh=1`)).json()) as { magpieConnected: boolean };
    expect(bootDisabled.magpieConnected).toBe(false);
    const discDisabled = (await (await fetch(`${url}/v1/magpie/discover`)).json()) as { connected: boolean };
    expect(discDisabled.connected).toBe(false);

    // Prompt cache was invalidated and magpie_mcp tool is gone
    const pAfterDisable = await compilePrompt();
    expect(pAfterDisable.fromCache).toBe(false);
    expect(pAfterDisable.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(false);

    expect(outboundRequests).toEqual([]);
  });

  it('5. uninstalls cleanly, tears down store reference, returns 404, and supports in-process reinstall', async () => {
    const dataDir = makeDir('osmat-mp-opt5-data-');
    const wsDir = makeDir('osmat-mp-opt5-ws-');

    const stubFetch: typeof fetch = (async (input) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.com:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Install & configure
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://custom-magpie.example.com',
        apiKey: 'mp-temp-secret-1234',
      }),
    });
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(true);
    expect(existsSync(join(dataDir, 'magpie-plugin.json'))).toBe(true);

    // Uninstall tears down active store reference and removes plugin config
    const uninstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(uninstallRes.status).toBe(200);
    const uninstallJson = (await uninstallRes.json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean; storeInitialized: boolean };
    };
    expect(uninstallJson.lifecycle).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
    });
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);
    expect(existsSync(join(dataDir, 'magpie-plugin.json'))).toBe(false);
    const persistedManifest = JSON.parse(readFileSync(join(dataDir, 'magpie-plugin-lifecycle.json'), 'utf8')) as {
      state: string;
    };
    expect(persistedManifest.state).toBe('not_installed');

    // Plugin routes and enable/disable return 404 after uninstall
    expect((await fetch(`${url}/v1/plugins/magpie/config`)).status).toBe(404);
    expect((await fetch(`${url}/v1/plugins/magpie/probe`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status).toBe(404);
    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/enable`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status).toBe(404);
    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status).toBe(404);

    // Reinstall in the same server process restores clean runtime mounting
    const reinstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(reinstallRes.status).toBe(200);
    const reinstallJson = (await reinstallRes.json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean; storeInitialized: boolean };
      config: { enabled: boolean; baseUrl: string; hasApiKey: boolean };
    };
    expect(reinstallJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      storeInitialized: true,
    });
    expect(reinstallJson.config).toMatchObject({
      enabled: true,
      baseUrl: '',
      hasApiKey: false,
    });
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(true);

    const capAfterReinstall = (await (await fetch(`${url}/v1/capabilities`)).json()) as {
      plugins: Array<{ id: string; enabled: boolean }>;
    };
    expect(capAfterReinstall.plugins.find((p) => p.id === 'magpie')?.enabled).toBe(true);

    const modelsAfterReinstall = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsAfterReinstall.status).toBe(200);
  });

  function startTwoChunkConfigPatch(
    srv: OsmatServerHandle,
    url: string,
    firstChunk: string,
  ): {
    receivedFirstChunk: Promise<void>;
    finish: (secondChunk: string) => Promise<{ status: number; body: Record<string, unknown> }>;
  } {
    const receivedFirstChunk = new Promise<void>((resolve) => {
      const onReq = (req: IncomingMessage) => {
        if (req.method === 'PATCH' && req.url === '/v1/plugins/magpie/config') {
          srv.off('request', onReq);
          setImmediate(() => resolve());
        }
      };
      srv.on('request', onReq);
    });

    const target = new URL('/v1/plugins/magpie/config', url);
    let resolveResponse!: (value: { status: number; body: Record<string, unknown> }) => void;
    let rejectResponse!: (err: unknown) => void;
    const responsePromise = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });

    const clientReq = httpRequest(
      target,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolveResponse({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
        res.on('error', rejectResponse);
      },
    );
    clientReq.on('error', rejectResponse);
    clientReq.write(firstChunk);

    return {
      receivedFirstChunk,
      finish: (secondChunk: string) => {
        clientReq.end(secondChunk);
        return responsePromise;
      },
    };
  }

  it('6. rejects in-flight PATCH /config after uninstall without resurrecting magpie-plugin.json', async () => {
    const dataDir = makeDir('osmat-mp-opt6-data-');
    const wsDir = makeDir('osmat-mp-opt6-ws-');
    const configPath = join(dataDir, 'magpie-plugin.json');

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);

    const inflight = startTwoChunkConfigPatch(srv, url, '{"pinnedAccount":');
    await inflight.receivedFirstChunk;

    const uninstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(uninstallRes.status).toBe(200);
    expect(existsSync(configPath)).toBe(false);

    const patchResult = await inflight.finish('"stale-marker-after-uninstall"}');
    expect(patchResult.status).toBe(404);
    expect(patchResult.body.ok).toBe(false);
    expect(patchResult.body.code).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    expect(existsSync(configPath)).toBe(false);

    // Reinstalling later must start clean without the stale marker
    const reinstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(reinstallRes.status).toBe(200);
    const reinstallJson = (await reinstallRes.json()) as { config: { pinnedAccount: string } };
    expect(reinstallJson.config.pinnedAccount).toBe('');
  });

  it('7. rejects in-flight PATCH /config with 409 after uninstall + reinstall without overwriting new config', async () => {
    const dataDir = makeDir('osmat-mp-opt7-data-');
    const wsDir = makeDir('osmat-mp-opt7-ws-');
    const configPath = join(dataDir, 'magpie-plugin.json');

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);

    const inflight = startTwoChunkConfigPatch(srv, url, '{"pinnedAccount":');
    await inflight.receivedFirstChunk;

    // Uninstall, reinstall, and write fresh config on a second connection
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(existsSync(configPath)).toBe(false);

    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);

    const freshPatchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-fresh.example.invalid/v1',
        pinnedAccount: 'fresh-reinstalled-account',
      }),
    });
    expect(freshPatchRes.status).toBe(200);

    // Completing the stale in-flight PATCH must fail with 409 and preserve fresh config
    const stalePatchResult = await inflight.finish('"stale-marker-before-reinstall"}');
    expect(stalePatchResult.status).toBe(409);
    expect(stalePatchResult.body.ok).toBe(false);
    expect(stalePatchResult.body.code).toBe('MAGPIE_PLUGIN_INSTANCE_STALE');

    const cfgAfter = (await (await fetch(`${url}/v1/plugins/magpie/config`)).json()) as {
      config: { pinnedAccount: string };
    };
    expect(cfgAfter.config.pinnedAccount).toBe('fresh-reinstalled-account');
    const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as { pinnedAccount?: string };
    expect(persisted.pinnedAccount).toBe('fresh-reinstalled-account');
  });

  it('does not seed settings.upstreamBaseUrl from MAGPIE_BASE_URL/OSMAT_MAGPIE_URL env vars while not_installed', async () => {
    const prevMagpieBase = process.env.MAGPIE_BASE_URL;
    const prevOsmatMagpie = process.env.OSMAT_MAGPIE_URL;
    process.env.MAGPIE_BASE_URL = 'http://127.0.0.1:3425';
    process.env.OSMAT_MAGPIE_URL = 'http://127.0.0.1:3425';
    const outbound: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      outbound.push(String(input));
      return new Response('should-not-be-called', { status: 500 });
    };
    try {
      const dataDir = makeDir('osmat-magpie-env-not-installed-');
      const wsDir = makeDir('osmat-magpie-env-not-installed-ws-');
      const srv = createOsmatServer({ dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: fetchMock });
      servers.push(srv);
      const { url } = await srv.start(0, '127.0.0.1');

      expect(srv.magpieLifecycle.getState()).toBe('not_installed');
      expect(srv.productStore.getSettings().upstreamBaseUrl).toBe('');

      const bootRes = await fetch(`${url}/v1/product/bootstrap`);
      expect(bootRes.status).toBe(200);
      const discRes = await fetch(`${url}/v1/magpie/discover`);
      expect(discRes.status).toBe(200);
      expect(outbound).toEqual([]);
    } finally {
      if (prevMagpieBase === undefined) delete process.env.MAGPIE_BASE_URL;
      else process.env.MAGPIE_BASE_URL = prevMagpieBase;
      if (prevOsmatMagpie === undefined) delete process.env.OSMAT_MAGPIE_URL;
      else process.env.OSMAT_MAGPIE_URL = prevOsmatMagpie;
    }
  });
});
