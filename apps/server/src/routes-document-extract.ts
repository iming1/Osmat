/**
 * Osmat — Dedicated Document Extraction HTTP Route (`POST /v1/documents/extract`).
 * Validates base64 payloads, enforces size limits, and delegates to `extractDocumentText`.
 * Returns HTTP 400 on empty, oversized, malformed, encrypted, corrupted, or textless documents.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_EXTRACT_DOCUMENT_BYTES, MAX_EXTRACTED_DOCUMENT_CHARS } from '@osmat/protocol';
import { extractDocumentText } from './document-extractor.js';
import { readJsonBody, sendJson } from './routes-v2.js';

const MAX_EXTRACT_BODY_BYTES = Math.ceil((MAX_EXTRACT_DOCUMENT_BYTES * 4) / 3) + 64 * 1024;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export async function handleDocumentExtractRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
): Promise<boolean> {
  if (method !== 'POST' || pathname !== '/v1/documents/extract') return false;

  const body = await readJsonBody(req, 30_000, MAX_EXTRACT_BODY_BYTES);
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  const mediaType = typeof body.mediaType === 'string' ? body.mediaType.trim().slice(0, 120) : undefined;
  const rawBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.replace(/\s+/g, '') : '';
  if (!rawBase64) {
    sendJson(res, 400, { ok: false, error: 'empty_file', message: 'Non-empty dataBase64 document payload is required.' });
    return true;
  }
  if (rawBase64.length % 4 !== 0 || !STRICT_BASE64_RE.test(rawBase64)) {
    sendJson(res, 400, { ok: false, error: 'corrupted_document', message: 'Malformed base64 document payload.' });
    return true;
  }
  const decodedBytes = Buffer.byteLength(rawBase64, 'base64');
  if (decodedBytes <= 0) {
    sendJson(res, 400, { ok: false, error: 'empty_file', message: 'Document file is empty.' });
    return true;
  }
  if (decodedBytes > MAX_EXTRACT_DOCUMENT_BYTES) {
    sendJson(res, 400, {
      ok: false,
      error: 'file_too_large',
      message: `Document exceeds the ${Math.round(MAX_EXTRACT_DOCUMENT_BYTES / (1024 * 1024))} MiB extraction limit.`,
    });
    return true;
  }

  const maxChars =
    typeof body.maxChars === 'number' && Number.isFinite(body.maxChars)
      ? Math.max(256, Math.min(MAX_EXTRACTED_DOCUMENT_CHARS, Math.floor(body.maxChars)))
      : MAX_EXTRACTED_DOCUMENT_CHARS;

  const buffer = Buffer.from(rawBase64, 'base64');
  const outcome = extractDocumentText({ buffer, name, mediaType, maxChars });
  if (!outcome.ok) {
    sendJson(res, 400, { ok: false, error: outcome.code, message: outcome.message });
    return true;
  }

  sendJson(res, 200, {
    ok: true,
    name: name || `document.${outcome.format}`,
    format: outcome.format,
    text: outcome.text,
    totalChars: outcome.totalChars,
    truncated: outcome.truncated,
    originalBytes: outcome.originalBytes,
    sha256: outcome.sha256,
    cached: outcome.cached,
  });
  return true;
}
