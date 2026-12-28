/**
 * Native PDF pass-through and fallback serialization tests across all 4 wire protocols.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireDocumentAttachment, WireTurnRequest } from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
  modelSupportsPdfInput,
  protocolSupportsNativePdf,
  WIRE_DOCUMENT_OMITTED_PLACEHOLDER,
} from '../src/index.js';

const SAMPLE_PDF_B64 = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF').toString('base64');

const BASE_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-sonnet-4-5',
  displayName: 'Claude Sonnet 4.5',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 8_192,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeRequest(model: ModelDescriptor, documents: WireDocumentAttachment[]): WireTurnRequest {
  return {
    model,
    systemBlocks: ['You are helpful.'],
    messages: [{ role: 'user', content: 'Summarize this document.', documents }],
    tools: [],
  };
}

describe('@osmat/plugins native PDF pass-through & fallback serialization', () => {
  it('detects PDF-capable models and respects explicit modalities and modalitiesUnknown', () => {
    expect(modelSupportsPdfInput(BASE_MODEL)).toBe(true);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, id: 'openai/gpt-4o', provider: 'openai', preferredWireApi: 'openai-responses' })).toBe(true);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, id: 'google/gemini-2.5-pro', provider: 'google', preferredWireApi: 'gemini-generate-content' })).toBe(true);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, modalitiesUnknown: true })).toBe(false);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, modalities: { input: ['text', 'image'], output: ['text'] } })).toBe(false);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, id: 'deepseek/deepseek-chat', provider: 'deepseek', modalities: { input: ['text'], output: ['text'] }, preferredWireApi: 'openai-completions' })).toBe(false);
    expect(modelSupportsPdfInput({ ...BASE_MODEL, id: 'custom/doc-model', provider: 'custom', modalities: { input: ['text', 'pdf'], output: ['text'] } })).toBe(true);

    expect(protocolSupportsNativePdf('anthropic-messages')).toBe(true);
    expect(protocolSupportsNativePdf('openai-responses')).toBe(true);
    expect(protocolSupportsNativePdf('gemini-generate-content')).toBe(true);
    expect(protocolSupportsNativePdf('openai-completions')).toBe(false);
  });

  it('serializes native Anthropic document blocks for PDF-capable Claude models', () => {
    const doc: WireDocumentAttachment = {
      mediaType: 'application/pdf',
      dataBase64: SAMPLE_PDF_B64,
      name: 'quarterly-report.pdf',
      sizeBytes: 34,
    };
    const body = buildAnthropicMessagesBody(makeRequest(BASE_MODEL, [doc])) as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    const content = body.messages[0]!.content;
    expect(content).toEqual([
      { type: 'text', text: 'Summarize this document.' },
      {
        type: 'document',
        title: 'quarterly-report.pdf',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: SAMPLE_PDF_B64,
        },
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });

  it('serializes native OpenAI Responses input_file blocks for PDF-capable OpenAI models', () => {
    const model: ModelDescriptor = {
      ...BASE_MODEL,
      id: 'openai/gpt-5.2',
      provider: 'openai',
      preferredWireApi: 'openai-responses',
    };
    const doc: WireDocumentAttachment = {
      mediaType: 'application/pdf',
      dataBase64: SAMPLE_PDF_B64,
      name: 'spec.pdf',
    };
    const body = buildOpenAiResponsesBody(makeRequest(model, [doc])) as {
      input: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    const content = body.input[0]!.content;
    expect(content).toEqual([
      { type: 'input_text', text: 'Summarize this document.' },
      {
        type: 'input_file',
        filename: 'spec.pdf',
        file_data: `data:application/pdf;base64,${SAMPLE_PDF_B64}`,
      },
    ]);
  });

  it('serializes native Gemini inlineData PDF parts for PDF-capable Gemini models', () => {
    const model: ModelDescriptor = {
      ...BASE_MODEL,
      id: 'google/gemini-2.5-pro',
      provider: 'google',
      preferredWireApi: 'gemini-generate-content',
    };
    const doc: WireDocumentAttachment = {
      mediaType: 'application/pdf',
      dataBase64: SAMPLE_PDF_B64,
      name: 'brief.pdf',
    };
    const body = buildGeminiGenerateContentBody(makeRequest(model, [doc])) as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(body.contents[0]!.parts).toEqual([
      { text: 'Summarize this document.' },
      { inlineData: { mimeType: 'application/pdf', data: SAMPLE_PDF_B64 } },
    ]);
  });

  it('falls back to extractedText or explicit omission notice on OpenAI Chat Completions', () => {
    const model: ModelDescriptor = {
      ...BASE_MODEL,
      id: 'openai/gpt-4o',
      provider: 'openai',
      preferredWireApi: 'openai-completions',
    };
    const withText = buildOpenAiCompletionsBody(
      makeRequest(model, [
        { mediaType: 'application/pdf', dataBase64: SAMPLE_PDF_B64, name: 'notes.pdf', extractedText: 'Revenue grew 42%.' },
      ]),
    ) as { messages: Array<{ role: string; content: string }> };
    const userWithText = withText.messages.find((m) => m.role === 'user')!;
    expect(userWithText.content).toContain('[Document: notes.pdf]');
    expect(userWithText.content).toContain('Revenue grew 42%.');
    expect(userWithText.content).toContain('Summarize this document.');

    const withoutText = buildOpenAiCompletionsBody(
      makeRequest(model, [{ mediaType: 'application/pdf', dataBase64: SAMPLE_PDF_B64, name: 'scan.pdf' }]),
    ) as { messages: Array<{ role: string; content: string }> };
    const userWithoutText = withoutText.messages.find((m) => m.role === 'user')!;
    expect(userWithoutText.content).toContain('scan.pdf');
    expect(userWithoutText.content).toContain('model or endpoint does not support native PDF input');
  });

  it('falls back instead of sending raw PDF blocks when model does not support PDF input', () => {
    const textOnlyModel: ModelDescriptor = {
      ...BASE_MODEL,
      id: 'deepseek/deepseek-reasoner',
      provider: 'deepseek',
      modalities: { input: ['text'], output: ['text'] },
      preferredWireApi: 'anthropic-messages',
    };
    const body = buildAnthropicMessagesBody(
      makeRequest(textOnlyModel, [{ mediaType: 'application/pdf', dataBase64: SAMPLE_PDF_B64, name: 'contract.pdf' }]),
    ) as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    const content = body.messages[0]!.content;
    expect(content.some((b) => b.type === 'document')).toBe(false);
    const textBlock = content.find((b) => b.type === 'text') as { text: string } | undefined;
    expect(textBlock?.text).toContain('contract.pdf');
    expect(textBlock?.text).toContain('model or endpoint does not support native PDF input');
    expect(WIRE_DOCUMENT_OMITTED_PLACEHOLDER).toContain('Document omitted');
  });
});
