/**
 * Osmat — Native Timeline Turn Cache (`nativeTurnCache.ts`).
 * Wraps `groupVisibleIntoTurns` with structural-sharing reuse of `NativeTurnSlice`
 * wrappers so unchanged historical turns preserve referential identity across
 * entry commits, inline edits, Find-in-Chat stepping, and branch switches.
 * Author: Tanner
 */
import type { NativeTurnSlice } from '../components/OsmatHistoricalTurns';
import type { TimelineBlock } from '../components/TimelineToolGroupCard';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';

export interface NativeTurnCache {
  visibleBlocks: readonly TimelineBlock[];
  hiddenEarlierCount: number;
  turns: readonly NativeTurnSlice[];
  turnsByKey: Map<string, NativeTurnSlice>;
}

export function createNativeTurnCache(): NativeTurnCache {
  return {
    visibleBlocks: [],
    hiddenEarlierCount: 0,
    turns: [],
    turnsByKey: new Map(),
  };
}

function sameTurnItems(prev: readonly TimelineBlock[], next: readonly TimelineBlock[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

export function buildCachedNativeTurns(
  cache: NativeTurnCache,
  visibleBlocks: readonly TimelineBlock[],
  hiddenEarlierCount: number,
): readonly NativeTurnSlice[] {
  if (
    cache.visibleBlocks === visibleBlocks &&
    cache.hiddenEarlierCount === hiddenEarlierCount &&
    (cache.turns.length > 0 || visibleBlocks.length === 0)
  ) {
    return cache.turns;
  }

  const { turns: grouped } = groupVisibleIntoTurns(
    visibleBlocks,
    hiddenEarlierCount,
    (block) => block.kind === 'entry' && block.entry.kind === 'user',
  );

  const prevByKey = cache.turnsByKey;
  const nextByKey = new Map<string, NativeTurnSlice>();
  const nextTurns: NativeTurnSlice[] = new Array(grouped.length);
  let allSame = grouped.length === cache.turns.length;

  for (let i = 0; i < grouped.length; i += 1) {
    const turn = grouped[i]!;
    const prev = prevByKey.get(turn.key);
    const reused =
      prev &&
      prev.turnIndex === turn.turnIndex &&
      prev.isUserTurn === turn.isUserTurn &&
      sameTurnItems(prev.items, turn.items)
        ? prev
        : turn;
    nextTurns[i] = reused;
    nextByKey.set(reused.key, reused);
    if (allSame && cache.turns[i] !== reused) {
      allSame = false;
    }
  }

  const resolvedTurns = allSame ? cache.turns : nextTurns;
  cache.visibleBlocks = visibleBlocks;
  cache.hiddenEarlierCount = hiddenEarlierCount;
  cache.turns = resolvedTurns;
  cache.turnsByKey = nextByKey;
  return resolvedTurns;
}
