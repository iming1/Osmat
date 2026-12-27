/**
 * Osmat — Settings row help (`DetailHelpTip.tsx`).
 * Reveals the full explanation on hover, focus or tap.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useI18n } from '../i18n/messages';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { IconHelp } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export function DetailHelpToggletip({
  title,
  detail,
  isEn,
}: {
  title: string;
  detail: string;
  isEn?: boolean;
}) {
  const tipId = useId();
  const anchorToken = `--ht-tip-${tipId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number>(undefined);
  const pointerDownRef = useRef(false);
  const dismissOnTapRef = useRef(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const pop = popRef.current;
    if (pop?.togglePopover && pop.popover !== 'hint') pop.popover = 'auto';
    return () => window.clearTimeout(timerRef.current);
  }, []);

  const toggleTip = useCallback((visible: boolean) => {
    window.clearTimeout(timerRef.current);
    const pop = popRef.current;
    if (pop?.togglePopover) pop.togglePopover(visible);
    else setOpen(visible);
  }, []);

  function scheduleTip(visible: boolean) {
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => toggleTip(visible), visible ? 160 : 180);
  }

  useEffect(() => {
    if (!open) return;
    const unregisterBack = registerOverlayBackHandler(() => toggleTip(false));
    if (popRef.current?.togglePopover) return unregisterBack;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) toggleTip(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      toggleTip(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregisterBack();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [toggleTip, open]);

  useEffect(() => {
    const pop = popRef.current;
    const clearFallbackPos = () => {
      const el = popRef.current;
      if (!el) return;
      el.removeAttribute('data-fallback-pos');
      el.style.left = '';
      el.style.top = '';
    };
    if (!open) {
      clearFallbackPos();
      return;
    }
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-start')) {
      if (typeof window === 'undefined') return;
      const onScroll = (event: Event) => {
        const target = event.target;
        const popEl = popRef.current;
        if (popEl && target && (target === popEl || (typeof target === 'object' && 'nodeType' in target && popEl.contains(target as Node)))) {
          return;
        }
        toggleTip(false);
      };
      window.addEventListener('scroll', onScroll, true);
      return () => {
        window.removeEventListener('scroll', onScroll, true);
      };
    }
    if (!pop || typeof window === 'undefined') return;

    const margin = 14;
    const gap = 6;
    const positionFallback = () => {
      const btn = btnRef.current;
      const target = popRef.current;
      if (!btn || !target) return;
      const rawZoom = getActiveCssZoom();
      const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
      const rawBtnRect = btn.getBoundingClientRect();
      const rawPopRect = target.getBoundingClientRect();
      if (rawBtnRect.width <= 0 || rawBtnRect.height <= 0 || rawPopRect.width <= 0 || rawPopRect.height <= 0) {
        clearFallbackPos();
        return;
      }
      const btnLeft = rawBtnRect.left / zoom;
      const btnTop = rawBtnRect.top / zoom;
      const btnBottom = rawBtnRect.bottom / zoom;
      const popWidth = rawPopRect.width / zoom;
      const popHeight = rawPopRect.height / zoom;
      const viewportWidth = window.innerWidth / zoom;
      const viewportHeight = window.innerHeight / zoom;
      if (btnBottom <= margin || btnTop >= viewportHeight - margin) {
        toggleTip(false);
        return;
      }
      const maxLeft = Math.max(margin, viewportWidth - popWidth - margin);
      const left = Math.min(Math.max(btnLeft, margin), maxLeft);
      const aboveTop = btnTop - popHeight - gap;
      const rawTop = aboveTop >= margin ? aboveTop : btnBottom + gap;
      const maxTop = Math.max(margin, viewportHeight - popHeight - margin);
      const top = Math.min(Math.max(rawTop, margin), maxTop);
      target.setAttribute('data-fallback-pos', 'anchored');
      target.style.left = `${Math.round(left)}px`;
      target.style.top = `${Math.round(top)}px`;
    };

    positionFallback();
    window.addEventListener('resize', positionFallback);
    window.addEventListener('scroll', positionFallback, true);
    return () => {
      window.removeEventListener('resize', positionFallback);
      window.removeEventListener('scroll', positionFallback, true);
      clearFallbackPos();
    };
  }, [open, toggleTip]);

  const { locale } = useI18n();
  const resolvedEn =
    isEn ?? (locale === 'en' || (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')));
  const ariaLabel = resolvedEn ? `More details about ${title}` : `查看“${title}”完整说明`;
  const triggerAnchorStyle = { anchorName: anchorToken } as CSSProperties;
  const popoverAnchorStyle = { positionAnchor: anchorToken } as CSSProperties;

  return (
    <span className="ht-detail-help-anchor">
      <button
        ref={btnRef}
        type="button"
        className="ht-detail-help-trigger"
        style={triggerAnchorStyle}
        popoverTarget={tipId}
        popoverTargetAction="toggle"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onPointerDown={(e) => {
          e.stopPropagation();
          pointerDownRef.current = true;
          dismissOnTapRef.current = open;
        }}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') {
            dismissOnTapRef.current = false;
            scheduleTip(true);
          }
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') {
            pointerDownRef.current = false;
            scheduleTip(false);
          }
        }}
        onFocus={() => toggleTip(true)}
        onBlur={() => {
          pointerDownRef.current = false;
          scheduleTip(false);
        }}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          const shouldDismiss = pointerDownRef.current ? dismissOnTapRef.current : open;
          pointerDownRef.current = false;
          dismissOnTapRef.current = false;
          toggleTip(!shouldDismiss);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.stopPropagation();
          }
        }}
      >
        <IconHelp size={17} />
      </button>
      <div
        ref={popRef}
        id={tipId}
        role="tooltip"
        className={`ht-detail-help-popover${open ? ' is-open' : ''}`}
        style={popoverAnchorStyle}
        popover="hint"
        onToggle={(event) => setOpen(event.newState === 'open')}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') window.clearTimeout(timerRef.current);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') scheduleTip(false);
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {detail}
      </div>
    </span>
  );
}
