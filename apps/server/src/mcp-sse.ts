/**
 * Incremental Streamable HTTP MCP SSE JSON-RPC Reader (`mcp-sse.ts`):
 * Parses `text/event-stream` responses frame-by-frame via `res.body.getReader()`
 * so open SSE streams resolve as soon as the matching JSON-RPC `id` arrives.
 *
 * Author: Tanner
 */
import { isMcpJsonRpcResponse, isPlainRecord } from './mcp-pool.js';

interface SseJsonRpcParser {
  feed(chunk: string): Record<string, unknown> | null;
  flush(): Record<string, unknown> | null;
  sawAnyMessage(): boolean;
}

function createSseJsonRpcParser(expectedId: number | undefined): SseJsonRpcParser {
  let lineBuffer = '';
  let ignoreNextLf = false;
  let dataLines: string[] = [];
  let sawAny = false;

  const dispatchEvent = (): Record<string, unknown> | null => {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return null;
    try {
      const parsed = JSON.parse(payload);
      if (!isPlainRecord(parsed)) return null;
      sawAny = true;
      return expectedId !== undefined && isMcpJsonRpcResponse(parsed, expectedId) ? parsed : null;
    } catch {
      return null;
    }
  };

  const processLine = (line: string): Record<string, unknown> | null => {
    if (line === '') return dispatchEvent();
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
    return null;
  };

  const feed = (chunk: string): Record<string, unknown> | null => {
    const len = chunk.length;
    if (len === 0) return null;

    let i = 0;
    if (ignoreNextLf) {
      ignoreNextLf = false;
      if (chunk.charCodeAt(0) === 10) i = 1;
    }

    let lineStart = i;
    while (i < len) {
      const code = chunk.charCodeAt(i);
      if (code === 13 || code === 10) {
        lineBuffer += chunk.slice(lineStart, i);
        const line = lineBuffer;
        lineBuffer = '';
        if (code === 13) {
          if (i + 1 < len) {
            if (chunk.charCodeAt(i + 1) === 10) i += 1;
          } else {
            ignoreNextLf = true;
          }
        }
        lineStart = i + 1;
        const match = processLine(line);
        if (match) return match;
      }
      i += 1;
    }

    if (lineStart < len) {
      lineBuffer += chunk.slice(lineStart);
    }
    return null;
  };

  const flush = (): Record<string, unknown> | null => {
    if (lineBuffer.length > 0) {
      const line = lineBuffer;
      lineBuffer = '';
      const match = processLine(line);
      if (match) return match;
    }
    return dispatchEvent();
  };

  return {
    feed,
    flush,
    sawAnyMessage: () => sawAny,
  };
}

export async function readSseJsonRpcResponse(
  res: Response,
  expectedId: number | undefined,
): Promise<{ ok: boolean; msg?: Record<string, unknown>; error?: string }> {
  const parser = createSseJsonRpcParser(expectedId);

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    const match = parser.feed(text) ?? parser.flush();
    if (match) return { ok: true, msg: match };
    return {
      ok: false,
      error: parser.sawAnyMessage()
        ? 'Missing matching JSON-RPC response ID in SSE MCP stream.'
        : 'Empty SSE MCP response.',
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        const match = parser.feed(decoder.decode(value, { stream: true }));
        if (match) {
          await reader.cancel().catch(() => undefined);
          return { ok: true, msg: match };
        }
      }
      if (done) {
        const tail = decoder.decode();
        const match = (tail ? parser.feed(tail) : null) ?? parser.flush();
        if (match) return { ok: true, msg: match };
        return {
          ok: false,
          error: parser.sawAnyMessage()
            ? 'Missing matching JSON-RPC response ID in SSE MCP stream.'
            : 'Empty SSE MCP response.',
        };
      }
    }
  } finally {
    reader.releaseLock();
  }
}
