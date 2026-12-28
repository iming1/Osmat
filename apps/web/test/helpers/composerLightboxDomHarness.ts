/**
 * Lightweight fake DOM & React element tree helpers for composer popover/lightbox tests.
 * Extracted from `composer-prefs-popover-lightbox.test.ts` to keep test files <= 800 lines.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { vi } from 'vitest';

export class FakeElement {
  tagName: string;
  props: Record<string, unknown>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  disabled: boolean;
  hidden: boolean;
  open = false;
  returnValue = '';
  tabIndex: number;
  isConnected = true;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  private onFocusCb?: (el: FakeElement) => void;

  constructor(tagName: string, props: Record<string, unknown> = {}, onFocusCb?: (el: FakeElement) => void) {
    this.tagName = tagName.toUpperCase();
    this.props = props;
    this.disabled = Boolean(props.disabled);
    this.hidden = Boolean(props.hidden);
    this.tabIndex = typeof props.tabIndex === 'number'
      ? props.tabIndex
      : (this.tagName === 'BUTTON' || this.tagName === 'INPUT' ? 0 : -1);
    this.onFocusCb = onFocusCb;
  }

  hasAttribute(name: string): boolean {
    if (name === 'tabindex') return this.props.tabIndex !== undefined;
    return this.props[name] !== undefined;
  }

  setAttribute(name: string, value: string): void {
    this.props[name] = value;
    if (name === 'open') this.open = true;
  }

  removeAttribute(name: string): void {
    delete this.props[name];
    if (name === 'open') this.open = false;
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch('close', {});
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  focus(): void {
    if (!this.disabled) this.onFocusCb?.(this);
  }

  contains(node: unknown): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }

  getBoundingClientRect() {
    return { left: 100, top: 600, width: 120, height: 32, right: 220, bottom: 632 };
  }

  closest() { return null; }

  addEventListener(type: string, fn: (event: unknown) => void) {
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(fn);
  }

  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown>) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  private matchesSimple(sel: string): boolean {
    const s = sel.trim();
    if (s === 'input[type="search"]:not(:disabled)') return this.tagName === 'INPUT' && this.props.type === 'search' && !this.disabled;
    if (s === 'input[type="range"]:not(:disabled)') return this.tagName === 'INPUT' && this.props.type === 'range' && !this.disabled;
    if (s === 'button:not(:disabled)') return this.tagName === 'BUTTON' && !this.disabled;
    const ariaMatch = s.match(/^button\[(aria-\w+)="true"\]:not\(:disabled\)$/);
    return Boolean(ariaMatch && this.tagName === 'BUTTON' && !this.disabled && String(this.props[ariaMatch[1]!]) === 'true');
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',').map((part) => part.trim());
    const matches: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (parts.some((part) => child.matchesSimple(part))) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

export function setupFakeDom() {
  const docListeners = new Map<string, Set<(event: unknown) => void>>();
  const winListeners = new Map<string, Set<(event: unknown) => void>>();
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  let activeElement: FakeElement | null = null;
  const setActive = (el: FakeElement | null) => { activeElement = el; };
  const makeEl = (tag: string, props?: Record<string, unknown>) => new FakeElement(tag, props, setActive);

  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    body: makeEl('body'),
    documentElement: { style: {} },
    get activeElement() { return activeElement; },
    addEventListener: (t: string, fn: (e: unknown) => void) => (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => docListeners.get(t)?.delete(fn),
    querySelector: () => null,
  });
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    sessionStorage: storage,
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} },
    matchMedia: (query: string) => ({ matches: !query.includes('pointer: coarse') }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: (t: string, fn: (e: unknown) => void) => (winListeners.get(t) ?? winListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => winListeners.get(t)?.delete(fn),
  });

  return { makeEl, getActive: () => activeElement, setActive, storageMap };
}

export function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) { for (const item of cur) walk(item); return; }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      if (el.props && 'children' in el.props) walk(el.props.children);
    }
  };
  walk(node);
  return results;
}

export function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as ReactElement<{ children?: unknown }>;
  return extractText(el.props?.children);
}

export function buildFakeTree(
  node: unknown,
  makeEl: (tag: string, props?: Record<string, unknown>) => FakeElement,
): FakeElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    const wrapper = makeEl('div');
    for (const child of node) {
      const built = buildFakeTree(child, makeEl);
      if (built) wrapper.append(built);
    }
    return wrapper;
  }
  const el = node as ReactElement<Record<string, unknown>> & { ref?: { current: unknown } };
  if (typeof el.type === 'string') {
    const props = el.props ?? {};
    const fake = makeEl(el.type, props);
    const refObj = (props.ref ?? el.ref) as { current: unknown } | undefined;
    if (refObj && typeof refObj === 'object' && 'current' in refObj) refObj.current = fake;
    const appendChild = (c: unknown) => {
      if (Array.isArray(c)) { for (const nested of c) appendChild(nested); return; }
      const built = buildFakeTree(c, makeEl);
      if (built) fake.append(built);
    };
    if (props.children) appendChild(props.children);
    return fake;
  }
  if ((typeof el.type === 'function' || typeof el.type === 'symbol') && el.props) {
    return buildFakeTree(el.props.children, makeEl);
  }
  return null;
}

export function findListeningContainer(node: FakeElement | null): FakeElement | null {
  if (!node) return null;
  if (node.listeners.has('keydown')) return node;
  for (const child of node.children) {
    const found = findListeningContainer(child);
    if (found) return found;
  }
  return null;
}
