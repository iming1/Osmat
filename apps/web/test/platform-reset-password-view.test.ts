/**
 * Behavioral regression tests for `ResetPasswordView` (`platform-reset-password-view.test.ts`).
 * Covers permanent reset-token rejection classification, transient/password-validation retry,
 * secondary sign-in escape link, unmount safety during in-flight submit, and success flow.
 * Author: Tanner
 */
import type { FormEvent, ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
  setStateCallsAfterUnmount: number;
  unmounted: boolean;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    effects: [],
    pendingEffects: [],
    setStateCallsAfterUnmount: 0,
    unmounted: false,
  };
}

function renderWithHarness<P>(Component: (props: P) => ReactNode, props: P, h: HookHarness): ReactNode {
  activeHarness = h;
  h.cursor = 0;
  let tree: ReactNode;
  try {
    tree = Component(props);
  } finally {
    activeHarness = null;
  }
  const items = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
  return tree;
}

function unmountHarness(h: HookHarness): void {
  h.unmounted = true;
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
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
        if (h.unmounted) h.setStateCallsAfterUnmount += 1;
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
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { ResetPasswordView } from '../src/components/PlatformVerifyEmailView';

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return acc;
  }
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (typeof node === 'object') {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) acc.push(el);
    if (el.props && 'children' in el.props) {
      findElements(el.props.children as ReactNode, predicate, acc);
    }
  }
  return acc;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object') {
    const el = node as ReactElement<{ children?: ReactNode }>;
    return textContent(el.props?.children);
  }
  return '';
}

function stubResetWindow(hash: string) {
  const replaceState = vi.fn();
  vi.stubGlobal('window', {
    location: { pathname: '/reset-password', search: '', hash },
    history: { replaceState },
  });
  return replaceState;
}

function enterPasswordAndSubmit(
  props: {
    locale: 'zh' | 'en';
    onToggleLocale: () => void;
    themeMode: 'light' | 'dark';
    onToggleTheme: () => void;
  },
  harness: HookHarness,
  password: string,
): void {
  const initialTree = renderWithHarness(ResetPasswordView, props, harness);
  const input = findElements(initialTree, (el) => el.type === 'input' && el.props.id === 'osmat-reset-pw')[0];
  expect(input).toBeDefined();
  (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: password } });

  const updatedTree = renderWithHarness(ResetPasswordView, props, harness);
  const form = findElements(updatedTree, (el) => el.type === 'form')[0];
  expect(form).toBeDefined();
  const fakeEvent = { preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>;
  (form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)(fakeEvent);
}

describe('ResetPasswordView error classification, escape link, and unmount safety', () => {
  const validToken = 'R'.repeat(43);

  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('transitions to invalid with localized error and primary / link on permanent token rejections (400 invalid_password_reset, 404, 410)', async () => {
    const cases: Array<{ status: number; code: string; locale: 'en' | 'zh'; expectedText: string }> = [
      { status: 400, code: 'invalid_password_reset', locale: 'en', expectedText: 'Reset link is invalid or expired.' },
      { status: 400, code: 'invalid_password_reset', locale: 'zh', expectedText: '重置链接无效或已过期' },
      { status: 404, code: 'not_found', locale: 'en', expectedText: 'Request failed (not_found)' },
      { status: 410, code: 'token_expired', locale: 'zh', expectedText: '操作失败（token_expired）' },
    ];

    for (const c of cases) {
      const replaceState = stubResetWindow(`#token=${validToken}`);
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: c.code }), {
            status: c.status,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const harness = createHookHarness();
      const props = { locale: c.locale, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
      enterPasswordAndSubmit(props, harness, 'new-secure-password-123');
      expect(replaceState).toHaveBeenCalledWith(null, '', '/reset-password');
      await flushMicrotasks();

      const tree = renderWithHarness(ResetPasswordView, props, harness);
      expect(findElements(tree, (el) => el.type === 'form')).toHaveLength(0);
      expect(textContent(tree)).toContain(c.expectedText);

      const primaryLinks = findElements(
        tree,
        (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-submit',
      );
      expect(primaryLinks).toHaveLength(1);
      expect(textContent(primaryLinks[0])).toBe(c.locale === 'en' ? 'Back to sign in' : '返回登录');

      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });

  it('stays on ready with inline alert and secondary / link on transient 5xx and TimeoutError', async () => {
    const transientCases: Array<{
      mockFetch: () => typeof fetch;
      locale: 'en' | 'zh';
      expectedAlert: string;
    }> = [
      {
        mockFetch: () => vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'gateway_unreachable' }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          }),
        ),
        locale: 'en',
        expectedAlert: 'Gateway is temporarily unreachable',
      },
      {
        mockFetch: () => vi.fn<typeof fetch>().mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError')),
        locale: 'zh',
        expectedAlert: '连接服务器超时，请检查网络后重试',
      },
      {
        mockFetch: () => vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Failed to fetch')),
        locale: 'en',
        expectedAlert: 'Account service is temporarily unavailable.',
      },
    ];

    for (const c of transientCases) {
      stubResetWindow(`#token=${validToken}`);
      vi.stubGlobal('fetch', c.mockFetch());

      const harness = createHookHarness();
      const props = { locale: c.locale, onToggleLocale: () => {}, themeMode: 'dark' as const, onToggleTheme: () => {} };
      enterPasswordAndSubmit(props, harness, 'new-secure-password-123');
      await flushMicrotasks();

      const tree = renderWithHarness(ResetPasswordView, props, harness);
      expect(findElements(tree, (el) => el.type === 'form')).toHaveLength(1);
      const alerts = findElements(tree, (el) => el.props.role === 'alert');
      expect(alerts).toHaveLength(1);
      expect(textContent(alerts[0])).toContain(c.expectedAlert);

      const escapeLinks = findElements(
        tree,
        (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-link-btn',
      );
      expect(escapeLinks).toHaveLength(1);
      expect(textContent(escapeLinks[0])).toBe(c.locale === 'en' ? 'Back to sign in' : '返回登录');

      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });

  it('stays on ready when server rejects with 400 password-validation errors (invalid_password, password_unchanged)', async () => {
    for (const code of ['invalid_password', 'password_unchanged'] as const) {
      stubResetWindow(`#token=${validToken}`);
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: code }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const harness = createHookHarness();
      const props = { locale: 'en' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
      enterPasswordAndSubmit(props, harness, 'new-secure-password-123');
      await flushMicrotasks();

      const tree = renderWithHarness(ResetPasswordView, props, harness);
      expect(findElements(tree, (el) => el.type === 'form')).toHaveLength(1);
      const alerts = findElements(tree, (el) => el.props.role === 'alert');
      expect(alerts).toHaveLength(1);
      expect(textContent(alerts[0])).toContain(
        code === 'invalid_password' ? 'at least 10 characters' : 'must differ from current password',
      );
      expect(
        findElements(tree, (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-link-btn'),
      ).toHaveLength(1);

      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });

  it('skips state updates when unmounted while confirmPlatformPasswordReset is in flight', async () => {
    for (const settle of ['resolve', 'reject'] as const) {
      stubResetWindow(`#token=${validToken}`);
      let resolveFetch!: (res: Response) => void;
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockImplementationOnce(
          () => new Promise<Response>((res) => {
            resolveFetch = res;
          }),
        ),
      );

      const harness = createHookHarness();
      const props = { locale: 'en' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
      enterPasswordAndSubmit(props, harness, 'new-secure-password-123');

      const savingTree = renderWithHarness(ResetPasswordView, props, harness);
      expect(
        findElements(savingTree, (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-link-btn'),
      ).toHaveLength(1);

      unmountHarness(harness);
      if (settle === 'resolve') {
        resolveFetch(new Response(JSON.stringify({ changed: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
      } else {
        resolveFetch(new Response(JSON.stringify({ error: 'invalid_password_reset' }), { status: 400, headers: { 'content-type': 'application/json' } }));
      }
      await flushMicrotasks();

      expect(harness.setStateCallsAfterUnmount).toBe(0);
      vi.unstubAllGlobals();
    }
  });

  it('transitions to changed with primary / link on successful reset', async () => {
    stubResetWindow(`#token=${validToken}`);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ changed: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    const props = { locale: 'en' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
    enterPasswordAndSubmit(props, harness, 'new-secure-password-123');
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      token: validToken,
      password: 'new-secure-password-123',
    });

    const tree = renderWithHarness(ResetPasswordView, props, harness);
    expect(findElements(tree, (el) => el.type === 'form')).toHaveLength(0);
    expect(textContent(tree)).toContain('Password updated');
    const primaryLinks = findElements(
      tree,
      (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-submit',
    );
    expect(primaryLinks).toHaveLength(1);
    expect(textContent(primaryLinks[0])).toBe('Back to sign in');

    unmountHarness(harness);
  });

  it('renders default invalid subtitle and primary / link when token is malformed', () => {
    stubResetWindow('#token=short');
    const harness = createHookHarness();
    const props = { locale: 'zh' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };

    const tree = renderWithHarness(ResetPasswordView, props, harness);
    expect(findElements(tree, (el) => el.type === 'form')).toHaveLength(0);
    expect(textContent(tree)).toContain('重置链接无效或不完整。');
    expect(
      findElements(tree, (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-submit'),
    ).toHaveLength(1);

    unmountHarness(harness);
  });
});
