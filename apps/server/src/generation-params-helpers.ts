/**
 * Server-side generation parameter validation, SQLite JSON codec, and precedence resolution.
 * Precedence: explicit run/session override > active provider profile default > omitted provider default.
 * Author: Tanner
 */
import {
  normalizeGenerationParams,
  resolveEffectiveGenerationParams,
  validateGenerationParams,
  type ModelGenerationParams,
} from '@osmat/protocol';
import type { StoredModelProviderProfile } from './model-provider-profiles.js';

export type ParsedGenerationParamsBody =
  | { ok: true; hasField: boolean; value: ModelGenerationParams | undefined }
  | { ok: false; field: string; message: string };

export function parseGenerationParamsFromBody(
  body: Record<string, unknown>,
  key = 'generationParams',
): ParsedGenerationParamsBody {
  if (!Object.prototype.hasOwnProperty.call(body, key)) {
    return { ok: true, hasField: false, value: undefined };
  }
  const res = validateGenerationParams(body[key]);
  if (!res.ok) return res;
  return { ok: true, hasField: true, value: res.value };
}

export function validateProfilePatchesGenerationParams(
  rawProfiles: unknown,
): { ok: true } | { ok: false; field: string; message: string } {
  if (!Array.isArray(rawProfiles)) return { ok: true };
  for (let i = 0; i < rawProfiles.length; i += 1) {
    const item = rawProfiles[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, 'generationParams')) continue;
    const res = validateGenerationParams(rec.generationParams);
    if (!res.ok) {
      const sub = res.field.replace(/^generationParams/, '');
      return { ok: false, field: `modelProfiles[${i}].generationParams${sub}`, message: res.message };
    }
  }
  return { ok: true };
}

export function resolveRunGenerationParams(params: {
  requestParams?: ModelGenerationParams;
  hasExplicitRequestParams?: boolean;
  sessionParams?: ModelGenerationParams;
  modelProfiles?: ReadonlyArray<StoredModelProviderProfile>;
  activeModelProfileId?: string;
}): ModelGenerationParams | undefined {
  const activeProfile = params.modelProfiles?.find((p) => p.id === params.activeModelProfileId)
    ?? params.modelProfiles?.[0];
  const sessionLayer = params.hasExplicitRequestParams ? params.requestParams : params.sessionParams;
  return resolveEffectiveGenerationParams(sessionLayer, activeProfile?.generationParams);
}

export function sameGenerationParams(
  a: ModelGenerationParams | undefined,
  b: ModelGenerationParams | undefined,
): boolean {
  return (
    a?.temperature === b?.temperature &&
    a?.topP === b?.topP &&
    a?.maxOutputTokens === b?.maxOutputTokens
  );
}

export function encodeGenerationParamsJson(params: ModelGenerationParams | undefined): string | null {
  const clean = normalizeGenerationParams(params);
  return clean ? JSON.stringify(clean) : null;
}

export function decodeGenerationParamsJson(raw: unknown): ModelGenerationParams | undefined {
  if (typeof raw !== 'string' || raw.length < 2) return undefined;
  try {
    return normalizeGenerationParams(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
