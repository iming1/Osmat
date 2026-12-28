/**
 * Osmat — On-Demand Workspace Document Reader (`workspace-document-reader.ts`).
 * Allows `NodeWorkspaceOperations.readFile` to read `.pdf`, `.docx`, `.xlsx`, and `.pptx`
 * workspace files on demand via `extractDocumentText`, while keeping `BINARY_SKIP_EXTS`
 * fast for bulk `grep_search` scans.
 * Author: Tanner
 */
import type { WorkspaceReadResult } from '@osmat/protocol';
import { computeContentReadToken } from './code-intel-and-edit.js';
import { extractDocumentText, isSupportedDocumentExt } from './document-extractor.js';

export { isSupportedDocumentExt };

const MAX_DOC_READ_LINES = 2_000;
const MAX_DOC_SLICE_BYTES = 50 * 1024;

export function tryReadWorkspaceDocument(
  rawBuf: Buffer,
  relPath: string,
  params: { offsetLine?: number; limitLines?: number },
  onReadToken: (relPath: string, token: string) => void,
): WorkspaceReadResult | null {
  if (!isSupportedDocumentExt(relPath)) return null;
  const docRes = readWorkspaceDocumentFromBuffer({
    rawBuf,
    relPath,
    offsetLine: params.offsetLine,
    limitLines: params.limitLines,
  });
  if (docRes.ok) onReadToken(relPath, docRes.readToken);
  return docRes;
}

export function readWorkspaceDocumentFromBuffer(params: {
  rawBuf: Buffer;
  relPath: string;
  offsetLine?: number;
  limitLines?: number;
}): WorkspaceReadResult {
  const { rawBuf, relPath } = params;
  const extracted = extractDocumentText({ buffer: rawBuf, name: relPath });
  if (!extracted.ok) {
    return {
      ok: false,
      path: relPath,
      content: '',
      totalLines: 0,
      returnedLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      lineEnding: 'LF',
      readToken: '',
      error: `Failed to extract text from "${relPath}": ${extracted.message}`,
    };
  }

  const header = `[Extracted ${extracted.format.toUpperCase()} document: ${relPath} (${extracted.originalBytes} bytes${extracted.truncated ? ', truncated' : ''})]`;
  const fullText = `${header}\n${extracted.text}`;
  const allLines = fullText.split('\n');
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.floor(params.offsetLine ?? 1));
  const maxLines = Math.max(1, Math.min(Math.floor(params.limitLines ?? MAX_DOC_READ_LINES), MAX_DOC_READ_LINES));

  const picked: string[] = [];
  let usedBytes = 0;
  for (let idx = startLine - 1; idx < allLines.length && picked.length < maxLines; idx += 1) {
    const line = allLines[idx]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
    if (picked.length > 0 && usedBytes + lineBytes > MAX_DOC_SLICE_BYTES) break;
    picked.push(line);
    usedBytes += lineBytes;
  }

  const returnedLines = picked.length;
  const endLine = returnedLines > 0 ? startLine + returnedLines - 1 : startLine - 1;
  const truncated = endLine < totalLines || extracted.truncated;
  const nextOffsetLine = endLine < totalLines ? endLine + 1 : undefined;
  const readToken = computeContentReadToken(rawBuf);

  return {
    ok: true,
    path: relPath,
    content: picked.join('\n'),
    totalLines,
    returnedLines,
    startLine,
    endLine,
    truncated,
    ...(nextOffsetLine !== undefined ? { nextOffsetLine } : {}),
    lineEnding: 'LF',
    readToken,
  };
}
