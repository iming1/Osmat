import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ComposerPromptSuggestion } from '../src/components/ComposerToolbar';
import { latestRemotePromptSuggestion, nativePromptSuggestion } from '../src/lib/promptSuggestion';

function frame(cursor: number, kind: string, params: object, hubSessionId = 'hub') {
  return { cursor, runner_id: 'runner', payload: { type: 'event', event: {
    kind, hub_session_id: hubSessionId, raw: { params },
  } } };
}

const begin = frame(1, 'turn/started', { turn: { id: 'first' } });
const finish = frame(2, 'turn/completed', { turn: { id: 'first', status: 'completed' } });
const suggested = frame(3, 'turn/promptSuggestion/updated', { turnId: 'first', text: '运行测试' });

it('shows only a successful suggestion for the current session and most recent turn', () => {
  expect(latestRemotePromptSuggestion([begin, finish, suggested], 'hub')).toBe('运行测试');
  expect(latestRemotePromptSuggestion([begin, finish, suggested], 'other')).toBeUndefined();
  expect(latestRemotePromptSuggestion([begin, suggested], 'hub')).toBeUndefined();
  const next = frame(4, 'turn/started', { turn: { id: 'next' } });
  expect(latestRemotePromptSuggestion([begin, next, finish, suggested], 'hub')).toBeUndefined();
  const failed = frame(5, 'turn/completed', { turn: { id: 'next', status: 'failed' } });
  const late = frame(6, 'turn/promptSuggestion/updated', { turnId: 'next', text: '应忽略' });
  expect(latestRemotePromptSuggestion([begin, finish, suggested, next, failed, late], 'hub')).toBeUndefined();
});

it('hides a native suggestion on another session or branch and renders no submit control', () => {
  const session = { sessionId: 'source', activeLeafId: 'answer', entries: [] } as unknown as PersistentChatSession;
  const suggestion = { sessionId: 'source', sourceEntryId: 'answer', text: '<继续>' };
  expect(nativePromptSuggestion(session, suggestion)).toBe('<继续>');
  expect(nativePromptSuggestion({ ...session, sessionId: 'other' }, suggestion)).toBeUndefined();
  expect(nativePromptSuggestion({ ...session, activeLeafId: 'older' }, suggestion)).toBeUndefined();
  expect(nativePromptSuggestion({ ...session, activeLeafId: null, entries: [{ id: 'answer' }] } as PersistentChatSession, suggestion)).toBeUndefined();
  const html = renderToStaticMarkup(createElement(ComposerPromptSuggestion, { text: suggestion.text, isEn: false, onAccept: () => {} }));
  expect(html).toContain('type="button"');
  expect(html).toContain('&lt;继续&gt;');
});
