/**
 * Osmat — Non-Destructive Remote AgentHub Transcript Find Indexer (`remoteChatFind.ts`).
 * Reuses `#742`'s `TimelineFindIndex` / `TimelineFindMatch` contract so remote sessions share
 * `TimelineFindBar`, `useActiveFindMark`, stepping, disclosure expansion, and occurrence counting.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ConversationItem } from './agenthubRemoteFold';
import { splitThinkingContent } from './agenthubRemoteFold';
import type { TurnRenderBlock } from './agenthubTurnBlocks';
import { isCommandPreview } from './liveTurnProgress';
import {
  extractToolDiffStats,
  formatCleanToolHeader,
  isRedactedPathOnly,
} from '../components/AgentHubToolCard';
import {
  formatFindStatusAnnouncement,
  useActiveFindMark,
  useTimelineFindCacheCleanup,
  type TimelineFindBarProps,
} from '../components/TimelineFindBar';
import type { ToolGroupRevealTarget } from '../components/TimelineToolGroupCard';
import { toolPreview } from '../components/ToolActivitySummary';
import {
  clearMarkdownSegmentsCache,
  countCaseInsensitiveOccurrences,
  countMarkdownOccurrences,
  EMPTY_TIMELINE_FIND_INDEX,
  stepFindMatchIndex,
  type TimelineFindIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import {
  EMPTY_FIND_MATCH_SLICE,
  FIND_STREAM_REFRESH_COALESCE_MS,
  getFindMatchStableKey,
  IncrementalFindIndexCache,
  resolveAnchoredFindMatchIndex,
  type FindMatchTemplate,
} from '../utils/timelineFindIncremental';

export interface RemoteChatFindOptions {
  showReasoning?: boolean;
  showToolActivity?: boolean;
}

function collectRemoteToolOccurrenceCount(item: ConversationItem, query: string): number {
  const { label, detail } = formatCleanToolHeader(item);
  const diffExtracted = extractToolDiffStats(item);
  const diffStats = diffExtracted?.stats ?? null;
  const diffSource = diffExtracted?.source ?? null;
  const cleanDetail = detail || (diffStats && diffStats.filePath !== 'file' ? diffStats.filePath : '');
  const preview = cleanDetail ? toolPreview(label, cleanDetail) : '';
  const command = !isRedactedPathOnly(item.command) ? item.command : undefined;
  const description = !diffStats && item.description && !isRedactedPathOnly(item.description) &&
    !(command && isCommandPreview(item.description, command))
    ? item.description
    : undefined;
  const fullDetail = !diffStats && !command && cleanDetail !== description ? cleanDetail : '';

  let count = 0;
  if (preview) {
    count += countCaseInsensitiveOccurrences(preview, query);
  }
  if (diffSource !== 'command' && command) {
    count += countCaseInsensitiveOccurrences(command, query);
  }
  if (fullDetail) {
    count += countCaseInsensitiveOccurrences(fullDetail, query);
  }
  if (description) {
    count += countCaseInsensitiveOccurrences(description, query);
  }
  if (item.output?.trim() && diffSource !== 'output') {
    count += countCaseInsensitiveOccurrences(item.output, query);
  }
  return count;
}

export function scanRemoteTurnMatches(
  blocks: ReadonlyArray<TurnRenderBlock>,
  query: string,
  options: RemoteChatFindOptions = {},
): readonly FindMatchTemplate[] {
  const showReasoning = options.showReasoning === true;
  const showToolActivity = options.showToolActivity !== false;
  let slice: FindMatchTemplate[] | null = null;

  const pushMatches = (
    count: number,
    meta: Omit<FindMatchTemplate, 'localOccurrenceIndex'>,
  ) => {
    if (count <= 0) return;
    if (!slice) slice = [];
    for (let i = 0; i < count; i += 1) {
      slice.push({
        ...meta,
        localOccurrenceIndex: i,
      });
    }
  };

  for (const block of blocks) {
    if (block.kind === 'system') {
      pushMatches(countCaseInsensitiveOccurrences(block.text, query), {
        blockId: block.id,
        blockKind: 'entry',
        entryId: block.id,
        inThinking: false,
      });
      continue;
    }

    if (block.kind === 'activity') {
      const thinkingSegments: string[] = [];
      const toolItems: ConversationItem[] = [];
      for (const entry of block.entries) {
        if (entry.type === 'thinking') {
          if (!showReasoning) continue;
          const clean = entry.text.trim();
          if (clean) thinkingSegments.push(clean);
        } else if (showToolActivity) {
          toolItems.push(entry.item);
        }
      }
      const entryId = toolItems[0]?.id ?? block.key;
      if (thinkingSegments.length > 0) {
        const joinedThinking = thinkingSegments.join('\n\n---\n\n');
        pushMatches(countMarkdownOccurrences(joinedThinking, query, `remote:a:${block.key}:thinking`), {
          blockId: block.key,
          blockKind: 'tool_group',
          entryId,
          inThinking: true,
        });
      }
      for (const item of toolItems) {
        pushMatches(collectRemoteToolOccurrenceCount(item, query), {
          blockId: block.key,
          blockKind: 'tool_group',
          entryId: item.id,
          toolItemId: item.id,
          inThinking: false,
        });
      }
      continue;
    }

    const raw = block.answerText !== undefined ? block.answerText : block.item.text;
    if (block.item.kind === 'user') {
      if (!raw.trim()) continue;
      pushMatches(countCaseInsensitiveOccurrences(raw, query), {
        blockId: block.key,
        blockKind: 'entry',
        entryId: block.item.id,
        inThinking: false,
      });
      continue;
    }

    const parsed = splitThinkingContent(raw, false);
    const visibleThinking = showReasoning ? parsed.thinking?.trim() : '';
    if (visibleThinking) {
      pushMatches(countMarkdownOccurrences(visibleThinking, query, `remote:i:${block.item.id}:thinking`), {
        blockId: block.key,
        blockKind: 'entry',
        entryId: block.item.id,
        inThinking: true,
      });
    }
    if (parsed.cleanText.trim()) {
      pushMatches(countMarkdownOccurrences(parsed.cleanText, query, `remote:i:${block.item.id}:body`), {
        blockId: block.key,
        blockKind: 'entry',
        entryId: block.item.id,
        inThinking: false,
      });
    }
  }

  return slice ?? EMPTY_FIND_MATCH_SLICE;
}

export function buildRemoteTimelineFindIndex(
  turns: ReadonlyArray<{ blocks: ReadonlyArray<TurnRenderBlock> }>,
  rawQuery: string,
  options: RemoteChatFindOptions = {},
): TimelineFindIndex {
  const query = rawQuery.trim();
  if (!query) return EMPTY_TIMELINE_FIND_INDEX;

  const matches: TimelineFindMatch[] = [];
  const matchingBlockIds = new Set<string>();
  const matchingToolItemIds = new Set<string>();

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex];
    if (!turn) continue;
    const slice = scanRemoteTurnMatches(turn.blocks, query, options);
    if (slice.length === 0) continue;
    for (let i = 0; i < slice.length; i += 1) {
      const item = slice[i]!;
      matchingBlockIds.add(item.blockId);
      if (item.toolItemId) matchingToolItemIds.add(item.toolItemId);
      matches.push({
        ...item,
        blockIndex: turnIndex,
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

export function useRemoteTimelineFind({
  turns,
  findInChatOpen,
  findInChatQuery,
  showReasoning,
  showToolActivity,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  sessionScopeKey,
  hiddenEarlierCount,
  stageInnerRef,
  getScrollHost,
  viewportStage,
  setWindowLimit,
  onFindInChatOpenChange,
  onFindInChatQueryChange,
}: {
  turns: ReadonlyArray<{ blocks: ReadonlyArray<TurnRenderBlock> }>;
  findInChatOpen: boolean;
  findInChatQuery: string;
  showReasoning: boolean;
  showToolActivity: boolean;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  sessionScopeKey: string;
  hiddenEarlierCount: number;
  stageInnerRef: RefObject<HTMLDivElement | null>;
  getScrollHost: () => HTMLElement | null;
  viewportStage: {
    jumpToMessage: (messageId: string, historyStart?: number) => boolean;
    keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
    keepHistoryPosition: (historyStart: number) => void;
    notifyStreamingFrame: () => void;
  };
  setWindowLimit: Dispatch<SetStateAction<number>>;
  onFindInChatOpenChange?: (open: boolean) => void;
  onFindInChatQueryChange?: (query: string) => void;
}) {
  const [localFindQuery, setLocalFindQuery] = useState(findInChatQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState(() => (findInChatOpen ? findInChatQuery.trim() : ''));
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [revealToken, setRevealToken] = useState(() => (findInChatOpen && findInChatQuery.trim() ? 1 : 0));

  useEffect(() => {
    setLocalFindQuery(findInChatQuery);
  }, [findInChatQuery]);

  const rawFindQuery = findInChatOpen ? localFindQuery.trim() : '';
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);

  const findQuery = findInChatOpen ? debouncedFindQuery : '';
  const findCacheRef = useRef<IncrementalFindIndexCache<ReadonlyArray<TurnRenderBlock>> | null>(null);
  const getFindCache = useCallback(() => {
    if (!findCacheRef.current) findCacheRef.current = new IncrementalFindIndexCache();
    return findCacheRef.current;
  }, []);

  const [syncedTurns, setSyncedTurns] = useState(turns);
  const latestTurnsRef = useRef(turns);
  latestTurnsRef.current = turns;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevIndexScopeRef = useRef({ findQuery, showReasoning, showToolActivity, sessionScopeKey });

  const immediateIndexFlush =
    !findQuery ||
    prevIndexScopeRef.current.findQuery !== findQuery ||
    prevIndexScopeRef.current.showReasoning !== showReasoning ||
    prevIndexScopeRef.current.showToolActivity !== showToolActivity ||
    prevIndexScopeRef.current.sessionScopeKey !== sessionScopeKey;
  const effectiveTurns = immediateIndexFlush ? turns : syncedTurns;

  const buildCachedIndex = useCallback(
    (
      targetTurns: ReadonlyArray<{ blocks: ReadonlyArray<TurnRenderBlock> }>,
      query: string,
      reasoning: boolean,
      toolActivity: boolean,
    ) => {
      if (!query) return EMPTY_TIMELINE_FIND_INDEX;
      return getFindCache().build(
        targetTurns,
        query,
        `${reasoning ? 1 : 0}${toolActivity ? 1 : 0}`,
        (turn) => turn.blocks,
        (turn, trimmedQuery) => scanRemoteTurnMatches(turn.blocks, trimmedQuery, {
          showReasoning: reasoning,
          showToolActivity: toolActivity,
        }),
      );
    },
    [getFindCache],
  );

  const findIndex = useMemo(
    () => buildCachedIndex(effectiveTurns, findQuery, showReasoning, showToolActivity),
    [buildCachedIndex, effectiveTurns, findQuery, showReasoning, showToolActivity],
  );

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const prev = prevIndexScopeRef.current;
    const sessionChanged = prev.sessionScopeKey !== sessionScopeKey;
    const scopeChanged =
      sessionChanged ||
      prev.findQuery !== findQuery ||
      prev.showReasoning !== showReasoning ||
      prev.showToolActivity !== showToolActivity;
    prevIndexScopeRef.current = { findQuery, showReasoning, showToolActivity, sessionScopeKey };

    if (sessionChanged) {
      findCacheRef.current?.clear();
    }

    if (!findQuery || scopeChanged) {
      if (refreshTimerRef.current !== null) {
        globalThis.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      setSyncedTurns(turns);
      return;
    }

    if (syncedTurns === turns) return;
    if (refreshTimerRef.current === null) {
      refreshTimerRef.current = globalThis.setTimeout(() => {
        refreshTimerRef.current = null;
        setSyncedTurns(latestTurnsRef.current);
      }, FIND_STREAM_REFRESH_COALESCE_MS);
    }
  }, [turns, syncedTurns, findQuery, showReasoning, showToolActivity, sessionScopeKey]);

  const activeMatchKeyRef = useRef('');
  const prevFindQueryRef = useRef(findQuery);
  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    activeMatchKeyRef.current = '';
    setActiveMatchIndex(0);
    if (findQuery) setRevealToken((tok) => tok + 1);
  }, [findQuery]);

  useTimelineFindCacheCleanup(findInChatOpen, sessionScopeKey);

  const prevScopeRef = useRef(sessionScopeKey);
  useEffect(() => {
    if (prevScopeRef.current === sessionScopeKey) return;
    prevScopeRef.current = sessionScopeKey;
    activeMatchKeyRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [sessionScopeKey]);

  const isQueryTransition = prevFindQueryRef.current !== findQuery;
  const clampedMatchIndex = useMemo(
    () => resolveAnchoredFindMatchIndex(
      findIndex.matches,
      isQueryTransition ? '' : activeMatchKeyRef.current,
      isQueryTransition ? 0 : activeMatchIndex,
    ),
    [findIndex.matches, isQueryTransition, activeMatchIndex],
  );
  const activeFindMatch = findIndex.matches[clampedMatchIndex] ?? null;

  useEffect(() => {
    activeMatchKeyRef.current = getFindMatchStableKey(activeFindMatch);
    if (clampedMatchIndex !== activeMatchIndex) {
      setActiveMatchIndex(clampedMatchIndex);
    }
  }, [activeFindMatch, clampedMatchIndex, activeMatchIndex]);

  const lastExpandedRevealTokenRef = useRef(0);
  useEffect(() => {
    if (revealToken <= 0) {
      lastExpandedRevealTokenRef.current = 0;
      return;
    }
    if (revealToken === lastExpandedRevealTokenRef.current) return;
    lastExpandedRevealTokenRef.current = revealToken;
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    const targetStart = Math.max(0, activeFindMatch.blockIndex - 2);
    viewportStage.keepHistoryPosition(targetStart);
    setWindowLimit(turns.length - targetStart);
  }, [activeFindMatch, hiddenEarlierCount, revealToken, turns.length, viewportStage.keepHistoryPosition, setWindowLimit]);

  useActiveFindMark({
    timelineRef: stageInnerRef,
    activeFindMatch,
    findQuery,
    hiddenEarlierCount,
    revealToken,
    getScrollContainer: getScrollHost,
    jumpToMessage: viewportStage.jumpToMessage,
    keepAnchorPosition: viewportStage.keepAnchorPosition,
    notifyStreamingFrame: viewportStage.notifyStreamingFrame,
  });

  const handleQueryChange = useCallback(
    (next: string) => {
      setLocalFindQuery(next);
      onFindInChatQueryChange?.(next);
    },
    [onFindInChatQueryChange],
  );

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (!findQuery) return;
      if (refreshTimerRef.current !== null) {
        globalThis.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      const latestTurns = latestTurnsRef.current;
      let activeIndex = findIndex;
      if (latestTurns !== effectiveTurns) {
        activeIndex = buildCachedIndex(latestTurns, findQuery, showReasoning, showToolActivity);
        setSyncedTurns(latestTurns);
      }
      if (activeIndex.totalCount <= 0) return;
      const currentIdx = resolveAnchoredFindMatchIndex(
        activeIndex.matches,
        activeMatchKeyRef.current,
        clampedMatchIndex,
      );
      const nextIdx = stepFindMatchIndex(currentIdx, activeIndex.totalCount, delta);
      activeMatchKeyRef.current = getFindMatchStableKey(activeIndex.matches[nextIdx] ?? null);
      setActiveMatchIndex(nextIdx);
      setRevealToken((tok) => tok + 1);
    },
    [buildCachedIndex, clampedMatchIndex, effectiveTurns, findIndex, findQuery, showReasoning, showToolActivity],
  );

  const clearFindQuery = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    activeMatchKeyRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
    onFindInChatQueryChange?.('');
  }, [onFindInChatQueryChange]);

  const closeFindInChat = useCallback(() => {
    clearMarkdownSegmentsCache();
    clearFindQuery();
    onFindInChatOpenChange?.(false);
  }, [clearFindQuery, onFindInChatOpenChange]);

  const findStatusAnnouncement = formatFindStatusAnnouncement(findQuery, findIndex.totalCount, locale);
  const [announcedFindStatus, setAnnouncedFindStatus] = useState(findStatusAnnouncement);
  useEffect(() => {
    if (!findStatusAnnouncement) {
      setAnnouncedFindStatus('');
      return;
    }
    const timer = globalThis.setTimeout(() => setAnnouncedFindStatus(findStatusAnnouncement), 250);
    return () => globalThis.clearTimeout(timer);
  }, [findStatusAnnouncement]);

  const findBarProps: TimelineFindBarProps = {
    query: localFindQuery,
    activeQuery: findQuery,
    currentIndex: clampedMatchIndex,
    totalCount: findIndex.totalCount,
    locale,
    findLabel,
    clearLabel,
    closeLabel,
    fallbackFocusRef: stageInnerRef,
    onQueryChange: handleQueryChange,
    onStep: stepFindMatch,
    onClear: clearFindQuery,
    onClose: closeFindInChat,
  };

  const getActivityRevealTarget = useCallback(
    (blockKey: string): ToolGroupRevealTarget | undefined =>
      activeFindMatch && activeFindMatch.blockId === blockKey && revealToken > 0
        ? {
            token: revealToken,
            toolItemId: activeFindMatch.toolItemId,
            inThinking: activeFindMatch.inThinking,
            localOccurrenceIndex: activeFindMatch.localOccurrenceIndex,
          }
        : undefined,
    [activeFindMatch, revealToken],
  );

  const getThinkingRevealToken = useCallback(
    (blockKey: string): number | undefined =>
      activeFindMatch && activeFindMatch.blockId === blockKey && activeFindMatch.inThinking && revealToken > 0
        ? revealToken
        : undefined,
    [activeFindMatch, revealToken],
  );

  return {
    findQuery,
    findIndex,
    announcedFindStatus,
    findBarProps,
    getActivityRevealTarget,
    getThinkingRevealToken,
  };
}
