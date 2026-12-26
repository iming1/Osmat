/**
 * Bounded tool output tail-window slicing, capped Find-in-Chat range collection,
 * and programmatic inner-scroll tracking (`toolOutputWindow.ts`).
 * Author: Tanner
 */
import { forEachChatFindMatch } from './chatFindMatch';

export const DEFAULT_TOOL_OUTPUT_TAIL_LINES = 300;
export const TOOL_OUTPUT_REVEAL_BATCH_LINES = 300;
export const MAX_TOOL_OUTPUT_FIND_MARKS = 200;
export const LIVE_FIND_HIGHLIGHT_THROTTLE_MS = 180;
export const INNER_TAIL_BOTTOM_EPSILON_PX = 8;
const PROGRAMMATIC_SCROLL_TTL_MS = 160;

export interface ToolOutputTailWindow {
  visibleText: string;
  hiddenLineCount: number;
  totalLineCount: number;
  startOffset: number;
  isTruncated: boolean;
}

export interface BoundedFindRanges {
  ranges: Array<readonly [number, number]>;
  truncated: boolean;
}

function countNewlinesInRange(text: string, start: number, end: number): number {
  let count = 0;
  let idx = start;
  while (idx < end) {
    const found = text.indexOf('\n', idx);
    if (found === -1 || found >= end) break;
    count += 1;
    idx = found + 1;
  }
  return count;
}

/**
 * Slices the trailing `maxLines` lines from `text` without splitting the full
 * string into an array. Preserves exact bytes for the visible tail slice.
 */
export function sliceToolOutputTail(
  text: string,
  maxLines = DEFAULT_TOOL_OUTPUT_TAIL_LINES,
): ToolOutputTailWindow {
  if (!text) {
    return {
      visibleText: '',
      hiddenLineCount: 0,
      totalLineCount: 0,
      startOffset: 0,
      isTruncated: false,
    };
  }
  const safeMax = Math.max(1, Math.floor(maxLines));
  const effectiveEnd = text.endsWith('\n') ? text.length - 1 : text.length;
  if (effectiveEnd <= 0) {
    return {
      visibleText: text,
      hiddenLineCount: 0,
      totalLineCount: 1,
      startOffset: 0,
      isTruncated: false,
    };
  }

  let seenLines = 0;
  let cursor = effectiveEnd - 1;
  let startOffset = 0;
  while (cursor >= 0) {
    const nl = text.lastIndexOf('\n', cursor);
    if (nl === -1) {
      seenLines += 1;
      startOffset = 0;
      break;
    }
    seenLines += 1;
    if (seenLines >= safeMax) {
      startOffset = nl + 1;
      break;
    }
    cursor = nl - 1;
  }

  if (startOffset === 0) {
    return {
      visibleText: text,
      hiddenLineCount: 0,
      totalLineCount: seenLines,
      startOffset: 0,
      isTruncated: false,
    };
  }

  const hiddenLineCount = countNewlinesInRange(text, 0, startOffset);
  return {
    visibleText: text.slice(startOffset),
    hiddenLineCount,
    totalLineCount: hiddenLineCount + seenLines,
    startOffset,
    isTruncated: hiddenLineCount > 0,
  };
}

/**
 * Collects at most `maxMarks` case-insensitive match ranges in `text`, stopping
 * early once the cap is exceeded so large logs never create unbounded `<mark>` nodes.
 */
export function collectBoundedFindRanges(
  text: string,
  query: string,
  maxMarks = MAX_TOOL_OUTPUT_FIND_MARKS,
): BoundedFindRanges {
  const q = query.trim();
  if (!text || !q || maxMarks <= 0) {
    return { ranges: [], truncated: false };
  }
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'gi');
  const ranges: Array<readonly [number, number]> = [];
  let truncated = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      re.lastIndex = start + 1;
      continue;
    }
    if (ranges.length >= maxMarks) {
      truncated = true;
      break;
    }
    ranges.push([start, end] as const);
  }
  return { ranges, truncated };
}

/**
 * Computes the expanded `visibleLines` count needed when Find-in-Chat activates
 * a match inside hidden earlier lines (or when earlier hidden matches exist that
 * would shift DOM `localOccurrenceIndex`).
 */
export function resolveVisibleLinesForFindMatch(
  text: string,
  query: string,
  currentVisibleLines: number,
  targetMatchIndex?: number,
  batchSize = TOOL_OUTPUT_REVEAL_BATCH_LINES,
): number {
  const q = query.trim();
  if (!text || !q) return currentVisibleLines;
  const current = sliceToolOutputTail(text, currentVisibleLines);
  if (!current.isTruncated) return currentVisibleLines;

  const hiddenPrefix = text.slice(0, current.startOffset);
  let firstHiddenOffset = -1;
  let hiddenMatchCount = 0;
  forEachChatFindMatch(hiddenPrefix, q, (start) => {
    if (firstHiddenOffset === -1) firstHiddenOffset = start;
    hiddenMatchCount += 1;
  });
  if (hiddenMatchCount === 0) return currentVisibleLines;

  if (targetMatchIndex !== undefined && targetMatchIndex < 0) {
    return currentVisibleLines;
  }

  const linesBeforeFirstMatch = countNewlinesInRange(hiddenPrefix, 0, firstHiddenOffset);
  const neededVisibleLines = current.totalLineCount - linesBeforeFirstMatch;
  if (neededVisibleLines <= currentVisibleLines) return currentVisibleLines;

  const safeBatch = Math.max(1, Math.floor(batchSize));
  const extra = neededVisibleLines - currentVisibleLines;
  const batches = Math.ceil(extra / safeBatch);
  return Math.min(current.totalLineCount, currentVisibleLines + batches * safeBatch);
}

interface ProgrammaticScrollRecord {
  expectedScrollTop: number;
  expiresAt: number;
}

const programmaticInnerScrolls = new WeakMap<Element, ProgrammaticScrollRecord>();

function readNowMs(override?: number): number {
  if (typeof override === 'number') return override;
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function markProgrammaticInnerScroll(
  el: Element,
  expectedScrollTop: number,
  nowMs?: number,
): void {
  programmaticInnerScrolls.set(el, {
    expectedScrollTop: Math.max(0, expectedScrollTop),
    expiresAt: readNowMs(nowMs) + PROGRAMMATIC_SCROLL_TTL_MS,
  });
}

export function clearProgrammaticInnerScroll(el: Element): void {
  programmaticInnerScrolls.delete(el);
}

export function isProgrammaticInnerScroll(el: Element, nowMs?: number): boolean {
  const rec = programmaticInnerScrolls.get(el);
  if (!rec) return false;
  if (readNowMs(nowMs) > rec.expiresAt) {
    programmaticInnerScrolls.delete(el);
    return false;
  }
  const scrollTop = typeof (el as HTMLElement).scrollTop === 'number' ? (el as HTMLElement).scrollTop : 0;
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const nearExpected = Math.abs(scrollTop - rec.expectedScrollTop) <= INNER_TAIL_BOTTOM_EPSILON_PX;
  const nearBottom = maxTop - scrollTop <= INNER_TAIL_BOTTOM_EPSILON_PX;
  if (nearExpected || nearBottom) return true;
  programmaticInnerScrolls.delete(el);
  return false;
}
