/**
 * Osmat Web — Parallel Model Comparison Tests (`multi-model-compare.test.ts`).
 * Verifies:
 * 1. `@model:` mention provider autocomplete & `parseModelMentionsFromPrompt`.
 * 2. `resolveEffectiveCompareTargets` merges picker + `@model:` mentions, dedupes, caps at 4.
 * 3. `applyCompareSseEvent` multiplexed SSE state reducer (partial failures, independent abort, nullable metrics).
 * 4. `buildCompareSiblingMap` for both explicit `compareGroupId` and legacy `Retry with model…` siblings.
 * 5. `MultiModelCompareGroup` responsive rendering (desktop horizontal/grid/fold, mobile segmented tabs,
 *    browse vs promote separation, honest error states, nullable metrics).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, SessionTreeEntry } from '@osmat/protocol';
import { parseModelMentionsFromPrompt } from '../src/lib/composerMentionProviders';
import { resolveComposerAutocomplete } from '../src/lib/composerAutocompleteEngine';
import { resolveEffectiveCompareTargets } from '../src/components/MultiModelTargetPicker';
import { applyCompareSseEvent } from '../src/state/compareRunActions';
import {
  buildCompareSiblingMap,
  MultiModelCompareGroup,
} from '../src/components/MultiModelCompareGroup';
import type { ActiveCompareRun } from '../src/types/product';

const SAMPLE_MODELS: ModelDescriptor[] = [
  { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic' },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google' },
  { id: 'deepseek-r1', displayName: 'DeepSeek R1', provider: 'deepseek' },
  { id: 'qwen-max', displayName: 'Qwen Max', provider: 'qwen' },
];

const MODEL_BY_ID = new Map<string, ModelDescriptor>(SAMPLE_MODELS.map((m) => [m.id, m]));

describe('@model: mention provider & target resolution', () => {
  it('resolves @model: autocomplete suggestions from configured models', () => {
    const match = resolveComposerAutocomplete({
      text: 'Compare @model:gpt',
      cursor: 'Compare @model:gpt'.length,
      commands: [],
      files: [],
      models: SAMPLE_MODELS,
      isEn: true,
    });
    expect(match).not.toBeNull();
    expect(match?.mode).toBe('mention');
    expect(match?.items.some((item) => item.id === 'mention:model:gpt-4o')).toBe(true);
    expect(match?.items[0]?.insertText).toBe('@model:gpt-4o ');
  });

  it('extracts @model: mentions and cleans prompt text', () => {
    const res = parseModelMentionsFromPrompt(
      '@model:claude-sonnet-4 @model:gpt-4o Explain Raft consensus',
      SAMPLE_MODELS,
    );
    expect(res.mentionedModelIds).toEqual(['claude-sonnet-4', 'gpt-4o']);
    expect(res.cleanedPrompt).toBe('Explain Raft consensus');
  });

  it('merges picker and @model: mentions, dedupes, and caps at 4 targets', () => {
    const merged = resolveEffectiveCompareTargets(
      ['claude-sonnet-4', 'gpt-4o'],
      '@model:gpt-4o @model:gemini-2.5-pro @model:deepseek-r1 @model:qwen-max Summarize',
      SAMPLE_MODELS,
    );
    expect(merged.modelIds).toEqual([
      'claude-sonnet-4',
      'gpt-4o',
      'gemini-2.5-pro',
      'deepseek-r1',
    ]);
    expect(merged.cleanedPrompt).toBe('Summarize');
  });
});

describe('applyCompareSseEvent multiplexed reducer', () => {
  it('routes deltas independently and records honest errors & nullable metrics', () => {
    const base: ActiveCompareRun = {
      compareGroupId: 'cmp_1',
      sessionId: 'sess_1',
      userEntryId: 'u_1',
      prompt: 'Compare',
      startedAtMs: 1000,
      targets: [
        {
          runId: 'r_a',
          modelId: 'claude-sonnet-4',
          targetIndex: 0,
          status: 'streaming',
          entryId: null,
          assistantText: '',
          thinkingText: '',
          activeTools: [],
          startedAtMs: 1000,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
        {
          runId: 'r_b',
          modelId: 'gpt-4o',
          targetIndex: 1,
          status: 'streaming',
          entryId: null,
          assistantText: '',
          thinkingText: '',
          activeTools: [],
          startedAtMs: 1000,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
      ],
    };

    let state = applyCompareSseEvent(base, {
      type: 'text_delta',
      runId: 'r_a',
      modelId: 'claude-sonnet-4',
      delta: 'Claude answer',
    });
    state = applyCompareSseEvent(state, {
      type: 'thinking_delta',
      runId: 'r_b',
      modelId: 'gpt-4o',
      delta: 'Thinking...',
    });
    state = applyCompareSseEvent(state, {
      type: 'compare_target_done',
      runId: 'r_a',
      modelId: 'claude-sonnet-4',
      ok: true,
      durationMs: 1250,
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    });
    state = applyCompareSseEvent(state, {
      type: 'compare_target_done',
      runId: 'r_b',
      modelId: 'gpt-4o',
      ok: false,
      errorMessage: 'HTTP 429 rate limited',
      durationMs: 420,
      usage: null,
    });

    expect(state?.targets[0]?.assistantText).toBe('Claude answer');
    expect(state?.targets[0]?.status).toBe('completed');
    expect(state?.targets[0]?.usage?.outputTokens).toBe(40);
    expect(state?.targets[1]?.thinkingText).toBe('Thinking...');
    expect(state?.targets[1]?.status).toBe('failed');
    expect(state?.targets[1]?.errorMessage).toBe('HTTP 429 rate limited');
    expect(state?.targets[1]?.usage).toBeNull();
  });
});

describe('buildCompareSiblingMap', () => {
  it('groups explicit compareGroupId siblings and legacy Retry with model siblings', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, kind: 'user', content: 'Q1', timestamp: '2026-01-01T00:00:00Z' },
      { id: 'a1', parentId: 'u1', kind: 'assistant', content: 'A1', modelId: 'claude-sonnet-4', compareGroupId: 'cmp_1', timestamp: '2026-01-01T00:00:01Z' },
      { id: 'a2', parentId: 'u1', kind: 'assistant', content: 'A2', modelId: 'gpt-4o', compareGroupId: 'cmp_1', timestamp: '2026-01-01T00:00:02Z' },
      { id: 'u2', parentId: 'a1', kind: 'user', content: 'Q2', timestamp: '2026-01-01T00:00:03Z' },
      { id: 'b1', parentId: 'u2', kind: 'assistant', content: 'B1', modelId: 'claude-sonnet-4', timestamp: '2026-01-01T00:00:04Z' },
      { id: 'b2', parentId: 'u2', kind: 'assistant', content: 'B2', modelId: 'gemini-2.5-pro', timestamp: '2026-01-01T00:00:05Z' },
    ];

    const map = buildCompareSiblingMap(entries);
    expect(map.get('a1')?.hasExplicitCompareGroup).toBe(true);
    expect(map.get('a1')?.siblings.map((s) => s.id)).toEqual(['a1', 'a2']);
    expect(map.get('a2')?.userEntryId).toBe('u1');
    expect(map.get('b1')?.hasExplicitCompareGroup).toBe(false);
    expect(map.get('b1')?.siblings.map((s) => s.id)).toEqual(['b1', 'b2']);
  });
});

describe('MultiModelCompareGroup responsive rendering & browse-vs-promote', () => {
  const historicalGroup = {
    userEntryId: 'u1',
    compareGroupId: 'cmp_1',
    hasExplicitCompareGroup: true,
    siblings: [
      {
        id: 'a1',
        parentId: 'u1',
        kind: 'assistant' as const,
        content: 'Claude side-by-side output',
        modelId: 'claude-sonnet-4',
        compareGroupId: 'cmp_1',
        timestamp: '2026-01-01T00:00:01.400Z',
      },
      {
        id: 'a2',
        parentId: 'u1',
        kind: 'assistant' as const,
        content: 'Upstream timeout after 30s',
        modelId: 'gpt-4o',
        compareGroupId: 'cmp_1',
        timestamp: '2026-01-01T00:00:02.000Z',
        isError: true,
      },
    ],
  };

  it('renders desktop side-by-side cards with promote state, honest error, and never mutates activeLeafId on render', () => {
    const onPromote = vi.fn();
    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup,
        userTimestamp: '2026-01-01T00:00:00.000Z',
        modelById: MODEL_BY_ID,
        activeEntryId: 'a1',
        isMobile: false,
        showReasoning: true,
        onPromoteEntry: onPromote,
        onFoldToPager: vi.fn(),
        onRetryTarget: vi.fn(),
      }),
    );

    expect(html).toContain('Claude Sonnet 4');
    expect(html).toContain('GPT-4o');
    expect(html).toContain('Claude side-by-side output');
    expect(html).toContain('Upstream timeout after 30s');
    expect(html).toContain('is-promoted');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('1.4s');
    expect(html).not.toContain('0 tok');
    expect(onPromote).not.toHaveBeenCalled();
  });

  it('renders mobile segmented tabs (role=tablist) and single tabpanel card', () => {
    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup,
        userTimestamp: '2026-01-01T00:00:00.000Z',
        modelById: MODEL_BY_ID,
        activeEntryId: 'a1',
        isMobile: true,
        showReasoning: true,
        onPromoteEntry: vi.fn(),
      }),
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
  });

  it('renders live streaming controls (per-card stop and top-level stop all)', () => {
    const liveRun: ActiveCompareRun = {
      compareGroupId: 'cmp_live',
      sessionId: 'sess_1',
      userEntryId: 'u_live',
      prompt: 'Live prompt',
      startedAtMs: Date.now() - 500,
      targets: [
        {
          runId: 'r1',
          modelId: 'claude-sonnet-4',
          targetIndex: 0,
          status: 'streaming',
          entryId: null,
          assistantText: 'Streaming chunk 1',
          thinkingText: '',
          activeTools: [],
          startedAtMs: Date.now() - 500,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
        {
          runId: 'r2',
          modelId: 'gpt-4o',
          targetIndex: 1,
          status: 'completed',
          entryId: 'e2',
          assistantText: 'Finished chunk 2',
          thinkingText: '',
          activeTools: [],
          startedAtMs: Date.now() - 500,
          durationMs: 450,
          ttftMs: 120,
          usage: null,
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'live',
        liveRun,
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: true,
        onStopTarget: vi.fn(),
        onStopAll: vi.fn(),
      }),
    );

    expect(html).toContain('Streaming chunk 1');
    expect(html).toContain('Finished chunk 2');
    expect(html).toContain('compare-stop-all-btn');
    expect(html).toContain('<span>停止</span>');
  });
});
