/**
 * Deferred Find-in-Chat controller (`TimelineFindController.tsx`).
 * Lazy-loaded by `OsmatRemoteTimeline.tsx` only when Find-in-Chat opens so
 * `TimelineFindBar` and `timelineFindIndex` stay out of the initial entry chunk.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, type RefObject } from 'react';
import {
  buildTimelineFindIndex,
  type TimelineFindMatch,
} from '../utils/timelineFindIndex';
import {
  TimelineFindBar,
  useTimelineFindController,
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
  const buildIndex = useCallback(
    (query: string) => buildTimelineFindIndex(visibleBlocks, query, showReasoning),
    [visibleBlocks, showReasoning],
  );

  const {
    findQuery,
    findIndex,
    activeFindMatch,
    revealToken,
    announcedFindStatus,
    findBarProps,
  } = useTimelineFindController({
    externalQuery: storeFindQuery,
    scopeKey: sessionId,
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
    onClose,
  });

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

  return <TimelineFindBar {...findBarProps} />;
});
