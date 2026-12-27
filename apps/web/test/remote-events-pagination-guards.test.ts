/**
 * Regression tests for `fetchRemoteEvents` pagination guards:
 * - Preserving `local_direct` zero-cursor `history/snapshot` events without advancing `httpCursor`
 * - Capping `truncated: true` stall-check bypass to one retry per call
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteEvents } from '../src/lib/agenthubRemoteClient';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('fetchRemoteEvents pagination guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves local_direct zero-cursor history/snapshot without advancing httpCursor', async () => {
    const snapshotEvent = {
      cursor: 0,
      runner_id: 'local-runner',
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: 'hub-active-turn',
          raw: {
            params: {
              items: [
                { id: 'u1', role: 'user', text: 'check status' },
                { id: 'a1', role: 'assistant', text: 'running...' },
              ],
            },
          },
        },
      },
    };
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        events: [snapshotEvent],
        cursor: 0,
        server_cursor: 0,
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-active-turn', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.data?.cursor).toBe(0);
    expect(res.data?.serverCursor).toBe(0);
    expect(res.data?.truncatedReset).toBe(false);
    expect(res.data?.localSnapshotRequired).toBe(false);
    expect(res.data?.events).toHaveLength(1);
    expect(res.data?.events[0]?.cursor).toBe(0);
    expect(res.data?.events[0]?.payload).toMatchObject({
      type: 'event',
      event: { kind: 'history/snapshot', hub_session_id: 'hub-active-turn' },
    });
  });

  it('allows a single truncated reset followed by a valid page and reports truncatedReset=true', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ events: [], truncated: true, has_more: true });
      }
      return jsonResponse({
        events: [
          {
            cursor: 12,
            runner_id: 'r1',
            payload: { type: 'event', event: { kind: 'turn/completed' } },
          },
        ],
        cursor: 12,
        truncated: false,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-ok', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(true);
    expect(res.data?.truncatedReset).toBe(true);
    expect(res.data?.cursor).toBe(12);
    expect(res.data?.serverCursor).toBe(12);
    expect(res.data?.events.map((e) => e.cursor)).toEqual([12]);
  });

  it('fails fast on call 2 with history_cursor_stalled on repeated truncated + has_more without cursor progress', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ events: [], truncated: true, has_more: true }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-loop', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(502);
    expect(res.data).toBeNull();
    expect(res.errorCode).toBe('REMOTE_EVENTS_FAILED');
    expect(res.errorMessage).toContain('history_cursor_stalled');
  });

  it('keeps localSnapshotRequired=true when local_direct requests a snapshot fallback', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        snapshot_required: true,
        events: [],
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-snap-req', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.data?.localSnapshotRequired).toBe(true);
    expect(res.data?.events).toEqual([]);
    expect(res.data?.cursor).toBe(0);
  });

  it('exits cleanly if a second truncated page has has_more=false and fewer than 1000 events', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ events: [], truncated: true, has_more: true });
      }
      return jsonResponse({ events: [], truncated: true, has_more: false });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-end', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(true);
    expect(res.data?.truncatedReset).toBe(true);
    expect(res.data?.cursor).toBe(0);
    expect(res.data?.events).toEqual([]);
  });

  it('advances cursor normally for local_direct snapshots with positive cursor', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        events: [
          {
            cursor: 37,
            runner_id: 'local-runner',
            payload: {
              type: 'event',
              event: {
                kind: 'history/snapshot',
                hub_session_id: 'hub-idle',
                raw: { params: { items: [{ id: 'u1', role: 'user', text: 'done' }] } },
              },
            },
          },
        ],
        cursor: 37,
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-idle', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.data?.cursor).toBe(37);
    expect(res.data?.serverCursor).toBe(37);
    expect(res.data?.events.map((e) => e.cursor)).toEqual([37]);
  });
});
