import { afterEach, describe, expect, it, vi } from 'vitest';

type ActivityEffectHarness = {
  cleanups: Array<() => void>;
};

let activeEffectHarness: ActivityEffectHarness | null = null;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const harness = activeEffectHarness;
      if (!harness) return actual.useEffect(create, deps);
      const cleanup = create();
      if (typeof cleanup === 'function') harness.cleanups.push(cleanup);
    },
  };
});

import type { OsmatProductStore } from '../src/types/product';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import { resetAndroidLoopbackTokenCacheForTest } from '../src/state/productSseClient';
import { useDesktopActivityReporter } from '../src/state/useDesktopActivityReporter';
import { runPreReleaseFlush } from '../src/utils/experienceContinuity';

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;
const origFetch = globalThis.fetch;

afterEach(() => {
  activeEffectHarness = null;
  resetActiveConnectionInfo();
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  (globalThis as { document?: unknown }).document = origDocument;
  globalThis.fetch = origFetch;
});

describe('useDesktopActivityReporter pre-release flush', () => {
  it('awaits keepalive inactive presence during runPreReleaseFlush, deduplicates teardown events, and unregisters on unmount', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    let focused = true;

    const dispatchWin = (type: string) => {
      for (const fn of Array.from(winListeners.get(type) ?? [])) fn();
    };

    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4390', origin: 'http://127.0.0.1:4390', pathname: '/', search: '' },
      __TAURI_INTERNALS__: { invoke: vi.fn() },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = {
      get hidden() {
        return hidden;
      },
      hasFocus: () => focused,
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const requests: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = [];
    const pendingInactiveResolvers: Array<(status?: number) => void> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: String(input), init, body });
      if (body.active === false) {
        const status = await new Promise<number>((resolve) => {
          pendingInactiveResolvers.push((code = 200) => resolve(code));
        });
        return new Response(JSON.stringify({ ok: status >= 200 && status < 300, accepted: status < 300 }), { status });
      }
      return new Response(JSON.stringify({ ok: true, accepted: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const mountReporter = (mode: OsmatProductStore['connectionMode']) => {
      const harness: ActivityEffectHarness = { cleanups: [] };
      activeEffectHarness = harness;
      useDesktopActivityReporter(mode);
      activeEffectHarness = null;
      return () => {
        for (const cleanup of harness.cleanups.splice(0)) cleanup();
      };
    };

    // 1. Non-server-hub mode sends nothing and registers no pre-release flush handler
    const unmountBrowserLocal = mountReporter('browser-local');
    await runPreReleaseFlush(180);
    unmountBrowserLocal();
    expect(requests).toHaveLength(0);

    // 2. Active server-hub desktop session awaits inactive keepalive POST during runPreReleaseFlush
    const unmountFirst = mountReporter('server-hub');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('/v1/desktop/presence');
    expect(requests[0]!.body).toMatchObject({ active: true, focused: true, visible: true, platform: 'tauri-desktop' });
    const firstClientId = requests[0]!.body.clientId;

    let flushResolved = false;
    const flushPromise = runPreReleaseFlush(180).then(() => {
      flushResolved = true;
    });
    await Promise.resolve();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.init?.keepalive).toBe(true);
    expect(requests[1]!.body).toMatchObject({ active: false, clientId: firstClientId, focused: false, visible: true });
    expect(flushResolved).toBe(false);

    // Duplicate blur, pagehide, and unmount while/after flushing do not send duplicate inactive requests
    dispatchWin('blur');
    dispatchWin('pagehide');
    unmountFirst();
    expect(requests).toHaveLength(2);

    pendingInactiveResolvers.shift()!(200);
    await flushPromise;
    expect(flushResolved).toBe(true);

    // 3. Prior blur still in-flight: runPreReleaseFlush awaits the same in-flight inactive POST without resolving early or duplicating
    const unmountSecond = mountReporter('server-hub');
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(4);
    expect(requests[3]!.body.active).toBe(false);
    expect(requests[3]!.init?.keepalive).toBeUndefined();

    let secondFlushResolved = false;
    const secondFlushPromise = runPreReleaseFlush(180).then(() => {
      secondFlushResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondFlushResolved).toBe(false);
    expect(requests).toHaveLength(4);

    pendingInactiveResolvers.shift()!(200);
    await secondFlushPromise;
    expect(secondFlushResolved).toBe(true);
    expect(requests).toHaveLength(4);

    // Already-succeeded blur does not send a duplicate request on subsequent flush
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);

    // Unmount unregisters flush handler: subsequent focus/flush does not invoke stale handler
    unmountSecond();
    hidden = false;
    focused = true;
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);
    expect(winListeners.get('blur')?.size ?? 0).toBe(0);
    expect(winListeners.get('pagehide')?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);

    // 4. Prior blur in-flight fails: runPreReleaseFlush retries once with keepalive: true and awaits retry completion
    const unmountThird = mountReporter('server-hub');
    expect(requests).toHaveLength(5);
    expect(requests[4]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(6);
    expect(requests[5]!.body.active).toBe(false);
    expect(requests[5]!.init?.keepalive).toBeUndefined();

    let thirdFlushResolved = false;
    const thirdFlushPromise = runPreReleaseFlush(180).then(() => {
      thirdFlushResolved = true;
    });
    await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);

    pendingInactiveResolvers.shift()!(500);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);
    expect(requests).toHaveLength(7);
    expect(requests[6]!.body.active).toBe(false);
    expect(requests[6]!.init?.keepalive).toBe(true);

    pendingInactiveResolvers.shift()!(200);
    await thirdFlushPromise;
    expect(thirdFlushResolved).toBe(true);
    unmountThird();
    expect(requests).toHaveLength(7);

    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-a.local:4390', androidOrigin: null });
    const unmountFourth = mountReporter('server-hub');
    dispatchWin('blur');
    const oldFlush = runPreReleaseFlush(180);
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-b.local:4390', androidOrigin: null });
    expect(requests.at(-1)?.body.active).toBe(true);
    const beforeFailure = requests.length;
    pendingInactiveResolvers.shift()!(500);
    await oldFlush;
    expect(requests).toHaveLength(beforeFailure);
    pendingInactiveResolvers.shift()!(200);
    unmountFourth();
    pendingInactiveResolvers.shift()!(200);
  });

  it('increments monotonic seq, aborts in-flight active requests on blur/pagehide, and flushes/re-reports on hubOrigin switch', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    let focused = true;

    const dispatchWin = (type: string) => {
      for (const fn of Array.from(winListeners.get(type) ?? [])) fn();
    };

    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4390', origin: 'http://127.0.0.1:4390', pathname: '/', search: '' },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = {
      get hidden() {
        return hidden;
      },
      hasFocus: () => focused,
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const requests: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = [];
    const pendingActiveResolvers: Array<() => void> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: String(input), init, body });
      if (body.active === true) {
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          pendingActiveResolvers.push(resolve);
        });
      }
      return new Response(JSON.stringify({ ok: true, accepted: true }), { status: 200 });
    }) as unknown as typeof fetch;

    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-a.local:4390', androidOrigin: null });

    const harness: ActivityEffectHarness = { cleanups: [] };
    activeEffectHarness = harness;
    useDesktopActivityReporter('server-hub');
    activeEffectHarness = null;

    // 1. Initial active: true has seq 1 and an AbortSignal targeting hub-a
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://hub-a.local:4390/v1/desktop/presence');
    expect(requests[0]!.body).toMatchObject({ active: true, seq: 1 });
    expect(requests[0]!.init?.signal).toBeDefined();
    expect(requests[0]!.init?.signal?.aborted).toBe(false);

    // 2. blur aborts in-flight active: true immediately and sends inactive with seq 2
    focused = false;
    dispatchWin('blur');
    expect(requests[0]!.init?.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url).toBe('http://hub-a.local:4390/v1/desktop/presence');
    expect(requests[1]!.body).toMatchObject({ active: false, seq: 2 });
    await Promise.resolve();

    // 3. focus sends active: true (seq 3); pagehide aborts it immediately and sends keepalive inactive (seq 4)
    focused = true;
    dispatchWin('focus');
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body).toMatchObject({ active: true, seq: 3 });
    expect(requests[2]!.init?.signal?.aborted).toBe(false);

    dispatchWin('pagehide');
    expect(requests[2]!.init?.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(4);
    expect(requests[3]!.body).toMatchObject({ active: false, seq: 4 });
    expect(requests[3]!.init?.keepalive).toBe(true);
    await Promise.resolve();

    // 4. Re-focus (seq 5) on hub-a, then switch hubOrigin to hub-b -> aborts hub-a active, flushes active: false (seq 6, keepalive) to hub-a, reports active: true (seq 7) to hub-b
    dispatchWin('focus');
    expect(requests).toHaveLength(5);
    expect(requests[4]!.url).toBe('http://hub-a.local:4390/v1/desktop/presence');
    expect(requests[4]!.body).toMatchObject({ active: true, seq: 5 });

    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-b.local:4390', androidOrigin: null });
    expect(requests[4]!.init?.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(7);
    expect(requests[5]!.url).toBe('http://hub-a.local:4390/v1/desktop/presence');
    expect(requests[5]!.body).toMatchObject({ active: false, seq: 6 });
    expect(requests[5]!.init?.keepalive).toBe(true);
    expect(requests[6]!.url).toBe('http://hub-b.local:4390/v1/desktop/presence');
    expect(requests[6]!.body).toMatchObject({ active: true, seq: 7 });

    // 5. Switch hubOrigin while unfocused -> flushes active: false (seq 8) to hub-b and does not report active to hub-c
    focused = false;
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-c.local:4390', androidOrigin: null });
    expect(requests[6]!.init?.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(8);
    expect(requests[7]!.url).toBe('http://hub-b.local:4390/v1/desktop/presence');
    expect(requests[7]!.body).toMatchObject({ active: false, seq: 8 });
    expect(requests[7]!.init?.keepalive).toBe(true);

    // Cleanup unsubscribes connection listener
    for (const cleanup of harness.cleanups.splice(0)) cleanup();
    focused = true;
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub-d.local:4390', androidOrigin: null });
    expect(requests).toHaveLength(8);
  });
});
