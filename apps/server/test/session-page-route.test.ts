/**
 * Regression suite for paginated `GET /v1/sessions/:id` bounds clamping,
 * `JsonResponseCache` ETag/304 + Gzip compression, mutation invalidation, and `DELETE` eviction.
 * Author: Tanner
 */
import { get as httpGet } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { JsonResponseCache } from '../src/http-perf.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

interface PaginatedSessionPayload {
  ok: boolean;
  session: PersistentChatSession;
  totalEntries: number;
  offset: number;
  limit: number;
}

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolveWire, rejectWire) => {
    httpGet(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolveWire({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', rejectWire);
  });
}

function makeEntries(prefix: string, count: number, repeat = 1): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-e${idx + 1}`,
    parentId: idx === 0 ? null : `${prefix}-e${idx}`,
    timestamp: `2026-12-26T00:00:0${idx}.000Z`,
    kind: idx % 2 === 0 ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    content: `${prefix} message ${idx + 1} `.repeat(repeat),
  }));
}

describe('GET /v1/sessions/:id paginated bounds, ETag/304, gzip & DELETE eviction', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function bootServer() {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-page-data-'));
    const workspaceDir = await mkdtemp(join(tmpdir(), 'osmat-page-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, autoStartRunner: false });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  it('clamps negative, zero, huge, and non-finite bounds and echoes clamped values', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 's_bounds', title: 'Bounds Test' });
    srv.productStore.appendSessionEntriesFast(s.sessionId, makeEntries('b', 4));

    const negRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=-5&offset=-10`);
    expect(negRes.status).toBe(200);
    const negBody = (await negRes.json()) as PaginatedSessionPayload;
    expect(negBody.offset).toBe(0);
    expect(negBody.limit).toBe(1);
    expect(negBody.totalEntries).toBe(4);
    expect(negBody.session.entries.map((e) => e.id)).toEqual(['b-e1']);

    // limit=0 must clamp to 1 rather than falling back to 100 via falsy `|| 100`.
    const zeroRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=0&offset=1`);
    expect(zeroRes.status).toBe(200);
    const zeroBody = (await zeroRes.json()) as PaginatedSessionPayload;
    expect(zeroBody.offset).toBe(1);
    expect(zeroBody.limit).toBe(1);
    expect(zeroBody.session.entries.map((e) => e.id)).toEqual(['b-e2']);

    // Huge limit clamps to 500.
    const hugeRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=999999&offset=0`);
    expect(hugeRes.status).toBe(200);
    const hugeBody = (await hugeRes.json()) as PaginatedSessionPayload;
    expect(hugeBody.offset).toBe(0);
    expect(hugeBody.limit).toBe(500);
    expect(hugeBody.session.entries).toHaveLength(4);

    // Non-finite limit/offset fall back to defaults (100 / 0).
    const nanRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=abc&offset=xyz`);
    expect(nanRes.status).toBe(200);
    const nanBody = (await nanRes.json()) as PaginatedSessionPayload;
    expect(nanBody.offset).toBe(0);
    expect(nanBody.limit).toBe(100);
    expect(nanBody.session.entries).toHaveLength(4);

    // Missing session still returns 404.
    const missingRes = await fetch(`${url}/v1/sessions/does_not_exist?limit=10&offset=0`);
    expect(missingRes.status).toBe(404);
  });

  it('serves weak ETag, 304 Not Modified, gzip compression with Vary: Accept-Encoding, and invalidates on mutation', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 's_cache', title: 'Cache Test' });
    srv.productStore.appendSessionEntriesFast(s.sessionId, makeEntries('c', 4, 80));

    // Gzip wire response with ETag and Vary: Accept-Encoding.
    const wire = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'Accept-Encoding': 'gzip' });
    expect(wire.status).toBe(200);
    const etag1 = String(wire.headers.etag ?? '');
    expect(etag1).toMatch(/^W\/"/);
    expect(wire.headers['content-encoding']).toBe('gzip');
    expect(String(wire.headers.vary ?? '').toLowerCase()).toContain('accept-encoding');

    const decoded = JSON.parse(gunzipSync(wire.body).toString('utf8')) as PaginatedSessionPayload;
    expect(decoded.ok).toBe(true);
    expect(decoded.offset).toBe(0);
    expect(decoded.limit).toBe(2);
    expect(decoded.totalEntries).toBe(4);
    expect(decoded.session.entries.map((e) => e.id)).toEqual(['c-e1', 'c-e2']);

    // Conditional request with matching ETag returns 304 Not Modified.
    const res304 = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'If-None-Match': etag1 });
    expect(res304.status).toBe(304);
    expect(res304.headers.etag).toBe(etag1);
    expect(res304.body.length).toBe(0);

    // Different pagination window and active branch mode produce distinct ETags.
    const page2Res = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=2`);
    expect(page2Res.status).toBe(200);
    expect(page2Res.headers.get('etag')).not.toBe(etag1);

    const activeRes = await fetch(`${url}/v1/sessions/${s.sessionId}?branch=active&limit=2&offset=0`);
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers.get('etag')).not.toBe(etag1);

    // Mutating the session invalidates the paginated ETag (no stale 304).
    const patchRes = await fetch(`${url}/v1/sessions/${s.sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Cache Test Updated' }),
    });
    expect(patchRes.status).toBe(200);

    const afterMutRes = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'If-None-Match': etag1 });
    expect(afterMutRes.status).toBe(200);
    expect(afterMutRes.headers.etag).toBeTruthy();
    expect(afterMutRes.headers.etag).not.toBe(etag1);
    const afterMutBody = JSON.parse(afterMutRes.body.toString('utf8')) as PaginatedSessionPayload;
    expect(afterMutBody.session.title).toBe('Cache Test Updated');
  });

  it('evicts all cached pages on DELETE without evicting prefix-colliding sibling sessions', async () => {
    const { srv, url } = await bootServer();
    srv.productStore.createSession({ sessionId: 's1', title: 'Session One' });
    srv.productStore.appendSessionEntriesFast('s1', makeEntries('s1', 3));
    srv.productStore.createSession({ sessionId: 's10', title: 'Session Ten' });
    srv.productStore.appendSessionEntriesFast('s10', makeEntries('s10', 3));

    const getPageSpy = vi.spyOn(srv.productStore, 'getSessionPage');

    // Warm paginated caches for s1 and s10.
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s1?branch=active&limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Repeat fetch hits JsonResponseCache without calling getSessionPage again.
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Delete s1; s1 becomes 404 while s10 remains cached (no extra getSessionPage call).
    const delRes = await fetch(`${url}/v1/sessions/s1`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(404);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Recreating s1 with the same ID must rebuild instead of serving evicted cache entries.
    srv.productStore.createSession({ sessionId: 's1', title: 'Session One Recreated' });
    const recreated = await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`);
    expect(recreated.status).toBe(200);
    expect(((await recreated.json()) as PaginatedSessionPayload).session.title).toBe('Session One Recreated');
    expect(getPageSpy).toHaveBeenCalledTimes(4);
  });

  it('JsonResponseCache.deletePrefix removes only matching keys', () => {
    const cache = new JsonResponseCache(16);
    const sendOnce = (key: string, etag: string, build: () => unknown) => {
      const req = { headers: {} } as IncomingMessage;
      const res = {
        getHeader: () => undefined,
        writeHead: () => res,
        end: () => res,
      } as unknown as ServerResponse;
      cache.send(req, res, key, etag, build);
    };

    const buildS1Full = vi.fn(() => ({ id: 's1' }));
    const buildS1Page = vi.fn(() => ({ id: 's1', page: 1 }));
    const buildS10Page = vi.fn(() => ({ id: 's10', page: 1 }));

    sendOnce('sess:s1', 'W/"1"', buildS1Full);
    sendOnce('sess:s1:all:p:0:10', 'W/"2"', buildS1Page);
    sendOnce('sess:s10:all:p:0:10', 'W/"3"', buildS10Page);

    cache.delete('sess:s1');
    cache.deletePrefix('sess:s1:');

    sendOnce('sess:s1', 'W/"1"', buildS1Full);
    sendOnce('sess:s1:all:p:0:10', 'W/"2"', buildS1Page);
    sendOnce('sess:s10:all:p:0:10', 'W/"3"', buildS10Page);

    expect(buildS1Full).toHaveBeenCalledTimes(2);
    expect(buildS1Page).toHaveBeenCalledTimes(2);
    expect(buildS10Page).toHaveBeenCalledTimes(1);
  });
});
