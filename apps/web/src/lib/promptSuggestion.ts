import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteEventEnvelope } from './agenthubRemoteFold';

export interface NativePromptSuggestion {
  sessionId: string;
  sourceEntryId: string;
  text: string;
  dismissed?: boolean;
}

export interface RemotePromptSuggestion {
  turnId: string;
  text: string;
}

export function hasNativePromptSuggestion(
  session: PersistentChatSession | null,
  suggestion?: NativePromptSuggestion,
): boolean {
  if (!session || !suggestion || suggestion.sessionId !== session.sessionId) return false;
  const leaf = session.activeLeafId === undefined ? session.entries.at(-1)?.id : session.activeLeafId;
  return suggestion.sourceEntryId === leaf;
}

export function nativePromptSuggestion(session: PersistentChatSession | null, suggestion?: NativePromptSuggestion): string | undefined {
  if (!hasNativePromptSuggestion(session, suggestion) || suggestion?.dismissed) return undefined;
  return suggestion?.text;
}

export function remotePromptSuggestionKey(runnerId: string, hubSessionId: string, turnId: string): string {
  return `${runnerId}:${hubSessionId}:${turnId}`;
}

export function resolveVisibleComposerPromptSuggestion(options: {
  suggestedReplies?: boolean;
  stageVisible?: boolean;
  blocked?: boolean;
  text?: string;
}): string | undefined {
  if (!options.suggestedReplies || !options.stageVisible || options.blocked) return undefined;
  return options.text || undefined;
}

export function resolveRemotePromptSuggestionState(
  suggestion: RemotePromptSuggestion | undefined,
  target: { runnerId: string; hubSessionId: string } | null,
  dismissedKeys: ReadonlySet<string>,
): { key?: string; text?: string; hasModelSuggestion: boolean } {
  if (!target || !suggestion) return { hasModelSuggestion: false };
  const key = remotePromptSuggestionKey(target.runnerId, target.hubSessionId, suggestion.turnId);
  return {
    key,
    text: dismissedKeys.has(key) ? undefined : suggestion.text,
    hasModelSuggestion: true,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

export function readPromptSuggestionText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && new TextEncoder().encode(text).length <= 1024 ? text : undefined;
}

export function latestRemotePromptSuggestion(
  events: readonly RemoteEventEnvelope[], hubSessionId: string,
): RemotePromptSuggestion | undefined {
  let turnId: string | undefined;
  let finished = false;
  let suggestion: string | undefined;
  for (const { payload } of events) {
    const event = record(payload.event);
    if (event?.hub_session_id !== hubSessionId) continue;
    const params = record(record(event.raw)?.params);
    const turn = record(params?.turn);
    if (event.kind === 'turn/started' && typeof turn?.id === 'string' && turn.id !== turnId) {
      turnId = turn.id;
      finished = false;
      suggestion = undefined;
    } else if (event.kind === 'turn/completed' && typeof turn?.id === 'string' && (!turnId || turnId === turn.id)) {
      turnId = turn.id;
      finished = turn.status === 'completed';
    } else if (event.kind === 'turn/promptSuggestion/updated' && turnId && params?.turnId === turnId) {
      suggestion = readPromptSuggestionText(params.text);
    }
  }
  return finished && turnId && suggestion ? { turnId, text: suggestion } : undefined;
}
