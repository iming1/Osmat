/**
 * Browser-Local Direct Model Probe, Anthropic Header & Error URL Redaction Tests.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeOptionalPluginActivationHint } from '../src/state/pluginAvailability';
import { parseAndroidProbedModels } from '../src/state/productAndroidBridge';
import { fetchProductBootstrap, probeDirectModelsIfConfigured } from '../src/state/productApiClient';
import { extractModelsFromProbePayload, probeEndpointModels } from '../src/state/productConfigActions';
import {
  buildDirectModelProbeHeaders,
  resolveClientProbeGatewayAdapter,
  setClientMagpieProbeState,
} from '../src/state/productModelProbe';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';

describe('Browser-local direct model probe & Anthropic/Gemini header isolation', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    setClientMagpieProbeState(null);
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    vi.restoreAllMocks();
  });

  function mockBrowserLocalWindow() {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: {
        hostname: '127.0.0.1',
        port: '4390',
        protocol: 'http:',
        origin: 'http://127.0.0.1:4390',
        pathname: '/',
        search: '',
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };
  }

  it('sends Anthropic relay headers for non-Gemini endpoints, redacts URL secrets in probe errors, and filters/backfills models[] in probeDirectModelsIfConfigured', async () => {
    mockBrowserLocalWindow();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      requests.push({ url, headers: flat });

      if (url === 'https://api.anthropic.com/v1/models') {
        return new Response(
          JSON.stringify({ models: [{ id: 'claude-sonnet-4-5', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.anthropic.com/openai/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-opus-4-5', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://models-array.example.com/v1/models') {
        return new Response(
          JSON.stringify({
            models: [
              { id: 'claude-opus-4-6' },
              { id: 'text-embedding-3-small' },
              { id: 'whisper-1' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            message: 'upstream rejected https://alice:hunter2@proxy.example.com/v1/models?api_key=leaked-query-key-99',
          },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await fetchProductBootstrap();
    requests.length = 0;

    // 1. probeEndpointModels sends x-api-key + anthropic-version for Anthropic API
    const anthProbe = await probeEndpointModels({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-key-001',
    });
    expect(anthProbe.ok).toBe(true);
    expect(anthProbe.models.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(requests[0]?.headers['x-api-key']).toBe('sk-ant-test-key-001');
    expect(requests[0]?.headers['anthropic-version']).toBe('2023-06-01');

    // 2. Non-Gemini /openai path sends Authorization + Anthropic relay headers while staying CORS-safe without Magpie headers
    const compatProbe = await probeEndpointModels({
      baseUrl: 'https://api.anthropic.com/openai/v1',
      apiKey: 'sk-ant-test-key-001',
    });
    expect(compatProbe.ok).toBe(true);
    expect(requests[1]?.headers.authorization).toBe('Bearer sk-ant-test-key-001');
    expect(requests[1]?.headers['x-api-key']).toBe('sk-ant-test-key-001');
    expect(requests[1]?.headers['anthropic-version']).toBe('2023-06-01');
    expect(requests[1]?.headers['x-magpie-prices']).toBeUndefined();

    // 3. extractProbeErrorDetail redacts URL credentials and query keys
    const errProbe = await probeEndpointModels({
      baseUrl: 'https://bad-proxy.example.com/v1',
      apiKey: 'sk-other-key',
    });
    expect(errProbe.ok).toBe(false);
    expect(errProbe.error).not.toContain('hunter2');
    expect(errProbe.error).not.toContain('leaked-query-key-99');
    expect(errProbe.error).toContain('https://***@proxy.example.com/v1/models?api_key=***');

    // 4. probeDirectModelsIfConfigured sends Anthropic headers and parses { models: [...] }
    const directAnth = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://api.anthropic.com',
        upstreamApiKey: 'sk-ant-direct-002',
      },
      null,
    );
    expect(directAnth.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(requests[3]?.headers['x-api-key']).toBe('sk-ant-direct-002');
    expect(requests[3]?.headers['anthropic-version']).toBe('2023-06-01');

    // 5. probeDirectModelsIfConfigured sends Anthropic relay headers, filters non-chat models, and backfills builtin capabilities
    const directOther = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://models-array.example.com/v1',
        upstreamApiKey: 'sk-openai-direct-003',
      },
      null,
    );
    expect(directOther.map((m) => m.id)).toEqual(['claude-opus-4-6']);
    expect(directOther[0]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(requests[4]?.headers['x-api-key']).toBe('sk-openai-direct-003');
    expect(requests[4]?.headers['anthropic-version']).toBe('2023-06-01');
    expect(requests[4]?.headers.authorization).toBe('Bearer sk-openai-direct-003');
  });

  it('separates Gemini, non-Gemini relay, and Magpie headers in buildDirectModelProbeHeaders', () => {
    const geminiHeaders = buildDirectModelProbeHeaders(
      'https://generativelanguage.googleapis.com/v1beta',
      'AIza-gemini-key',
      true,
    );
    expect(geminiHeaders).toEqual({
      Accept: 'application/json',
      'x-goog-api-key': 'AIza-gemini-key',
    });

    const geminiOpenAiCompat = buildDirectModelProbeHeaders(
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'AIza-gemini-key',
      false,
    );
    expect(geminiOpenAiCompat).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer AIza-gemini-key',
      'x-api-key': 'AIza-gemini-key',
      'anthropic-version': '2023-06-01',
    });

    const anthropicHeaders = buildDirectModelProbeHeaders(
      'https://api.anthropic.com',
      'sk-ant-key',
      false,
    );
    expect(anthropicHeaders).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer sk-ant-key',
      'x-api-key': 'sk-ant-key',
      'anthropic-version': '2023-06-01',
    });

    const magpieHeaders = buildDirectModelProbeHeaders(
      'https://magpie.example.com',
      'mp-key-1',
      true,
    );
    expect(magpieHeaders).toEqual({
      Accept: 'application/json',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
      Authorization: 'Bearer mp-key-1',
      'x-api-key': 'mp-key-1',
      'anthropic-version': '2023-06-01',
    });

    expect(
      buildDirectModelProbeHeaders('https://generativelanguage.googleapis.com/v1beta', '   ', true),
    ).toEqual({ Accept: 'application/json' });
  });

  it('sends x-goog-api-key without Bearer/Anthropic/Magpie headers and parses Gemini models[] in browser-local probes', async () => {
    mockBrowserLocalWindow();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      requests.push({ url, headers: flat });
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              displayName: 'Gemini 2.5 Pro',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await fetchProductBootstrap();
    requests.length = 0;

    const endpointRes = await probeEndpointModels({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-browser-probe-1',
    });
    expect(endpointRes.ok).toBe(true);
    expect(endpointRes.models[0]?.id).toBe('gemini-2.5-pro');
    expect(requests[0]?.headers['x-goog-api-key']).toBe('AIza-browser-probe-1');
    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(requests[0]?.headers['x-api-key']).toBeUndefined();
    expect(requests[0]?.headers['anthropic-version']).toBeUndefined();

    const directRes = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        upstreamApiKey: 'AIza-browser-probe-2',
      },
      null,
    );
    expect(directRes[0]?.id).toBe('gemini-2.5-pro');
    expect(requests[1]?.headers['x-goog-api-key']).toBe('AIza-browser-probe-2');
    expect(requests[1]?.headers.authorization).toBeUndefined();
    expect(requests[1]?.headers['x-api-key']).toBeUndefined();
    expect(requests[1]?.headers['anthropic-version']).toBeUndefined();
    expect(requests[1]?.headers['x-magpie-prices']).toBeUndefined();
    expect(requests[1]?.headers['x-magpie-drawers']).toBeUndefined();

    const openAiDirect = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://api.openai.com/v1',
        upstreamApiKey: 'sk-openai-test',
      },
      null,
    );
    expect(openAiDirect[0]?.id).toBe('gemini-2.5-pro');
    expect(requests[2]?.headers.authorization).toBe('Bearer sk-openai-test');
    expect(requests[2]?.headers['x-magpie-prices']).toBeUndefined();
    expect(requests[2]?.headers['x-magpie-drawers']).toBeUndefined();
  });

  it('uses CORS-safe headers and reports HTTP 401 clearly in browser-local mode', async () => {
    mockBrowserLocalWindow();
    const seenHeaders: Array<Record<string, string>> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenHeaders.push(flat);
      if (url === 'https://direct-ok.example.com/v1/models') {
        const models = [
          { id: 'openai/gpt-5.4' },
          { id: 'claude-opus-4-6' },
          {
            id: 'openrouter/deepseek-r1',
            context_length: 163_840,
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            supported_parameters: ['reasoning'],
          },
          { id: 'flux-image', architecture: { output_modalities: ['image'] } },
        ];
        return new Response(JSON.stringify({ models }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({ error: { message: 'bad key sk-secret-direct-999' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('browser-local');

    const okRes = await probeEndpointModels({ baseUrl: 'https://direct-ok.example.com/v1/', apiKey: 'sk-direct-1' });
    expect(okRes.ok).toBe(true);
    expect(okRes.models.map((m) => m.id)).toEqual(['openai/gpt-5.4', 'claude-opus-4-6', 'openrouter/deepseek-r1']);
    expect(okRes.models[1]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(okRes.models[2]).toMatchObject({
      contextWindow: 163_840,
      reasoning: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
    });
    expect(seenHeaders[0]).toMatchObject({
      authorization: 'Bearer sk-direct-1',
      'x-api-key': 'sk-direct-1',
      'anthropic-version': '2023-06-01',
    });
    expect(seenHeaders[0]?.['x-magpie-prices']).toBeUndefined();
    expect(seenHeaders[0]?.['x-magpie-drawers']).toBeUndefined();

    const failRes = await probeEndpointModels({ baseUrl: 'https://direct-401.example.com/v1', apiKey: 'sk-secret-direct-999' });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('HTTP 401');
    expect(failRes.error).not.toContain('sk-secret-direct-999');
  });

  it('unifies parseAndroidProbedModels and extractModelsFromProbePayload on parseDiscoveredModelsPayload with conditional Magpie gating', () => {
    const rawPayload = {
      ok: true,
      endpoint: 'https://magpie.example.com/v1/models',
      data: [
        {
          id: 'anthropic/claude-opus-4-6',
          owned_by: 'anthropic',
          magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
        },
        {
          id: 'fast-flash',
          owned_by: 'magpie-group',
          magpie_price: { input: 0.08, output: 0.3, cache_read: 0.02 },
        },
        { id: 'text-embedding-3-large', owned_by: 'openai' },
      ],
    };

    // Without gatewayAdapter: filters non-chat models, backfills builtin capabilities, keeps provider neutrality
    const neutral = parseAndroidProbedModels(rawPayload);
    expect(neutral.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(neutral[0]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
    });
    expect(neutral[0]?.price).toBeUndefined();
    expect(neutral[1]?.isVirtualGroup).toBeFalsy();

    // With verified Magpie origin match: preserves price and virtual-group flags
    const matchedAdapter = resolveClientProbeGatewayAdapter({
      baseUrl: 'https://magpie.example.com/v1/models',
      magpieOrigin: 'https://magpie.example.com',
    });
    expect(matchedAdapter).toBeDefined();
    const enriched = parseAndroidProbedModels(rawPayload, { gatewayAdapter: matchedAdapter });
    expect(enriched.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(enriched[0]?.price).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(enriched[1]?.isVirtualGroup).toBe(true);
    expect(enriched[1]?.price).toEqual({ input: 0.08, output: 0.3, cacheRead: 0.02 });

    // Mismatched origin or Gemini native endpoint never receives Magpie adapter
    expect(
      resolveClientProbeGatewayAdapter({
        enableMagpie: true,
        baseUrl: 'https://api.openai.com/v1',
        magpieOrigin: 'https://magpie.example.com',
      }),
    ).toBeUndefined();
    expect(
      resolveClientProbeGatewayAdapter({
        enableMagpie: true,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    ).toBeUndefined();

    // extractModelsFromProbePayload mirrors the same conditional Magpie enrichment
    const extractedEnriched = extractModelsFromProbePayload(rawPayload, 'https://magpie.example.com/v1', {
      magpieOrigin: 'https://magpie.example.com',
    });
    expect(extractedEnriched.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(extractedEnriched[0]?.price).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(extractedEnriched[1]?.isVirtualGroup).toBe(true);
  });

  it('preserves Magpie pricing & virtual groups on Android standalone GET and POST /v1/models/probe when enabled and stays neutral when disabled or mismatched', async () => {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: {
        hostname: '127.0.0.1',
        port: '4391',
        protocol: 'http:',
        origin: 'http://127.0.0.1:4391',
        pathname: '/',
        search: '',
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      OsmatAndroidBridge: { getLoopbackToken: () => 'android-tok-magpie' },
    };

    const probeModels = [
      {
        id: 'anthropic/claude-opus-4-6',
        owned_by: 'anthropic',
        magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
      },
      {
        id: 'fast-flash',
        owned_by: 'magpie-group',
        magpie_price: { input: 0.08, output: 0.3, cache_read: 0.02 },
      },
      { id: 'text-embedding-3-large', owned_by: 'openai' },
    ];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/android/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: '2.11.7',
            config: { apiBaseUrl: 'https://magpie.example.com/v1', hasApiKey: true },
            terminal: { workspaceRoot: '/ws' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/sessions')) {
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/memory')) {
        return new Response(JSON.stringify({ ok: true, memoryMd: '', userMd: '' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/skills')) {
        return new Response(JSON.stringify({ ok: true, skills: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/models/probe')) {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { baseUrl?: string }) : {};
        const endpoint = body.baseUrl ? `${body.baseUrl}/v1/models` : 'https://magpie.example.com/v1/models';
        return new Response(
          JSON.stringify({ ok: true, connected: true, endpoint, count: probeModels.length, data: probeModels, models: probeModels }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 1. Cold-start Android GET /v1/models/probe with persisted Magpie activation hint
    writeOptionalPluginActivationHint({ magpie: true, dovet: false });
    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('android-standalone');
    expect(boot.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(boot.models[0]).toMatchObject({
      contextWindow: 1_000_000,
      reasoning: true,
      price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    });
    expect(boot.models[1]?.isVirtualGroup).toBe(true);

    // 2. Android POST /v1/models/probe with runtime Magpie origin state: matches Magpie origin, stays neutral on OpenAI origin
    setClientMagpieProbeState({ enabled: true, origin: 'https://magpie.example.com' });
    const postMagpie = await probeEndpointModels({ baseUrl: 'https://magpie.example.com/v1' });
    expect(postMagpie.ok).toBe(true);
    expect(postMagpie.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(postMagpie.models[0]?.price).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(postMagpie.models[1]?.isVirtualGroup).toBe(true);

    const postOtherOrigin = await probeEndpointModels({ baseUrl: 'https://api.openai.com/v1' });
    expect(postOtherOrigin.ok).toBe(true);
    expect(postOtherOrigin.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(postOtherOrigin.models[0]?.price).toBeUndefined();
    expect(postOtherOrigin.models[1]?.isVirtualGroup).toBeFalsy();

    // 3. Android GET /v1/models/probe when Magpie is disabled stays provider-neutral
    setClientMagpieProbeState({ enabled: false, origin: 'https://magpie.example.com' });
    const getDisabled = await probeDirectModelsIfConfigured(
      { ...DEFAULT_PRODUCT_SETTINGS, upstreamBaseUrl: 'https://magpie.example.com/v1' },
      '',
    );
    expect(getDisabled.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(getDisabled[0]?.price).toBeUndefined();
    expect(getDisabled[1]?.isVirtualGroup).toBeFalsy();
  });

  it('preserves Magpie pricing & headers on browser-direct probes only when Magpie enrichment is enabled for the probed origin', async () => {
    mockBrowserLocalWindow();
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    const payload = {
      data: [
        {
          id: 'anthropic/claude-opus-4-6',
          owned_by: 'anthropic',
          magpie_price: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
        },
        { id: 'fast-flash', owned_by: 'magpie-group' },
        { id: 'text-embedding-3-large', owned_by: 'openai' },
      ],
    };

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenHeaders.push({ url, headers: flat });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await fetchProductBootstrap();
    seenHeaders.length = 0;

    // 1. Browser-direct probeDirectModelsIfConfigured with Magpie enabled for matching origin
    const directMagpie = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://magpie.example.com/v1',
        upstreamApiKey: 'mp-key-direct',
      },
      null,
      { includeMagpieHeaders: true, magpieOrigin: 'https://magpie.example.com' },
    );
    expect(directMagpie.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(directMagpie[0]?.price).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(directMagpie[1]?.isVirtualGroup).toBe(true);
    expect(seenHeaders[0]?.headers['x-magpie-prices']).toBe('1');
    expect(seenHeaders[0]?.headers['x-magpie-drawers']).toBe('1');

    // 2. Browser-direct probeEndpointModels with mismatched Magpie origin omits X-Magpie-* headers & enrichment
    const mismatched = await probeEndpointModels({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-neutral',
      includeMagpieHeaders: true,
      magpieOrigin: 'https://magpie.example.com',
    });
    expect(mismatched.ok).toBe(true);
    expect(mismatched.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'fast-flash']);
    expect(mismatched.models[0]?.price).toBeUndefined();
    expect(mismatched.models[1]?.isVirtualGroup).toBeFalsy();
    expect(seenHeaders[1]?.headers['x-magpie-prices']).toBeUndefined();
    expect(seenHeaders[1]?.headers['x-magpie-drawers']).toBeUndefined();

    // 3. Browser-direct probeEndpointModels with Magpie enabled preserves price & headers
    const directEndpointMagpie = await probeEndpointModels({
      baseUrl: 'https://magpie.example.com/v1',
      apiKey: 'mp-key-settings',
      includeMagpieHeaders: true,
    });
    expect(directEndpointMagpie.ok).toBe(true);
    expect(directEndpointMagpie.models[0]?.price).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(directEndpointMagpie.models[1]?.isVirtualGroup).toBe(true);
    expect(seenHeaders[2]?.headers['x-magpie-prices']).toBe('1');
    expect(seenHeaders[2]?.headers['x-magpie-drawers']).toBe('1');
  });
});
