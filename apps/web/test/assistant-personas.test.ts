/**
 * Web client sync & UI state tests for Assistant Personas
 * (`productSseClient`, `productAndroidBridge`, `productSessionTree`, `ComposerPersonaPicker`).
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantPersona } from '@osmat/protocol';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runWithHarness<T>(h: HookHarness, render: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  try {
    return render();
  } finally {
    activeHarness = prev;
  }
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
    useEffect() {
      // No-op in headless element-tree state tests.
    },
  };
});

import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings } from '../src/state/productSseClient';
import { buildAndroidConfigUpdatePayload, mapAndroidRecordToSession } from '../src/state/productAndroidBridge';
import { applyLocalSessionPatch } from '../src/state/productSessionTree';
import {
  ComposerPersonaToolbarControl,
  useComposerPersonaControl,
  WelcomePersonaSelector,
} from '../src/components/ComposerPersonaPicker';
import { IconCheck } from '../src/components/Icons';
import type { OsmatProductStore } from '../src/types/product';

type AnyElement = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyElement) => boolean, out: AnyElement[] = []): AnyElement[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as AnyElement;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) return textContent((node as AnyElement).props.children as ReactNode);
  return '';
}

const SAMPLE_PERSONAS: AssistantPersona[] = [
  {
    id: 'p_reviewer',
    name: 'Code Reviewer',
    description: 'Finds bugs first',
    systemInstruction: 'Review diffs carefully.',
    order: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  },
];

function makeStore(overrides: {
  personas?: AssistantPersona[];
  selectedAssistantId?: string;
  activeSession?: Partial<NonNullable<OsmatProductStore['activeSession']>> | null;
}): OsmatProductStore {
  return {
    settings: {
      ...DEFAULT_PRODUCT_SETTINGS,
      assistantPersonas: overrides.personas ?? SAMPLE_PERSONAS,
    },
    selectedAssistantId: overrides.selectedAssistantId ?? '',
    setSelectedAssistantId: vi.fn(),
    activeSession: overrides.activeSession === undefined
      ? null
      : overrides.activeSession === null
        ? null
        : {
            sessionId: 'sess_persona_ui',
            title: 'Test Session',
            workspaceLabel: '.osmat-workspace',
            agentId: 'osmat',
            strengthProfile: 'auto',
            modelId: 'gpt-4o',
            harnessMode: 'auto',
            executionPlane: 'server-hub',
            createdAt: '2026-12-28T00:00:00.000Z',
            updatedAt: '2026-12-28T00:00:00.000Z',
            entries: [],
            todos: [],
            ...overrides.activeSession,
          },
    applySessionPatch: vi.fn(),
    setActivePage: vi.fn(),
  } as unknown as OsmatProductStore;
}

function renderOpenPicker(store: OsmatProductStore, isEn = true) {
  const hookHarness = createHarness();
  const controlHarness = createHarness();
  let config = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn }));
  expect(config).toBeDefined();
  config!.onToggle();
  config = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn }));
  const tree = runWithHarness(controlHarness, () => ComposerPersonaToolbarControl({ config: config! }));
  const trigger = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('composer-tool-btn'))[0]!;
  const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
  const getOption = (key: string) => options.find((el) => el.props['data-persona-option'] === key);
  const hasCheck = (el: AnyElement) => collectElements(el, (child) => child.type === IconCheck).length > 0;
  return { config: config!, trigger, options, getOption, hasCheck, hookHarness };
}

describe('Web assistantPersonas settings & Android bridge sync', () => {
  it('normalizes assistantPersonas in product settings and mirrors them in Android config payload', () => {
    expect(DEFAULT_PRODUCT_SETTINGS.assistantPersonas).toEqual([]);

    const normalized = normalizeProductSettings({
      assistantPersonas: [
        {
          id: 'p_1',
          name: 'Architect',
          description: 'Designs clean systems',
          systemInstruction: 'Think in interfaces first.',
          modelId: 'gpt-4o',
          effort: 'high',
          generationParams: { temperature: 0.3 },
          order: 0,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    });
    expect(normalized.assistantPersonas).toHaveLength(1);
    expect(normalized.assistantPersonas![0]!.name).toBe('Architect');

    const payload = buildAndroidConfigUpdatePayload({ assistantPersonas: normalized.assistantPersonas }, normalized);
    expect(payload.assistantPersonas).toHaveLength(1);
    expect((payload.assistantPersonas as Array<{ id: string }>)[0]!.id).toBe('p_1');
  });

  it('preserves assistantId and assistantInstruction in Android overlay mapping and local session patches', () => {
    const mapped = mapAndroidRecordToSession(
      { id: 'sess_1', title: 'Test', createdAt: 1000, updatedAt: 2000, messages: [] },
      { sess_1: { assistantId: 'p_1', assistantInstruction: 'Think in interfaces first.' } },
    );
    expect(mapped.assistantId).toBe('p_1');
    expect(mapped.assistantInstruction).toBe('Think in interfaces first.');

    const patched = applyLocalSessionPatch(mapped, { assistantId: 'p_2', assistantInstruction: 'New instruction' });
    expect(patched.assistantId).toBe('p_2');
    expect(patched.assistantInstruction).toBe('New instruction');
  });
});

describe('ComposerPersonaPicker selection & custom snapshot UI states', () => {
  it('marks Default as selected only when neither a saved persona nor a custom snapshot is active', () => {
    const store = makeStore({ activeSession: {} });
    const { trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(textContent(trigger)).toContain('Persona');
    expect(options).toHaveLength(2);
    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(getOption('custom')).toBeUndefined();
    expect(defaultOpt.props['aria-selected']).toBe(true);
    expect(String(defaultOpt.props.className)).toContain('is-active');
    expect(hasCheck(defaultOpt)).toBe(true);
    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);
  });

  it('shows Custom as the sole selected option when a session has a custom snapshot without assistantId', () => {
    const store = makeStore({
      activeSession: {
        assistantId: undefined,
        assistantInstruction: 'Answer in concise bullet points.',
      },
    });
    const { config, trigger, options, getOption, hasCheck, hookHarness } = renderOpenPicker(store, true);

    expect(textContent(trigger)).toContain('Custom');
    expect(String(trigger.props.className)).toContain('active');
    expect(options).toHaveLength(3);

    const defaultOpt = getOption('default')!;
    const customOpt = getOption('custom')!;
    const reviewerOpt = getOption('p_reviewer')!;

    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(String(defaultOpt.props.className)).not.toContain('is-active');
    expect(hasCheck(defaultOpt)).toBe(false);

    expect(customOpt.props['aria-selected']).toBe(true);
    expect(String(customOpt.props.className)).toContain('is-active');
    expect(hasCheck(customOpt)).toBe(true);
    expect(textContent(customOpt)).toContain('Custom');
    expect(textContent(customOpt)).toContain('Answer in concise bullet points.');

    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);

    // Clicking Custom closes the popover without clearing the snapshot.
    (customOpt.props.onClick as () => void)();
    const afterCustomClick = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn: true }));
    expect(afterCustomClick?.open).toBe(false);
    expect(store.applySessionPatch).not.toHaveBeenCalled();
    expect(config.hasCustomSnapshot).toBe(true);
  });

  it('shows Custom as selected when a session references a deleted persona ID with a preserved snapshot', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_deleted_legacy',
        assistantInstruction: 'Legacy deleted persona instructions.',
      },
    });
    const { trigger, options, getOption, hasCheck } = renderOpenPicker(store, false);

    expect(textContent(trigger)).toContain('自定义角色');
    expect(String(trigger.props.className)).toContain('active');
    expect(options).toHaveLength(3);

    const defaultOpt = getOption('default')!;
    const customOpt = getOption('custom')!;
    const reviewerOpt = getOption('p_reviewer')!;

    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(defaultOpt)).toBe(false);

    expect(customOpt.props['aria-selected']).toBe(true);
    expect(String(customOpt.props.className)).toContain('is-active');
    expect(hasCheck(customOpt)).toBe(true);
    expect(textContent(customOpt)).toContain('自定义角色');
    expect(textContent(customOpt)).toContain('Legacy deleted persona instructions.');

    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);
  });

  it('falls back to Default selected when a session references a deleted persona ID with no snapshot', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_deleted_without_snapshot',
        assistantInstruction: undefined,
      },
    });
    const { config, trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(config.activePersonaName).toBeNull();
    expect(config.hasCustomSnapshot).toBe(false);
    expect(textContent(trigger)).toContain('Persona');
    expect(options).toHaveLength(2);
    expect(getOption('custom')).toBeUndefined();

    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(defaultOpt.props['aria-selected']).toBe(true);
    expect(hasCheck(defaultOpt)).toBe(true);
    expect(reviewerOpt.props['aria-selected']).toBe(false);
  });

  it('marks only the matched saved persona as selected when assistantId matches a saved persona', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_reviewer',
        assistantInstruction: 'Review diffs carefully.',
      },
    });
    const { config, trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(config.activePersonaName).toBe('Code Reviewer');
    expect(config.hasCustomSnapshot).toBe(false);
    expect(textContent(trigger)).toContain('Code Reviewer');
    expect(options).toHaveLength(2);
    expect(getOption('custom')).toBeUndefined();

    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(defaultOpt)).toBe(false);
    expect(reviewerOpt.props['aria-selected']).toBe(true);
    expect(String(reviewerOpt.props.className)).toContain('is-active');
    expect(hasCheck(reviewerOpt)).toBe(true);
  });

  it('keeps WelcomePersonaSelector Default chip selected when selectedAssistantId points to a deleted persona', () => {
    const store = makeStore({ selectedAssistantId: 'p_deleted' });
    const tree = WelcomePersonaSelector({ store, isEn: true });
    const buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons).toHaveLength(2);
    expect(textContent(buttons[0]!)).toBe('Default');
    expect(buttons[0]!.props['aria-pressed']).toBe(true);
    expect(buttons[1]!.props['aria-pressed']).toBe(false);
  });
});

