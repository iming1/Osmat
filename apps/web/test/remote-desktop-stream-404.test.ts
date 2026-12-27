/**
 * Regression suite for HTTP 404 business error classification in `DesktopStream`.
 * Verifies closed-window 404s recover to full-screen H.264, missing runner/session/device
 * 404s preserve their real error codes instead of falling back to JPEG, and genuine
 * missing-route 404/501/non-stream responses still return `desktop_stream_unsupported`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopStream } from '../src/lib/remoteDesktopStream';

const noop = () => undefined;

function stubBrowser(onFetch: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  const page = { addEventListener: noop, removeEventListener: noop };
  const fastTimeout = ((fn: TimerHandler, ms?: number) => {
    const delay = typeof ms === 'number' && ms < 10_000 ? 0 : (ms ?? 0);
    return globalThis.setTimeout(fn, delay);
  }) as typeof window.setTimeout;
  vi.stubGlobal('window', { ...page, setTimeout: fastTimeout, clearTimeout: globalThis.clearTimeout, location: new URL('http://localhost/') });
  vi.stubGlobal('document', { ...page, hidden: false });
  vi.stubGlobal('cancelAnimationFrame', noop);
  vi.stubGlobal('VideoDecoder', class {});
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => onFetch(url, init));
}

describe('DesktopStream HTTP 404 business vs missing-route classification', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['window_not_found', 'WINDOW_NOT_FOUND', '  window_not_found  ', 'window_protected'])(
    'recovers to full-screen (hwnd=0) via onWindowLost on HTTP 404 %j when hwnd > 0',
    async (errorCode) => {
      const abort = new AbortController();
      const hwnds: string[] = [];
      const onWindowLost = vi.fn();

      stubBrowser((url) => {
        const parsed = new URL(url, 'http://localhost');
        hwnds.push(parsed.searchParams.get('hwnd') ?? '');
        if (hwnds.length === 1) {
          return Response.json({ ok: false, error: errorCode }, { status: 404 });
        }
        abort.abort();
        throw new Error('aborted');
      });

      const stream = new DesktopStream({
        runnerId: 'desk',
        signal: abort.signal,
        config: { hwnd: 42, max_width: 1280, fps: 60 },
        getCanvas: () => null,
        onReady: noop,
        onReconnecting: noop,
        onStats: noop,
        onInputError: noop,
        onWindowLost,
      });

      expect(await stream.run()).toEqual({ kind: 'aborted' });
      expect(onWindowLost).toHaveBeenCalledTimes(1);
      expect(hwnds).toEqual(['42', '0']);
    },
  );

  it('retries boundedly and fails when window_not_found arrives with hwnd === 0', async () => {
    const abort = new AbortController();
    const onWindowLost = vi.fn();
    let attempts = 0;

    stubBrowser(() => {
      attempts += 1;
      return Response.json({ ok: false, error: 'window_not_found' }, { status: 404 });
    });

    const stream = new DesktopStream({
      runnerId: 'desk',
      signal: abort.signal,
      config: { hwnd: 0, max_width: 1280, fps: 60 },
      getCanvas: () => null,
      onReady: noop,
      onReconnecting: noop,
      onStats: noop,
      onInputError: noop,
      onWindowLost,
    });

    expect(await stream.run()).toEqual({ kind: 'failed', code: 'window_not_found' });
    expect(onWindowLost).not.toHaveBeenCalled();
    expect(attempts).toBe(6);
  });

  it.each([
    ['runner_not_found', 'runner_not_found'],
    ['session_not_found', 'session_not_found'],
    ['device_not_found', 'device_not_found'],
    ['DEVICE_NOT_FOUND', 'DEVICE_NOT_FOUND'],
    ['  RUNNER_NOT_FOUND  ', 'RUNNER_NOT_FOUND'],
  ])('preserves business HTTP 404 code %j instead of marking stream unsupported', async (rawCode, expectedCode) => {
    const abort = new AbortController();
    const onWindowLost = vi.fn();
    let attempts = 0;

    stubBrowser(() => {
      attempts += 1;
      return Response.json({ ok: false, error: rawCode }, { status: 404 });
    });

    const stream = new DesktopStream({
      runnerId: 'desk',
      signal: abort.signal,
      config: { hwnd: 7, max_width: 1280, fps: 60 },
      getCanvas: () => null,
      onReady: noop,
      onReconnecting: noop,
      onStats: noop,
      onInputError: noop,
      onWindowLost,
    });

    expect(await stream.run()).toEqual({ kind: 'failed', code: expectedCode });
    expect(onWindowLost).not.toHaveBeenCalled();
    expect(attempts).toBe(6);
  });

  it.each([
    ['empty 404 body', () => new Response('', { status: 404 })],
    ['HTML 404 page', () => new Response('<html>404 Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } })],
    ['generic not_found JSON 404', () => Response.json({ ok: false, error: 'not_found' }, { status: 404 })],
    ['HTTP 501', () => Response.json({ ok: false, error: 'not_implemented' }, { status: 501 })],
    ['non-stream HTTP 200', () => new Response('<html>index</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
  ])('still returns desktop_stream_unsupported for genuine missing route: %s', async (_label, makeResponse) => {
    const abort = new AbortController();
    const onWindowLost = vi.fn();
    let attempts = 0;

    stubBrowser(() => {
      attempts += 1;
      return makeResponse();
    });

    const stream = new DesktopStream({
      runnerId: 'desk',
      signal: abort.signal,
      config: { hwnd: 7, max_width: 1280, fps: 60 },
      getCanvas: () => null,
      onReady: noop,
      onReconnecting: noop,
      onStats: noop,
      onInputError: noop,
      onWindowLost,
    });

    expect(await stream.run()).toEqual({ kind: 'unsupported', reason: 'desktop_stream_unsupported' });
    expect(onWindowLost).not.toHaveBeenCalled();
    expect(attempts).toBe(1);
  });
});
