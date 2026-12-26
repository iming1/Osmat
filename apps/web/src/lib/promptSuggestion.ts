import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteEventEnvelope } from './agenthubRemoteFold';

export interface NativePromptSuggestion {
  sessionId: string;
  sourceEntryId: string;
  text: string;
}

export function nativePromptSuggestion(session: PersistentChatSession | null, suggestion?: NativePromptSuggestion): string | undefined {
  if (!session || suggestion?.sessionId !== session.sessionId) return undefined;
  const leaf = session.activeLeafId === undefined ? session.entries.at(-1)?.id : session.activeLeafId;
  return suggestion.sourceEntryId === leaf ? suggestion.text : undefined;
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
): string | undefined {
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
  return finished ? suggestion : undefined;
}
