/**
 * Osmat — SSE WireTokenUsage normalizer (`productSseUsage.ts`).
 * Extracted from `productSseClient.ts` so `run_done` and `run_error` share one normalizer.
 * Author: Tanner
 */
import type { WireTokenUsage } from '@osmat/protocol';

export function normalizeWireTokenUsage(
  u: Partial<WireTokenUsage>,
  inferUnreported: boolean,
): WireTokenUsage {
  const inferredUnreported =
    inferUnreported &&
    u.reported === undefined &&
    typeof u.inputTokens !== 'number' &&
    typeof u.outputTokens !== 'number' &&
    typeof u.totalInputTokens !== 'number' &&
    typeof u.cacheInputTokens !== 'number';
  const reported =
    typeof u.reported === 'boolean' ? u.reported : inferredUnreported ? false : undefined;
  return {
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    ...(typeof u.totalInputTokens === 'number' ? { totalInputTokens: u.totalInputTokens } : {}),
    cacheInputTokens: u.cacheInputTokens,
    cacheReadTokens: u.cacheReadTokens ?? 0,
    cacheWriteTokens: u.cacheWriteTokens ?? 0,
    ...(reported !== undefined ? { reported } : {}),
  };
}
