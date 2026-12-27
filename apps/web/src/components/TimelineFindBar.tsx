/**
 * Non-destructive Find-in-Chat sticky overlay bar (`TimelineFindBar.tsx`).
 * Renders in a zero-flow-height sticky slot so opening/closing produces 0px layout shift.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import {
  capturePriorActiveElement,
  focusWithoutScroll,
  isFocusInsideOrLost,
  restoreFindBarFocus,
} from '../utils/readingControlFocus';
import { isImeComposingEvent } from '../utils/useAccessibleOverlay';
import {
  clearMarkdownSegmentsCache,
  locateActiveFindMark,
  resolveMatchAnchorMessageId,
  revealCollapsedDetailsAncestors,
  scrollFindMarkIntoHost,
  stepFindMatchIndex,
  type TimelineFindIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import { IconArrowDown, IconArrowUp, IconClose } from './Icons';

export function useTimelineFindCacheCleanup(isOpen: boolean, scopeKey: string): void {
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    clearMarkdownSegmentsCache();
  }, [scopeKey]);

  const prevOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;
    if (wasOpen && !isOpen) {
      clearMarkdownSegmentsCache();
    }
  }, [isOpen]);

  useEffect(() => () => {
    clearMarkdownSegmentsCache();
  }, []);
}

export function useActiveFindMark({
  timelineRef,
  activeFindMatch,
  findQuery,
  hiddenEarlierCount,
  revealToken,
  getScrollContainer,
  jumpToMessage,
  keepAnchorPosition,
  notifyStreamingFrame,
}: {
  timelineRef: RefObject<HTMLDivElement | null>;
  activeFindMatch: TimelineFindMatch | null;
  findQuery: string;
  hiddenEarlierCount: number;
  revealToken: number;
  getScrollContainer: () => HTMLElement | null;
  jumpToMessage: (messageId: string, historyStart?: number) => boolean;
  keepAnchorPosition: (anchor: { preferredId?: string | null }, historyStart?: number) => void;
  notifyStreamingFrame: () => void;
}) {
  const activeMarkRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (activeMarkRef.current) {
      activeMarkRef.current.classList.remove('is-active');
      activeMarkRef.current = null;
    }
    if (!activeFindMatch || !findQuery || activeFindMatch.blockIndex < hiddenEarlierCount) return;
    let cancelled = false;
    let rafId: number | null = null;
    const applyActiveMark = (allowRetry: boolean) => {
      if (cancelled) return;
      const root = timelineRef.current;
      if (!root) return;
      const mark = locateActiveFindMark(root, activeFindMatch);
      if (!mark) {
        if (allowRetry && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          rafId = window.requestAnimationFrame(() => applyActiveMark(false));
        }
        return;
      }
      revealCollapsedDetailsAncestors(mark, root);
      mark.classList.add('is-active');
      activeMarkRef.current = mark;
      const host = getScrollContainer();
      if (!host || !host.clientHeight) return;
      if (scrollFindMarkIntoHost(mark, host, getActiveCssZoom())) {
        keepAnchorPosition({ preferredId: resolveMatchAnchorMessageId(activeFindMatch) }, hiddenEarlierCount);
        notifyStreamingFrame();
      } else {
        jumpToMessage(resolveMatchAnchorMessageId(activeFindMatch), hiddenEarlierCount);
      }
    };
    applyActiveMark(true);
    return () => {
      cancelled = true;
      if (rafId !== null && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      if (activeMarkRef.current) {
        activeMarkRef.current.classList.remove('is-active');
        activeMarkRef.current = null;
      }
    };
  }, [
    activeFindMatch,
    findQuery,
    getScrollContainer,
    hiddenEarlierCount,
    jumpToMessage,
    keepAnchorPosition,
    notifyStreamingFrame,
    revealToken,
    timelineRef,
  ]);
}

export function formatFindStatusAnnouncement(
  findQuery: string,
  totalCount: number,
  locale: 'zh' | 'en',
): string {
  if (!findQuery) return '';
  if (totalCount === 0) {
    return locale === 'en'
      ? `No matches for "${findQuery}"`
      : `未在当前对话中找到与 "${findQuery}" 匹配的内容`;
  }
  return locale === 'en'
    ? `${totalCount} ${totalCount === 1 ? 'match' : 'matches'} for "${findQuery}"`
    : `找到 ${totalCount} 处与 "${findQuery}" 匹配的内容`;
}

export { SearchHitBadge } from './SearchHitBadge';

export interface TimelineFindBarProps {
  query: string;
  activeQuery: string;
  currentIndex: number;
  totalCount: number;
  locale: 'zh' | 'en';
  findLabel: string;
  clearLabel: string;
  closeLabel: string;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onQueryChange: (value: string) => void;
  onStep: (delta: 1 | -1) => void;
  onClear: () => void;
  onClose: () => void;
}

export interface UseTimelineFindControllerOptions {
  isOpen?: boolean;
  externalQuery: string;
  scopeKey: string;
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
  buildIndex: (findQuery: string) => TimelineFindIndex;
  onExpandHistoryForMatch: (targetStart: number) => void;
  onExternalQueryChange?: (next: string) => void;
  onCleanupCache?: () => void;
  onClose: () => void;
}

export interface TimelineFindControllerResult {
  findQuery: string;
  findIndex: TimelineFindIndex;
  activeFindMatch: TimelineFindMatch | null;
  revealToken: number;
  announcedFindStatus: string;
  findBarProps: TimelineFindBarProps;
}

export function useTimelineFindController({
  isOpen = true,
  externalQuery,
  scopeKey,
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
  buildIndex,
  onExpandHistoryForMatch,
  onExternalQueryChange,
  onCleanupCache = clearMarkdownSegmentsCache,
  onClose,
}: UseTimelineFindControllerOptions): TimelineFindControllerResult {
  const [localFindQuery, setLocalFindQuery] = useState<string>(() => externalQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState<string>(() => (isOpen ? externalQuery.trim() : ''));
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [revealToken, setRevealToken] = useState<number>(() => (isOpen && externalQuery.trim() ? 1 : 0));

  const onCleanupCacheRef = useRef(onCleanupCache);
  onCleanupCacheRef.current = onCleanupCache;

  const lastExternalQueryRef = useRef(externalQuery);
  const prevIsOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevIsOpenRef.current;
    const openedNow = isOpen && !wasOpen;
    const closedNow = wasOpen && !isOpen;
    prevIsOpenRef.current = isOpen;
    if (closedNow) {
      onCleanupCacheRef.current?.();
    }
    if (lastExternalQueryRef.current !== externalQuery || openedNow) {
      lastExternalQueryRef.current = externalQuery;
      setLocalFindQuery(externalQuery);
      setDebouncedFindQuery(isOpen ? externalQuery.trim() : '');
    }
  }, [externalQuery, isOpen]);

  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    onCleanupCacheRef.current?.();
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [scopeKey]);

  useEffect(() => () => {
    onCleanupCacheRef.current?.();
  }, []);

  const rawFindQuery = isOpen ? localFindQuery.trim() : '';
  useEffect(() => {
    if (!rawFindQuery) {
      setDebouncedFindQuery('');
      return;
    }
    if (rawFindQuery === debouncedFindQuery) return;
    const timer = globalThis.setTimeout(() => setDebouncedFindQuery(rawFindQuery), 120);
    return () => globalThis.clearTimeout(timer);
  }, [rawFindQuery, debouncedFindQuery]);

  const findQuery = isOpen ? debouncedFindQuery : '';
  const findIndex = useMemo(() => buildIndex(findQuery), [buildIndex, findQuery]);

  const prevFindQueryRef = useRef(findQuery);
  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    setActiveMatchIndex(0);
    if (findQuery) setRevealToken((tok) => tok + 1);
  }, [findQuery]);

  const clampedMatchIndex = findIndex.totalCount > 0 ? Math.min(activeMatchIndex, findIndex.totalCount - 1) : 0;
  const activeFindMatch = findIndex.matches[clampedMatchIndex] ?? null;

  useEffect(() => {
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    onExpandHistoryForMatch(Math.max(0, activeFindMatch.blockIndex - 2));
  }, [activeFindMatch, hiddenEarlierCount, onExpandHistoryForMatch]);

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

  const handleQueryChange = useCallback(
    (next: string) => {
      lastExternalQueryRef.current = next;
      setLocalFindQuery(next);
      onExternalQueryChange?.(next);
    },
    [onExternalQueryChange],
  );

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (findIndex.totalCount <= 0) return;
      setActiveMatchIndex((cur) => stepFindMatchIndex(cur, findIndex.totalCount, delta));
      setRevealToken((tok) => tok + 1);
    },
    [findIndex.totalCount],
  );

  const handleClear = useCallback(() => {
    lastExternalQueryRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
    onExternalQueryChange?.('');
  }, [onExternalQueryChange]);

  const handleClose = useCallback(() => {
    onCleanupCacheRef.current?.();
    handleClear();
    onClose();
  }, [handleClear, onClose]);

  const findBarProps: TimelineFindBarProps = {
    query: localFindQuery,
    activeQuery: findQuery,
    currentIndex: clampedMatchIndex,
    totalCount: findIndex.totalCount,
    locale,
    findLabel,
    clearLabel,
    closeLabel,
    fallbackFocusRef: timelineRef,
    onQueryChange: handleQueryChange,
    onStep: stepFindMatch,
    onClear: handleClear,
    onClose: handleClose,
  };

  return {
    findQuery,
    findIndex,
    activeFindMatch,
    revealToken,
    announcedFindStatus,
    findBarProps,
  };
}

export const TimelineFindBar = memo(function TimelineFindBar({
  query,
  activeQuery,
  currentIndex,
  totalCount,
  locale,
  findLabel,
  clearLabel,
  closeLabel,
  fallbackFocusRef,
  onQueryChange,
  onStep,
  onClear,
  onClose,
}: TimelineFindBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null | undefined>(undefined);
  const fallbackRef = useRef(fallbackFocusRef);
  fallbackRef.current = fallbackFocusRef;
  const restoredOnCloseRef = useRef(false);

  if (priorFocusRef.current === undefined) {
    priorFocusRef.current = capturePriorActiveElement();
  }

  useEffect(() => {
    restoredOnCloseRef.current = false;
    return () => {
      if (restoredOnCloseRef.current) return;
      if (!isFocusInsideOrLost(barRef.current)) return;
      restoredOnCloseRef.current = true;
      restoreFindBarFocus(priorFocusRef.current, fallbackRef.current?.current ?? null, barRef.current);
    };
  }, []);

  const handleClear = () => {
    onClear();
    focusWithoutScroll(inputRef.current);
  };

  const handleClose = () => {
    restoredOnCloseRef.current = true;
    restoreFindBarFocus(priorFocusRef.current, fallbackRef.current?.current ?? null, barRef.current);
    onClose();
  };

  return (
    <div className="timeline-find-bar-slot">
      <div
        ref={barRef}
        className="timeline-find-bar"
        role="search"
        aria-label={findLabel}
        onKeyDown={(e) => {
          if (isImeComposingEvent(e)) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            handleClose();
          }
        }}
      >
        <input
          ref={inputRef}
          type="search"
          autoFocus
          placeholder={locale === 'en' ? 'Find in conversation…' : '在当前对话中搜索关键词…'}
          aria-label={findLabel}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              onStep(e.shiftKey ? -1 : 1);
            }
          }}
        />
        {activeQuery ? (
          <span className="pill tabular timeline-find-count" aria-hidden="true">
            {totalCount > 0 ? `${currentIndex + 1} / ${totalCount}` : '0 / 0'}
          </span>
        ) : null}
        <button
          type="button"
          className="timeline-find-nav-btn"
          disabled={totalCount === 0}
          aria-label={locale === 'en' ? 'Previous match' : '上一处匹配'}
          onClick={() => onStep(-1)}
        >
          <IconArrowUp size={14} />
        </button>
        <button
          type="button"
          className="timeline-find-nav-btn"
          disabled={totalCount === 0}
          aria-label={locale === 'en' ? 'Next match' : '下一处匹配'}
          onClick={() => onStep(1)}
        >
          <IconArrowDown size={14} />
        </button>
        {query ? (
          <button
            type="button"
            className="remote-search-clear"
            aria-label={clearLabel}
            onClick={handleClear}
          >
            <IconClose size={12} />
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-compact"
          style={{ minHeight: 28, padding: '0 9px' }}
          onClick={handleClose}
        >
          {closeLabel}
        </button>
      </div>
    </div>
  );
});
