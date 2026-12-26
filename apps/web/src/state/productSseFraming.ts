/**
 * Osmat — Pure SSE chunk line-ending normalization and event block parsing (`productSseFraming.ts`).
 * Author: Tanner
 */

export interface NormalizedSseChunk {
  text: string;
  pendingCr: boolean;
}

export interface ParsedSseBlock {
  eventName: string;
  seq: number;
  data: string;
}

/**
 * Normalizes SSE line endings (`\r\n` and standalone `\r` -> `\n`) across arbitrary chunk boundaries
 * by carrying a trailing `\r` into the next chunk via `pendingCr`.
 */
export function normalizeSseChunk(chunk: string, pendingCr: boolean): NormalizedSseChunk {
  if (!chunk) return { text: '', pendingCr };
  if (!pendingCr && chunk.indexOf('\r') === -1) {
    return { text: chunk, pendingCr: false };
  }
  let prefix = '';
  let rest = chunk;
  if (pendingCr) {
    prefix = '\n';
    if (rest.charCodeAt(0) === 10 /* \n */) {
      rest = rest.slice(1);
    }
  }
  const nextPendingCr = rest.length > 0 && rest.charCodeAt(rest.length - 1) === 13 /* \r */;
  const body = nextPendingCr ? rest.slice(0, -1) : rest;
  const normalized = body.indexOf('\r') === -1 ? body : body.replace(/\r\n?/g, '\n');
  return { text: prefix + normalized, pendingCr: nextPendingCr };
}

/**
 * Parses a single LF-normalized SSE block into `{ eventName, seq, data }`.
 * Skips individual comment lines starting with `:` and returns `null` if no `data:` lines exist.
 */
export function parseSseBlock(block: string): ParsedSseBlock | null {
  if (!block) return null;
  let eventName = 'message';
  let seq = 0;
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('id:')) {
      const rawId = line.slice(3).trim();
      if (/^\d+$/.test(rawId)) {
        const parsedSeq = Number(rawId);
        if (Number.isSafeInteger(parsedSeq) && parsedSeq > 0) seq = parsedSeq;
      }
    } else if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return null;
  return { eventName, seq, data: dataLines.join('\n') };
}
