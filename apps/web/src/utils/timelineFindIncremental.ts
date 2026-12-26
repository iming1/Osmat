/**
 * Incremental per-turn / per-block Find-in-Chat index cache and stable match anchoring
 * (`timelineFindIncremental.ts`).
 * Reuses cached match slices when unchanged Remote `turn.blocks` or Native `TimelineBlock`
 * references are preserved across streaming updates.
 * Author: Tanner
 */
import {
  EMPTY_TIMELINE_FIND_INDEX,
  type TimelineFindIndex,
  type TimelineFindMatch,
} from './timelineFindIndex';

export const FIND_STREAM_REFRESH_COALESCE_MS = 180;

export interface FindMatchTemplate {
  blockId: string;
  blockKind: 'entry' | 'tool_group';
  entryId: string;
  toolItemId?: string;
  inThinking: boolean;
  localOccurrenceIndex: number;
}

export const EMPTY_FIND_MATCH_SLICE: readonly FindMatchTemplate[] = Object.freeze([]);

export function getFindMatchStableKey(match: TimelineFindMatch | null): string {
  if (!match) return '';
  return `${match.blockId}\u0000${match.entryId}\u0000${match.toolItemId ?? ''}\u0000${match.inThinking ? 1 : 0}\u0000${match.localOccurrenceIndex}`;
}

export function resolveAnchoredFindMatchIndex(
  matches: readonly TimelineFindMatch[],
  anchoredKey: string,
  fallbackIndex: number,
): number {
  if (matches.length === 0) return 0;
  if (anchoredKey) {
    for (let i = 0; i < matches.length; i += 1) {
      if (getFindMatchStableKey(matches[i]!) === anchoredKey) {
        return i;
      }
    }
  }
  return Math.max(0, Math.min(fallbackIndex, matches.length - 1));
}

export class IncrementalFindIndexCache<TKey extends object> {
  private scopeKey = '';
  private slices = new WeakMap<TKey, { variant: unknown; slice: readonly FindMatchTemplate[] }>();

  clear(): void {
    this.scopeKey = '';
    this.slices = new WeakMap<TKey, { variant: unknown; slice: readonly FindMatchTemplate[] }>();
  }

  build<TUnit>(
    units: ReadonlyArray<TUnit>,
    rawQuery: string,
    optionsKey: string,
    getKey: (unit: TUnit) => TKey,
    scanUnit: (unit: TUnit, trimmedQuery: string) => readonly FindMatchTemplate[],
    getVariant?: (unit: TUnit) => unknown,
  ): TimelineFindIndex {
    const query = rawQuery.trim();
    if (!query) return EMPTY_TIMELINE_FIND_INDEX;

    const nextScopeKey = `${optionsKey}\u0000${query}`;
    if (this.scopeKey !== nextScopeKey) {
      this.scopeKey = nextScopeKey;
      this.slices = new WeakMap<TKey, { variant: unknown; slice: readonly FindMatchTemplate[] }>();
    }

    const matches: TimelineFindMatch[] = [];
    const matchingBlockIds = new Set<string>();
    const matchingToolItemIds = new Set<string>();

    for (let unitIndex = 0; unitIndex < units.length; unitIndex += 1) {
      const unit = units[unitIndex];
      if (!unit) continue;
      const key = getKey(unit);
      const variant = getVariant ? getVariant(unit) : undefined;
      const cached = this.slices.get(key);
      let slice: readonly FindMatchTemplate[];
      if (cached !== undefined && cached.variant === variant) {
        slice = cached.slice;
      } else {
        slice = scanUnit(unit, query);
        this.slices.set(key, { variant, slice });
      }
      if (slice.length === 0) continue;
      for (let i = 0; i < slice.length; i += 1) {
        const entry = slice[i]!;
        matchingBlockIds.add(entry.blockId);
        if (entry.toolItemId) matchingToolItemIds.add(entry.toolItemId);
        matches.push({
          ...entry,
          blockIndex: unitIndex,
          occurrenceIndex: matches.length,
        });
      }
    }

    return {
      query,
      matches,
      totalCount: matches.length,
      matchingBlockIds,
      matchingToolItemIds,
    };
  }
}
