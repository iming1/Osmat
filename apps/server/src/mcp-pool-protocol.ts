/**
 * Pure MCP Protocol & Server Signature Helpers (`mcp-pool-protocol.ts`):
 * Extracted from `mcp-pool.ts` and `mcp-client.ts` to keep pool and client modules
 * cohesive and well below the 800-line single-file limit.
 *
 * Author: Tanner
 */
import { StringDecoder } from 'node:string_decoder';

export interface McpPoolServerConfig {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export type McpInvokeResult = { ok: boolean; result?: unknown; error?: string };

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function extractMcpTextContent(result: unknown): string {
  if (!isPlainRecord(result)) return JSON.stringify(result ?? null);
  const content = result.content;
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (!isPlainRecord(item)) return String(item ?? '');
        if (typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n');
  }
  return JSON.stringify(result);
}

export function formatMcpRpcError(error: Record<string, unknown>, fallback?: string): string {
  return String(error.message ?? fallback ?? JSON.stringify(error));
}

export function isMcpJsonRpcResponse(
  msg: unknown,
  expectedId?: number,
): msg is Record<string, unknown> & { id: number } {
  if (
    !isPlainRecord(msg) ||
    msg.method !== undefined ||
    typeof msg.id !== 'number' ||
    !Number.isFinite(msg.id)
  ) {
    return false;
  }
  return expectedId === undefined || msg.id === expectedId;
}

export function attachStdioJsonRpcReader(
  stdout: NodeJS.ReadableStream | null | undefined,
  onResponse: (msg: Record<string, unknown> & { id: number }) => void,
): void {
  if (!stdout) return;
  const decoder = new StringDecoder('utf8');
  let buf = '';
  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('{')) return;
    try {
      const msg = JSON.parse(line);
      if (isMcpJsonRpcResponse(msg)) onResponse(msg);
    } catch { /* ignore log lines on stdout */ }
  };
  const drain = (text: string, flushTrailing = false) => {
    if (text) buf += text;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const rawLine = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      processLine(rawLine);
      nl = buf.indexOf('\n');
    }
    if (flushTrailing && buf) {
      const trailing = buf;
      buf = '';
      processLine(trailing);
    }
  };
  stdout.on('data', (chunk: Buffer | string) => {
    drain(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  });
  stdout.on('end', () => {
    drain(decoder.end(), true);
  });
}

export function validateMcpInitializeResponse(msg: Record<string, unknown> | undefined): string | null {
  if (!msg) return 'Malformed JSON-RPC initialize response from MCP server: missing result.';
  if (isPlainRecord(msg.error)) {
    return formatMcpRpcError(msg.error, 'MCP initialize failed');
  }
  if (!Object.prototype.hasOwnProperty.call(msg, 'result')) {
    return 'Malformed JSON-RPC initialize response from MCP server: missing result.';
  }
  return null;
}

export function normalizeMcpCallResponse(msg: Record<string, unknown>): McpInvokeResult {
  if (isPlainRecord(msg.error)) {
    return { ok: false, error: formatMcpRpcError(msg.error) };
  }
  if (!Object.prototype.hasOwnProperty.call(msg, 'result')) {
    return { ok: false, error: 'Malformed JSON-RPC response from MCP server: missing result.' };
  }
  const isToolErr = isPlainRecord(msg.result) && msg.result.isError === true;
  return {
    ok: !isToolErr,
    result: msg.result,
    ...(isToolErr ? { error: extractMcpTextContent(msg.result) } : {}),
  };
}

export function parseSseJsonRpcMessages(rawSse: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const block of rawSse.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (isPlainRecord(parsed)) out.push(parsed);
    } catch { /* ignore non-JSON SSE frames */ }
  }
  return out;
}

function canonicalEntries(rec?: Record<string, string>): [string, string][] {
  if (!rec) return [];
  return Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function canonicalHeaderEntries(rec?: Record<string, string>): [string, string][] {
  if (!rec) return [];
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    const key = k.trim().toLowerCase();
    if (key) normalized[key] = v;
  }
  return canonicalEntries(normalized);
}

export function buildMcpServerSignature(cfg: McpPoolServerConfig): string {
  return JSON.stringify({
    transport: cfg.transport,
    command: cfg.command ?? '',
    args: cfg.args ?? [],
    cwd: cfg.cwd ?? '',
    env: canonicalEntries(cfg.env),
    url: cfg.url ?? '',
    headers: canonicalHeaderEntries(cfg.headers),
  });
}
