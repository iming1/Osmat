import type { WireDocumentAttachment, WireProtocol } from '@osmat/protocol';

/**
 * Isomorphic PDF wire serialization & text-fallback helpers across Anthropic Messages,
 * OpenAI Responses, OpenAI Chat Completions, and Gemini Generate Content.
 * Zero `node:*` or DOM imports.
 * @author Tanner
 */

export const WIRE_DOCUMENT_OMITTED_PLACEHOLDER =
  '[Document omitted: model or endpoint does not support native PDF input and no extracted text is available]';

export function protocolSupportsNativePdf(protocol: WireProtocol): boolean {
  return (
    protocol === 'anthropic-messages' ||
    protocol === 'openai-responses' ||
    protocol === 'gemini-generate-content'
  );
}

export function toAnthropicDocumentBlocks(
  documents?: readonly WireDocumentAttachment[],
): Array<Record<string, unknown>> {
  if (!documents || documents.length === 0) return [];
  return documents.map((doc) => ({
    type: 'document',
    source: {
      type: 'base64',
      media_type: doc.mediaType,
      data: doc.dataBase64,
    },
    ...(doc.name ? { title: doc.name } : {}),
  }));
}

export function toOpenAiResponsesDocumentBlocks(
  documents?: readonly WireDocumentAttachment[],
): Array<Record<string, unknown>> {
  if (!documents || documents.length === 0) return [];
  return documents.map((doc) => ({
    type: 'input_file',
    filename: doc.name || 'document.pdf',
    file_data: `data:${doc.mediaType};base64,${doc.dataBase64}`,
  }));
}

export function toGeminiDocumentParts(
  documents?: readonly WireDocumentAttachment[],
): Array<Record<string, unknown>> {
  if (!documents || documents.length === 0) return [];
  return documents.map((doc) => ({
    inlineData: {
      mimeType: doc.mediaType,
      data: doc.dataBase64,
    },
  }));
}

export function formatDocumentFallbackText(documents: readonly WireDocumentAttachment[]): string {
  return documents
    .map((doc) => {
      const label = doc.name?.trim() || 'document.pdf';
      const extracted = doc.extractedText?.trim();
      if (extracted) return `[Document: ${label}]\n${extracted}`;
      return `[Document omitted: ${label} — model or endpoint does not support native PDF input and no extracted text is available]`;
    })
    .join('\n\n');
}

export function resolveWireUserTextWithDocuments(
  content: string,
  documents: readonly WireDocumentAttachment[] | undefined,
  allowNativePdf: boolean,
): string {
  if (allowNativePdf || !documents || documents.length === 0) return content;
  const fallback = formatDocumentFallbackText(documents);
  return content.trim().length > 0 ? `${content}\n\n${fallback}` : fallback;
}
