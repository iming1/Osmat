/**
 * Behavioral Regression Suite for RemoteDesktopStage post-ready JPEG fallback (`remote-desktop-stage-fallback.test.ts`):
 * - Clears stale H.264 `hudFps` when `DesktopStream.run()` returns `unsupported` after `onReady`
 * - Preserves connected retry budget (`didOpen = true`, `maxErrs = 6`) on post-ready fallback
 * - Preserves pre-ready retry budget (`didOpen = false`, `maxErrs = 2`) when stream never opened
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, resetHooks, streamMock } = vi.hoisted(() => {
  const hookState = {
    sIdx: 0,
    rIdx: 0,
    cIdx: 0,
    eIdx: 0,
    stateSlots: [] as Array<{ value: unknown; setter: (next: unknown) => void }>,
    refSlots: [] as Array<{ current: unknown }>,
    callbackSlots: [] as Array<{ fn: unknown; deps: unknown[] | undefined }>,
    effects: [] as Array<{ deps: unknown[] | undefined; cleanup?: (() => void) | void }>,
    pendingEffects: [] as Array<{ idx: number; fn: () => (() => void) | void }>,
  };
  const streamMock = {
    runImpl: null as null | ((opts: { onReady: () => void; onStats: (s: { fps: number; rttMs: number }) => void }) => Promise<{ kind: 'unsupported'; reason?: string }>),
  };
  return {
    hookState,
    streamMock,
    resetHooks: () => {
      for (const eff of hookState.effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      hookState.sIdx = 0;
      hookState.rIdx = 0;
      hookState.cIdx = 0;
      hookState.eIdx = 0;
      hookState.stateSlots.length = 0;
      hookState.refSlots.length = 0;
      hookState.callbackSlots.length = 0;
      hookState.effects.length = 0;
      hookState.pendingEffects.length = 0;
      streamMock.runImpl = null;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookState.sIdx++;
      if (!hookState.stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        hookState.stateSlots[idx] = slot;
      }
      return [hookState.stateSlots[idx]!.value as T, hookState.stateSlots[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hookState.rIdx++;
      if (!hookState.refSlots[idx]) hookState.refSlots[idx] = { current: initial };
      return hookState.refSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookState.cIdx++;
      const prev = hookState.callbackSlots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.callbackSlots[idx] = { fn, deps };
      }
      return hookState.callbackSlots[idx]!.fn as T;
    },
    useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
      const idx = hookState.eIdx++;
      const prev = hookState.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        hookState.effects[idx] = { deps };
        hookState.pendingEffects.push({ idx, fn });
      }
    },
  };
});

vi.mock('../src/styles/device-remote.css', () => ({}));
vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));
vi.mock('../src/lib/remoteDesktopStream', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/remoteDesktopStream')>('../src/lib/remoteDesktopStream');
  class MockDesktopStream {
    constructor(private readonly opts: { onReady: () => void; onStats: (s: { fps: number; rttMs: number }) => void }) {}
    run() {
      return streamMock.runImpl
        ? streamMock.runImpl(this.opts)
        : Promise.resolve({ kind: 'unsupported' as const, reason: 'h264_decoder_unavailable' });
    }
    cancelInputs() {}
    updateConfig() {}
    sendInput() { return Promise.resolve(false); }
  }
  return { ...actual, DesktopStream: MockDesktopStream };
});

import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopStatusCard, RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';

function findElement(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, type);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (el.type === type) return el as ReactElement<Record<string, unknown>>;
  return el.props?.children ? findElement(el.props.children, type) : null;
}

describe('RemoteDesktopStage post-ready JPEG fallback state', () => {
  const flush = async (n = 20) => {
    for (let i = 0; i < n; i += 1) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    resetHooks();
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: new URL('http://localhost/'),
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    resetHooks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function renderStage() {
    hookState.sIdx = 0;
    hookState.rIdx = 0;
    hookState.cIdx = 0;
    hookState.eIdx = 0;
    const tree = RemoteDesktopStage({
      target: { deviceKey: 'dev-1', deviceName: 'demo-pc', runnerId: 'dev-1', online: true, runningTaskCount: 0 },
      isMobile: false,
      isEn: true,
      onClose: () => {},
      onToast: () => {},
    });
    const pending = hookState.pendingEffects.splice(0);
    for (const eff of pending) {
      hookState.effects[eff.idx]!.cleanup = eff.fn();
    }
    return tree;
  }

  it('clears stale hudFps and uses connected retry budget (maxErrs = 6) after post-ready unsupported fallback', async () => {
    let captureAttempts = 0;
    let releaseStream!: (outcome: { kind: 'unsupported'; reason: string }) => void;
    let resolveCapture4!: (res: Response) => void;

    streamMock.runImpl = (opts) => {
      opts.onReady();
      opts.onStats({ fps: 60, rttMs: 14 });
      return new Promise((resolve) => { releaseStream = resolve; });
    };

    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
      if (body.action === 'screen_info') return Response.json({ ok: true, width: 1280, height: 720 });
      if (body.action === 'list_windows') return Response.json({ ok: true, windows: [] });
      if (body.action === 'capture') {
        captureAttempts += 1;
        if (captureAttempts <= 3) return Response.json({ ok: false, error: 'transient_capture_err' }, { status: 502 });
        return new Promise<Response>((resolve) => { resolveCapture4 = resolve; });
      }
      return Response.json({ ok: true });
    });

    renderStage();
    await flush();

    // While H.264 stream is active, HUD badge reports 60fps.
    let tree = renderStage();
    let topbar = findElement(tree, RemoteDesktopTopbar);
    expect(String(topbar?.props.linkBadgeText ?? '')).toContain('60fps');
    expect(topbar?.props.connected).toBe(true);

    // Stream downgrades to unsupported after onReady.
    releaseStream({ kind: 'unsupported', reason: 'h264_decoder_unavailable' });
    await flush();

    // Stale 60fps must be cleared immediately upon entering JPEG fallback.
    tree = renderStage();
    topbar = findElement(tree, RemoteDesktopTopbar);
    expect(String(topbar?.props.linkBadgeText ?? '')).not.toContain('60fps');
    expect(topbar?.props.connected).toBe(true);

    // Survive 3 consecutive transient JPEG errors (would have disconnected at 2 if didOpen were false).
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(4_500);
      await flush();
    }
    expect(captureAttempts).toBe(4);
    tree = renderStage();
    topbar = findElement(tree, RemoteDesktopTopbar);
    expect(topbar?.props.connected).toBe(true);
    expect(findElement(tree, RemoteDesktopStatusCard)).toBeNull();

    // Cleanly settle the pending capture on unmount.
    resolveCapture4(Response.json({ ok: false, error: 'aborted' }, { status: 500 }));
  });

  it('keeps initial retry budget (maxErrs = 2) when stream falls back before onReady', async () => {
    let captureAttempts = 0;
    streamMock.runImpl = async () => ({ kind: 'unsupported', reason: 'h264_decoder_unavailable' });

    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
      if (body.action === 'screen_info') return Response.json({ ok: true, width: 1280, height: 720 });
      if (body.action === 'list_windows') return Response.json({ ok: true, windows: [] });
      if (body.action === 'capture') {
        captureAttempts += 1;
        return Response.json({ ok: false, error: 'capture_failed' }, { status: 502 });
      }
      return Response.json({ ok: true });
    });

    renderStage();
    await flush();
    await vi.advanceTimersByTimeAsync(1_500);
    await flush();

    expect(captureAttempts).toBe(2);
    const tree = renderStage();
    const statusCard = findElement(tree, RemoteDesktopStatusCard);
    expect(statusCard).not.toBeNull();
    expect(statusCard?.props.connecting).toBe(false);
    expect(String(statusCard?.props.errorText ?? '')).not.toBe('');
  });
});
