/**
 * Behavioral regression tests for deferred remote handoff draft clearing:
 * ComposerDelegateFolderModal -> delegateOsmatToRunner -> launchWorkspaceSession -> clearSubmittedComposerText.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ComposerDelegateFolderModal } from '../src/components/ComposerAuxiliaryBars';
import { clearSubmittedComposerText } from '../src/lib/composerSubmitPreflight';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number) { return Array.from(this.map.keys())[i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner_1',
    deviceName: 'Workstation',
    online: true,
    hostGeneration: 'gen_1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    codexGoal: true,
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['/work/repo'],
    workspaceLabels: { '/work/repo': 'repo' },
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

function makeSession(sessionId: string, entries: PersistentChatSession['entries'] = []): PersistentChatSession {
  const now = '2026-12-26T08:00:00.000Z';
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: 'openai/codex-fast',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries,
    todos: [],
  };
}

function mountAgentHubActions(runner: RemoteRunnerInfo): {
  actions: ReturnType<typeof useAgentHubActions>;
  onToast: ReturnType<typeof vi.fn>;
  timers: ReturnType<typeof createTimerBag>;
} {
  const onToast = vi.fn();
  const timers = createTimerBag();
  const params: UseAgentHubActionsParams = {
    runners: [runner],
    sessionsRef: { current: [] },
    navigationEpochRef: { current: 0 },
    activeSession: null,
    activeRunner: null,
    canonicalItems: [],
    optimisticPrompts: [],
    setOptimisticPrompts: vi.fn(),
    setSessions: vi.fn(),
    setActiveTarget: vi.fn(),
    setControlPhase: vi.fn(),
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef: { current: createIdempotencyGuard() },
    timersRef: { current: timers },
    onToastRef: { current: onToast },
  };
  let actions!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    actions = useAgentHubActions(params);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, onToast, timers };
}

function extractOnSelected(node: ReactNode): (sel: { workspacePath: string; label: string }) => void {
  if (!isValidElement(node)) throw new Error('Expected Suspense element');
  const child = (node as ReactElement<{ children?: ReactNode }>).props.children;
  if (!isValidElement(child)) throw new Error('Expected AgentHubRemoteFolderModal element');
  const onSelected = (child as ReactElement<{ onSelected?: (sel: { workspacePath: string; label: string }) => void }>).props.onSelected;
  if (typeof onSelected !== 'function') throw new Error('Expected onSelected handler');
  return onSelected;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Remote handoff deferred draft clearing', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalSessionStorage = globalThis.sessionStorage;
  let storage: MemoryStorage;
  let activeTimers: ReturnType<typeof createTimerBag>[] = [];

  beforeEach(() => {
    storage = new MemoryStorage();
    Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: {
          origin: 'http://127.0.0.1:4390',
          hostname: '127.0.0.1',
          port: '4390',
          protocol: 'http:',
          pathname: '/',
          search: '',
          href: 'http://127.0.0.1:4390/',
        },
        sessionStorage: storage,
        localStorage: storage,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      configurable: true,
      writable: true,
    });
    activeTimers = [];
  });

  afterEach(() => {
    for (const timers of activeTimers) timers.clearAll();
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'sessionStorage', { value: originalSessionStorage, configurable: true, writable: true });
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it('preserves draft when delegateOsmatToRunner launch fails', async () => {
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ error: 'workspace_not_allowed', message: 'Workspace not allowed' }, 403),
    ) as unknown as typeof fetch;

    const runner = makeRunner();
    const { actions, timers } = mountAgentHubActions(runner);
    activeTimers.push(timers);

    const scopeKey = 'local:sess-1';
    const initialDraft = 'finish the migration script';
    writeSessionDraft(scopeKey, initialDraft);
    const composerTextRef = { current: initialDraft };
    const draftScopeKeyRef = { current: scopeKey };
    const setComposerText = vi.fn();
    const resetIme = vi.fn();

    const modalEl = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: actions.delegateOsmatToRunner } as unknown as AgentHubGlobalStore,
      delegateRunner: runner,
      store: { activeSession: makeSession('sess-1'), pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: initialDraft,
      onClearDraft: (submittedDraft) => clearSubmittedComposerText({
        submittedScopeKey: scopeKey,
        submittedDraft,
        currentScopeKey: draftScopeKeyRef.current,
        composerTextRef,
        setComposerText,
        resetIme,
      }),
      onClose: vi.fn(),
    });

    const onSelected = extractOnSelected(modalEl);
    onSelected({ workspacePath: '/work/repo', label: 'repo' });

    // Must not clear synchronously before dispatch settles.
    expect(composerTextRef.current).toBe(initialDraft);
    expect(readSessionDraft(scopeKey)).toBe(initialDraft);
    expect(setComposerText).not.toHaveBeenCalled();

    await flushMicrotasks();

    // Launch failed: draft remains intact everywhere.
    expect(composerTextRef.current).toBe(initialDraft);
    expect(readSessionDraft(scopeKey)).toBe(initialDraft);
    expect(setComposerText).not.toHaveBeenCalled();
    expect(resetIme).not.toHaveBeenCalled();

    // Also verify pre-dispatch failure (missing hostGeneration) preserves draft.
    const noGenRunner = makeRunner({ hostGeneration: undefined });
    const noGenModal = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: actions.delegateOsmatToRunner } as unknown as AgentHubGlobalStore,
      delegateRunner: noGenRunner,
      store: { activeSession: makeSession('sess-1'), pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: initialDraft,
      onClearDraft: (submittedDraft) => clearSubmittedComposerText({
        submittedScopeKey: scopeKey,
        submittedDraft,
        currentScopeKey: draftScopeKeyRef.current,
        composerTextRef,
        setComposerText,
        resetIme,
      }),
      onClose: vi.fn(),
    });
    extractOnSelected(noGenModal)({ workspacePath: '/work/repo', label: 'repo' });
    await flushMicrotasks();

    expect(composerTextRef.current).toBe(initialDraft);
    expect(readSessionDraft(scopeKey)).toBe(initialDraft);
    expect(setComposerText).not.toHaveBeenCalled();
    expect(resetIme).not.toHaveBeenCalled();
  });

  it('clears draft (including surrounding whitespace) only after dispatch acceptance', async () => {
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    ) as unknown as typeof fetch;

    const runner = makeRunner();
    const { actions, timers } = mountAgentHubActions(runner);
    activeTimers.push(timers);

    const scopeKey = 'local:sess-1';
    const untrimmedDraft = '  investigate flaky test  ';
    writeSessionDraft(scopeKey, untrimmedDraft);
    const composerTextRef = { current: untrimmedDraft };
    const draftScopeKeyRef = { current: scopeKey };
    const setComposerText = vi.fn();
    const resetIme = vi.fn();

    const modalEl = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: actions.delegateOsmatToRunner } as unknown as AgentHubGlobalStore,
      delegateRunner: runner,
      store: { activeSession: makeSession('sess-1'), pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: untrimmedDraft,
      onClearDraft: (submittedDraft) => clearSubmittedComposerText({
        submittedScopeKey: scopeKey,
        submittedDraft,
        currentScopeKey: draftScopeKeyRef.current,
        composerTextRef,
        setComposerText,
        resetIme,
      }),
      onClose: vi.fn(),
    });

    extractOnSelected(modalEl)({ workspacePath: '/work/repo', label: 'repo' });
    await flushMicrotasks();

    // Still in flight: draft must remain intact.
    expect(resolveFetch).toBeTypeOf('function');
    expect(composerTextRef.current).toBe(untrimmedDraft);
    expect(readSessionDraft(scopeKey)).toBe(untrimmedDraft);
    expect(setComposerText).not.toHaveBeenCalled();

    resolveFetch!(makeJsonResponse({ ok: true, commandId: 'cmd_1' }, 200));
    await flushMicrotasks();

    expect(composerTextRef.current).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(setComposerText).toHaveBeenCalledTimes(1);
    expect(setComposerText).toHaveBeenCalledWith('');
    expect(resetIme).toHaveBeenCalledTimes(1);
  });

  it('preserves newly typed text when user edits draft while handoff is in flight', async () => {
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    ) as unknown as typeof fetch;

    const runner = makeRunner();
    const { actions, timers } = mountAgentHubActions(runner);
    activeTimers.push(timers);

    const scopeKey = 'local:sess-1';
    const submittedText = 'initial handoff task';
    const editedText = 'initial handoff task + additional notes';
    writeSessionDraft(scopeKey, submittedText);
    const composerTextRef = { current: submittedText };
    const draftScopeKeyRef = { current: scopeKey };
    const setComposerText = vi.fn();
    const resetIme = vi.fn();

    const modalEl = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: actions.delegateOsmatToRunner } as unknown as AgentHubGlobalStore,
      delegateRunner: runner,
      store: { activeSession: makeSession('sess-1'), pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: submittedText,
      onClearDraft: (submittedDraft) => clearSubmittedComposerText({
        submittedScopeKey: scopeKey,
        submittedDraft,
        currentScopeKey: draftScopeKeyRef.current,
        composerTextRef,
        setComposerText,
        resetIme,
      }),
      onClose: vi.fn(),
    });

    extractOnSelected(modalEl)({ workspacePath: '/work/repo', label: 'repo' });
    await flushMicrotasks();

    // User edits draft before launch acceptance arrives.
    composerTextRef.current = editedText;
    writeSessionDraft(scopeKey, editedText);

    resolveFetch!(makeJsonResponse({ ok: true, commandId: 'cmd_2' }, 200));
    await flushMicrotasks();

    expect(composerTextRef.current).toBe(editedText);
    expect(readSessionDraft(scopeKey)).toBe(editedText);
    expect(setComposerText).not.toHaveBeenCalled();
    expect(resetIme).not.toHaveBeenCalled();
  });

  it('clears only the submitted session scope when user switches sessions while handoff is in flight', async () => {
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    ) as unknown as typeof fetch;

    const runner = makeRunner();
    const { actions, timers } = mountAgentHubActions(runner);
    activeTimers.push(timers);

    const submittedScopeKey = 'local:sess-1';
    const nextScopeKey = 'local:sess-2';
    const submittedText = 'handoff from session 1';
    const session2Draft = 'active draft in session 2';
    writeSessionDraft(submittedScopeKey, submittedText);
    const composerTextRef = { current: submittedText };
    const draftScopeKeyRef = { current: submittedScopeKey };
    const setComposerText = vi.fn();
    const resetIme = vi.fn();

    const modalEl = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: actions.delegateOsmatToRunner } as unknown as AgentHubGlobalStore,
      delegateRunner: runner,
      store: { activeSession: makeSession('sess-1'), pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: submittedText,
      onClearDraft: (submittedDraft) => clearSubmittedComposerText({
        submittedScopeKey,
        submittedDraft,
        currentScopeKey: draftScopeKeyRef.current,
        composerTextRef,
        setComposerText,
        resetIme,
      }),
      onClose: vi.fn(),
    });

    extractOnSelected(modalEl)({ workspacePath: '/work/repo', label: 'repo' });
    await flushMicrotasks();

    // User switches to session 2 before launch acceptance arrives.
    draftScopeKeyRef.current = nextScopeKey;
    composerTextRef.current = session2Draft;
    writeSessionDraft(nextScopeKey, session2Draft);

    resolveFetch!(makeJsonResponse({ ok: true, commandId: 'cmd_3' }, 200));
    await flushMicrotasks();

    // Submitted scope is cleared; active session 2 draft and live input stay untouched.
    expect(readSessionDraft(submittedScopeKey)).toBe('');
    expect(readSessionDraft(nextScopeKey)).toBe(session2Draft);
    expect(composerTextRef.current).toBe(session2Draft);
    expect(setComposerText).not.toHaveBeenCalled();
    expect(resetIme).not.toHaveBeenCalled();
  });

  it('omits onPromptDispatched for context-only handoffs and preserves text typed later', async () => {
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    ) as unknown as typeof fetch;

    const runner = makeRunner();
    const { actions, timers } = mountAgentHubActions(runner);
    activeTimers.push(timers);

    const delegateSpy = vi.fn(actions.delegateOsmatToRunner);
    const scopeKey = 'local:sess-1';
    const composerTextRef = { current: '' };
    const draftScopeKeyRef = { current: scopeKey };
    const setComposerText = vi.fn();
    const resetIme = vi.fn();
    const onClearDraft = vi.fn((submittedDraft: string) => clearSubmittedComposerText({
      submittedScopeKey: scopeKey,
      submittedDraft,
      currentScopeKey: draftScopeKeyRef.current,
      composerTextRef,
      setComposerText,
      resetIme,
    }));

    const sessionWithContext = makeSession('sess-1', [
      { id: 'e1', kind: 'user', content: 'Please check the build script', timestamp: '2026-12-26T08:00:00.000Z' },
      { id: 'e2', kind: 'assistant', content: 'I found the issue in package.json', timestamp: '2026-12-26T08:00:05.000Z' },
    ]);

    const modalEl = ComposerDelegateFolderModal({
      agentHub: { delegateOsmatToRunner: delegateSpy } as unknown as AgentHubGlobalStore,
      delegateRunner: runner,
      store: { activeSession: sessionWithContext, pushToast: vi.fn() } as unknown as OsmatProductStore,
      composerText: '   ',
      onClearDraft,
      onClose: vi.fn(),
    });

    extractOnSelected(modalEl)({ workspacePath: '/work/repo', label: 'repo' });
    await flushMicrotasks();

    expect(delegateSpy).toHaveBeenCalledTimes(1);
    expect(delegateSpy.mock.calls[0]?.[4]).toBeUndefined();

    // User types new text while context-only handoff is in flight.
    const newlyTyped = 'start writing a new prompt';
    composerTextRef.current = newlyTyped;
    writeSessionDraft(scopeKey, newlyTyped);

    resolveFetch!(makeJsonResponse({ ok: true, commandId: 'cmd_4' }, 200));
    await flushMicrotasks();

    expect(onClearDraft).not.toHaveBeenCalled();
    expect(composerTextRef.current).toBe(newlyTyped);
    expect(readSessionDraft(scopeKey)).toBe(newlyTyped);
    expect(setComposerText).not.toHaveBeenCalled();
    expect(resetIme).not.toHaveBeenCalled();
  });
});
