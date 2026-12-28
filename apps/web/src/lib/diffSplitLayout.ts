/**
 * Osmat — Pure Split Diff Row Pairing, Responsive Threshold & Line Comment Quote Helpers
 * (`diffSplitLayout.ts`).
 * Pairs adjacent deletion/addition runs from `ParsedDiffLine` for side-by-side rendering,
 * preserves hunk/meta rows across both columns, and formats structured `<filePath>:L<num>`
 * inline review quotes.
 * Author: Tanner
 */
import type { ParsedDiffLine } from './universalDiffParser';
import { extractDiffHeaderPath } from './unifiedDiffHunkHelpers';

export type DiffViewMode = 'unified' | 'split';

export const DIFF_SPLIT_MIN_VIEWPORT_PX = 768;
export const DIFF_SPLIT_MIN_CONTAINER_PX = 640;

export interface SplitDiffCell {
  line: ParsedDiffLine;
  sourceIndex: number;
  side: 'old' | 'new';
  lineNumber?: number;
}

export type SplitDiffRow =
  | {
      kind: 'hunk';
      text: string;
      sourceIndex: number;
    }
  | {
      kind: 'meta';
      text: string;
      sourceIndex: number;
    }
  | {
      kind: 'pair';
      left: SplitDiffCell | null;
      right: SplitDiffCell | null;
    };

export interface DiffLineCommentTarget {
  sourceIndex: number;
  side: 'old' | 'new';
  lineKind: 'add' | 'del' | 'ctx';
  lineNumber?: number;
  lineText: string;
}

export interface DiffLineCommentPayload {
  filePath?: string;
  lineNumber?: number;
  side: 'old' | 'new';
  lineKind: 'add' | 'del' | 'ctx';
  lineText: string;
  note: string;
  label: string;
  quoteText: string;
}

/**
 * Returns true when both viewport (`>= 768px`) and measured container (`>= 640px`, when known)
 * have sufficient horizontal space for side-by-side split diff columns.
 */
export function canUseSplitDiffLayout(
  viewportWidth: number,
  containerWidth: number | null,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth < DIFF_SPLIT_MIN_VIEWPORT_PX) {
    return false;
  }
  if (containerWidth !== null && Number.isFinite(containerWidth) && containerWidth > 0) {
    return containerWidth >= DIFF_SPLIT_MIN_CONTAINER_PX;
  }
  return true;
}

/**
 * Pairs adjacent deleted (`del`) and added (`add`) lines from a flat `ParsedDiffLine` list
 * into side-by-side rows. Hunk headers (`hunk`) and metadata (`meta`) span both columns;
 * context (`ctx`) lines appear on both sides; uneven change hunks are padded with `null`.
 */
export function buildSplitDiffRows(lines: ReadonlyArray<ParsedDiffLine>): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let pendingDels: SplitDiffCell[] = [];
  let pendingAdds: SplitDiffCell[] = [];

  const flushChanges = () => {
    const count = Math.max(pendingDels.length, pendingAdds.length);
    for (let i = 0; i < count; i += 1) {
      rows.push({
        kind: 'pair',
        left: pendingDels[i] ?? null,
        right: pendingAdds[i] ?? null,
      });
    }
    pendingDels = [];
    pendingAdds = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.kind === 'hunk') {
      flushChanges();
      rows.push({ kind: 'hunk', text: line.text, sourceIndex: i });
      continue;
    }
    if (line.kind === 'meta') {
      flushChanges();
      rows.push({ kind: 'meta', text: line.text, sourceIndex: i });
      continue;
    }
    if (line.kind === 'ctx') {
      flushChanges();
      rows.push({
        kind: 'pair',
        left: { line, sourceIndex: i, side: 'old', lineNumber: line.oldLine },
        right: { line, sourceIndex: i, side: 'new', lineNumber: line.newLine },
      });
      continue;
    }
    if (line.kind === 'del') {
      if (pendingAdds.length > 0) {
        flushChanges();
      }
      pendingDels.push({ line, sourceIndex: i, side: 'old', lineNumber: line.oldLine });
      continue;
    }
    // line.kind === 'add'
    pendingAdds.push({ line, sourceIndex: i, side: 'new', lineNumber: line.newLine });
  }

  flushChanges();
  return rows;
}

function fenceMarkdownInlineCode(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      currentRun += 1;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding = text.startsWith('`') || text.endsWith('`');
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/**
 * Resolves a fallback file path from unified diff `+++ ` / `--- ` meta lines when `filePath`
 * is not explicitly supplied by the caller.
 */
export function inferDiffFilePath(
  lines: ReadonlyArray<ParsedDiffLine>,
  explicitPath?: string,
): string | undefined {
  const trimmed = explicitPath?.trim();
  if (trimmed) return trimmed;
  let oldCandidate = '';
  for (const line of lines) {
    if (line.kind !== 'meta' || !/^(?:\+\+\+|---) /.test(line.text)) continue;
    const path = extractDiffHeaderPath(line.text);
    if (!path || path === '/dev/null' || path === 'dev/null') continue;
    const candidate = path.replace(/^[ab]\//, '');
    if (line.text.startsWith('+++ ')) return candidate;
    oldCandidate = candidate;
  }
  return oldCandidate || undefined;
}

/**
 * Formats an inline diff line comment into a structured `<filePath>:L<lineNumber>` quote label
 * and body containing the quoted diff line and reviewer note.
 */
export function formatDiffLineCommentQuote(input: {
  filePath?: string;
  lineNumber?: number;
  side: 'old' | 'new';
  lineKind: 'add' | 'del' | 'ctx';
  lineText: string;
  note: string;
  isEn?: boolean;
}): DiffLineCommentPayload {
  const cleanPath = input.filePath?.trim() || (input.isEn ? 'diff' : '代码差异');
  const label = input.lineNumber !== undefined ? `${cleanPath}:L${input.lineNumber}` : cleanPath;
  const normalizedLine = input.lineText.replace(/\r?\n/g, ' ').trimEnd();
  const cleanNote = input.note.trim();
  const codeExcerpt = normalizedLine.trim() ? fenceMarkdownInlineCode(normalizedLine) : '';
  const quoteText = cleanNote
    ? (codeExcerpt ? `${codeExcerpt}\n${cleanNote}` : cleanNote)
    : (codeExcerpt || label);

  return {
    filePath: input.filePath?.trim() || undefined,
    lineNumber: input.lineNumber,
    side: input.side,
    lineKind: input.lineKind,
    lineText: input.lineText,
    note: cleanNote,
    label,
    quoteText,
  };
}
