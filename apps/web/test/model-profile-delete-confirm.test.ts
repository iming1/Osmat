/**
 * Deleting a saved provider profile also destroys its stored key, so it must be confirmed
 * through Osmat's themed ModalDialog (never native window.confirm).
 * Author: Tanner
 */
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelProviderProfileBar } from '../src/components/ModelProviderProfileBar';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateCursor: number;
  refCursor: number;
}

const h = vi.hoisted(() => ({
  harness: null as HookHarness | null,
  barProps: null as unknown,
  dialogProps: null as {
    open: boolean;
    onClose: () => void;
    titleId: string;
    title: string;
    children: ReactNode;
  } | null,
}));

vi.mock('../src/components/GenerationParamsFields', () => ({ GenerationParamsFields: () => null }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const cur = h.harness;
      if (!cur) return actual.useState(init);
      const idx = cur.stateCursor++;
      if (!(idx in cur.states)) {
        cur.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        cur.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(cur.states[idx] as T) : next;
      };
      return [cur.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const cur = h.harness;
      if (!cur) return actual.useRef(init);
      const idx = cur.refCursor++;
      if (!cur.refs[idx]) cur.refs[idx] = { current: init };
      return cur.refs[idx] as { current: T };
    },
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (h.harness ? fn() : actual.useMemo(fn, deps)),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => (h.harness ? fn : actual.useCallback(fn, deps ?? [])),
    useId: () => (h.harness ? `test-id-${h.harness.refCursor++}` : actual.useId()),
    useEffect: () => {},
  };
});

vi.mock('../src/components/ModelProviderProfileBar', () => ({
  ModelProviderProfileBar: (props: unknown) => {
    h.barProps = props;
    return null;
  },
}));

vi.mock('../src/components/Primitives', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => children ?? null,
  ModalDialog: (props: {
    open: boolean;
    onClose: () => void;
    titleId: string;
    title: string;
    children: ReactNode;
  }) => {
    h.dialogProps = props;
    return null;
  },
}));

import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';
import { createProfileFromPreset } from '../src/state/modelProviderProfiles';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    const rendered = (el.type as (p: Record<string, unknown>) => ReactNode)(el.props);
    collectElements(rendered, out);
    return out;
  }
  if ('type' in el && 'props' in el) {
    out.push(el);
    if (el.props?.children !== undefined) {
      collectElements(el.props.children as ReactNode, out);
    }
  }
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as AnyEl;
  return extractText(el.props?.children as ReactNode);
}

function setup(isEn = true) {
  const nativeConfirm = vi.fn(() => {
    throw new Error('window.confirm must not be called');
  });
  vi.stubGlobal('window', { confirm: nativeConfirm });
  h.harness = { states: [], refs: [], stateCursor: 0, refCursor: 0 };

  const main = { ...createProfileFromPreset('openai', [], true), id: 'prof_main', name: 'Main' };
  const backup = { ...createProfileFromPreset('openai', [], true), id: 'prof_backup', name: 'Backup' };
  const updateSettings = vi.fn(async () => true);
  const refreshBootstrap = vi.fn(async () => {});
  const pushUniqueToast = vi.fn();
  const store = {
    settings: { ...DEFAULT_PRODUCT_SETTINGS, modelProfiles: [main, backup], activeModelProfileId: main.id },
    models: [],
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'browser', workspaceRoot: '' },
    updateSettings,
    refreshBootstrap,
    setSelectedModelId: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;

  const props: ComponentProps<typeof SettingsModelConfigSubView> = {
    store,
    settingsOpen: true,
    isEn,
    baseId: 'model-del-test',
    busy: false,
    busyRef: { current: false },
    setBusy: vi.fn(),
    pushUniqueToast,
    onBack: vi.fn(),
  };

  const render = () => {
    h.harness!.stateCursor = 0;
    h.harness!.refCursor = 0;
    h.barProps = null;
    h.dialogProps = null;
    const tree = SettingsModelConfigSubView(props);
    collectElements(tree);
    return {
      bar: h.barProps as ComponentProps<typeof ModelProviderProfileBar>,
      dialog: h.dialogProps,
    };
  };

  return { nativeConfirm, updateSettings, pushUniqueToast, render };
}

describe('provider profile deletion', () => {
  afterEach(() => {
    h.harness = null;
    h.barProps = null;
    h.dialogProps = null;
    vi.unstubAllGlobals();
  });

  it('opens themed ModalDialog with profile name, key-loss warning, and next active profile notice, and preserves profile on cancel', () => {
    const { nativeConfirm, updateSettings, render } = setup(true);
    let view = render();
    expect(view.dialog).toBeNull();

    view.bar.onDeleteProfile('prof_main');
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();

    view = render();
    expect(view.dialog).not.toBeNull();
    expect(view.dialog!.open).toBe(true);
    expect(view.dialog!.title).toContain('Main');
    const bodyText = extractText(view.dialog!.children);
    expect(bodyText).toContain('saved API key');
    expect(bodyText).toContain('Backup');

    const buttons = collectElements(view.dialog!.children).filter((el) => el.type === 'button');
    const cancelBtn = buttons.find((el) => extractText(el.props.children as ReactNode) === 'Cancel');
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();

    view = render();
    expect(view.dialog).toBeNull();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('deletes only the confirmed non-active profile without switching notice', async () => {
    const { nativeConfirm, updateSettings, render } = setup(true);
    let view = render();

    view.bar.onDeleteProfile('prof_backup');
    view = render();
    expect(view.dialog).not.toBeNull();
    expect(view.dialog!.title).toContain('Backup');
    expect(extractText(view.dialog!.children)).not.toContain('Main');

    const buttons = collectElements(view.dialog!.children).filter((el) => el.type === 'button');
    const deleteBtn = buttons.find((el) => extractText(el.props.children as ReactNode) === 'Delete');
    expect(deleteBtn).toBeDefined();
    (deleteBtn!.props.onClick as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      activeModelProfileId: 'prof_main',
      modelProfiles: [expect.objectContaining({ id: 'prof_main' })],
    }));

    view = render();
    expect(view.dialog).toBeNull();
  });

  it('renders localized Chinese copy for active profile deletion', () => {
    const { render } = setup(false);
    let view = render();
    view.bar.onDeleteProfile('prof_main');
    view = render();

    expect(view.dialog).not.toBeNull();
    expect(view.dialog!.title).toContain('删除 "Main"');
    const bodyText = extractText(view.dialog!.children);
    expect(bodyText).toContain('已存访问密钥');
    expect(bodyText).toContain('Backup');
  });
});
