import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { submitRemoteWorkspaceLaunch } from '../src/lib/composerSubmitPreflight';
import { createTimerBag } from '../src/state/ephemeralStores';
import { clearScopedItemsInRecord, resolveAttachmentScopeKey } from '../src/state/productSessionTree';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import type { ComposerImageAttachment, QuotedSnippet } from '../src/types/product';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

function makeImage(id: string, name: string, sizeBytes: number, dataBase64: string): ComposerImageAttachment {
  return { id, name, mediaType: 'image/png', dataBase64, sizeBytes };
}

function makeQuote(id = 'q1', text = 'quoted snippet'): QuotedSnippet {
  return { id, label: 'note', text };
}

function makeRunner(overrides?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    deviceName: 'Workstation',
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['ws-demo-1'],
    workspaceLabels: { 'ws-demo-1': '/repo/demo' },
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installMemoryBrowserEnv(): void {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', protocol: 'http:', pathname: '/', search: '', href: 'http://127.0.0.1:4390/' },
    localStorage,
  });
  vi.stubGlobal('localStorage', localStorage);
}

function setupRemoteWelcomeLaunch(runner: RemoteRunnerInfo, initialQuotes: QuotedSnippet[] = [makeQuote('q1')]) {
  installMemoryBrowserEnv();
  const navigationEpochRef = { current: 0 };
  const connectionEpochRef = { current: 1 };
  const onToast = vi.fn();
  const onOpenRemoteSession = vi.fn();
  const selectRemoteSession = vi.fn();
  const activeSessionIdRef = { current: '' };
  let quotesByScope: Record<string, QuotedSnippet[]> = initialQuotes.length > 0
    ? { [resolveAttachmentScopeKey('')]: [...initialQuotes] }
    : {};
  const attachedImages = [makeImage('img1', 'a.png', 128, 'AQID'), makeImage('img2', 'b.png', 256, 'BAUG')];
  let imagesByScope: Record<string, ComposerImageAttachment[]> = {
    [resolveAttachmentScopeKey('')]: [...attachedImages],
  };
  const addScopedQuote = (quote: QuotedSnippet, scopeSessionId = activeSessionIdRef.current) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId);
    quotesByScope = { ...quotesByScope, [scope]: [...(quotesByScope[scope] ?? []), quote] };
  };
  const addScopedImage = (image: ComposerImageAttachment, scopeSessionId = activeSessionIdRef.current) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId);
    imagesByScope = { ...imagesByScope, [scope]: [...(imagesByScope[scope] ?? []), image] };
  };
  const clearQuotes = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    quotesByScope = clearScopedItemsInRecord(quotesByScope, scope, onlyIds);
  });
  const clearImageAttachments = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    imagesByScope = clearScopedItemsInRecord(imagesByScope, scope, onlyIds);
  });
  const removeImageAttachment = vi.fn();
  const setComposerText = vi.fn();
  let optimisticPrompts: OptimisticRemotePrompt[] = [];
  const setOptimisticPrompts = vi.fn((update: OptimisticRemotePrompt[] | ((prev: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[])) => {
    optimisticPrompts = typeof update === 'function' ? update(optimisticPrompts) : update;
  });
  const params: UseAgentHubActionsParams = {
    runners: [runner], sessionsRef: { current: [] }, navigationEpochRef, connectionEpochRef, activeSession: null, activeRunner: null,
    canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts, setSessions: vi.fn(),
    setActiveTarget: vi.fn(), setControlPhase: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() },
    onToastRef: { current: onToast },
  };
  let launchWorkspaceSession!: ReturnType<typeof useAgentHubActions>['launchWorkspaceSession'];
  renderToStaticMarkup(createElement(function Harness() {
    launchWorkspaceSession = useAgentHubActions(params).launchWorkspaceSession;
    return null;
  }));
  const composerTextRef = { current: 'launch remote task' };
  const draftScopeKeyRef = { current: 'local:welcome' };
  writeSessionDraft('local:welcome', 'launch remote task');
  const store = {
    get quotes() { return quotesByScope[resolveAttachmentScopeKey(activeSessionIdRef.current)] ?? []; },
    pushToast: onToast,
    setComposerText,
    clearQuotes,
    clearImageAttachments,
    removeImageAttachment,
  };
  const submit = () => submitRemoteWorkspaceLaunch({
    activeRemoteLaunch: { runnerId: runner.id, workspacePath: 'ws-demo-1', label: 'Project' },
    activeRemoteAgentId: 'codex',
    agentHub: { configured: true, runners: [runner], launchWorkspaceSession, selectRemoteSession } as never,
    desktop: false, isEn: false,
    store,
    composerText: 'launch remote task', composerTextRef, draftScopeKey: 'local:welcome', draftScopeKeyRef,
    attachedImages, remoteModelId: '', effectiveRemoteEffort: '', remotePermissionMode: 'auto',
    launchingRemoteRef: { current: false }, setLaunchingRemote: vi.fn(), setOpenMenu: vi.fn(), onOpenRemoteSession,
  });
  return {
    submit, navigationEpochRef, connectionEpochRef, draftScopeKeyRef, activeSessionIdRef,
    getQuotesByScope: () => quotesByScope, getImagesByScope: () => imagesByScope,
    getOptimisticPrompts: () => optimisticPrompts,
    addScopedQuote, addScopedImage, onOpenRemoteSession, selectRemoteSession, composerTextRef,
    clearQuotes, clearImageAttachments, removeImageAttachment, setComposerText, onToast,
  };
}

describe('Remote Welcome launch cleanup & stale connection draft protection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears only submitted Welcome quote and image IDs while preserving items added in the same scope before acceptance', async () => {
    for (const connectInitialPrompt of [false, true]) {
      let resolveConnect!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
        if (body.command?.action === 'connect') {
          return new Promise<Response>((resolve) => { resolveConnect = resolve; });
        }
        return Promise.resolve(makeJsonResponse({ receipt: { status: 'accepted' } }));
      }));

      const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt }), [makeQuote('q_sub_1'), makeQuote('q_sub_2')]);
      h.submit();
      await vi.waitFor(() => expect(resolveConnect).toBeTypeOf('function'));

      // User stays on Welcome and adds a new quote and image after clicking send, before acceptance
      const laterQuote = makeQuote('q_later', 'added before acceptance');
      const laterImage = makeImage('img_later', 'later.png', 64, 'AAAA');
      h.addScopedQuote(laterQuote, '');
      h.addScopedImage(laterImage, '');
      expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]?.map((q) => q.id)).toEqual(
        connectInitialPrompt ? ['q_later'] : ['q_sub_1', 'q_sub_2', 'q_later'],
      );
      expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]?.map((img) => img.id)).toEqual(
        connectInitialPrompt ? ['img_later'] : ['img1', 'img2', 'img_later'],
      );

      resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
      await vi.waitFor(() => expect(h.clearQuotes).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      await Promise.resolve();

      expect(h.clearQuotes).toHaveBeenCalledTimes(1);
      expect(h.clearQuotes).toHaveBeenCalledWith('', ['q_sub_1', 'q_sub_2']);
      expect(h.clearImageAttachments).toHaveBeenCalledTimes(1);
      expect(h.clearImageAttachments).toHaveBeenCalledWith('', ['img1', 'img2']);
      expect(h.removeImageAttachment).not.toHaveBeenCalled();
      expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]).toEqual([laterQuote]);
      expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]).toEqual([laterImage]);
    }
  });

  it('preserves a quote added before acceptance when the launch was submitted with zero quotes', async () => {
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }), []);
    h.submit();
    await vi.waitFor(() => expect(resolveConnect).toBeTypeOf('function'));

    const laterQuote = makeQuote('q_new', 'brand new quote');
    h.addScopedQuote(laterQuote, '');
    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(h.setComposerText).toHaveBeenCalledTimes(1));

    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]).toEqual([laterQuote]);
    expect(h.clearImageAttachments).toHaveBeenCalledWith('', ['img1', 'img2']);
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]).toBeUndefined();
  });

  it('clears only submitted Welcome draft, quotes, and images when connectInitialPrompt is false and user switches to local session mid-connect', async () => {
    const dispatchedActions: string[] = [];
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      const action = body.command?.action ?? '';
      dispatchedActions.push(action);
      if (action === 'connect') return new Promise<Response>((resolve) => { resolveConnect = resolve; });
      return Promise.resolve(makeJsonResponse({ receipt: { status: 'accepted' } }));
    }));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }), [makeQuote('q1')]);
    h.submit();
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect']));

    const welcomeLaterQuote = makeQuote('q_welcome_later', 'added on welcome before switch');
    const welcomeLaterImage = makeImage('img_welcome_later', 'w.png', 64, 'CCCC');
    const localSessionQuote = makeQuote('q_sess2', 'quote in local session 2');
    const localSessionImage = makeImage('img_sess2', 's2.png', 64, 'DDDD');
    h.addScopedQuote(welcomeLaterQuote, '');
    h.addScopedImage(welcomeLaterImage, '');
    h.navigationEpochRef.current += 1;
    h.activeSessionIdRef.current = 'sess-2';
    h.draftScopeKeyRef.current = 'local:sess-2';
    h.addScopedQuote(localSessionQuote, 'sess-2');
    h.addScopedImage(localSessionImage, 'sess-2');
    h.composerTextRef.current = 'draft in local session 2';
    writeSessionDraft('local:sess-2', 'draft in local session 2');
    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect', 'send_prompt']));

    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.selectRemoteSession).not.toHaveBeenCalled();
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.composerTextRef.current).toBe('draft in local session 2');
    expect(readSessionDraft('local:sess-2')).toBe('draft in local session 2');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).toHaveBeenCalledWith('', ['q1']);
    expect(h.clearImageAttachments).toHaveBeenCalledWith('', ['img1', 'img2']);
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]).toEqual([welcomeLaterQuote]);
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('sess-2')]).toEqual([localSessionQuote]);
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]).toEqual([welcomeLaterImage]);
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('sess-2')]).toEqual([localSessionImage]);
  });

  it('prevents stale connection callback from clearing new session draft, quotes, or images when connection epoch advances mid-connect', async () => {
    for (const connectInitialPrompt of [false, true]) {
      let resolveConnect!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })));

      const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt }), [makeQuote('q1')]);
      h.submit();
      await vi.waitFor(() => expect(resolveConnect).toBeTypeOf('function'));

      const callsBeforeEpochAdvance = connectInitialPrompt ? 1 : 0;
      expect(h.setComposerText).toHaveBeenCalledTimes(callsBeforeEpochAdvance);
      expect(h.clearQuotes).toHaveBeenCalledTimes(callsBeforeEpochAdvance);
      expect(h.clearImageAttachments).toHaveBeenCalledTimes(callsBeforeEpochAdvance);

      h.connectionEpochRef.current += 1;
      h.draftScopeKeyRef.current = 'local:welcome';
      h.composerTextRef.current = 'launch remote task';
      writeSessionDraft('local:welcome', 'launch remote task');
      if (connectInitialPrompt) {
        h.addScopedQuote(makeQuote('q1'), '');
        h.addScopedImage(makeImage('img1', 'a.png', 128, 'AQID'), '');
        h.addScopedImage(makeImage('img2', 'b.png', 256, 'BAUG'), '');
      }
      resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
      await Promise.resolve();
      await Promise.resolve();

      expect(h.composerTextRef.current).toBe('launch remote task');
      expect(readSessionDraft('local:welcome')).toBe('launch remote task');
      expect(h.setComposerText).toHaveBeenCalledTimes(callsBeforeEpochAdvance);
      expect(h.clearQuotes).toHaveBeenCalledTimes(callsBeforeEpochAdvance);
      expect(h.clearImageAttachments).toHaveBeenCalledTimes(callsBeforeEpochAdvance);
      expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]?.map((q) => q.id)).toEqual(['q1']);
      expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]?.map((img) => img.id)).toEqual(['img1', 'img2']);
      expect(h.removeImageAttachment).not.toHaveBeenCalled();
    }
  });

  it('keeps Welcome draft, quotes, and images intact when non-openedEarly connect fails with 503', async () => {
    const dispatchedActions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      dispatchedActions.push(body.command?.action ?? '');
      return makeJsonResponse({ error: 'runner_offline', message: '工作站离线' }, 503);
    }));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }), [makeQuote('q1')]);
    h.submit();
    await vi.waitFor(() => expect(h.onToast).toHaveBeenCalled());

    expect(dispatchedActions).toEqual(['connect']);
    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.getOptimisticPrompts()).toEqual([]);
    expect(h.composerTextRef.current).toBe('launch remote task');
    expect(readSessionDraft('local:welcome')).toBe('launch remote task');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.clearImageAttachments).not.toHaveBeenCalled();
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]?.map((q) => q.id)).toEqual(['q1']);
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]?.map((img) => img.id)).toEqual(['img1', 'img2']);
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });

  it('retains failed retryable optimistic item on newHubId and clears Welcome inputs once when openedEarly fails with 503', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => makeJsonResponse({ error: 'runner_offline', message: '工作站离线' }, 503)));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }), [makeQuote('q1')]);
    h.submit();
    await vi.waitFor(() => expect(h.getOptimisticPrompts()[0]?.status).toBe('failed'));

    expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1);
    const [openedRunnerId, newHubId] = h.onOpenRemoteSession.mock.calls[0] as [string, string];
    expect(openedRunnerId).toBe('runner-1');
    expect(newHubId).toMatch(/^hub_/);

    const failedPrompt = h.getOptimisticPrompts()[0];
    expect(failedPrompt).toMatchObject({
      runnerId: 'runner-1',
      hubSessionId: newHubId,
      status: 'failed',
      errorCode: 'runner_offline',
      launch: { workspacePath: 'ws-demo-1', label: 'Project', agentType: 'codex' },
    });
    expect(failedPrompt?.text).toContain('launch remote task');
    expect(failedPrompt?.attachments?.map((a) => a.name)).toEqual(['a.png', 'b.png']);
    expect(failedPrompt?.retryCommand).toBeUndefined();

    expect(h.composerTextRef.current).toBe('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.setComposerText).toHaveBeenCalledWith('');
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledWith('', ['q1']);
    expect(h.clearImageAttachments).toHaveBeenCalledTimes(1);
    expect(h.clearImageAttachments).toHaveBeenCalledWith('', ['img1', 'img2']);
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });

  it('clears Welcome draft, quotes, and images immediately on openedEarly handoff without double removal on acceptance', async () => {
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }), [makeQuote('q1')]);
    h.submit();
    await vi.waitFor(() => expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1));

    expect(h.composerTextRef.current).toBe('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.clearImageAttachments).toHaveBeenCalledTimes(1);
    expect(h.removeImageAttachment).not.toHaveBeenCalled();

    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(h.getOptimisticPrompts()[0]?.status).toBe('sent'));

    expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledWith('', ['q1']);
    expect(h.clearImageAttachments).toHaveBeenCalledTimes(1);
    expect(h.clearImageAttachments).toHaveBeenCalledWith('', ['img1', 'img2']);
    expect(h.getQuotesByScope()[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(h.getImagesByScope()[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });
});
