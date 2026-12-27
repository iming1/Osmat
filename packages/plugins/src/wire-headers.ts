import type {
  GatewayHeaderReader,
  GatewayModelAdapter,
  WireProtocol,
} from '@osmat/protocol';

/**
 * Provider-neutral wire request header construction and response route extraction
 * (`@osmat/plugins`, isomorphic ESM, zero `node:*`/DOM imports).
 *
 * @author Tanner
 */

export function buildWireRequestHeaders(params: {
  apiKey: string;
  sessionId: string;
  protocol: WireProtocol;
  endpointBase?: string;
  extraHeaders?: Record<string, string>;
  gatewayAdapter?: GatewayModelAdapter;
  userAgent?: string;
}): Record<string, string> {
  const key = params.apiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Accept-Encoding': 'identity',
    ...(params.userAgent ? { 'User-Agent': params.userAgent } : {}),
  };
  if (params.protocol === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
  }
  if (key) {
    if (params.protocol === 'gemini-generate-content') {
      headers['x-goog-api-key'] = key;
    } else {
      headers.Authorization = `Bearer ${key}`;
      if (params.protocol === 'anthropic-messages') {
        headers['x-api-key'] = key;
      }
    }
  }
  const adapterHeaders = params.gatewayAdapter?.buildRequestHeaders?.({
    endpointBase: params.endpointBase ?? '',
    purpose: 'wire',
    protocol: params.protocol,
    sessionId: params.sessionId,
  });
  if (adapterHeaders) {
    for (const [k, v] of Object.entries(adapterHeaders)) {
      if (v) headers[k] = v;
    }
  }
  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      if (v) headers[k] = v;
    }
  }
  return headers;
}

export function resolveWireResponseRoute(
  headers: GatewayHeaderReader,
  fallbackProvider: string,
  gatewayAdapter?: GatewayModelAdapter,
): { headerModel: string | null; resolvedProvider: string } {
  const parsed = gatewayAdapter?.parseResponseRoute?.(headers);
  const headerModel = parsed?.resolvedModel || headers.get('x-model') || null;
  const resolvedProvider = parsed?.resolvedProvider || fallbackProvider;
  return { headerModel, resolvedProvider };
}
