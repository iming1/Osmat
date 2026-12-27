/**
 * Regression tests for Dovet workspace pull pagination, directory guard, and stream truncation (`dovet-workspace-pull.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DovetRelayClient, DovetRelayError } from '@osmat/plugins';
import { pullDovetFileToWorkspace } from '../src/dovet-workspace-bridge.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const OLD_CACHE = '11111111111111111111111111111111';
const TRUNC_CACHE = '22222222222222222222222222222222';

describe('@osmat/server Dovet workspace pull & stream truncation regressions', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('pulls a file older than 100 messages via beforeId cursor and rejects existing directory targets with 400 and 0 /file fetches', async () => {
    const dataDir = makeDir('osmat-dovet-pull-data-');
    const wsDir = makeDir('osmat-dovet-pull-ws-');
    mkdirSync(join(wsDir, 'existing-dir'), { recursive: true });

    const payload = new TextEncoder().encode('old-file-exact-bytes-from-message-1');
    const messages = [
      { id: 1, type: 'file', room: 'osmat', name: 'archive.txt', size: payload.byteLength, cache: OLD_CACHE, time: 1_700_000_001 },
      ...Array.from({ length: 105 }, (_, idx) => ({
        id: idx + 2,
        type: 'text',
        room: 'osmat',
        content: `newer-${idx + 2}`,
        time: 1_700_000_002 + idx,
      })),
    ];

    const seenBeforeIds: Array<string | null> = [];
    let fileFetchCount = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/messages') {
        const limit = Number(u.searchParams.get('limit') ?? '30');
        const rawBefore = u.searchParams.get('beforeId');
        seenBeforeIds.push(rawBefore);
        const beforeId = rawBefore !== null ? Number(rawBefore) : null;
        let list = [...messages].reverse();
        if (beforeId !== null && Number.isFinite(beforeId)) {
          list = list.filter((m) => m.id < beforeId);
        }
        return new Response(
          JSON.stringify({ code: 200, result: { items: list.slice(0, limit), hasMore: list.length > limit, total: messages.length } }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      if (u.pathname.startsWith(`/file/${OLD_CACHE}`)) {
        fileFetchCount += 1;
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(payload.byteLength) },
        });
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      dovetLocalConfigPaths: [],
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-pull.example.com', authCode: 'tok-pull' }),
    });

    // 1. Pulling message #1 from a 106-message room succeeds using beforeId=2
    const oldRes = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ messageId: 1, room: 'osmat', targetPath: 'restored/archive.txt' }),
    });
    expect(oldRes.status).toBe(200);
    const oldJson = (await oldRes.json()) as { ok: boolean; bytesWritten: number; relativePath: string };
    expect(oldJson.ok).toBe(true);
    expect(oldJson.bytesWritten).toBe(payload.byteLength);
    expect(oldJson.relativePath).toBe('restored/archive.txt');
    expect(seenBeforeIds).toContain('2');
    expect(readFileSync(join(wsDir, 'restored', 'archive.txt'), 'utf8')).toBe('old-file-exact-bytes-from-message-1');
    expect(fileFetchCount).toBe(1);

    // 2. Pulling into an existing directory returns 400 DOVET_INVALID_DEST_PATH with 0 upstream /file fetches
    const dirRes = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ messageId: 1, room: 'osmat', targetPath: 'existing-dir' }),
    });
    expect(dirRes.status).toBe(400);
    const dirJson = (await dirRes.json()) as { ok: boolean; code?: string };
    expect(dirJson.ok).toBe(false);
    expect(dirJson.code).toBe('DOVET_INVALID_DEST_PATH');
    expect(fileFetchCount).toBe(1);
  });

  it('rejects a directory created concurrently before rename inside commitWrite and cleans up temp file', async () => {
    const wsDir = makeDir('osmat-dovet-race-ws-');
    const raceTarget = join(wsDir, 'raced-target');
    const payload = new TextEncoder().encode('race-bytes');

    const client = new DovetRelayClient({
      serverUrl: 'https://clip-race.example.com',
      fetchImpl: (async (input) => {
        const u = new URL(String(input));
        if (u.pathname === '/messages') {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                items: [{ id: 7, type: 'file', room: 'osmat', name: 'raced.txt', size: payload.byteLength, cache: OLD_CACHE, time: 1 }],
                hasMore: false,
                total: 1,
              },
            }),
            { status: 200, headers: JSON_HEADERS },
          );
        }
        // Simulate concurrent directory creation while downloadFileBytes is in flight
        mkdirSync(raceTarget, { recursive: true });
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) },
        });
      }) as typeof fetch,
    });

    await expect(
      pullDovetFileToWorkspace({
        client,
        workspaceRoot: wsDir,
        messageId: 7,
        room: 'osmat',
        targetPath: 'raced-target',
      }),
    ).rejects.toMatchObject({
      code: 'DOVET_INVALID_DEST_PATH',
      status: 400,
    } satisfies Partial<DovetRelayError>);

    expect(readdirSync(wsDir).filter((name) => name.includes('.dovet.tmp-'))).toEqual([]);
  });

  it('rejects truncated upstream streams with 502 DOVET_STREAM_TRUNCATED, writes no partial workspace file, and aborts proxy download mid-stream', async () => {
    const dataDir = makeDir('osmat-dovet-trunc-data-');
    const wsDir = makeDir('osmat-dovet-trunc-ws-');

    const mockFetch: typeof fetch = (async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/messages') {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              items: [{ id: 9, type: 'file', room: 'osmat', name: 'trunc.bin', size: 1000, cache: TRUNC_CACHE, time: 1 }],
              hasMore: false,
              total: 1,
            },
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      if (u.pathname.startsWith(`/file/${TRUNC_CACHE}`)) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10).fill(0x44));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000' },
        });
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      dovetLocalConfigPaths: [],
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-trunc.example.com', authCode: 'tok-trunc' }),
    });

    // 1. Workspace pull returns 502 DOVET_STREAM_TRUNCATED and writes no file
    const pullRes = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ messageId: 9, room: 'osmat', targetPath: 'trunc.bin' }),
    });
    expect(pullRes.status).toBe(502);
    const pullJson = (await pullRes.json()) as { ok: boolean; code?: string };
    expect(pullJson.ok).toBe(false);
    expect(pullJson.code).toBe('DOVET_STREAM_TRUNCATED');
    expect(existsSync(join(wsDir, 'trunc.bin'))).toBe(false);

    // 2. Proxy route GET /v1/plugins/dovet/file/:cache/:name aborts mid-stream instead of closing cleanly
    const proxyOutcome = await new Promise<{ aborted: boolean; receivedBytes: number }>((resolveOutcome) => {
      let receivedBytes = 0;
      let settled = false;
      const finish = (aborted: boolean): void => {
        if (settled) return;
        settled = true;
        resolveOutcome({ aborted, receivedBytes });
      };
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${TRUNC_CACHE}/trunc.bin` },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-length']).toBe('1000');
          res.on('data', (chunk: Buffer) => { receivedBytes += chunk.byteLength; });
          res.on('aborted', () => finish(true));
          res.on('error', () => finish(true));
          res.on('close', () => finish(!res.complete));
          res.on('end', () => finish(!res.complete));
        },
      );
      req.on('error', () => finish(true));
      req.end();
    });
    expect(proxyOutcome.aborted).toBe(true);
    expect(proxyOutcome.receivedBytes).toBeLessThan(1000);
  });
});
