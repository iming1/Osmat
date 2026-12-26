/**
 * Behavioral regressions for Web gateway cold-start preloading, tenant isolation,
 * and eager import leak elimination (`gateway-cold-start-preload.test.ts`).
 * Author: Tanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppEntry as GatewayAppEntry, preloadGatewayApp } from '../src/AppEntryGateway';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { highlightMatch as leafHighlightMatch } from '../src/components/highlightText';
import { highlightMatch as cardHighlightMatch } from '../src/components/TimelineToolGroupCard';
import { copyTextUniversal as leafCopyTextUniversal } from '../src/utils/clipboardCopy';
import { copyTextUniversal as mdCopyTextUniversal } from '../src/components/MarkdownCodeAndBlocks';
import {
  GATEWAY_AUTH_HINT_STORAGE_KEY,
  bindGatewaySessionsPreloadScope,
  clearGatewayAuthHint,
  consumeGatewaySessionsPreload,
  discardGatewayBootPreload,
  hasGatewayAuthHint,
  isGatewayAuthTokenRoute,
  markGatewayAuthHint,
  maybeStartGatewayBootPreload,
  startGatewaySessionsPreload,
} from '../src/lib/gatewayBootPreload';
import { applyFetchedPlatformAccount, performPlatformSignOut, resolvePlatformTenantScope } from '../src/lib/platformAccountScope';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import type { PlatformAccountView } from '../src/lib/platformGateway';
import { deliverSessionExport } from '../src/lib/sessionExport';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';

const WEB_SRC_DIR = path.resolve(__dirname, '../src');

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => [...map.keys()][idx] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  };
}

function makeAccount(userId: string, workspaceOwnerId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: userId,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 3,
      history_days: 30,
      remote_tasks: true,
      team_members: 5,
    },
    workspace: {
      workspace_owner_id: workspaceOwnerId,
      name: workspaceOwnerId,
      role: 'owner',
      current: true,
    },
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('gateway cold-start preload and eager leak elimination', () => {
  beforeEach(() => {
    const localStorage = makeMemoryStorage();
    const sessionStorage = makeMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      location: { pathname: '/', origin: 'https://osmat.example.invalid', href: 'https://osmat.example.invalid/' },
      dispatchEvent: vi.fn(),
    });
    discardGatewayBootPreload();
    clearGatewayAuthHint();
  });

  afterEach(() => {
    discardGatewayBootPreload();
    clearGatewayAuthHint();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('overlaps App preload and single-flight /v3/remote/sessions with /v1/auth/me and adopts snapshot once', async () => {
    markGatewayAuthHint();
    let resolveSessions!: (res: Response) => void;
    let sessionsCallCount = 0;
    const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/v3/remote/sessions')) {
        sessionsCallCount += 1;
        if (sessionsCallCount === 1) {
          expect(init?.credentials).toBe('same-origin');
          return new Promise<Response>((resolve) => { resolveSessions = resolve; });
        }
        return Promise.resolve(makeJsonResponse({ cursor: 99, runners: [], sessions: [] }));
      }
      return Promise.resolve(makeJsonResponse({ cursor: 99, runners: [], sessions: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const appPreload = vi.fn();
    expect(maybeStartGatewayBootPreload('/', appPreload)).toBe(true);
    expect(appPreload).toHaveBeenCalledTimes(1);
    // Single-flight deduplication: a second start call must not issue a second fetch.
    void startGatewaySessionsPreload();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const accountA = makeAccount('user-a', 'ws-a');
    applyFetchedPlatformAccount(accountA);
    const scopeA = resolvePlatformTenantScope(accountA);

    resolveSessions(makeJsonResponse({
      cursor: 7,
      runners: [{ runner_id: 'r-1', online: true, device_name: 'Studio PC' }],
      sessions: [{ runner_id: 'r-1', hub_session_id: 's-1', title: 'Preloaded Session', provider: 'codex' }],
    }));

    const applied: Array<{ cursor: number; sessions: Array<{ title: string }> }> = [];
    const ctrl = new AbortController();
    await readSessionSnapshots(
      ctrl.signal,
      false,
      () => ({ cursor: 0, runners: [], sessions: [] }),
      (snap) => { applied.push({ cursor: snap.cursor, sessions: snap.sessions.map((s) => ({ title: s.title })) }); },
      scopeA,
    );

    // Zero duplicate /v3/remote/sessions requests on initial adoption.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ cursor: 7, sessions: [{ title: 'Preloaded Session' }] }]);

    // Preload is consumed once; a subsequent snapshot read fetches fresh data normally.
    await readSessionSnapshots(
      ctrl.signal,
      false,
      () => ({ cursor: 7, runners: [], sessions: [] }),
      (snap) => { applied.push({ cursor: snap.cursor, sessions: snap.sessions.map((s) => ({ title: s.title })) }); },
      scopeA,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(applied[1]?.cursor).toBe(99);
  });

  it('skips App and /v3/remote/sessions preload on unauthenticated visits and auth token routes', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const appPreload = vi.fn();

    // Unauthenticated visitor without auth hint
    expect(hasGatewayAuthHint()).toBe(false);
    expect(maybeStartGatewayBootPreload('/', appPreload)).toBe(false);
    expect(appPreload).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Auth token routes never preload even when an auth hint exists
    markGatewayAuthHint();
    for (const route of ['/verify-email', '/verify-email/abc', '/reset-password', '/reset-password/xyz']) {
      expect(isGatewayAuthTokenRoute(route)).toBe(true);
      expect(maybeStartGatewayBootPreload(route, appPreload)).toBe(false);
    }
    expect(appPreload).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears auth hint and discards pending/resolved preloads on 401, sign-out, and tenant mismatch', async () => {
    markGatewayAuthHint();
    const fetchMock = vi.fn((url: string | URL) => {
      if (String(url).endsWith('/v1/auth/logout')) return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(makeJsonResponse({ cursor: 5, runners: [], sessions: [{ runner_id: 'r1', hub_session_id: 'secret-a', title: 'Secret A' }] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. 401 boot failure clears hint and discards preload
    void startGatewaySessionsPreload();
    applyFetchedPlatformAccount(null);
    expect(hasGatewayAuthHint()).toBe(false);
    expect(window.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();

    // 2. Tenant mismatch never leaks Account A preload to Account B
    markGatewayAuthHint();
    await startGatewaySessionsPreload();
    bindGatewaySessionsPreloadScope('user-a:ws-a');
    expect(await consumeGatewaySessionsPreload('user-b:ws-b')).toBeNull();
    expect(await consumeGatewaySessionsPreload('user-a:ws-b')).toBeNull();

    // 3. Sign-out clears hint and discards preload
    await performPlatformSignOut();
    expect(hasGatewayAuthHint()).toBe(false);
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();

    // 4. clearPlatformTenantCaches() clears hint and discards preload
    markGatewayAuthHint();
    await startGatewaySessionsPreload();
    bindGatewaySessionsPreloadScope('user-a:ws-a');
    clearPlatformTenantCaches();
    expect(hasGatewayAuthHint()).toBe(false);
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();
  });

  it('does not bind shared single-flight preload fetch to a single consumer AbortSignal', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: string | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    }));

    void startGatewaySessionsPreload();
    bindGatewaySessionsPreloadScope('user-a:ws-a');

    const consumerCtrl = new AbortController();
    const pendingConsume = consumeGatewaySessionsPreload('user-a:ws-a', consumerCtrl.signal);
    consumerCtrl.abort();
    expect(await pendingConsume).toBeNull();
    expect(capturedSignal?.aborted).not.toBe(true);

    resolveFetch(makeJsonResponse({ cursor: 1, runners: [], sessions: [] }));
  });

  it('wires memoized preloadGatewayApp into PlatformGatewayShell via AppEntryGateway', () => {
    const root = GatewayAppEntry() as ReactElement<{ onBootPreload?: unknown }>;
    expect(root.type).toBe(PlatformGatewayShell);
    expect(root.props.onBootPreload).toBe(preloadGatewayApp);
  });

  it('preserves standalone highlightMatch, clipboard copy, and OsmatRemoteTimeline while removing eager leaks', async () => {
    // 1. Highlight helper parity (leaf + re-export)
    const leafHtml = renderToStaticMarkup(createElement('span', null, leafHighlightMatch('Find alpha and ALPHA', 'alpha')));
    const cardHtml = renderToStaticMarkup(createElement('span', null, cardHighlightMatch('Find alpha and ALPHA', 'alpha')));
    expect(leafHtml).toContain('<mark class="chat-find-mark">alpha</mark>');
    expect(leafHtml).toContain('<mark class="chat-find-mark">ALPHA</mark>');
    expect(cardHtml).toBe(leafHtml);

    // 2. Clipboard copy parity (leaf + re-export + sessionExport)
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(mdCopyTextUniversal).toBe(leafCopyTextUniversal);
    const delivered = await deliverSessionExport('copy-markdown', {
      markdown: '# Exported Session\n',
      json: '{}',
      mdFilename: 'session.md',
      jsonFilename: 'session.json',
    });
    expect(delivered.ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('# Exported Session\n');

    // 3. OsmatRemoteTimeline lazy module resolves cleanly for standalone mode
    const timelineMod = await import('../src/components/OsmatRemoteTimeline');
    expect(typeof timelineMod.OsmatRemoteTimeline).toBe('object'); // React.memo component

    // 4. Static leak edges are removed from App, SidebarSearchHits, and sessionExport
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');
    const searchHitsSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components/SidebarSearchHits.tsx'), 'utf8');
    const sessionExportSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib/sessionExport.ts'), 'utf8');
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*OsmatRemoteTimeline/m);
    expect(searchHitsSrc).not.toMatch(/^\s*import\s+(?!type\b).*TimelineToolGroupCard/m);
    expect(sessionExportSrc).not.toMatch(/^\s*import\s+(?!type\b).*MarkdownCodeAndBlocks/m);
  });
});
