/**
 * Incremental Streamable HTTP MCP SSE JSON-RPC Reader (`mcp-sse.ts`):
 * Parses `text/event-stream` responses frame-by-frame via `res.body.getReader()`
 * so open SSE streams resolve as soon as the matching JSON-RPC `id` arrives.
 *
 * Author: Tanner
 */
import { isMcpJsonRpcResponse, isPlainRecord } from './mcp-pool.js';

const SSE_EVENT_BOUNDARY_RE = /\r?\n\r?\n/;

function parseSseJsonRpcBlock(block: string): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    const parsed = JSON.parse(payload);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseSseJsonRpcMessages(rawSse: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const block of rawSse.split(SSE_EVENT_BOUNDARY_RE)) {
    const parsed = parseSseJsonRpcBlock(block);
    if (parsed) out.push(parsed);
  }
  return out;
}

export async function readSseJsonRpcResponse(
  res: Response,
  expectedId: number | undefined,
): Promise<{ ok: boolean; msg?: Record<string, unknown>; error?: string }> {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    const msgs = parseSseJsonRpcMessages(text);
    const target =
      expectedId !== undefined
        ? msgs.find((m) => isMcpJsonRpcResponse(m, expectedId))
        : undefined;
    if (target) return { ok: true, msg: target };
    return {
      ok: false,
      error: msgs.length > 0 ? 'Missing matching JSON-RPC response ID in SSE MCP stream.' : 'Empty SSE MCP response.',
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let sawAnyMessage = false;

  const inspectBlock = (block: string): Record<string, unknown> | null => {
    const msg = parseSseJsonRpcBlock(block);
    if (!msg) return null;
    sawAnyMessage = true;
    return expectedId !== undefined && isMcpJsonRpcResponse(msg, expectedId) ? msg : null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
      }

      let boundary = SSE_EVENT_BOUNDARY_RE.exec(buffer);
      while (boundary) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const match = inspectBlock(block);
        if (match) {
          await reader.cancel().catch(() => undefined);
          return { ok: true, msg: match };
        }
        boundary = SSE_EVENT_BOUNDARY_RE.exec(buffer);
      }

      if (done) {
        if (buffer.trim()) {
          const trailingMatch = inspectBlock(buffer);
          if (trailingMatch) return { ok: true, msg: trailingMatch };
        }
        return {
          ok: false,
          error: sawAnyMessage
            ? 'Missing matching JSON-RPC response ID in SSE MCP stream.'
            : 'Empty SSE MCP response.',
        };
      }
    }
  } finally {
    reader.releaseLock();
  }
}
