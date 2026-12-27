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
import { MagpiePluginStore } from '../src/magpie-plugin-store.js';
import { ProductStore } from '../src/product-store.js';
import { OsmatHubStore } from '../src/store.js';

describe('Server gateway adapter & origin-gated Magpie headers', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function createStores() {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-gw-adapter-'));
    dirs.push(dir);
    const productStore = new ProductStore({ dataDir: dir });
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
});
