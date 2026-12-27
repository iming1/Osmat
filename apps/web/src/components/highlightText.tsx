/**
 * Leaf text-match highlighting helpers (`highlightText.tsx`).
 * Extracted from `MarkdownCodeAndBlocks.tsx` and `TimelineToolGroupCard.tsx` so lightweight
 * sidebar search components do not statically pull Markdown/diff modules into the `App` chunk.
 * Author: Tanner
 */
import type { ReactNode } from 'react';
import { forEachChatFindMatch } from '../utils/chatFindMatch';

export function highlightFind(text: string, query: string, keyBase: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const nodes: ReactNode[] = [];
  let lastEnd = 0;
  let matchIdx = 0;
  forEachChatFindMatch(text, q, (start, end) => {
    if (start > lastEnd) {
      nodes.push(text.slice(lastEnd, start));
    }
    nodes.push(
      <mark key={`${keyBase}-m-${matchIdx++}`} className="chat-find-mark">
        {text.slice(start, end)}
      </mark>,
    );
    lastEnd = end;
  });
  if (matchIdx === 0) return text;
  if (lastEnd < text.length) {
    nodes.push(text.slice(lastEnd));
  }
  return nodes;
}

export function highlightMatch(text: string, query: string): ReactNode {
  return highlightFind(text, query, 'hm');
}
