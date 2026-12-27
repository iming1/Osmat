/**
 * Osmat — Per-panel Diff Aggregation Stability Cache (`diffAggregationCache.ts`).
 * Sibling helper to `universalDiffParser.ts` (kept under 800 lines) so `ToolActivityPanel`
 * skips redundant `aggregateFileDiffs` cloning when extracted `ParsedDiffStats` references
 * are unchanged, and reuses unchanged per-file aggregated objects when other files change.
 * Author: Tanner
 */
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  normalizePathKey,
  type DiffableToolItem,
  type ParsedDiffStats,
} from './universalDiffParser';

interface FileDiffCacheEntry {
  inputs: ParsedDiffStats[];
  stat: ParsedDiffStats;
}

export interface DiffAggregationMemoState {
  rawDiffs: ParsedDiffStats[];
  aggregated: ParsedDiffStats[];
  byFileKey: Map<string, FileDiffCacheEntry>;
}

const EMPTY_DIFFS: ParsedDiffStats[] = [];

function sameRefList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createDiffAggregationCache(): DiffAggregationMemoState {
  return {
    rawDiffs: EMPTY_DIFFS,
    aggregated: EMPTY_DIFFS,
    byFileKey: new Map(),
  };
}

/**
 * Extracts and aggregates diffs across `tools`, reusing the prior aggregated array when
 * extracted `ParsedDiffStats` references are unchanged and reusing unchanged per-file
 * aggregated objects when only another file changes.
 */
export function aggregateToolDiffsCached(
  tools: ReadonlyArray<DiffableToolItem>,
  cache: DiffAggregationMemoState,
): ParsedDiffStats[] {
  const nextRaw: ParsedDiffStats[] = [];
  for (let i = 0; i < tools.length; i += 1) {
    const extracted = extractAllToolDiffs(tools[i]!);
    if (extracted && extracted.diffs.length > 0) {
      for (let j = 0; j < extracted.diffs.length; j += 1) {
        nextRaw.push(extracted.diffs[j]!);
      }
    }
  }

  if (nextRaw.length === 0) {
    cache.rawDiffs = EMPTY_DIFFS;
    cache.aggregated = EMPTY_DIFFS;
    cache.byFileKey.clear();
    return EMPTY_DIFFS;
  }

  if (sameRefList(cache.rawDiffs, nextRaw)) {
    return cache.aggregated;
  }

  const grouped = new Map<string, ParsedDiffStats[]>();
  for (let i = 0; i < nextRaw.length; i += 1) {
    const diff = nextRaw[i]!;
    const key = normalizePathKey(diff.filePath);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(diff);
    else grouped.set(key, [diff]);
  }

  const uncachedInputs: ParsedDiffStats[] = [];
  for (const [key, inputs] of grouped.entries()) {
    const prev = cache.byFileKey.get(key);
    if (!prev || !sameRefList(prev.inputs, inputs)) {
      for (let i = 0; i < inputs.length; i += 1) {
        uncachedInputs.push(inputs[i]!);
      }
    }
  }

  const freshByKey = new Map<string, ParsedDiffStats>();
  if (uncachedInputs.length > 0) {
    const freshAggregated = aggregateFileDiffs(uncachedInputs);
    for (let i = 0; i < freshAggregated.length; i += 1) {
      const stat = freshAggregated[i]!;
      freshByKey.set(normalizePathKey(stat.filePath), stat);
    }
  }

  const nextByFileKey = new Map<string, FileDiffCacheEntry>();
  const nextAggregated: ParsedDiffStats[] = [];
  for (const [key, inputs] of grouped.entries()) {
    const prev = cache.byFileKey.get(key);
    if (prev && sameRefList(prev.inputs, inputs)) {
      nextByFileKey.set(key, prev);
      nextAggregated.push(prev.stat);
      continue;
    }
    const stat = freshByKey.get(key)!;
    nextByFileKey.set(key, { inputs, stat });
    nextAggregated.push(stat);
  }

  cache.rawDiffs = nextRaw;
  cache.byFileKey = nextByFileKey;
  cache.aggregated = nextAggregated;
  return nextAggregated;
}
