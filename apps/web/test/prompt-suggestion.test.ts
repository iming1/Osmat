import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ComposerPromptSuggestion } from '../src/components/ComposerToolbar';
import {
  hasNativePromptSuggestion,
  latestRemotePromptSuggestion,
  nativePromptSuggestion,
  remotePromptSuggestionKey,
  resolveRemotePromptSuggestionState,
  resolveVisibleComposerPromptSuggestion,
} from '../src/lib/promptSuggestion';

function frame(cursor: number, kind: string, params: object, hubSessionId = 'hub') {
  return { cursor, runner_id: 'runner', payload: { type: 'event', event: {
    kind, hub_session_id: hubSessionId, raw: { params },
  } } };
}

const begin = frame(1, 'turn/started', { turn: { id: 'first' } });
const finish = frame(2, 'turn/completed', { turn: { id: 'first', status: 'completed' } });
const suggested = frame(3, 'turn/promptSuggestion/updated', { turnId: 'first', text: '运行测试' });

it('returns turn identity and text only for a completed suggestion on the current session and latest turn', () => {
  expect(latestRemotePromptSuggestion([begin, finish, suggested], 'hub')).toEqual({ turnId: 'first', text: '运行测试' });
  expect(latestRemotePromptSuggestion([begin, finish, suggested], 'other')).toBeUndefined();
  expect(latestRemotePromptSuggestion([begin, suggested], 'hub')).toBeUndefined();
  const next = frame(4, 'turn/started', { turn: { id: 'next' } });
  expect(latestRemotePromptSuggestion([begin, next, finish, suggested], 'hub')).toBeUndefined();
  const failed = frame(5, 'turn/completed', { turn: { id: 'next', status: 'failed' } });
  const late = frame(6, 'turn/promptSuggestion/updated', { turnId: 'next', text: '应忽略' });
  expect(latestRemotePromptSuggestion([begin, finish, suggested, next, failed, late], 'hub')).toBeUndefined();
});

it('gates composer prompt suggestions on suggestedReplies preference and visibility state', () => {
  expect(resolveVisibleComposerPromptSuggestion({ suggestedReplies: false, stageVisible: true, blocked: false, text: '运行测试' })).toBeUndefined();
  expect(resolveVisibleComposerPromptSuggestion({ stageVisible: true, blocked: false, text: '运行测试' })).toBeUndefined();
  expect(resolveVisibleComposerPromptSuggestion({ suggestedReplies: true, stageVisible: false, blocked: false, text: '运行测试' })).toBeUndefined();
  expect(resolveVisibleComposerPromptSuggestion({ suggestedReplies: true, stageVisible: true, blocked: true, text: '运行测试' })).toBeUndefined();
  expect(resolveVisibleComposerPromptSuggestion({ suggestedReplies: true, stageVisible: true, blocked: false, text: '运行测试' })).toBe('运行测试');
});

it('handles native dismissal while preserving timeline deduplication until a new turn completes', () => {
  const session = { sessionId: 'source', activeLeafId: 'answer', entries: [] } as unknown as PersistentChatSession;
  const suggestion = { sessionId: 'source', sourceEntryId: 'answer', text: '<继续>' };

  expect(hasNativePromptSuggestion(session, suggestion)).toBe(true);
  expect(nativePromptSuggestion(session, suggestion)).toBe('<继续>');

  // Dismissing hides the composer chip but keeps hasNativePromptSuggestion true so heuristic chips do not pop in.
  const dismissed = { ...suggestion, dismissed: true };
  expect(nativePromptSuggestion(session, dismissed)).toBeUndefined();
  expect(hasNativePromptSuggestion(session, dismissed)).toBe(true);

  // A new turn supersedes dismissal; if no model suggestion exists yet, timeline fallback can render.
  const nextTurnSession = { ...session, activeLeafId: 'answer-2' } as PersistentChatSession;
  expect(hasNativePromptSuggestion(nextTurnSession, dismissed)).toBe(false);
  expect(nativePromptSuggestion(nextTurnSession, { sessionId: 'source', sourceEntryId: 'answer-2', text: '检查日志' })).toBe('检查日志');

  // Other sessions, branches, or null leaf hide the suggestion.
  expect(nativePromptSuggestion({ ...session, sessionId: 'other' }, suggestion)).toBeUndefined();
  expect(hasNativePromptSuggestion({ ...session, sessionId: 'other' }, suggestion)).toBe(false);
  expect(hasNativePromptSuggestion({ entries: [] } as unknown as PersistentChatSession, undefined)).toBe(false);
  expect(nativePromptSuggestion({ entries: [] } as unknown as PersistentChatSession, undefined)).toBeUndefined();
  expect(nativePromptSuggestion({ ...session, activeLeafId: 'older' }, suggestion)).toBeUndefined();
  expect(nativePromptSuggestion({ ...session, activeLeafId: null, entries: [{ id: 'answer' }] } as PersistentChatSession, suggestion)).toBeUndefined();
});

it('tracks remote dismissal by runner:session:turn key, suppresses timeline followups, and resets on new turn', () => {
  const target = { runnerId: 'r1', hubSessionId: 'hub' };
  const firstSuggestion = latestRemotePromptSuggestion([begin, finish, suggested], 'hub');
  const dismissed = new Set<string>();

  const active = resolveRemotePromptSuggestionState(firstSuggestion, target, dismissed);
  expect(active).toEqual({ key: 'r1:hub:first', text: '运行测试', hasModelSuggestion: true });
  expect(remotePromptSuggestionKey('r1', 'hub', 'first')).toBe('r1:hub:first');

  // Dismissing hides text while keeping hasModelSuggestion true across session switches / re-renders.
  dismissed.add(active.key!);
  expect(resolveRemotePromptSuggestionState(firstSuggestion, target, dismissed)).toEqual({
    key: 'r1:hub:first',
    text: undefined,
    hasModelSuggestion: true,
  });

  // Switching to another session with no model suggestion allows timeline fallback.
  expect(resolveRemotePromptSuggestionState(undefined, { runnerId: 'r1', hubSessionId: 'other' }, dismissed)).toEqual({
    hasModelSuggestion: false,
  });

  // Switching back to the original session keeps turn 'first' dismissed.
  expect(resolveRemotePromptSuggestionState(firstSuggestion, target, dismissed).text).toBeUndefined();

  // Completing a new turn supersedes dismissal automatically.
  const secondBegin = frame(4, 'turn/started', { turn: { id: 'second' } });
  const secondFinish = frame(5, 'turn/completed', { turn: { id: 'second', status: 'completed' } });
  const secondSuggested = frame(6, 'turn/promptSuggestion/updated', { turnId: 'second', text: '提交变更' });
  const nextSuggestion = latestRemotePromptSuggestion([begin, finish, suggested, secondBegin, secondFinish, secondSuggested], 'hub');
  expect(resolveRemotePromptSuggestionState(nextSuggestion, target, dismissed)).toEqual({
    key: 'r1:hub:second',
    text: '提交变更',
    hasModelSuggestion: true,
  });
});

it('renders sibling accept and dismiss buttons with localized aria-labels and no submit control', () => {
  const zhHtml = renderToStaticMarkup(createElement(ComposerPromptSuggestion, {
    text: '<继续>',
    isEn: false,
    onAccept: () => {},
    onDismiss: () => {},
  }));
  expect(zhHtml).toContain('class="composer-prompt-suggestion-wrap"');
  expect(zhHtml).toContain('aria-label="填入建议提示词: &lt;继续&gt;"');
  expect(zhHtml).toContain('aria-label="关闭建议提示词"');
  expect(zhHtml).toContain('class="composer-prompt-suggestion-dismiss"');
  expect(zhHtml).not.toContain('type="submit"');

  const enHtml = renderToStaticMarkup(createElement(ComposerPromptSuggestion, {
    text: 'Run tests',
    isEn: true,
    onAccept: () => {},
    onDismiss: () => {},
  }));
  expect(enHtml).toContain('aria-label="Use suggested prompt: Run tests"');
  expect(enHtml).toContain('aria-label="Dismiss suggested prompt"');

  expect(renderToStaticMarkup(createElement(ComposerPromptSuggestion, {
    text: undefined,
    isEn: true,
    onAccept: () => {},
    onDismiss: () => {},
  }))).toBe('');
});
