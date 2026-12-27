import type { ModelDescriptor, WireProtocol } from './model.js';

/**
 * Provider-neutral gateway adapter contract (`@osmat/protocol`, zero dependencies).
 * Allows optional gateway plugins (e.g. built-in Magpie during O3 transition or future
 * external gateway plugins) to inject origin-gated request headers, parse response route
 * headers, and enrich model descriptors without coupling shared core packages.
 *
 * @author Tanner
 */

export type GatewayHeaderPurpose = 'wire' | 'discovery';

export interface GatewayRequestHeaderContext {
  endpointBase: string;
  purpose: GatewayHeaderPurpose;
  protocol?: WireProtocol;
  sessionId?: string;
  isGeminiNative?: boolean;
}

export interface GatewayResponseRouteMeta {
  resolvedModel?: string;
  resolvedProvider?: string;
}

export interface GatewayHeaderReader {
  get(name: string): string | null;
}

export interface GatewayModelAdapter {
  readonly id: string;
  buildRequestHeaders?(ctx: GatewayRequestHeaderContext): Record<string, string> | undefined;
  parseResponseRoute?(headers: GatewayHeaderReader): GatewayResponseRouteMeta | undefined;
  enrichModelDescriptor?(model: ModelDescriptor, raw?: Record<string, unknown>): ModelDescriptor;
}
