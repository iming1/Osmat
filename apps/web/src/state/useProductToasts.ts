/**
 * Osmat — Toast queue hook & deduplication helper (`useProductToasts.ts`).
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { ProductToast } from '../types/product';
import { onLocalStorageQuotaWarning } from './localStorageRecovery';

export function upsertDeduplicatedToast(
  prev: readonly ProductToast[],
  incoming: ProductToast,
  maxVisible = 3,
): { next: ProductToast[]; activeId: string; evictedIds: string[]; deduplicated: boolean } {
  const msgKey = incoming.message.trim();
  const actionKey = (incoming.actionLabel ?? '').trim();
  const existing = prev.find(
    (item) => item.message.trim() === msgKey && (item.actionLabel ?? '').trim() === actionKey,
  );
  if (existing) {
    const updated: ProductToast = {
      ...existing,
      message: incoming.message,
      ...(incoming.actionLabel ? { actionLabel: incoming.actionLabel } : {}),
      ...(incoming.onAction ? { onAction: incoming.onAction } : {}),
    };
    return {
      next: prev.map((item) => (item.id === existing.id ? updated : item)),
      activeId: existing.id,
      evictedIds: [],
      deduplicated: true,
    };
  }
  const limit = Math.max(1, maxVisible);
  const evicted = prev.length >= limit ? prev.slice(0, prev.length - (limit - 1)) : [];
  const kept = prev.length >= limit ? prev.slice(-(limit - 1)) : prev;
  return {
    next: [...kept, incoming],
    activeId: incoming.id,
    evictedIds: evicted.map((item) => item.id),
    deduplicated: false,
  };
}

export function useProductToasts() {
  const [toasts, setToasts] = useState<ProductToast[]>([]);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const liveToastIdsRef = useRef<Set<string>>(new Set());
  const toastsRef = useRef<ProductToast[]>([]);
  toastsRef.current = toasts;

  const dismissToast = useCallback((id: string) => {
    liveToastIdsRef.current.delete(id);
    const t = toastTimersRef.current.get(id);
    if (t) { clearTimeout(t); toastTimersRef.current.delete(id); }
    const next = toastsRef.current.filter((item) => item.id !== id);
    toastsRef.current = next;
    setToasts(next);
  }, []);
  const pauseToast = useCallback((id: string) => {
    const t = toastTimersRef.current.get(id);
    if (t) { clearTimeout(t); toastTimersRef.current.delete(id); }
  }, []);
  const resumeToast = useCallback((id: string) => {
    if (!liveToastIdsRef.current.has(id) || toastTimersRef.current.has(id)) return;
    toastTimersRef.current.set(id, setTimeout(() => dismissToast(id), 1_800));
  }, [dismissToast]);
  const pushToast = useCallback((message: string, actionLabel?: string, onAction?: () => void) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const incoming: ProductToast = { id, message, ...(actionLabel ? { actionLabel } : {}), ...(onAction ? { onAction } : {}) };
    const { next, activeId, evictedIds } = upsertDeduplicatedToast(toastsRef.current, incoming, 3);
    for (const evictedId of evictedIds) {
      liveToastIdsRef.current.delete(evictedId);
      const et = toastTimersRef.current.get(evictedId);
      if (et) { clearTimeout(et); toastTimersRef.current.delete(evictedId); }
    }
    const existingTimer = toastTimersRef.current.get(activeId);
    if (existingTimer) { clearTimeout(existingTimer); toastTimersRef.current.delete(activeId); }
    liveToastIdsRef.current.add(activeId);
    toastsRef.current = next;
    setToasts(next);
    toastTimersRef.current.set(activeId, setTimeout(() => dismissToast(activeId), actionLabel ? 5_500 : 3_400));
  }, [dismissToast]);

  useEffect(() => onLocalStorageQuotaWarning(() => { pushToast(getActiveStoreMessages().toastLocalStorageQuotaExceeded); }), [pushToast]);
  useEffect(() => () => {
    for (const timer of toastTimersRef.current.values()) clearTimeout(timer);
    toastTimersRef.current.clear();
    liveToastIdsRef.current.clear();
  }, []);

  return { toasts, pushToast, dismissToast, pauseToast, resumeToast };
}
