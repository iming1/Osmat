import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlashCommandDocument } from '@osmat/protocol';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

function makeCommand(id: string, overrides?: Partial<SlashCommandDocument>): SlashCommandDocument {
  return {
    id,
    description: `Desc ${id}`,
    body: `Body ${id}`,
    scope: 'global',
    filePath: `~/.Osmat/commands/${id}.md`,
    ...overrides,
  };
}

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return '';
}

async function flushAsync(ticks = 6): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createReactHookHarness() {
  const states: Array<{ value: unknown }> = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => ':cmd-race:',
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx] as { current: T };
      },
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = factory();
          memos[idx] = { deps, value };
          return value;
        }
        return prev.value as T;
      },
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        const prev = callbacks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          callbacks[idx] = { deps, fn };
          return fn;
        }
        return prev.fn as T;
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            const cleanup = effect();
            effects[idx] = { deps, cleanup };
          });
        }
      },
    };
  });

  return {
    runRender<T>(fn: () => T): T {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const result = fn();
      const toRun = pendingEffects.slice();
      pendingEffects = [];
      for (const effect of toRun) effect();
      return result;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('useProductCommandsState stale workspace mutation guard', () => {
  it.each([
    { op: 'patch' as const, ok: true },
    { op: 'patch' as const, ok: false },
    { op: 'delete' as const, ok: true },
    { op: 'delete' as const, ok: false },
  ])('ignores stale workspace A $op response (ok=$ok) after switching to workspace B', async ({ op, ok }) => {
    vi.resetModules();
    const harness = createReactHookHarness();
    const wsACommands = [makeCommand('deploy', { body: 'WS-A body' }), makeCommand('a-only', { scope: 'project' })];
    const wsBCommands = [makeCommand('deploy', { body: 'WS-B body' }), makeCommand('b-only', { scope: 'project' })];
    const staleACommands = [makeCommand('deploy', { body: 'STALE A RESPONSE' }), makeCommand('a-only', { scope: 'project' })];
    const pendingMutation = createDeferred<Response>();

    const [{ fetchProductBootstrap }, { useProductCommandsState }] = await Promise.all([
      import('../src/state/productApiClient'),
      import('../src/state/productCommandsApi'),
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} })),
    );
    expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/v1/commands')) {
          if (url.includes(encodeURIComponent('/tmp/ws-b'))) {
            return Response.json({ ok: true, commands: wsBCommands });
          }
          return Response.json({ ok: true, commands: wsACommands });
        }
        if ((op === 'patch' && method === 'PATCH') || (op === 'delete' && method === 'DELETE')) {
          return pendingMutation.promise;
        }
        return Response.json({ ok: true, commands: wsBCommands });
      }),
    );

    const pushToast = vi.fn();
    let selectedWorkspacePath = '/tmp/ws-a';
    const renderHook = () =>
      harness.runRender(() =>
        useProductCommandsState({
          connectionMode: 'server-hub',
          selectedWorkspacePath,
          bootstrapSeq: 1,
          pushToast,
        }),
      );

    // Mount on workspace A and load workspace A commands.
    renderHook();
    await flushAsync();
    let state = renderHook();
    expect(state.commands.map((c) => c.id)).toEqual(['deploy', 'a-only']);

    // Start mutation in workspace A without resolving yet.
    const mutationPromise =
      op === 'patch'
        ? state.patchCommand('deploy', { description: 'Edited A', body: 'Body A2' })
        : state.deleteCommand('deploy');

    // Switch to workspace B and load workspace B commands.
    selectedWorkspacePath = '/tmp/ws-b';
    renderHook();
    await flushAsync();
    state = renderHook();
    expect(state.commands.map((c) => c.id)).toEqual(['deploy', 'b-only']);

    // Resolve stale workspace A mutation after switching to workspace B.
    pendingMutation.resolve(
      new Response(
        JSON.stringify(
          ok
            ? { ok: true, commands: staleACommands }
            : { ok: false, error: `Stale A ${op} error (409)`, commands: staleACommands },
        ),
        { status: ok ? 200 : 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    await mutationPromise;
    await flushAsync();

    // Workspace B list and toast channel must remain untouched by workspace A's late response.
    state = renderHook();
    expect(state.commands).toEqual(wsBCommands);
    expect(pushToast).not.toHaveBeenCalled();
  });
});

describe('CommandsHubTab in-flight A mutation vs B editing regression', () => {
  it.each([
    { op: 'patch' as const, ok: true },
    { op: 'patch' as const, ok: false },
    { op: 'delete' as const, ok: true },
    { op: 'delete' as const, ok: false },
  ])(
    'preserves workspace B edit state and hides stale errors when workspace A $op resolves (ok=$ok)',
    async ({ op, ok }) => {
      vi.resetModules();
      const harness = createReactHookHarness();
      const [{ CommandsHubTab }, { InlineConfirmDelete }] = await Promise.all([
        import('../src/components/CommandsHubTab'),
        import('../src/components/InlineConfirmDelete'),
      ]);

      const wsACmd = makeCommand('deploy', { description: 'A desc', body: 'A body' });
      const wsBCmd = makeCommand('deploy', { description: 'B desc', body: 'B body' });
      const pendingA = createDeferred<{ ok: boolean; error?: string }>();
      let patchCallCount = 0;
      let deleteCallCount = 0;

      const store = {
        connectionMode: 'server-hub' as ConnectionRuntimeMode,
        gatewayBaseUrl: 'http://127.0.0.1:4391',
        selectedWorkspacePath: '/tmp/ws-a',
        commands: [wsACmd],
        refreshCommands: vi.fn(async () => {}),
        createCommand: vi.fn(async () => ({ ok: true })),
        patchCommand: vi.fn(() => {
          patchCallCount += 1;
          return patchCallCount === 1 ? pendingA.promise : Promise.resolve({ ok: true });
        }),
        deleteCommand: vi.fn(() => {
          deleteCallCount += 1;
          return deleteCallCount === 1 ? pendingA.promise : Promise.resolve({ ok: true });
        }),
      } as unknown as OsmatProductStore;

      const renderCommands = () => harness.runRender(() => CommandsHubTab({ store, isEn: true }));

      // Open /deploy detail in workspace A.
      let tree = renderCommands();
      const cmdRow = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('/deploy'),
      );
      expect(cmdRow).toBeDefined();
      (cmdRow!.props.onClick as () => void)();
      tree = renderCommands();

      // Start either save or delete in workspace A without resolving yet.
      if (op === 'patch') {
        const editBtn = collectElements(tree).find(
          (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('Edit'),
        );
        expect(editBtn).toBeDefined();
        (editBtn!.props.onClick as () => void)();
        tree = renderCommands();

        const editForm = collectElements(tree).find((el) => el.type === 'form');
        expect(editForm).toBeDefined();
        (editForm!.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
        tree = renderCommands();
      } else {
        const confirmEl = collectElements(tree).find((el) => el.type === InlineConfirmDelete);
        expect(confirmEl).toBeDefined();
        void (confirmEl!.props.onConfirm as () => Promise<void>)();
        tree = renderCommands();
      }

      // Switch to workspace B while workspace A's mutation is still in-flight.
      store.selectedWorkspacePath = '/tmp/ws-b';
      store.commands = [wsBCmd];
      renderCommands();
      tree = renderCommands();

      // Start editing /deploy in workspace B; Edit button must not be stuck disabled by A's in-flight state.
      const editBtnB = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('Edit'),
      );
      expect(editBtnB).toBeDefined();
      expect(editBtnB!.props.disabled).toBe(false);
      (editBtnB!.props.onClick as () => void)();
      tree = renderCommands();

      const descInputB = collectElements(tree).find((el) => el.type === 'input');
      const bodyTextareaB = collectElements(tree).find((el) => el.type === 'textarea');
      expect(descInputB).toBeDefined();
      expect(bodyTextareaB).toBeDefined();
      (descInputB!.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'Workspace B edited desc' },
      });
      (bodyTextareaB!.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'Workspace B edited body' },
      });
      tree = renderCommands();

      // Now resolve workspace A's stale mutation (success or failure).
      const staleError = `Stale workspace A ${op} failed (409)`;
      pendingA.resolve(ok ? { ok: true } : { ok: false, error: staleError });
      await flushAsync();
      tree = renderCommands();

      // Workspace B must remain in edit mode with its draft intact and no stale error from workspace A.
      expect(collectElements(tree).some((el) => el.type === 'form')).toBe(true);
      expect(collectElements(tree).find((el) => el.type === 'input')?.props.value).toBe('Workspace B edited desc');
      expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Workspace B edited body');
      expect(textContent(tree)).not.toContain(staleError);
      const saveBtnB = collectElements(tree).find(
        (el) => el.type === 'button' && el.props.type === 'submit',
      );
      expect(saveBtnB?.props.disabled).toBe(false);
    },
  );
});
