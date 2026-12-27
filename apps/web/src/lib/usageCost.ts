/**
 * Osmat — Pure Local Session Token Cost Estimator (`usageCost.ts`).
 * Computes honest USD estimates from reported `WireTokenUsage` and `ModelPricePerMillion`.
 * Never fabricates `$0.00` when usage is unreported or model pricing is missing/invalid.
 * Author: Tanner
 */
import type { ModelPricePerMillion, WireTokenUsage } from '@osmat/protocol';
import { formatUsd } from './agenthubRemoteClient';

export function safeNonNegativeTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isValidRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function resolveTotalPromptTokens(usage: WireTokenUsage | undefined): number {
  if (!usage) return 0;
  return safeNonNegativeTokenCount(usage.totalInputTokens ?? usage.inputTokens);
}

/**
 * Estimates USD cost for a single reported `WireTokenUsage` snapshot using per-million rates.
 * Returns `null` when usage was not reported (`reported === false`) or `price` lacks finite
 * non-negative `input` and `output` rates.
 */
export function estimateTokenUsageUsd(
  usage: WireTokenUsage | undefined,
  price: ModelPricePerMillion | undefined,
): number | null {
  if (!usage || usage.reported === false) return null;
  if (!price || !isValidRate(price.input) || !isValidRate(price.output)) return null;

  const totalPrompt = resolveTotalPromptTokens(usage);
  const cacheRead = safeNonNegativeTokenCount(usage.cacheReadTokens);
  const cacheWrite = safeNonNegativeTokenCount(usage.cacheWriteTokens);
  const uncachedInput = Math.max(0, totalPrompt - cacheRead - cacheWrite);
  const output = safeNonNegativeTokenCount(usage.outputTokens);

  const cacheReadRate = isValidRate(price.cacheRead) ? price.cacheRead : price.input;
  const cacheWriteRate = isValidRate(price.cacheWrite) ? price.cacheWrite : price.input;

  const usd =
    (uncachedInput * price.input +
      cacheRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      output * price.output) /
    1_000_000;

  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

export function formatOptionalUsd(cost: number | null | undefined): string {
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? formatUsd(cost) : '--';
}
