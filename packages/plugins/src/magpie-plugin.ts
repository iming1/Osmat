import type {
  GatewayHeaderReader,
  GatewayModelAdapter,
  GatewayRequestHeaderContext,
  GatewayResponseRouteMeta,
  MagpieRouteHop,
  MagpieRouteTelemetry,
  ModelDescriptor,
  ModelPricePerMillion,
  OsmatPluginManifest,
} from '@osmat/protocol';
import {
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

function parseNonNegativeRate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeMagpiePrice(rawPrice: RawMagpieModel['magpie_price']): ModelPricePerMillion | undefined {
  if (!rawPrice) return undefined;
  const input = parseNonNegativeRate(rawPrice.input);
  const output = parseNonNegativeRate(rawPrice.output);
  if (input === undefined || output === undefined) {
    return undefined;
  }
  const cacheRead = parseNonNegativeRate(rawPrice.cache_read);
  const cacheWrite = parseNonNegativeRate(rawPrice.cache_write);
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

function enrichMagpieModelDescriptor(
  base: ModelDescriptor,
  raw?: Partial<RawMagpieModel>,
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
  const hasPinnedOverride = reasons.some((r) => r.startsWith('override:pinned-')) ? base.tier : undefined;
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
