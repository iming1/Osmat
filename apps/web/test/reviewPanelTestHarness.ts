/**
 * Lightweight stateful React hook harness for `ContextReviewPanel` regression tests.
 * Keeps `review-panel-regressions.test.ts` cohesive and well under the 800-line gate.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { vi } from 'vitest';
import type { OsmatProductStore } from '../src/types/product';

export type AnyEl = ReactElement<Record<string, unknown>>;

export function collectNodes(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (el.props) {
    out.push(el);
    collectNodes(el.props.children as ReactNode, out);
  }
  return out;
}

export function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return typeof node === 'object' ? textOf((node as AnyEl).props?.children as ReactNode) : '';
}

export async function mountReviewPanel(fetchMock: ReturnType<typeof vi.fn>) {
  vi.resetModules();
  let locale: 'zh' | 'en' = 'zh';
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let rIdx = 0;
  let sIdx = 0;
  let mIdx = 0;
  let eIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => ':r-review-panel:',
      useRef: <T,>(init: T) => {
        const idx = rIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx]!;
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = sIdx++;
        if (!states[idx]) {
          states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        }
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function'
              ? (next as (p: T) => T)(states[idx]!.value as T)
              : next;
          },
        ] as const;
      },
      useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
        const idx = mIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: fn() };
        }
        return memos[idx]!.value as T;
      },
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = mIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: fn };
        }
        return memos[idx]!.value as T;
      },
      useEffect: (eff: () => (() => void) | void, deps?: unknown[]) => {
        const idx = eIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            effects[idx] = { deps, cleanup: eff() };
          });
        }
      },
    };
  });
  vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale }) }));
  vi.doMock('../src/lib/workspaceGitDiffClient', () => ({ fetchWorkspaceGitDiff: fetchMock }));

  const mod = await import('../src/components/ContextFilesAndReview');
  const RenderImpl = (
    mod.ContextReviewPanel as unknown as { type: (p: { store: OsmatProductStore }) => ReactNode }
  ).type;

  return {
    setLocale: (next: 'zh' | 'en') => {
      locale = next;
    },
    render: (store: OsmatProductStore) => {
      rIdx = 0;
      sIdx = 0;
      mIdx = 0;
      eIdx = 0;
      pendingEffects = [];
      const tree = RenderImpl({ store });
      for (const run of pendingEffects.splice(0)) run();
      return tree;
    },
    unmount: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}
