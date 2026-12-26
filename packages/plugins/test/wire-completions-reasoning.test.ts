import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireStreamEvent } from '@osmat/protocol';
import {
  buildOpenAiCompletionsBody,
  getBuiltinModelCatalog,
  parseOpenAiCompletionsSse,
} from '../src/index.js';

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
    const baseModel = getBuiltinModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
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
      reasoningDetail: {
        type: 'reasoning.encrypted',
        index: 2,
        id: 'enc_1',
        data: 'opaque_thought_sig_xyz',
        format: 'google-gemini-v1',
      },
    });

    const baseModel = getBuiltinModelCatalog().find((m) => m.id === 'workbuddy/deepseek-v4.1-flash')!;
    const openRouterGemini: ModelDescriptor = { ...baseModel, id: 'google/gemini-2.5-pro', reasoning: true };
    const openRouterClaude: ModelDescriptor = { ...baseModel, id: 'anthropic/claude-sonnet-4-6', reasoning: true };
    const assistantMsg = {
      role: 'assistant' as const,
      content: '',
      thinking: out.thinking,
      thinkingBlocks: out.thinkingBlocks,
      toolCalls: out.toolCalls,
    };

    // OpenRouter with gemini-* replays reasoning_details (even though reasoning_content is suppressed for gemini-*)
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

    // Official OpenAI, Azure OpenAI, and native Gemini endpoints must NOT receive reasoning_details
    for (const excludedEndpoint of [
      'https://api.openai.com/v1',
      'https://my-resource.openai.azure.com/openai/deployments/gpt-5',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://generativelanguage.googleapis.com/v1beta',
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
});
