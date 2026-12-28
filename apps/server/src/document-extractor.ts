/**
 * Osmat — Pure-Node Document Text Extractor with Bounded SHA-256 LRU Cache (`document-extractor.ts`).
 * Supports `.pdf`, `.docx`, `.xlsx`, and `.pptx` using only Node built-ins (`node:crypto`, `node:zlib`)
 * so standalone desktop hub bundles (`osmat-hub.mjs`) need zero native addons or worker assets.
 * Enforces zero-mock honesty: fails fast on empty, oversized, corrupted, encrypted, or textless scanned PDFs.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { MAX_EXTRACT_DOCUMENT_BYTES, MAX_EXTRACTED_DOCUMENT_CHARS } from '@osmat/protocol';
import { extractDocx, extractPptx, extractXlsx, normalizeExtractedText } from './office-xml-extractor.js';

export type SupportedDocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx';

export type DocumentExtractErrorCode =
  | 'empty_file'
  | 'file_too_large'
  | 'unsupported_format'
  | 'encrypted_document'
  | 'corrupted_document'
  | 'no_extractable_text';

export type DocumentExtractResult =
  | {
      ok: true;
      format: SupportedDocumentFormat;
      text: string;
      totalChars: number;
      truncated: boolean;
      originalBytes: number;
      sha256: string;
      cached: boolean;
    }
  | {
      ok: false;
      code: DocumentExtractErrorCode;
      message: string;
    };

const MAX_CACHE_ENTRIES = 64;
const MAX_PDF_STREAM_OUT_BYTES = 16 * 1024 * 1024;
const MAX_PDF_TOTAL_OUT_BYTES = 48 * 1024 * 1024;

const LEGACY_OFFICE_EXTS = new Set(['.doc', '.xls', '.ppt']);
const LEGACY_OFFICE_MIMES = new Set([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

interface CachedExtractEntry {
  format: SupportedDocumentFormat;
  fullText: string;
}

const extractLruCache = new Map<string, CachedExtractEntry>();

export function clearDocumentExtractCache(): void {
  extractLruCache.clear();
}

export function detectDocumentFormat(
  name?: string,
  mediaType?: string,
): { format: SupportedDocumentFormat } | { legacy: true } | null {
  const mime = (mediaType ?? '').trim().toLowerCase().split(';')[0] ?? '';
  const ext = extname((name ?? '').trim()).toLowerCase();
  if (mime === 'application/pdf' || ext === '.pdf') return { format: 'pdf' };
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === '.docx'
  ) {
    return { format: 'docx' };
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    ext === '.xlsx'
  ) {
    return { format: 'xlsx' };
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    ext === '.pptx'
  ) {
    return { format: 'pptx' };
  }
  if (LEGACY_OFFICE_EXTS.has(ext) || LEGACY_OFFICE_MIMES.has(mime)) {
    return { legacy: true };
  }
  return null;
}

export function isSupportedDocumentExt(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === '.pdf' || ext === '.docx' || ext === '.xlsx' || ext === '.pptx';
}

function decodeUtf16Be(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  }
  return out;
}

function decodeHexToString(hexRaw: string, cmap: Map<string, string>): string {
  const hex = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!hex) return '';
  if (cmap.size > 0) {
    let mapped = '';
    let matchedAny = false;
    for (let i = 0; i < hex.length; ) {
      const k4 = i + 4 <= hex.length ? hex.slice(i, i + 4) : '';
      const k2 = i + 2 <= hex.length ? hex.slice(i, i + 2) : '';
      if (k4 && cmap.has(k4)) {
        mapped += cmap.get(k4)!;
        matchedAny = true;
        i += 4;
      } else if (k2 && cmap.has(k2)) {
        mapped += cmap.get(k2)!;
        matchedAny = true;
        i += 2;
      } else {
        const code = Number.parseInt(hex.slice(i, i + 2), 16);
        if (Number.isFinite(code) && code >= 0x20 && code <= 0x7e) mapped += String.fromCharCode(code);
        i += 2;
      }
    }
    if (matchedAny) return mapped;
  }
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Be(bytes.subarray(2));
  }
  return Buffer.from(bytes).toString('latin1');
}

function parsePdfLiteralString(src: string, startIndex: number): { value: string; nextIndex: number } {
  const bytes: number[] = [];
  let depth = 1;
  let i = startIndex + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i]!;
    if (ch === '\\') {
      i += 1;
      if (i >= src.length) break;
      const esc = src[i]!;
      if (esc === 'n') bytes.push(10);
      else if (esc === 'r') bytes.push(13);
      else if (esc === 't') bytes.push(9);
      else if (esc === 'b') bytes.push(8);
      else if (esc === 'f') bytes.push(12);
      else if (esc === '\r') {
        if (src[i + 1] === '\n') i += 1;
      } else if (esc === '\n') {
        // Line continuation
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        if (src[i + 1] && src[i + 1]! >= '0' && src[i + 1]! <= '7') {
          oct += src[++i]!;
          if (src[i + 1] && src[i + 1]! >= '0' && src[i + 1]! <= '7') oct += src[++i]!;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
      }
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      bytes.push(40);
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth > 0) bytes.push(41);
      i += 1;
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }
  const arr = Uint8Array.from(bytes);
  const value =
    arr.length >= 2 && arr[0] === 0xfe && arr[1] === 0xff
      ? decodeUtf16Be(arr.subarray(2))
      : Buffer.from(arr).toString('latin1');
  return { value, nextIndex: i };
}

function collectPdfCmap(streamText: string, cmap: Map<string, string>): void {
  if (!streamText.includes('beginbfchar') && !streamText.includes('beginbfrange')) return;
  const decodeTargetHex = (hex: string): string => {
    const clean = hex.replace(/\s+/g, '');
    const bytes = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return bytes.length >= 2 ? decodeUtf16Be(bytes) : Buffer.from(bytes).toString('latin1');
  };
  const charBlockRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let cm: RegExpExecArray | null;
  while ((cm = charBlockRe.exec(streamText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(cm[1] ?? '')) !== null) {
      cmap.set(pm[1]!.toUpperCase(), decodeTargetHex(pm[2]!));
    }
  }
  const rangeBlockRe = /beginbfrange([\s\S]*?)endbfrange/g;
  let rm: RegExpExecArray | null;
  while ((rm = rangeBlockRe.exec(streamText)) !== null) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let lm: RegExpExecArray | null;
    while ((lm = lineRe.exec(rm[1] ?? '')) !== null) {
      const start = Number.parseInt(lm[1]!, 16);
      const end = Number.parseInt(lm[2]!, 16);
      const dstStart = Number.parseInt(lm[3]!, 16);
      const width = lm[1]!.length;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 512) continue;
      for (let code = start; code <= end; code += 1) {
        const key = code.toString(16).toUpperCase().padStart(width, '0');
        cmap.set(key, String.fromCodePoint(dstStart + (code - start)));
      }
    }
  }
}

function extractTextFromPdfContentStream(content: string, cmap: Map<string, string>): string {
  const out: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch: RegExpExecArray | null;
  while ((btMatch = btRe.exec(content)) !== null) {
    const block = btMatch[1] ?? '';
    const lineParts: string[] = [];
    let i = 0;
    const len = block.length;
    const pendingStrings: string[] = [];
    while (i < len) {
      const ch = block[i]!;
      if (ch === '(') {
        const parsed = parsePdfLiteralString(block, i);
        pendingStrings.push(parsed.value);
        i = parsed.nextIndex;
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end === -1) break;
        pendingStrings.push(decodeHexToString(block.slice(i + 1, end), cmap));
        i = end + 1;
        continue;
      }
      if (ch === '[') {
        let j = i + 1;
        let joined = '';
        while (j < len && block[j] !== ']') {
          if (block[j] === '(') {
            const parsed = parsePdfLiteralString(block, j);
            joined += parsed.value;
            j = parsed.nextIndex;
          } else if (block[j] === '<' && block[j + 1] !== '<') {
            const end = block.indexOf('>', j + 1);
            if (end === -1) break;
            joined += decodeHexToString(block.slice(j + 1, end), cmap);
            j = end + 1;
          } else if (block[j] === '-' || (block[j]! >= '0' && block[j]! <= '9')) {
            let k = j + 1;
            while (k < len && /[\d.]/.test(block[k]!)) k += 1;
            const num = Number.parseFloat(block.slice(j, k));
            if (Number.isFinite(num) && num <= -180 && joined && !joined.endsWith(' ')) joined += ' ';
            j = k;
          } else {
            j += 1;
          }
        }
        pendingStrings.push(joined);
        i = j < len ? j + 1 : len;
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (pendingStrings.length > 0) {
          lineParts.push('\n', pendingStrings.pop()!);
          pendingStrings.length = 0;
        }
        i += 1;
        continue;
      }
      if (/[A-Za-z*]/.test(ch)) {
        let k = i + 1;
        while (k < len && /[A-Za-z0-9*]/.test(block[k]!)) k += 1;
        const op = block.slice(i, k);
        if (op === 'Tj' || op === 'TJ') {
          if (pendingStrings.length > 0) {
            lineParts.push(pendingStrings.pop()!);
            pendingStrings.length = 0;
          }
        } else if (op === 'T*' || op === 'Td' || op === 'TD' || op === 'Tm') {
          if (lineParts.length > 0 && !lineParts[lineParts.length - 1]!.endsWith('\n')) {
            lineParts.push('\n');
          }
          pendingStrings.length = 0;
        }
        i = k;
        continue;
      }
      i += 1;
    }
    const chunk = lineParts.join('').trim();
    if (chunk) out.push(chunk);
  }
  return out.join('\n');
}

function extractPdf(buf: Buffer): { ok: true; text: string } | { ok: false; code: DocumentExtractErrorCode; message: string } {
  const headerSlice = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  if (!headerSlice.includes('%PDF-')) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid PDF file: missing %PDF- header.' };
  }
  const latin1 = buf.toString('latin1');
  if (/\/Encrypt\b/.test(latin1)) {
    return {
      ok: false,
      code: 'encrypted_document',
      message: 'Encrypted or password-protected PDF cannot be extracted.',
    };
  }

  const decodedStreams: string[] = [];
  let totalDecompressed = 0;
  let searchPos = 0;
  const streamToken = Buffer.from('stream');
  const endStreamToken = Buffer.from('endstream');

  while (searchPos < buf.length) {
    const sIdx = buf.indexOf(streamToken, searchPos);
    if (sIdx === -1) break;
    const afterKeyword = sIdx + 6;
    let dataStart = afterKeyword;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a) dataStart += 1;
    else {
      searchPos = afterKeyword;
      continue;
    }
    const eIdx = buf.indexOf(endStreamToken, dataStart);
    if (eIdx === -1) break;
    searchPos = eIdx + 9;

    const prevEndObj = buf.lastIndexOf(Buffer.from('endobj'), sIdx);
    const dictStart = Math.max(prevEndObj >= 0 ? prevEndObj + 6 : 0, sIdx - 512);
    const dictText = buf.subarray(dictStart, sIdx).toString('latin1');
    if (/\/Subtype\s*\/Image\b/.test(dictText)) continue;

    let rawStream = buf.subarray(dataStart, eIdx);
    if (rawStream.length >= 2 && rawStream[rawStream.length - 2] === 0x0d && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 2);
    } else if (rawStream.length >= 1 && (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)) {
      rawStream = rawStream.subarray(0, rawStream.length - 1);
    }

    const isFlate = /\/FlateDecode\b/.test(dictText);
    const hasUnsupportedFilter = /\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(dictText);
    if (hasUnsupportedFilter) continue;

    let contentBuf: Buffer | null = null;
    if (isFlate) {
      try {
        contentBuf = inflateSync(rawStream, { maxOutputLength: MAX_PDF_STREAM_OUT_BYTES });
      } catch {
        try {
          contentBuf = inflateRawSync(rawStream, { maxOutputLength: MAX_PDF_STREAM_OUT_BYTES });
        } catch {
          contentBuf = null;
        }
      }
    } else {
      contentBuf = rawStream;
    }
    if (!contentBuf || contentBuf.length === 0) continue;
    totalDecompressed += contentBuf.length;
    if (totalDecompressed > MAX_PDF_TOTAL_OUT_BYTES) break;
    decodedStreams.push(contentBuf.toString('latin1'));
  }

  const cmap = new Map<string, string>();
  for (const s of decodedStreams) collectPdfCmap(s, cmap);

  const textChunks: string[] = [];
  for (const s of decodedStreams) {
    if (!s.includes('BT')) continue;
    const chunk = extractTextFromPdfContentStream(s, cmap);
    if (chunk) textChunks.push(chunk);
  }
  const text = normalizeExtractedText(textChunks.join('\n\n'));
  if (!text) {
    return {
      ok: false,
      code: 'no_extractable_text',
      message: 'No extractable text layer found in PDF (it may be a scanned image-only PDF). Use a PDF-capable model for native PDF reading.',
    };
  }
  return { ok: true, text };
}

function getCached(sha256: string): CachedExtractEntry | undefined {
  const hit = extractLruCache.get(sha256);
  if (!hit) return undefined;
  extractLruCache.delete(sha256);
  extractLruCache.set(sha256, hit);
  return hit;
}

function setCached(sha256: string, entry: CachedExtractEntry): void {
  if (extractLruCache.has(sha256)) {
    extractLruCache.delete(sha256);
  } else if (extractLruCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = extractLruCache.keys().next().value;
    if (oldest !== undefined) extractLruCache.delete(oldest);
  }
  extractLruCache.set(sha256, entry);
}

export function extractDocumentText(params: {
  buffer: Buffer;
  name?: string;
  mediaType?: string;
  maxChars?: number;
}): DocumentExtractResult {
  const { buffer, name, mediaType } = params;
  if (!buffer || buffer.length === 0) {
    return { ok: false, code: 'empty_file', message: 'Document file is empty.' };
  }
  if (buffer.length > MAX_EXTRACT_DOCUMENT_BYTES) {
    return {
      ok: false,
      code: 'file_too_large',
      message: `Document exceeds the ${Math.round(MAX_EXTRACT_DOCUMENT_BYTES / (1024 * 1024))} MiB extraction limit.`,
    };
  }
  const detected = detectDocumentFormat(name, mediaType);
  if (!detected) {
    return {
      ok: false,
      code: 'unsupported_format',
      message: 'Unsupported document format. Supported formats: .pdf, .docx, .xlsx, .pptx.',
    };
  }
  if ('legacy' in detected) {
    return {
      ok: false,
      code: 'unsupported_format',
      message: 'Legacy binary Office formats (.doc, .xls, .ppt) are not supported. Convert to .docx, .xlsx, .pptx, or .pdf.',
    };
  }

  const maxChars = Math.max(
    256,
    Math.min(MAX_EXTRACTED_DOCUMENT_CHARS, Math.floor(params.maxChars ?? MAX_EXTRACTED_DOCUMENT_CHARS)),
  );
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const cached = getCached(sha256);
  if (cached && cached.format === detected.format) {
    const truncated = cached.fullText.length > maxChars;
    return {
      ok: true,
      format: cached.format,
      text: truncated ? cached.fullText.slice(0, maxChars) : cached.fullText,
      totalChars: cached.fullText.length,
      truncated,
      originalBytes: buffer.length,
      sha256,
      cached: true,
    };
  }

  const extracted =
    detected.format === 'pdf'
      ? extractPdf(buffer)
      : detected.format === 'docx'
        ? extractDocx(buffer)
        : detected.format === 'xlsx'
          ? extractXlsx(buffer)
          : extractPptx(buffer);
  if (!extracted.ok) return extracted;

  setCached(sha256, { format: detected.format, fullText: extracted.text });
  const truncated = extracted.text.length > maxChars;
  return {
    ok: true,
    format: detected.format,
    text: truncated ? extracted.text.slice(0, maxChars) : extracted.text,
    totalChars: extracted.text.length,
    truncated,
    originalBytes: buffer.length,
    sha256,
    cached: false,
  };
}
