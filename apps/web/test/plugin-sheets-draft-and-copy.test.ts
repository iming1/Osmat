/**
 * Behavioral regression suite for DovetPluginSheet probe draft parity and
 * MagpiePluginSheet reuse-primary guidance copy.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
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
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
  };
});

import { DovetPluginSheet, type DovetPluginSheetProps } from '../src/components/DovetPluginSheet';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';

function createHarness(): HookHarness {
  return { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], prevDeps: [], cleanups: [], effectIdx: 0 };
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
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
    ...overrides,
  };
}

function makeDovetConfig(overrides: Partial<PublicDovetPluginConfig> = {}): PublicDovetPluginConfig {
  return {
    ...DEFAULT_DOVET_PUBLIC_CONFIG,
    enabled: true,
    serverUrl: 'https://dovet.example.com',
    effectiveServerUrl: 'https://dovet.example.com',
    hasAuthCode: true,
    authCodePreview: 'dv-***4',
    ...overrides,
  };
}

function makeDovetStore(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: makeDovetConfig(),
    configLoaded: true,
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:test',
    roomPages: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'idle',
    loadingRoom: false,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: () => {},
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, serverUrl: 'https://dovet.example.com', latencyMs: 12, protocolVersion: 2, roomsCount: 2 })),
    refreshRoom: async () => {},
    refreshChannels: async () => {},
    loadOlderMessages: async () => {},
    sendText: async () => true,
    deliverFile: async () => true,
    uploadFiles: async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] }),
    pullMessageToWorkspace: async () => null,
    createChannel: async () => true,
    deleteChannel: async () => true,
    revokeMessage: async () => true,
    markRoomRead: () => {},
    ...overrides,
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('DovetPluginSheet draft probe overrides and MagpiePluginSheet reuse-primary copy', () => {
  it('sends empty serverUrl and autoDiscoverLocalConfig draft overrides when probing from DovetPluginSheet', async () => {
    const h = createHarness();
    harnessBox.current = h;
    const seenDrafts: Array<Record<string, unknown> | undefined> = [];
    const probeConnection = vi.fn(async (draft?: Record<string, unknown>) => {
      seenDrafts.push(draft);
      return { ok: true, serverUrl: 'https://clip-local.example.com', latencyMs: 8, protocolVersion: 2, roomsCount: 1 };
    });

    const renderSheet = (props: DovetPluginSheetProps) => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const t = DovetPluginSheet(props);
      flushEffects(h);
      return t;
    };

    const props: DovetPluginSheetProps = {
      open: true,
      inline: true,
      onClose: () => {},
      dovetPlugin: makeDovetStore({
        config: makeDovetConfig({ serverUrl: 'https://saved.example.com', autoDiscoverLocalConfig: true }),
        probeConnection,
      }),
      onToast: () => {},
      onOpenDovetStage: () => {},
    };

    let tree = renderSheet(props);
    // Clear Relay Server URL and toggle Auto-reuse Local Dovet Config off
    const urlInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    (urlInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '   ' } });
    const switches = findElements(tree, (el) => typeof el.props.onChange === 'function' && 'checked' in el.props);
    (switches[2]!.props.onChange as (next: boolean) => void)(false);

    tree = renderSheet(props);
    const probeBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'btn btn-subtle')[0]!;
    await (probeBtn.props.onClick as () => Promise<void>)();

    expect(seenDrafts).toHaveLength(1);
    expect(seenDrafts[0]).toEqual({
      serverUrl: '',
      autoDiscoverLocalConfig: false,
    });
  });

  it('shows generic reuse-primary guidance in MagpiePluginSheet when custom endpoint is active', () => {
    const customHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpiePluginSheet, {
          open: true,
          inline: true,
          onClose: () => {},
          magpiePlugin: makeMagpieStore({
            config: makeMagpieConfig({
              reusePrimaryEndpoint: false,
              baseUrl: 'https://custom-magpie.example.com',
              effectiveBaseUrl: 'https://custom-magpie.example.com',
            }),
          }),
          onToast: () => {},
          onOpenTelemetry: () => {},
        }),
      ),
    );
    expect(customHtml).toContain('Reuse automatically when your primary Osmat model endpoint already points to Magpie');
    expect(customHtml).not.toContain('Active: https://custom-magpie.example.com');

    const primaryHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MagpiePluginSheet, {
          open: true,
          inline: true,
          onClose: () => {},
          magpiePlugin: makeMagpieStore({
            config: makeMagpieConfig({
              reusePrimaryEndpoint: true,
              baseUrl: '',
              effectiveBaseUrl: 'https://primary-magpie.example.com',
            }),
          }),
          onToast: () => {},
          onOpenTelemetry: () => {},
        }),
      ),
    );
    expect(primaryHtml).toContain('Active: https://primary-magpie.example.com');
  });
});
