/**
 * Declarative Plugin Settings saved-secret validation & lifecycle tests.
 * Covers required secret validation, post-save unrelated edits, host-provided savedSecrets,
 * replacement length checks, whitespace-only omission, failed-save retention, optional secret
 * clearing, and pluginId switch / stale save isolation.
 * Author: Tanner
 */
import { isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSettingsFieldDescriptor, PluginSettingsValues } from '@osmat/protocol';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };
type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
  stateDirty: boolean;
};

const harnessState = vi.hoisted(() => ({ active: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return harnessState.active ? ':r0:' : actual.useId();
    },
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prevVal = h.states[idx] as T;
        const nextVal = typeof next === 'function' ? (next as (prev: T) => T)(prevVal) : next;
        if (!Object.is(prevVal, nextVal)) {
          h.states[idx] = nextVal;
          h.stateDirty = true;
        }
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import {
  DeclarativePluginSettingsForm,
  validateDeclarativePluginSettings,
} from '../src/plugins/DeclarativePluginSettingsForm';

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], stateDirty: false };
}

function renderFormTree(
  h: HookHarness,
  props: Parameters<typeof DeclarativePluginSettingsForm>[0],
): ReactElement {
  let tree!: ReactElement;
  for (let pass = 0; pass < 4; pass += 1) {
    h.stateDirty = false;
    harnessState.active = h;
    h.cursor = 0;
    try {
      tree = DeclarativePluginSettingsForm(props) as ReactElement;
    } finally {
      harnessState.active = null;
    }
    const items = h.pendingEffects.splice(0, h.pendingEffects.length);
    for (const item of items) {
      const prev = h.effects[item.index];
      const changed = !prev || !prev.deps || !item.deps || prev.deps.length !== item.deps.length
        || prev.deps.some((v, i) => !Object.is(v, item.deps?.[i]));
      if (changed) {
        prev?.cleanup?.();
        h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
      }
    }
    if (!h.stateDirty) break;
  }
  return tree;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement(node)) {
    out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props?.children !== undefined) collectElements(props.children, out);
  }
  return out;
}

function findElement(
  tree: ReactElement,
  predicate: (el: ReactElement) => boolean,
): ReactElement | undefined {
  return collectElements(tree).find(predicate);
}

function submitForm(tree: ReactElement): void {
  (tree.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: () => {} } as FormEvent);
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const SECRET_FIELDS: PluginSettingsFieldDescriptor[] = [
  { key: 'enabled', type: 'boolean', label: '启用', labelEn: 'Enabled', defaultValue: false },
  {
    key: 'apiKey',
    type: 'secret',
    label: 'API 密钥',
    labelEn: 'API Key',
    required: true,
    minLength: 6,
    maxLength: 32,
  },
  {
    key: 'backupSecret',
    type: 'secret',
    label: '备用密钥',
    labelEn: 'Backup Secret',
    required: false,
    minLength: 4,
  },
];

describe('validateDeclarativePluginSettings savedSecrets support', () => {
  it('rejects empty required secrets when not saved and allows them when listed in savedSecrets', () => {
    const unsavedErrors = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: '', backupSecret: '' },
      true,
    );
    expect(unsavedErrors.apiKey).toBe('API Key is required.');

    expect(
      validateDeclarativePluginSettings(
        SECRET_FIELDS,
        { enabled: true, apiKey: '', backupSecret: '' },
        true,
        ['apiKey'],
      ),
    ).toEqual({});

    expect(
      validateDeclarativePluginSettings(
        SECRET_FIELDS,
        { enabled: true, apiKey: '   ', backupSecret: '' },
        true,
        new Set(['apiKey']),
      ),
    ).toEqual({});
  });

  it('keeps minLength and maxLength validation active for non-empty replacement secrets', () => {
    const tooShort = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: '123', backupSecret: '' },
      true,
      ['apiKey'],
    );
    expect(tooShort.apiKey).toBe('Invalid length for API Key.');

    const tooLong = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: 'x'.repeat(33), backupSecret: '' },
      true,
      new Set(['apiKey']),
    );
    expect(tooLong.apiKey).toBe('Invalid length for API Key.');

    const validReplacement = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: 'sk-valid-123', backupSecret: '' },
      true,
      ['apiKey'],
    );
    expect(validReplacement).toEqual({});
  });
});

describe('DeclarativePluginSettingsForm saved secret tracking', () => {
  it('blocks initial empty required secret, then allows unrelated edits after a successful save', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);
    const props = {
      pluginId: 'secret-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave,
    };

    // 1. Initial submit with missing required secret is blocked
    let tree = renderFormTree(h, props);
    submitForm(tree);
    tree = renderFormTree(h, props);
    expect(onSave).not.toHaveBeenCalled();
    const initialAlert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((initialAlert?.props as { children?: string }).children).toBe('API Key is required.');

    // 2. Enter required secret and save
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-initial-key' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false, apiKey: 'sk-initial-key' }, []);

    // 3. Re-render after save: secret input is blanked, toggle unrelated boolean, and save again
    tree = renderFormTree(h, props);
    const blankedInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    expect((blankedInput?.props as { value?: string }).value).toBe('');

    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);
  });

  it('preserves host-provided savedSecrets, omits whitespace-only secret inputs, and validates replacement lengths', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);
    const props = {
      pluginId: 'host-secret-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      savedSecrets: ['apiKey'],
      isEn: true,
      onSave,
    };

    let tree = renderFormTree(h, props);
    // Whitespace-only input should not overwrite stored secret and should be omitted
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: '    ' },
    });
    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);

    // Non-empty replacement secret still enforces minLength
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });
    const replacementInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (replacementInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'abc' },
    });
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });
    submitForm(tree);
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });

    expect(onSave).toHaveBeenCalledTimes(1);
    const lengthAlert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((lengthAlert?.props as { children?: string }).children).toBe('Invalid length for API Key.');
  });

  it('retains prior saved-secret state when onSave returns false and clears optional secrets only on success', async () => {
    const h = createHookHarness();
    let shouldSucceed = false;
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => shouldSucceed);
    const props = {
      pluginId: 'retry-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      savedSecrets: ['apiKey', 'backupSecret'],
      isEn: true,
      onSave,
    };

    // 1. Mark optional secret for clearing, fail save -> cleared state & draft stay intact
    let tree = renderFormTree(h, props);
    const clearBtn = findElement(
      tree,
      (el) => el.type === 'button' && (el.props as { children?: unknown }).children === 'Clear saved secret',
    );
    expect(clearBtn).toBeDefined();
    (clearBtn!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false }, ['backupSecret']);

    // Input remains disabled (still pending clear) because save returned false
    tree = renderFormTree(h, props);
    const backupInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'backupSecret');
    expect((backupInput?.props as { disabled?: boolean }).disabled).toBe(true);

    // 2. Retry with success -> optional secret is cleared, required apiKey remains saved
    shouldSucceed = true;
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false }, ['backupSecret']);

    tree = renderFormTree(h, { ...props, savedSecrets: ['apiKey'] });
    const backupAfterSuccess = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'backupSecret');
    expect((backupAfterSuccess?.props as { disabled?: boolean }).disabled).toBe(false);

    // Subsequent unrelated edit still passes because required apiKey stayed saved
    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, { ...props, savedSecrets: ['apiKey'] });
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(3);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);
  });

  it('does not mark an unsaved required secret as saved when onSave fails', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async () => false);
    const props = {
      pluginId: 'fail-initial-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave,
    };

    let tree = renderFormTree(h, props);
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-failed-save' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(1);

    // Clear the input back to empty and submit -> must still fail required validation
    tree = renderFormTree(h, props);
    const apiAfterFail = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiAfterFail!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: '' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    tree = renderFormTree(h, props);

    expect(onSave).toHaveBeenCalledTimes(1);
    const alert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alert?.props as { children?: string }).children).toBe('API Key is required.');
  });

  it('resets saved secrets on pluginId switch and ignores stale resolves from the previous plugin', async () => {
    const h = createHookHarness();
    let resolvePending!: (ok: boolean) => void;
    const pendingSave = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });
    const saveB = vi.fn(async () => true);

    // Start saving a required secret on plugin-a
    let tree = renderFormTree(h, {
      pluginId: 'plugin-a',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: () => pendingSave,
    });
    const inputA = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (inputA!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-plugin-a-secret' },
    });
    tree = renderFormTree(h, {
      pluginId: 'plugin-a',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: () => pendingSave,
    });
    submitForm(tree);

    // Switch to plugin-b (which has no saved secret) before plugin-a's save resolves
    const propsB = {
      pluginId: 'plugin-b',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: saveB,
    };
    tree = renderFormTree(h, propsB);

    // Resolve plugin-a's stale save as true
    resolvePending(true);
    await pendingSave;
    await flushMicrotasks();

    // Submitting plugin-b without entering apiKey must still be rejected
    tree = renderFormTree(h, propsB);
    submitForm(tree);
    tree = renderFormTree(h, propsB);

    expect(saveB).not.toHaveBeenCalled();
    const alertB = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alertB?.props as { children?: string }).children).toBe('API Key is required.');
  });

  it('derives saved secrets from non-empty initialValues and adopts clean savedSecrets baseline updates', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);

    // Non-empty secret in initialValues marks apiKey as saved without echoing it into the input
    let tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false, apiKey: 'sk-preloaded' },
      isEn: true,
      onSave,
    });
    const input = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    expect((input?.props as { value?: string }).value).toBe('');

    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false, apiKey: 'sk-preloaded' },
      isEn: true,
      onSave,
    });
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);

    // Clean form adopts updated savedSecrets baseline from host (e.g. secret removed externally)
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: true },
      savedSecrets: [],
      isEn: true,
      onSave,
    });
    submitForm(tree);
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: true },
      savedSecrets: [],
      isEn: true,
      onSave,
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const alert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alert?.props as { children?: string }).children).toBe('API Key is required.');
  });
});
