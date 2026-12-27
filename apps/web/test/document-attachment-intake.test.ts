/**
 * Web composer PDF native staging, Office server extraction, and offline/error honesty tests.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import { MAX_DOCUMENT_FILE_BYTES, type ModelDescriptor } from '@osmat/protocol';
import {
  classifyDocumentFile,
  modelSupportsNativePdfDelivery,
  processDocumentAttachments,
} from '../src/lib/documentAttachmentIntake';
import { attachFilesToComposerQuotes } from '../src/components/ComposerAuxiliaryBars';
import type { ComposerDocumentAttachment } from '../src/types/product';

const CLAUDE_MODEL: ModelDescriptor = {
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

const TEXT_ONLY_MODEL: ModelDescriptor = {
  ...CLAUDE_MODEL,
  id: 'deepseek/deepseek-chat',
  displayName: 'DeepSeek Chat',
  provider: 'deepseek',
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

function makeFile(name: string, content: string | Uint8Array, type: string, overrideSize?: number): File {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const file = new File([bytes], name, { type });
  if (overrideSize !== undefined) {
    Object.defineProperty(file, 'size', { value: overrideSize, configurable: true });
  }
  return file;
}

describe('documentAttachmentIntake & composer attachment routing', () => {
  it('classifies PDF, modern Office, and legacy binary Office files accurately', () => {
    expect(classifyDocumentFile({ name: 'report.pdf', type: 'application/pdf' })).toEqual({ kind: 'pdf' });
    expect(classifyDocumentFile({ name: 'spec.docx', type: '' })).toEqual({ kind: 'docx' });
    expect(classifyDocumentFile({ name: 'data.xlsx', type: '' })).toEqual({ kind: 'xlsx' });
    expect(classifyDocumentFile({ name: 'deck.pptx', type: '' })).toEqual({ kind: 'pptx' });
    expect(classifyDocumentFile({ name: 'old.doc', type: '' })).toEqual({ kind: 'legacy-office' });
    expect(classifyDocumentFile({ name: 'photo.png', type: 'image/png' })).toBeNull();

    expect(modelSupportsNativePdfDelivery(CLAUDE_MODEL)).toBe(true);
    expect(modelSupportsNativePdfDelivery(TEXT_ONLY_MODEL)).toBe(false);
  });

  it('stages native PDF attachments for PDF-capable models across server-hub, browser-local, and android-standalone', async () => {
    const pdfFile = makeFile('brief.pdf', '%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF', 'application/pdf');
    for (const mode of ['server-hub', 'browser-local', 'android-standalone'] as const) {
      const res = await processDocumentAttachments({
        files: [pdfFile],
        isEn: true,
        remote: false,
        connectionMode: mode,
        activeModel: CLAUDE_MODEL,
      });
      expect(res.errors).toEqual([]);
      expect(res.quotes).toEqual([]);
      expect(res.documents).toHaveLength(1);
      expect(res.documents[0]!.name).toBe('brief.pdf');
      expect(res.documents[0]!.mediaType).toBe('application/pdf');
    }
  });

  it('extracts .docx and text-only .pdf via server hub into labeled quotes with truncation metadata', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          format: 'docx',
          text: 'Extracted contract summary.',
          totalChars: 60_000,
          truncated: true,
          originalBytes: 2048,
          sha256: 'abc',
          cached: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const quotes: Array<{ label: string; text: string }> = [];
    const docs: ComposerDocumentAttachment[] = [];
    const toasts: string[] = [];

    const docxFile = makeFile('contract.docx', 'PK\x03\x04dummy', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    await attachFilesToComposerQuotes(
      [docxFile],
      {
        addQuote: (label, text) => quotes.push({ label, text }),
        pushToast: (msg) => toasts.push(msg),
        attachedImages: [],
        addImageAttachments: () => {},
        attachedDocuments: docs,
        addDocumentAttachments: (added) => docs.push(...added),
        connectionMode: 'server-hub',
      },
      true,
      false,
      { activeModel: TEXT_ONLY_MODEL, extractFetchImpl: fetchMock },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(docs).toHaveLength(0);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.label).toContain('contract.docx');
    expect(quotes[0]!.text).toContain('Extracted contract summary.');
    expect(quotes[0]!.text).toContain('truncated');
  });

  it('honestly informs user when Office extraction is attempted offline/standalone or on invalid/legacy/scanned files', async () => {
    const docxFile = makeFile('notes.docx', 'PK\x03\x04dummy', '');
    const offlineRes = await processDocumentAttachments({
      files: [docxFile],
      isEn: false,
      remote: false,
      connectionMode: 'browser-local',
      activeModel: CLAUDE_MODEL,
    });
    expect(offlineRes.documents).toEqual([]);
    expect(offlineRes.quotes).toEqual([]);
    expect(offlineRes.errors[0]).toContain('需要连接本机服务端');

    const legacyRes = await processDocumentAttachments({
      files: [makeFile('legacy.xls', 'abc', 'application/vnd.ms-excel')],
      isEn: true,
      remote: false,
      connectionMode: 'server-hub',
      activeModel: CLAUDE_MODEL,
    });
    expect(legacyRes.errors[0]).toContain('legacy binary Office');

    const oversizedPdf = makeFile('huge.pdf', '%PDF-1.4', 'application/pdf', MAX_DOCUMENT_FILE_BYTES + 10);
    const oversizedRes = await processDocumentAttachments({
      files: [oversizedPdf],
      isEn: true,
      remote: false,
      connectionMode: 'server-hub',
      activeModel: CLAUDE_MODEL,
    });
    expect(oversizedRes.errors[0]).toContain('exceeds');

    const corruptPdf = makeFile('fake.pdf', 'not-a-pdf-header', 'application/pdf');
    const corruptRes = await processDocumentAttachments({
      files: [corruptPdf],
      isEn: true,
      remote: false,
      connectionMode: 'server-hub',
      activeModel: CLAUDE_MODEL,
    });
    expect(corruptRes.errors[0]).toContain('corrupted');

    const scannedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: 'no_extractable_text', message: 'No text layer' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    const scannedPdf = makeFile('scan.pdf', '%PDF-1.4\n%%EOF', 'application/pdf');
    const scannedRes = await processDocumentAttachments({
      files: [scannedPdf],
      isEn: true,
      remote: false,
      connectionMode: 'server-hub',
      activeModel: TEXT_ONLY_MODEL,
      fetchImpl: scannedFetch,
    });
    expect(scannedRes.errors[0]).toContain('no extractable text');
  });
});
