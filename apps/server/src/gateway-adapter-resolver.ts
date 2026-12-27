/**
 * Server-side GatewayModelAdapter resolution and origin-safe upstream auth helpers
 * (`gateway-adapter-resolver.ts`).
 * Wraps `MagpiePluginStore` into a provider-neutral `GatewayModelAdapter` when enabled
 * while preserving strict origin gating and eliminating `'magpie-osmat'` key fallbacks.
 * Author: Tanner
 */
import type { GatewayModelAdapter, WireStreamFn } from '@osmat/protocol';
import { createMagpieGatewayAdapter } from '@osmat/plugins';
import { hasSameUrlOrigin } from './http-security.js';
import { isMaskedApiKeyPlaceholder, resolveEffectiveUpstreamBase } from './magpie-model-discovery.js';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import { maskSecretKey } from './product-store.js';

export function resolveGatewayAdapter(
  magpiePluginStore?: MagpiePluginStore,
  endpointBase?: string,
): GatewayModelAdapter | undefined {
  if (!magpiePluginStore?.getRawConfig().enabled) return undefined;
  const normalizedEndpoint = resolveEffectiveUpstreamBase(endpointBase);
  const connection = magpiePluginStore.resolveEffectiveConnection();
  if (!normalizedEndpoint || !connection.baseUrl || !hasSameUrlOrigin(normalizedEndpoint, connection.baseUrl)) {
    return undefined;
  }
  return createMagpieGatewayAdapter({
    enabled: true,
    matchOrigin: (targetBase: string) => hasSameUrlOrigin(targetBase, connection.baseUrl),
    resolveBaseHeaders: (targetBase: string) => magpiePluginStore.modelHeaders(targetBase),
  });
}

export function resolveUpstreamApiKey(params: {
  endpointBase: string;
  storedBaseUrl?: string;
  storedApiKey: string;
  requestedBaseOverride?: string;
  rawExplicitKey?: string;
}): { apiKey: string; hasExplicitKey: boolean; allowStoredKey: boolean } {
  const allowStoredKey =
    !params.requestedBaseOverride ||
    hasSameUrlOrigin(
      params.endpointBase,
      params.storedBaseUrl ? resolveEffectiveUpstreamBase(params.storedBaseUrl) : undefined,
    );
  const cleanExplicit = (params.rawExplicitKey ?? '').replace(/[\r\n]+/g, '').trim();
  const hasExplicitKey =
    cleanExplicit.length > 0 &&
    !isMaskedApiKeyPlaceholder(cleanExplicit, maskSecretKey(params.storedApiKey));
  const apiKey = hasExplicitKey
    ? cleanExplicit
    : allowStoredKey
      ? params.storedApiKey.trim()
      : '';
  return { apiKey, hasExplicitKey, allowStoredKey };
}

export function attachGatewayAdapterToStreamTurn(
  baseStreamTurn: WireStreamFn,
  gatewayAdapter?: GatewayModelAdapter,
  endpointBase?: string,
): WireStreamFn {
  if (!gatewayAdapter) return baseStreamTurn;
  return (wireReq) => {
    const targetEndpoint = wireReq.endpointBase || endpointBase || '';
    if (endpointBase && targetEndpoint && !hasSameUrlOrigin(targetEndpoint, endpointBase)) {
      return baseStreamTurn(wireReq);
    }
    const extraHeaders = gatewayAdapter.buildRequestHeaders?.({
      endpointBase: targetEndpoint,
      purpose: 'wire',
      protocol: wireReq.protocolOverride ?? wireReq.model.preferredWireApi,
      sessionId: wireReq.sessionId,
    });
    return baseStreamTurn({
      ...wireReq,
      gatewayAdapter: wireReq.gatewayAdapter ?? gatewayAdapter,
      ...(extraHeaders
        ? { extraHeaders: { ...extraHeaders, ...wireReq.extraHeaders } }
        : {}),
    });
  };
}
