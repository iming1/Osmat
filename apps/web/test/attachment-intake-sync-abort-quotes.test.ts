/**
 * Osmat — Multimodal Attachment Intake Regression Tests (`attachment-intake-sync-abort-quotes.test.ts`).
 * Covers:
 * 1. Batched add (7 MB) + `syncRemoveRemoteAttachmentById` + deferred microtask flush does not
 *    poison `attachmentsRef.current`, so a follow-up valid 4 MiB attachment succeeds without false 10 MiB rejection.
 * 2. `readFileAsRemoteAttachment` resolves `null` on `FileReader.onabort` and synchronous `readAsDataURL` throw,
 *    preventing `createSerializedAttachmentQueue` deadlocks so subsequent queued files complete immediately.
 * 3. `AgentHubComposer` includes staged `quotes` formatted via `formatQuotedPrompt` during 10 MiB intake preflight,
 *    achieving 100% parity with `AgentHubComposerDock` submit preflight.
 * 4. `useOsmatComposerAttachmentIntake` clears `activeIntakeScopeKeyRef.current` to `''` on unmount,
 *    discarding in-flight file reads with zero state commits and zero toasts.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ create: () => void | (() => void); deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const { getActiveHarness, setActiveHarness } = vi.hoisted(() => {
  let harness: HookHarness | null = null;
  return {
    getActiveHarness: () => harness,
    setActiveHarness: (next: HookHarness | null) => {
      harness = next;
    },
  };
});

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      const h = getActiveHarness();
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useState<T>(initial: T | (() => T)) {
      const h = getActiveHarness();
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = getActiveHarness();
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: vi.fn(),
}));
vi.mock('../src/utils/useAccessibleOverlay', () => ({
  useComboboxAria: () => ({ inputProps: {}, listboxProps: {}, getOptionProps: () => ({}) }),
  buildMenuContainerProps: () => ({}),
}));
vi.mock('../src/utils/useImeCompositionGuard', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/useImeCompositionGuard')>(),
  useImeCompositionGuard: () => ({
    isComposing: () => false,
    reset: vi.fn(),
    onCompositionStart: vi.fn(),
    onCompositionEnd: vi.fn(),
    shouldIgnoreKey: () => false,
  }),
}));
vi.mock('../src/utils/useTextareaAutoResize', () => ({
  useTextareaAutoResize: vi.fn(),
}));
vi.mock('../src/components/ComposerModelPopover', () => ({
  useComposerPopoverStyle: () => ({}),
  useComposerPopoverFocus: vi.fn(),
}));
vi.mock('../src/state/useRemoteComposerPreferences', () => ({
  useRemoteComposerPreferences: () => ({
    selectedModel: '',
    setSelectedModel: vi.fn(),
    permissionMode: 'default',
    setPermissionMode: vi.fn(),
    effectiveEffort: '',
    setEffort: vi.fn(),
    supportedEfforts: [],
    modelOptions: [],
    composerSyncStatus: 'idle',
  }),
}));
vi.mock('../src/components/ComposerToolbar', () => ({
  ComposerInput: () => null,
  ComposerPermissionButton: () => null,
  ComposerPromptSuggestion: () => null,
  ComposerToolbar: () => null,
  useComposerVoice: () => ({ active: false, supported: false, toggle: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../src/components/ComposerPromptToolbarControl', () => ({
  useComposerPromptControl: () => ({
    pickerOpen: false,
    triggerProps: {},
    pickerNode: null,
    variableModalNode: null,
    tryInterceptSlashVariables: () => false,
  }),
}));
vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));

import {
  commitAgentHubAttachmentsWithBudget,
  enqueueAgentHubAttachments,
  readFileAsRemoteAttachment,
  type RemoteAttachmentPayload,
} from '../src/lib/agentHubAttachmentIntake';
import {
  createSerializedAttachmentQueue,
  getRemoteAttachmentClientId,
  syncRemoveRemoteAttachmentById,
} from '../src/lib/composerAttachmentIntake';
import {
  exceedsRemoteCommandBudget,
  formatQuotedPrompt,
} from '../src/lib/composerSubmitPreflight';
import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { useOsmatComposerAttachmentIntake } from '../src/components/ComposerAuxiliaryBars';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { QuotedSnippet } from '../src/types/product';

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushHarnessEffects(harness: HookHarness): void {
  const queue = harness.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = harness.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      const cleanup = item.create();
      harness.effects[item.index] = { create: item.create, deps: item.deps, cleanup };
    }
  }
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    if (eff && typeof eff.cleanup === 'function') eff.cleanup();
  }
  harness.effects.length = 0;
  harness.pendingEffects.length = 0;
}

function findFileInput(node: ReactNode): ReactElement<{ onChange?: (e: unknown) => void }> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFileInput(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<{ type?: string; onChange?: (e: unknown) => void; children?: ReactNode }>;
  if (el.type === 'input' && el.props?.type === 'file') return el;
  return findFileInput(el.props?.children as ReactNode);
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeBase64Attachment(name: string, base64Bytes: number): RemoteAttachmentPayload {
  return {
    name,
    media_type: 'image/png',
    encoding: 'base64',
    data: 'A'.repeat(base64Bytes),
  };
}

const originalFileReader = globalThis.FileReader;

afterEach(() => {
  globalThis.FileReader = originalFileReader;
  setActiveHarness(null);
  vi.restoreAllMocks();
});

describe('multimodal attachment intake ref sync, abort recovery, quote preflight, and unmount cleanup', () => {
  it('1. does not poison attachmentsRef.current after batched add + syncRemoveRemoteAttachmentById so a follow-up 4 MiB file succeeds', async () => {
    const session = { hubSessionId: 'hub_batch_remove', hostGeneration: 'gen-1' };
    const largeFirst = makeBase64Attachment('seven-mb.png', 7_000_000);
    const validSecond = makeBase64Attachment('four-mib.png', 4 * 1024 * 1024);

    let reactState: RemoteAttachmentPayload[] = [];
    const attachmentsRef = { current: reactState };
    const pendingUpdaters: Array<(prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]> = [];
    const setAttachments = vi.fn(
      (action: RemoteAttachmentPayload[] | ((prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[])) => {
        pendingUpdaters.push(typeof action === 'function' ? action : () => action);
      },
    );
    const flushReactBatch = () => {
      const batch = pendingUpdaters.splice(0);
      for (const updater of batch) {
        reactState = updater(reactState);
      }
      attachmentsRef.current = reactState;
    };

    const onToast = vi.fn();
    const queue = createSerializedAttachmentQueue();

    // Step 1: Commit a 7 MB attachment via deferred React updater.
    const firstCommitted = commitAgentHubAttachmentsWithBudget({
      attachmentsRef,
      setAttachments,
      incoming: [largeFirst],
      getPromptDraft: () => '',
      session,
      isEn: true,
      onToast,
    });
    expect(firstCommitted).toBe(true);
    expect(attachmentsRef.current).toEqual([largeFirst]);

    // Step 2: Remove the 7 MB attachment in the same React batch before flush.
    const firstId = getRemoteAttachmentClientId(largeFirst);
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, firstId);
    expect(attachmentsRef.current).toEqual([]);

    // Step 3: Flush React batch (runs add updater then remove updater), then flush queued microtasks.
    flushReactBatch();
    expect(reactState).toEqual([]);
    await flushMicrotasks();

    // Microtask must NOT clobber attachmentsRef.current back to [largeFirst].
    expect(attachmentsRef.current).toEqual([]);

    // Step 4: Attach a valid 4 MiB file — must succeed with zero false 10 MiB rejection.
    const secondFile = new File([new Uint8Array(16)], 'four-mib.png', { type: 'image/png' });
    const secondOk = await enqueueAgentHubAttachments([secondFile], {
      queue,
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: () => '',
      commitAttachments: (next) =>
        commitAgentHubAttachmentsWithBudget({
          attachmentsRef,
          setAttachments,
          incoming: next,
          getPromptDraft: () => '',
          session,
          isEn: true,
          onToast,
        }),
      session,
      isEn: true,
      onToast,
      readFile: async () => validSecond,
    });

    expect(secondOk).toBe(true);
    flushReactBatch();
    await flushMicrotasks();
    expect(reactState).toEqual([validSecond]);
    expect(attachmentsRef.current).toEqual([validSecond]);
    expect(onToast).not.toHaveBeenCalled();
  });

  it('2. resolves null on FileReader abort and readAsDataURL throw without deadlocking SerializedAttachmentQueue', async () => {
    const queue = createSerializedAttachmentQueue();
    const session = { hubSessionId: 'hub_abort_queue', hostGeneration: 'gen-1' };
    const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
    const toasts: string[] = [];
    let callIndex = 0;

    class MockAbortAndThrowFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      readAsDataURL(_file: Blob) {
        const idx = callIndex++;
        if (idx === 0) {
          queueMicrotask(() => {
            this.onabort?.();
          });
          return;
        }
        if (idx === 1) {
          throw new DOMException('Simulated readAsDataURL failure', 'InvalidStateError');
        }
        this.result = 'data:image/png;base64,iVBORw0KGgo=';
        queueMicrotask(() => {
          this.onload?.();
        });
      }
    }

    globalThis.FileReader = MockAbortAndThrowFileReader as unknown as typeof FileReader;

    const abortedFile = new File([new Uint8Array([1, 2, 3, 4])], 'aborted.png', { type: 'image/png' });
    const throwingFile = new File([new Uint8Array([5, 6, 7, 8])], 'throws.png', { type: 'image/png' });
    const healthyFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'healthy.png', { type: 'image/png' });

    const commonOpts = {
      queue,
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: () => 'check',
      commitAttachments: (next: RemoteAttachmentPayload[]) => {
        attachmentsRef.current = [...attachmentsRef.current, ...next];
        return true;
      },
      session,
      isEn: true,
      onToast: (msg: string) => { toasts.push(msg); },
    };

    // Direct helper check + serialized queue recovery across abort, throw, and healthy read.
    const [r1, r2, r3] = await Promise.all([
      enqueueAgentHubAttachments([abortedFile], commonOpts),
      enqueueAgentHubAttachments([throwingFile], commonOpts),
      enqueueAgentHubAttachments([healthyFile], commonOpts),
    ]);

    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(r3).toBe(true);
    expect(toasts).toEqual([
      'Cannot read aborted.png. No files added.',
      'Cannot read throws.png. No files added.',
    ]);
    expect(attachmentsRef.current).toHaveLength(1);
    expect(attachmentsRef.current[0]?.name).toBe('healthy.png');
    expect(attachmentsRef.current[0]?.data).toBe('iVBORw0KGgo=');

    // Also verify readFileAsRemoteAttachment directly returns null on abort.
    callIndex = 0;
    await expect(readFileAsRemoteAttachment(abortedFile)).resolves.toBeNull();
  });

  it('3. includes staged quotes via formatQuotedPrompt in AgentHubComposer 10 MiB intake preflight', async () => {
    const harness = createHarness();
    const setAttachments = vi.fn();
    const onToast = vi.fn();
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_quote_budget',
      runnerId: 'runner_q',
      runnerName: 'ws-q',
      agent: 'codex',
      title: 'Quote Budget',
      workspacePath: '/workspace/q',
      workspaceName: 'q',
      status: 'running',
      executionState: 'idle',
      online: true,
      desktopActive: false,
      controlConnected: true,
      updatedAt: '2026-12-25T00:00:00Z',
    } as RemoteSessionInfo;

    // Stage ~5 MiB of quoted text so a 4.5 MiB binary file (~6 MiB base64) exceeds 10 MiB ONLY when quotes are counted.
    const largeQuotes: QuotedSnippet[] = [
      { id: 'q1', label: 'snippet.log', text: 'x'.repeat(5 * 1024 * 1024) },
    ];
    const promptDraft = 'Please review';
    const rawFileBytes = 4_500_000;
    const base64Data = 'A'.repeat(4 * Math.ceil(rawFileBytes / 3));

    class InstantFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      readAsDataURL() {
        this.result = `data:image/png;base64,${base64Data}`;
        queueMicrotask(() => { this.onload?.(); });
      }
    }
    globalThis.FileReader = InstantFileReader as unknown as typeof FileReader;

    const props: AgentHubComposerProps = {
      session,
      runnerLabel: 'ws-q',
      isMobile: false,
      isEn: true,
      isRemoteRunning: false,
      cmdBusy: false,
      browserOnline: true,
      promptDraft,
      queuedPrompt: '',
      attachments: [],
      quotes: largeQuotes,
      hasQuotes: true,
      setAttachments,
      onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn().mockResolvedValue(undefined),
      onInterrupt: vi.fn(),
      onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(),
      onCancelQueued: vi.fn(),
      onToast,
    };

    // Confirm submit preflight with formatQuotedPrompt rejects this exact payload, while raw prompt alone would fit.
    const sampleAttachment: RemoteAttachmentPayload = {
      name: 'photo.png',
      media_type: 'image/png',
      encoding: 'base64',
      data: base64Data,
    };
    expect(
      exceedsRemoteCommandBudget({
        mode: 'send_prompt',
        hubSessionId: session.hubSessionId,
        hostGeneration: null,
        promptText: promptDraft,
        attachments: [sampleAttachment],
        permissionMode: 'default',
      }),
    ).toBe(false);
    expect(
      exceedsRemoteCommandBudget({
        mode: 'send_prompt',
        hubSessionId: session.hubSessionId,
        hostGeneration: null,
        promptText: formatQuotedPrompt(promptDraft, largeQuotes),
        attachments: [sampleAttachment],
        permissionMode: 'default',
      }),
    ).toBe(true);

    const renderFn = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;
    setActiveHarness(harness);
    const tree = renderFn(props);
    setActiveHarness(null);
    flushHarnessEffects(harness);

    const input = findFileInput(tree);
    expect(input).not.toBeNull();

    const file = new File([new Uint8Array(rawFileBytes)], 'photo.png', { type: 'image/png' });
    input!.props.onChange?.({ target: { files: [file], value: 'photo.png' } });
    await flushMicrotasks();

    // Intake preflight must agree 100% with submit preflight and reject at attach time.
    expect(setAttachments).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Message and attachments exceed 10 MiB. No files added.');
    unmountHarness(harness);
  });

  it('4. clears activeIntakeScopeKeyRef.current on unmount in useOsmatComposerAttachmentIntake and suppresses late commits and toasts', async () => {
    const harness = createHarness();
    let resolveRead!: (buf: ArrayBuffer) => void;
    const slowFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'slow.png', { type: 'image/png' });
    slowFile.arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => { resolveRead = resolve; });

    const addImageAttachments = vi.fn();
    const pushToast = vi.fn();
    const draftScopeKeyRef = { current: 'local:welcome' };
    const intakeScopeKeyRef = { current: 'local:welcome|local' };
    const composerTextRef = { current: '' };
    const textareaRef = { current: null as HTMLTextAreaElement | null };

    setActiveHarness(harness);
    const hook = useOsmatComposerAttachmentIntake({
      store: {
        addQuote: vi.fn(),
        pushToast,
        attachedImages: [],
        addImageAttachments,
        quotes: [],
        setComposerText: vi.fn(),
      },
      isEn: true,
      attachedImages: [],
      draftScopeKey: 'local:welcome',
      draftScopeKeyRef,
      intakeScopeKey: 'local:welcome|local',
      intakeScopeKeyRef,
      composerTextRef,
      textareaRef,
      activeRemoteLaunch: null,
      activeRemoteRunner: null,
      activeRemoteAgentId: '',
      remoteModelId: '',
      effectiveRemoteEffort: '',
      remotePermissionMode: 'default',
    });
    setActiveHarness(null);
    flushHarnessEffects(harness);
    expect(intakeScopeKeyRef.current).toBe('local:welcome|local');

    // Start reading file while mounted.
    hook.handleFileInputChange({
      target: { files: [slowFile] as unknown as FileList, value: 'slow.png' },
    } as unknown as React.ChangeEvent<HTMLInputElement>);
    await flushMicrotasks();

    // Unmount composer before file read finishes.
    unmountHarness(harness);
    expect(intakeScopeKeyRef.current).toBe('');

    // Resolve the in-flight file read after unmount.
    resolveRead(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(addImageAttachments).not.toHaveBeenCalled();
    expect(pushToast).not.toHaveBeenCalled();
  });
});
