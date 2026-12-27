/**
 * Osmat — Incremental Tail-Turn Cache for AgentHub Remote Timelines (`agenthubTurnCache.ts`).
 * Reuses unchanged prefix turn wrappers by reference during tail-text streaming so
 * `groupVisibleIntoTurns` and historical turn reconciliation do not run per token.
 * Author: Tanner
 */
import { codexDisplayItem } from './codexTranscript';
import { buildTurnRenderBlocks, type TurnRenderBlock } from './agenthubTurnBlocks';
import type { AgentHubComposerSubmitPayload } from '../components/AgentHubComposer';
import type { MergedRemoteTranscriptItem } from '../state/agentHubFsm';
import { groupVisibleIntoTurns } from '../utils/chatViewportStage';

export interface CachedAgentHubTurn {
  turnIndex: number;
  key: string;
  isUserTurn: boolean;
  items: MergedRemoteTranscriptItem[];
  blocks: TurnRenderBlock[];
  retryPayload?: AgentHubComposerSubmitPayload;
}

interface TurnBlockCacheEntry {
  items: readonly MergedRemoteTranscriptItem[];
  optsKey: string;
  blocks: TurnRenderBlock[];
  retryPayload?: AgentHubComposerSubmitPayload;
  turn: CachedAgentHubTurn;
}

interface GroupedTurnSlice {
  turnIndex: number;
  key: string;
  isUserTurn: boolean;
  items: MergedRemoteTranscriptItem[];
}

export interface AgentHubTurnCache {
  rawItems: readonly MergedRemoteTranscriptItem[];
  agent: string;
  baseOptsKey: string;
  isRemoteRunning: boolean;
  groupedTurns: GroupedTurnSlice[];
  builtTurns: CachedAgentHubTurn[];
  tailVisible: boolean;
  turnBlocksCache: Map<string, TurnBlockCacheEntry>;
}

export interface BuildAgentHubTurnsParams {
  activeItems: readonly MergedRemoteTranscriptItem[];
  agent: string;
  mergeAdjacentTools: boolean;
  showReasoning: boolean;
  showToolActivity: boolean;
  isRemoteRunning: boolean;
}

const codexDisplayCache = new WeakMap<MergedRemoteTranscriptItem, MergedRemoteTranscriptItem>();

export function getCachedCodexDisplayItem(item: MergedRemoteTranscriptItem): MergedRemoteTranscriptItem {
  const hit = codexDisplayCache.get(item);
  if (hit) return hit;
  const next = codexDisplayItem(item);
  codexDisplayCache.set(item, next);
  return next;
}

export function buildRetryPayload(prompt?: MergedRemoteTranscriptItem): AgentHubComposerSubmitPayload | undefined {
  if (!prompt || prompt.missingImageCount || prompt.text.startsWith('[附件: ')) return;
  const text = prompt.text.trim();
  if (!text && !prompt.images?.length) return;
  return {
    prompt: text,
    attachments: prompt.images?.map((image, index) => ({
      ...image,
      name: image.name || `image-${index + 1}.${image.media_type.split('/')[1]}`,
      encoding: 'base64',
    })),
  };
}

export function createAgentHubTurnCache(): AgentHubTurnCache {
  return {
    rawItems: [],
    agent: '',
    baseOptsKey: '',
    isRemoteRunning: false,
    groupedTurns: [],
    builtTurns: [],
    tailVisible: false,
    turnBlocksCache: new Map(),
  };
}

function prefixItemsEqual(
  prev: readonly MergedRemoteTranscriptItem[],
  next: readonly MergedRemoteTranscriptItem[],
  count: number,
): boolean {
  for (let i = 0; i < count; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

export function buildIncrementalAgentHubTurns(
  cache: AgentHubTurnCache,
  params: BuildAgentHubTurnsParams,
): CachedAgentHubTurn[] {
  const { activeItems, agent, mergeAdjacentTools, showReasoning, showToolActivity, isRemoteRunning } = params;
  const baseOptsKey = `${mergeAdjacentTools ? 1 : 0}${showReasoning ? 1 : 0}${showToolActivity ? 1 : 0}`;
  const isCodex = agent === 'codex';

  const sameConfig =
    cache.agent === agent &&
    cache.baseOptsKey === baseOptsKey &&
    cache.isRemoteRunning === isRemoteRunning;

  if (sameConfig && cache.rawItems === activeItems && cache.builtTurns.length > 0) {
    return cache.builtTurns;
  }

  // Incremental tail-turn fast path: pure tail-item update (same length) or single non-user tail append.
  if (sameConfig && cache.groupedTurns.length > 0 && cache.rawItems.length > 0) {
    const prevLen = cache.rawItems.length;
    const nextLen = activeItems.length;
    const isSameLengthUpdate = nextLen === prevLen;
    const isSingleAppend = nextLen === prevLen + 1;

    if (isSameLengthUpdate || isSingleAppend) {
      const prefixLen = isSameLengthUpdate ? prevLen - 1 : prevLen;
      if (prefixItemsEqual(cache.rawItems, activeItems, prefixLen)) {
        if (isSameLengthUpdate && cache.rawItems[prevLen - 1] === activeItems[nextLen - 1]) {
          cache.rawItems = activeItems;
          return cache.builtTurns;
        }
        const nextLastRaw = activeItems[nextLen - 1]!;
        const nextLastDisplay = isCodex ? getCachedCodexDisplayItem(nextLastRaw) : nextLastRaw;
        const lastGrouped = cache.groupedTurns[cache.groupedTurns.length - 1]!;
        const prevLastDisplay = lastGrouped.items[lastGrouped.items.length - 1];

        const canUpdateTailInPlace =
          nextLastDisplay.kind !== 'user' &&
          (!isSameLengthUpdate || (prevLastDisplay !== undefined && prevLastDisplay.kind !== 'user'));

        if (canUpdateTailInPlace) {
          const nextTailItems = isSameLengthUpdate
            ? [...lastGrouped.items.slice(0, -1), nextLastDisplay]
            : [...lastGrouped.items, nextLastDisplay];
          const tailOptsKey = `${baseOptsKey}${isRemoteRunning ? 1 : 0}`;
          const prevTailHit = cache.turnBlocksCache.get(lastGrouped.key);
          const nextTailBlocks = buildTurnRenderBlocks(nextTailItems, {
            mergeAdjacentTools,
            showReasoning,
            showToolActivity,
            isStreaming: isRemoteRunning,
            previousBlocks: prevTailHit?.blocks,
          });
          const retryPayload = prevTailHit
            ? prevTailHit.retryPayload
            : buildRetryPayload(nextTailItems.find((item) => item.kind === 'user'));
          const nextTailGrouped: GroupedTurnSlice = {
            ...lastGrouped,
            items: nextTailItems,
          };
          const nextTailTurn: CachedAgentHubTurn = {
            ...nextTailGrouped,
            blocks: nextTailBlocks,
            retryPayload,
          };
          const nextGroupedTurns = cache.groupedTurns.slice(0, -1);
          nextGroupedTurns.push(nextTailGrouped);

          const prefixBuilt = cache.tailVisible ? cache.builtTurns.slice(0, -1) : cache.builtTurns.slice();
          const nextTailVisible = nextTailBlocks.length > 0;
          if (nextTailVisible) {
            prefixBuilt.push(nextTailTurn);
          }

          cache.turnBlocksCache.set(lastGrouped.key, {
            items: nextTailItems,
            optsKey: tailOptsKey,
            blocks: nextTailBlocks,
            retryPayload,
            turn: nextTailTurn,
          });
          cache.rawItems = activeItems;
          cache.groupedTurns = nextGroupedTurns;
          cache.builtTurns = prefixBuilt;
          cache.tailVisible = nextTailVisible;
          return prefixBuilt;
        }
      }
    }
  }

  // Fallback: full turn grouping with per-turn block and wrapper reuse.
  const displayItems = isCodex ? activeItems.map(getCachedCodexDisplayItem) : activeItems;
  const grouped = groupVisibleIntoTurns(displayItems, 0, (item) => item.kind === 'user');
  const prevCache = cache.turnBlocksCache;
  const nextCache = new Map<string, TurnBlockCacheEntry>();
  const built: CachedAgentHubTurn[] = [];
  let tailVisible = false;

  for (let turnIdx = 0; turnIdx < grouped.turns.length; turnIdx += 1) {
    const turn = grouped.turns[turnIdx]!;
    const isTail = turnIdx === grouped.turns.length - 1;
    const isTailStreaming = isTail && isRemoteRunning;
    const optsKey = `${baseOptsKey}${isTailStreaming ? 1 : 0}`;
    const hit = prevCache.get(turn.key);
    const sameItems = Boolean(
      hit &&
      hit.items.length === turn.items.length &&
      hit.items.every((it, i) => it === turn.items[i]),
    );

    let builtTurn: CachedAgentHubTurn;
    if (sameItems && hit!.optsKey === optsKey && hit!.turn.turnIndex === turn.turnIndex) {
      builtTurn = hit!.turn;
      nextCache.set(turn.key, hit!);
    } else {
      const blocks = buildTurnRenderBlocks(turn.items, {
        mergeAdjacentTools,
        showReasoning,
        showToolActivity,
        isStreaming: isTailStreaming,
        previousBlocks: hit?.blocks,
      });
      const cachedRetry = sameItems
        ? hit!.retryPayload
        : buildRetryPayload(turn.items.find((item) => item.kind === 'user'));
      builtTurn = { ...turn, blocks, retryPayload: cachedRetry };
      nextCache.set(turn.key, {
        items: turn.items,
        optsKey,
        blocks,
        retryPayload: cachedRetry,
        turn: builtTurn,
      });
    }

    if (builtTurn.blocks.length > 0) {
      built.push(builtTurn);
      if (isTail) tailVisible = true;
    }
  }

  cache.rawItems = activeItems;
  cache.agent = agent;
  cache.baseOptsKey = baseOptsKey;
  cache.isRemoteRunning = isRemoteRunning;
  cache.groupedTurns = grouped.turns;
  cache.builtTurns = built;
  cache.tailVisible = tailVisible;
  cache.turnBlocksCache = nextCache;
  return built;
}
