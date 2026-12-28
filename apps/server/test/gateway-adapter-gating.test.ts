import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyModel, streamWireModelTurn } from '@osmat/plugins';
import {
  attachGatewayAdapterToStreamTurn,
  resolveGatewayAdapter,
} from '../src/gateway-adapter-resolver.js';
import { discoverMagpieModelsReadOnly } from '../src/magpie-model-discovery.js';
import { MagpiePluginLifecycleHost } from '../src/magpie-plugin-lifecycle.js';
import { MagpiePluginStore } from '../src/magpie-plugin-store.js';
import { ProductStore } from '../src/product-store.js';
import { OsmatHubStore } from '../src/store.js';

describe('Server gateway adapter & origin-gated Magpie headers', () => {
  const dirs: string[] = [];
  const stores: ProductStore[] = [];

  function openStore(dataDir: string) {
    const store = new ProductStore({ dataDir });
    stores.push(store);
    return store;
  }

  afterEach(() => {
    while (stores.length) stores.pop()!.close();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function createStores() {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-adapter-'));
    dirs.push(dir);
    const productStore = openStore(dir);
    const magpiePluginStore = new MagpiePluginStore({ dataDir: dir, productStore });
    const hubStore = new OsmatHubStore();
    return { productStore, magpiePluginStore, hubStore };
  }

  it('gates MagpiePluginStore.modelHeaders by enabled state, origin match, and wire/discovery purpose', () => {
    const { productStore, magpiePluginStore } = createStores();
    productStore.updateSettings({
      upstreamBaseUrl: 'https://magpie.example.com/v1',
      upstreamApiKey: 'sk-primary',
    });

    // Disabled by default -> undefined
    expect(
      magpiePluginStore.modelHeaders('https://magpie.example.com', {
        purpose: 'wire',
        sessionId: 'sess-1',
      }),
    ).toBeUndefined();

    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-pro',
      cfClientId: 'cf-id',
      cfClientSecret: 'cf-secret',
    });

    // Matching origin + wire -> includes X-Magpie-Session, X-Magpie-Account, CF-Access-*
    expect(
      magpiePluginStore.modelHeaders('https://magpie.example.com/v1', {
        purpose: 'wire',
        sessionId: 'sess-1',
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-pro',
      'CF-Access-Client-Id': 'cf-id',
      'CF-Access-Client-Secret': 'cf-secret',
      'X-Magpie-Session': 'sess-1',
    });

    // Matching origin + non-Gemini discovery -> includes X-Magpie-Prices & X-Magpie-Drawers
    expect(
      magpiePluginStore.modelHeaders('https://magpie.example.com/v1', {
        purpose: 'discovery',
        isGeminiNative: false,
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-pro',
      'CF-Access-Client-Id': 'cf-id',
      'CF-Access-Client-Secret': 'cf-secret',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
    });

    // Matching origin + Gemini discovery -> omits X-Magpie-Prices & X-Magpie-Drawers
    expect(
      magpiePluginStore.modelHeaders('https://magpie.example.com/v1beta', {
        purpose: 'discovery',
        isGeminiNative: true,
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-pro',
      'CF-Access-Client-Id': 'cf-id',
      'CF-Access-Client-Secret': 'cf-secret',
    });

    // Mismatched origin -> undefined (zero leakage)
    expect(
      magpiePluginStore.modelHeaders('https://api.openai.com/v1', {
        purpose: 'wire',
        sessionId: 'sess-1',
      }),
    ).toBeUndefined();
    expect(
      magpiePluginStore.modelHeaders('https://api.openai.com/v1', {
        purpose: 'discovery',
        isGeminiNative: false,
      }),
    ).toBeUndefined();
  });

  it('sends zero Magpie headers or magpie-osmat to non-Magpie endpoints in discoverMagpieModelsReadOnly, and injects them only for enabled matching origin', async () => {
    const { productStore, magpiePluginStore, hubStore } = createStores();
    const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      seenRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-opus-4-6',
              owned_by: 'anthropic',
              magpie_price: { input: 5, output: 25 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    // 1. Disabled / no adapter against third-party OpenAI endpoint with empty key
    const neutralRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://api.openai.com/v1',
      '',
      fetchStub,
      {
        useCache: false,
        gatewayAdapter: resolveGatewayAdapter(magpiePluginStore, 'https://api.openai.com/v1'),
      },
    );
    expect(neutralRes.connected).toBe(true);
    expect(neutralRes.models[0]?.price).toBeUndefined();
    expect(seenRequests[0]?.headers.Authorization).toBeUndefined();
    expect(seenRequests[0]?.headers['X-Magpie-Prices']).toBeUndefined();
    expect(seenRequests[0]?.headers['X-Magpie-Drawers']).toBeUndefined();

    // 2. Enabled Magpie adapter targeting matching origin
    productStore.updateSettings({
      upstreamBaseUrl: 'https://magpie.example.com/v1',
      upstreamApiKey: 'sk-magpie-live',
    });
    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-main',
    });
    const sameOriginAdapter = resolveGatewayAdapter(magpiePluginStore, 'https://magpie.example.com/v1');
    expect(sameOriginAdapter).toBeDefined();
    const magpieRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://magpie.example.com/v1',
      'sk-magpie-live',
      fetchStub,
      { useCache: false, gatewayAdapter: sameOriginAdapter },
    );
    expect(magpieRes.connected).toBe(true);
    expect(magpieRes.models[0]?.price).toEqual({ input: 5, output: 25 });
    expect(magpieRes.models[0]?.tierReasons).toContain('price:frontier-premium');
    expect(seenRequests[1]?.headers.Authorization).toBe('Bearer sk-magpie-live');
    expect(seenRequests[1]?.headers['X-Magpie-Prices']).toBe('1');
    expect(seenRequests[1]?.headers['X-Magpie-Drawers']).toBe('1');
    expect(seenRequests[1]?.headers['X-Magpie-Account']).toBe('acct-main');

    // 3. Enabled Magpie plugin targeting mismatched origin -> no adapter, zero Magpie headers, no magpie_price enrichment
    const crossOriginAdapter = resolveGatewayAdapter(magpiePluginStore, 'https://api.openai.com/v1');
    expect(crossOriginAdapter).toBeUndefined();
    const crossOriginRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://api.openai.com/v1',
      '',
      fetchStub,
      { useCache: false, gatewayAdapter: crossOriginAdapter },
    );
    expect(crossOriginRes.connected).toBe(true);
    expect(crossOriginRes.models[0]?.price).toBeUndefined();
    expect(crossOriginRes.models[0]?.tier).toBe(neutralRes.models[0]?.tier);
    expect(crossOriginRes.models[0]?.tierScore).toBe(neutralRes.models[0]?.tierScore);
    expect(crossOriginRes.models[0]?.tierReasons.some((r) => r.startsWith('price:'))).toBe(false);
    expect(seenRequests[2]?.headers.Authorization).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Prices']).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Drawers']).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Account']).toBeUndefined();
  });

  it('ignores Magpie-specific response route headers on cross-origin streams while preserving same-origin behavior', async () => {
    const { productStore, magpiePluginStore } = createStores();
    productStore.updateSettings({
      upstreamBaseUrl: 'https://magpie.example.com/v1',
      upstreamApiKey: 'sk-magpie-live',
    });
    magpiePluginStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-main',
    });

    const model = classifyModel({
      id: 'openai/gpt-4.1',
      owned_by: 'openai',
      native_endpoints: ['/v1/chat/completions'],
    });
    const sseBody =
      'data: {"model":"gpt-4.1-2026","choices":[{"delta":{"content":"ok"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';

    const seenHeaders: Array<Record<string, string>> = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(sseBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'X-Model': 'ordinary',
          'X-Magpie-Model': 'routed',
          'X-Magpie-Provider': 'magpie-override',
        },
      });
    };

    const baseStream = (wireReq: Parameters<typeof streamWireModelTurn>[0]) =>
      streamWireModelTurn({ ...wireReq, fetchImpl: fetchStub });

    // 1. Same-origin stream -> attaches adapter, sends Magpie headers, adopts X-Magpie-Model/Provider
    const sameOriginEndpoint = 'https://magpie.example.com/v1';
    const sameOriginStream = attachGatewayAdapterToStreamTurn(
      baseStream,
      resolveGatewayAdapter(magpiePluginStore, sameOriginEndpoint),
      sameOriginEndpoint,
    );
    const sameOriginResult = await sameOriginStream({
      endpointBase: sameOriginEndpoint,
      apiKey: 'sk-magpie-live',
      sessionId: 'sess-same',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    expect(sameOriginResult.ok).toBe(true);
    expect(sameOriginResult.resolvedModel).toBe('routed');
    expect(sameOriginResult.resolvedProvider).toBe('magpie-override');
    expect(seenHeaders[0]?.['X-Magpie-Session']).toBe('sess-same');
    expect(seenHeaders[0]?.['X-Magpie-Account']).toBe('acct-main');

    // 2. Cross-origin stream -> no adapter attached, omits Magpie headers, uses X-Model and neutral provider
    const crossOriginEndpoint = 'https://api.openai.com/v1';
    const crossOriginStream = attachGatewayAdapterToStreamTurn(
      baseStream,
      resolveGatewayAdapter(magpiePluginStore, crossOriginEndpoint),
      crossOriginEndpoint,
    );
    const crossOriginResult = await crossOriginStream({
      endpointBase: crossOriginEndpoint,
      apiKey: 'sk-openai-live',
      sessionId: 'sess-cross',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    expect(crossOriginResult.ok).toBe(true);
    expect(crossOriginResult.resolvedModel).toBe('ordinary');
    expect(crossOriginResult.resolvedProvider).toBe('openai');
    expect(seenHeaders[1]?.['X-Magpie-Session']).toBeUndefined();
    expect(seenHeaders[1]?.['X-Magpie-Account']).toBeUndefined();

    // 3. Even if a same-origin adapter wrapper receives a cross-origin wireReq, it must not attach the adapter
    const mismatchedTargetResult = await sameOriginStream({
      endpointBase: crossOriginEndpoint,
      apiKey: 'sk-openai-live',
      sessionId: 'sess-mismatch',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    expect(mismatchedTargetResult.ok).toBe(true);
    expect(mismatchedTargetResult.resolvedModel).toBe('ordinary');
    expect(mismatchedTargetResult.resolvedProvider).toBe('openai');
    expect(seenHeaders[2]?.['X-Magpie-Session']).toBeUndefined();
    expect(seenHeaders[2]?.['X-Magpie-Account']).toBeUndefined();
  });

  it('propagates Magpie headers across multi-page discovery only when enabled and same-origin, and enforces shared total timeout budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-pages-'));
    dirs.push(dir);
    const productStore = openStore(dir);
    const hubStore = new OsmatHubStore();
    const lifecycle = new MagpiePluginLifecycleHost({ dataDir: dir, productStore });

    productStore.updateSettings({
      upstreamBaseUrl: 'https://magpie.example.com/v1',
      upstreamApiKey: 'sk-magpie-pages',
    });
    lifecycle.install({ enabled: true });
    lifecycle.getStoreIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-pages',
    });

    // 1. Same-origin multi-page discovery: both pages carry Magpie headers & enrich magpie_price
    const sameOriginReqs: Array<{ url: string; headers: Record<string, string> }> = [];
    const paginatedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      sameOriginReqs.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (!url.includes('after_id=')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic', magpie_price: { input: 5, output: 25 } }],
            has_more: true,
            last_id: 'anthropic/claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic', magpie_price: { input: 5, output: 25 } },
            { id: 'openai/gpt-5.4-pro', owned_by: 'openai', magpie_price: { input: 10, output: 40 } },
          ],
          has_more: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const enabledRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://magpie.example.com/v1',
      'sk-magpie-pages',
      paginatedFetch,
      {
        useCache: false,
        gatewayAdapter: resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), 'https://magpie.example.com/v1', lifecycle),
      },
    );
    expect(enabledRes.connected).toBe(true);
    expect(enabledRes.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5.4-pro']);
    expect(enabledRes.models[0]?.price).toEqual({ input: 5, output: 25 });
    expect(enabledRes.models[1]?.price).toEqual({ input: 10, output: 40 });
    expect(sameOriginReqs).toHaveLength(2);
    for (const req of sameOriginReqs) {
      expect(req.headers['X-Magpie-Prices']).toBe('1');
      expect(req.headers['X-Magpie-Drawers']).toBe('1');
      expect(req.headers['X-Magpie-Account']).toBe('acct-pages');
    }

    // 2. Disabled plugin multi-page discovery: zero Magpie headers across all pages & no price enrichment
    lifecycle.disable();
    sameOriginReqs.length = 0;
    const disabledRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://magpie.example.com/v1',
      'sk-magpie-pages',
      paginatedFetch,
      {
        useCache: false,
        gatewayAdapter: resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), 'https://magpie.example.com/v1', lifecycle),
      },
    );
    expect(disabledRes.connected).toBe(true);
    expect(disabledRes.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5.4-pro']);
    expect(disabledRes.models.every((m) => m.price === undefined)).toBe(true);
    expect(sameOriginReqs).toHaveLength(2);
    for (const req of sameOriginReqs) {
      expect(req.headers['X-Magpie-Prices']).toBeUndefined();
      expect(req.headers['X-Magpie-Drawers']).toBeUndefined();
      expect(req.headers['X-Magpie-Account']).toBeUndefined();
    }

    // 3. Shared total timeout budget across pages: page 1 consumes part of budget, page 2 exceeds remaining deadline
    lifecycle.enable();
    let pageCalls = 0;
    const slowPage2Fetch: typeof fetch = async (_input, init) => {
      pageCalls += 1;
      if (pageCalls === 1) {
        await new Promise((r) => setTimeout(r, 45));
        return new Response(
          JSON.stringify({
            data: [{ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' }],
            has_more: true,
            last_id: 'anthropic/claude-sonnet-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
          return;
        }
        sig?.addEventListener('abort', () => {
          reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'TimeoutError' }));
        });
      });
    };
    const timedOutRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://magpie.example.com/v1',
      'sk-magpie-pages',
      slowPage2Fetch,
      {
        useCache: false,
        timeoutMs: 90,
        gatewayAdapter: resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), 'https://magpie.example.com/v1', lifecycle),
      },
    );
    expect(timedOutRes.connected).toBe(false);
    expect(timedOutRes.errorCode).toBe('UPSTREAM_TIMEOUT');
    expect(timedOutRes.models).toEqual([]);
    expect(pageCalls).toBe(2);
  });

  it('drops Magpie headers, routing overrides, and price enrichment for in-flight discovery and wire streams when uninstalled mid-flight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-uninstall-'));
    dirs.push(dir);
    const productStore = openStore(dir);
    const hubStore = new OsmatHubStore();
    const lifecycle = new MagpiePluginLifecycleHost({ dataDir: dir, productStore });

    const magpieEndpoint = 'https://magpie.example.com/v1';
    productStore.updateSettings({
      upstreamBaseUrl: magpieEndpoint,
      upstreamApiKey: 'sk-magpie-live',
    });
    lifecycle.install({ enabled: true });
    lifecycle.getStoreIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-inflight',
      cfClientId: 'cf-live-id',
      cfClientSecret: 'cf-live-secret',
    });

    // 1. Multi-page discovery: uninstall fires during page 1 -> page 2 carries zero Magpie headers and final catalog skips magpie_price
    const discoveryHeaders: Array<Record<string, string>> = [];
    const uninstallMidDiscoveryFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      discoveryHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (!url.includes('after_id=')) {
        lifecycle.uninstall();
        return new Response(
          JSON.stringify({
            data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic', magpie_price: { input: 5, output: 25 } }],
            has_more: true,
            last_id: 'anthropic/claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'openai/gpt-5.4-pro', owned_by: 'openai', magpie_price: { input: 10, output: 40 } }],
          has_more: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const discoveryRes = await discoverMagpieModelsReadOnly(
      hubStore,
      magpieEndpoint,
      'sk-magpie-live',
      uninstallMidDiscoveryFetch,
      {
        useCache: false,
        gatewayAdapter: resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), magpieEndpoint, lifecycle),
      },
    );
    expect(discoveryRes.connected).toBe(true);
    expect(discoveryHeaders).toHaveLength(2);
    expect(discoveryHeaders[0]?.['X-Magpie-Prices']).toBe('1');
    expect(discoveryHeaders[0]?.['X-Magpie-Account']).toBe('acct-inflight');
    expect(discoveryHeaders[1]?.['X-Magpie-Prices']).toBeUndefined();
    expect(discoveryHeaders[1]?.['X-Magpie-Drawers']).toBeUndefined();
    expect(discoveryHeaders[1]?.['X-Magpie-Account']).toBeUndefined();
    expect(discoveryHeaders[1]?.['CF-Access-Client-Id']).toBeUndefined();
    expect(discoveryRes.models.every((m) => m.price === undefined)).toBe(true);

    // 2. Re-install and enable, then uninstall mid-flight during a multi-turn wire stream
    lifecycle.install({ enabled: true });
    lifecycle.getStoreIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-stream',
    });
    const model = classifyModel({
      id: 'openai/gpt-4.1',
      owned_by: 'openai',
      native_endpoints: ['/v1/chat/completions'],
    });
    const sseBody =
      'data: {"model":"gpt-4.1-2026","choices":[{"delta":{"content":"ok"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';
    const wireHeaders: Array<Record<string, string>> = [];
    let turnCall = 0;
    const uninstallMidWireFetch: typeof fetch = async (_url, init) => {
      turnCall += 1;
      wireHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (turnCall === 1) {
        lifecycle.uninstall();
      }
      return new Response(sseBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'X-Model': 'ordinary',
          'X-Magpie-Model': 'routed',
          'X-Magpie-Provider': 'magpie-override',
        },
      });
    };
    const streamTurn = attachGatewayAdapterToStreamTurn(
      (wireReq) => streamWireModelTurn({ ...wireReq, fetchImpl: uninstallMidWireFetch }),
      resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), magpieEndpoint, lifecycle),
      magpieEndpoint,
    );

    const turn1 = await streamTurn({
      endpointBase: magpieEndpoint,
      apiKey: 'sk-magpie-live',
      sessionId: 'sess-inflight-1',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'turn 1' }],
      tools: [],
    });
    expect(turn1.ok).toBe(true);
    expect(wireHeaders[0]?.['X-Magpie-Session']).toBe('sess-inflight-1');
    expect(wireHeaders[0]?.['X-Magpie-Account']).toBe('acct-stream');
    // Uninstalled while turn 1 was in-flight -> response route falls back to neutral X-Model / provider
    expect(turn1.resolvedModel).toBe('ordinary');
    expect(turn1.resolvedProvider).toBe('openai');

    const turn2 = await streamTurn({
      endpointBase: magpieEndpoint,
      apiKey: 'sk-magpie-live',
      sessionId: 'sess-inflight-2',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'turn 2' }],
      tools: [],
    });
    expect(turn2.ok).toBe(true);
    expect(wireHeaders[1]?.['X-Magpie-Session']).toBeUndefined();
    expect(wireHeaders[1]?.['X-Magpie-Account']).toBeUndefined();
    expect(turn2.resolvedModel).toBe('ordinary');
    expect(turn2.resolvedProvider).toBe('openai');
  });

  it('reads updated Magpie headers on the next turn after same-origin plugin config or state switches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-switch-'));
    dirs.push(dir);
    const productStore = openStore(dir);
    const hubStore = new OsmatHubStore();
    const lifecycle = new MagpiePluginLifecycleHost({ dataDir: dir, productStore });

    const magpieEndpoint = 'https://magpie.example.com/v1';
    productStore.updateSettings({ upstreamBaseUrl: magpieEndpoint, upstreamApiKey: 'sk-magpie-switch' });
    lifecycle.install({ enabled: true });
    lifecycle.getStoreIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-alpha',
      cfClientId: 'cf-alpha',
      cfClientSecret: 'secret-alpha',
    });

    const model = classifyModel({ id: 'openai/gpt-4.1', owned_by: 'openai', native_endpoints: ['/v1/chat/completions'] });
    const sseBody =
      'data: {"model":"gpt-4.1-2026","choices":[{"delta":{"content":"ok"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';
    const wireHeaders: Array<Record<string, string>> = [];
    const wireFetch: typeof fetch = async (_url, init) => {
      wireHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Magpie-Model': 'routed-gpt' },
      });
    };

    const adapter = resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), magpieEndpoint, lifecycle);
    const streamTurn = attachGatewayAdapterToStreamTurn(
      (wireReq) => streamWireModelTurn({ ...wireReq, fetchImpl: wireFetch }),
      adapter,
      magpieEndpoint,
    );
    const runTurn = (sessionId: string, prompt: string) =>
      streamTurn({
        endpointBase: magpieEndpoint,
        apiKey: 'sk-magpie-switch',
        sessionId,
        model,
        systemBlocks: [],
        messages: [{ role: 'user', content: prompt }],
        tools: [],
      });

    // Turn 1: initial plugin config (acct-alpha)
    expect((await runTurn('sess-sw-1', 'round 1')).ok).toBe(true);
    expect(wireHeaders[0]?.['X-Magpie-Account']).toBe('acct-alpha');
    expect(wireHeaders[0]?.['CF-Access-Client-Id']).toBe('cf-alpha');
    expect(wireHeaders[0]?.['X-Magpie-Session']).toBe('sess-sw-1');

    // Switch plugin headers on the same origin -> next turn immediately reads new headers
    lifecycle.getStoreIfInstalled()!.updateConfig({
      pinnedAccount: 'acct-beta',
      cfClientId: 'cf-beta',
      cfClientSecret: 'secret-beta',
    });
    expect((await runTurn('sess-sw-2', 'round 2')).ok).toBe(true);
    expect(wireHeaders[1]?.['X-Magpie-Account']).toBe('acct-beta');
    expect(wireHeaders[1]?.['CF-Access-Client-Id']).toBe('cf-beta');
    expect(wireHeaders[1]?.['X-Magpie-Session']).toBe('sess-sw-2');

    // Disable then re-enable with a third account on the same origin
    lifecycle.disable();
    expect((await runTurn('sess-sw-3', 'round 3')).ok).toBe(true);
    expect(wireHeaders[2]?.['X-Magpie-Account']).toBeUndefined();
    expect(wireHeaders[2]?.['X-Magpie-Session']).toBeUndefined();

    lifecycle.enable();
    lifecycle.getStoreIfInstalled()!.updateConfig({ pinnedAccount: 'acct-gamma' });
    const discoveryHeaders: Array<Record<string, string>> = [];
    const discoveryFetch: typeof fetch = async (_url, init) => {
      discoveryHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const d1 = await discoverMagpieModelsReadOnly(hubStore, magpieEndpoint, 'sk-magpie-switch', discoveryFetch, {
      useCache: false,
      gatewayAdapter: adapter,
    });
    expect(d1.connected).toBe(true);
    expect(discoveryHeaders[0]?.['X-Magpie-Account']).toBe('acct-gamma');
    expect(discoveryHeaders[0]?.['X-Magpie-Prices']).toBe('1');
  });

  it('paginates multi-page Gemini discovery with adapter gating, cursor progression, and model deduplication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-gemini-pages-'));
    dirs.push(dir);
    const productStore = openStore(dir);
    const hubStore = new OsmatHubStore();
    const lifecycle = new MagpiePluginLifecycleHost({ dataDir: dir, productStore });

    const magpieGeminiBase = 'https://magpie.example.com/v1beta';
    productStore.updateSettings({ upstreamBaseUrl: magpieGeminiBase, upstreamApiKey: 'gem-magpie-key' });
    lifecycle.install({ enabled: true });
    lifecycle.getStoreIfInstalled()!.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-gemini',
    });

    const seenReqs: Array<{ url: string; headers: Record<string, string> }> = [];
    const geminiPaginatedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenReqs.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      const token = new URL(url).searchParams.get('pageToken');
      const body = !token
        ? {
            models: [
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'], magpie_price: { input: 0.15, output: 0.6 } },
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'], magpie_price: { input: 5, output: 25 } },
            ],
            nextPageToken: 'gem-tok-2',
          }
        : {
            models: [
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'], magpie_price: { input: 5, output: 25 } },
              { name: 'models/gemini-2.5-pro-preview', supportedGenerationMethods: ['generateContent'], magpie_price: { input: 6, output: 28 } },
            ],
          };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    // 1. Same-origin Gemini multi-page: preserves pageToken, deduplicates, omits Prices/Drawers, carries Account & enriches price
    const sameOriginRes = await discoverMagpieModelsReadOnly(hubStore, magpieGeminiBase, 'gem-magpie-key', geminiPaginatedFetch, {
      useCache: false,
      gatewayAdapter: resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), magpieGeminiBase, lifecycle),
    });
    expect(sameOriginRes.connected).toBe(true);
    expect(sameOriginRes.models.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-pro-preview']);
    expect(sameOriginRes.models[1]?.price).toEqual({ input: 5, output: 25 });
    expect(sameOriginRes.models[2]?.price).toEqual({ input: 6, output: 28 });
    expect(seenReqs.map((r) => r.url)).toEqual([
      'https://magpie.example.com/v1beta/models?pageSize=100',
      'https://magpie.example.com/v1beta/models?pageSize=100&pageToken=gem-tok-2',
    ]);
    for (const req of seenReqs) {
      expect(req.headers['x-goog-api-key']).toBe('gem-magpie-key');
      expect(req.headers['X-Magpie-Account']).toBe('acct-gemini');
      expect(req.headers['X-Magpie-Prices']).toBeUndefined();
      expect(req.headers['X-Magpie-Drawers']).toBeUndefined();
    }

    // 2. Cross-origin Gemini multi-page: zero Magpie headers and no magpie_price enrichment across both pages
    seenReqs.length = 0;
    const crossOriginGeminiBase = 'https://generativelanguage.googleapis.com/v1beta';
    const crossOriginAdapter = resolveGatewayAdapter(lifecycle.getAdapterIfInstalled(), crossOriginGeminiBase, lifecycle);
    expect(crossOriginAdapter).toBeUndefined();
    const crossOriginRes = await discoverMagpieModelsReadOnly(hubStore, crossOriginGeminiBase, 'gem-google-key', geminiPaginatedFetch, {
      useCache: false,
      gatewayAdapter: crossOriginAdapter,
    });
    expect(crossOriginRes.connected).toBe(true);
    expect(crossOriginRes.models.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-pro-preview']);
    expect(crossOriginRes.models.every((m) => m.price === undefined)).toBe(true);
    expect(seenReqs).toHaveLength(2);
    for (const req of seenReqs) {
      expect(req.headers['x-goog-api-key']).toBe('gem-google-key');
      expect(req.headers['X-Magpie-Account']).toBeUndefined();
      expect(req.headers['X-Magpie-Prices']).toBeUndefined();
      expect(req.headers['X-Magpie-Drawers']).toBeUndefined();
    }
  });
});
