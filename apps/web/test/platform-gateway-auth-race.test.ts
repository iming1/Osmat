/**
 * Behavioral Regression Tests for Gateway Auth Submission Race & Mode-Switch Guards
 * (`platform-gateway-auth-race.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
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
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import type { PlatformAccountView } from '../src/lib/platformGateway';
import { AccountGateView } from '../src/components/PlatformGatewayShell';

function renderWithHarness<P>(Component: (props: P) => ReactElement, props: P, harness: HookHarness): ReactElement {
  harness.cursor = 0;
  harness.pendingEffects = [];
  activeHarness = harness;
  let tree: ReactElement;
  try {
    tree = Component(props);
  } finally {
    activeHarness = null;
  }
  for (const eff of harness.pendingEffects) {
    const prev = harness.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      harness.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  return tree;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if ('type' in el && 'props' in el) {
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) findElements(el.props.children, predicate, out);
  }
  return out;
}

function textContent(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in (node as ReactElement<Record<string, unknown>>)) {
    return textContent((node as ReactElement<Record<string, unknown>>).props.children);
  }
  return '';
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAccount(email: string): PlatformAccountView {
  return {
    user: { user_id: 'u1', email, display_name: 'Admin', status: 'active', created_at: '2026-12-26T00:00:00Z' },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: { max_devices: 5, max_concurrent_tasks: 5, history_days: 90, remote_tasks: true, team_members: 5 },
  };
}

function makeProps(onAuthenticated = vi.fn(), locale: 'zh' | 'en' = 'zh') {
  return {
    locale,
    onToggleLocale: () => {},
    themeMode: 'light' as const,
    onToggleTheme: () => {},
    onAuthenticated,
  };
}

async function bootGate(needsSetup: boolean, nextRequest: () => Promise<Response>, onAuthenticated = vi.fn(), locale: 'zh' | 'en' = 'zh') {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse({ needs_setup: needsSetup }))
    .mockImplementationOnce(nextRequest);
  vi.stubGlobal('fetch', fetchMock);
  const harness = createHookHarness();
  const props = makeProps(onAuthenticated, locale);
  renderWithHarness(AccountGateView, props, harness);
  await flushMicrotasks();
  const tree = renderWithHarness(AccountGateView, props, harness);
  return { fetchMock, harness, props, tree };
}

function fillSignInCredentials(
  tree: ReactElement,
  harness: HookHarness,
  props: ReturnType<typeof makeProps>,
  email = 'admin@example.com',
  password = 'correct-horse-123',
): ReactElement {
  (findElements(tree, (el) => el.props.id === 'osmat-login-email')[0].props.onChange as (e: { target: { value: string } }) => void)({
    target: { value: email },
  });
  (findElements(tree, (el) => el.props.id === 'osmat-login-password')[0].props.onChange as (e: { target: { value: string } }) => void)({
    target: { value: password },
  });
  return renderWithHarness(AccountGateView, props, harness);
}

describe('AccountGateView auth submission race and mode-switch guards', () => {
  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('disables Forgot password? button while submitSignIn is in flight and re-enables on normal settlement', async () => {
    let resolveLogin!: (res: Response) => void;
    const { harness, props, tree: initialTree } = await bootGate(
      false,
      () => new Promise<Response>((resolve) => { resolveLogin = resolve; }),
    );
    const readyTree = fillSignInCredentials(initialTree, harness, props);
    const linkBtnBefore = findElements(readyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    expect(linkBtnBefore.props.disabled).toBe(false);

    const submitForm = findElements(readyTree, (el) => el.type === 'form')[0];
    const pendingSubmit = (submitForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

    const busyTree = renderWithHarness(AccountGateView, props, harness);
    const busyLinkBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    const busySubmitBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')[0];
    expect(busySubmitBtn.props.disabled).toBe(true);
    expect(busyLinkBtn.props.disabled).toBe(true);

    resolveLogin(jsonResponse({ error: 'invalid_credentials' }, 401));
    await pendingSubmit;
    await flushMicrotasks();

    const settledTree = renderWithHarness(AccountGateView, props, harness);
    const settledLinkBtn = findElements(settledTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    const settledSubmitBtn = findElements(settledTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')[0];
    expect(settledSubmitBtn.props.disabled).toBe(false);
    expect(settledLinkBtn.props.disabled).toBe(false);
    expect(textContent(findElements(settledTree, (el) => el.props.role === 'alert')[0])).toBe('邮箱或密码不正确');

    unmountHarness(harness);
  });

  it('disables Back to sign in button while submitForgot is in flight and re-enables on normal settlement', async () => {
    let resolveForgot!: (res: Response) => void;
    const { harness, props, tree: initialTree } = await bootGate(
      false,
      () => new Promise<Response>((resolve) => { resolveForgot = resolve; }),
    );

    // Switch to forgot mode
    const toForgotBtn = findElements(initialTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    (toForgotBtn.props.onClick as () => void)();
    let forgotTree = renderWithHarness(AccountGateView, props, harness);
    (findElements(forgotTree, (el) => el.props.id === 'osmat-forgot-email')[0].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'admin@example.com' },
    });
    forgotTree = renderWithHarness(AccountGateView, props, harness);

    const backBtnBefore = findElements(forgotTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    expect(backBtnBefore.props.disabled).toBe(false);

    const forgotForm = findElements(forgotTree, (el) => el.type === 'form')[0];
    const pendingSubmit = (forgotForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

    const busyTree = renderWithHarness(AccountGateView, props, harness);
    const busyBackBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    const busySubmitBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')[0];
    expect(busySubmitBtn.props.disabled).toBe(true);
    expect(busyBackBtn.props.disabled).toBe(true);

    resolveForgot(jsonResponse({ ok: true }, 200));
    await pendingSubmit;
    await flushMicrotasks();

    const settledTree = renderWithHarness(AccountGateView, props, harness);
    const settledBackBtn = findElements(settledTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    expect(settledBackBtn.props.disabled).toBe(false);
    expect(textContent(findElements(settledTree, (el) => el.props.className === 'osmat-auth-alert is-ok')[0])).toContain('重置邮件已发送');

    unmountHarness(harness);
  });

  it('suppresses stale submitSignIn 401 rejection after mode switch without leaking alerts or touching busy', async () => {
    let resolveLogin!: (res: Response) => void;
    const onAuthenticated = vi.fn();
    const { harness, props, tree: initialTree } = await bootGate(
      false,
      () => new Promise<Response>((resolve) => { resolveLogin = resolve; }),
      onAuthenticated,
    );
    const readyTree = fillSignInCredentials(initialTree, harness, props);
    const submitForm = findElements(readyTree, (el) => el.type === 'form')[0];
    const pendingSubmit = (submitForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

    // Defense in depth: even if mode-switch handler is invoked while login is pending, submitReqIdRef invalidates it.
    const busyTree = renderWithHarness(AccountGateView, props, harness);
    const toForgotBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    (toForgotBtn.props.onClick as () => void)();
    const stateAfterSwitch = harness.states.slice();

    resolveLogin(jsonResponse({ error: 'invalid_credentials' }, 401));
    await pendingSubmit;
    await flushMicrotasks();

    expect(harness.states).toEqual(stateAfterSwitch);
    expect(onAuthenticated).not.toHaveBeenCalled();

    const forgotTree = renderWithHarness(AccountGateView, props, harness);
    expect(textContent(findElements(forgotTree, (el) => el.props.id === 'osmat-auth-heading')[0])).toBe('找回密码');
    expect(findElements(forgotTree, (el) => el.props.role === 'alert')).toHaveLength(0);

    unmountHarness(harness);
  });

  it('suppresses stale submitSignIn resolution after mode switch without invoking onAuthenticated or clearing busy', async () => {
    let resolveLogin!: (res: Response) => void;
    const onAuthenticated = vi.fn();
    const { harness, props, tree: initialTree } = await bootGate(
      false,
      () => new Promise<Response>((resolve) => { resolveLogin = resolve; }),
      onAuthenticated,
    );
    const readyTree = fillSignInCredentials(initialTree, harness, props);
    const submitForm = findElements(readyTree, (el) => el.type === 'form')[0];
    const pendingSubmit = (submitForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

    const busyTree = renderWithHarness(AccountGateView, props, harness);
    const toForgotBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
    (toForgotBtn.props.onClick as () => void)();
    const stateAfterSwitch = harness.states.slice();

    resolveLogin(jsonResponse(makeAccount('admin@example.com'), 200));
    await pendingSubmit;
    await flushMicrotasks();

    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(harness.states).toEqual(stateAfterSwitch);

    unmountHarness(harness);
  });

  it('suppresses stale submitSignIn resolution and 409 admin_already_exists rejection after unmount', async () => {
    // Case 1: Late success after unmount must not invoke onAuthenticated or mutate state
    {
      let resolveLogin!: (res: Response) => void;
      const onAuthenticated = vi.fn();
      const { harness, props, tree: initialTree } = await bootGate(
        false,
        () => new Promise<Response>((resolve) => { resolveLogin = resolve; }),
        onAuthenticated,
      );
      const readyTree = fillSignInCredentials(initialTree, harness, props);
      const submitForm = findElements(readyTree, (el) => el.type === 'form')[0];
      const pendingSubmit = (submitForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

      unmountHarness(harness);
      const stateAfterUnmount = harness.states.slice();

      resolveLogin(jsonResponse(makeAccount('admin@example.com'), 200));
      await pendingSubmit;
      await flushMicrotasks();

      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(harness.states).toEqual(stateAfterUnmount);
      vi.unstubAllGlobals();
    }

    // Case 2: Late 409 admin_already_exists after unmount must not mutate needsSetup, error, errorField, or busy
    {
      let resolveSetup!: (res: Response) => void;
      const onAuthenticated = vi.fn();
      const { harness, props, tree: initialTree } = await bootGate(
        true,
        () => new Promise<Response>((resolve) => { resolveSetup = resolve; }),
        onAuthenticated,
      );
      const readyTree = fillSignInCredentials(initialTree, harness, props);
      const submitForm = findElements(readyTree, (el) => el.type === 'form')[0];
      const pendingSubmit = (submitForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

      unmountHarness(harness);
      const stateAfterUnmount = harness.states.slice();

      resolveSetup(jsonResponse({ error: 'admin_already_exists' }, 409));
      await pendingSubmit;
      await flushMicrotasks();

      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(harness.states).toEqual(stateAfterUnmount);
      expect(harness.states[0]).toBe(true);
    }
  });

  it('suppresses stale submitForgot resolution and rejection after mode switch or unmount', async () => {
    for (const scenario of ['switch-resolve', 'switch-reject', 'unmount-resolve', 'unmount-reject'] as const) {
      let resolveForgot!: (res: Response) => void;
      const { harness, props, tree: initialTree } = await bootGate(
        false,
        () => new Promise<Response>((resolve) => { resolveForgot = resolve; }),
      );

      const toForgotBtn = findElements(initialTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
      (toForgotBtn.props.onClick as () => void)();
      let forgotTree = renderWithHarness(AccountGateView, props, harness);
      (findElements(forgotTree, (el) => el.props.id === 'osmat-forgot-email')[0].props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'admin@example.com' },
      });
      forgotTree = renderWithHarness(AccountGateView, props, harness);

      const forgotForm = findElements(forgotTree, (el) => el.type === 'form')[0];
      const pendingSubmit = (forgotForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });

      const busyTree = renderWithHarness(AccountGateView, props, harness);
      if (scenario.startsWith('switch')) {
        const backBtn = findElements(busyTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')[0];
        (backBtn.props.onClick as () => void)();
      } else {
        unmountHarness(harness);
      }
      const stateBeforeSettle = harness.states.slice();

      if (scenario.endsWith('resolve')) {
        resolveForgot(jsonResponse({ ok: true }, 200));
      } else {
        resolveForgot(jsonResponse({ error: 'email_delivery_failed' }, 502));
      }
      await pendingSubmit;
      await flushMicrotasks();

      expect(harness.states).toEqual(stateBeforeSettle);

      if (scenario.startsWith('switch')) {
        const signInTree = renderWithHarness(AccountGateView, props, harness);
        expect(textContent(findElements(signInTree, (el) => el.props.id === 'osmat-auth-heading')[0])).toBe('登录 Osmat');
        expect(findElements(signInTree, (el) => el.props.role === 'alert')).toHaveLength(0);
        expect(findElements(signInTree, (el) => el.props.className === 'osmat-auth-alert is-ok')).toHaveLength(0);
        unmountHarness(harness);
      }
      vi.unstubAllGlobals();
    }
  });
});
