/**
 * Isolated integration tests for Osmat optional Magpie plugin lifecycle host (`magpie-plugin-lifecycle.ts`).
 * Verifies all 5 optional-loading lifecycle invariants:
 * 1. Fresh uninstalled server: zero MagpiePluginStore init, magpie disabled in /v1/capabilities,
 *    HTTP 404 MAGPIE_PLUGIN_NOT_INSTALLED on /v1/plugins/magpie/{config,probe}, and 0 outbound
 *    requests on /v1/product/bootstrap and /v1/magpie/discover even with fallback options.magpieUrl.
 * 2. Generic models and local Agent execution work without Magpie installed (no Magpie headers or magpie_mcp).
 * 3. Legacy <dataDir>/magpie-plugin.json causes 0 automatic loads on boot and activates cleanly via opt-in migrate.
 * 4. Disabling blocks /probe and proxy routes (403 MAGPIE_PLUGIN_DISABLED), removes magpie_mcp,
 *    clears dashboard/discovery/prompt caches, and issues 0 outbound requests.
 * 5. Uninstalling tears down the active store reference, returns 404 on plugin routes, and allows
 *    clean reinstall in the same server process (plus persisted state across restart).
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server optional Magpie plugin lifecycle host', () => {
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

  it('1. fresh uninstalled server performs zero store init, marks magpie disabled, returns 404 on plugin routes, and issues 0 outbound calls', async () => {
    const dataDir = makeDir('osmat-o1-fresh-data-');
    const wsDir = makeDir('osmat-o1-fresh-ws-');
    const outboundCalls: string[] = [];

    const spyFetch: typeof fetch = (async (input) => {
      outboundCalls.push(String(input));
      return new Response(JSON.stringify({ data: [{ id: 'should-not-be-called' }] }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.test:3425',
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: spyFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Store must NOT be instantiated on boot
    expect(srv.magpieLifecycle?.getState()).toBe('not_installed');
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(false);

    // Lifecycle status endpoint reports not_installed
    const statusRes = await fetch(`${url}/v1/plugins/magpie/lifecycle`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      state: string;
      installed: boolean;
      enabled: boolean;
      storeInitialized: boolean;
      legacyConfigDetected: boolean;
    };
    expect(statusJson).toMatchObject({
      ok: true,
      state: 'not_installed',
      installed: false,
      enabled: false,
      storeInitialized: false,
      legacyConfigDetected: false,
    });

    // /v1/capabilities reports magpie disabled and uninstalled
    const capRes = await fetch(`${url}/v1/capabilities`);
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as {
      plugins: Array<{ id: string; enabled: boolean }>;
      diyProfile: { enabledPlugins: string[] };
      pluginLifecycle?: { magpie: { state: string; installed: boolean; enabled: boolean } };
    };
    const magpieManifest = capJson.plugins.find((p) => p.id === 'magpie');
    expect(magpieManifest?.enabled).toBe(false);
    expect(capJson.diyProfile.enabledPlugins).not.toContain('magpie');
    expect(capJson.pluginLifecycle?.magpie).toMatchObject({
      state: 'not_installed',
      installed: false,
      enabled: false,
    });

    // Plugin operational routes return HTTP 404 MAGPIE_PLUGIN_NOT_INSTALLED
    for (const reqSpec of [
      { method: 'GET', path: '/v1/plugins/magpie/config' },
      { method: 'PATCH', path: '/v1/plugins/magpie/config', body: JSON.stringify({ enabled: true }) },
      { method: 'POST', path: '/v1/plugins/magpie/probe', body: '{}' },
      { method: 'GET', path: '/v1/plugins/magpie/dashboard' },
      { method: 'GET', path: '/v1/plugins/magpie/models' },
    ]) {
      const res = await fetch(`${url}${reqSpec.path}`, {
        method: reqSpec.method,
        ...(reqSpec.body ? { headers: JSON_HEADERS, body: reqSpec.body } : {}),
      });
      expect(res.status, `Expected 404 for ${reqSpec.method} ${reqSpec.path}`).toBe(404);
      const body = (await res.json()) as { ok: boolean; code: string; error: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');
      expect(body.error).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');
    }

    // /v1/product/bootstrap and /v1/magpie/discover gate fallback magpieUrl -> 0 outbound calls
    const bootRes = await fetch(`${url}/v1/product/bootstrap`);
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      ok: boolean;
      magpieConnected: boolean;
      models: unknown[];
      hostCapabilities: { optionalPlugins: { magpie: boolean } };
    };
    expect(bootJson.ok).toBe(true);
    expect(bootJson.magpieConnected).toBe(false);
    expect(bootJson.models).toEqual([]);
    expect(bootJson.hostCapabilities.optionalPlugins.magpie).toBe(false);

    const discRes = await fetch(`${url}/v1/magpie/discover`);
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { ok: boolean; connected: boolean; models: unknown[] };
    expect(discJson.ok).toBe(true);
    expect(discJson.connected).toBe(false);
    expect(discJson.models).toEqual([]);

    expect(outboundCalls).toEqual([]);
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(false);
  });

  it('2. generic model endpoint and local Agent turn succeed without Magpie installed, headers, or magpie_mcp tool', async () => {
    const dataDir = makeDir('osmat-o1-generic-data-');
    const wsDir = makeDir('osmat-o1-generic-ws-');
    const outboundRequests: Array<{ url: string; auth: string | null }> = [];
    let capturedHeaders: Record<string, string> | undefined;
    let capturedToolNames: string[] = [];
    let turn = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const urlStr = String(input);
      const hdrs = new Headers(init?.headers);
      outboundRequests.push({ url: urlStr, auth: hdrs.get('Authorization') });
      if (urlStr === 'https://api.openai.example.test/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'gpt-5-mini', owned_by: 'openai' }] }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected_url' }), { status: 500 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.test:3425',
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
      streamTurnOverride: async (req) => {
        turn += 1;
        capturedHeaders = req.extraHeaders ? { ...req.extraHeaders } : undefined;
        capturedToolNames = req.tools.map((t) => t.name);
        const usage = { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (turn === 1) {
          return {
            ok: true,
            protocolUsed: 'openai-completions',
            stopReason: 'tool_use',
            text: '',
            thinking: '',
            toolCalls: [{ id: 'tc_write_1', name: 'write_file', inputJson: '{}', input: { path: 'hello.txt', content: 'generic-agent-ok\n' } }],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 3,
            usage,
          };
        }
        req.onEvent?.({ type: 'text_delta', delta: 'LOCAL_AGENT_WITHOUT_MAGPIE_OK' });
        return {
          ok: true,
          protocolUsed: 'openai-completions',
          stopReason: 'end_turn',
          text: 'LOCAL_AGENT_WITHOUT_MAGPIE_OK',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 2,
          usage,
        };
      },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Configure a generic model endpoint in product settings
    const settingsRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        upstreamBaseUrl: 'https://api.openai.example.test/v1',
        upstreamApiKey: 'sk-generic-key-1234',
        defaultModelId: 'gpt-5-mini',
      }),
    });
    expect(settingsRes.status).toBe(200);

    // User-configured generic endpoint is discovered by bootstrap and /v1/magpie/discover
    const bootRes = await fetch(`${url}/v1/product/bootstrap`);
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { models: Array<{ id: string }> };
    expect(bootJson.models.map((m) => m.id)).toEqual(['gpt-5-mini']);

    const discRes = await fetch(`${url}/v1/magpie/discover`);
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { connected: boolean; models: Array<{ id: string }> };
    expect(discJson.connected).toBe(true);
    expect(discJson.models.map((m) => m.id)).toEqual(['gpt-5-mini']);
    expect(outboundRequests.every((r) => r.url.startsWith('https://api.openai.example.test/'))).toBe(true);

    // Run local Agent turn with write_file tool -> succeeds without Magpie headers or magpie_mcp
    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'write hello.txt', modelId: 'gpt-5-mini' }),
    });
    expect(runRes.status).toBe(200);
    const sseText = await runRes.text();
    expect(sseText).toContain('LOCAL_AGENT_WITHOUT_MAGPIE_OK');
    expect(readFileSync(join(wsDir, 'hello.txt'), 'utf8')).toBe('generic-agent-ok\n');
    expect(capturedToolNames).not.toContain('magpie_mcp');
    expect(capturedHeaders?.['X-Magpie-Account']).toBeUndefined();
    expect(capturedHeaders?.['CF-Access-Client-Id']).toBeUndefined();
    expect(capturedHeaders?.['CF-Access-Client-Secret']).toBeUndefined();
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(false);
  });

  it('3. ignores legacy magpie-plugin.json on cold boot until explicit migrate API is called, preserving origin-bound credentials', async () => {
    const dataDir = makeDir('osmat-o1-legacy-data-');
    const wsDir = makeDir('osmat-o1-legacy-ws-');
    const emptyDataDir = makeDir('osmat-o1-empty-migrate-');

    // Seed legacy magpie-plugin.json (without lifecycle manifest or credentialOrigin)
    writeFileSync(
      join(dataDir, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://legacy-magpie.example.test:3425',
        apiKey: 'mp-legacy-secret-7788',
        cfClientId: 'cf-legacy-id',
        cfClientSecret: 'cf-legacy-secret-9900',
        pinnedAccount: 'acct-legacy-1',
        enabledMcpServers: ['web-search'],
      }, null, 2),
      'utf8',
    );

    const seenRequests: Array<{ url: string; auth: string | null; cfId: string | null; cfSec: string | null }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const hdrs = new Headers(init?.headers);
      seenRequests.push({
        url: String(input),
        auth: hdrs.get('Authorization'),
        cfId: hdrs.get('CF-Access-Client-Id'),
        cfSec: hdrs.get('CF-Access-Client-Secret'),
      });
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Cold boot must NOT automatically load legacy magpie-plugin.json
    expect(srv.magpieLifecycle?.getState()).toBe('not_installed');
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(false);
    expect((await fetch(`${url}/v1/plugins/magpie/config`)).status).toBe(404);
    expect(seenRequests).toEqual([]);

    const preStatus = (await (await fetch(`${url}/v1/plugins/magpie/lifecycle`)).json()) as {
      state: string;
      storeInitialized: boolean;
      legacyConfigDetected: boolean;
    };
    expect(preStatus).toMatchObject({
      state: 'not_installed',
      storeInitialized: false,
      legacyConfigDetected: true,
    });

    // Explicit opt-in migrate loads legacy config and activates lifecycle management
    const migrateRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(migrateRes.status).toBe(200);
    const migrateText = await migrateRes.text();
    expect(migrateText).not.toContain('mp-legacy-secret-7788');
    expect(migrateText).not.toContain('cf-legacy-secret-9900');
    const migrateJson = JSON.parse(migrateText) as {
      ok: boolean;
      status: { state: string; storeInitialized: boolean; migratedFromLegacy: boolean };
      config: { enabled: boolean; effectiveBaseUrl: string; hasApiKey: boolean; hasCfSecret: boolean; pinnedAccount: string };
    };
    expect(migrateJson.ok).toBe(true);
    expect(migrateJson.status).toMatchObject({
      state: 'installed_enabled',
      storeInitialized: true,
      migratedFromLegacy: true,
    });
    expect(migrateJson.config).toMatchObject({
      enabled: true,
      effectiveBaseUrl: 'https://legacy-magpie.example.test:3425',
      hasApiKey: true,
      hasCfSecret: true,
      pinnedAccount: 'acct-legacy-1',
    });

    // Same-origin proxy receives preserved credentials; cross-origin probe receives none
    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    expect(seenRequests.at(-1)).toMatchObject({
      auth: 'Bearer mp-legacy-secret-7788',
      cfId: 'cf-legacy-id',
      cfSec: 'cf-legacy-secret-9900',
    });

    seenRequests.length = 0;
    const crossProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://other-origin.example.test:3425' }),
    });
    expect(crossProbe.status).toBe(200);
    expect(seenRequests.every((r) => r.auth === null && r.cfId === null && r.cfSec === null)).toBe(true);

    // Migrating when no legacy file exists returns 404 MAGPIE_LEGACY_CONFIG_NOT_FOUND
    const emptySrv = createOsmatServer({
      port: 0,
      dataDir: emptyDataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    servers.push(emptySrv);
    const { url: emptyUrl } = await emptySrv.start(0, '127.0.0.1');
    const missingMigrate = await fetch(`${emptyUrl}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(missingMigrate.status).toBe(404);
    expect((await missingMigrate.json()) as { code: string }).toMatchObject({ code: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND' });
  });

  it('4. disabling an installed plugin blocks probe and proxy routes, removes magpie_mcp, invalidates caches, and issues 0 outbound calls', async () => {
    const dataDir = makeDir('osmat-o1-disable-data-');
    const wsDir = makeDir('osmat-o1-disable-ws-');
    const outboundCalls: string[] = [];
    let quotaLabel = 'Before Disable';

    const mockFetch: typeof fetch = (async (input) => {
      const u = String(input);
      outboundCalls.push(u);
      if (u.endsWith('/api/hello')) return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
      if (u.endsWith('/v1/magpie/quotas/cards')) {
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: quotaLabel }] }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5' }] }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Install and enable with MCP server
    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status).toBe(200);
    expect((await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-disable.example.test:3425',
        enabledMcpServers: ['web-search'],
      }),
    })).status).toBe(200);

    // Warm dashboard cache and prompt cache
    const dash1 = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
      ok: boolean;
      quotas?: { cards: Array<{ label: string }> };
    };
    expect(dash1.ok).toBe(true);
    expect(dash1.quotas?.cards[0]?.label).toBe('Before Disable');

    const sessionRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: 'Disable Cache Test', workspacePath: wsDir }),
    });
    const { session } = (await sessionRes.json()) as { session: { sessionId: string } };
    const prompt1 = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: session.sessionId, workspacePath: wsDir }),
    })).json()) as { fromCache: boolean; prompt: { registeredTools?: Array<{ name: string }> } };
    expect(prompt1.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(true);

    // Disable via lifecycle endpoint
    outboundCalls.length = 0;
    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST' });
    expect(disableRes.status).toBe(200);
    const disableJson = (await disableRes.json()) as { status: { state: string; enabled: boolean } };
    expect(disableJson.status).toMatchObject({ state: 'installed_disabled', enabled: false });

    // All proxy routes AND /probe are blocked with 403 MAGPIE_PLUGIN_DISABLED and 0 outbound calls
    for (const reqSpec of [
      { method: 'POST', path: '/v1/plugins/magpie/probe', body: '{}' },
      { method: 'GET', path: '/v1/plugins/magpie/dashboard?window=24h' },
      { method: 'GET', path: '/v1/plugins/magpie/models' },
      { method: 'GET', path: '/v1/plugins/magpie/mcp' },
      { method: 'POST', path: '/v1/plugins/magpie/mcp/call', body: JSON.stringify({ server: 'web-search', tool: 'search' }) },
    ]) {
      const res = await fetch(`${url}${reqSpec.path}`, {
        method: reqSpec.method,
        ...(reqSpec.body ? { headers: JSON_HEADERS, body: reqSpec.body } : {}),
      });
      expect(res.status, `Expected 403 for ${reqSpec.method} ${reqSpec.path}`).toBe(403);
      expect((await res.json()) as { code: string }).toMatchObject({ code: 'MAGPIE_PLUGIN_DISABLED' });
    }
    expect(outboundCalls).toEqual([]);

    // Prompt cache was invalidated and magpie_mcp removed
    const prompt2 = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: session.sessionId, workspacePath: wsDir }),
    })).json()) as { fromCache: boolean; prompt: { registeredTools?: Array<{ name: string }> } };
    expect(prompt2.fromCache).toBe(false);
    expect(prompt2.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(false);
    expect(srv.magpieLifecycle?.createMcpToolRuntime(mockFetch)).toBeNull();

    // Dashboard cache was invalidated: re-enabling fetches fresh data instead of cached 'Before Disable'
    quotaLabel = 'After Re-enable';
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    const dash2 = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
      ok: boolean;
      quotas?: { cards: Array<{ label: string }> };
    };
    expect(dash2.ok).toBe(true);
    expect(dash2.quotas?.cards[0]?.label).toBe('After Re-enable');
  });

  it('5. uninstalling tears down active store, restores 404 on plugin routes, and allows clean reinstall in the same server process', async () => {
    const dataDir = makeDir('osmat-o1-uninstall-data-');
    const wsDir = makeDir('osmat-o1-uninstall-ws-');
    const outboundCalls: string[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      outboundCalls.push(String(input));
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.test:3425',
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Install + enable + verify active
    const inst1 = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enable: true }),
    });
    expect(inst1.status).toBe(200);
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(true);
    expect((await fetch(`${url}/v1/plugins/magpie/models`)).status).toBe(200);

    // Uninstall -> tears down store reference, restores 404, gates fallback discovery
    outboundCalls.length = 0;
    const uninstRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, { method: 'POST' });
    expect(uninstRes.status).toBe(200);
    const uninstJson = (await uninstRes.json()) as { status: { state: string; installed: boolean; storeInitialized: boolean } };
    expect(uninstJson.status).toMatchObject({
      state: 'not_installed',
      installed: false,
      storeInitialized: false,
    });
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(false);

    expect((await fetch(`${url}/v1/plugins/magpie/config`)).status).toBe(404);
    expect((await fetch(`${url}/v1/plugins/magpie/probe`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status).toBe(404);
    expect((await fetch(`${url}/v1/plugins/magpie/models`)).status).toBe(404);
    expect((await fetch(`${url}/v1/product/bootstrap`)).status).toBe(200);
    expect((await fetch(`${url}/v1/magpie/discover`)).status).toBe(200);
    expect(outboundCalls).toEqual([]);

    // Reinstall in the SAME server process -> restores clean runtime mounting
    const inst2 = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enable: true }),
    });
    expect(inst2.status).toBe(200);
    expect(srv.magpieLifecycle?.getState()).toBe('installed_enabled');
    expect(srv.magpieLifecycle?.isStoreInitialized()).toBe(true);

    const modelsAfterReinstall = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsAfterReinstall.status).toBe(200);
    const modelsJson = (await modelsAfterReinstall.json()) as { ok: boolean; count: number };
    expect(modelsJson).toMatchObject({ ok: true, count: 1 });

    // Restart server on same dataDir -> persisted installed_enabled state survives restart
    await srv.shutdown();
    servers.pop();

    const srvRestarted = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://stub-magpie.example.test:3425',
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srvRestarted);
    const { url: restartedUrl } = await srvRestarted.start(0, '127.0.0.1');
    expect(srvRestarted.magpieLifecycle?.getState()).toBe('installed_enabled');
    expect((await fetch(`${restartedUrl}/v1/plugins/magpie/models`)).status).toBe(200);
  });
});
