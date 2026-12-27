/**
 * Bilingual WCAG 2.2 SC 4.1.2 Menu Ownership & Naming Regression Tests
 * (`a11y-menu-ownership-and-naming.test.ts`).
 * Covers:
 * 1. `RemoteModelControl` / `RemoteModelList` (with and without explicit model lists):
 *    `.composer-ctx-empty` rendered outside `role="menu"` as a sibling `role="note"`,
 *    all direct semantic menu children are `menuitemradio`, and `role="menu"` has an accessible name.
 * 2. `ComposerRemoteLaunchPermissionControl`: inner `.composer-ws-list` marked `role="none"`,
 *    direct semantic ownership of `menuitemradio` items, localized `aria-label`, and single Escape handling.
 * 3. `AgentHubComposerPopover` (`perm` mode): localized `aria-label` and direct `menuitemradio` children.
 * 4. `LocalSessionActions`, `RemoteSessionRowMenu`, and `SessionExportMenu`: localized `aria-label`
 *    on every `role="menu"` popover and direct `menuitem` children in both English and Chinese.
 * 5. Shared `buildMenuContainerProps` / `handleMenuNavigationKeyDown` / `useMenuPopoverKeyboard`:
 *    ArrowDown/ArrowUp/Home/End navigation for `menuitem`, `menuitemradio`, and `menuitemcheckbox`
 *    (skipping disabled buttons), `{ preventScroll: true }`, and CJK IME composition guard.
 * Author: Tanner
 */
import { Fragment, isValidElement, type Context, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useId: () => (harnessBox.current ? ':r-menu-a11y:' : actual.useId()),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (node: ReactNode) => node };
});

import {
  AgentHubComposerPopover,
  ComposerRemoteLaunchPermissionControl,
  RemoteModelControl,
} from '../src/components/ComposerRemoteControls';
import { LocalSessionActions } from '../src/components/LocalSessionActions';
import { RemoteSessionRowMenu, SessionExportMenu } from '../src/components/SessionExportMenu';
import { I18nContext, getMessages } from '../src/i18n/messages';
import {
  buildMenuContainerProps,
  handleMenuNavigationKeyDown,
} from '../src/utils/useAccessibleOverlay';
import {
  collectElements,
  findElement,
  installFakeDocument,
  makeKeyEvent,
  makeLocalActions,
  makeLocalSession,
  type AnyEl,
} from './a11y-sidebar-test-helpers';

const VALID_MENU_CHILD_ROLES = new Set([
  'menuitem',
  'menuitemradio',
  'menuitemcheckbox',
  'group',
  'separator',
]);

function createHarness(locale: 'zh' | 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function expandComponents(node: ReactNode, locale: 'zh' | 'en'): ReactNode {
  if (Array.isArray(node)) return node.map((child) => expandComponents(child, locale));
  if (!isValidElement(node)) return node;
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    const subHarness = createHarness(locale);
    const rendered = renderWithHarness(subHarness, () => (el.type as (p: Record<string, unknown>) => ReactNode)(el.props));
    return expandComponents(rendered, locale);
  }
  if (el.props && 'children' in el.props) {
    return { ...el, props: { ...el.props, children: expandComponents(el.props.children as ReactNode, locale) } };
  }
  return el;
}

function collectDirectSemanticMenuChildren(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectDirectSemanticMenuChildren(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  const role = el.props?.role;
  if (el.type === Fragment || role === 'none' || role === 'presentation') {
    if (el.props && 'children' in el.props) {
      collectDirectSemanticMenuChildren(el.props.children as ReactNode, out);
    }
    return out;
  }
  out.push(el);
  return out;
}

function assertAccessibleMenus(tree: ReactNode, expectedItemRole: 'menuitem' | 'menuitemradio'): AnyEl[] {
  const menus = collectElements(tree, (el) => el.props?.role === 'menu');
  expect(menus.length).toBeGreaterThan(0);
  for (const menu of menus) {
    const label = typeof menu.props['aria-label'] === 'string' ? menu.props['aria-label'].trim() : '';
    const labelledBy = typeof menu.props['aria-labelledby'] === 'string' ? menu.props['aria-labelledby'].trim() : '';
    expect(label.length > 0 || labelledBy.length > 0).toBe(true);
    expect(menu.props.tabIndex).toBe(-1);
    const semanticChildren = collectDirectSemanticMenuChildren(menu.props.children as ReactNode);
    expect(semanticChildren.length).toBeGreaterThan(0);
    for (const child of semanticChildren) {
      expect(VALID_MENU_CHILD_ROLES.has(String(child.props?.role ?? ''))).toBe(true);
      expect(child.props?.role).toBe(expectedItemRole);
    }
  }
  return menus;
}

function installFakeWindow() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: {
      width: 1280,
      height: 800,
      offsetTop: 0,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    matchMedia: () => ({ matches: true }),
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  });
}

class MenuFakeItem {
  readonly role: string;
  readonly disabled: boolean;
  focusCalls: Array<unknown> = [];
  constructor(role: string, disabled = false) {
    this.role = role;
    this.disabled = disabled;
  }
  focus(options?: unknown): void {
    this.focusCalls.push(options);
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
}

class MenuFakeContainer {
  readonly items: MenuFakeItem[];
  constructor(items: MenuFakeItem[]) {
    this.items = items;
  }
  querySelectorAll(selector: string): MenuFakeItem[] {
    const allowedRoles = new Set<string>();
    if (selector.includes('[role="menuitem"]')) allowedRoles.add('menuitem');
    if (selector.includes('[role="menuitemradio"]')) allowedRoles.add('menuitemradio');
    if (selector.includes('[role="menuitemcheckbox"]')) allowedRoles.add('menuitemcheckbox');
    return this.items.filter((item) => allowedRoles.has(item.role) && !item.disabled);
  }
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderRemoteModelListTree(
  locale: 'zh' | 'en',
  props: {
    agentLabel: string;
    selectedModelId: string;
    modelOptions: ReadonlyArray<{ id: string; displayName: string }>;
  },
): ReactNode {
  const controlEl = RemoteModelControl({
    agentLabel: props.agentLabel,
    selectedModelId: props.selectedModelId,
    effort: '',
    supportedEfforts: undefined,
    modelOptions: props.modelOptions,
    open: true,
    isEn: locale === 'en',
    isMobile: false,
    composerCardRef: { current: null },
    onToggle: () => {},
    onSelectModel: () => {},
    onSelectEffort: () => {},
  }) as unknown as { props: { children: (back: () => void) => ReactNode } };
  return expandComponents(controlEl.props.children(() => {}), locale);
}

describe.each(['en', 'zh'] as const)('WCAG 2.2 SC 4.1.2 menu ownership & naming (%s)', (locale) => {
  const isEn = locale === 'en';

  it('renders RemoteModelList with explicit models as valid role="menu" without empty note', () => {
    installFakeDocument();
    installFakeWindow();
    const tree = renderRemoteModelListTree(locale, {
      agentLabel: 'Codex',
      selectedModelId: 'gpt-5',
      modelOptions: [
        { id: '', displayName: isEn ? 'Default' : '默认模型' },
        { id: 'gpt-5', displayName: 'GPT-5' },
      ],
    });

    const menus = assertAccessibleMenus(tree, 'menuitemradio');
    expect(menus[0]!.props['aria-label']).toBe('Codex');
    expect(findElement(tree, (el) => el.props?.className === 'composer-ctx-empty')).toBeNull();
  });

  it('renders RemoteModelList empty-state note as a sibling outside role="menu"', () => {
    installFakeDocument();
    installFakeWindow();
    const tree = renderRemoteModelListTree(locale, {
      agentLabel: 'Claude Code',
      selectedModelId: '',
      modelOptions: [{ id: '', displayName: isEn ? 'Default' : '默认模型' }],
    });

    const menus = assertAccessibleMenus(tree, 'menuitemradio');
    expect(menus[0]!.props['aria-label']).toBe('Claude Code');
    const noteOutside = findElement(tree, (el) => el.props?.className === 'composer-ctx-empty');
    expect(noteOutside).not.toBeNull();
    expect(noteOutside!.props.role).toBe('note');
    expect(findElement(menus[0]!, (el) => el.props?.className === 'composer-ctx-empty')).toBeNull();
  });

  it('marks .composer-ws-list with role="none" in ComposerRemoteLaunchPermissionControl and names menu', () => {
    installFakeDocument();
    installFakeWindow();
    const h = createHarness(locale);
    const onCloseMenu = vi.fn();
    const tree = renderWithHarness(h, () =>
      ComposerRemoteLaunchPermissionControl({
        permissionMode: 'default',
        openMenu: 'remote-permission',
        isEn,
        isMobile: false,
        composerCardRef: { current: null },
        onToggleMenu: () => {},
        onSelectPermission: () => {},
        onCloseMenu,
      }),
    );

    const menus = assertAccessibleMenus(tree, 'menuitemradio');
    expect(menus[0]!.props['aria-label']).toBe(isEn ? 'Permission mode' : '权限模式');
    const listWrap = findElement(menus[0]!, (el) => el.props?.className === 'composer-ws-list');
    expect(listWrap).not.toBeNull();
    expect(listWrap!.props.role).toBe('none');

    const escEvent = makeKeyEvent('Escape');
    (menus[0]!.props.onKeyDown as (ev: unknown) => void)(escEvent);
    expect(escEvent.preventDefault).not.toHaveBeenCalled();
    expect(onCloseMenu).not.toHaveBeenCalled();
    unmountHarness(h);
  });

  it('keeps AgentHubComposerPopover perm mode on the shared named menu contract', () => {
    installFakeDocument();
    installFakeWindow();
    const h = createHarness(locale);
    const tree = renderWithHarness(h, () =>
      AgentHubComposerPopover({
        openPopover: 'perm',
        popoverRef: { current: null },
        popoverStyle: { position: 'fixed', left: 12, bottom: 92 },
        isEn,
        permissionMode: 'default',
        onUploadImages: () => {},
        onUploadFiles: () => {},
        onSelectPermission: () => {},
        onClose: () => {},
      }),
    );

    const menus = assertAccessibleMenus(tree, 'menuitemradio');
    expect(menus[0]!.props['aria-label']).toBe(isEn ? 'Permission mode' : '权限模式');
    unmountHarness(h);
  });

  it('gives LocalSessionActions role="menu" a localized session-specific aria-label', () => {
    installFakeDocument();
    const h = createHarness(locale);
    const session = makeLocalSession({ title: 'Release checklist' });
    const store = makeLocalActions();

    let tree = renderWithHarness(h, () => LocalSessionActions({ session, store, onRename: () => {} }));
    flushEffects(h);
    const trigger = findElement(tree, (el) => el.props?.['aria-haspopup'] === 'menu');
    expect(trigger).not.toBeNull();
    (trigger!.props.onClick as () => void)();

    tree = renderWithHarness(h, () => LocalSessionActions({ session, store, onRename: () => {} }));
    flushEffects(h);
    const menus = assertAccessibleMenus(tree, 'menuitem');
    expect(menus[0]!.props['aria-label']).toBe(
      isEn ? 'More actions for Release checklist' : 'Release checklist 的更多操作',
    );
    unmountHarness(h);
  });

  it('gives RemoteSessionRowMenu and SessionExportMenu localized aria-label on role="menu"', () => {
    installFakeDocument();
    const rowHarness = createHarness(locale);
    let rowTree = renderWithHarness(rowHarness, () =>
      RemoteSessionRowMenu({
        title: 'Release checklist',
        showArchived: false,
        onExport: () => {},
        onToggleArchive: () => {},
      }),
    );
    flushEffects(rowHarness);
    const rowTrigger = findElement(rowTree, (el) => el.props?.['aria-haspopup'] === 'menu');
    (rowTrigger!.props.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    rowTree = renderWithHarness(rowHarness, () =>
      RemoteSessionRowMenu({
        title: 'Release checklist',
        showArchived: false,
        onExport: () => {},
        onToggleArchive: () => {},
      }),
    );
    flushEffects(rowHarness);
    const rowMenus = assertAccessibleMenus(rowTree, 'menuitem');
    expect(rowMenus[0]!.props['aria-label']).toBe(
      isEn ? 'More actions for Release checklist' : 'Release checklist 的更多操作',
    );
    unmountHarness(rowHarness);

    const exportHarness = createHarness(locale);
    let exportTree = renderWithHarness(exportHarness, () =>
      SessionExportMenu({ variant: 'pill', onSelectAction: () => {} }),
    );
    flushEffects(exportHarness);
    const exportTrigger = findElement(exportTree, (el) => el.props?.['aria-haspopup'] === 'menu');
    (exportTrigger!.props.onClick as () => void)();
    exportTree = renderWithHarness(exportHarness, () =>
      SessionExportMenu({ variant: 'pill', onSelectAction: () => {} }),
    );
    flushEffects(exportHarness);
    const exportMenus = assertAccessibleMenus(exportTree, 'menuitem');
    expect(exportMenus[0]!.props['aria-label']).toBe(getMessages(locale).exportMenuAria);
    unmountHarness(exportHarness);
  });
});

describe('Shared menu keyboard navigation & IME composition guard', () => {
  it.each(['menuitem', 'menuitemradio', 'menuitemcheckbox'] as const)(
    'navigates %s items with ArrowDown, ArrowUp, Home, and End while skipping disabled items',
    (itemRole) => {
      const fakeDoc = installFakeDocument();
      const first = new MenuFakeItem(itemRole);
      const disabled = new MenuFakeItem(itemRole, true);
      const second = new MenuFakeItem(itemRole);
      const third = new MenuFakeItem(itemRole);
      const container = new MenuFakeContainer([first, disabled, second, third]);
      const menuProps = buildMenuContainerProps({ ariaLabel: 'Test menu' });

      expect(menuProps.role).toBe('menu');
      expect(menuProps.tabIndex).toBe(-1);
      expect(menuProps['aria-label']).toBe('Test menu');
      expect('aria-labelledby' in menuProps).toBe(false);

      first.focus();
      const down1 = makeKeyEvent('ArrowDown', { currentTarget: container, target: first });
      menuProps.onKeyDown(down1 as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(down1.preventDefault).toHaveBeenCalledTimes(1);
      expect(fakeDoc.activeElement).toBe(second);
      expect(second.focusCalls.at(-1)).toEqual({ preventScroll: true });

      const endEv = makeKeyEvent('End', { currentTarget: container, target: second });
      menuProps.onKeyDown(endEv as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(fakeDoc.activeElement).toBe(third);

      const wrapDown = makeKeyEvent('ArrowDown', { currentTarget: container, target: third });
      menuProps.onKeyDown(wrapDown as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(fakeDoc.activeElement).toBe(first);

      const wrapUp = makeKeyEvent('ArrowUp', { currentTarget: container, target: first });
      menuProps.onKeyDown(wrapUp as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(fakeDoc.activeElement).toBe(third);

      const homeEv = makeKeyEvent('Home', { currentTarget: container, target: third });
      menuProps.onKeyDown(homeEv as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(fakeDoc.activeElement).toBe(first);
      expect(disabled.focusCalls).toHaveLength(0);
    },
  );

  it('ignores navigation during IME composition and supports ariaLabelledBy', () => {
    const fakeDoc = installFakeDocument();
    const first = new MenuFakeItem('menuitemradio');
    const second = new MenuFakeItem('menuitemradio');
    const container = new MenuFakeContainer([first, second]);
    first.focus();

    const labelledProps = buildMenuContainerProps({ ariaLabelledBy: 'menu-heading-id' });
    expect(labelledProps['aria-labelledby']).toBe('menu-heading-id');
    expect('aria-label' in labelledProps).toBe(false);

    for (const imeEvent of [
      makeKeyEvent('ArrowDown', { currentTarget: container, target: first, nativeEvent: { isComposing: true, keyCode: 0 } }),
      makeKeyEvent('Process', { currentTarget: container, target: first }),
      makeKeyEvent('ArrowDown', { currentTarget: container, target: first, nativeEvent: { isComposing: false, keyCode: 229 } }),
    ]) {
      expect(handleMenuNavigationKeyDown(imeEvent as unknown as ReactKeyboardEvent<HTMLElement>)).toBe(false);
      expect(imeEvent.preventDefault).not.toHaveBeenCalled();
      expect(fakeDoc.activeElement).toBe(first);
    }
  });
});
