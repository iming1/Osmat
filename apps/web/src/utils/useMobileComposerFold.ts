/**
 * Osmat — Shared Mobile Composer Fold Hook (`useMobileComposerFold.ts`).
 * Owns per-track mobile fold state, scroll delta tracking, session/viewport resets,
 * and direction-aware hysteresis via `resolveMobileComposerFolded`.
 * Author: Tanner
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type UIEvent,
} from 'react';
import {
  clearProgrammaticScrollTop,
  consumeProgrammaticScrollTop,
  resolveBottomEpsilon,
  resolveMobileComposerFolded,
} from './chatViewportStage';
import { getActiveCssZoom } from './tauriHostBridge';

export interface UseMobileComposerFoldOptions {
  enabled: boolean;
  resetKey?: string | number | boolean | null;
  getScrollHost?: () => HTMLElement | null;
  isPromptFocused?: () => boolean;
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

export interface UseMobileComposerFoldResult {
  folded: boolean;
  setFolded: Dispatch<SetStateAction<boolean>>;
  lastScrollTopRef: { current: number };
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  expand: () => void;
}

export function isFocusedTextareaIn(container: ParentNode | null): boolean {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(active?.tagName === 'TEXTAREA' && container?.contains(active));
}

export function useMobileComposerFold({
  enabled,
  resetKey,
  getScrollHost,
  isPromptFocused,
  onScroll: onScrollProp,
}: UseMobileComposerFoldOptions): UseMobileComposerFoldResult {
  const [folded, setFolded] = useState(false);
  const lastScrollTopRef = useRef(0);
  const getScrollHostRef = useRef(getScrollHost);
  getScrollHostRef.current = getScrollHost;
  const isPromptFocusedRef = useRef(isPromptFocused);
  isPromptFocusedRef.current = isPromptFocused;
  const onScrollPropRef = useRef(onScrollProp);
  onScrollPropRef.current = onScrollProp;

  useEffect(() => {
    setFolded(false);
    const host = getScrollHostRef.current?.();
    clearProgrammaticScrollTop(host);
    lastScrollTopRef.current = host ? host.scrollTop : 0;
  }, [enabled, resetKey]);

  const onScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      onScrollPropRef.current?.(event);
      if (!enabled) return;
      const el = event.currentTarget;
      const curTop = el.scrollTop;
      const programmaticTop = consumeProgrammaticScrollTop(el);
      if (programmaticTop !== undefined && Math.abs(curTop - programmaticTop) <= resolveBottomEpsilon(getActiveCssZoom())) {
        lastScrollTopRef.current = curTop;
        return;
      }
      const prevTop = programmaticTop ?? lastScrollTopRef.current;
      lastScrollTopRef.current = curTop;
      const distToBottom = el.scrollHeight - curTop - el.clientHeight;
      const promptFocused = Boolean(isPromptFocusedRef.current?.());
      setFolded((prevFolded) =>
        resolveMobileComposerFolded({
          folded: prevFolded,
          prevTop,
          curTop,
          distToBottom,
          promptFocused,
        }),
      );
    },
    [enabled],
  );

  const expand = useCallback(() => setFolded(false), []);

  return { folded, setFolded, lastScrollTopRef, onScroll, expand };
}
