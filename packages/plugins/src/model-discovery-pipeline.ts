/**
 * Isomorphic Model Discovery Pipeline (`model-discovery-pipeline.ts`).
 * Pure browser- and server-safe helpers for probe headers, raw payload extraction,
 * Gemini-aware normalization, non-chat model filtering, and builtin catalog backfill.
 * Zero `node:*` imports and zero DOM globals.
 * Author: Tanner
 */
import type { GatewayModelAdapter, ModelCapabilityTier, ModelDescriptor } from '@osmat/protocol';
import {
  classifyModel,
  getDefaultModelCatalog,
  normalizeRawModel,
  type RawModelMetadata,
} from './model-catalog.js';
import { isGeminiEndpointBase } from './wire-protocol-helpers.js';

export interface BuildModelProbeHeadersOptions {
  baseUrl: string;
  apiKey?: string;
  bearerFallback?: string;
  includeMagpieHeaders?: boolean;
  gatewayAdapter?: GatewayModelAdapter;
  userAgent?: string;
  extraHeaders?: Record<string, string>;
}

export interface ParseDiscoveredModelsOptions {
  baseUrl?: string;
  isGeminiEndpoint?: boolean;
  tierOverrides?: Record<string, ModelCapabilityTier>;
  builtinCatalog?: readonly ModelDescriptor[];
  gatewayAdapter?: GatewayModelAdapter;
  preservePreclassified?: boolean;
}

export function extractRawModelsPayload(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return null;
}

export function normalizeDiscoveredRawModel(
  item: unknown,
  isGeminiEndpoint = false,
): RawModelMetadata | null {
  const normalized = normalizeRawModel(item);
  if (!normalized || !isGeminiEndpoint) return normalized;
  return {
    ...normalized,
    ...(normalized.owned_by ? {} : { owned_by: 'google' }),
    ...(!normalized.native_endpoints && !normalized.endpoints ? { native_endpoints: ['/v1beta/models'] } : {}),
  };
}

export function isChatCapableDiscoveredModel(item: unknown): item is RawModelMetadata {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  const lower = candidate.id.toLowerCase();
  if (
    lower.includes('embedding') ||
    lower.includes('rerank') ||
    lower.includes('whisper') ||
    lower.includes('moderation') ||
    lower.startsWith('tts-')
  ) {
    return false;
  }
  const genMethods = candidate.supportedGenerationMethods;
  if (
    Array.isArray(genMethods) &&
    genMethods.length > 0 &&
    !genMethods.some((m) => typeof m === 'string' && /generateContent/i.test(m))
  ) {
    return false;
  }
  const outMods =
    (candidate.modalities as { output?: unknown } | undefined)?.output ??
    (candidate.architecture as { output_modalities?: unknown } | undefined)?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) return false;
  return true;
}

function stripProviderPrefix(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

export function findBuiltinModelMatch(
  catalog: readonly ModelDescriptor[],
  modelId: string,
): ModelDescriptor | undefined {
  const exact = catalog.find((m) => m.id === modelId);
  if (exact) return exact;
  const bareTarget = stripProviderPrefix(modelId).trim().toLowerCase();
  if (!bareTarget) return undefined;
  return catalog.find((m) => stripProviderPrefix(m.id).toLowerCase() === bareTarget);
}

export function backfillModelDescriptorFromBuiltin(
  live: ModelDescriptor,
  builtin: ModelDescriptor,
): ModelDescriptor {
  const needsModalities = Boolean(live.modalitiesUnknown);
  const needsReasoning = Boolean(live.reasoningUnknown) && builtin.reasoning;
  const effectiveReasoning = live.reasoning || needsReasoning;
  const needsEfforts =
    Boolean(live.supportedEffortsUnknown) && effectiveReasoning && builtin.supportedEfforts.length > 0;
  const needsContext = Boolean(live.contextWindowUnknown);
  const needsMaxOut = Boolean(live.maxOutputTokensUnknown);
  const needsDisplayName = live.displayName === live.id && builtin.displayName !== builtin.id;
  const needsPrice = live.price === undefined && builtin.price !== undefined;

  if (
    !needsModalities &&
    !needsEfforts &&
    !needsReasoning &&
    !needsContext &&
    !needsMaxOut &&
    !needsDisplayName &&
    !needsPrice
  ) {
    return live;
  }

  const merged: ModelDescriptor = {
    ...live,
    ...(needsDisplayName ? { displayName: builtin.displayName } : {}),
    ...(needsContext ? { contextWindow: builtin.contextWindow } : {}),
    ...(needsMaxOut ? { maxOutputTokens: builtin.maxOutputTokens } : {}),
    ...(needsReasoning ? { reasoning: true } : {}),
    ...(needsEfforts ? { supportedEfforts: [...builtin.supportedEfforts] } : {}),
    ...(needsModalities
      ? { modalities: { input: [...builtin.modalities.input], output: [...builtin.modalities.output] } }
      : {}),
    ...(needsPrice && builtin.price ? { price: { ...builtin.price } } : {}),
    preferredWireApi: live.preferredWireApi,
  };
  if (needsModalities) delete merged.modalitiesUnknown;
  if (needsContext) delete merged.contextWindowUnknown;
  if (needsMaxOut) delete merged.maxOutputTokensUnknown;
  if (needsReasoning) delete merged.reasoningUnknown;
  if (needsEfforts) delete merged.supportedEffortsUnknown;
  return merged;
}

function isPreclassifiedModelDescriptor(item: unknown): item is ModelDescriptor {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    rec.id.trim().length > 0 &&
    typeof rec.tier === 'string' &&
    typeof rec.displayName === 'string' &&
    typeof rec.provider === 'string'
  );
}

export function parseDiscoveredModelsPayload(
  payload: unknown,
  options?: ParseDiscoveredModelsOptions,
): ModelDescriptor[] {
  const rawList = extractRawModelsPayload(payload);
  if (!rawList) return [];
  const isGemini = options?.isGeminiEndpoint ?? (options?.baseUrl ? isGeminiEndpointBase(options.baseUrl) : false);
  const preservePreclassified = options?.preservePreclassified !== false;
  let builtinCatalog = options?.builtinCatalog;

  const out: ModelDescriptor[] = [];
  for (const item of rawList) {
    if (preservePreclassified && isPreclassifiedModelDescriptor(item)) {
      if (isChatCapableDiscoveredModel(item)) {
        out.push(item);
      }
      continue;
    }
    const normalized = normalizeDiscoveredRawModel(item, isGemini);
    if (!normalized || !isChatCapableDiscoveredModel(normalized)) continue;
    const classified = classifyModel(normalized, options?.tierOverrides?.[normalized.id]);
    const enriched =
      options?.gatewayAdapter?.enrichModelDescriptor?.(
        classified,
        normalized as unknown as Record<string, unknown>,
      ) ?? classified;
    if (!builtinCatalog) {
      builtinCatalog = getDefaultModelCatalog(options?.tierOverrides);
    }
    const builtin = findBuiltinModelMatch(builtinCatalog, enriched.id);
    out.push(builtin ? backfillModelDescriptorFromBuiltin(enriched, builtin) : enriched);
  }
  return out;
}

export function buildModelProbeHeaders(
  options: BuildModelProbeHeadersOptions,
): Record<string, string> {
  const isGemini = isGeminiEndpointBase(options.baseUrl);
  const explicitKey = (options.apiKey ?? '').replace(/[\r\n]+/g, '').trim();
  const bearerKey = explicitKey || (options.bearerFallback ?? '').replace(/[\r\n]+/g, '').trim();
  const adapterHeaders = options.gatewayAdapter?.buildRequestHeaders?.({
    endpointBase: options.baseUrl,
    purpose: 'discovery',
    isGeminiNative: isGemini,
  });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
    ...(!isGemini && options.includeMagpieHeaders
      ? { 'X-Magpie-Prices': '1', 'X-Magpie-Drawers': '1' }
      : {}),
    ...(adapterHeaders ?? {}),
    ...(options.extraHeaders ?? {}),
  };
  if (isGemini) {
    if (explicitKey) {
      headers['x-goog-api-key'] = explicitKey;
    }
  } else {
    if (bearerKey) {
      headers.Authorization = `Bearer ${bearerKey}`;
    }
    if (explicitKey) {
      headers['x-api-key'] = explicitKey;
      headers['anthropic-version'] = '2023-06-01';
    }
  }
  return headers;
}
