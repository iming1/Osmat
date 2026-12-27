/**
 * Regression tests for:
 * 1) Cross-provider UPSTREAM_TIMEOUT clearing stale models, selectedModelId, effortLevel, and magpieConnected
 * 2) Same-endpoint UPSTREAM_TIMEOUT retaining prior valid catalog (including normalized /v1 and empty default URLs)
 * 3) Gateway switch resetting catalogSourceBaseUrlRef
 * 4) SettingsModelConfigSubView syncAfterSettingsSave & applyPostBootstrapModelSelection guard
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import {
  applyPostBootstrapModelSelection,
  resolveBootstrapModelCatalog,
  resolveInitialCatalogSourceBaseUrl,
} from '../src/state/composerPreferences';
import type { ModelProviderProfile } from '../src/state/modelProviderProfiles';
import { resetStateForGatewaySwitch, type GatewaySwitchResetDeps } from '../src/state/productGatewaySwitch';
import type { OsmatProductStore, ProductEffortLevel } from '../src/types/product';

function makeModel(
  id: string,
  provider: string,
  supportedEfforts: ModelDescriptor['supportedEfforts'] = [],
): ModelDescriptor {
  return {
    id,
    displayName: id,
    provider,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    modalities: { input: ['text'], output: ['text'] },
    reasoning: supportedEfforts.length > 0,
    supportedEfforts,
    preferredWireApi: 'responses',
  };
}

function makeSession(
  sessionId: string,
  modelId: string,
  effort: ProductEffortLevel = '',
): PersistentChatSession {
  return {
    sessionId,
    title: sessionId,
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:01:00Z',
    agentId: 'osmat',
    modelId,
    effort,
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    strengthProfile: 'auto',
    entries: [
      {
        id: `e_${sessionId}`,
        parentId: null,
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'hello',
        timestamp: '2026-12-25T00:00:10Z',
      },
    ],
  };
}

function makeBootstrapResponse(params: {
  sessions: PersistentChatSession[];
  models: ModelDescriptor[];
  upstreamBaseUrl: string;
  defaultModelId?: string;
  errorCode?: string;
  modelProfiles?: ModelProviderProfile[];
  activeModelProfileId?: string;
}) {
  return Response.json({
    ok: true,
    version: '2.11.7',
    sessions: params.sessions,
    memory: { memoryMd: '', userMd: '', memoryEntries: [], userEntries: [] },
    skills: [],
    checkpoints: [],
    settings: {
      upstreamBaseUrl: params.upstreamBaseUrl,
      defaultModelId: params.defaultModelId ?? params.models[0]?.id ?? '',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'cloud-hub',
      ...(params.modelProfiles ? { modelProfiles: params.modelProfiles } : {}),
      ...(params.activeModelProfileId ? { activeModelProfileId: params.activeModelProfileId } : {}),
    },
    hostCapabilities: { platform: 'node', workspaceRoot: '/ws' },
    models: params.models,
    magpieConnected: params.models.length > 0,
    ...(params.errorCode
      ? { magpieDiscovery: { connected: false, errorCode: params.errorCode, fallbackUsed: false } }
      : { magpieDiscovery: { connected: params.models.length > 0, fallbackUsed: false } }),
    agents: [{ id: 'osmat', name: 'Osmat', available: true }],
    workspaces: [],
  });
}

function stubBrowserGlobals(fetchImpl: typeof fetch) {
  const storage = new Map<string, string>();
  const mockStorage = {
    get length() { return storage.size; },
    key: (i: number) => Array.from(storage.keys())[i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', {
    location: new URL('http://127.0.0.1:4390/'),
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
  });
  vi.stubGlobal('fetch', fetchImpl);
}

async function createProductStoreHarness(params: {
  fetchImpl: typeof fetch;
  initialLocalSessionId?: string;
}) {
  stubBrowserGlobals(params.fetchImpl);
  vi.resetModules();

  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const i = stateIdx++;
        if (!(i in stateSlots)) {
          stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
        };
        return [stateSlots[i] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const i = refIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: initial };
        return refSlots[i] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect: () => {},
      useLayoutEffect: () => {},
    };
  });

  const { useProductStore } = await import('../src/state/useProductStore');
  return (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    return useProductStore(
      params.initialLocalSessionId ? { initialLocalSessionId: params.initialLocalSessionId } : undefined,
    );
  };
}

describe('provider catalog source tracking & settings reconciliation', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolveBootstrapModelCatalog tracks catalog source URL and distinguishes same-endpoint vs cross-endpoint timeouts', () => {
    const modelA = makeModel('openai/gpt-5.4', 'openai', ['low', 'high']);

    // Initial cached bootstrap only records source when cached models are non-empty
    expect(resolveInitialCatalogSourceBaseUrl({
      models: [],
      settings: { upstreamBaseUrl: 'https://provider-a.example/v1' },
    })).toBeNull();
    expect(resolveInitialCatalogSourceBaseUrl({
      models: [modelA],
      settings: { upstreamBaseUrl: 'https://provider-a.example/v1/' },
    })).toBe('https://provider-a.example');

    // Same-endpoint UPSTREAM_TIMEOUT (with normalized host/port/v1) retains prior catalog
    expect(resolveBootstrapModelCatalog({
      incomingModels: [],
      priorModels: [modelA],
      discoveryErrorCode: 'UPSTREAM_TIMEOUT',
      incomingUpstreamBaseUrl: 'https://PROVIDER-A.EXAMPLE:443/v1',
      catalogSourceBaseUrl: 'https://provider-a.example',
    })).toEqual({
      effectiveModels: [modelA],
      keepPriorCatalog: true,
      nextCatalogSourceBaseUrl: 'https://provider-a.example',
    });

    // Cross-endpoint UPSTREAM_TIMEOUT clears prior catalog and resets catalogSourceBaseUrl
    expect(resolveBootstrapModelCatalog({
      incomingModels: [],
      priorModels: [modelA],
      discoveryErrorCode: 'UPSTREAM_TIMEOUT',
      incomingUpstreamBaseUrl: 'https://provider-b.example/v1',
      catalogSourceBaseUrl: 'https://provider-a.example',
    })).toEqual({
      effectiveModels: [],
      keepPriorCatalog: false,
      nextCatalogSourceBaseUrl: null,
    });

    // Empty default upstreamBaseUrl ('') is preserved on same-endpoint timeout, not confused with null
    expect(resolveBootstrapModelCatalog({
      incomingModels: [],
      priorModels: [modelA],
      discoveryErrorCode: 'UPSTREAM_TIMEOUT',
      incomingUpstreamBaseUrl: '',
      catalogSourceBaseUrl: '',
    })).toEqual({
      effectiveModels: [modelA],
      keepPriorCatalog: true,
      nextCatalogSourceBaseUrl: '',
    });
    expect(resolveBootstrapModelCatalog({
      incomingModels: [],
      priorModels: [modelA],
      discoveryErrorCode: 'UPSTREAM_TIMEOUT',
      incomingUpstreamBaseUrl: '',
      catalogSourceBaseUrl: null,
    })).toEqual({
      effectiveModels: [],
      keepPriorCatalog: false,
      nextCatalogSourceBaseUrl: null,
    });
  });

  it('clears prior models, selectedModelId, effortLevel, and magpieConnected on cross-profile UPSTREAM_TIMEOUT after updateSettings', async () => {
    const modelA = makeModel('openai/gpt-5.4', 'openai', ['low', 'high']);
    const activeSession = makeSession('sess-switch', 'openai/gpt-5.4', 'high');
    const profiles: ModelProviderProfile[] = [
      {
        id: 'p-a', name: 'Provider A', presetId: 'openai', baseUrl: 'https://provider-a.example/v1',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: 'openai/gpt-5.4',
      },
      {
        id: 'p-b', name: 'Provider B', presetId: 'anthropic', baseUrl: 'https://provider-b.example/v1',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: '',
      },
    ];
    let bootCount = 0;

    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: 'sess-switch',
      fetchImpl: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          bootCount += 1;
          if (bootCount === 1) {
            return makeBootstrapResponse({
              sessions: [activeSession],
              models: [modelA],
              upstreamBaseUrl: 'https://provider-a.example/v1',
              defaultModelId: 'openai/gpt-5.4',
              modelProfiles: profiles,
              activeModelProfileId: 'p-a',
            });
          }
          return makeBootstrapResponse({
            sessions: [activeSession],
            models: [],
            upstreamBaseUrl: 'https://provider-b.example/v1',
            defaultModelId: '',
            errorCode: 'UPSTREAM_TIMEOUT',
            modelProfiles: profiles,
            activeModelProfileId: 'p-b',
          });
        }
        if (url.includes('/v1/product/settings') && init?.method === 'PATCH') {
          return Response.json({
            ok: true,
            settings: {
              upstreamBaseUrl: 'https://provider-b.example/v1',
              defaultModelId: '',
              defaultHarnessMode: 'pi-sovereign',
              defaultExecutionPlane: 'cloud-hub',
              modelProfiles: profiles,
              activeModelProfileId: 'p-b',
            },
          });
        }
        if (url.includes('/v1/sessions/sess-switch') && init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          return Response.json({ ok: true, session: { ...activeSession, ...patch } });
        }
        return Response.json({ ok: true, runs: [] });
      }) as typeof fetch,
    });

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.models).toEqual([modelA]);
    expect(store.magpieConnected).toBe(true);
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.effortLevel).toBe('high');

    // updateSettings updates settingsRef.current.upstreamBaseUrl to Provider B before refreshBootstrap runs
    const saved = await store.updateSettings({ activeModelProfileId: 'p-b' });
    expect(saved).toBe(true);
    store = renderStore();
    expect(store.settings.upstreamBaseUrl).toBe('https://provider-b.example/v1');

    // Cross-profile UPSTREAM_TIMEOUT must NOT keep Provider A's catalog, model, effort, or connected state
    const timeoutRes = await store.refreshBootstrap();
    expect(timeoutRes).toEqual({ ok: true, models: [] });
    store = renderStore();
    expect(store.models).toEqual([]);
    expect(store.magpieConnected).toBe(false);
    expect(store.selectedModelId).toBe('');
    expect(store.effortLevel).toBe('');
    expect(store.activeSession?.modelId).toBe('');
    expect(store.activeSession?.effort).toBe('');
  });

  it('retains prior models, selectedModelId, effortLevel, and magpieConnected on same-endpoint UPSTREAM_TIMEOUT', async () => {
    const modelA = makeModel('openai/gpt-5.4', 'openai', ['low', 'high']);
    const activeSession = makeSession('sess-same', 'openai/gpt-5.4', 'high');
    let bootCount = 0;

    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: 'sess-same',
      fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          bootCount += 1;
          if (bootCount === 1) {
            return makeBootstrapResponse({
              sessions: [activeSession],
              models: [modelA],
              upstreamBaseUrl: 'https://provider-a.example/v1',
              defaultModelId: 'openai/gpt-5.4',
            });
          }
          return makeBootstrapResponse({
            sessions: [activeSession],
            models: [],
            upstreamBaseUrl: 'https://provider-a.example/v1/',
            defaultModelId: 'openai/gpt-5.4',
            errorCode: 'UPSTREAM_TIMEOUT',
          });
        }
        return Response.json({ ok: true, runs: [] });
      }) as typeof fetch,
    });

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.models).toEqual([modelA]);
    expect(store.magpieConnected).toBe(true);
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.effortLevel).toBe('high');

    const timeoutRes = await store.refreshBootstrap();
    expect(timeoutRes).toEqual({ ok: true, models: [modelA] });
    store = renderStore();
    expect(store.models).toEqual([modelA]);
    expect(store.magpieConnected).toBe(true);
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.effortLevel).toBe('high');
  });

  it('resetStateForGatewaySwitch resets catalogSourceBaseUrlRef to null', () => {
    stubBrowserGlobals(vi.fn() as typeof fetch);
    const catalogSourceBaseUrlRef = { current: 'https://provider-a.example' as string | null };
    const noop = vi.fn();
    const deps = {
      runEpochRef: { current: 0 },
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      setLastRunAborted: noop,
      streamingRunRef: { current: null },
      setStreamingRun: noop,
      liveEntriesRef: { current: [] },
      activeRunSettledRef: { current: null },
      queuedBySessionRef: { current: {} },
      setQueuedBySession: noop,
      clearAllApprovals: noop,
      submittingApprovalIdsRef: { current: new Set<string>() },
      approvalSnapshotRef: { current: { issued: 0, settled: new Set<string>() } },
      selectSessionAbortRef: { current: null },
      selectSessionSeqRef: { current: 0 },
      promptCompileSeqRef: { current: 0 },
      setActiveSessionId: noop,
      sessionsRef: { current: [] },
      setSessions: noop,
      setSessionsUnavailable: noop,
      settingsRef: { current: { upstreamBaseUrl: 'https://provider-a.example' } },
      setSettings: noop,
      setWorkspaces: noop,
      setSelectedWorkspacePathState: noop,
      workspaceExplicitlyClearedRef: { current: false },
      setHistory: noop,
      setCheckpoints: noop,
      setMemory: noop,
      setSkills: noop,
      setModels: noop,
      catalogSourceBaseUrlRef,
      composerRef: { current: { agentId: 'osmat', modelId: 'openai/gpt-5.4', effort: 'high', models: [] } },
      imagesByScopeRef: { current: {} },
      setImagesByScope: noop,
      quotesByScopeRef: { current: {} },
      setQuotesByScope: noop,
      bootstrappedOnceRef: { current: true },
      setSelectedAgentIdState: noop,
      setSelectedModelIdState: noop,
      setEffortLevelState: noop,
      setHarnessModeState: noop,
      setStrengthProfileState: noop,
      setExecutionPlaneState: noop,
      setOsmatHome: noop,
      setCompiledPrompt: noop,
      setServerVersion: noop,
      setHostCapabilities: noop,
      setMagpieConnected: noop,
      setAgents: noop,
      setAndroidStatus: noop,
      hydratedSessionLruRef: { current: [] },
      deletedSessionIdsRef: { current: new Set<string>() },
      setGatewayBaseUrl: noop,
    } as unknown as GatewaySwitchResetDeps;

    resetStateForGatewaySwitch(deps, 'https://gateway-b.example');
    expect(catalogSourceBaseUrlRef.current).toBeNull();
  });

  it('SettingsModelConfigSubView guards post-save selectedModelId against live refreshBootstrap result', async () => {
    const modelB = makeModel('anthropic/claude-sonnet-4', 'anthropic');
    const setSpy = vi.fn();

    expect(applyPostBootstrapModelSelection({ ok: false, models: [modelB] }, 'anthropic/claude-sonnet-4', setSpy)).toBe(false);
    expect(applyPostBootstrapModelSelection(undefined, 'anthropic/claude-sonnet-4', setSpy)).toBe(false);
    expect(applyPostBootstrapModelSelection({ ok: true, models: [] }, 'anthropic/claude-sonnet-4', setSpy)).toBe(false);
    expect(applyPostBootstrapModelSelection({ ok: true, models: [modelB] }, 'stale-model', setSpy)).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
    expect(applyPostBootstrapModelSelection({ ok: true, models: [modelB] }, 'anthropic/claude-sonnet-4', setSpy)).toBe(true);
    expect(setSpy).toHaveBeenCalledWith('anthropic/claude-sonnet-4');

    // Exercise SettingsModelConfigSubView.handleSelectProfile -> syncAfterSettingsSave end-to-end
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(initial: T | (() => T)) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
          return [states[i] as T, (next: T | ((p: T) => T)) => {
            states[i] = typeof next === 'function' ? (next as (p: T) => T)(states[i] as T) : next;
          }] as const;
        },
        useRef: <T,>(initial: T) => {
          const i = refIdx++;
          if (!refs[i]) refs[i] = { current: initial };
          return refs[i] as { current: T };
        },
        useMemo: <T,>(fn: () => T) => fn(),
        useEffect: () => {},
      };
    });

    const { SettingsModelConfigSubView } = await import('../src/components/SettingsModelConfigSubView');
    const { ModelProviderProfileBar } = await import('../src/components/ModelProviderProfileBar');

    type ElementNode = ReactElement<{ onSelectProfile?: (id: string) => void; children?: unknown }>;
    const findProfileBar = (node: unknown): ElementNode | null => {
      if (!node) return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = findProfileBar(child);
          if (found) return found;
        }
        return null;
      }
      if (typeof node === 'object' && 'type' in node && 'props' in node) {
        const el = node as ElementNode;
        if (el.type === ModelProviderProfileBar) return el;
        return findProfileBar(el.props.children);
      }
      return null;
    };

    const profiles: ModelProviderProfile[] = [
      {
        id: 'p-a', name: 'OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com/v1',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: 'openai/gpt-5.4',
      },
      {
        id: 'p-b', name: 'Anthropic', presetId: 'anthropic', baseUrl: 'https://api.anthropic.com',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: 'claude-stale',
      },
    ];

    const runProfileSelect = async (refreshResult: unknown) => {
      states.length = 0;
      refs.length = 0;
      stateIdx = 0;
      refIdx = 0;
      const setSelectedModelId = vi.fn();
      const refreshBootstrap = vi.fn().mockResolvedValue(refreshResult);
      const store = {
        models: [makeModel('openai/gpt-5.4', 'openai')],
        selectedModelId: 'openai/gpt-5.4',
        setSelectedModelId,
        updateSettings: vi.fn().mockResolvedValue(true),
        refreshBootstrap,
        settings: {
          startInstruction: '', defaultModelId: 'openai/gpt-5.4', defaultHarnessMode: 'auto',
          defaultExecutionPlane: 'auto', upstreamBaseUrl: 'https://api.openai.com/v1',
          upstreamApiKey: '', sidebarPages: ['chat'],
          modelProfiles: profiles, activeModelProfileId: 'p-a',
        },
      } as unknown as OsmatProductStore;

      const tree = SettingsModelConfigSubView({
        store,
        settingsOpen: true,
        isEn: true,
        baseId: 'test',
        busy: false,
        busyRef: { current: false },
        setBusy: vi.fn(),
        pushUniqueToast: vi.fn(),
        onBack: vi.fn(),
      });
      const bar = findProfileBar(tree);
      expect(bar).not.toBeNull();
      bar?.props.onSelectProfile?.('p-b');
      await vi.waitFor(() => { expect(refreshBootstrap).toHaveBeenCalledTimes(1); });
      return setSelectedModelId;
    };

    expect(await runProfileSelect({ ok: false, models: [] })).not.toHaveBeenCalled();
    expect(await runProfileSelect({ ok: true, models: [] })).not.toHaveBeenCalled();
    expect(await runProfileSelect({ ok: true, models: [modelB] })).not.toHaveBeenCalled();
    expect(await runProfileSelect({
      ok: true,
      models: [makeModel('claude-stale', 'anthropic')],
    })).toHaveBeenCalledWith('claude-stale');
  });
});
