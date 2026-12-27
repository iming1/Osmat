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
 * Normalizes SSE line endings (`\r\n` and standalone `\r` -> `\n`) across arbitrary chunk boundaries.
 * Emits `\n` immediately upon receiving `\r`, using `pendingCr` solely to skip a leading `\n` in the next non-empty chunk.
 */
export function normalizeSseChunk(chunk: string, pendingCr: boolean): NormalizedSseChunk {
  if (!chunk) return { text: '', pendingCr };
  let rest = chunk;
  if (pendingCr && rest.charCodeAt(0) === 10 /* \n */) {
    rest = rest.slice(1);
    if (!rest) return { text: '', pendingCr: false };
  }
  if (rest.indexOf('\r') === -1) {
    return { text: rest, pendingCr: false };
  }
  return {
    text: rest.replace(/\r\n?/g, '\n'),
    pendingCr: rest.charCodeAt(rest.length - 1) === 13 /* \r */,
  };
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
