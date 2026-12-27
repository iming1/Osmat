import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopStream } from '../src/lib/remoteDesktopStream';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';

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

describe('desktop stream text input ack timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function liveStream() {
    vi.useFakeTimers();
    const abort = new AbortController();
    const posts: Array<{ inputs?: RunnerDesktopInputPayload[] }> = [];
    const connections: ReadableStreamDefaultController<Uint8Array>[] = [];
    const held: Array<() => void> = [];
    const state = { holdPosts: false, status: 200 };
    const page = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal('window', { ...page, setTimeout, clearTimeout, location: new URL('http://localhost/') });
    vi.stubGlobal('document', { ...page, hidden: false });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('EncodedVideoChunk', class {});
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      if (method === 'POST') {
        const body = JSON.parse(String(init.body)) as (typeof posts)[number] & { config?: { hwnd: number } };
        if (body.inputs) posts.push(body);
        const reply = new Response('{}', { status: body.inputs ? state.status : 200 });
        return (body.inputs ?? body.config) && state.holdPosts ? new Promise((resolve) => held.push(() => resolve(reply))) : reply;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          connections.push(controller);
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
    });
    vi.stubGlobal('requestAnimationFrame', (paint: () => void) => {
      queueMicrotask(paint);
      return 1;
    });
    vi.stubGlobal('VideoDecoder', class {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(private readonly init: { output: (frame: unknown) => void }) {}
      configure() {}
      close() { this.state = 'closed'; }
      decode() { this.init.output({ displayWidth: 4, displayHeight: 2, close: () => undefined }); }
    });
    const noop = () => undefined;
    const errors: string[] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined }) } as unknown as HTMLCanvasElement;
    const stream = new DesktopStream({
      runnerId: 'desk',
      signal: abort.signal,
      config: { hwnd: 7, max_width: 1280, fps: 60 },
      getCanvas: () => canvas,
      onReady: noop,
      onReconnecting: noop,
      onStats: noop,
      onInputError: (code) => errors.push(code),
      onWindowLost: noop,
    });
    const done = stream.run();
    const meta = (value: object) => wire(0, 0, 0, [...new TextEncoder().encode(JSON.stringify(value))]);
    const settle = () => vi.advanceTimersByTimeAsync(10);
    return {
      stream, posts, errors, held, connections, state, settle,
      async open(index: number) {
        await settle();
        expect(connections.length).toBe(index + 1);
        connections[index]!.enqueue(meta({ type: 'stream', stream_id: `dst_${index}` }));
        await settle();
      },
      async picture(index: number, hwnd: number) {
        connections[index]!.enqueue(meta({ type: 'config', codec: 'avc1.4d402a', width: 4, height: 2, hwnd }));
        connections[index]!.enqueue(wire(1, 1, 1_000, [1]));
        await settle();
      },
      async answer(index: number, id: number, code: string | null) {
        connections[index]!.enqueue(meta({ type: 'input_result', id, code }));
        await settle();
      },
      async sendMeta(index: number, value: object) {
        connections[index]!.enqueue(meta(value));
        await settle();
      },
      async stop() {
        abort.abort();
        await done;
      },
    };
  }

  it('times out unanswered text input while pings keep the stream alive and ignores late input_result', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);

    let settled: boolean | undefined;
    void live.stream.sendInput({ kind: 'text', text: 'hello' }).then((ok) => { settled = ok; });
    await live.settle();
    expect(settled).toBeUndefined();

    // Periodic pings keep SILENCE_TIMEOUT_MS from firing.
    await vi.advanceTimersByTimeAsync(5_000);
    await live.sendMeta(0, { type: 'ping' });
    expect(settled).toBeUndefined();
    expect(live.errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);
    expect(live.errors).toEqual(['input_unconfirmed']);

    // Late input_result frames (both null and error code) for the timed-out id must be ignored.
    await live.answer(0, 1, null);
    await live.answer(0, 1, 'window_not_focused');
    expect(live.errors).toEqual(['input_unconfirmed']);

    // The stream stays open and subsequent text inputs still work normally.
    const next = live.stream.sendInput({ kind: 'text', text: 'again' });
    await live.settle();
    await live.answer(0, 2, null);
    expect(await next).toBe(true);
    expect(live.connections).toHaveLength(1);
    await live.stop();
  });

  it('does not arm an ack timer when input_result arrives before control POST resolves', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);
    live.state.holdPosts = true;

    const pending = live.stream.sendInput({ kind: 'text', text: 'fast' });
    await live.settle();
    await live.answer(0, 1, null);
    expect(await pending).toBe(true);

    // Resolve POST after input_result has already settled the waiter.
    live.held[0]!();
    await live.settle();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(live.errors).toEqual([]);
    await live.stop();
  });

  it('tracks concurrent text inputs with independent ack timers', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);

    let first: boolean | undefined;
    let second: boolean | undefined;
    void live.stream.sendInput({ kind: 'text', text: 'first' }).then((ok) => { first = ok; });
    await live.settle();

    await vi.advanceTimersByTimeAsync(4_000);
    await live.sendMeta(0, { type: 'ping' });
    void live.stream.sendInput({ kind: 'text', text: 'second' }).then((ok) => { second = ok; });
    await live.settle();

    // First input hits 10s while second is still within its own timeout window.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(first).toBe(false);
    expect(second).toBeUndefined();
    expect(live.errors).toEqual(['input_unconfirmed']);

    await live.answer(0, 2, null);
    expect(second).toBe(true);

    // Advancing past the second input's window must not fire a stale timeout.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(live.errors).toEqual(['input_unconfirmed']);
    await live.stop();
  });

  it('clears text ack timers on normal ack, cancelInputs, and stream disconnect/abort', async () => {
    const live = liveStream();
    await live.open(0);
    await live.picture(0, 7);

    // 1. Normal ack clears timer.
    const normal = live.stream.sendInput({ kind: 'text', text: 'ok' });
    await live.settle();
    await live.answer(0, 1, null);
    expect(await normal).toBe(true);

    // 2. Queued input cancelled via cancelInputs clears without arming a timer.
    live.state.holdPosts = true;
    const inflight = live.stream.sendInput({ kind: 'text', text: 'inflight' });
    const cancelled = live.stream.sendInput({ kind: 'text', text: 'cancelled' });
    live.stream.cancelInputs();
    expect(await cancelled).toBe(false);
    live.held[0]!();
    live.state.holdPosts = false;
    await live.settle();

    // 3. Stream disconnect settles in-flight text once and clears its timer.
    live.connections[0]!.close();
    await live.settle();
    expect(await inflight).toBe(false);
    expect(live.errors).toEqual(['input_unconfirmed']);

    // Reconnect and abort before timeout: abort must clear timer and emit no error.
    await vi.advanceTimersByTimeAsync(1_000);
    await live.open(1);
    await live.picture(1, 7);
    const aborted = live.stream.sendInput({ kind: 'text', text: 'aborted' });
    await live.settle();
    await live.stop();
    expect(await aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(live.errors).toEqual(['input_unconfirmed']);
  });
});
