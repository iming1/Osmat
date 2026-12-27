/**
 * Non-destructive Find-in-Chat sticky overlay bar (`TimelineFindBar.tsx`).
 * Renders in a zero-flow-height sticky slot so opening/closing produces 0px layout shift.
 * Author: Tanner
 */
import { memo, useEffect, useRef, type RefObject } from 'react';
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
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import { getFindMatchStableKey } from '../utils/timelineFindIncremental';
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

    if (revealToken <= 0) {
      lastRevealedTokenRef.current = 0;
    }

    if (!activeFindMatch || !findQuery || activeFindMatch.blockIndex < hiddenEarlierCount) {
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
