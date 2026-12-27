import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_AUTH_EXPIRED_EVENT } from '../src/lib/platformGateway';
import { DesktopStream } from '../src/lib/remoteDesktopStream';

function wire(kind: number, seq: number, captureUs: number, data: number[]): Uint8Array {
  const out = new Uint8Array(4 + 13 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 13 + data.length);
  view.setUint8(4, kind);
  view.setUint32(5, seq);
  view.setBigUint64(9, BigInt(captureUs));
  out.set(data, 17);
  return out;
}

describe('desktop stream HTTP 401 handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const options = (signal: AbortSignal) => {
    const noop = () => undefined;
    return {
      runnerId: 'desk', signal, config: { hwnd: 7, max_width: 1280, fps: 60 }, getCanvas: () => null,
      onReady: noop, onReconnecting: noop, onStats: noop, onInputError: noop, onWindowLost: noop,
    };
  };

  function openStream(init: RequestInit, ...records: Uint8Array[]): Response {
    const meta = [...new TextEncoder().encode(JSON.stringify({ type: 'stream', stream_id: 'dst_1' }))];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        for (const bytes of [wire(0, 0, 0, meta), ...records]) controller.enqueue(bytes);
      },
    });
    return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
  }

  function stubGatewayBrowser(
    onFetch: (method: string, init: RequestInit) => Response | Promise<Response>,
  ): string[] {
    const dispatched: string[] = [];
    const page = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev.type);
        return true;
      },
    };
    vi.stubGlobal('window', { ...page, setTimeout, clearTimeout, location: new URL('http://localhost/') });
    vi.stubGlobal('document', { ...page, hidden: false });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('VideoDecoder', class {});
    vi.stubGlobal('EncodedVideoChunk', class {});
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => onFetch(init.method ?? 'GET', init));
    return dispatched;
  }

  it('fails fast with 0 retries and dispatches PLATFORM_AUTH_EXPIRED_EVENT on GET 401 in gateway mode', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    let fetchCalls = 0;
    const dispatched = stubGatewayBrowser(() => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    });

    const onReconnecting = vi.fn();
    const abort = new AbortController();
    const outcome = await new DesktopStream({ ...options(abort.signal), onReconnecting }).run();

    expect(outcome).toEqual({ kind: 'failed', code: 'auth_expired' });
    expect(fetchCalls).toBe(1);
    expect(dispatched).toEqual([PLATFORM_AUTH_EXPIRED_EVENT]);
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it('fails fast with 0 retries and dispatches PLATFORM_AUTH_EXPIRED_EVENT on control POST 401 in gateway mode', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const methods: string[] = [];
    const dispatched = stubGatewayBrowser((method, init) => {
      methods.push(method);
      if (method === 'POST') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return openStream(init, wire(2, 1, 1_000, [1]));
    });

    const onReconnecting = vi.fn();
    const abort = new AbortController();
    const outcome = await new DesktopStream({ ...options(abort.signal), onReconnecting }).run();

    expect(outcome).toEqual({ kind: 'failed', code: 'auth_expired' });
    expect(methods).toEqual(['GET', 'POST']);
    expect(dispatched).toEqual([PLATFORM_AUTH_EXPIRED_EVENT]);
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it('does not dispatch PLATFORM_AUTH_EXPIRED_EVENT on 401 outside gateway mode while still failing fast', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
    let fetchCalls = 0;
    const dispatched = stubGatewayBrowser(() => {
      fetchCalls += 1;
      return new Response('', { status: 401 });
    });

    const abort = new AbortController();
    const outcome = await new DesktopStream(options(abort.signal)).run();

    expect(outcome).toEqual({ kind: 'failed', code: 'auth_expired' });
    expect(fetchCalls).toBe(1);
    expect(dispatched).toEqual([]);
  });
});
