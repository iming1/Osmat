/**
 * Osmat — Remote AgentHub Composer Quote Storage & Retry Draft Handoff (`remoteComposerDraftHandoff.ts`).
 * Pure state helpers extracted from `AgentHubComposerDock.tsx` to manage per-scope quote trays,
 * failed-submit retry signatures (including quoted and slash-expanded prompts), and attachment matching.
 * Author: Tanner
 */
import type { OptimisticRemoteAttachment } from '../state/agentHubFsm';
import type { QuotedSnippet } from '../types/product';
import { formatQuotedPrompt } from './composerSubmitPreflight';
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

const MAX_REMOTE_QUOTE_SCOPES = 24;
const MAX_PENDING_RETRY_SCOPES = 24;
const MAX_PENDING_RETRIES_PER_SCOPE = 8;

const remoteQuotesByScope = new Map<string, QuotedSnippet[]>();

export interface PendingRetryDraftSignature {
  submittedPrompt: string;
  rawDraft: string;
  quoteIds: readonly string[];
}

export interface RetryDraftClearMatch {
  clearDraft: boolean;
  matchedRawDraft: string | null;
  quoteIdsToRemove: readonly string[];
}

const pendingRetryDraftsByScope = new Map<string, PendingRetryDraftSignature[]>();

export function readRemoteSessionQuotes(scopeKey: string): QuotedSnippet[] {
  return remoteQuotesByScope.get(scopeKey) ?? [];
}

export function writeRemoteSessionQuotes(scopeKey: string, next: QuotedSnippet[]): void {
  if (next.length === 0) {
    remoteQuotesByScope.delete(scopeKey);
    return;
  }
  if (!remoteQuotesByScope.has(scopeKey) && remoteQuotesByScope.size >= MAX_REMOTE_QUOTE_SCOPES) {
    const oldestKey = remoteQuotesByScope.keys().next().value;
    if (oldestKey !== undefined) remoteQuotesByScope.delete(oldestKey);
  }
  remoteQuotesByScope.set(scopeKey, next);
}

export function migrateRemoteSessionQuotes(
  fromScopeKey: string,
  toScopeKey: string,
  overwriteIfPresent = false,
): boolean {
  if (!fromScopeKey || !toScopeKey || fromScopeKey === toScopeKey) return false;
  const source = remoteQuotesByScope.get(fromScopeKey);
  if (!source || source.length === 0) return false;
  const target = remoteQuotesByScope.get(toScopeKey);
  if (target && target.length > 0 && !overwriteIfPresent) return false;
  remoteQuotesByScope.delete(fromScopeKey);
  writeRemoteSessionQuotes(toScopeKey, source);
  return true;
}

export function recordFailedRemoteSubmitDraft(
  scopeKey: string,
  submittedPrompt: string,
  rawDraft: string,
  quotes: readonly QuotedSnippet[],
): void {
  const normalizedPrompt = submittedPrompt.trim();
  if (!scopeKey || !normalizedPrompt) return;
  if (!pendingRetryDraftsByScope.has(scopeKey) && pendingRetryDraftsByScope.size >= MAX_PENDING_RETRY_SCOPES) {
    const oldestKey = pendingRetryDraftsByScope.keys().next().value;
    if (oldestKey !== undefined) pendingRetryDraftsByScope.delete(oldestKey);
  }
  const existing = pendingRetryDraftsByScope.get(scopeKey) ?? [];
  const nextEntry: PendingRetryDraftSignature = {
    submittedPrompt: normalizedPrompt,
    rawDraft,
    quoteIds: quotes.map((q) => q.id),
  };
  const deduped = existing.filter((entry) => entry.submittedPrompt !== normalizedPrompt);
  deduped.push(nextEntry);
  if (deduped.length > MAX_PENDING_RETRIES_PER_SCOPE) {
    deduped.splice(0, deduped.length - MAX_PENDING_RETRIES_PER_SCOPE);
  }
  pendingRetryDraftsByScope.set(scopeKey, deduped);
}

export function clearPendingRemoteSubmitDraft(scopeKey: string, submittedPrompt: string): void {
  const normalizedPrompt = submittedPrompt.trim();
  if (!scopeKey || !normalizedPrompt) return;
  const existing = pendingRetryDraftsByScope.get(scopeKey);
  if (!existing) return;
  const remaining = existing.filter((entry) => entry.submittedPrompt !== normalizedPrompt);
  if (remaining.length === 0) {
    pendingRetryDraftsByScope.delete(scopeKey);
  } else {
    pendingRetryDraftsByScope.set(scopeKey, remaining);
  }
}

export function matchRetryDraftClear(
  scopeKey: string,
  submittedText: string,
  currentDraft: string,
  currentQuotes: readonly QuotedSnippet[],
): RetryDraftClearMatch {
  const expected = submittedText.trim();
  if (!expected) {
    return { clearDraft: false, matchedRawDraft: null, quoteIdsToRemove: [] };
  }

  const pending = pendingRetryDraftsByScope.get(scopeKey);
  if (pending && pending.length > 0) {
    for (let idx = pending.length - 1; idx >= 0; idx -= 1) {
      const candidate = pending[idx]!;
      if (candidate.submittedPrompt !== expected) continue;
      const remainingPending = pending.filter((_, i) => i !== idx);
      if (remainingPending.length === 0) {
        pendingRetryDraftsByScope.delete(scopeKey);
      } else {
        pendingRetryDraftsByScope.set(scopeKey, remainingPending);
      }
      const draftMatches = currentDraft.trim() === candidate.rawDraft.trim();
      const currentQuoteIds = new Set(currentQuotes.map((q) => q.id));
      const quoteIdsToRemove = candidate.quoteIds.filter((id) => currentQuoteIds.has(id));
      return {
        clearDraft: draftMatches && Boolean(currentDraft.trim()),
        matchedRawDraft: draftMatches ? candidate.rawDraft : null,
        quoteIdsToRemove,
      };
    }
  }

  if (currentDraft.trim() === expected) {
    return { clearDraft: true, matchedRawDraft: currentDraft, quoteIdsToRemove: [] };
  }

  if (currentQuotes.length > 0) {
    const formattedRaw = formatQuotedPrompt(currentDraft, currentQuotes).trim();
    const formattedTrimmed = formatQuotedPrompt(currentDraft.trim(), currentQuotes).trim();
    if (formattedRaw === expected || formattedTrimmed === expected) {
      return {
        clearDraft: Boolean(currentDraft.trim()),
        matchedRawDraft: currentDraft,
        quoteIdsToRemove: currentQuotes.map((q) => q.id),
      };
    }
  }

  return { clearDraft: false, matchedRawDraft: null, quoteIdsToRemove: [] };
}

function isSameAttachment(a: OptimisticRemoteAttachment, b: OptimisticRemoteAttachment): boolean {
  return a === b || (a.name === b.name && a.media_type === b.media_type && a.encoding === b.encoding && a.data === b.data);
}

export function removeMatchingAttachments(
  staged: OptimisticRemoteAttachment[],
  retried: readonly OptimisticRemoteAttachment[],
): OptimisticRemoteAttachment[] {
  const remaining = [...retried];
  const next = staged.filter((file) => {
    const idx = remaining.findIndex((target) => isSameAttachment(file, target));
    if (idx < 0) return true;
    remaining.splice(idx, 1);
    return false;
  });
  return next.length === staged.length ? staged : next;
}

registerPlatformTenantCacheResetHook(() => {
  remoteQuotesByScope.clear();
  pendingRetryDraftsByScope.clear();
});
