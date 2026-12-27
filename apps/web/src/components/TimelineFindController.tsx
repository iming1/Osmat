/**
 * Deferred Find-in-Chat controller (`TimelineFindController.tsx`).
 * Lazy-loaded by `OsmatRemoteTimeline.tsx` only when Find-in-Chat opens so
 * `TimelineFindBar` and `timelineFindIndex` stay out of the initial entry chunk.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  clearMarkdownSegmentsCache,
  EMPTY_TIMELINE_FIND_INDEX,
  scanTimelineBlockMatches,
  stepFindMatchIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import {
  FIND_STREAM_REFRESH_COALESCE_MS,
  getFindMatchStableKey,
  IncrementalFindIndexCache,
  resolveAnchoredFindMatchIndex,
} from '../utils/timelineFindIncremental';
import {
  formatFindStatusAnnouncement,
  TimelineFindBar,
  useActiveFindMark,
  useTimelineFindCacheCleanup,
} from './TimelineFindBar';
import type { TimelineBlock } from './TimelineToolGroupCard';

export interface TimelineFindActiveState {
  findQuery: string;
  matchingBlockIds: ReadonlySet<string>;
  activeFindMatch: TimelineFindMatch | null;
  revealToken: number;
  announcedFindStatus: string;
}

export const EMPTY_TIMELINE_FIND_STATE: TimelineFindActiveState = {
  findQuery: '',
  matchingBlockIds: new Set<string>(),
  activeFindMatch: null,
  revealToken: 0,
  announcedFindStatus: '',
};

export interface TimelineFindControllerProps {
  visibleBlocks: ReadonlyArray<TimelineBlock>;
  showReasoning: boolean;
  storeFindQuery: string;
  sessionId: string;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  timelineRef: RefObject<HTMLDivElement | null>;
  hiddenEarlierCount: number;
  getScrollContainer: () => HTMLElement | null;
  jumpToMessage: (messageId: string, historyStart?: number) => boolean;
  keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
  notifyStreamingFrame: () => void;
  onExpandHistoryForMatch: (targetStart: number) => void;
  onFindStateChange: (next: TimelineFindActiveState) => void;
  onClose: () => void;
}

export const TimelineFindController = memo(function TimelineFindController({
  visibleBlocks,
  showReasoning,
  storeFindQuery,
  sessionId,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  timelineRef,
  hiddenEarlierCount,
  getScrollContainer,
  jumpToMessage,
  keepAnchorPosition,
  notifyStreamingFrame,
  onExpandHistoryForMatch,
  onFindStateChange,
  onClose,
}: TimelineFindControllerProps) {
  const [localFindQuery, setLocalFindQuery] = useState<string>(() => storeFindQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState<string>(() => storeFindQuery.trim());
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [revealToken, setRevealToken] = useState<number>(() => (storeFindQuery.trim() ? 1 : 0));
  const lastStoreFindQueryRef = useRef(storeFindQuery);

  useEffect(() => {
    if (lastStoreFindQueryRef.current !== storeFindQuery) {
      lastStoreFindQueryRef.current = storeFindQuery;
      setLocalFindQuery(storeFindQuery);
      setDebouncedFindQuery(storeFindQuery.trim());
    }
  }, [storeFindQuery]);

  const activeMatchKeyRef = useRef('');
  useTimelineFindCacheCleanup(true, sessionId);

  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    activeMatchKeyRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [sessionId]);

  const rawFindQuery = localFindQuery.trim();
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);

  const findQuery = debouncedFindQuery;
  const findCacheRef = useRef<IncrementalFindIndexCache<object> | null>(null);
  const getFindCache = useCallback(() => {
    if (!findCacheRef.current) findCacheRef.current = new IncrementalFindIndexCache<object>();
    return findCacheRef.current;
  }, []);

  const [syncedBlocks, setSyncedBlocks] = useState(visibleBlocks);
  const latestBlocksRef = useRef(visibleBlocks);
  latestBlocksRef.current = visibleBlocks;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevIndexScopeRef = useRef({ findQuery, showReasoning, sessionId });

  const immediateIndexFlush =
    !findQuery ||
    prevIndexScopeRef.current.findQuery !== findQuery ||
    prevIndexScopeRef.current.showReasoning !== showReasoning ||
    prevIndexScopeRef.current.sessionId !== sessionId;
  const effectiveBlocks = immediateIndexFlush ? visibleBlocks : syncedBlocks;

  const buildCachedIndex = useCallback(
    (targetBlocks: ReadonlyArray<TimelineBlock>, query: string, reasoning: boolean) => {
      if (!query) return EMPTY_TIMELINE_FIND_INDEX;
      return getFindCache().build(
        targetBlocks,
        query,
        reasoning ? '1' : '0',
        (block) => (block.kind === 'entry' ? block.entry : block),
        (block, trimmedQuery) => scanTimelineBlockMatches(block, trimmedQuery, reasoning),
        (block) => (block.kind === 'entry' ? Boolean(block.omitThinking) : undefined),
      );
    },
    [getFindCache],
  );

  const findIndex = useMemo(
    () => buildCachedIndex(effectiveBlocks, findQuery, showReasoning),
    [buildCachedIndex, effectiveBlocks, findQuery, showReasoning],
  );

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const prev = prevIndexScopeRef.current;
    const sessionChanged = prev.sessionId !== sessionId;
    const scopeChanged =
      sessionChanged ||
      prev.findQuery !== findQuery ||
      prev.showReasoning !== showReasoning;
    prevIndexScopeRef.current = { findQuery, showReasoning, sessionId };

    if (sessionChanged) {
      findCacheRef.current?.clear();
    }

    if (!findQuery || scopeChanged) {
      if (refreshTimerRef.current !== null) {
        globalThis.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      setSyncedBlocks(visibleBlocks);
      return;
    }

    if (syncedBlocks === visibleBlocks) return;
    if (refreshTimerRef.current === null) {
      refreshTimerRef.current = globalThis.setTimeout(() => {
        refreshTimerRef.current = null;
        setSyncedBlocks(latestBlocksRef.current);
      }, FIND_STREAM_REFRESH_COALESCE_MS);
    }
  }, [visibleBlocks, syncedBlocks, findQuery, showReasoning, sessionId]);

  const prevFindQueryRef = useRef(findQuery);
  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    activeMatchKeyRef.current = '';
    setActiveMatchIndex(0);
    if (findQuery) setRevealToken((tok) => tok + 1);
  }, [findQuery]);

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
    onExpandHistoryForMatch(Math.max(0, activeFindMatch.blockIndex - 2));
  }, [activeFindMatch, hiddenEarlierCount, onExpandHistoryForMatch, revealToken]);

  useActiveFindMark({
    timelineRef,
    activeFindMatch,
    findQuery,
    hiddenEarlierCount,
    revealToken,
    getScrollContainer,
    jumpToMessage,
    keepAnchorPosition,
    notifyStreamingFrame,
  });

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

  useEffect(() => {
    onFindStateChange({
      findQuery,
      matchingBlockIds: findIndex.matchingBlockIds,
      activeFindMatch,
      revealToken,
      announcedFindStatus,
    });
  }, [activeFindMatch, announcedFindStatus, findIndex.matchingBlockIds, findQuery, onFindStateChange, revealToken]);

  useEffect(() => () => {
    onFindStateChange(EMPTY_TIMELINE_FIND_STATE);
  }, [onFindStateChange]);

  const stepFindMatch = useCallback((delta: 1 | -1) => {
    if (!findQuery) return;
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    const latestBlocks = latestBlocksRef.current;
    let activeIndex = findIndex;
    if (latestBlocks !== effectiveBlocks) {
      activeIndex = buildCachedIndex(latestBlocks, findQuery, showReasoning);
      setSyncedBlocks(latestBlocks);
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
  }, [buildCachedIndex, clampedMatchIndex, effectiveBlocks, findIndex, findQuery, showReasoning]);

  const handleClear = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      globalThis.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    activeMatchKeyRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, []);

  const handleClose = useCallback(() => {
    clearMarkdownSegmentsCache();
    handleClear();
    onClose();
  }, [handleClear, onClose]);

  return (
    <TimelineFindBar
      query={localFindQuery}
      activeQuery={findQuery}
      currentIndex={clampedMatchIndex}
      totalCount={findIndex.totalCount}
      locale={locale}
      findLabel={findLabel}
      clearLabel={clearLabel}
      closeLabel={closeLabel}
      fallbackFocusRef={timelineRef}
      onQueryChange={setLocalFindQuery}
      onStep={stepFindMatch}
      onClear={handleClear}
      onClose={handleClose}
    />
  );
});
