/**
 * Behavioral tests for synchronous dictation draft persistence and lifecycle rescue:
 * - Scope-change rescue (draftScopeKey switch while listening/processing)
 * - Unmount rescue (e.g. AgentHubComposerDock remount via key)
 * - Same-scope rescue (stageVisible=false when opening settings)
 * - Explicit cancel discard (close button, Escape key, overlay back handler)
 * - Single-commit guard against late final events after rescue
 * - Synchronous writeSessionDraft under fake timers in OsmatRemoteComposer & AgentHubComposer
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runHarness<T>(h: HookHarness, render: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  let result: T;
  try {
    result = render();
  } finally {
    activeHarness = null;
  }
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  }
  return result;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff?.cleanup?.();
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, getSnapshot: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(_sub, getSnapshot);
      h.cursor++;
      return getSnapshot();
    },
    useContext<T>(ctx: React.Context<T>) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      h.cursor++;
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

const startDictationMock = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/dictation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/dictation')>();
  return {
    ...actual,
    startDictation: startDictationMock,
  };
});

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { useComposerVoice } from '../src/components/ComposerToolbar';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { consumeTopOverlayBack } from '../src/components/Primitives';
import { MESSAGES } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { OsmatProductStore } from '../src/types/product';
import {
  invalidateSessionDraftMirror,
  readSessionDraft,
  resetComposerDraftScope,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function makeFakeTextarea(value = '', selectionStart = value.length, selectionEnd = selectionStart): HTMLTextAreaElement {
  return {
    value,
    selectionStart,
    selectionEnd,
    scrollHeight: 40,
    style: { height: '', overflowY: '' },
    focus: vi.fn(),
    blur: vi.fn(),
    setSelectionRange: vi.fn(),
  } as unknown as HTMLTextAreaElement;
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => { store.set(key, value); });
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem,
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() { return store.size; },
  };
}

function installFakeBrowserEnv() {
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const add = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    let set = map.get(type);
    if (!set) { set = new Set(); map.set(type, set); }
    set.add(fn);
  };
  const remove = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    map.get(type)?.delete(fn);
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: (type: string, fn: (e: unknown) => void) => add(docListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(docListeners, type, fn),
  });
  vi.stubGlobal('window', {
    localStorage,
    sessionStorage,
    addEventListener: (type: string, fn: (e: unknown) => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(winListeners, type, fn),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
  });
  vi.stubGlobal('navigator', { languages: ['zh-CN'] });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
  return {
    localStorage,
    dispatchDocumentKeydown(event: Record<string, unknown>) {
      for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(event);
    },
  };
}

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: { sessionId: 'sess_a', workspacePath: '', workspaceLabel: '' } as OsmatProductStore['activeSession'],
    sessions: [],
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
    workspaces: [],
    selectedModelId: 'openai/codex-fast',
    selectedAgentId: 'osmat',
    selectedWorkspacePath: '',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    effortLevel: 'medium',
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows', workspaceRoot: '' },
    quotes: [],
    attachedImages: [],
    streamingRun: null,
    queuedPrompt: null,
    queuedPrompts: [],
    pendingApproval: null,
    skills: [],
    checkpoints: [],
    settings: DEFAULT_PRODUCT_SETTINGS,
    setComposerText: vi.fn((next: string) => setComposerTextValue(next)),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    enqueuePrompt: vi.fn(),
    steerActiveRun: vi.fn(async () => {}),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '', entries: [] })),
    listWorkspaceTree: vi.fn(async () => []),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  activeHarness = null;
  startDictationMock.mockReset();
  setComposerTextValue('');
  resetComposerDraftScope();
  invalidateSessionDraftMirror();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useComposerVoice lifecycle rescue & explicit cancel semantics', () => {
  it('rescues preview to origin draftScopeKey on scope change without touching the new scope or clobbering newer edits', () => {
    installFakeBrowserEnv();
    const textarea = makeFakeTextarea('hello old world', 6, 9);
    const textareaRef = { current: textarea };
    const onChange = vi.fn();
    const onInsert = vi.fn();
    const cancelSpy = vi.fn();
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: cancelSpy };
    });

    // Case 1: stored draft matches snapshot -> selection replacement preserved
    writeSessionDraft('local:sess_1', 'hello old world');
    let scope: string | null = 'scope:1';
    let draftScopeKey = 'local:sess_1';
    const h = createHarness();
    const render = () => useComposerVoice(scope, textareaRef, 'en', onChange, vi.fn(), undefined, onInsert, draftScopeKey);

    let voice = runHarness(h, render);
    const micBtn = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.en.dictation.start)!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: 'new' });
    voice = runHarness(h, render);
    expect(voice.active).toBe(true);

    // Switch to another session scope while listening with preview
    textarea.value = 'other session draft';
    scope = 'scope:2';
    draftScopeKey = 'local:sess_2';
    runHarness(h, render);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(readSessionDraft('local:sess_1')).toBe('hello new world');
    expect(readSessionDraft('local:sess_2')).toBe('');
    expect(textarea.value).toBe('other session draft');
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();

    // Case 2: newer stored edit exists before scope change -> appends instead of clobbering
    textarea.value = 'base';
    Object.defineProperty(textarea, 'selectionStart', { value: 0, configurable: true });
    Object.defineProperty(textarea, 'selectionEnd', { value: 4, configurable: true });
    voice = runHarness(h, render);
    const micBtn2 = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.en.dictation.start)!;
    (micBtn2.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: 'spoken' });
    // Newer user edit persisted for local:sess_2 after dictation started
    writeSessionDraft('local:sess_2', 'base edited');
    // Switch to local:sess_3 while processing
    const finishBtn = findElement(runHarness(h, render).controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.en.dictation.finish)!;
    (finishBtn.props.onClick as () => void)();
    scope = 'scope:3';
    draftScopeKey = 'local:sess_3';
    runHarness(h, render);

    expect(readSessionDraft('local:sess_2')).toBe('base edited spoken');
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    unmountHarness(h);
  });

  it('rescues preview on unmount using pre-dictation snapshot fallback without calling onInsert or onChange', () => {
    installFakeBrowserEnv();
    const textarea = makeFakeTextarea('未落盘草稿');
    const textareaRef = { current: textarea };
    const onChange = vi.fn();
    const onInsert = vi.fn();
    const cancelSpy = vi.fn();
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: cancelSpy };
    });

    const h = createHarness();
    const render = () => useComposerVoice('remote:1', textareaRef, 'zh', onChange, vi.fn(), undefined, onInsert, 'remote:dev_1:hub_1');
    const voice = runHarness(h, render);
    const micBtn = findElement(voice.controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: '补充内容' });
    runHarness(h, render);

    // Storage is still empty (e.g. before 180ms debounce fired); unmount simulates key-remount on session switch
    expect(readSessionDraft('remote:dev_1:hub_1')).toBe('');
    unmountHarness(h);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(readSessionDraft('remote:dev_1:hub_1')).toBe('未落盘草稿补充内容');
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
  });

  it('rescues preview into composer state and localStorage when scope nulls on same draftScopeKey (stageVisible=false)', () => {
    installFakeBrowserEnv();
    const textarea = makeFakeTextarea('当前草稿');
    const textareaRef = { current: textarea };
    const onChange = vi.fn();
    const onInsert = vi.fn((value: string) => { textarea.value = value; });
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: vi.fn() };
    });

    let scope: string | null = 'scope:visible';
    const h = createHarness();
    const render = () => useComposerVoice(scope, textareaRef, 'zh', onChange, vi.fn(), undefined, onInsert, 'local:sess_settings');
    const voice = runHarness(h, render);
    const micBtn = findElement(voice.controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: '设置前的话' });
    runHarness(h, render);

    // Opening settings sets stageVisible=false -> scope becomes null, draftScopeKey stays the same
    scope = null;
    runHarness(h, render);

    expect(onInsert).toHaveBeenCalledExactlyOnceWith('当前草稿设置前的话', 9);
    expect(readSessionDraft('local:sess_settings')).toBe('当前草稿设置前的话');
    unmountHarness(h);
  });

  it('discards preview without modifying draft or localStorage on explicit cancel (button, Escape, overlay back)', () => {
    const env = installFakeBrowserEnv();
    const textarea = makeFakeTextarea('原始草稿');
    const textareaRef = { current: textarea };
    const onChange = vi.fn();
    const onInsert = vi.fn();
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: vi.fn() };
    });

    const h = createHarness();
    const render = () => useComposerVoice('local:cancel', textareaRef, 'zh', onChange, vi.fn(), undefined, onInsert, 'local:cancel');

    const startWithPreview = () => {
      const v = runHarness(h, render);
      const micBtn = findElement(v.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
      (micBtn.props.onClick as () => void)();
      notify({ phase: 'listening' });
      notify({ phase: 'partial', text: '要丢弃的内容' });
      return runHarness(h, render);
    };

    // 1. Close button
    const v1 = startWithPreview();
    const cancelBtn = findElement(v1.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.cancel)!;
    (cancelBtn.props.onClick as () => void)();
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    expect(env.localStorage.setItem).not.toHaveBeenCalled();

    // 2. Escape key
    startWithPreview();
    env.dispatchDocumentKeydown({ key: 'Escape', isComposing: false, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    expect(env.localStorage.setItem).not.toHaveBeenCalled();

    // 3. Overlay back handler
    startWithPreview();
    expect(consumeTopOverlayBack()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    expect(env.localStorage.setItem).not.toHaveBeenCalled();
    expect(readSessionDraft('local:cancel')).toBe('');
    unmountHarness(h);
  });

  it('prevents duplicate insertion when a late final event fires during or after lifecycle rescue', () => {
    installFakeBrowserEnv();
    const textarea = makeFakeTextarea('hello');
    const textareaRef = { current: textarea };
    const onInsert = vi.fn((value: string) => { textarea.value = value; });
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return {
        stop: vi.fn(),
        cancel: vi.fn(() => {
          // Simulate a recognizer synchronously emitting a late final inside cancel()
          cb({ phase: 'final', text: 'world' });
        }),
      };
    });

    let scope: string | null = 'scope:1';
    const h = createHarness();
    const render = () => useComposerVoice(scope, textareaRef, 'en', vi.fn(), vi.fn(), undefined, onInsert, 'local:dedup');
    const v = runHarness(h, render);
    const micBtn = findElement(v.controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: 'world' });
    runHarness(h, render);

    // Same-scope lifecycle rescue triggers cancel() which synchronously fires late final
    scope = null;
    runHarness(h, render);
    // Asynchronous late final after cleanup also ignored
    notify({ phase: 'final', text: 'world' });

    expect(onInsert).toHaveBeenCalledExactlyOnceWith('hello world', 11);
    expect(readSessionDraft('local:dedup')).toBe('hello world');
    unmountHarness(h);
  });
});

describe('Dual-track synchronous persistence under fake timers (OsmatRemoteComposer & AgentHubComposer)', () => {
  it('persists final dictation synchronously before the 180ms debounce timer in OsmatRemoteComposer and rescues on stageVisible=false', () => {
    vi.useFakeTimers();
    installFakeBrowserEnv();
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const store = makeStubStore();
    const textarea = makeFakeTextarea('前缀');
    const h = createHarness();
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: vi.fn() };
    });

    const renderOrc = (stageVisible: boolean) => runHarness(h, () => {
      const tree = RawOrc({ store, isMobile: false, stageVisible });
      const ta = findElement(tree, (el) => el.type === 'textarea');
      const refObj = ta?.props.ref as { current: HTMLTextAreaElement | null } | undefined;
      if (refObj) refObj.current = textarea;
      return tree;
    });

    let tree = renderOrc(true);
    const toolbar = findElement(tree, (el) => Boolean(el.props?.voice))!;
    const micBtn = findElement((toolbar.props.voice as { controls: ReactNode }).controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'final', text: '离线听写' });

    // Must be persisted synchronously in localStorage BEFORE any 180ms timer fires
    expect(readSessionDraft('local:sess_a')).toBe('前缀离线听写');

    // Now test stageVisible=false rescue in OsmatRemoteComposer
    textarea.value = '前缀离线听写';
    Object.defineProperty(textarea, 'selectionStart', { value: textarea.value.length, configurable: true });
    Object.defineProperty(textarea, 'selectionEnd', { value: textarea.value.length, configurable: true });
    tree = renderOrc(true);
    const toolbar2 = findElement(tree, (el) => Boolean(el.props?.voice))!;
    const micBtn2 = findElement((toolbar2.props.voice as { controls: ReactNode }).controls, (el) => el.type === 'button')!;
    (micBtn2.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: '再说一句' });
    renderOrc(true);
    renderOrc(false);

    expect(readSessionDraft('local:sess_a')).toBe('前缀离线听写再说一句');
    unmountHarness(h);
  });

  it('persists final dictation synchronously before the 180ms debounce timer in AgentHubComposer and rescues on unmount', () => {
    vi.useFakeTimers();
    installFakeBrowserEnv();
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_sync', runnerId: 'dev_1', title: 'Sync', agent: 'codex',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    const draftScopeKey = 'remote:dev_1:hub_sync';
    const textarea = makeFakeTextarea('远端草稿');
    const onPromptDraftChange = vi.fn((next: string) => { textarea.value = next; });
    const h = createHarness();
    let notify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, cb: (ev: { phase: string; text?: string }) => void) => {
      notify = cb;
      return { stop: vi.fn(), cancel: vi.fn() };
    });

    const renderAh = (stageVisible: boolean) => runHarness(h, () => {
      const tree = RawAh({
        session, runnerLabel: 'pc', isMobile: false, isEn: false, stageVisible,
        isRemoteRunning: false, cmdBusy: false, browserOnline: true,
        promptDraft: textarea.value, draftScopeKey, queuedPrompt: '', attachments: [],
        setAttachments: vi.fn(), onPromptDraftChange,
        onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
      });
      const ta = findElement(tree, (el) => el.type === 'textarea');
      const refObj = ta?.props.ref as { current: HTMLTextAreaElement | null } | undefined;
      if (refObj) refObj.current = textarea;
      return tree;
    });

    let tree = renderAh(true);
    const toolbar = findElement(tree, (el) => Boolean(el.props?.voice))!;
    const micBtn = findElement((toolbar.props.voice as { controls: ReactNode }).controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'final', text: '同步落盘' });

    // Persisted synchronously BEFORE any 180ms timer fires
    expect(readSessionDraft(draftScopeKey)).toBe('远端草稿同步落盘');

    // Now test unmount rescue (simulating AgentHubComposerDock key remount on session switch)
    Object.defineProperty(textarea, 'selectionStart', { value: textarea.value.length, configurable: true });
    Object.defineProperty(textarea, 'selectionEnd', { value: textarea.value.length, configurable: true });
    tree = renderAh(true);
    const toolbar2 = findElement(tree, (el) => Boolean(el.props?.voice))!;
    const micBtn2 = findElement((toolbar2.props.voice as { controls: ReactNode }).controls, (el) => el.type === 'button')!;
    (micBtn2.props.onClick as () => void)();
    notify({ phase: 'listening' });
    notify({ phase: 'partial', text: '切换前抢救' });
    renderAh(true);

    onPromptDraftChange.mockClear();
    unmountHarness(h);

    expect(readSessionDraft(draftScopeKey)).toBe('远端草稿同步落盘切换前抢救');
    expect(onPromptDraftChange).not.toHaveBeenCalled();
  });
});
