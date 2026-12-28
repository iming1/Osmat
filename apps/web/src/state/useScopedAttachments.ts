/**
 * Osmat — Scoped Composer Attachments State Hook (`useScopedAttachments.ts`).
 * Manages per-session quotes, raster images, and PDF document attachments with synced refs.
 * Extracted from `useProductStore.ts` to keep every file well below the 800-line cap.
 * Author: Tanner
 */
import { useCallback, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { ComposerDocumentAttachment, ComposerImageAttachment, QuotedSnippet } from '../types/product';
import { clearScopedItemsInRecord, resolveAttachmentScopeKey } from './productSessionTree';

export function useScopedAttachments(
  activeSessionId: string,
  activeSessionIdRef: MutableRefObject<string>,
  deletedSessionIdsRef: MutableRefObject<Set<string>>,
) {
  const [quotesByScope, setQuotesByScope] = useState<Record<string, QuotedSnippet[]>>({});
  const [imagesByScope, setImagesByScope] = useState<Record<string, ComposerImageAttachment[]>>({});
  const [documentsByScope, setDocumentsByScope] = useState<Record<string, ComposerDocumentAttachment[]>>({});

  const quotesByScopeRef = useRef<Record<string, QuotedSnippet[]>>({});
  const imagesByScopeRef = useRef<Record<string, ComposerImageAttachment[]>>({});
  const documentsByScopeRef = useRef<Record<string, ComposerDocumentAttachment[]>>({});

  quotesByScopeRef.current = quotesByScope;
  imagesByScopeRef.current = imagesByScope;
  documentsByScopeRef.current = documentsByScope;

  const activeAttachmentScope = resolveAttachmentScopeKey(activeSessionId);
  const quotes = useMemo(() => quotesByScope[activeAttachmentScope] ?? [], [quotesByScope, activeAttachmentScope]);
  const attachedImages = useMemo(() => imagesByScope[activeAttachmentScope] ?? [], [imagesByScope, activeAttachmentScope]);
  const attachedDocuments = useMemo(() => documentsByScope[activeAttachmentScope] ?? [], [documentsByScope, activeAttachmentScope]);

  const addQuote = useCallback((label: string, text: string) => {
    const clean = text.trim();
    if (!clean || deletedSessionIdsRef.current.has(activeAttachmentScope)) return;
    const scope = activeAttachmentScope;
    const nextItem: QuotedSnippet = {
      id: `qt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: label.trim() || '引用片段',
      text: clean,
    };
    setQuotesByScope((prev) => ({ ...prev, [scope]: [...(prev[scope] ?? []), nextItem] }));
  }, [activeAttachmentScope, deletedSessionIdsRef]);

  const removeQuote = useCallback((id: string) => {
    const scope = resolveAttachmentScopeKey(activeSessionIdRef.current);
    setQuotesByScope((prev) => ({ ...prev, [scope]: (prev[scope] ?? []).filter((q) => q.id !== id) }));
  }, [activeSessionIdRef]);

  const clearQuotes = useCallback((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setQuotesByScope((prev) => clearScopedItemsInRecord(prev, scope, onlyIds));
  }, [activeSessionIdRef]);

  const addImageAttachments = useCallback((images: ComposerImageAttachment[]) => {
    if (!images.length || deletedSessionIdsRef.current.has(activeAttachmentScope)) return;
    const scope = activeAttachmentScope;
    setImagesByScope((prev) => ({ ...prev, [scope]: [...(prev[scope] ?? []), ...images] }));
  }, [activeAttachmentScope, deletedSessionIdsRef]);

  const removeImageAttachment = useCallback((id: string) => {
    const scope = activeAttachmentScope;
    setImagesByScope((prev) => ({ ...prev, [scope]: (prev[scope] ?? []).filter((img) => img.id !== id) }));
  }, [activeAttachmentScope]);

  const clearImageAttachments = useCallback((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setImagesByScope((prev) => clearScopedItemsInRecord(prev, scope, onlyIds));
  }, [activeSessionIdRef]);

  const addDocumentAttachments = useCallback((documents: ComposerDocumentAttachment[]) => {
    if (!documents.length || deletedSessionIdsRef.current.has(activeAttachmentScope)) return;
    const scope = activeAttachmentScope;
    setDocumentsByScope((prev) => ({ ...prev, [scope]: [...(prev[scope] ?? []), ...documents] }));
  }, [activeAttachmentScope, deletedSessionIdsRef]);

  const removeDocumentAttachment = useCallback((id: string) => {
    const scope = activeAttachmentScope;
    setDocumentsByScope((prev) => ({ ...prev, [scope]: (prev[scope] ?? []).filter((doc) => doc.id !== id) }));
  }, [activeAttachmentScope]);

  const clearDocumentAttachments = useCallback((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setDocumentsByScope((prev) => clearScopedItemsInRecord(prev, scope, onlyIds));
  }, [activeSessionIdRef]);

  return {
    quotesByScopeRef,
    imagesByScopeRef,
    documentsByScopeRef,
    setQuotesByScope,
    setImagesByScope,
    setDocumentsByScope,
    quotes,
    addQuote,
    removeQuote,
    clearQuotes,
    attachedImages,
    addImageAttachments,
    removeImageAttachment,
    clearImageAttachments,
    attachedDocuments,
    addDocumentAttachments,
    removeDocumentAttachment,
    clearDocumentAttachments,
  };
}
