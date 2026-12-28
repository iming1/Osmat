import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyModel, MagpieCloudError, streamWireModelTurn } from '@osmat/plugins';
import {
  attachGatewayAdapterToStreamTurn,
  resolveGatewayAdapter,
} from '../src/gateway-adapter-resolver.js';
import { createOsmatServer, type OsmatServer } from '../src/index.js';
import { discoverMagpieModelsReadOnly } from '../src/magpie-model-discovery.js';
import { MagpiePluginLifecycleHost } from '../src/magpie-plugin-lifecycle.js';
import { MagpiePluginStore } from '../src/magpie-plugin-store.js';
import { ProductStore } from '../src/product-store.js';
import { OsmatHubStore } from '../src/store.js';

const MAGPIE_URL = 'https://magpie.example.com/v1';
const OPENAI_URL = 'https://api.openai.com/v1';
const MAGPIE_NEXT_URL = 'https://magpie-next.example.com/v1';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const SSE_BODY =
  'data: {"model":"gpt-4.1-2026","choices":[{"delta":{"content":"ok"}}]}\n\n' +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
  'data: [DONE]\n\n';

const TEST_MODEL = classifyModel({
  id: 'openai/gpt-4.1',
  owned_by: 'openai',
  native_endpoints: ['/v1/chat/completions'],
});

function hasAnyMagpieOrCfHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => {
    const lower = k.toLowerCase();
    return lower.startsWith('x-magpie-') || lower.startsWith('cf-access-');
  });
}

describe('Magpie boundOrigin gating across primary provider switches', () => {
  const dirs: string[] = [];
  const stores: ProductStore[] = [];
  const servers: OsmatServer[] = [];

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function createStores() {
    const dir = makeDir('osmat-mp-iso-');
    const productStore = new ProductStore({ dataDir: dir });
    stores.push(productStore);
    const magpiePluginStore = new MagpiePluginStore({ dataDir: dir, productStore });
    const hubStore = new OsmatHubStore();
    return { dir, productStore, magpiePluginStore, hubStore };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.shutdown();
    }
    while (stores.length > 0) {
      stores.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('gates resolveGatewayAdapter, modelHeaders, wire turns, and discovery after switching primary to OpenAI, and restores on switch back', async () => {
    const { dir, productStore, magpiePluginStore, hubStore } = createStores();
    productStore.updateSettings({
      upstreamBaseUrl: MAGPIE_URL,
      upstreamApiKey: 'sk-magpie-live',
    });
    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-prod',
      cfClientId: 'cf-id-prod',
      cfClientSecret: 'cf-secret-prod',
    });

    // Persisted config stores normalized boundOrigin
    const persisted = JSON.parse(readFileSync(join(dir, 'magpie-plugin.json'), 'utf8')) as Record<string, unknown>;
    expect(persisted.boundOrigin).toBe('https://magpie.example.com');
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(true);

    const adapterBeforeSwitch = resolveGatewayAdapter(magpiePluginStore, MAGPIE_URL);
    expect(adapterBeforeSwitch).toBeDefined();
    expect(
      adapterBeforeSwitch!.buildRequestHeaders?.({
        endpointBase: MAGPIE_URL,
        purpose: 'wire',
        sessionId: 'sess-before',
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-prod',
      'CF-Access-Client-Id': 'cf-id-prod',
      'CF-Access-Client-Secret': 'cf-secret-prod',
      'X-Magpie-Session': 'sess-before',
    });

    // Switch primary provider from Magpie to OpenAI while plugin stays enabled with reusePrimaryEndpoint=true
    productStore.updateSettings({
      upstreamBaseUrl: OPENAI_URL,
      upstreamApiKey: 'sk-openai-live',
    });

    const connAfterSwitch = magpiePluginStore.resolveEffectiveConnection();
    expect(connAfterSwitch.baseUrl).toBe(OPENAI_URL);
    expect(connAfterSwitch.originBound).toBe(false);
    expect(connAfterSwitch.cfClientId).toBe('');
    expect(connAfterSwitch.cfClientSecret).toBe('');
    expect(connAfterSwitch.pinnedAccount).toBe('');

    // resolveGatewayAdapter returns undefined and previously created adapter fails closed
    expect(resolveGatewayAdapter(magpiePluginStore, OPENAI_URL)).toBeUndefined();
    expect(
      adapterBeforeSwitch!.buildRequestHeaders?.({
        endpointBase: OPENAI_URL,
        purpose: 'wire',
        sessionId: 'sess-stale',
      }),
    ).toBeUndefined();
    expect(
      adapterBeforeSwitch!.buildRequestHeaders?.({
        endpointBase: MAGPIE_URL,
        purpose: 'wire',
        sessionId: 'sess-stale-orig',
      }),
    ).toBeUndefined();
    expect(
      adapterBeforeSwitch!.buildRequestHeaders?.({
        endpointBase: OPENAI_URL,
        purpose: 'discovery',
      }),
    ).toBeUndefined();
    expect(
      adapterBeforeSwitch!.parseResponseMeta?.({
        endpointBase: OPENAI_URL,
        headers: new Headers({ 'X-Magpie-Model': 'spoofed', 'X-Magpie-Provider': 'spoofed' }),
      }),
    ).toBeUndefined();

    // modelHeaders returns undefined for both wire and discovery purposes
    expect(
      magpiePluginStore.modelHeaders(OPENAI_URL, { purpose: 'wire', sessionId: 'sess-1' }),
    ).toBeUndefined();
    expect(
      magpiePluginStore.modelHeaders(OPENAI_URL, { purpose: 'discovery', isGeminiNative: false }),
    ).toBeUndefined();

    // Wire turn against OpenAI sends zero X-Magpie-* or CF-Access-* headers and ignores Magpie routing headers
    const wireHeadersSeen: Array<Record<string, string>> = [];
    const wireFetchStub: typeof fetch = async (_url, init) => {
      wireHeadersSeen.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(SSE_BODY, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'X-Model': 'gpt-4.1',
          'X-Magpie-Model': 'spoofed-model',
          'X-Magpie-Provider': 'spoofed-provider',
        },
      });
    };
    const baseStream = (wireReq: Parameters<typeof streamWireModelTurn>[0]) =>
      streamWireModelTurn({ ...wireReq, fetchImpl: wireFetchStub });
    const openaiStream = attachGatewayAdapterToStreamTurn(
      baseStream,
      resolveGatewayAdapter(magpiePluginStore, OPENAI_URL),
      OPENAI_URL,
    );
    const wireRes = await openaiStream({
      endpointBase: OPENAI_URL,
      apiKey: 'sk-openai-live',
      sessionId: 'sess-openai',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
    });
    expect(wireRes.ok).toBe(true);
    expect(wireRes.resolvedModel).toBe('gpt-4.1');
    expect(wireRes.resolvedProvider).toBe('openai');
    expect(wireHeadersSeen).toHaveLength(1);
    expect(hasAnyMagpieOrCfHeader(wireHeadersSeen[0]!)).toBe(false);

    // Model discovery against OpenAI sends zero X-Magpie-* or CF-Access-* headers and skips magpie_price
    const discoveryHeadersSeen: Array<Record<string, string>> = [];
    const discoveryFetchStub: typeof fetch = async (_url, init) => {
      discoveryHeadersSeen.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'openai/gpt-4.1',
              owned_by: 'openai',
              magpie_price: { input: 5, output: 15 },
            },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    };
    const openaiDiscovery = await discoverMagpieModelsReadOnly(
      hubStore,
      OPENAI_URL,
      'sk-openai-live',
      discoveryFetchStub,
      {
        useCache: false,
        gatewayAdapter: resolveGatewayAdapter(magpiePluginStore, OPENAI_URL),
      },
    );
    expect(openaiDiscovery.connected).toBe(true);
    expect(openaiDiscovery.models[0]?.price).toBeUndefined();
    expect(discoveryHeadersSeen).toHaveLength(1);
    expect(hasAnyMagpieOrCfHeader(discoveryHeadersSeen[0]!)).toBe(false);

    // Switching primary back to Magpie restores adapter and headers without re-saving plugin config
    productStore.updateSettings({
      upstreamBaseUrl: MAGPIE_URL,
      upstreamApiKey: 'sk-magpie-live',
    });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(true);
    const restoredAdapter = resolveGatewayAdapter(magpiePluginStore, MAGPIE_URL);
    expect(restoredAdapter).toBeDefined();
    expect(
      restoredAdapter!.buildRequestHeaders?.({
        endpointBase: MAGPIE_URL,
        purpose: 'wire',
        sessionId: 'sess-restored',
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-prod',
      'CF-Access-Client-Id': 'cf-id-prod',
      'CF-Access-Client-Secret': 'cf-secret-prod',
      'X-Magpie-Session': 'sess-restored',
    });
    expect(
      magpiePluginStore.modelHeaders(MAGPIE_URL, { purpose: 'wire', sessionId: 'sess-back' }),
    ).toEqual({
      'X-Magpie-Account': 'acct-prod',
      'CF-Access-Client-Id': 'cf-id-prod',
      'CF-Access-Client-Secret': 'cf-secret-prod',
      'X-Magpie-Session': 'sess-back',
    });
    expect(
      magpiePluginStore.modelHeaders(MAGPIE_URL, { purpose: 'discovery', isGeminiNative: false }),
    ).toEqual({
      'X-Magpie-Account': 'acct-prod',
      'CF-Access-Client-Id': 'cf-id-prod',
      'CF-Access-Client-Secret': 'cf-secret-prod',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
    });
  });

  it('gates discovery headers when switching primary provider via POST /v1/product/settings', async () => {
    const dataDir = makeDir('osmat-mp-http-data-');
    const wsDir = makeDir('osmat-mp-http-ws-');
    const seenDiscoveryRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawHeaders = new Headers(init?.headers);
      const headers: Record<string, string> = {};
      rawHeaders.forEach((v, k) => {
        headers[k] = v;
      });
      if (url.endsWith('/v1/models')) {
        seenDiscoveryRequests.push({ url, headers });
        return new Response(
          JSON.stringify({
            data: [{ id: 'openai/gpt-4.1', owned_by: 'openai', magpie_price: { input: 2, output: 8 } }],
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fetchStub,
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Configure Magpie as primary and enable plugin with reusePrimaryEndpoint=true
    expect(
      (
        await fetch(`${url}/v1/product/settings`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/config`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            enabled: true,
            reusePrimaryEndpoint: true,
            pinnedAccount: 'acct-http',
            cfClientId: 'cf-http-id',
            cfClientSecret: 'cf-http-secret',
          }),
        })
      ).status,
    ).toBe(200);

    // Switch primary to OpenAI via POST /v1/product/settings
    expect(
      (
        await fetch(`${url}/v1/product/settings`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai' }),
        })
      ).status,
    ).toBe(200);

    seenDiscoveryRequests.length = 0;
    for (const route of ['dashboard', 'models']) {
      const response = await fetch(`${url}/v1/plugins/magpie/${route}`);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'MAGPIE_ORIGIN_CHANGED' });
    }
    expect(seenDiscoveryRequests).toHaveLength(0);
    const probeRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as { models: Array<{ price?: unknown }> };
    expect(probeJson.models[0]?.price).toBeUndefined();
    expect(seenDiscoveryRequests).toHaveLength(1);
    expect(seenDiscoveryRequests[0]!.url).toBe(`${OPENAI_URL}/models`);
    expect(hasAnyMagpieOrCfHeader(seenDiscoveryRequests[0]!.headers)).toBe(false);
  });

  it('migrates legacy magpie-plugin.json without boundOrigin cleanly on load', () => {
    // 1. Legacy file with credentialOrigin (even if primary already switched before restart)
    const dirWithCredOrigin = makeDir('osmat-mp-legacy-cred-');
    const productStoreA = new ProductStore({ dataDir: dirWithCredOrigin });
    stores.push(productStoreA);
    productStoreA.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai' });
    writeFileSync(
      join(dirWithCredOrigin, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        baseUrl: '',
        apiKey: '',
        cfClientId: '',
        cfClientSecret: '',
        pinnedAccount: 'acct-legacy',
        enabledMcpServers: [],
        credentialOrigin: 'https://magpie.example.com',
      }),
      'utf8',
    );
    const storeA = new MagpiePluginStore({ dataDir: dirWithCredOrigin, productStore: productStoreA });
    expect(storeA.resolveEffectiveConnection().originBound).toBe(false);
    expect(resolveGatewayAdapter(storeA, OPENAI_URL)).toBeUndefined();
    expect(storeA.modelHeaders(OPENAI_URL, { purpose: 'wire', sessionId: 's1' })).toBeUndefined();

    // Switching primary back to legacy credentialOrigin restores binding
    productStoreA.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie' });
    expect(storeA.resolveEffectiveConnection().originBound).toBe(true);
    expect(resolveGatewayAdapter(storeA, MAGPIE_URL)).toBeDefined();

    // 2. Legacy file without credentialOrigin and without stored creds, enabled=true
    const dirEnabledNoCreds = makeDir('osmat-mp-legacy-nocreds-');
    const productStoreB = new ProductStore({ dataDir: dirEnabledNoCreds });
    stores.push(productStoreB);
    productStoreB.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie' });
    writeFileSync(
      join(dirEnabledNoCreds, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        baseUrl: '',
        apiKey: '',
        cfClientId: '',
        cfClientSecret: '',
        pinnedAccount: '',
        enabledMcpServers: [],
      }),
      'utf8',
    );
    const storeB = new MagpiePluginStore({ dataDir: dirEnabledNoCreds, productStore: productStoreB });
    expect(storeB.resolveEffectiveConnection().originBound).toBe(true);
    expect(storeB.modelHeaders(MAGPIE_URL, { purpose: 'wire', sessionId: 's2' })).toEqual({
      'X-Magpie-Session': 's2',
    });

    productStoreB.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai' });
    expect(storeB.resolveEffectiveConnection().originBound).toBe(false);
    expect(resolveGatewayAdapter(storeB, OPENAI_URL)).toBeUndefined();
    expect(storeB.modelHeaders(OPENAI_URL, { purpose: 'discovery', isGeminiNative: false })).toBeUndefined();

    // 3. Legacy file with enabled=false stays unbound
    const dirDisabled = makeDir('osmat-mp-legacy-disabled-');
    const productStoreC = new ProductStore({ dataDir: dirDisabled });
    stores.push(productStoreC);
    productStoreC.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai' });
    writeFileSync(
      join(dirDisabled, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: false,
        reusePrimaryEndpoint: true,
        baseUrl: '',
        apiKey: '',
        cfClientId: '',
        cfClientSecret: '',
        pinnedAccount: '',
        enabledMcpServers: [],
      }),
      'utf8',
    );
    const storeC = new MagpiePluginStore({ dataDir: dirDisabled, productStore: productStoreC });
    expect(storeC.resolveEffectiveConnection().originBound).toBe(false);
  });

  it('rebinds boundOrigin when explicitly updating plugin config on a new Magpie host and keeps reusePrimaryEndpoint=false bound', () => {
    const { dir, productStore, magpiePluginStore } = createStores();
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie-1' });
    magpiePluginStore.updateConfig({ enabled: true, reusePrimaryEndpoint: true });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(true);

    // Switch primary to a new Magpie host -> initially unbound until user saves plugin config
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_NEXT_URL, upstreamApiKey: 'sk-magpie-2' });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(false);
    expect(resolveGatewayAdapter(magpiePluginStore, MAGPIE_NEXT_URL)).toBeUndefined();

    // Explicitly saving plugin config rebinds boundOrigin to the new host
    magpiePluginStore.updateConfig({ enabled: true, reusePrimaryEndpoint: true });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(true);
    expect(resolveGatewayAdapter(magpiePluginStore, MAGPIE_NEXT_URL)).toBeDefined();
    expect(
      magpiePluginStore.modelHeaders(MAGPIE_NEXT_URL, { purpose: 'wire', sessionId: 'sess-next' }),
    ).toEqual({ 'X-Magpie-Session': 'sess-next' });

    // Old host is now unbound if primary switches back without re-saving
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie-1' });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(false);
    expect(resolveGatewayAdapter(magpiePluginStore, MAGPIE_URL)).toBeUndefined();

    // Reload from disk preserves new boundOrigin
    const reloaded = new MagpiePluginStore({ dataDir: dir, productStore });
    expect(reloaded.resolveEffectiveConnection().originBound).toBe(false);
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_NEXT_URL, upstreamApiKey: 'sk-magpie-2' });
    expect(reloaded.resolveEffectiveConnection().originBound).toBe(true);

    // Explicit custom endpoint (reusePrimaryEndpoint=false) remains originBound for its own origin
    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: MAGPIE_URL,
    });
    productStore.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai' });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(true);
    expect(resolveGatewayAdapter(magpiePluginStore, MAGPIE_URL)).toBeDefined();
    expect(resolveGatewayAdapter(magpiePluginStore, OPENAI_URL)).toBeUndefined();
  });

  it('preserves boundOrigin and saved credentials across non-endpoint patches, disabling, and lifecycle disable after a primary switch', () => {
    const dir = makeDir('osmat-mp-rebind-gate-');
    const productStore = new ProductStore({ dataDir: dir });
    stores.push(productStore);
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie-live' });

    const lifecycle = new MagpiePluginLifecycleHost({ dataDir: dir, productStore });
    lifecycle.install({ enabled: true });
    const store = lifecycle.getStoreIfInstalled()!;
    // Fresh install binds boundOrigin to the initial primary origin
    expect(store.resolveEffectiveConnection().originBound).toBe(true);

    store.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      cfClientId: 'cf-id-saved',
      cfClientSecret: 'cf-secret-saved',
      pinnedAccount: 'acct-saved',
      enabledMcpServers: ['docs'],
    });

    // Switch primary to OpenAI -> unbound
    productStore.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai-live' });
    expect(store.resolveEffectiveConnection().originBound).toBe(false);

    // 1. Non-endpoint patch ({ enabledMcpServers: [] }) must not rebind or wipe credentials
    store.updateConfig({ enabledMcpServers: [] });
    expect(store.resolveEffectiveConnection().originBound).toBe(false);
    expect(store.modelHeaders(OPENAI_URL, { purpose: 'wire', sessionId: 'sess-oai' })).toBeUndefined();
    expect(resolveGatewayAdapter(store, OPENAI_URL)).toBeUndefined();
    expect(store.getRawConfig()).toMatchObject({
      cfClientId: 'cf-id-saved',
      cfClientSecret: 'cf-secret-saved',
      pinnedAccount: 'acct-saved',
      enabledMcpServers: [],
    });

    // 2. Disabling via lifecycle.disable() must not rebind or wipe credentials
    lifecycle.disable();
    expect(store.resolveEffectiveConnection().originBound).toBe(false);
    expect(store.getRawConfig()).toMatchObject({
      enabled: false,
      cfClientId: 'cf-id-saved',
      cfClientSecret: 'cf-secret-saved',
      pinnedAccount: 'acct-saved',
    });

    // 3. Saving disabled with reusePrimaryEndpoint=true (as MagpiePluginSheet does) must not rebind or wipe credentials
    store.updateConfig({ enabled: false, reusePrimaryEndpoint: true, baseUrl: '' });
    expect(store.resolveEffectiveConnection().originBound).toBe(false);
    expect(store.getRawConfig()).toMatchObject({
      cfClientId: 'cf-id-saved',
      cfClientSecret: 'cf-secret-saved',
      pinnedAccount: 'acct-saved',
    });

    // 4. Disabling after switching primary to a local plain-HTTP endpoint must not fail CF-HTTPS validation
    productStore.updateSettings({ upstreamBaseUrl: 'http://127.0.0.1:11434/v1', upstreamApiKey: '' });
    store.updateConfig({ enabled: false });
    expect(store.resolveEffectiveConnection().originBound).toBe(false);

    // 5. Switching primary back to the original Magpie host restores originBound and saved credentials without re-entry
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie-live' });
    lifecycle.enable();
    const restored = store.resolveEffectiveConnection();
    expect(restored.originBound).toBe(true);
    expect(restored.cfClientId).toBe('cf-id-saved');
    expect(restored.cfClientSecret).toBe('cf-secret-saved');
    expect(restored.pinnedAccount).toBe('acct-saved');
    expect(store.modelHeaders(MAGPIE_URL, { purpose: 'wire', sessionId: 'sess-restored' })).toEqual({
      'X-Magpie-Account': 'acct-saved',
      'CF-Access-Client-Id': 'cf-id-saved',
      'CF-Access-Client-Secret': 'cf-secret-saved',
      'X-Magpie-Session': 'sess-restored',
    });
  });

  it('rejects credential-only patches with 409 MAGPIE_ORIGIN_CHANGED while unbound and still allows explicit endpoint rebinding', () => {
    const { productStore, magpiePluginStore } = createStores();
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_URL, upstreamApiKey: 'sk-magpie-live' });
    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      cfClientId: 'cf-id-orig',
      cfClientSecret: 'cf-secret-orig',
      pinnedAccount: 'acct-orig',
    });

    productStore.updateSettings({ upstreamBaseUrl: OPENAI_URL, upstreamApiKey: 'sk-openai-live' });
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(false);

    const credentialPatches = [
      { apiKey: 'sk-new' },
      { clearApiKey: true },
      { cfClientId: 'cf-new' },
      { cfClientSecret: 'cf-secret-new' },
      { clearCfSecret: true },
      { pinnedAccount: 'acct-new' },
    ];
    for (const patch of credentialPatches) {
      let caught: unknown;
      try {
        magpiePluginStore.updateConfig(patch);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MagpieCloudError);
      expect((caught as MagpieCloudError).status).toBe(409);
      expect((caught as MagpieCloudError).errorCode).toBe('MAGPIE_ORIGIN_CHANGED');
    }

    // Stored credentials and boundOrigin remain intact after rejected writes
    expect(magpiePluginStore.resolveEffectiveConnection().originBound).toBe(false);
    expect(magpiePluginStore.getRawConfig()).toMatchObject({
      cfClientId: 'cf-id-orig',
      cfClientSecret: 'cf-secret-orig',
      pinnedAccount: 'acct-orig',
    });

    // Explicit endpoint confirmation rebinds to the new host and clears stale credentials
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_NEXT_URL, upstreamApiKey: 'sk-magpie-next' });
    magpiePluginStore.updateConfig({ enabled: true, reusePrimaryEndpoint: true });
    const rebound = magpiePluginStore.resolveEffectiveConnection();
    expect(rebound.originBound).toBe(true);
    expect(rebound.cfClientId).toBe('');
    expect(rebound.cfClientSecret).toBe('');
    expect(rebound.pinnedAccount).toBe('');
    expect(magpiePluginStore.getRawConfig()).toMatchObject({
      cfClientId: '',
      cfClientSecret: '',
      pinnedAccount: '',
    });
  });
});
