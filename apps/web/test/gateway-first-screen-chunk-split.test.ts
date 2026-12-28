/**
 * Behavioral regression tests for Web gateway first-screen chunk splitting
 * (`gateway-first-screen-chunk-split.test.ts`).
 * Covers:
 * 1. Lazy `Sidechat` gating in `OsmatRemoteHeader` (unmounted when closed, mounted on click, reset on chat switch).
 * 2. Pure `remoteComposerDockState` quote handoff, active dock delegation, and tenant cache reset cleanup.
 * 3. Active-locale-only loading in `storeToastMessages.ts` (`ensureStoreToastMessages` + `getActiveStoreMessages`).
 * 4. Isolation of `packages/protocol` from `osmat-plugins` in `vite.config.ts` and built gateway `index-*.js`.
 * Author: Tanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { createElement, Suspense, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeDockByScope,
  addRemoteSessionQuote,
  getActiveComposerDockHandoff,
  inFlightSubmittedDraftByScope,
  migrateRemoteSessionQuotes,
  readRemoteSessionQuotes,
  writeRemoteSessionQuotes,
} from '../src/state/remoteComposerDockState';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { OsmatRemoteHeader, type OsmatRemoteHeaderProps } from '../src/components/OsmatRemoteHeader';
import type { OsmatProductStore } from '../src/types/product';
import viteConfig from '../vite.config';

const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: OsmatRemoteHeaderProps) => ReactElement }).type;

interface HookState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effectDeps: Array<unknown[] | undefined>;
  effectCleanups: Array<(() => void) | void>;
  cursor: number;
  refCursor: number;
  effectCursor: number;
}

function createHookHarness(): HookState {
  return {
    states: [],
    refs: [],
    effectDeps: [],
    effectCleanups: [],
    cursor: 0,
    refCursor: 0,
    effectCursor: 0,
  };
}

function renderHeaderWithHooks(harness: HookState, props: OsmatRemoteHeaderProps): ReactElement {
  const reactModule = require('react') as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: Record<string, unknown> | null };
  };
  const internals = reactModule.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!internals) throw new Error('React internals unavailable');
  const prevH = internals.H;
  harness.cursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  const pendingEffects: Array<{ idx: number; fn: () => (() => void) | void; deps?: unknown[] }> = [];

  internals.H = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = harness.cursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const idx = harness.refCursor++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: initial };
      return harness.refs[idx];
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = harness.effectCursor++;
      pendingEffects.push({ idx, fn, deps });
    },
    useLayoutEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = harness.effectCursor++;
      pendingEffects.push({ idx, fn, deps });
    },
    useMemo<T>(factory: () => T) {
      return factory();
    },
    useCallback<T>(fn: T) {
      return fn;
    },
    useContext() {
      return null;
    },
    useId() {
      return 'test-id';
    },
    useSyncExternalStore<T>(_sub: unknown, getSnap: () => T) {
      return getSnap();
    },
  };

  try {
    const tree = HeaderInner(props);
    for (const eff of pendingEffects) {
      const prevDeps = harness.effectDeps[eff.idx];
      const changed =
        !prevDeps ||
        !eff.deps ||
        prevDeps.length !== eff.deps.length ||
        eff.deps.some((d, i) => !Object.is(d, prevDeps[i]));
      if (changed) {
        harness.effectCleanups[eff.idx]?.();
        harness.effectDeps[eff.idx] = eff.deps;
        harness.effectCleanups[eff.idx] = eff.fn();
      }
    }
    return tree;
  } finally {
    internals.H = prevH;
  }
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if (predicate(el)) results.push(el);
    if (el.props && 'children' in el.props) walk(el.props.children);
  };
  walk(node);
  return results;
}

function makeHeaderProps(sessionId: string): OsmatRemoteHeaderProps {
  const store = {
    connectionMode: 'platform-gateway',
    gatewayBaseUrl: 'https://gateway.example.test',
    activeSession: {
      sessionId,
      title: `Session ${sessionId}`,
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
      entries: [],
      activeLeafId: null,
    },
    checkpoints: [],
    streamingRun: null,
    drawerOpen: false,
    sidebarCollapsed: false,
    findInChatOpen: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'files',
    pendingApproval: null,
    pendingApprovalsBySession: {},
    settings: { agentHubAuthFingerprint: 'fp-1' },
    openWelcome: vi.fn(),
    renameSession: vi.fn(),
    selectSession: vi.fn(),
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setFindInChatOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    exportSession: vi.fn(),
    exportSessionMarkdown: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;

  return {
    store,
    primaryStage: 'local',
    onSwitchStage: vi.fn(),
    onOpenRemoteSession: vi.fn(),
    onManageRemote: vi.fn(),
    isMobile: false,
    inTauriHost: false,
    themeMode: 'light',
    onToggleQuickTheme: vi.fn(),
  };
}

describe('OsmatRemoteHeader lazy Sidechat gating', () => {
  it('does not mount Sidechat Suspense boundary until opened and unmounts it on chat switch', () => {
    const harness = createHookHarness();
    const props1 = makeHeaderProps('sess-a');

    const treeClosed = renderHeaderWithHooks(harness, props1);
    expect(findElements(treeClosed, (el) => el.type === Suspense)).toHaveLength(0);

    const sidechatBtn = findElements(treeClosed, (el) => {
      if (el.type !== 'button' || typeof el.props.onClick !== 'function') return false;
      const text = JSON.stringify(el.props.children ?? '');
      return text.includes('侧聊') || text.includes('Sidechat');
    })[0];
    expect(sidechatBtn).toBeDefined();

    (sidechatBtn!.props.onClick as () => void)();
    const treeOpen = renderHeaderWithHooks(harness, props1);
    const suspenseOpen = findElements(treeOpen, (el) => el.type === Suspense);
    expect(suspenseOpen).toHaveLength(1);

    const treeSwitched = renderHeaderWithHooks(harness, makeHeaderProps('sess-b'));
    expect(findElements(treeSwitched, (el) => el.type === Suspense)).toHaveLength(0);
  });
});

describe('remoteComposerDockState pure quote handoff & tenant cache reset', () => {
  afterEach(() => {
    clearPlatformTenantCaches();
    activeDockByScope.clear();
  });

  it('persists, migrates, delegates to active dock, and clears on tenant reset', () => {
    const scopeA = 'ah:r1::hub-old';
    const scopeB = 'ah:r1::hub-new';

    expect(addRemoteSessionQuote(scopeA, 'Diff', '  const x = 1;  ', true)).toBe(true);
    expect(readRemoteSessionQuotes(scopeA)).toHaveLength(1);
    expect(readRemoteSessionQuotes(scopeA)[0]?.text).toBe('const x = 1;');

    expect(migrateRemoteSessionQuotes(scopeA, scopeB)).toBe(true);
    expect(readRemoteSessionQuotes(scopeA)).toHaveLength(0);
    expect(readRemoteSessionQuotes(scopeB)).toHaveLength(1);

    // Without overwriteIfPresent, existing target quotes block overwrite.
    writeRemoteSessionQuotes(scopeA, [{ id: 'q2', label: 'New', text: 'line 2' }]);
    expect(migrateRemoteSessionQuotes(scopeA, scopeB, false)).toBe(false);
    expect(migrateRemoteSessionQuotes(scopeA, scopeB, true)).toBe(true);
    expect(readRemoteSessionQuotes(scopeB)[0]?.text).toBe('line 2');

    // Active dock handoff & quote forwarding.
    const flush = vi.fn();
    const markMigrated = vi.fn();
    const addQuote = vi.fn();
    activeDockByScope.set(scopeB, {
      flush,
      markMigrated,
      syncAcceptedSubmit: vi.fn(),
      restoreRejectedSubmit: vi.fn(),
      appendQueuedDraft: vi.fn(() => true),
      addQuote,
    });
    const handoff = getActiveComposerDockHandoff(scopeB);
    expect(handoff).not.toBeNull();
    handoff!.flush();
    handoff!.markMigrated();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(markMigrated).toHaveBeenCalledTimes(1);

    expect(addRemoteSessionQuote(scopeB, 'File', 'selected line', true)).toBe(true);
    expect(addQuote).toHaveBeenCalledWith('File', 'selected line');

    // Tenant cache reset clears quotes and in-flight submitted drafts.
    inFlightSubmittedDraftByScope.set(scopeB, 'pending prompt');
    clearPlatformTenantCaches();
    expect(readRemoteSessionQuotes(scopeB)).toHaveLength(0);
    expect(inFlightSubmittedDraftByScope.size).toBe(0);
  });
});

describe('storeToastMessages active-locale dynamic loading', () => {
  type GlobalWithPreload = typeof globalThis & {
    __OSMAT_TEST_I18N_PRELOAD__?: { zh: Record<string, unknown>; en: Record<string, unknown> };
  };
  const savedPreload = (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;

  afterEach(() => {
    (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__ = savedPreload;
    vi.resetModules();
  });

  it('loads only the requested active locale toast catalog when un-preloaded', async () => {
    delete (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;
    vi.resetModules();

    const mod = await import('../src/i18n/storeToastMessages');
    const enCatalogLoaded = await mod.ensureStoreToastMessages('en');
    expect(enCatalogLoaded.toastSettingsSaved).toBe('Settings saved');
    expect(mod.getActiveStoreMessages(() => 'en').toastSettingsSaved).toBe('Settings saved');
    // Requesting zh before loading zh falls back to the already-loaded en catalog instead of throwing.
    expect(mod.getActiveStoreMessages(() => 'zh').toastSettingsSaved).toBe('Settings saved');

    const zhCatalogLoaded = await mod.ensureStoreToastMessages('zh');
    expect(zhCatalogLoaded.toastSettingsSaved).toBe('设置已保存');
    expect(mod.getActiveStoreMessages(() => 'zh').toastSettingsSaved).toBe('设置已保存');
  });
});

describe('gateway chunk isolation: packages/protocol vs osmat-plugins', () => {
  it('assigns packages/protocol to osmat-protocol separately from osmat-plugins', () => {
    const manualChunks = viteConfig.build?.rollupOptions?.output;
    const output = Array.isArray(manualChunks) ? manualChunks[0] : manualChunks;
    const fn = output?.manualChunks;
    expect(typeof fn).toBe('function');
    if (typeof fn === 'function') {
      const dummyMeta = {} as Parameters<typeof fn>[1];
      expect(fn('/app/Osmat/packages/protocol/src/index.ts', dummyMeta)).toBe('osmat-protocol');
      expect(fn('/app/Osmat/packages/plugins/src/http-resilience.ts', dummyMeta)).toBe('osmat-plugins');
    }
  });

  it('keeps unauthenticated index.js free of osmat-plugins static imports in built dist', () => {
    const assetsDir = path.resolve(import.meta.dirname, '../dist/assets');
    if (!fs.existsSync(assetsDir)) return;
    const entryJs = fs.readdirSync(assetsDir).find((file) => /^index-.*\.js$/.test(file));
    expect(entryJs).toBeDefined();
    const entryCode = fs.readFileSync(path.join(assetsDir, entryJs!), 'utf8');
    const staticImports = [...entryCode.matchAll(/from\s*["']\.\/([^"']+)["']/g)].map((m) => m[1]);
    expect(staticImports.some((imp) => /^osmat-plugins-/.test(imp))).toBe(false);
  });
});
