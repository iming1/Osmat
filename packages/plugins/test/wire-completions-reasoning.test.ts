import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireStreamEvent } from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildOpenAiCompletionsBody,
  getDefaultModelCatalog,
  hasUnsignedAnthropicToolContinuation,
  parseOpenAiCompletionsSse,
  streamWireModelTurn,
} from '../src/index.js';
import {
  selectAnthropicThinkingBlocksForReplay,
  selectOpenAiReasoningDetailsForReplay,
} from '../src/wire-protocol-helpers.js';

function sseFrame(data: unknown, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

describe('wire Chat Completions reasoning fallback, thinkingBlocks replay, and token limits', () => {
  it('falls back to delta.reasoning on empty reasoning_content while preserving whitespace chunks', async () => {
    const frames = [
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '', reasoning: 'Step 1' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: ' ', reasoning: 'ignored-space' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '\n', reasoning: 'ignored-nl' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '', reasoning: 'Step 2' } }] }),
      sseFrame({ choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] }),
      sseFrame('[DONE]'),
    ];
    const events: WireStreamEvent[] = [];
    const out = await parseOpenAiCompletionsSse(new Response(frames.join('')).body!, {
      markFirstDelta() {},
      onEvent: (ev) => events.push(ev),
    });
    expect(out.streamError).toBeUndefined();
    expect(out.thinking).toBe('Step 1 \nStep 2');
    expect(out.text).toBe('Done');
    expect(events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta)).toEqual(['Step 1', ' ', '\n', 'Step 2']);
  });

  it('replays thinkingBlocks into reasoning_content (skipping redacted_thinking) and gates max_completion_tokens to OpenAI reasoning families', () => {
    const baseModel = getDefaultModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const fireworksR1: ModelDescriptor = {
      ...baseModel,
      id: 'accounts/fireworks/models/deepseek-r1',
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };
    const azureO3: ModelDescriptor = {
      ...baseModel,
      id: 'azure/openai/o3-mini',
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };

    const fwBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://api.fireworks.ai/inference/v1',
      apiKey: 'k',
      sessionId: 's_fw',
      model: fireworksR1,
      effort: 'high',
      maxOutputTokens: 4096,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'run' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [
            { type: 'thinking', thinking: 'First thought' },
            { type: 'redacted_thinking', data: 'opaque_redacted_payload' },
            { type: 'thinking', thinking: ' + second' },
          ],
          toolCalls: [{ id: 'tc_r1', name: 'read_file', inputJson: '{"path":"a.ts"}', input: { path: 'a.ts' } }],
        },
      ],
      tools: [],
    });
    expect(fwBody.max_tokens).toBe(4096);
    expect(fwBody.max_completion_tokens).toBeUndefined();
    expect(fwBody.reasoning_effort).toBe('high');
    const fwAssistant = (fwBody.messages as Array<Record<string, unknown>>)[1];
    expect(fwAssistant?.reasoning_content).toBe('First thought + second');

    // OpenAI reasoning family with multi-segment prefix uses max_completion_tokens and omits reasoning_content on official OpenAI endpoint
    const o3Body = buildOpenAiCompletionsBody({
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'k',
      sessionId: 's_o3',
      model: azureO3,
      effort: 'medium',
      maxOutputTokens: 2048,
      systemBlocks: [],
      messages: [
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [{ type: 'thinking', thinking: 'Hidden on OpenAI' }],
          toolCalls: [{ id: 'tc_o3', name: 'read_file', inputJson: '{}', input: {} }],
        },
      ],
      tools: [],
    });
    expect(o3Body.max_completion_tokens).toBe(2048);
    expect(o3Body.max_tokens).toBeUndefined();
    expect(o3Body.reasoning_effort).toBe('medium');
    expect((o3Body.messages as Array<Record<string, unknown>>)[0]?.reasoning_content).toBeUndefined();
  });

  it('streams OpenRouter reasoning_details without double-counting delta.reasoning and replays on OpenRouter tool turns (including gemini-*), while excluding OpenAI/Azure/native Gemini', async () => {
    const frames = [
      // Chunk 1: both delta.reasoning and reasoning.text arrive together -> must not double-count thinking_delta
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            reasoning: 'Step 1: ',
            reasoning_details: [
              { type: 'reasoning.text', index: 0, text: 'Step 1: ', format: 'anthropic-claude-v1' },
            ],
          },
        }],
      }),
      // Chunk 2: reasoning.text continuation + signature without delta.reasoning
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            reasoning_details: [
              { type: 'reasoning.text', index: 0, text: 'inspect file', signature: 'sig_or_1', format: 'anthropic-claude-v1' },
            ],
          },
        }],
      }),
      // Chunk 3: reasoning.summary + reasoning.encrypted (e.g. Gemini thought signature via OpenRouter)
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            reasoning_details: [
              { type: 'reasoning.summary', index: 1, summary: ' Summary note', format: 'google-gemini-v1' },
              { type: 'reasoning.encrypted', index: 2, id: 'enc_1', data: 'opaque_thought_sig_xyz', format: 'google-gemini-v1' },
            ],
          },
        }],
      }),
      // Chunk 4: tool call + finish
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_or_1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
      sseFrame('[DONE]'),
    ];

    const events: WireStreamEvent[] = [];
    const out = await parseOpenAiCompletionsSse(new Response(frames.join('')).body!, {
      markFirstDelta() {},
      onEvent: (ev) => events.push(ev),
      endpointBase: 'https://openrouter.ai/api/v1',
    });

    expect(out.streamError).toBeUndefined();
    expect(out.thinking).toBe('Step 1: inspect file Summary note');
    expect(events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta)).toEqual([
      'Step 1: ',
      'inspect file',
      ' Summary note',
    ]);
    expect(out.thinkingSignature).toBe('sig_or_1');
    expect(out.redactedThinking).toBe('opaque_thought_sig_xyz');
    expect(out.thinkingBlocks).toHaveLength(3);
    expect(out.thinkingBlocks?.[0]).toMatchObject({
      type: 'thinking',
      thinking: 'Step 1: inspect file',
      signature: 'sig_or_1',
      reasoningDetailOrigin: 'https://openrouter.ai',
      reasoningDetail: {
        type: 'reasoning.text',
        index: 0,
        text: 'Step 1: inspect file',
        signature: 'sig_or_1',
        format: 'anthropic-claude-v1',
      },
    });
    expect(out.thinkingBlocks?.[1]).toMatchObject({
      type: 'thinking',
      thinking: ' Summary note',
      reasoningDetailOrigin: 'https://openrouter.ai',
      reasoningDetail: {
        type: 'reasoning.summary',
        index: 1,
        summary: ' Summary note',
        format: 'google-gemini-v1',
      },
    });
    expect(out.thinkingBlocks?.[2]).toMatchObject({
      type: 'redacted_thinking',
      data: 'opaque_thought_sig_xyz',
      reasoningDetailOrigin: 'https://openrouter.ai',
      reasoningDetail: {
        type: 'reasoning.encrypted',
        index: 2,
        id: 'enc_1',
        data: 'opaque_thought_sig_xyz',
        format: 'google-gemini-v1',
      },
    });

    const baseModel = getDefaultModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const openRouterGemini: ModelDescriptor = { ...baseModel, id: 'google/gemini-2.5-pro', reasoning: true };
    const openRouterClaude: ModelDescriptor = { ...baseModel, id: 'anthropic/claude-sonnet-4-6', reasoning: true };
    const assistantMsg = {
      role: 'assistant' as const,
      content: '',
      thinking: out.thinking,
      thinkingBlocks: out.thinkingBlocks,
      toolCalls: out.toolCalls,
    };

    // OpenRouter with gemini-* replays reasoning_details when origin matches (even though reasoning_content is suppressed for gemini-*)
    const orGeminiBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
      sessionId: 's_or_gem',
      model: openRouterGemini,
      systemBlocks: [],
      messages: [assistantMsg],
      tools: [],
    });
    const orGeminiAssistant = (orGeminiBody.messages as Array<Record<string, unknown>>)[0];
    expect(orGeminiAssistant?.reasoning_content).toBeUndefined();
    expect(orGeminiAssistant?.reasoning_details).toHaveLength(3);
    expect((orGeminiAssistant?.reasoning_details as Array<Record<string, unknown>>)[2]).toMatchObject({
      type: 'reasoning.encrypted',
      data: 'opaque_thought_sig_xyz',
    });

    // OpenRouter with Claude replays reasoning_details alongside reasoning_content
    const orClaudeBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
      sessionId: 's_or_claude',
      model: openRouterClaude,
      systemBlocks: [],
      messages: [assistantMsg],
      tools: [],
    });
    const orClaudeAssistant = (orClaudeBody.messages as Array<Record<string, unknown>>)[0];
    expect(orClaudeAssistant?.reasoning_details).toHaveLength(3);

    // Official OpenAI, Azure OpenAI, native Gemini, and unrecognized/unknown gateways must NOT receive reasoning_details
    for (const excludedEndpoint of [
      'https://api.openai.com/v1',
      'https://my-resource.openai.azure.com/openai/deployments/gpt-5',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://generativelanguage.googleapis.com/v1beta',
      'https://other.invalid/v1',
      'https://api.deepseek.com/v1',
      'https://evil-openrouter.ai/v1',
      'not-a-valid-url',
      '',
    ]) {
      const excludedBody = buildOpenAiCompletionsBody({
        endpointBase: excludedEndpoint,
        apiKey: 'k',
        sessionId: 's_excl',
        model: openRouterClaude,
        systemBlocks: [],
        messages: [assistantMsg],
        tools: [],
      });
      expect((excludedBody.messages as Array<Record<string, unknown>>)[0]?.reasoning_details).toBeUndefined();
    }
  });

  it('omits reasoning_details on unknown hosts, missing provenance, and cross-gateway switches', async () => {
    const baseModel = getDefaultModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const openRouterModel: ModelDescriptor = {
      ...baseModel,
      id: 'anthropic/claude-sonnet-4-6',
      preferredWireApi: 'openai-completions',
      reasoning: true,
    };

    // 1. Direct helper check with encrypted reasoning block: unknown host and missing origin both return undefined
    const encryptedWithoutOrigin = [
      {
        type: 'redacted_thinking' as const,
        data: 'fake_enc_payload',
        reasoningDetail: { type: 'reasoning.encrypted', id: 'enc_0', data: 'fake_enc_payload' },
      },
    ];
    expect(
      selectOpenAiReasoningDetailsForReplay(encryptedWithoutOrigin, 'https://openrouter.ai/api/v1', 'http://127.0.0.1:3425'),
    ).toBeUndefined();
    expect(
      selectOpenAiReasoningDetailsForReplay(encryptedWithoutOrigin, 'https://other.invalid/v1', 'http://127.0.0.1:3425'),
    ).toBeUndefined();

    const openRouterOriginBlock = [
      {
        type: 'redacted_thinking' as const,
        data: 'fake_enc_payload',
        reasoningDetail: { type: 'reasoning.encrypted', id: 'enc_1', data: 'fake_enc_payload' },
        reasoningDetailOrigin: 'https://openrouter.ai',
      },
    ];
    expect(
      selectOpenAiReasoningDetailsForReplay(openRouterOriginBlock, 'https://openrouter.ai/api/v1', 'http://127.0.0.1:3425'),
    ).toHaveLength(1);
    // Unknown gateway: must NOT replay
    expect(
      selectOpenAiReasoningDetailsForReplay(openRouterOriginBlock, 'https://other.invalid/v1', 'http://127.0.0.1:3425'),
    ).toBeUndefined();
    // Switching from openrouter.ai to a different supported OpenRouter subdomain: must NOT replay
    expect(
      selectOpenAiReasoningDetailsForReplay(openRouterOriginBlock, 'https://eu.openrouter.ai/api/v1', 'http://127.0.0.1:3425'),
    ).toBeUndefined();

    // 2. End-to-end streamWireModelTurn stamps source origin, and switching gateways suppresses replay
    const ssePayload = [
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            reasoning_details: [
              { type: 'reasoning.encrypted', index: 0, id: 'enc_turn1', data: 'opaque_turn1_sig' },
            ],
            tool_calls: [{ index: 0, id: 'call_sw_1', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
      sseFrame('[DONE]'),
    ].join('');

    const fromUnknownGateway = await streamWireModelTurn({
      endpointBase: 'https://other.invalid/v1',
      apiKey: 'k',
      sessionId: 's_switch_1',
      model: openRouterModel,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'check' }],
      tools: [],
      fetchImpl: async () => new Response(ssePayload, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    expect(fromUnknownGateway.ok).toBe(true);
    expect(fromUnknownGateway.thinkingBlocks?.[0]?.reasoningDetailOrigin).toBe('https://other.invalid');

    // Switching from https://other.invalid/v1 -> https://openrouter.ai/api/v1 must NOT replay reasoning_details
    const switchedToOpenRouterBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
      sessionId: 's_switch_2',
      model: openRouterModel,
      systemBlocks: [],
      messages: [
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: fromUnknownGateway.thinkingBlocks,
          toolCalls: fromUnknownGateway.toolCalls,
        },
      ],
      tools: [],
    });
    expect((switchedToOpenRouterBody.messages as Array<Record<string, unknown>>)[0]?.reasoning_details).toBeUndefined();

    // Turn 1 on https://openrouter.ai/api/v1 -> Turn 2 switched to https://eu.openrouter.ai/api/v1 must NOT replay
    const fromOpenRouter = await streamWireModelTurn({
      endpointBase: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
      sessionId: 's_switch_3',
      model: openRouterModel,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'check' }],
      tools: [],
      fetchImpl: async () => new Response(ssePayload, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    expect(fromOpenRouter.ok).toBe(true);
    expect(fromOpenRouter.thinkingBlocks?.[0]?.reasoningDetailOrigin).toBe('https://openrouter.ai');

    const switchedSubdomainBody = buildOpenAiCompletionsBody({
      endpointBase: 'https://eu.openrouter.ai/api/v1',
      apiKey: 'k',
      sessionId: 's_switch_4',
      model: openRouterModel,
      systemBlocks: [],
      messages: [
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: fromOpenRouter.thinkingBlocks,
          toolCalls: fromOpenRouter.toolCalls,
        },
      ],
      tools: [],
    });
    expect((switchedSubdomainBody.messages as Array<Record<string, unknown>>)[0]?.reasoning_details).toBeUndefined();
  });

  it('excludes OpenRouter reasoning blocks from Anthropic replay, disables extended thinking on cross-provider tool continuation, and re-enables on fresh user turns', async () => {
    const frames = [
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            reasoning_details: [
              { type: 'reasoning.text', index: 0, text: 'OpenRouter step', signature: 'sig_or_foreign', format: 'anthropic-claude-v1' },
              { type: 'reasoning.encrypted', index: 1, id: 'enc_foreign', data: 'opaque_or_encrypted', format: 'google-gemini-v1' },
            ],
            tool_calls: [{ index: 0, id: 'call_or_ant_1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
      sseFrame('[DONE]'),
    ];

    const parsed = await parseOpenAiCompletionsSse(new Response(frames.join('')).body!, {
      markFirstDelta() {},
      onEvent() {},
      endpointBase: 'https://openrouter.ai/api/v1',
    });
    expect(parsed.thinkingSignature).toBe('sig_or_foreign');
    expect(parsed.redactedThinking).toBe('opaque_or_encrypted');
    expect(parsed.thinkingBlocks).toHaveLength(2);

    const baseModel = getDefaultModelCatalog()[0]!;
    const claudeModel: ModelDescriptor = {
      ...baseModel,
      id: 'claude-sonnet-4-6',
      preferredWireApi: 'anthropic-messages',
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
    };

    const orAssistantTurn = {
      role: 'assistant' as const,
      content: '',
      thinking: parsed.thinking,
      thinkingSignature: parsed.thinkingSignature,
      redactedThinking: parsed.redactedThinking,
      thinkingBlocks: parsed.thinkingBlocks,
      toolCalls: parsed.toolCalls,
    };

    // 1. Cross-provider tool continuation into direct Anthropic: foreign blocks stripped, thinking disabled
    const continuationBody = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's_or_to_ant_1',
      model: claudeModel,
      effort: 'high',
      maxOutputTokens: 8192,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'inspect a.ts' },
        orAssistantTurn,
        { role: 'tool_result', toolCallId: 'call_or_ant_1', toolName: 'read_file', content: 'file body' },
      ],
      tools: [],
    });

    const formattedMessages = continuationBody.messages as Array<Record<string, unknown>>;
    const formattedAssistantBlocks = formattedMessages[1]?.content as Array<Record<string, unknown>>;
    expect(formattedAssistantBlocks.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking')).toEqual([]);
    expect(formattedAssistantBlocks.map((b) => b.type)).toEqual(['tool_use']);
    expect(hasUnsignedAnthropicToolContinuation(formattedMessages)).toBe(true);
    expect(continuationBody.thinking).toBeUndefined();

    // 2. Subsequent fresh user turn re-enables extended thinking
    const freshTurnBody = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's_or_to_ant_2',
      model: claudeModel,
      effort: 'high',
      maxOutputTokens: 8192,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'inspect a.ts' },
        orAssistantTurn,
        { role: 'tool_result', toolCallId: 'call_or_ant_1', toolName: 'read_file', content: 'file body' },
        { role: 'assistant', content: 'Summary done.' },
        { role: 'user', content: 'now explain it' },
      ],
      tools: [],
    });
    expect(hasUnsignedAnthropicToolContinuation(freshTurnBody.messages as Array<Record<string, unknown>>)).toBe(false);
    expect(freshTurnBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });

    // 3. Native Anthropic signed thinkingBlocks still replay verbatim and keep extended thinking enabled
    const nativeBody = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's_native_ant',
      model: claudeModel,
      effort: 'high',
      maxOutputTokens: 8192,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'inspect b.ts' },
        {
          role: 'assistant',
          content: '',
          thinkingBlocks: [
            { type: 'thinking', thinking: 'Native Claude thought', signature: 'sig_native_1' },
            { type: 'redacted_thinking', data: 'native_redacted_1' },
          ],
          toolCalls: [{ id: 'toolu_native_1', name: 'read_file', inputJson: '{"path":"b.ts"}', input: { path: 'b.ts' } }],
        },
        { role: 'tool_result', toolCallId: 'toolu_native_1', toolName: 'read_file', content: 'b body' },
      ],
      tools: [],
    });
    const nativeMessages = nativeBody.messages as Array<Record<string, unknown>>;
    expect(nativeMessages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'Native Claude thought', signature: 'sig_native_1' },
      { type: 'redacted_thinking', data: 'native_redacted_1' },
      { type: 'tool_use', id: 'toolu_native_1', name: 'read_file', input: { path: 'b.ts' } },
    ]);
    expect(hasUnsignedAnthropicToolContinuation(nativeMessages)).toBe(false);
    expect(nativeBody.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });

  it('handles Anthropic replay edge cases: foreign-only empty turn, mixed native/OpenRouter order, origin-only tag, and legacy fallback', () => {
    const baseModel = getDefaultModelCatalog()[0]!;
    const claudeModel: ModelDescriptor = {
      ...baseModel,
      id: 'claude-sonnet-4-6',
      preferredWireApi: 'anthropic-messages',
      reasoning: true,
      supportedEfforts: ['high'],
    };

    // Foreign-only assistant turn with no content or toolCalls must not emit an empty assistant message
    const emptyForeignBody = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'k',
      sessionId: 's_empty_foreign',
      model: claudeModel,
      effort: 'high',
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: '',
          thinkingSignature: 'sig_or_only',
          redactedThinking: 'enc_or_only',
          thinkingBlocks: [
            {
              type: 'thinking',
              thinking: 'Only foreign reasoning',
              signature: 'sig_or_only',
              reasoningDetail: { type: 'reasoning.text', text: 'Only foreign reasoning', signature: 'sig_or_only' },
              reasoningDetailOrigin: 'https://openrouter.ai',
            },
          ],
        },
        { role: 'user', content: 'follow up' },
      ],
      tools: [],
    });
    const emptyForeignMessages = emptyForeignBody.messages as Array<Record<string, unknown>>;
    expect(emptyForeignMessages.filter((m) => m.role === 'assistant')).toEqual([]);

    // Mixed native + OpenRouter blocks preserve only native blocks in original order
    expect(
      selectAnthropicThinkingBlocksForReplay({
        thinkingSignature: 'fallback_sig_should_not_be_used',
        redactedThinking: 'fallback_redacted_should_not_be_used',
        thinkingBlocks: [
          { type: 'thinking', thinking: 'Native 1', signature: 'sig_1' },
          {
            type: 'thinking',
            thinking: 'OpenRouter 1',
            signature: 'sig_or_1',
            reasoningDetail: { type: 'reasoning.text', text: 'OpenRouter 1', signature: 'sig_or_1' },
          },
          { type: 'redacted_thinking', data: 'native_redacted_2' },
          {
            type: 'redacted_thinking',
            data: 'origin_only_redacted',
            reasoningDetailOrigin: 'https://openrouter.ai',
          },
          { type: 'thinking', thinking: 'Native 3', signature: 'sig_3' },
        ],
      }),
    ).toEqual([
      { type: 'thinking', thinking: 'Native 1', signature: 'sig_1' },
      { type: 'redacted_thinking', data: 'native_redacted_2' },
      { type: 'thinking', thinking: 'Native 3', signature: 'sig_3' },
    ]);

    // Legacy message without thinkingBlocks keeps top-level fallback
    expect(
      selectAnthropicThinkingBlocksForReplay({
        thinking: 'Legacy thought',
        thinkingSignature: 'sig_legacy',
        redactedThinking: 'redacted_legacy',
      }),
    ).toEqual([
      { type: 'thinking', thinking: 'Legacy thought', signature: 'sig_legacy' },
      { type: 'redacted_thinking', data: 'redacted_legacy' },
    ]);
  });
});
