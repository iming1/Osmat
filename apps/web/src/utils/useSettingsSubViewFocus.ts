/**
 * Shared keyboard focus handoff hook for inline Settings sub-views (`useSettingsSubViewFocus.ts`).
 * Captures the active opener element synchronously before entering a sub-view, focuses the
 * sub-view back button or container on enter, and restores focus to the opener (or its
 * remounted equivalent by id/aria-label) via `requestAnimationFrame` with `preventScroll: true`.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';

interface SavedOpener<T extends string> {
  from: T;
  el: HTMLElement | null;
  id: string | null;
  ariaLabel: string | null;
}

export interface UseSettingsSubViewFocusOptions<T extends string> {
  subView: T;
  rootView: T;
  settingsOpen: boolean;
}

export interface UseSettingsSubViewFocusResult {
  /** Attach to the root and inline sub-view container element. */
  containerRef: RefObject<HTMLDivElement | null>;
  /** Call immediately before switching to a sub-view to capture the active opener element. */
  captureOpener: () => void;
}

function isFocusableHtmlElement(el: unknown): el is HTMLElement {
  return typeof HTMLElement !== 'undefined' && el instanceof HTMLElement && typeof el.focus === 'function';
}

function findRemountedOpener(
  container: HTMLDivElement | null,
  saved: Pick<SavedOpener<string>, 'el' | 'id' | 'ariaLabel'>,
): HTMLElement | null {
  if (saved.el?.isConnected) return saved.el;
  if (saved.id && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
    const byId = document.getElementById(saved.id);
    if (isFocusableHtmlElement(byId) && byId.isConnected) return byId;
  }
  if (saved.ariaLabel && container && typeof container.querySelectorAll === 'function') {
    const candidates = container.querySelectorAll('button[aria-label], [tabindex][aria-label]');
    for (const node of candidates) {
      if (isFocusableHtmlElement(node) && node.isConnected && node.getAttribute('aria-label') === saved.ariaLabel) {
        return node;
      }
    }
  }
  return null;
}

function findSubViewEnterTarget(container: HTMLDivElement | null): HTMLElement | null {
  if (!container) return null;
  const headerBack = container.closest?.('.settings-page')?.querySelector('.ht-settings-title-group button');
  if (isFocusableHtmlElement(headerBack)) return headerBack;
  if (typeof container.querySelector === 'function') {
    const backBtn = container.querySelector('.settings-sub-back-bar button');
    if (isFocusableHtmlElement(backBtn) && backBtn.isConnected) return backBtn;
  }
  return container.isConnected && typeof container.focus === 'function' ? container : null;
}

export function useSettingsSubViewFocus<T extends string>({
  subView,
  rootView,
  settingsOpen,
}: UseSettingsSubViewFocusOptions<T>): UseSettingsSubViewFocusResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const prevSubViewRef = useRef<T>(subView);
  const subViewRef = useRef<T>(subView);
  subViewRef.current = subView;
  const openerStackRef = useRef<Array<SavedOpener<T>>>([]);
  const rafRef = useRef<number | null>(null);

  const cancelPendingFocus = useCallback(() => {
    if (rafRef.current !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = null;
  }, []);

  const scheduleFocus = useCallback(
    (resolveTarget: () => HTMLElement | null) => {
      cancelPendingFocus();
      const apply = () => {
        rafRef.current = null;
        const target = resolveTarget();
        if (target?.isConnected && typeof target.focus === 'function') {
          target.focus({ preventScroll: true });
        }
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        rafRef.current = window.requestAnimationFrame(apply);
      } else {
        apply();
      }
    },
    [cancelPendingFocus],
  );

  const captureOpener = useCallback(() => {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    const el = isFocusableHtmlElement(active) && active !== document.body ? active : null;
    openerStackRef.current.push({
      from: subViewRef.current,
      el,
      id: el?.id || null,
      ariaLabel: el?.getAttribute?.('aria-label') || null,
    });
  }, []);

  useEffect(() => {
    if (!settingsOpen) {
      cancelPendingFocus();
      openerStackRef.current = [];
      prevSubViewRef.current = subView;
      return;
    }
    const prev = prevSubViewRef.current;
    prevSubViewRef.current = subView;
    if (prev === subView) return;

    const top = openerStackRef.current.at(-1);
    if (top && top.from === subView) {
      openerStackRef.current.pop();
      scheduleFocus(() => {
        const opener = findRemountedOpener(containerRef.current, top);
        if (opener) return opener;
        return containerRef.current?.isConnected ? containerRef.current : null;
      });
      return;
    }

    if (subView === rootView) {
      openerStackRef.current = [];
      scheduleFocus(() => (containerRef.current?.isConnected ? containerRef.current : null));
      return;
    }

    scheduleFocus(() => findSubViewEnterTarget(containerRef.current));
  }, [cancelPendingFocus, rootView, scheduleFocus, settingsOpen, subView]);

  useEffect(() => cancelPendingFocus, [cancelPendingFocus]);

  return { containerRef, captureOpener };
}
