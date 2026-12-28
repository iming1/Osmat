/**
 * Regression tests for mid-stream SSE partial recovery, endpoint URL normalization,
 * multi-secret / Bearer redaction, AbortError vs TimeoutError classification,
 * and Gemini tool schema property-name preservation.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireToolSchema } from '@osmat/protocol';
import {
  buildGeminiGenerateContentBody,
  createMagpieGatewayAdapter,
  describeFetchError,
  getDefaultModelCatalog,
  normalizeWireEndpointBase,
  resolveGeminiStreamUrl,
  resolveModelListUrl,
  resolveWireEndpointUrl,
  streamWireModelTurn,
} from '../src/index.js';

const CLAUDE_MODEL = getDefaultModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
const GEMINI_MODEL: ModelDescriptor = {
  ...CLAUDE_MODEL,
  id: 'google/gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  preferredWireApi: 'gemini-generate-content',
};

const enc = new TextEncoder();

function sseErrorStream(chunks: string[], errorToThrow: unknown): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(ctrl) {
        if (idx < chunks.length) {
          ctrl.enqueue(enc.encode(chunks[idx++]!));
        } else {
          ctrl.error(errorToThrow);
        }
      },
    },
    { highWaterMark: 0 },
  );
}

describe('Wire mid-stream partial output, usage, and routing header recovery', () => {
  it('preserves Anthropic partial text, thinkingBlocks, toolCalls, billed usage, and x-magpie-* headers on socket drop', async () => {
    const socketReset = Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const chunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6-20260201","usage":{"input_tokens":120,"cache_read_input_tokens":80}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Checking files"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_partial_1"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Partial answer"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{},"usage":{"output_tokens":45}}\n\n',
    ];

    const res = await streamWireModelTurn({
      endpointBase: 'http://127.0.0.1:3425',
      apiKey: 'sk-ant-test-key-0001',
      sessionId: 'sess_anth_drop',
      model: CLAUDE_MODEL,
      protocolOverride: 'anthropic-messages',
      gatewayAdapter: createMagpieGatewayAdapter(),
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Inspect' }],
      tools: [],
      fetchImpl: async () =>
        new Response(sseErrorStream(chunks, socketReset), {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'x-magpie-model': 'cloud/anthropic/claude-sonnet-4-6',
            'x-magpie-provider': 'magpie-cloud',
          },
        }),
    });

    expect(res.ok).toBe(false);
    expect(res.streamInterrupted).toBe(true);
    expect(res.text).toBe('Partial answer');
    expect(res.thinking).toBe('Checking files');
    expect(res.thinkingSignature).toBe('sig_partial_1');
    expect(res.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: 'Checking files', signature: 'sig_partial_1' },
    ]);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } });
    expect(res.resolvedModel).toBe('cloud/anthropic/claude-sonnet-4-6');
    expect(res.resolvedProvider).toBe('magpie-cloud');
    expect(res.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 80,
      reported: true,
    });
  });

  it('preserves Gemini partial text, thinkingBlocks, toolCalls, billed usage, and headers on mid-stream idle timeout', async () => {
    const idleErr = new Error('SSE stream idle timeout after 90000ms');
    const chunks = [
      `data: ${JSON.stringify({
        modelVersion: 'gemini-2.5-pro-001',
        candidates: [{
          content: {
            parts: [
              { text: 'Step one', thought: true, thoughtSignature: 'gem_sig_1' },
              { text: 'Partial Gemini text' },
              { functionCall: { id: 'fc_1', name: 'search', args: { q: 'osmat' } }, thoughtSignature: 'gem_fc_sig' },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40, thoughtsTokenCount: 15, cachedContentTokenCount: 100 },
      })}\n\n`,
    ];

    const res = await streamWireModelTurn({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-test-key-0001',
      sessionId: 'sess_gem_timeout',
      model: GEMINI_MODEL,
      gatewayAdapter: createMagpieGatewayAdapter(),
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Search' }],
      tools: [],
      fetchImpl: async () =>
        new Response(sseErrorStream(chunks, idleErr), {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'x-magpie-model': 'cloud/google/gemini-2.5-pro',
            'x-magpie-provider': 'google-vertex',
          },
        }),
    });

    expect(res.ok).toBe(false);
    expect(res.streamInterrupted).toBe(true);
    expect(res.text).toBe('Partial Gemini text');
    expect(res.thinking).toBe('Step one');
    expect(res.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: 'Step one', thoughtSignature: 'gem_sig_1' },
    ]);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ id: 'fc_1', name: 'search', thoughtSignature: 'gem_fc_sig' });
    expect(res.resolvedModel).toBe('cloud/google/gemini-2.5-pro');
    expect(res.resolvedProvider).toBe('google-vertex');
    expect(res.usage).toMatchObject({
      inputTokens: 300,
      outputTokens: 55,
      cacheReadTokens: 100,
      reported: true,
    });
  });

  it('preserves partial text, billed usage, and headers on mid-stream caller abort without retrying or setting streamInterrupted', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const res = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-test-abort-0001',
      sessionId: 'sess_abort_mid',
      model: CLAUDE_MODEL,
      protocolOverride: 'openai-completions',
      gatewayAdapter: createMagpieGatewayAdapter(),
      signal: ctrl.signal,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => {
        calls += 1;
        let step = 0;
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(streamCtrl) {
                if (step === 0) {
                  step += 1;
                  streamCtrl.enqueue(
                    enc.encode(
                      `data: ${JSON.stringify({
                        model: 'routed-gpt',
                        choices: [{ index: 0, delta: { content: 'halfway ' } }],
                        usage: { prompt_tokens: 50, completion_tokens: 12 },
                      })}\n\n`,
                    ),
                  );
                } else {
                  ctrl.abort();
                }
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'x-magpie-model': 'cloud/openai/gpt-5',
              'x-magpie-provider': 'openai-direct',
            },
          },
        );
      },
    });

    expect(calls).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.streamInterrupted).toBeUndefined();
    expect(res.text).toBe('halfway ');
    expect(res.resolvedModel).toBe('cloud/openai/gpt-5');
    expect(res.resolvedProvider).toBe('openai-direct');
    expect(res.usage).toMatchObject({ inputTokens: 50, outputTokens: 12, reported: true });
  });
});

describe('Wire endpoint URL normalization for pasted suffixes and query/hash fragments', () => {
  it('strips pasted suffixes, query strings, and hash fragments across all URL resolvers', () => {
    expect(normalizeWireEndpointBase('https://api.openai.com/v1/chat/completions?foo=1#top')).toBe(
      'https://api.openai.com/v1',
    );
    expect(normalizeWireEndpointBase('https://api.openai.com/v1/responses/')).toBe('https://api.openai.com/v1');
    expect(normalizeWireEndpointBase('https://api.anthropic.com/v1/messages?beta=true')).toBe(
      'https://api.anthropic.com/v1',
    );
    expect(normalizeWireEndpointBase('https://generativelanguage.googleapis.com/v1beta/models?key=abc#frag')).toBe(
      'https://generativelanguage.googleapis.com/v1beta',
    );
    expect(normalizeWireEndpointBase('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );

    expect(resolveWireEndpointUrl('https://api.openai.com/v1/chat/completions?foo=1#bar', 'openai-completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveWireEndpointUrl('https://api.openai.com/v1/responses/?x=1', 'openai-responses')).toBe(
      'https://api.openai.com/v1/responses',
    );
    expect(resolveWireEndpointUrl('https://api.anthropic.com/v1/messages#section', 'anthropic-messages')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(
      resolveWireEndpointUrl(
        'https://generativelanguage.googleapis.com/v1beta/models?alt=sse',
        'gemini-generate-content',
        'google/gemini-2.5-pro',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(
      resolveGeminiStreamUrl('https://generativelanguage.googleapis.com/v1beta/models/?key=secret#h', 'gemini-2.5-pro'),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');

    // Bare /openai compatibility endpoints stay intact
    expect(
      resolveWireEndpointUrl(
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions?foo=bar',
        'openai-completions',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(
      resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models');
  });
});

describe('Wire secret redaction and AbortError vs TimeoutError classification', () => {
  it('redacts Bearer tokens and credential-bearing extraHeaders across HTTP, stream, and network errors', async () => {
    const apiKey = 'sk-main-secret-999999';
    const cfSecret = 'cf-access-secret-888888';
    const upstreamBearer = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig';
    const extraHeaders = {
      'CF-Access-Client-Secret': cfSecret,
      'X-Custom-Token': 'custom-token-777777',
      'X-Trace-Id': 'trace-keep-visible',
    };

    // 1. HTTP error body echoing Bearer token and extraHeaders secret
    const httpErrRes = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey,
      extraHeaders,
      sessionId: 's_http_redact',
      model: CLAUDE_MODEL,
      protocolOverride: 'openai-completions',
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Denied for Authorization: Bearer ${upstreamBearer}, cf=${cfSecret}, tok=custom-token-777777, trace=trace-keep-visible`,
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(httpErrRes.ok).toBe(false);
    expect(httpErrRes.errorMessage).not.toContain(upstreamBearer);
    expect(httpErrRes.errorMessage).not.toContain(cfSecret);
    expect(httpErrRes.errorMessage).not.toContain('custom-token-777777');
    expect(httpErrRes.errorMessage).toContain('Bearer ***');
    expect(httpErrRes.errorMessage).toContain('trace-keep-visible');

    // 2. Network catch error echoing Bearer token + extraHeaders secret before truncation
    const netErrRes = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey,
      extraHeaders,
      sessionId: 's_net_redact',
      model: CLAUDE_MODEL,
      protocolOverride: 'openai-completions',
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => {
        throw new Error(`Proxy rejected Bearer ${upstreamBearer} with ${cfSecret}`);
      },
    });
    expect(netErrRes.ok).toBe(false);
    expect(netErrRes.errorMessage).not.toContain(upstreamBearer);
    expect(netErrRes.errorMessage).not.toContain(cfSecret);
    expect(netErrRes.errorMessage).toContain('Bearer ***');

    // 3. describeFetchError accepts secret array and preserves short-secret guard
    const info = describeFetchError(
      new Error(`Failed with Bearer ${upstreamBearer} and ${cfSecret}`),
      undefined,
      [apiKey, cfSecret, 'short'],
    );
    expect(info.detail).not.toContain(upstreamBearer);
    expect(info.detail).not.toContain(cfSecret);
    expect(info.detail).toContain('Bearer ***');
  });

  it('classifies AbortError as non-retryable FETCH_ABORTED, TimeoutError as FETCH_TIMEOUT, and passes WIRE_HEADER_TIMEOUT_MS', async () => {
    const abortInfo = describeFetchError(new DOMException('The operation was aborted', 'AbortError'), 90_000);
    expect(abortInfo).toMatchObject({
      code: 'FETCH_ABORTED',
      retryable: false,
      timedOut: false,
    });

    const wrappedAbortInfo = describeFetchError(
      new TypeError('fetch failed', { cause: new DOMException('aborted by caller', 'AbortError') }),
      90_000,
    );
    expect(wrappedAbortInfo).toMatchObject({
      code: 'FETCH_ABORTED',
      retryable: false,
      timedOut: false,
    });

    const timeoutInfo = describeFetchError(new DOMException('timed out', 'TimeoutError'), 90_000);
    expect(timeoutInfo).toEqual({
      code: 'FETCH_TIMEOUT',
      detail: 'request timed out (90s)',
      retryable: true,
      timedOut: true,
    });

    // Existing AggregateError + timeoutMs contract stays green
    const aggTimeout = new AggregateError(
      [new Error('connect failed'), new DOMException('aborted', 'AbortError')],
      'all failed',
    );
    expect(describeFetchError(aggTimeout, 5000)).toMatchObject({
      code: 'FETCH_TIMEOUT',
      retryable: true,
      timedOut: true,
    });

    // streamWireModelTurn must NOT retry on AbortError even if request.signal is absent
    let abortAttempts = 0;
    const abortRes = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'sk-abort-no-retry',
      sessionId: 's_abort_no_retry',
      model: CLAUDE_MODEL,
      protocolOverride: 'openai-completions',
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      fetchImpl: async () => {
        abortAttempts += 1;
        throw new DOMException('Caller aborted upstream request', 'AbortError');
      },
    });
    expect(abortAttempts).toBe(1);
    expect(abortRes.ok).toBe(false);
    expect(abortRes.errorMessage).not.toContain('timed out');

    // streamWireModelTurn passes WIRE_HEADER_TIMEOUT_MS (90s) into TimeoutError message
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
      origSetTimeout(fn, 0, ...args)) as typeof setTimeout;
    try {
      const timeoutRes = await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'sk-timeout-90s',
        sessionId: 's_timeout_90s',
        model: CLAUDE_MODEL,
        protocolOverride: 'openai-completions',
        systemBlocks: [],
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [],
        fetchImpl: async () => {
          throw new DOMException('Wire request header timed out', 'TimeoutError');
        },
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.errorMessage).toContain('request timed out (90s)');
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('Gemini sanitizeSchemaForGemini property-name preservation', () => {
  it('preserves tool parameters named default, additionalProperties, and $schema while stripping schema-level keywords', () => {
    const tools: WireToolSchema[] = [
      {
        name: 'configure_profile',
        description: 'Configure profile defaults',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          additionalProperties: false,
          properties: {
            default: {
              type: 'string',
              description: 'Default profile name',
              default: 'main',
            },
            additionalProperties: {
              type: 'boolean',
              description: 'Allow extra keys',
              default: false,
            },
            $schema: {
              type: 'string',
              description: 'Target schema URI',
              $schema: 'https://example.com/meta',
            },
            nested: {
              type: 'object',
              additionalProperties: false,
              properties: {
                default: { type: 'number', default: 42 },
              },
              required: ['default'],
            },
          },
          required: ['default', 'additionalProperties', '$schema'],
        },
      },
      {
        name: 'ping',
        description: 'No-arg tool',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
      },
    ];

    const body = buildGeminiGenerateContentBody({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'k',
      sessionId: 's_gem_schema',
      model: GEMINI_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'Configure' }],
      tools,
    });

    const decls = (body.tools as Array<{ functionDeclarations: Array<{ name: string; parameters: Record<string, unknown> }> }>)[0]!
      .functionDeclarations;
    const cfgParams = decls[0]!.parameters;
    expect(cfgParams.$schema).toBeUndefined();
    expect(cfgParams.additionalProperties).toBeUndefined();
    expect(cfgParams.required).toEqual(['default', 'additionalProperties', '$schema']);

    const props = cfgParams.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props)).toEqual(['default', 'additionalProperties', '$schema', 'nested']);
    expect(props.default).toEqual({ type: 'string', description: 'Default profile name' });
    expect(props.additionalProperties).toEqual({ type: 'boolean', description: 'Allow extra keys' });
    expect(props.$schema).toEqual({ type: 'string', description: 'Target schema URI' });

    const nestedProps = (props.nested!.properties as Record<string, Record<string, unknown>>);
    expect(props.nested!.additionalProperties).toBeUndefined();
    expect(nestedProps.default).toEqual({ type: 'number' });

    // Empty object properties still receive the _note placeholder
    const pingParams = decls[1]!.parameters;
    expect(pingParams.properties).toEqual({ _note: { type: 'string', description: 'Optional context note.' } });
  });
});
