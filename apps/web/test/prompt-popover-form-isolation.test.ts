/**
 * Behavioral regression tests for prompt popover form isolation and focus restoration:
 * 1. ComposerVariableFillPopover removes nested <form>, uses guarded type="button" confirm,
 *    and blocks Enter during IME composition & 100ms post-compositionend window.
 * 2. ComposerPromptPicker guards Enter during IME, post-compositionend, and empty search results,
 *    scopes list navigation away from header buttons, and keeps Escape active across the dialog.
 * 3. ComposerPromptToolbarControl / useComposerPromptControl deterministically restores focus
 *    to the prompt trigger button (or textarea fallback) when closing ComposerPromptPicker.
 * Author: Tanner
 */
import { isValidElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptSnippet } from '@osmat/protocol';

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
      h.effects[eff.index] = { deps: eff.deps };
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
        const prev = h.states[idx] as T;
        h.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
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
  };
});

import { ComposerVariableFillPopover, type PendingVariableFillRequest } from '../src/components/ComposerVariableFillPopover';
import { ComposerPromptPicker } from '../src/components/ComposerPromptPicker';
import {
  ComposerPromptToolbarControl,
  useComposerPromptControl,
} from '../src/components/ComposerPromptToolbarControl';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props.children as ReactNode, predicate);
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  return findElements(el.props.children as ReactNode, predicate, acc);
}

function makeKeyEvent(overrides: {
  key: string;
  shiftKey?: boolean;
  timeStamp?: number;
  isComposing?: boolean;
  keyCode?: number;
  targetTag?: string;
}) {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const nativeEvent = {
    isComposing: overrides.isComposing ?? false,
    keyCode: overrides.keyCode ?? 0,
  };
  const event = {
    key: overrides.key,
    shiftKey: overrides.shiftKey ?? false,
    timeStamp: overrides.timeStamp,
    nativeEvent,
    target: overrides.targetTag ? { tagName: overrides.targetTag } : undefined,
    preventDefault,
    stopPropagation,
  } as unknown as ReactKeyboardEvent<HTMLElement>;
  return { event, preventDefault, stopPropagation };
}

const SAMPLE_SNIPPETS: PromptSnippet[] = [
  {
    id: 'sn-1',
    title: 'Security Audit',
    body: 'Audit {{scope=auth}} for leaks.',
    description: 'Check auth boundaries',
    agentIds: ['osmat'],
    order: 0,
  },
  {
    id: 'sn-2',
    title: 'Release Notes',
    body: 'Summarize release changes.',
    description: 'Draft changelog',
    agentIds: ['codex'],
    order: 1,
  },
];

const SAMPLE_VAR_REQUEST: PendingVariableFillRequest = {
  title: 'Security Audit',
  template: 'Audit {{scope=auth}} for leaks.',
  variables: [{ name: 'scope', defaultValue: 'auth' }],
  mode: 'insert',
};

describe('prompt popover form isolation & focus restoration', () => {
  const bodyEl = { tagName: 'BODY' };
  let mockDocument: {
    body: typeof bodyEl;
    activeElement: unknown;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockDocument = {
      body: bodyEl,
      activeElement: bodyEl,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: vi.fn(),
    });
    vi.stubGlobal('document', mockDocument);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ComposerVariableFillPopover renders no nested <form> and guards confirm button and Enter against IME', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const externalImeGuard = createImeCompositionGuard();
    const h = createHarness();

    const tree = runHarness(h, () =>
      ComposerVariableFillPopover({
        request: SAMPLE_VAR_REQUEST,
        isEn: true,
        imeGuard: externalImeGuard,
        onConfirm,
        onClose,
      }),
    );

    expect(findElement(tree, (el) => el.type === 'form')).toBeNull();
    expect(findElement(tree, (el) => el.type === 'button' && el.props.type === 'submit')).toBeNull();
    expect(findElement(tree, (el) => el.type === 'div' && el.props.className === 'composer-var-form')).not.toBeNull();

    const dialogEl = findElement(tree, (el) => el.props.role === 'dialog');
    const inputEl = findElement(tree, (el) => el.type === 'input');
    const confirmBtn = findElement(
      tree,
      (el) =>
        el.type === 'button' &&
        el.props.type === 'button' &&
        typeof el.props.className === 'string' &&
        el.props.className.includes('btn-primary'),
    );
    expect(dialogEl).not.toBeNull();
    expect(inputEl).not.toBeNull();
    expect(confirmBtn).not.toBeNull();

    const onDialogKeyDown = dialogEl!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLDivElement>) => void;
    const onCompositionStart = inputEl!.props.onCompositionStart as () => void;
    const onCompositionEnd = inputEl!.props.onCompositionEnd as (e?: { timeStamp?: number }) => void;
    const onConfirmClick = confirmBtn!.props.onClick as () => void;

    // 1. Active local IME composition blocks confirm click and prevents/stops Enter
    onCompositionStart();
    onConfirmClick();
    expect(onConfirm).not.toHaveBeenCalled();

    const imeEnter = makeKeyEvent({ key: 'Enter', timeStamp: 1000, isComposing: true, targetTag: 'INPUT' });
    onDialogKeyDown(imeEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(imeEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(imeEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // 2. Post-compositionend 100ms window still prevents/stops trailing Enter without confirming
    onCompositionEnd({ timeStamp: 1000 });
    const trailingEnter = makeKeyEvent({ key: 'Enter', timeStamp: 1050, targetTag: 'INPUT' });
    onDialogKeyDown(trailingEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(trailingEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(trailingEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // 3. External IME guard active also blocks confirm button
    externalImeGuard.onCompositionStart();
    onConfirmClick();
    expect(onConfirm).not.toHaveBeenCalled();
    externalImeGuard.reset();

    // 4. Shift+Enter on input prevents outer submit without confirming
    const shiftEnter = makeKeyEvent({ key: 'Enter', shiftKey: true, timeStamp: 1200, targetTag: 'INPUT' });
    onDialogKeyDown(shiftEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(shiftEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(shiftEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // 5. Enter on a button inside dialog is not hijacked by input confirm handler
    const btnEnter = makeKeyEvent({ key: 'Enter', timeStamp: 1250, targetTag: 'BUTTON' });
    onDialogKeyDown(btnEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(btnEnter.preventDefault).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    // 6. Plain Enter on input outside composition confirms with preventDefault + stopPropagation
    const plainEnter = makeKeyEvent({ key: 'Enter', timeStamp: 1300, targetTag: 'INPUT' });
    onDialogKeyDown(plainEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(plainEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(plainEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('Audit auth for leaks.');

    // 7. Clicking confirm button outside composition also confirms
    onConfirmClick();
    expect(onConfirm).toHaveBeenCalledTimes(2);

    // 8. Escape closes the dialog
    const esc = makeKeyEvent({ key: 'Escape', timeStamp: 1400, targetTag: 'BUTTON' });
    onDialogKeyDown(esc.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHarness(h);
  });

  it('ComposerPromptPicker guards search Enter on IME and empty filter, and does not hijack header button Enter', () => {
    const onSelectSnippet = vi.fn();
    const onOpenLibrary = vi.fn();
    const onClose = vi.fn();

    // Empty snippets case: Enter in search input must still preventDefault + stopPropagation
    const emptyHarness = createHarness();
    const emptyTree = runHarness(emptyHarness, () =>
      ComposerPromptPicker({
        snippets: [],
        activeAgentId: 'osmat',
        isEn: true,
        onSelectSnippet,
        onOpenLibrary,
        onClose,
      }),
    );
    const emptySearchInput = findElement(emptyTree, (el) => el.type === 'input');
    expect(emptySearchInput).not.toBeNull();
    const onEmptySearchKeyDown = emptySearchInput!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void;

    const emptyEnter = makeKeyEvent({ key: 'Enter', timeStamp: 500, targetTag: 'INPUT' });
    onEmptySearchKeyDown(emptyEnter.event as ReactKeyboardEvent<HTMLInputElement>);
    expect(emptyEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(emptyEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onSelectSnippet).not.toHaveBeenCalled();
    unmountHarness(emptyHarness);

    // Populated picker case: IME Enter guard, header button Enter isolation, and dialog Escape
    const h = createHarness();
    const tree = runHarness(h, () =>
      ComposerPromptPicker({
        snippets: SAMPLE_SNIPPETS,
        activeAgentId: 'osmat',
        isEn: true,
        onSelectSnippet,
        onOpenLibrary,
        onClose,
      }),
    );

    const dialogEl = findElement(tree, (el) => el.props.role === 'dialog');
    const searchInput = findElement(tree, (el) => el.type === 'input');
    const headerScopeBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props.children === 'This agent',
    );
    const headerManageBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Manage',
    );
    const headerCloseBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Close prompt library',
    );
    expect(dialogEl).not.toBeNull();
    expect(searchInput).not.toBeNull();
    expect(headerScopeBtn).not.toBeNull();
    expect(headerManageBtn).not.toBeNull();
    expect(headerCloseBtn).not.toBeNull();

    const onDialogKeyDown = dialogEl!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLDivElement>) => void;
    const onSearchKeyDown = searchInput!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void;
    const onCompositionStart = searchInput!.props.onCompositionStart as () => void;
    const onCompositionEnd = searchInput!.props.onCompositionEnd as (e?: { timeStamp?: number }) => void;

    // 1. IME active + Enter in search input prevents outer submit and does not select
    onCompositionStart();
    const imeEnter = makeKeyEvent({ key: 'Enter', timeStamp: 2000, isComposing: true, targetTag: 'INPUT' });
    onSearchKeyDown(imeEnter.event as ReactKeyboardEvent<HTMLInputElement>);
    expect(imeEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(imeEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onSelectSnippet).not.toHaveBeenCalled();

    // 2. Post-compositionend 100ms window + Enter in search input prevents outer submit and does not select
    onCompositionEnd({ timeStamp: 2000 });
    const postImeEnter = makeKeyEvent({ key: 'Enter', timeStamp: 2040, targetTag: 'INPUT' });
    onSearchKeyDown(postImeEnter.event as ReactKeyboardEvent<HTMLInputElement>);
    expect(postImeEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(postImeEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onSelectSnippet).not.toHaveBeenCalled();

    // 3. Pressing Enter while focused on a header button bubbles only to dialog handler,
    //    which does NOT preventDefault or select a snippet
    const headerEnter = makeKeyEvent({ key: 'Enter', timeStamp: 2200, targetTag: 'BUTTON' });
    onDialogKeyDown(headerEnter.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(headerEnter.preventDefault).not.toHaveBeenCalled();
    expect(onSelectSnippet).not.toHaveBeenCalled();

    // 4. Plain Enter in search input outside IME selects the active snippet and stops propagation
    const selectEnter = makeKeyEvent({ key: 'Enter', timeStamp: 2300, targetTag: 'INPUT' });
    onSearchKeyDown(selectEnter.event as ReactKeyboardEvent<HTMLInputElement>);
    expect(selectEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(selectEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onSelectSnippet).toHaveBeenCalledTimes(1);
    expect(onSelectSnippet).toHaveBeenCalledWith(expect.objectContaining({ id: SAMPLE_SNIPPETS[0].id }));

    // 5. Escape works across the dialog (including when focus is on header buttons)
    const esc = makeKeyEvent({ key: 'Escape', timeStamp: 2400, targetTag: 'BUTTON' });
    onDialogKeyDown(esc.event as ReactKeyboardEvent<HTMLDivElement>);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHarness(h);
  });

  it('ComposerPromptToolbarControl restores focus to trigger button or textarea on picker close (never drops to document.body)', () => {
    const textareaEl = {
      tagName: 'TEXTAREA',
      focus: vi.fn(() => {
        mockDocument.activeElement = textareaEl;
      }),
    };
    const triggerBtnEl = {
      tagName: 'BUTTON',
      disabled: false,
      focus: vi.fn(() => {
        mockDocument.activeElement = triggerBtnEl;
      }),
    };

    const hookHarness = createHarness();
    const renderHook = () =>
      runHarness(hookHarness, () =>
        useComposerPromptControl({
          snippets: SAMPLE_SNIPPETS,
          activeAgentId: 'osmat',
          isEn: true,
          textareaRef: { current: textareaEl as unknown as HTMLTextAreaElement },
          getCurrentText: () => '',
          onChangeText: vi.fn(),
          onSendFilledText: vi.fn(),
          scopeKey: 'test-scope',
        }),
      );

    // Open picker
    let ctrl = renderHook();
    ctrl.toolbarConfig.onTogglePicker();
    ctrl = renderHook();
    expect(ctrl.toolbarConfig.pickerOpen).toBe(true);

    // Mount ComposerPromptToolbarControl and attach trigger button ref
    const controlHarness = createHarness();
    const controlTree = runHarness(controlHarness, () =>
      ComposerPromptToolbarControl({ config: ctrl.toolbarConfig }),
    );
    const triggerBtn = findElement(
      controlTree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Prompt library',
    );
    const pickerEl = findElement(controlTree, (el) => el.type === ComposerPromptPicker);
    expect(triggerBtn).not.toBeNull();
    expect(pickerEl).not.toBeNull();

    // Simulate React attaching ref to the trigger button
    const triggerRef = triggerBtn!.props.ref as { current: unknown } | undefined;
    if (triggerRef && typeof triggerRef === 'object') {
      triggerRef.current = triggerBtnEl;
    }

    // 1. Closing picker when focus dropped to document.body restores focus to trigger button
    mockDocument.activeElement = bodyEl;
    (pickerEl!.props.onClose as () => void)();
    expect(triggerBtnEl.focus).toHaveBeenCalledTimes(1);
    expect(mockDocument.activeElement).toBe(triggerBtnEl);
    expect(textareaEl.focus).not.toHaveBeenCalled();

    // 2. When trigger button is disabled/unavailable, fallback restores focus to textarea
    ctrl = renderHook();
    ctrl.toolbarConfig.onTogglePicker();
    ctrl = renderHook();
    triggerBtnEl.disabled = true;
    mockDocument.activeElement = bodyEl;
    (pickerEl!.props.onClose as () => void)();
    expect(textareaEl.focus).toHaveBeenCalledTimes(1);
    expect(mockDocument.activeElement).toBe(textareaEl);

    // 3. When focus already moved to an external element (e.g. Manage opened a dialog), do not steal focus
    const externalModalInput = { tagName: 'INPUT' };
    triggerBtnEl.disabled = false;
    mockDocument.activeElement = externalModalInput;
    ctrl.toolbarConfig.onClosePicker();
    expect(mockDocument.activeElement).toBe(externalModalInput);
    expect(textareaEl.focus).toHaveBeenCalledTimes(1);

    unmountHarness(controlHarness);
    unmountHarness(hookHarness);
  });

  it('ComposerPromptPicker exposes combobox ARIA, option IDs, arrow-key activeDescendant transitions, empty-result clearing, and aria-pressed toggle', () => {
    const onSelectSnippet = vi.fn();
    const onClose = vi.fn();
    const multiSnippets: PromptSnippet[] = [
      SAMPLE_SNIPPETS[0]!,
      {
        id: 'sn-1b',
        title: 'Incident Triage',
        body: 'Triage incident timeline.',
        description: 'Collect root cause clues',
        agentIds: ['osmat'],
        order: 1,
      },
      SAMPLE_SNIPPETS[1]!,
    ];

    const h = createHarness();
    let currentSnippets: readonly PromptSnippet[] = multiSnippets;
    const renderPicker = () =>
      runHarness(h, () =>
        ComposerPromptPicker({
          snippets: currentSnippets,
          activeAgentId: 'osmat',
          isEn: true,
          onSelectSnippet,
          onClose,
        }),
      );

    // 1. Initial populated state: combobox ARIA attrs, listbox ID, option IDs, and scope toggle aria-pressed="false"
    let tree = renderPicker();
    let searchInput = findElement(tree, (el) => el.type === 'input')!;
    let listbox = findElement(tree, (el) => el.props.role === 'listbox')!;
    let options = findElements(tree, (el) => el.props.role === 'option');
    let scopeBtn = findElement(
      tree,
      (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-prompt-scope-btn'),
    )!;

    expect(options).toHaveLength(2);
    expect(listbox.props.id).toEqual(expect.any(String));
    expect(options[0]!.props.id).toEqual(expect.any(String));
    expect(options[1]!.props.id).toEqual(expect.any(String));
    expect(options[0]!.props.id).not.toBe(options[1]!.props.id);
    expect(options.map((option) => option.props.tabIndex)).toEqual([-1, -1]);
    const preventDefault = vi.fn();
    (options[1]!.props.onMouseDown as (event: { preventDefault: () => void }) => void)({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();

    expect(searchInput.props.role).toBe('combobox');
    expect(searchInput.props['aria-expanded']).toBe(true);
    expect(searchInput.props['aria-autocomplete']).toBe('list');
    expect(searchInput.props['aria-haspopup']).toBe('listbox');
    expect(searchInput.props['aria-controls']).toBe(listbox.props.id);
    expect(searchInput.props['aria-activedescendant']).toBe(options[0]!.props.id);
    expect(options[0]!.props['aria-selected']).toBe(true);
    expect(options[1]!.props['aria-selected']).toBe(false);
    expect(scopeBtn.props['aria-pressed']).toBe(false);

    // 2. ArrowDown / ArrowUp keep aria-activedescendant, aria-selected, and .is-active in lockstep
    const arrowDown = makeKeyEvent({ key: 'ArrowDown', targetTag: 'INPUT' });
    (searchInput.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void)(
      arrowDown.event as ReactKeyboardEvent<HTMLInputElement>,
    );
    tree = renderPicker();
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    options = findElements(tree, (el) => el.props.role === 'option');
    expect(searchInput.props['aria-activedescendant']).toBe(options[1]!.props.id);
    expect(options[0]!.props['aria-selected']).toBe(false);
    expect(options[1]!.props['aria-selected']).toBe(true);
    expect(String(options[1]!.props.className)).toContain('is-active');

    const arrowUp = makeKeyEvent({ key: 'ArrowUp', targetTag: 'INPUT' });
    (searchInput.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void)(
      arrowUp.event as ReactKeyboardEvent<HTMLInputElement>,
    );
    tree = renderPicker();
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    options = findElements(tree, (el) => el.props.role === 'option');
    expect(searchInput.props['aria-activedescendant']).toBe(options[0]!.props.id);
    expect(options[0]!.props['aria-selected']).toBe(true);

    // 3. Move to index 1, then shrink snippets prop: safeActiveIndex clamps immediately and keeps Enter in sync
    (searchInput.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void)(
      makeKeyEvent({ key: 'ArrowDown', targetTag: 'INPUT' }).event as ReactKeyboardEvent<HTMLInputElement>,
    );
    tree = renderPicker();
    currentSnippets = [multiSnippets[0]!, multiSnippets[2]!];
    tree = renderPicker();
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    options = findElements(tree, (el) => el.props.role === 'option');
    expect(options).toHaveLength(1);
    expect(searchInput.props['aria-activedescendant']).toBe(options[0]!.props.id);
    expect(options[0]!.props['aria-selected']).toBe(true);
    expect(String(options[0]!.props.className)).toContain('is-active');

    (searchInput.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void)(
      makeKeyEvent({ key: 'Enter', timeStamp: 3000, targetTag: 'INPUT' }).event as ReactKeyboardEvent<HTMLInputElement>,
    );
    expect(onSelectSnippet).toHaveBeenCalledWith(expect.objectContaining({ id: 'sn-1' }));

    // 4. Toggling scope button flips aria-pressed to true, reveals all agents, and resets active option to index 0
    currentSnippets = multiSnippets;
    tree = renderPicker();
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    (searchInput.props.onKeyDown as (e: ReactKeyboardEvent<HTMLInputElement>) => void)(
      makeKeyEvent({ key: 'ArrowDown', targetTag: 'INPUT' }).event as ReactKeyboardEvent<HTMLInputElement>,
    );
    tree = renderPicker();
    scopeBtn = findElement(
      tree,
      (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-prompt-scope-btn'),
    )!;
    (scopeBtn.props.onClick as () => void)();
    tree = renderPicker();
    // Second render applies reset effect from showAllAgents change
    tree = renderPicker();
    scopeBtn = findElement(
      tree,
      (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-prompt-scope-btn'),
    )!;
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    options = findElements(tree, (el) => el.props.role === 'option');
    expect(scopeBtn.props['aria-pressed']).toBe(true);
    expect(options).toHaveLength(3);
    expect(searchInput.props['aria-activedescendant']).toBe(options[0]!.props.id);
    expect(options[0]!.props['aria-selected']).toBe(true);

    // 5. Empty search query result clears aria-controls and aria-activedescendant with aria-expanded="false"
    (searchInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'no-such-prompt-xyz' },
    });
    tree = renderPicker();
    searchInput = findElement(tree, (el) => el.type === 'input')!;
    expect(findElement(tree, (el) => el.props.role === 'listbox')).toBeNull();
    expect(searchInput.props.role).toBe('combobox');
    expect(searchInput.props['aria-expanded']).toBe(false);
    expect(searchInput.props['aria-controls']).toBeUndefined();
    expect(searchInput.props['aria-activedescendant']).toBeUndefined();

    unmountHarness(h);
  });
});
