import { describe, expect, it } from 'vitest';
import {
  buildWireRequestHeaders,
  classifyModel,
  createMagpieGatewayAdapter,
  getDefaultModelCatalog,
  normalizeRawModel,
  streamWireModelTurn,
} from '../src/index.js';

function sseResponse(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', ...headers },
  });
}

describe('Provider-neutral model catalog & GatewayModelAdapter (@osmat/plugins)', () => {
  it('classifies standard models and returns a neutral default catalog without magpie_price or magpie-group', () => {
    const catalog = getDefaultModelCatalog();
    expect(catalog).toHaveLength(5);
    expect(catalog.some((m) => m.id === 'group/fast-flash' || m.provider === 'magpie-group')).toBe(false);
    expect(catalog.every((m) => m.price === undefined)).toBe(true);

    const normalized = normalizeRawModel({
      name: 'models/gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'google',
      inputTokenLimit: 1_000_000,
      outputTokenLimit: 65_536,
      thinking: true,
    });
    expect(normalized?.id).toBe('gemini-2.5-pro');
    const classified = classifyModel(normalized!);
    expect(classified.provider).toBe('google');
    expect(classified.preferredWireApi).toBe('gemini-generate-content');
    expect(classified.tier).toBe('frontier');
    expect(classified.price).toBeUndefined();
  });

  it('omits X-Magpie-Session and auth headers when apiKey is blank and no adapter is attached', () => {
    for (const protocol of [
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'gemini-generate-content',
    ] as const) {
      const headers = buildWireRequestHeaders({
        apiKey: '   ',
        sessionId: 'sess_neutral_1',
        protocol,
        endpointBase: 'https://api.openai.com/v1',
      });
      expect(headers['X-Magpie-Session']).toBeUndefined();
      expect(headers.Authorization).toBeUndefined();
      expect(headers['x-api-key']).toBeUndefined();
      expect(headers['x-goog-api-key']).toBeUndefined();
    }
  });

  it('gates Magpie wire and discovery headers by enabled state and origin match', () => {
    const adapter = createMagpieGatewayAdapter({
      enabled: true,
      matchOrigin: (ep) => ep.startsWith('https://magpie.example.com'),
      resolveBaseHeaders: () => ({ 'X-Magpie-Account': 'acct-1' }),
    });

    const matchedWire = buildWireRequestHeaders({
      apiKey: 'sk-magpie',
      sessionId: 'sess_mp_1',
      protocol: 'openai-completions',
      endpointBase: 'https://magpie.example.com/v1',
      gatewayAdapter: adapter,
    });
    expect(matchedWire.Authorization).toBe('Bearer sk-magpie');
    expect(matchedWire['X-Magpie-Session']).toBe('sess_mp_1');
    expect(matchedWire['X-Magpie-Account']).toBe('acct-1');

    const mismatchedWire = buildWireRequestHeaders({
      apiKey: 'sk-other',
      sessionId: 'sess_mp_1',
      protocol: 'openai-completions',
      endpointBase: 'https://api.openai.com/v1',
      gatewayAdapter: adapter,
    });
    expect(mismatchedWire.Authorization).toBe('Bearer sk-other');
    expect(mismatchedWire['X-Magpie-Session']).toBeUndefined();
    expect(mismatchedWire['X-Magpie-Account']).toBeUndefined();

    expect(
      adapter.buildRequestHeaders?.({
        endpointBase: 'https://magpie.example.com/v1',
        purpose: 'discovery',
        isGeminiNative: false,
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-1',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
    });

    expect(
      adapter.buildRequestHeaders?.({
        endpointBase: 'https://magpie.example.com/v1beta',
        purpose: 'discovery',
        isGeminiNative: true,
      }),
    ).toEqual({
      'X-Magpie-Account': 'acct-1',
    });

    const disabledAdapter = createMagpieGatewayAdapter({ enabled: false });
    expect(
      disabledAdapter.buildRequestHeaders?.({
        endpointBase: 'https://magpie.example.com/v1',
        purpose: 'wire',
        sessionId: 'sess_1',
      }),
    ).toBeUndefined();
  });

  it('streams wire turns without X-Magpie-* in neutral mode and parses x-magpie-* only when Magpie adapter is attached', async () => {
    const model = classifyModel({
      id: 'openai/gpt-4.1',
      owned_by: 'openai',
      native_endpoints: ['/v1/chat/completions'],
    });
    const sseBody =
      'data: {"model":"gpt-4.1-2026","choices":[{"delta":{"content":"hi"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';

    const seenHeaders: Array<Record<string, string>> = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return sseResponse(sseBody, {
        'X-Magpie-Model': 'magpie-routed-model',
        'X-Magpie-Provider': 'magpie-upstream',
        'X-Model': 'standard-x-model',
      });
    };

    const neutral = await streamWireModelTurn({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: '',
      sessionId: 'sess_neutral',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      fetchImpl: fetchStub,
    });
    expect(neutral.ok).toBe(true);
    expect(neutral.resolvedModel).toBe('standard-x-model');
    expect(neutral.resolvedProvider).toBe('openai');
    expect(seenHeaders[0]?.['X-Magpie-Session']).toBeUndefined();
    expect(seenHeaders[0]?.Authorization).toBeUndefined();

    const withMagpie = await streamWireModelTurn({
      endpointBase: 'https://magpie.example.com/v1',
      apiKey: 'mp-secret',
      sessionId: 'sess_magpie',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      gatewayAdapter: createMagpieGatewayAdapter(),
      fetchImpl: fetchStub,
    });
    expect(withMagpie.ok).toBe(true);
    expect(withMagpie.resolvedModel).toBe('magpie-routed-model');
    expect(withMagpie.resolvedProvider).toBe('magpie-upstream');
    expect(seenHeaders[1]?.['X-Magpie-Session']).toBe('sess_magpie');
    expect(seenHeaders[1]?.Authorization).toBe('Bearer mp-secret');
  });

  it('rejects partial or invalid magpie_price payloads while preserving explicit free { input: 0, output: 0 } models', () => {
    const adapter = createMagpieGatewayAdapter({ enabled: true });
    const base = classifyModel({ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' });

    const partialPayloads = [
      { cache_read: 0.5 },
      { input: 5 },
      { output: 25 },
      { input: -1, output: 10 },
      { input: 5, output: Number.NaN },
      { input: Number.POSITIVE_INFINITY, output: 25 },
    ];
    for (const magpie_price of partialPayloads) {
      const enriched = adapter.enrichModelDescriptor?.(base, { magpie_price });
      expect(enriched?.price).toBeUndefined();
    }

    const freeModel = adapter.enrichModelDescriptor?.(base, { magpie_price: { input: 0, output: 0 } });
    expect(freeModel?.price).toEqual({ input: 0, output: 0 });

    const validWithBadCache = adapter.enrichModelDescriptor?.(base, {
      magpie_price: { input: 5, output: 25, cache_read: -0.5, cache_write: Number.NaN },
    });
    expect(validWithBadCache?.price).toEqual({ input: 5, output: 25 });
  });
});
