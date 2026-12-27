/**
 * Behavioral regression suite for:
 * - SettingsPluginsPanel exiting `magpie-telemetry` on disable or plugin removal
 * - OsmatSettingsPage exiting `usageView === 'magpie'` on disable and gating external nav
 * - SettingsUsagePanel routing disabled Magpie row clicks to Magpie config
 * - MagpieStage Escape keydown guard (visible, editable controls, IME composing, defaultPrevented, overlayBackStack)
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  effectIdx: number;
  idIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (children: ReactNode) => children,
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:mp-test-${h.idIdx++}:`;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      h.effects[idx] = { fn, deps };
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      h.effects[idx] = { fn, deps };
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
  };
});

import { MagpieStage } from '../src/components/MagpieStage';
import { OsmatSettingsPage, type OsmatSettingsPageProps } from '../src/components/OsmatSettingsPage';
import { registerOverlayBackHandler } from '../src/components/Primitives';
import { SettingsPluginsPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    prevDeps: [],
    cleanups: [],
    effectIdx: 0,
    idIdx: 0,
  };
}

function flushEffects(h: HookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const cleanup of h.cleanups) cleanup?.();
  h.cleanups = [];
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (cur === null || cur === undefined || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    return textContent(props.children as ReactNode);
  }
  return '';
}

function makeMagpieConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'https://magpie.example.com',
    effectiveBaseUrl: 'https://magpie.example.com',
    hasApiKey: true,
    apiKeyMasked: 'mp-***9',
    ...overrides,
  };
}

function makeMagpieStore(overrides: Partial<MagpiePluginStore> = {}): MagpiePluginStore {
  return {
    config: makeMagpieConfig(),
    configLoaded: true,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: false,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 3, baseUrl: 'https://magpie.example.com' })),
    refreshDashboard: vi.fn(async () => {}),
    refreshQuotas: vi.fn(async () => {}),
    toggleMcpServer: vi.fn(async () => {}),
    listMcpTools: vi.fn(async () => ({ ok: true, server: '', tools: [] })),
    invokeMcpTool: vi.fn(async () => ({ ok: true, server: '', tool: '', contentText: '' })),
    fetchSessionRoute: vi.fn(async () => null),
    ...overrides,
  };
}

function makeProductStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    gatewayBaseUrl: 'http://127.0.0.1:4310',
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    pushToast: vi.fn(),
    sessions: [],
    checkpoints: [],
    models: [],
    hostCapabilities: {
      platform: 'linux',
      optionalPlugins: { magpie: true, dovet: true },
    },
    settings: {
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com',
      model: 'gpt-4.1',
      hasApiKey: true,
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
      agentHubTokenMasked: '',
      agentHubAuthFingerprint: '',
    },
  } as unknown as OsmatProductStore;
}

const origWindow = globalThis.window;
const origDocument = globalThis.document;
const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;

afterEach(() => {
  harnessBox.current = null;
  (globalThis as Record<string, unknown>).window = origWindow;
  (globalThis as Record<string, unknown>).document = origDocument;
  (globalThis as Record<string, unknown>).HTMLElement = origHTMLElement;
  vi.restoreAllMocks();
});

describe('SettingsPluginsPanel magpie-telemetry disable teardown', () => {
  it('exits magpie-telemetry to magpie when disabled, and to root when magpiePlugin becomes absent', () => {
    const h = createHarness();
    harnessBox.current = h;
    const store = makeProductStore();

    const renderPanel = (magpiePlugin?: MagpiePluginStore, magpieAvailable = true) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      h.idIdx = 0;
      const tree = SettingsPluginsPanel({
        store,
        magpiePlugin,
        magpieAvailable,
        settingsOpen: true,
        initialSubView: 'magpie-telemetry',
        initialSubViewSeq: 1,
      });
      flushEffects(h);
      return tree;
    };

    // 1. Enabled -> renders magpie-telemetry sub-view
    let tree = renderPanel(makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }));
    expect(textContent(tree)).toContain('Magpie 配额与用量看板');

    // 2. Runtime disable -> effect switches subView from 'magpie-telemetry' to 'magpie'
    renderPanel(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }));
    tree = renderPanel(makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }));
    expect(textContent(tree)).toContain('Magpie 云端网关插件');
    expect(textContent(tree)).not.toContain('Magpie 配额与用量看板');

    // 3. Re-enter magpie-telemetry with enabled plugin, then remove magpiePlugin -> exits to 'root'
    unmountHarness(h);
    const h2 = createHarness();
    harnessBox.current = h2;
    const renderPanel2 = (magpiePlugin?: MagpiePluginStore) => {
      h2.stateIdx = 0;
      h2.refIdx = 0;
      h2.effectIdx = 0;
      h2.idIdx = 0;
      const t = SettingsPluginsPanel({
        store,
        magpiePlugin,
        magpieAvailable: Boolean(magpiePlugin),
        settingsOpen: true,
        initialSubView: 'magpie-telemetry',
        initialSubViewSeq: 1,
      });
      flushEffects(h2);
      return t;
    };
    tree = renderPanel2(makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) }));
    expect(textContent(tree)).toContain('Magpie 配额与用量看板');
    renderPanel2(undefined);
    tree = renderPanel2(undefined);
    expect(findElements(tree, (el) => el.props.title === '本地 MCP 与扩展插件')).toHaveLength(1);
    expect(textContent(tree)).not.toContain('Magpie 配额与用量看板');
    unmountHarness(h2);
  });
});

describe('OsmatSettingsPage usageView magpie teardown and SettingsUsagePanel routing', () => {
  it('exits usageView=magpie to root when Magpie disables and gates external usage->magpie navigation', () => {
    (globalThis as Record<string, unknown>).HTMLElement = class {};
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    };
    (globalThis as Record<string, unknown>).document = {
      body: {},
      activeElement: null,
    };

    const h = createHarness();
    harnessBox.current = h;
    const store = makeProductStore();

    const renderSettings = (
      magpiePlugin: MagpiePluginStore | undefined,
      externalNavTarget: OsmatSettingsPageProps['externalNavTarget'],
    ) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      h.idIdx = 0;
      const tree = OsmatSettingsPage({
        open: true,
        store,
        magpiePlugin,
        themeMode: 'light',
        onThemeModeChange: () => {},
        prefs: DEFAULT_UI_PREFS,
        updateUiPrefs: () => {},
        resetAppearance: async () => {},
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl: () => {},
        externalNavTarget,
      });
      flushEffects(h);
      return tree;
    };

    // 1. External nav to usage -> magpie when disabled must land on 'root'
    const disabledMagpie = makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) });
    renderSettings(disabledMagpie, { category: 'usage', subView: 'magpie', seq: 1 });
    let tree = renderSettings(disabledMagpie, { category: 'usage', subView: 'magpie', seq: 1 });
    let usagePanelEl = findElements(tree, (el) => el.type === SettingsUsagePanel)[0]!;
    expect(usagePanelEl.props.subView).toBe('root');

    // 2. External nav to usage -> magpie when enabled lands on 'magpie'
    const enabledMagpie = makeMagpieStore({ config: makeMagpieConfig({ enabled: true }) });
    renderSettings(enabledMagpie, { category: 'usage', subView: 'magpie', seq: 2 });
    tree = renderSettings(enabledMagpie, { category: 'usage', subView: 'magpie', seq: 2 });
    usagePanelEl = findElements(tree, (el) => el.type === SettingsUsagePanel)[0]!;
    expect(usagePanelEl.props.subView).toBe('magpie');

    // 3. Disabling Magpie while on usageView='magpie' resets usageView back to 'root'
    renderSettings(disabledMagpie, { category: 'usage', subView: 'magpie', seq: 2 });
    tree = renderSettings(disabledMagpie, { category: 'usage', subView: 'magpie', seq: 2 });
    usagePanelEl = findElements(tree, (el) => el.type === SettingsUsagePanel)[0]!;
    expect(usagePanelEl.props.subView).toBe('root');
    unmountHarness(h);
  });

  it('routes disabled Magpie row clicks in SettingsUsagePanel to onOpenMagpieConfig when provided', () => {
    harnessBox.current = createHarness();
    const store = makeProductStore();
    const onNavigate = vi.fn();
    const onOpenMagpieConfig = vi.fn();

    const tree = SettingsUsagePanel({
      store,
      magpiePlugin: makeMagpieStore({ config: makeMagpieConfig({ enabled: false }) }),
      magpieAvailable: true,
      subView: 'root',
      onNavigate,
      onOpenMagpieConfig,
    });

    const magpieRow = findElements(
      tree,
      (el) => typeof el.props.title === 'string' && el.props.title.includes('Magpie'),
    )[0]!;
    (magpieRow.props.onClick as () => void)();
    expect(onOpenMagpieConfig).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe('MagpieStage Escape keydown guard', () => {
  it('exits on Escape only when visible and not blocked by editable focus, IME, defaultPrevented, or overlay stack', () => {
    const listeners = new Set<(event: KeyboardEvent) => void>();
    const mockDocument: { activeElement: unknown } = { activeElement: null };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, cb: (event: KeyboardEvent) => void) => {
        if (type === 'keydown') listeners.add(cb);
      },
      removeEventListener: (type: string, cb: (event: KeyboardEvent) => void) => {
        if (type === 'keydown') listeners.delete(cb);
      },
      requestAnimationFrame: () => 1,
    };
    (globalThis as Record<string, unknown>).document = mockDocument;

    const dispatchEscape = (overrides: Partial<KeyboardEvent> & { target?: unknown } = {}) => {
      const preventDefault = vi.fn();
      const event = {
        key: 'Escape',
        defaultPrevented: false,
        isComposing: false,
        keyCode: 27,
        target: null,
        preventDefault,
        ...overrides,
      } as unknown as KeyboardEvent;
      for (const cb of [...listeners]) cb(event);
      return preventDefault;
    };

    const h = createHarness();
    harnessBox.current = h;
    const store = makeProductStore();
    const magpiePlugin = makeMagpieStore();
    const onBackToChat = vi.fn();

    const renderStage = (visible: boolean) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      h.idIdx = 0;
      MagpieStage({ store, magpiePlugin, visible, onBackToChat });
      flushEffects(h);
    };

    // 1. Cached hidden (visible=false): listener is not registered
    renderStage(false);
    expect(listeners.size).toBe(0);
    dispatchEscape();
    expect(onBackToChat).not.toHaveBeenCalled();

    // 2. Active stage (visible=true): Escape calls preventDefault & onBackToChat
    renderStage(true);
    expect(listeners.size).toBe(1);
    const prevent1 = dispatchEscape();
    expect(prevent1).toHaveBeenCalledTimes(1);
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // 3. Ignored when defaultPrevented is true
    dispatchEscape({ defaultPrevented: true });
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // 4. Ignored during IME composition
    dispatchEscape({ isComposing: true });
    dispatchEscape({ keyCode: 229 });
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // 5. Ignored when focus or target is an editable control
    for (const target of [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ]) {
      dispatchEscape({ target });
      mockDocument.activeElement = target;
      dispatchEscape();
      mockDocument.activeElement = null;
    }
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // 6. Ignored when an overlay is registered in overlayBackStack
    const unregisterOverlay = registerOverlayBackHandler(() => {});
    dispatchEscape();
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // 7. Works again after overlay closes
    unregisterOverlay();
    const prevent2 = dispatchEscape();
    expect(prevent2).toHaveBeenCalledTimes(1);
    expect(onBackToChat).toHaveBeenCalledTimes(2);

    // 8. Hiding stage removes listener
    renderStage(false);
    expect(listeners.size).toBe(0);
    unmountHarness(h);
  });
});
