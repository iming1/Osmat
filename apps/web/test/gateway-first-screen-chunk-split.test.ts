/**
 * Behavioral regression tests for Web gateway first-screen chunk splitting
 * (`gateway-first-screen-chunk-split.test.ts`).
 * Covers:
 * 1. Lazy `Sidechat` gating in `OsmatRemoteHeader` (unmounted before first open, preserved on same-session close/reopen, reset on chat switch).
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
import { Sidechat } from '../src/components/Sidechat';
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

function renderWithHooks<P>(component: (props: P) => ReactElement, harness: HookState, props: P): ReactElement {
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
    const tree = component(props);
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

function unmountHookHarness(harness: HookState): void {
  for (const cleanup of harness.effectCleanups) {
    cleanup?.();
  }
  harness.effectCleanups = [];
}

function renderHeaderWithHooks(harness: HookState, props: OsmatRemoteHeaderProps): ReactElement {
  return renderWithHooks(HeaderInner, harness, props);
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function findSidechatButton(tree: ReactNode) {
    return findElements(tree, (el) => {
      if (el.type !== 'button' || typeof el.props.onClick !== 'function') return false;
      const text = JSON.stringify(el.props.children ?? '');
      return text.includes('侧聊') || text.includes('Sidechat');
    })[0];
  }

  function extractLazySidechatChild(tree: ReactNode): ReactElement<Record<string, unknown>> | null {
    const suspenseEl = findElements(tree, (el) => el.type === Suspense)[0];
    if (!suspenseEl) return null;
    const child = suspenseEl.props.children as ReactElement<Record<string, unknown>> | undefined;
    return child ?? null;
  }

  it('does not mount Sidechat Suspense boundary until first open, keeps it mounted on same-session close, and unmounts on chat switch', () => {
    const harness = createHookHarness();
    const propsA = makeHeaderProps('sess-a');

    const treeInitial = renderHeaderWithHooks(harness, propsA);
    expect(findElements(treeInitial, (el) => el.type === Suspense)).toHaveLength(0);

    const sidechatBtn = findSidechatButton(treeInitial);
    expect(sidechatBtn).toBeDefined();

    // First open mounts LazySidechat with open=true.
    (sidechatBtn!.props.onClick as () => void)();
    const treeOpen = renderHeaderWithHooks(harness, propsA);
    const lazyOpen = extractLazySidechatChild(treeOpen);
    expect(lazyOpen).not.toBeNull();
    expect(lazyOpen!.props.open).toBe(true);
    const keyA = lazyOpen!.key;

    // Closing within the same session keeps LazySidechat mounted with open=false and the same key.
    (lazyOpen!.props.onClose as () => void)();
    const treeClosedSameSession = renderHeaderWithHooks(harness, propsA);
    const lazyClosed = extractLazySidechatChild(treeClosedSameSession);
    expect(lazyClosed).not.toBeNull();
    expect(lazyClosed!.key).toBe(keyA);
    expect(lazyClosed!.props.open).toBe(false);

    // Reopening within the same session flips open back to true on the same mounted instance.
    const reopenBtn = findSidechatButton(treeClosedSameSession);
    (reopenBtn!.props.onClick as () => void)();
    const treeReopened = renderHeaderWithHooks(harness, propsA);
    const lazyReopened = extractLazySidechatChild(treeReopened);
    expect(lazyReopened).not.toBeNull();
    expect(lazyReopened!.key).toBe(keyA);
    expect(lazyReopened!.props.open).toBe(true);

    // Switching to another session unmounts Sidechat and does not mount it until opened there.
    const treeSwitchedB = renderHeaderWithHooks(harness, makeHeaderProps('sess-b'));
    expect(findElements(treeSwitchedB, (el) => el.type === Suspense)).toHaveLength(0);

    // Returning to sess-a does not auto-mount stale Sidechat until explicitly opened again.
    const treeReturnedA = renderHeaderWithHooks(harness, propsA);
    expect(findElements(treeReturnedA, (el) => el.type === Suspense)).toHaveLength(0);
  });

  it('preserves Sidechat draft and history across same-session close/reopen and resets on session switch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ text: 'Sidechat reply for A' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const headerHarness = createHookHarness();
    let mountedKey: string | null = null;
    let sidechatHarness: HookState | null = null;

    const reconcileSidechat = (headerTree: ReactNode): ReactElement | null => {
      const lazyChild = extractLazySidechatChild(headerTree);
      if (!lazyChild) {
        if (sidechatHarness) unmountHookHarness(sidechatHarness);
        mountedKey = null;
        sidechatHarness = null;
        return null;
      }
      const nextKey = String(lazyChild.key ?? '');
      if (!sidechatHarness || mountedKey !== nextKey) {
        if (sidechatHarness) unmountHookHarness(sidechatHarness);
        mountedKey = nextKey;
        sidechatHarness = createHookHarness();
      }
      return renderWithHooks(Sidechat, sidechatHarness, lazyChild.props as Parameters<typeof Sidechat>[0]);
    };

    const propsA = makeHeaderProps('sess-a');
    let headerTree = renderHeaderWithHooks(headerHarness, propsA);
    expect(reconcileSidechat(headerTree)).toBeNull();

    // Open Sidechat in sess-a.
    (findSidechatButton(headerTree)!.props.onClick as () => void)();
    headerTree = renderHeaderWithHooks(headerHarness, propsA);
    let sidechatTree = reconcileSidechat(headerTree)!;
    expect(sidechatTree).not.toBeNull();

    // Type a question and submit to populate history.
    const textarea1 = findElements(sidechatTree, (el) => el.type === 'textarea')[0]!;
    (textarea1.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'First side question' } });
    sidechatTree = reconcileSidechat(headerTree)!;
    const form = findElements(sidechatTree, (el) => el.type === 'form')[0]!;
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    await vi.waitFor(() => {
      sidechatTree = reconcileSidechat(headerTree)!;
      const questions = findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question');
      expect(questions).toHaveLength(1);
      expect(questions[0]!.props.children).toBe('First side question');
      const replies = findElements(sidechatTree, (el) => el.props.content === 'Sidechat reply for A');
      expect(replies).toHaveLength(1);
    });

    // Type an unsent draft.
    const textarea2 = findElements(sidechatTree, (el) => el.type === 'textarea')[0]!;
    (textarea2.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Unsent follow-up draft' } });
    sidechatTree = reconcileSidechat(headerTree)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('Unsent follow-up draft');

    // Close Sidechat in sess-a.
    (extractLazySidechatChild(headerTree)!.props.onClose as () => void)();
    headerTree = renderHeaderWithHooks(headerHarness, propsA);
    expect(extractLazySidechatChild(headerTree)!.props.open).toBe(false);
    reconcileSidechat(headerTree);

    // Reopen Sidechat in sess-a: history and unsent draft must both survive.
    (findSidechatButton(headerTree)!.props.onClick as () => void)();
    headerTree = renderHeaderWithHooks(headerHarness, propsA);
    expect(extractLazySidechatChild(headerTree)!.props.open).toBe(true);
    sidechatTree = reconcileSidechat(headerTree)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('Unsent follow-up draft');
    expect(findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question')[0]!.props.children)
      .toBe('First side question');
    expect(findElements(sidechatTree, (el) => el.props.content === 'Sidechat reply for A')).toHaveLength(1);

    // Switch to sess-b: Sidechat unmounts; opening in sess-b starts with clean state.
    const propsB = makeHeaderProps('sess-b');
    headerTree = renderHeaderWithHooks(headerHarness, propsB);
    expect(reconcileSidechat(headerTree)).toBeNull();

    (findSidechatButton(headerTree)!.props.onClick as () => void)();
    headerTree = renderHeaderWithHooks(headerHarness, propsB);
    sidechatTree = reconcileSidechat(headerTree)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('');
    expect(findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question')).toHaveLength(0);
    expect(findElements(sidechatTree, (el) => el.props.className === 'sidechat-empty')).toHaveLength(1);

    if (sidechatHarness) unmountHookHarness(sidechatHarness);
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

describe('MultiModelTargetPicker & MultiModelSelectedBar lazy compare-cards.css loading', () => {
  afterEach(() => {
    vi.doUnmock('../src/styles/compare-cards.css');
    vi.resetModules();
  });

  it('loads compare-cards.css when staged models render without opening the picker', async () => {
    const cssLoaded = vi.fn();
    vi.resetModules();
    vi.doMock('../src/styles/compare-cards.css', () => {
      cssLoaded();
      return {};
    });

    const { MultiModelSelectedBar, MultiModelTargetPicker } = await import('../src/components/MultiModelTargetPicker');
    const SelectedBarInner = (MultiModelSelectedBar as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;
    const PickerInner = (MultiModelTargetPicker as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;
    const models = [
      { id: 'm1', displayName: 'Model One', provider: 'openai' },
      { id: 'm2', displayName: 'Model Two', provider: 'anthropic' },
    ];

    // Idle state (empty bar, closed picker with 0 selected) does not load compare-cards.css.
    const barHarness = createHookHarness();
    expect(renderWithHooks(SelectedBarInner as (p: Record<string, unknown>) => ReactElement, barHarness, {
      modelIds: [],
      models,
      isEn: true,
      onRemove: vi.fn(),
      onClear: vi.fn(),
    })).toBeNull();
    const pickerHarness = createHookHarness();
    renderWithHooks(PickerInner as (p: Record<string, unknown>) => ReactElement, pickerHarness, {
      models,
      selectedModelIds: [],
      onChangeSelected: vi.fn(),
      open: false,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      isEn: true,
      isMobile: false,
      composerCardRef: { current: null },
    });
    await Promise.resolve();
    expect(cssLoaded).toHaveBeenCalledTimes(0);

    // Staging targets via @model: mentions mounts MultiModelSelectedBar and triggers compare-cards.css load.
    const barTree = renderWithHooks(SelectedBarInner as (p: Record<string, unknown>) => ReactElement, barHarness, {
      modelIds: ['m1', 'm2'],
      models,
      isEn: true,
      onRemove: vi.fn(),
      onClear: vi.fn(),
    });
    expect(findElements(barTree, (el) => el.props.className === 'compare-target-chip')).toHaveLength(2);
    await vi.waitFor(() => {
      expect(cssLoaded).toHaveBeenCalledTimes(1);
    });
  });
});
