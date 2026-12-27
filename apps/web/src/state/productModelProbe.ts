/**
 * Browser-local & Android-standalone Direct Model Probing Helpers (`productModelProbe.ts`).
 * Extracted from `productApiClient.ts` to keep modules cohesive and under 800 lines.
 * Author: Tanner
 */
import {
  buildModelProbeHeaders,
  parseDiscoveredModelsPayload,
  resolveModelListUrl,
} from '@osmat/plugins';
import type { ModelDescriptor } from '@osmat/protocol';
import type { ProductSettingsState } from '../types/product';
import { parseAndroidProbedModels } from './productAndroidBridge';

export type DirectProbeJsonFetcher = (
  url: string,
  init?: RequestInit,
  timeoutMs?: number,
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;

export function buildDirectModelProbeHeaders(
  baseUrl: string,
  apiKey: string,
  includeMagpieHeaders = false,
): Record<string, string> {
  return buildModelProbeHeaders({ baseUrl, apiKey, includeMagpieHeaders });
}

export async function probeDirectModels(
  settings: ProductSettingsState,
  deps: {
    androidOrigin: string | null;
    fetchJson: DirectProbeJsonFetcher;
    resolveHubApiUrl: (path: string) => string;
    includeMagpieHeaders?: boolean;
  },
): Promise<ModelDescriptor[]> {
  if (deps.androidOrigin !== null) {
    const probeUrl = deps.androidOrigin
      ? `${deps.androidOrigin}/v1/models/probe`
      : deps.resolveHubApiUrl('/v1/models/probe');
    const probed = await deps.fetchJson(probeUrl, {}, 6_000);
    const parsed = probed.ok ? parseAndroidProbedModels(probed.data) : [];
    if (parsed.length > 0) return parsed;
  }
  const base = settings.upstreamBaseUrl.trim();
  if (!base) return [];
  const headers = buildDirectModelProbeHeaders(
    base,
    settings.upstreamApiKey,
    Boolean(deps.includeMagpieHeaders),
  );
  const res = await deps.fetchJson(resolveModelListUrl(base), { headers }, 3_500);
  if (res.ok && res.data) {
    return parseDiscoveredModelsPayload(res.data, { baseUrl: base });
  }
  return [];
}
