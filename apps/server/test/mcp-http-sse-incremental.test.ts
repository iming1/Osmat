import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  disposeLocalMcpPool,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';
import { readSseJsonRpcResponse } from '../src/mcp-sse.js';

const activeServers: Server[] = [];

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void,
): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }
      handler(req, res, parsed);
    });
  });
  activeServers.push(server);
  await new Promise<void>((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server.');
  }
  return { url: `http://127.0.0.1:${addr.port}/mcp`, server };
}

afterEach(async () => {
  disposeLocalMcpPool();
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
});

describe('Streamable HTTP MCP incremental SSE parsing', () => {
  it('completes initialize, notifications/initialized, tools/list, and tools/call rapidly on open SSE streams without awaiting EOF', async () => {
    const seenMethods: string[] = [];
    const seenSessionIds: Array<string | undefined> = [];
    const { url } = await startTestServer((req, res, body) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const method = String(body.method ?? '');
      seenMethods.push(method);
      seenSessionIds.push(typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        ...(method === 'initialize' ? { 'mcp-session-id': 'sse-open-sess-1' } : {}),
      });
      res.flushHeaders();

      if (method === 'initialize') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          })}\n\n`,
        );
        // Keep connection open intentionally (no res.end()).
        return;
      }
      if (method === 'notifications/initialized') {
        res.write(': keepalive\n\n');
        // Keep connection open intentionally (no res.end()).
        return;
      }
      if (method === 'tools/list') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'echo_sse', description: 'Open SSE tool' }] },
          })}\n\n`,
        );
        return;
      }
      if (method === 'tools/call') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'sse-call-ok' }] },
          })}\n\n`,
        );
        return;
      }
      res.end();
    });

    const cfg: LocalMcpServerConfig = {
      name: 'open-sse-server',
      transport: 'http',
      url,
      timeoutMs: 600,
    };

    const startList = performance.now();
    const listRes = await invokeLocalMcpServer(cfg, 'tools/list', {});
    const listElapsedMs = performance.now() - startList;

    expect(listRes.ok, listRes.error).toBe(true);
    expect(listElapsedMs).toBeLessThan(200);
    expect((listRes.result as { tools?: Array<{ name: string }> })?.tools?.[0]?.name).toBe('echo_sse');

    const startCall = performance.now();
    const callRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'echo_sse', arguments: {} });
    const callElapsedMs = performance.now() - startCall;

    expect(callRes.ok, callRes.error).toBe(true);
    expect(callElapsedMs).toBeLessThan(200);
    expect(callRes.result).toEqual({ content: [{ type: 'text', text: 'sse-call-ok' }] });
    expect(seenMethods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    expect(seenSessionIds).toEqual([undefined, 'sse-open-sess-1', 'sse-open-sess-1', 'sse-open-sess-1']);
  });

  it('handles multi-chunk UTF-8, multi-line data payloads, CRLF boundaries, and server notifications before matching id', async () => {
    const { url } = await startTestServer((req, res, body) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const method = String(body.method ?? '');
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        ...(method === 'initialize' ? { 'mcp-session-id': 'sse-utf8-sess' } : {}),
      });
      res.flushHeaders();

      if (method === 'initialize') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: {} },
          })}\r\n\r\n`,
        );
        return;
      }
      if (method === 'notifications/initialized') {
        return;
      }

      // Send a server notification and a non-matching id before the real response.
      const notifFrame = `event: message\r\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'warming up' },
      })}\r\n\r\n`;
      const wrongIdFrame = `data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 99999,
        result: { content: [{ type: 'text', text: 'wrong-id' }] },
      })}\r\n\r\n`;

      const jsonLines = JSON.stringify(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: '你好世界-流式帧' }] },
        },
        null,
        2,
      )
        .split('\n')
        .map((line) => `data: ${line}`)
        .join('\r\n');
      const targetFrameBuf = Buffer.from(`${jsonLines}\r\n\r\n`, 'utf8');
      // Split right inside the UTF-8 encoding of '你' (0xe4 0xbd 0xa0) and also across \r\n\r\n.
      const utf8Split = targetFrameBuf.indexOf(0xe4) + 1;
      const crlfSplit = targetFrameBuf.length - 2;

      res.write(notifFrame);
      res.write(wrongIdFrame);
      res.write(targetFrameBuf.subarray(0, utf8Split));
      setTimeout(() => {
        res.write(targetFrameBuf.subarray(utf8Split, crlfSplit));
        setTimeout(() => {
          res.write(targetFrameBuf.subarray(crlfSplit));
          // Keep stream open after delivering the matching frame.
        }, 5);
      }, 5);
    });

    const cfg: LocalMcpServerConfig = {
      name: 'utf8-sse-server',
      transport: 'http',
      url,
      timeoutMs: 2_000,
    };

    const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'greet', arguments: {} });
    expect(res.ok, res.error).toBe(true);
    expect(res.result).toEqual({ content: [{ type: 'text', text: '你好世界-流式帧' }] });
  });

  it('returns clear errors on abrupt close, EOF without matching id, and caller abort without hanging', async () => {
    let mode: 'eof-missing-id' | 'eof-empty' | 'destroy' | 'hang' = 'eof-missing-id';
    const { url } = await startTestServer((req, res, body) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const method = String(body.method ?? '');
      if (method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sse-err-sess' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      if (mode === 'eof-missing-id') {
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`);
        res.end();
      } else if (mode === 'eof-empty') {
        res.end();
      } else if (mode === 'destroy') {
        res.destroy();
      } else {
        res.write(': keepalive\n\n');
      }
    });

    const cfg: LocalMcpServerConfig = {
      name: 'err-sse-server',
      transport: 'http',
      url,
      timeoutMs: 2_000,
    };

    mode = 'eof-missing-id';
    const missingIdRes = await invokeLocalMcpServer(cfg, 'tools/list', {}, { pooled: false });
    expect(missingIdRes.ok).toBe(false);
    expect(missingIdRes.error).toContain('Missing matching JSON-RPC response ID in SSE MCP stream.');

    mode = 'eof-empty';
    const emptyRes = await invokeLocalMcpServer(cfg, 'tools/list', {}, { pooled: false });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toContain('Empty SSE MCP response.');

    mode = 'destroy';
    const destroyRes = await invokeLocalMcpServer(cfg, 'tools/list', {}, { pooled: false });
    expect(destroyRes.ok).toBe(false);
    expect(destroyRes.error).toBeTruthy();

    mode = 'hang';
    const controller = new AbortController();
    const abortStart = performance.now();
    const timer = setTimeout(() => controller.abort(), 30);
    const abortRes = await invokeLocalMcpServer(cfg, 'tools/list', {}, { pooled: false, signal: controller.signal });
    clearTimeout(timer);
    expect(abortRes.ok).toBe(false);
    expect(performance.now() - abortStart).toBeLessThan(500);
  });

  it('falls back to res.text() when custom fetchImpl returns a Response without a readable body stream', async () => {
    const customFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'notifications/initialized') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: null,
          text: async () => '',
        } as unknown as Response;
      }
      const payload =
        body.method === 'initialize'
          ? { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }
          : { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'fallback-ok' }] } };
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'text/event-stream', 'mcp-session-id': 'fallback-sess' }),
        body: null,
        text: async () => `data: ${JSON.stringify(payload)}\n\n`,
      } as unknown as Response;
    }) as typeof fetch;

    const cfg: LocalMcpServerConfig = {
      name: 'fallback-sse-server',
      transport: 'http',
      url: 'https://mcp.example.test/rpc',
      timeoutMs: 2_000,
    };

    const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: customFetch });
    expect(res.ok, res.error).toBe(true);
    expect(res.result).toEqual({ content: [{ type: 'text', text: 'fallback-ok' }] });
  });

  it.each([
    { name: 'LF', eol: '\n' },
    { name: 'CRLF', eol: '\r\n' },
    { name: 'CR', eol: '\r' },
  ])('resolves id=7 before EOF and stops reading on open SSE ReadableStream with $name line endings', async ({ eol }) => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

    const pending = readSseJsonRpcResponse(response, 7);
    streamController!.enqueue(encoder.encode(`event: message${eol}data: {"jsonrpc":"2.0","id":7,"result":{}}${eol}`));
    streamController!.enqueue(encoder.encode(eol));
    // Intentionally keep stream open (no close()).

    const result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SSE frame')), 300)),
    ]);

    expect(result).toEqual({
      ok: true,
      msg: { jsonrpc: '2.0', id: 7, result: {} },
    });
    expect(cancelled).toBe(true);
  });

  it('swallows only the immediately following LF across chunk boundaries and supports standalone CR in res.text() fallback', async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

    const pending = readSseJsonRpcResponse(response, 7);
    // Split CRLF across chunks: the leading \n of chunk 2 belongs to chunk 1's \r and must not dispatch an empty line.
    streamController!.enqueue(encoder.encode('event: message\r'));
    streamController!.enqueue(encoder.encode('\ndata: {"jsonrpc":"2.0","id":7,'));
    streamController!.enqueue(encoder.encode('"result":{"split":true}}\r'));
    streamController!.enqueue(encoder.encode('\n\r'));

    const streamResult = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out on cross-chunk CRLF')), 300)),
    ]);

    expect(streamResult).toEqual({
      ok: true,
      msg: { jsonrpc: '2.0', id: 7, result: { split: true } },
    });
    expect(cancelled).toBe(true);

    const fallbackRes = {
      body: null,
      text: async () => 'event: message\rdata: {"jsonrpc":"2.0","id":7,"result":{"fallback":true}}\r\r',
    } as unknown as Response;
    const fallbackResult = await readSseJsonRpcResponse(fallbackRes, 7);
    expect(fallbackResult).toEqual({
      ok: true,
      msg: { jsonrpc: '2.0', id: 7, result: { fallback: true } },
    });
  });
});
