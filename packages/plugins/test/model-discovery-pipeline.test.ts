/**
 * Isomorphic Model Discovery Pipeline Tests (`model-discovery-pipeline.test.ts`).
 * Verifies payload extraction, Gemini enrichment/filtering, OpenRouter metadata,
 * builtin capability backfill, pre-classified descriptor preservation, and probe headers.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  backfillModelDescriptorFromBuiltin,
  buildModelProbeHeaders,
  classifyMagpieModel,
  extractRawModelsPayload,
  findBuiltinModelMatch,
  getBuiltinModelCatalog,
  isChatCapableDiscoveredModel,
  normalizeDiscoveredRawModel,
  parseDiscoveredModelsPayload,
} from '../src/index.js';

describe('@osmat/plugins model-discovery-pipeline', () => {
  it('extracts raw model arrays from data[], models[], and top-level arrays', () => {
    expect(extractRawModelsPayload({ data: [{ id: 'a' }] })).toEqual([{ id: 'a' }]);
    expect(extractRawModelsPayload({ models: [{ name: 'models/b' }] })).toEqual([{ name: 'models/b' }]);
    expect(extractRawModelsPayload(['c'])).toEqual(['c']);
    expect(extractRawModelsPayload({ ok: true })).toBeNull();
    expect(extractRawModelsPayload(null)).toBeNull();
  });

  it('enriches Gemini raw models with google provider and /v1beta/models native endpoint when absent', () => {
    const gemini = normalizeDiscoveredRawModel(
      {
        name: 'models/gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        inputTokenLimit: 1_048_576,
        outputTokenLimit: 65_536,
        thinking: true,
        supportedGenerationMethods: ['generateContent'],
      },
      true,
    );
    expect(gemini).toMatchObject({
      id: 'gemini-2.5-pro',
      display_name: 'Gemini 2.5 Pro',
      owned_by: 'google',
      context_window: 1_048_576,
      max_output_tokens: 65_536,
      reasoning: true,
      native_endpoints: ['/v1beta/models'],
    });

    const nonGemini = normalizeDiscoveredRawModel({ id: 'gpt-5.4' }, false);
    expect(nonGemini?.owned_by).toBeUndefined();
    expect(nonGemini?.native_endpoints).toBeUndefined();
  });

  it('filters non-chat models including embedding, rerank, whisper, moderation, tts-, non-text outputs, and non-generateContent Gemini models', () => {
    expect(isChatCapableDiscoveredModel({ id: 'text-embedding-3-large' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'bge-reranker-v2' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'whisper-1' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'omni-moderation-latest' })).toBe(false);
    expect(isChatCapableDiscoveredModel({ id: 'tts-1-hd' })).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'flux-pro',
        architecture: { output_modalities: ['image'] },
      }),
    ).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'aqa',
        supportedGenerationMethods: ['generateAnswer'],
      }),
    ).toBe(false);
    expect(
      isChatCapableDiscoveredModel({
        id: 'gemini-2.5-pro',
        supportedGenerationMethods: ['generateContent', 'countTokens'],
      }),
    ).toBe(true);
  });

  it('backfills unknown capabilities from builtin catalog while preserving explicit upstream values', () => {
    const catalog = getBuiltinModelCatalog();
    const builtinOpus = findBuiltinModelMatch(catalog, 'claude-opus-4-6');
    expect(builtinOpus?.id).toBe('anthropic/claude-opus-4-6');

    const rawLive = classifyMagpieModel({ id: 'claude-opus-4-6' });
    const filled = backfillModelDescriptorFromBuiltin(rawLive, builtinOpus!);
    expect(filled).toMatchObject({
      id: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(filled.modalities.input).toContain('image');
    expect(filled.price).toEqual(builtinOpus!.price);
    expect(filled.contextWindowUnknown).toBeUndefined();
    expect(filled.supportedEffortsUnknown).toBeUndefined();

    const customContext = classifyMagpieModel({ id: 'gpt-5.4-pro', context_window: 500_000 });
    const builtinGpt = findBuiltinModelMatch(catalog, 'gpt-5.4-pro')!;
    const filledGpt = backfillModelDescriptorFromBuiltin(customContext, builtinGpt);
    expect(filledGpt.contextWindow).toBe(500_000);
    expect(filledGpt.maxOutputTokens).toBe(64_000);
    expect(filledGpt.supportedEfforts).toEqual(['medium', 'high', 'xhigh']);
  });

  it('preserves OpenRouter metadata, filters Gemini non-chat entries, and keeps pre-classified descriptors intact', () => {
    const openRouterModels = parseDiscoveredModelsPayload(
      {
        data: [
          {
            id: 'deepseek/deepseek-r1',
            display_name: 'DeepSeek R1',
            context_length: 163_840,
            top_provider: { max_completion_tokens: 32_768 },
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            supported_parameters: ['reasoning', 'include_reasoning'],
          },
          {
            id: 'black-forest-labs/flux-1.1-pro',
            architecture: { input_modalities: ['text'], output_modalities: ['image'] },
          },
        ],
      },
      { baseUrl: 'https://openrouter.ai/api/v1' },
    );
    expect(openRouterModels).toHaveLength(1);
    expect(openRouterModels[0]).toMatchObject({
      id: 'deepseek/deepseek-r1',
      displayName: 'DeepSeek R1',
      contextWindow: 163_840,
      maxOutputTokens: 32_768,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
    });

    const preclassified: ModelDescriptor = {
      id: 'custom/server-computed',
      displayName: 'Server Computed Model',
      provider: 'custom-hub',
      tier: 'frontier',
      tierScore: 99,
      tierReasons: ['override:pinned-frontier'],
      contextWindow: 256_000,
      maxOutputTokens: 16_384,
      reasoning: true,
      supportedEfforts: ['high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
      preferredWireApi: 'anthropic-messages',
    };
    const preserved = parseDiscoveredModelsPayload({ models: [preclassified] });
    expect(preserved).toEqual([preclassified]);
  });

  it('builds Gemini, CORS-safe non-Gemini relay, and Magpie headers consistently', () => {
    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test\r\n',
        includeMagpieHeaders: true,
      }),
    ).toEqual({
      Accept: 'application/json',
      'x-goog-api-key': 'AIza-test',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://custom-anthropic-relay.example.com/v1',
        apiKey: 'sk-relay-123',
        includeMagpieHeaders: false,
      }),
    ).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer sk-relay-123',
      'x-api-key': 'sk-relay-123',
      'anthropic-version': '2023-06-01',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://magpie.example.com',
        apiKey: 'mp-key-1',
        includeMagpieHeaders: true,
        userAgent: 'osmat/test',
        extraHeaders: { 'X-Magpie-Account': 'acct-1' },
      }),
    ).toEqual({
      Accept: 'application/json',
      'User-Agent': 'osmat/test',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
      'X-Magpie-Account': 'acct-1',
      Authorization: 'Bearer mp-key-1',
      'x-api-key': 'mp-key-1',
      'anthropic-version': '2023-06-01',
    });

    expect(
      buildModelProbeHeaders({
        baseUrl: 'https://magpie.example.com',
        apiKey: '',
        bearerFallback: 'magpie-osmat',
        includeMagpieHeaders: true,
      }),
    ).toEqual({
      Accept: 'application/json',
      'X-Magpie-Prices': '1',
      'X-Magpie-Drawers': '1',
      Authorization: 'Bearer magpie-osmat',
    });
  });
});
