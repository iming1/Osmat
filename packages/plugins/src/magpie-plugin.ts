import type {
  GatewayHeaderReader,
  GatewayModelAdapter,
  GatewayRequestHeaderContext,
  GatewayResponseRouteMeta,
  MagpieRouteHop,
  MagpieRouteTelemetry,
  ModelCapabilityTier,
  ModelDescriptor,
  ModelPricePerMillion,
  OsmatPluginManifest,
} from '@osmat/protocol';
import {
  DEFAULT_RAW_MODELS,
  classifyModel,
  cloneModelDescriptor,
  normalizeRawModel,
  resolveTierFromScore,
  type RawModelMetadata,
} from './model-catalog.js';

export interface RawMagpieModel extends RawModelMetadata {
  magpie_label?: string;
  magpie_cards?: unknown[];
  magpie_price?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
  };
}

export interface MagpieGatewayAdapterOptions {
  enabled?: boolean | (() => boolean);
  matchOrigin?: (endpointBase: string) => boolean;
  resolveBaseHeaders?: (endpointBase: string) => Record<string, string> | undefined;
}

function normalizeMagpiePrice(rawPrice: RawMagpieModel['magpie_price']): ModelPricePerMillion | undefined {
  if (!rawPrice) return undefined;
  const input = typeof rawPrice.input === 'number' && Number.isFinite(rawPrice.input) ? rawPrice.input : undefined;
  const output = typeof rawPrice.output === 'number' && Number.isFinite(rawPrice.output) ? rawPrice.output : undefined;
  const cacheRead =
    typeof rawPrice.cache_read === 'number' && Number.isFinite(rawPrice.cache_read) ? rawPrice.cache_read : undefined;
  const cacheWrite =
    typeof rawPrice.cache_write === 'number' && Number.isFinite(rawPrice.cache_write) ? rawPrice.cache_write : undefined;
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

function enrichMagpieModelDescriptor(
  base: ModelDescriptor,
  raw?: Partial<RawMagpieModel>,
  overrideTier?: ModelCapabilityTier,
): ModelDescriptor {
  const isMagpieVirtualGroup =
    Boolean(base.isVirtualGroup) ||
    base.provider.trim().toLowerCase() === 'magpie-group' ||
    base.id.toLowerCase().startsWith('group/');
  const price = normalizeMagpiePrice(raw?.magpie_price);
  if (!price && (!isMagpieVirtualGroup || base.isVirtualGroup)) {
    return base;
  }

  let score = base.tierScore;
  const reasons = [...base.tierReasons];
  if (price) {
    if (price.output >= 20 || price.input >= 5) {
      score += 12;
      reasons.push('price:frontier-premium');
    } else if (price.output >= 1.2 || price.input >= 0.3) {
      score += 3;
      reasons.push('price:workhorse-band');
    } else {
      score -= 10;
      reasons.push('price:ultra-cheap-or-local');
    }
  }
  const clampedScore = Math.max(0, Math.min(100, score));
  const hasPinnedOverride = overrideTier ?? (reasons.some((r) => r.startsWith('override:pinned-')) ? base.tier : undefined);
  const tier = resolveTierFromScore(clampedScore, hasPinnedOverride);

  return {
    ...base,
    tier,
    tierScore: clampedScore,
    tierReasons: reasons,
    ...(isMagpieVirtualGroup ? { isVirtualGroup: true } : {}),
    ...(price ? { price } : {}),
  };
}

/**
 * Built-in Magpie `GatewayModelAdapter` implementation for the O3 transition.
 * Owns `X-Magpie-Session`, `X-Magpie-Prices`, `X-Magpie-Drawers`, `x-magpie-model`,
 * `x-magpie-provider`, `magpie_price` enrichment, and virtual group metadata.
 */
export function createMagpieGatewayAdapter(
  options: MagpieGatewayAdapterOptions = {},
): GatewayModelAdapter {
  const isAdapterEnabled = (): boolean =>
    typeof options.enabled === 'function' ? options.enabled() : options.enabled !== false;
  return {
    id: 'magpie',
    buildRequestHeaders(ctx: GatewayRequestHeaderContext): Record<string, string> | undefined {
      if (!isAdapterEnabled()) return undefined;
      if (options.matchOrigin && !options.matchOrigin(ctx.endpointBase)) return undefined;
      const headers: Record<string, string> = {
        ...(options.resolveBaseHeaders?.(ctx.endpointBase) ?? {}),
      };
      if (ctx.purpose === 'wire') {
        const cleanSession = ctx.sessionId?.trim();
        if (cleanSession) headers['X-Magpie-Session'] = cleanSession;
      } else if (ctx.purpose === 'discovery' && !ctx.isGeminiNative) {
        headers['X-Magpie-Prices'] = '1';
        headers['X-Magpie-Drawers'] = '1';
      }
      return Object.keys(headers).length > 0 ? headers : undefined;
    },
    parseResponseRoute(headers: GatewayHeaderReader): GatewayResponseRouteMeta | undefined {
      if (!isAdapterEnabled()) return undefined;
      const resolvedModel = headers.get('x-magpie-model') || headers.get('x-model') || undefined;
      const resolvedProvider = headers.get('x-magpie-provider') || undefined;
      if (!resolvedModel && !resolvedProvider) return undefined;
      return {
        ...(resolvedModel ? { resolvedModel } : {}),
        ...(resolvedProvider ? { resolvedProvider } : {}),
      };
    },
    enrichModelDescriptor(model: ModelDescriptor, raw?: Record<string, unknown>): ModelDescriptor {
      if (!isAdapterEnabled()) return model;
      return enrichMagpieModelDescriptor(model, raw as Partial<RawMagpieModel> | undefined);
    },
  };
}

/** @deprecated Use `normalizeRawModel` from `@osmat/plugins` instead. */
export function normalizeRawMagpieModel(item: unknown): RawMagpieModel | null {
  return normalizeRawModel(item) as RawMagpieModel | null;
}

/** @deprecated Use `classifyModel` (with optional `GatewayModelAdapter.enrichModelDescriptor`) instead. */
export function classifyMagpieModel(
  raw: RawMagpieModel,
  overrideTier?: ModelCapabilityTier,
): ModelDescriptor {
  const base = classifyModel(raw, overrideTier);
  return enrichMagpieModelDescriptor(base, raw, overrideTier);
}

const MAGPIE_BUILTIN_PRICE_MAP: Readonly<Record<string, NonNullable<RawMagpieModel['magpie_price']>>> = {
  'anthropic/claude-opus-4-6': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'openai/gpt-5.4-pro': { input: 10, output: 40, cache_read: 2.5 },
  'anthropic/claude-sonnet-4-6': { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  'workbuddy/deepseek-v4.1-flash': { input: 0.35, output: 1.4, cache_read: 0.07 },
  'local/qwen3-8b-termux': { input: 0, output: 0 },
};

const MAGPIE_VIRTUAL_GROUP_RAW_MODEL: RawMagpieModel = {
  id: 'group/fast-flash',
  display_name: 'Magpie Virtual Group · Fast Flash',
  owned_by: 'magpie-group',
  reasoning: false,
  supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }],
  context_window: 64_000,
  max_output_tokens: 8_192,
  native_endpoints: ['/v1/chat/completions'],
  modalities: { input: ['text'], output: ['text'] },
  magpie_price: { input: 0.08, output: 0.3, cache_read: 0.02 },
};

const BUILTIN_MAGPIE_RAW_MODELS: readonly RawMagpieModel[] = [
  ...DEFAULT_RAW_MODELS.slice(0, 4).map((raw) => ({
    ...raw,
    ...(MAGPIE_BUILTIN_PRICE_MAP[raw.id] ? { magpie_price: MAGPIE_BUILTIN_PRICE_MAP[raw.id] } : {}),
  })),
  MAGPIE_VIRTUAL_GROUP_RAW_MODEL,
  ...DEFAULT_RAW_MODELS.slice(4).map((raw) => ({
    ...raw,
    ...(MAGPIE_BUILTIN_PRICE_MAP[raw.id] ? { magpie_price: MAGPIE_BUILTIN_PRICE_MAP[raw.id] } : {}),
  })),
];

let CACHED_BASE_MODEL_CATALOG: readonly ModelDescriptor[] | null = null;

function getBaseModelCatalogReadOnly(): readonly ModelDescriptor[] {
  if (!CACHED_BASE_MODEL_CATALOG) {
    CACHED_BASE_MODEL_CATALOG = BUILTIN_MAGPIE_RAW_MODELS.map((raw) => classifyMagpieModel(raw));
  }
  return CACHED_BASE_MODEL_CATALOG;
}

/** @deprecated Use `getDefaultModelCatalog` from `@osmat/plugins` instead. */
export function getBuiltinModelCatalog(
  tierOverrides?: Record<string, ModelCapabilityTier>,
): ModelDescriptor[] {
  const base = getBaseModelCatalogReadOnly();
  const hasOverrides = tierOverrides !== undefined && Object.keys(tierOverrides).length > 0;
  if (!hasOverrides) {
    return base.map(cloneModelDescriptor);
  }
  return BUILTIN_MAGPIE_RAW_MODELS.map((raw, i) => {
    const override = tierOverrides[raw.id];
    return override === undefined ? cloneModelDescriptor(base[i]!) : classifyMagpieModel(raw, override);
  });
}

export function simulateMagpieRoute(
  sessionId: string,
  model: ModelDescriptor,
): MagpieRouteTelemetry {
  const cleanSession = sessionId.trim() || 'osmat_anon_session';
  const cacheAffinityHit = sessionId.trim().length > 0;
  const needsVisionRelay = !model.modalities.input.includes('image');
  const mountedMcpRelays = needsVisionRelay
    ? ['magpie-memory', 'magpie-artifacts', 'magpie-vision-looker']
    : ['magpie-memory', 'magpie-artifacts'];

  if (model.isVirtualGroup || model.id === 'group/fast-flash') {
    const hops: MagpieRouteHop[] = [
      {
        candidate: 'gemini-2.5-flash-primary',
        effort: 'low',
        status: 'rate_limited_429',
        latencyMs: 38,
      },
      {
        candidate: 'workbuddy/deepseek-v4.1-flash-lite',
        effort: 'low',
        status: 'healthy_fallback',
        latencyMs: 74,
      },
    ];
    return {
      sessionId: cleanSession,
      askedModel: model.id,
      resolvedModel: 'workbuddy/deepseek-v4.1-flash-lite',
      resolvedProvider: 'workbuddy',
      cacheAffinityHit,
      ttftMs: 112,
      hops,
      mountedMcpRelays,
    };
  }

  if (model.id.startsWith('local/')) {
    return {
      sessionId: cleanSession,
      askedModel: model.id,
      resolvedModel: model.id,
      resolvedProvider: 'termux-loopback',
      cacheAffinityHit,
      ttftMs: 68,
      hops: [
        {
          candidate: model.id,
          effort: 'none',
          status: 'selected',
          latencyMs: 68,
        },
      ],
      mountedMcpRelays: ['termux-local-tools'],
    };
  }

  const defaultEffort =
    model.tier === 'frontier' ? 'high' : model.tier === 'workhorse' ? 'medium' : 'low';
  const ttftMs = model.tier === 'frontier' ? 235 : model.tier === 'workhorse' ? 148 : 96;

  return {
    sessionId: cleanSession,
    askedModel: model.id,
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    cacheAffinityHit,
    ttftMs,
    hops: [
      {
        candidate: model.id,
        effort: defaultEffort,
        status: 'selected',
        latencyMs: ttftMs,
      },
    ],
    mountedMcpRelays,
  };
}

export function createMagpiePluginManifest(enabled: boolean): OsmatPluginManifest {
  return {
    id: 'magpie',
    name: 'Magpie AI Gateway (Read-Only Client)',
    version: '0.3.0',
    category: 'gateway',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint: 'http://127.0.0.1:3425/v1',
    description:
      '只读对接 Magpie `/v1/models`、Caller-Key 鉴权、`X-Magpie-Session` 缓存亲和路由与 429 自动故障转移遥测。',
    capabilities: [
      'v1-models-discovery',
      'caller-key-bearer',
      'session-cache-affinity',
      'route-failover-telemetry',
    ],
    redlineNote:
      '严守只读客户端边界：仅发起标准 `/v1` 与只读路由探测请求，绝不重启、热改或重建宿主与云端 `magpie.service`。',
  };
}
