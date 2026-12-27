/**
 * Osmat — Pure Split Diff Row Pairing, Responsive Threshold & Line Comment Quote Helpers
 * (`diffSplitLayout.ts`).
 * Pairs adjacent deletion/addition runs from `ParsedDiffLine` for side-by-side rendering,
 * preserves hunk/meta rows across both columns, and formats structured `<filePath>:L<num>`
 * inline review quotes.
 * Author: Tanner
 */
import type { ParsedDiffLine } from './universalDiffParser';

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

const GIT_SIMPLE_ESCAPES: Record<string, number> = {
  '"': 0x22,
  '\\': 0x5c,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};

function decodeGitQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
        i += 3;
        continue;
      }
      const simple = GIT_SIMPLE_ESCAPES[next];
      if (simple !== undefined) {
        bytes.push(simple);
        i += 1;
        continue;
      }
    }
    for (const byte of encoder.encode(ch)) {
      bytes.push(byte);
    }
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return inner;
  }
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
    if (line.kind !== 'meta') continue;
    if (line.text.startsWith('+++ ')) {
      const rawPath = line.text.slice(4).split('\t')[0]?.trim() ?? '';
      const candidate = decodeGitQuotedPath(rawPath).replace(/^[ab]\//, '');
      if (candidate && candidate !== '/dev/null' && candidate !== 'dev/null') return candidate;
    } else if (line.text.startsWith('--- ')) {
      const rawPath = line.text.slice(4).split('\t')[0]?.trim() ?? '';
      const candidate = decodeGitQuotedPath(rawPath).replace(/^[ab]\//, '');
      if (candidate && candidate !== '/dev/null' && candidate !== 'dev/null') oldCandidate = candidate;
    }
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
