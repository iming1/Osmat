/**
 * Osmat — Composer Queue Edit Pre-check & Textarea Focus Handoff (`composerQueueEdit.ts`).
 * Pure helpers extracted to keep store and composer components below the 800-line cap.
 * Author: Tanner
 */
import { MAX_REMOTE_ATTACHMENT_BYTES } from '@osmat/protocol';
import { resolveAttachmentScopeKey } from '../state/productSessionTree';
import type {
  ComposerDocumentAttachment,
  ComposerImageAttachment,
  QueuedFollowUpItem,
  QuotedSnippet,
} from '../types/product';
import { canAutoFocusInput } from '../utils/useImeCompositionGuard';
import {
  estimateBase64DecodedBytes,
  exceedsRemoteCommandBudget,
  REMOTE_ATTACHMENT_TOO_LARGE_EN,
  REMOTE_ATTACHMENT_TOO_LARGE_ZH,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
  type RemoteAttachmentWireItem,
  validateLocalAttachmentBudget,
} from './composerSubmitPreflight';

export function prepareLocalQueuedEdit(
  item: Pick<QueuedFollowUpItem, 'id' | 'sessionId' | 'images' | 'documents'>,
  imagesByScope: Readonly<Record<string, ReadonlyArray<{ sizeBytes: number }>>>,
  documentsByScope: Readonly<Record<string, ReadonlyArray<{ sizeBytes: number }>>>,
  isEn: boolean,
):
  | { ok: true; images: ComposerImageAttachment[]; documents: ComposerDocumentAttachment[] }
  | { ok: false; errorMessage: string } {
  const scope = resolveAttachmentScopeKey(item.sessionId);
  const existingImages = imagesByScope[scope] ?? [];
  const existingDocuments = documentsByScope[scope] ?? [];
  const images: ComposerImageAttachment[] = (item.images ?? []).map((file, index) => ({
    ...file,
    id: `${item.id}-img-${index}`,
    name: file.name || `image-${index + 1}`,
    sizeBytes: estimateBase64DecodedBytes(file.dataBase64),
  }));
  const documents: ComposerDocumentAttachment[] = (item.documents ?? []).map((file, index) => ({
    ...file,
    id: `${item.id}-doc-${index}`,
    name: file.name || `document-${index + 1}.pdf`,
    sizeBytes: estimateBase64DecodedBytes(file.dataBase64),
  }));
  const errorMessage = validateLocalAttachmentBudget(
    [...existingImages, ...images],
    [...existingDocuments, ...documents],
    isEn,
  );
  return errorMessage ? { ok: false, errorMessage } : { ok: true, images, documents };
}

export function validateRemoteQueuedEditBudget(params: {
  hubSessionId: string;
  hostGeneration?: string | null;
  currentDraft: string;
  queuedText: string;
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
  existingAttachments?: ReadonlyArray<RemoteAttachmentWireItem>;
  queuedAttachments?: ReadonlyArray<RemoteAttachmentWireItem>;
  model?: string;
  effort?: string;
  permissionMode?: string;
  isEn: boolean;
}): string | null {
  const attachments = [...(params.existingAttachments ?? []), ...(params.queuedAttachments ?? [])];
  for (const att of attachments) {
    const rawBytes = att.encoding === 'base64'
      ? estimateBase64DecodedBytes(att.data)
      : new Blob([att.data]).size;
    if (rawBytes > MAX_REMOTE_ATTACHMENT_BYTES) {
      return params.isEn ? REMOTE_ATTACHMENT_TOO_LARGE_EN : REMOTE_ATTACHMENT_TOO_LARGE_ZH;
    }
  }
  const mergedText = params.currentDraft
    ? (params.queuedText ? `${params.currentDraft}\n${params.queuedText}` : params.currentDraft)
    : params.queuedText;
  const exceeded = exceedsRemoteCommandBudget({
    mode: 'send_prompt',
    hubSessionId: params.hubSessionId,
    hostGeneration: params.hostGeneration ?? null,
    promptText: mergedText,
    quotes: params.quotes,
    attachments: attachments.length > 0 ? attachments : undefined,
    model: params.model,
    effort: params.effort,
    commandExtra: params.permissionMode ? { permission_mode: params.permissionMode } : undefined,
  });
  return exceeded ? (params.isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH) : null;
}

export function validateRemoteQueuedItemEditBudget(
  session: { hubSessionId: string; hostGeneration?: string | null },
  command: {
    text: string;
    attachments?: ReadonlyArray<RemoteAttachmentWireItem>;
    model?: string;
    effort?: string;
    permission_mode?: string;
  },
  draftState: {
    currentDraft: string;
    quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
    existingAttachments?: ReadonlyArray<RemoteAttachmentWireItem>;
  },
  isEn: boolean,
): string | null {
  return validateRemoteQueuedEditBudget({
    hubSessionId: session.hubSessionId,
    hostGeneration: session.hostGeneration ?? null,
    currentDraft: draftState.currentDraft,
    queuedText: command.text,
    quotes: draftState.quotes,
    existingAttachments: draftState.existingAttachments,
    queuedAttachments: command.attachments,
    model: command.model,
    effort: command.effort,
    permissionMode: command.permission_mode,
    isEn,
  });
}

export function focusComposerTextarea(textareaRef: { current: HTMLTextAreaElement | null }): void {
  if (typeof window === 'undefined' || !canAutoFocusInput()) return;
  const run = () => {
    const el = textareaRef.current;
    if (!el || el.isConnected === false) return;
    el.focus({ preventScroll: true });
    const end = typeof el.value === 'string' ? el.value.length : 0;
    try { el.setSelectionRange(end, end); } catch { /* ignore */ }
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
  } else {
    run();
  }
}

export function focusAfterQueueEdit<T extends boolean | void>(
  result: T,
  textareaRef: { current: HTMLTextAreaElement | null },
): T {
  if (result !== false) focusComposerTextarea(textareaRef);
  return result;
}
