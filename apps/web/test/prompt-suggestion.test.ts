import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { ComposerPromptSuggestion } from '../src/components/ComposerToolbar';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  hasNativePromptSuggestion,
  latestRemotePromptSuggestion,
  nativePromptSuggestion,
  remotePromptSuggestionKey,
  resolveRemotePromptSuggestionState,
  resolveVisibleComposerPromptSuggestion,
} from '../src/lib/promptSuggestion';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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

it('wires remote prompt suggestion deduplication into AgentHubTurnList and does not resurrect after dismissal during streaming', () => {
  const items: MergedRemoteTranscriptItem[] = [
    { id: 'u1', kind: 'user', text: 'First question' },
    { id: 'a1', kind: 'assistant', text: 'First answer.' },
    { id: 'u2', kind: 'user', text: 'Run tests' },
    { id: 'a2', kind: 'assistant', text: '```ts\nexport const ok = true;\n```' },
  ];
  const session: RemoteSessionInfo = {
    runnerId: 'r1',
    hubSessionId: 'hub',
    title: 'Prompt Suggestion Test',
    agent: 'codex',
    workspacePath: '/demo/workspace',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'g1',
    online: true,
  };
  const makeHub = (overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore => ({
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    hasPendingOptimisticPrompt: false,
    activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' },
    activeItems: items,
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    queue: { items: [], attachments: [], setAttachments: () => {} },
    resolvingIds: new Set<string>(),
    pendingCountForSession: () => 0,
    runners: [{ id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' }],
    sessions: [],
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt: async () => true,
    sendSessionCommand: async () => true,
    resolveApproval: async () => true,
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
    dismissPromptSuggestion: () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore);
  const renderStage = (hub: AgentHubGlobalStore, nextSession: RemoteSessionInfo = session) =>
    renderToStaticMarkup(createElement(
      I18nProvider,
      { locale: 'en', setLocale: () => {} },
      createElement(AgentHubMainStage, {
        agentHub: hub,
        stageVisible: true,
        session: nextSession,
        isMobile: false,
        chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
      }),
    ));

  // Active model suggestion hides timeline followups and renders composer suggestion + dismiss button.
  const activeHtml = renderStage(makeHub({
    activePromptSuggestion: 'Run build',
    hasActivePromptSuggestion: true,
  }));
  expect(activeHtml).toContain('composer-prompt-suggestion-wrap');
  expect(activeHtml).toContain('aria-label="Dismiss suggested prompt"');
  expect(activeHtml).not.toContain('timeline-followup-row');

  // After dismissal (and even if trailing events arrive for the same turn), neither suggestion nor followups resurrect.
  const dismissed = new Set<string>(['r1:hub:first']);
  const trailingUpdate = frame(4, 'turn/promptSuggestion/updated', { turnId: 'first', text: 'Run build again' });
  const afterTrailing = resolveRemotePromptSuggestionState(
    latestRemotePromptSuggestion([begin, finish, suggested, trailingUpdate], 'hub'),
    { runnerId: 'r1', hubSessionId: 'hub' },
    dismissed,
  );
  expect(afterTrailing).toEqual({ key: 'r1:hub:first', text: undefined, hasModelSuggestion: true });
  const dismissedHtml = renderStage(makeHub({
    activePromptSuggestion: afterTrailing.text,
    hasActivePromptSuggestion: afterTrailing.hasModelSuggestion,
  }));
  expect(dismissedHtml).not.toContain('composer-prompt-suggestion-wrap');
  expect(dismissedHtml).not.toContain('timeline-followup-row');

  // Streaming deltas on a subsequent turn also keep both suppressed.
  const streamingHtml = renderStage(
    makeHub({
      activeItems: [...items, { id: 'u3', kind: 'user', text: 'Next' }, { id: 'a3', kind: 'assistant', text: 'Streaming...' }],
      activePromptSuggestion: afterTrailing.text,
      hasActivePromptSuggestion: afterTrailing.hasModelSuggestion,
    }),
    { ...session, executionState: 'running', currentTurnId: 'second' },
  );
  expect(streamingHtml).not.toContain('composer-prompt-suggestion-wrap');
  expect(streamingHtml).not.toContain('timeline-followup-row');
});

it('wires native prompt suggestion deduplication into OsmatHistoricalTurns and stays suppressed after dismissal during streaming', () => {
  const session: PersistentChatSession = {
    sessionId: 's1',
    title: 'Native Test',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:01:00.000Z',
    activeLeafId: 'a1',
    entries: [
      { id: 'u1', kind: 'user', content: 'Fix bug', timestamp: '2026-12-26T09:00:00.000Z', parentId: null },
      { id: 'a1', kind: 'assistant', content: '```ts\nexport const ok = true;\n```', timestamp: '2026-12-26T09:01:00.000Z', parentId: 'u1' },
    ],
  } as unknown as PersistentChatSession;
  const renderTimeline = (overrides: Partial<OsmatProductStore>) =>
    renderToStaticMarkup(createElement(
      I18nProvider,
      { locale: 'en', setLocale: () => {} },
      createElement(OsmatRemoteTimeline, {
        store: {
          activeSession: session,
          models: [{ id: 'm1', displayName: 'Model 1' }],
          streamingRun: null,
          sessionHistory: 'ready',
          findInChatOpen: false,
          findInChatQuery: '',
          setFindInChatOpen: () => {},
          addQuote: () => {},
          sendPrompt: async () => {},
          selectSession: () => {},
          ...overrides,
        } as unknown as OsmatProductStore,
        isMobile: false,
        chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
      }),
    ));

  // No model suggestion -> heuristic followups render in OsmatHistoricalTurns.
  expect(renderTimeline({ promptSuggestion: undefined })).toContain('timeline-followup-row');

  // Dismissed model suggestion on active leaf -> followups stay suppressed.
  const dismissedSuggestion = { sessionId: 's1', sourceEntryId: 'a1', text: 'Run tests', dismissed: true };
  expect(renderTimeline({ promptSuggestion: dismissedSuggestion })).not.toContain('timeline-followup-row');

  // Streaming run delta while dismissed -> followups still do not resurrect.
  expect(renderTimeline({
    promptSuggestion: dismissedSuggestion,
    streamingRun: {
      runId: 'run-2',
      sessionId: 's1',
      submittedEntryId: 'u2',
      assistantText: 'Streaming token...',
      thinkingText: '',
      activeTools: [],
      todos: [],
      startedAtMs: Date.now(),
    } as unknown as OsmatProductStore['streamingRun'],
  })).not.toContain('timeline-followup-row');
});
