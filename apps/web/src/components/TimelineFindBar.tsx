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
import { canAutoFocusInput } from '../utils/useImeCompositionGuard';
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
import {
  FIND_STREAM_REFRESH_COALESCE_MS,
  getFindMatchStableKey,
  IncrementalFindIndexCache,
  resolveAnchoredFindMatchIndex,
} from '../utils/timelineFindIncremental';
import { IconArrowDown, IconArrowUp, IconClose } from './Icons';

export function useTimelineFindCacheCleanup(
  isOpen: boolean, scopeKey: string, cleanup = clearMarkdownSegmentsCache,
): void {
  const cleanupRef = useRef(cleanup);
  cleanupRef.current = cleanup;
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    cleanupRef.current();
  }, [scopeKey]);

  const prevOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;
    if (wasOpen && !isOpen) {
      cleanupRef.current();
    }
  }, [isOpen]);

  useEffect(() => () => {
    cleanupRef.current();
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
  const lastRevealedTokenRef = useRef<number>(0);
  const lastActiveMatchKeyRef = useRef<string>('');

  useEffect(() => () => {
    if (activeMarkRef.current) {
      activeMarkRef.current.classList.remove('is-active');
      activeMarkRef.current = null;
    }
    lastActiveMatchKeyRef.current = '';
  }, []);

  useEffect(() => {
    const clearActiveMark = () => {
      if (activeMarkRef.current) {
        activeMarkRef.current.classList.remove('is-active');
        activeMarkRef.current = null;
      }
      lastActiveMatchKeyRef.current = '';
    };

    if (!activeFindMatch || !findQuery) {
      lastRevealedTokenRef.current = revealToken;
      clearActiveMark();
      return;
    }
    if (activeFindMatch.blockIndex < hiddenEarlierCount) {
      clearActiveMark();
      return;
    }

    const shouldReveal = revealToken > 0 && revealToken !== lastRevealedTokenRef.current;
    const matchKey = getFindMatchStableKey(activeFindMatch);

    if (!shouldReveal && activeMarkRef.current?.isConnected && lastActiveMatchKeyRef.current === matchKey) {
      return;
    }

    clearActiveMark();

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
        } else if (shouldReveal) {
          lastRevealedTokenRef.current = revealToken;
        }
        return;
      }
      mark.classList.add('is-active');
      activeMarkRef.current = mark;
      lastActiveMatchKeyRef.current = matchKey;

      if (!shouldReveal) return;

      lastRevealedTokenRef.current = revealToken;
      revealCollapsedDetailsAncestors(mark, root);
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

export interface TimelineFindHiddenTargetNotice {
  message: string;
  actionLabel: string;
  onAction: () => void;
  dismissLabel?: string;
  onDismiss?: () => void;
}

export interface TimelineFindBarProps {
  query: string;
  activeQuery: string;
  currentIndex: number;
  totalCount: number;
  hiddenTargetNotice?: TimelineFindHiddenTargetNotice | null;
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

export interface TimelineFindTargetItem {
  itemId: string;
  nonce: number;
}

export interface UseTimelineFindControllerOptions<TUnit> {
  isOpen?: boolean;
  externalQuery: string;
  targetItem?: TimelineFindTargetItem | null;
  targetHidden?: boolean;
  hiddenTargetNotice?: TimelineFindHiddenTargetNotice | null;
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
  units: readonly TUnit[];
  optionsKey: string;
  buildIndex: (units: readonly TUnit[], query: string, cache: IncrementalFindIndexCache<object>) => TimelineFindIndex;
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

export function useTimelineFindController<TUnit,>({
  isOpen = true,
  externalQuery,
  targetItem = null,
  targetHidden = false,
  hiddenTargetNotice = null,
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
  units,
  optionsKey,
  buildIndex,
  onExpandHistoryForMatch,
  onExternalQueryChange,
  onCleanupCache = clearMarkdownSegmentsCache,
  onClose,
}: UseTimelineFindControllerOptions<TUnit>): TimelineFindControllerResult {
  const [localFindQuery, setLocalFindQuery] = useState<string>(() => externalQuery);
  const [debouncedFindQuery, setDebouncedFindQuery] = useState<string>(() => (isOpen ? externalQuery.trim() : ''));
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [revealToken, setRevealToken] = useState<number>(() => (isOpen && externalQuery.trim() && !targetHidden ? 1 : 0));
  const [dismissedTargetNonce, setDismissedTargetNonce] = useState<number>(0);

  useTimelineFindCacheCleanup(isOpen, scopeKey, onCleanupCache);
  const activeKey = useRef('');
  const lastHandledTargetNonceRef = useRef<number>(0);

  const lastExternalQueryRef = useRef(externalQuery);
  const prevIsOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevIsOpenRef.current;
    const openedNow = isOpen && !wasOpen;
    prevIsOpenRef.current = isOpen;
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
    activeKey.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
  }, [scopeKey]);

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

  const findQuery = isOpen && prevScopeRef.current === scopeKey ? debouncedFindQuery : '';
  const cache = useMemo(() => new IncrementalFindIndexCache<object>(), [scopeKey, isOpen]);
  const [syncedUnits, setSyncedUnits] = useState<readonly TUnit[] | null>(findQuery ? units : null);
  const latestUnits = useRef(units);
  latestUnits.current = units;
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRefresh = useCallback(() => {
    if (refreshTimer.current !== null) globalThis.clearTimeout(refreshTimer.current);
    refreshTimer.current = null;
  }, []);
  useEffect(() => cancelRefresh, [cancelRefresh]);

  const prevFindQueryRef = useRef(findQuery);
  const previousOptions = useRef(optionsKey);
  const queryChanged = prevFindQueryRef.current !== findQuery;
  const flush = !findQuery || queryChanged || previousOptions.current !== optionsKey;
  const indexedUnits = flush ? units : syncedUnits ?? units;
  const findIndex = useMemo(
    () => buildIndex(indexedUnits, findQuery, cache),
    [buildIndex, indexedUnits, findQuery, cache],
  );

  useEffect(() => {
    previousOptions.current = optionsKey;
    if (flush) {
      cancelRefresh();
      if (findQuery || syncedUnits) setSyncedUnits(findQuery ? units : null);
    } else if (units !== syncedUnits && refreshTimer.current === null) {
      refreshTimer.current = globalThis.setTimeout(() => {
        refreshTimer.current = null;
        setSyncedUnits(latestUnits.current);
      }, FIND_STREAM_REFRESH_COALESCE_MS);
    }
  }, [units, syncedUnits, flush, optionsKey, findQuery, cancelRefresh]);

  const isTargetHidden = Boolean(
    findQuery
      && targetHidden
      && targetItem?.itemId
      && lastHandledTargetNonceRef.current !== targetItem.nonce
      && dismissedTargetNonce !== targetItem.nonce,
  );

  const pendingTargetIdx = useMemo(() => {
    if (!findQuery || !targetItem?.itemId || isTargetHidden) return -1;
    if (lastHandledTargetNonceRef.current === targetItem.nonce || dismissedTargetNonce === targetItem.nonce) return -1;
    return findIndex.matches.findIndex(
      (match) => match.entryId === targetItem.itemId || match.toolItemId === targetItem.itemId,
    );
  }, [dismissedTargetNonce, findIndex.matches, findQuery, isTargetHidden, targetItem]);

  useEffect(() => {
    if (prevFindQueryRef.current === findQuery) return;
    prevFindQueryRef.current = findQuery;
    activeKey.current = '';
    setActiveMatchIndex(0);
    if (findQuery && !isTargetHidden) setRevealToken((tok) => tok + 1);
    else setRevealToken(0);
  }, [findQuery, isTargetHidden]);

  useEffect(() => {
    if (!targetItem?.itemId || !findQuery || isTargetHidden) return;
    if (lastHandledTargetNonceRef.current === targetItem.nonce || dismissedTargetNonce === targetItem.nonce) return;
    if (pendingTargetIdx < 0) return;
    lastHandledTargetNonceRef.current = targetItem.nonce;
    activeKey.current = getFindMatchStableKey(findIndex.matches[pendingTargetIdx] ?? null);
    setActiveMatchIndex(pendingTargetIdx);
    setRevealToken((tok) => tok + 1);
  }, [dismissedTargetNonce, findIndex.matches, findQuery, isTargetHidden, pendingTargetIdx, targetItem]);

  const clampedMatchIndex = useMemo(
    () => pendingTargetIdx >= 0
      ? pendingTargetIdx
      : queryChanged ? 0 : resolveAnchoredFindMatchIndex(findIndex.matches, activeKey.current, activeMatchIndex),
    [findIndex.matches, pendingTargetIdx, queryChanged, activeMatchIndex],
  );
  const activeFindMatch = isTargetHidden ? null : (findIndex.matches[clampedMatchIndex] ?? null);
  useEffect(() => {
    activeKey.current = getFindMatchStableKey(activeFindMatch);
    if (activeMatchIndex !== clampedMatchIndex) setActiveMatchIndex(clampedMatchIndex);
  }, [activeFindMatch, clampedMatchIndex, activeMatchIndex]);

  const lastNavigation = useRef({ token: 0, key: '' });
  const targetKey = getFindMatchStableKey(activeFindMatch);
  const revealTarget = !queryChanged &&
    (lastNavigation.current.token !== revealToken || lastNavigation.current.key === targetKey);
  useEffect(() => {
    if (lastNavigation.current.token === revealToken) return;
    lastNavigation.current = { token: revealToken, key: targetKey };
    if (!revealToken) return;
    if (!activeFindMatch || activeFindMatch.blockIndex >= hiddenEarlierCount) return;
    onExpandHistoryForMatch(Math.max(0, activeFindMatch.blockIndex - 2));
  }, [activeFindMatch, hiddenEarlierCount, onExpandHistoryForMatch, revealToken, targetKey]);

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

  const findStatusAnnouncement = isTargetHidden && hiddenTargetNotice
    ? hiddenTargetNotice.message
    : formatFindStatusAnnouncement(findQuery, findIndex.totalCount, locale);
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
      if (targetItem) {
        lastHandledTargetNonceRef.current = targetItem.nonce;
        setDismissedTargetNonce(targetItem.nonce);
      }
      lastExternalQueryRef.current = next;
      setLocalFindQuery(next);
      onExternalQueryChange?.(next);
    },
    [onExternalQueryChange, targetItem],
  );

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (!findQuery) return;
      if (targetItem) {
        lastHandledTargetNonceRef.current = targetItem.nonce;
        setDismissedTargetNonce(targetItem.nonce);
      }
      cancelRefresh();
      const latest = latestUnits.current;
      const index = latest === indexedUnits ? findIndex : buildIndex(latest, findQuery, cache);
      if (latest !== indexedUnits) setSyncedUnits(latest);
      if (!index.totalCount) return;
      const current = resolveAnchoredFindMatchIndex(index.matches, activeKey.current, clampedMatchIndex);
      const next = stepFindMatchIndex(current, index.totalCount, delta);
      activeKey.current = getFindMatchStableKey(index.matches[next] ?? null);
      setActiveMatchIndex(next);
      setRevealToken((tok) => tok + 1);
    },
    [findQuery, targetItem, cancelRefresh, indexedUnits, findIndex, buildIndex, cache, clampedMatchIndex],
  );

  const handleClear = useCallback(() => {
    if (targetItem) {
      lastHandledTargetNonceRef.current = targetItem.nonce;
      setDismissedTargetNonce(targetItem.nonce);
    }
    cancelRefresh();
    activeKey.current = '';
    lastExternalQueryRef.current = '';
    setLocalFindQuery('');
    setDebouncedFindQuery('');
    setActiveMatchIndex(0);
    setRevealToken(0);
    onExternalQueryChange?.('');
  }, [onExternalQueryChange, cancelRefresh, targetItem]);

  const handleClose = useCallback(() => {
    onCleanupCache();
    handleClear();
    onClose();
  }, [handleClear, onCleanupCache, onClose]);

  const findBarProps: TimelineFindBarProps = {
    query: localFindQuery,
    activeQuery: findQuery,
    currentIndex: clampedMatchIndex,
    totalCount: findIndex.totalCount,
    hiddenTargetNotice: isTargetHidden ? hiddenTargetNotice : null,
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
    revealToken: revealTarget ? revealToken : 0,
    announcedFindStatus,
    findBarProps,
  };
}

export const TimelineFindBar = memo(function TimelineFindBar({
  query,
  activeQuery,
  currentIndex,
  totalCount,
  hiddenTargetNotice = null,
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

  const bar = (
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
        autoFocus={canAutoFocusInput()}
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
  );

  return (
    <div className="timeline-find-bar-slot">
      {hiddenTargetNotice ? (
        <>
          {bar}
          <div className="timeline-find-notice" role="status">
            <span>{hiddenTargetNotice.message}</span>
            <button
              type="button"
              className="btn btn-compact timeline-find-notice-btn"
              onClick={hiddenTargetNotice.onAction}
            >
              {hiddenTargetNotice.actionLabel}
            </button>
            {hiddenTargetNotice.onDismiss ? (
              <button
                type="button"
                className="remote-search-clear"
                aria-label={hiddenTargetNotice.dismissLabel ?? (locale === 'en' ? 'Dismiss' : '关闭')}
                onClick={hiddenTargetNotice.onDismiss}
              >
                <IconClose size={12} />
              </button>
            ) : null}
          </div>
        </>
      ) : bar}
    </div>
  );
});
