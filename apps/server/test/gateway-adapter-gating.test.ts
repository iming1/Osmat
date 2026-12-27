import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveGatewayAdapter } from '../src/gateway-adapter-resolver.js';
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
      { useCache: false, gatewayAdapter: resolveGatewayAdapter(magpiePluginStore) },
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
    const adapter = resolveGatewayAdapter(magpiePluginStore);
    const magpieRes = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://magpie.example.com/v1',
      'sk-magpie-live',
      fetchStub,
      { useCache: false, gatewayAdapter: adapter },
    );
    expect(magpieRes.connected).toBe(true);
    expect(magpieRes.models[0]?.price).toEqual({ input: 5, output: 25 });
    expect(seenRequests[1]?.headers.Authorization).toBe('Bearer sk-magpie-live');
    expect(seenRequests[1]?.headers['X-Magpie-Prices']).toBe('1');
    expect(seenRequests[1]?.headers['X-Magpie-Drawers']).toBe('1');
    expect(seenRequests[1]?.headers['X-Magpie-Account']).toBe('acct-main');

    // 3. Enabled Magpie adapter targeting mismatched origin -> zero Magpie headers
    await discoverMagpieModelsReadOnly(
      hubStore,
      'https://api.openai.com/v1',
      '',
      fetchStub,
      { useCache: false, gatewayAdapter: adapter },
    );
    expect(seenRequests[2]?.headers.Authorization).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Prices']).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Drawers']).toBeUndefined();
    expect(seenRequests[2]?.headers['X-Magpie-Account']).toBeUndefined();
  });
});
