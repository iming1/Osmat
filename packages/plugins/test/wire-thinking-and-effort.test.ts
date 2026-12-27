import { describe, expect, it } from 'vitest';
import { REASONING_EFFORTS, type ModelDescriptor, type ReasoningEffort, type WireTurnRequest } from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  hasUnsignedAnthropicToolContinuation,
  resolveThinkingBudgetTokens,
} from '../src/index.js';

/**
 * Regression tests for monotonic thinking token budgets (`max`/`ultra`/`persistent`),
 * Anthropic `supportedEfforts` enforcement, and unsigned tool-continuation guards.
 * @author Tanner
 */

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4-5-20250929',
  displayName: 'Claude Sonnet 4.5',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier reasoning'],
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  reasoning: true,
  supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const GEMINI_MODEL: ModelDescriptor = {
  id: 'gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  tier: 'frontier',
  tierScore: 94,
  tierReasons: ['frontier reasoning'],
  contextWindow: 1_000_000,
  maxOutputTokens: 65_536,
  reasoning: true,
  supportedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

function makeRequest(overrides: Partial<WireTurnRequest> = {}): WireTurnRequest {
  return {
    endpointBase: 'https://api.anthropic.com',
    apiKey: 'test-key',
    sessionId: 'sess-thinking-test',
    model: CLAUDE_MODEL,
    effort: 'high',
    systemBlocks: ['You are Osmat.'],
    messages: [{ role: 'user', content: 'Analyze the architecture.' }],
    tools: [],
    ...overrides,
  };
}

describe('Wire thinking budgets & Anthropic guards (@osmat/plugins)', () => {
  it('maps REASONING_EFFORTS monotonically for Anthropic and Gemini with 32768 above xhigh', () => {
    const anthropicBudgets = REASONING_EFFORTS.map((effort) =>
      resolveThinkingBudgetTokens(effort, 'anthropic-messages'),
    );
    const geminiBudgets = REASONING_EFFORTS.map((effort) =>
      resolveThinkingBudgetTokens(effort, 'gemini-generate-content'),
    );

    expect(anthropicBudgets).toEqual([0, 1024, 2048, 4096, 8192, 16384, 32768, 32768, 32768]);
    expect(geminiBudgets).toEqual([0, 512, 1024, 4096, 8192, 16384, 32768, 32768, 32768]);
    expect(resolveThinkingBudgetTokens(undefined, 'anthropic-messages')).toBe(0);
    expect(resolveThinkingBudgetTokens(undefined, 'gemini-generate-content')).toBe(0);

    for (let i = 1; i < anthropicBudgets.length; i += 1) {
      expect(anthropicBudgets[i]).toBeGreaterThanOrEqual(anthropicBudgets[i - 1]!);
      expect(geminiBudgets[i]).toBeGreaterThanOrEqual(geminiBudgets[i - 1]!);
    }
  });

  it('allocates 32768 thinking tokens for max, ultra, and persistent on Anthropic and Gemini', () => {
    for (const effort of ['max', 'ultra', 'persistent'] as const satisfies ReasoningEffort[]) {
      const anthropicBody = buildAnthropicMessagesBody(makeRequest({ model: CLAUDE_MODEL, effort }));
      expect(anthropicBody.thinking).toEqual({ type: 'enabled', budget_tokens: 32768 });
      expect(anthropicBody.max_tokens).toBe(36864);

      const geminiBody = buildGeminiGenerateContentBody(
        makeRequest({
          endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
          model: GEMINI_MODEL,
          effort,
        }),
      );
      expect(geminiBody.generationConfig).toEqual({
        maxOutputTokens: 36864,
        thinkingConfig: { includeThoughts: true, thinkingBudget: 32768 },
      });
    }
  });

  it('clamps high-tier thinking budgets below model maxOutputTokens on Anthropic and Gemini', () => {
    const tightClaude: ModelDescriptor = { ...CLAUDE_MODEL, maxOutputTokens: 16_384 };
    const anthropicBody = buildAnthropicMessagesBody(makeRequest({ model: tightClaude, effort: 'max' }));
    expect(anthropicBody.max_tokens).toBe(16_384);
    expect(anthropicBody.thinking).toEqual({ type: 'enabled', budget_tokens: 15_360 });

    const tinyClaude: ModelDescriptor = { ...CLAUDE_MODEL, maxOutputTokens: 1024 };
    const tinyAnthropicBody = buildAnthropicMessagesBody(makeRequest({ model: tinyClaude, effort: 'max' }));
    expect(tinyAnthropicBody.max_tokens).toBe(1024);
    expect(tinyAnthropicBody.thinking).toBeUndefined();

    const tightGemini: ModelDescriptor = { ...GEMINI_MODEL, maxOutputTokens: 16_384 };
    const geminiBody = buildGeminiGenerateContentBody(
      makeRequest({
        endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
        model: tightGemini,
        effort: 'ultra',
      }),
    );
    expect(geminiBody.generationConfig).toEqual({
      maxOutputTokens: 16_384,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 15_360 },
    });
  });

  it('enforces model.supportedEfforts in buildAnthropicMessagesBody and buildGeminiGenerateContentBody', () => {
    const limitedClaude: ModelDescriptor = { ...CLAUDE_MODEL, supportedEfforts: ['low', 'medium', 'high'] };
    const blockedAnthropic = buildAnthropicMessagesBody(makeRequest({ model: limitedClaude, effort: 'max' }));
    expect(blockedAnthropic.thinking).toBeUndefined();

    const allowedAnthropic = buildAnthropicMessagesBody(makeRequest({ model: limitedClaude, effort: 'high' }));
    expect(allowedAnthropic.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });

    const limitedGemini: ModelDescriptor = { ...GEMINI_MODEL, supportedEfforts: ['low', 'medium'] };
    const blockedGemini = buildGeminiGenerateContentBody(
      makeRequest({
        endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
        model: limitedGemini,
        effort: 'max',
      }),
    );
    expect((blockedGemini.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig).toBeUndefined();
  });

  it('suppresses Anthropic thinking on unsigned tool continuations while keeping signed continuations enabled', () => {
    const unsignedBody = buildAnthropicMessagesBody(
      makeRequest({
        effort: 'high',
        messages: [
          { role: 'user', content: 'Check package.json' },
          {
            role: 'assistant',
            content: 'Reading file.',
            thinking: 'Unsigned thinking stripped before replay',
            toolCalls: [{ id: 'toolu_01', name: 'read_file', input: { path: 'package.json' } }],
          },
          { role: 'tool_result', toolCallId: 'toolu_01', toolName: 'read_file', content: '{"name":"osmat"}' },
        ],
      }),
    );
    expect(unsignedBody.thinking).toBeUndefined();

    const signedBody = buildAnthropicMessagesBody(
      makeRequest({
        effort: 'high',
        messages: [
          { role: 'user', content: 'Check package.json' },
          {
            role: 'assistant',
            content: 'Reading file.',
            thinking: 'Signed thinking',
            thinkingSignature: 'sig_valid_abc',
            toolCalls: [{ id: 'toolu_02', name: 'read_file', input: { path: 'package.json' } }],
          },
          { role: 'tool_result', toolCallId: 'toolu_02', toolName: 'read_file', content: '{"name":"osmat"}' },
        ],
      }),
    );
    expect(signedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });

    const redactedBody = buildAnthropicMessagesBody(
      makeRequest({
        effort: 'high',
        messages: [
          { role: 'user', content: 'Check package.json' },
          {
            role: 'assistant',
            content: 'Reading file.',
            redactedThinking: 'redacted_blob_xyz',
            toolCalls: [{ id: 'toolu_03', name: 'read_file', input: { path: 'package.json' } }],
          },
          { role: 'tool_result', toolCallId: 'toolu_03', toolName: 'read_file', content: '{"name":"osmat"}' },
        ],
      }),
    );
    expect(redactedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });

  it('keeps Anthropic thinking enabled on a fresh user turn after an older unsigned assistant turn', () => {
    const freshTurnBody = buildAnthropicMessagesBody(
      makeRequest({
        effort: 'high',
        messages: [
          { role: 'user', content: 'Read README.md' },
          {
            role: 'assistant',
            content: 'Reading README.',
            thinking: 'Unsigned older thought',
            toolCalls: [{ id: 'toolu_old', name: 'read_file', input: { path: 'README.md' } }],
          },
          { role: 'tool_result', toolCallId: 'toolu_old', toolName: 'read_file', content: '# Osmat' },
          { role: 'assistant', content: 'Done reading README.' },
          { role: 'user', content: 'Now summarize the architecture.' },
        ],
      }),
    );
    expect(freshTurnBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });

    expect(
      hasUnsignedAnthropicToolContinuation([
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      ]),
    ).toBe(true);
    expect(
      hasUnsignedAnthropicToolContinuation([
        { role: 'assistant', content: 'plain text' },
        { role: 'user', content: [{ type: 'text', text: 'new question' }] },
      ]),
    ).toBe(false);
  });
});
