import type {
  ModelDescriptor,
  ReasoningEffort,
  WireImageAttachment,
  WireProtocol,
  WireTurnResult,
} from '@osmat/protocol';
import { redactSecretsInErrorText } from './http-resilience.js';
import type { ProtocolParseOutcome } from './wire-sse-parsers.js';

/**
 * Isomorphic SSE frame payload recovery and Anthropic tool ID normalization helpers.
 * Zero `node:*` or DOM imports for identical phone-direct-api and cloud-hub execution.
 * @author Tanner
 */

const ANTHROPIC_TOOL_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const ANTHROPIC_TOOL_ID_BASE_MAX_LEN = 48;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isSseDoneSentinel(data: string): boolean {
  return data.length <= 16 && (data === '[DONE]' || data.trim() === '[DONE]');
}

/**
 * Parses an SSE frame's `data` payload as a JSON object, preserving valid
 * multi-line pretty-printed JSON. When joined parsing fails and `data`
 * contains `\n`, recovers coalesced per-line JSON objects and `[DONE]`
 * sentinels emitted by proxies that omit blank-line frame separators.
 */
export function forEachJsonSsePayload(
  data: string,
  onPayload: (payload: Record<string, unknown>) => void,
  onDone?: () => void,
): void {
  if (isSseDoneSentinel(data)) {
    onDone?.();
    return;
  }
  try {
    const parsed = asPlainObject(JSON.parse(data));
    if (parsed) onPayload(parsed);
    return;
  } catch {
    if (data.indexOf('\n') === -1) return;
  }
  for (const rawLine of data.split('\n')) {
    const item = rawLine.trim();
    if (!item) continue;
    if (isSseDoneSentinel(item)) {
      onDone?.();
      continue;
    }
    try {
      const parsed = asPlainObject(JSON.parse(item));
      if (parsed) onPayload(parsed);
    } catch {
      // Ignore malformed non-JSON fragments in coalesced frames.
    }
  }
}

/**
 * Builds a per-request deterministic Anthropic tool ID normalizer.
 * Valid `^[a-zA-Z0-9_-]+$` IDs are preserved verbatim; invalid cross-provider
 * IDs (e.g. `functions.read_file:0`) are mapped consistently across `tool_use`
 * and `tool_result` without colliding with each other or existing valid IDs.
 */
export function createAnthropicToolIdNormalizer(
  existingIds: Iterable<string>,
): (rawId: string) => string {
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  for (const raw of existingIds) {
    if (ANTHROPIC_TOOL_ID_REGEX.test(raw)) {
      mapped.set(raw, raw);
      used.add(raw);
    }
  }
  return (rawId: string): string => {
    const existing = mapped.get(rawId);
    if (existing !== undefined) return existing;
    if (ANTHROPIC_TOOL_ID_REGEX.test(rawId)) {
      mapped.set(rawId, rawId);
      used.add(rawId);
      return rawId;
    }
    const cleaned = rawId
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, ANTHROPIC_TOOL_ID_BASE_MAX_LEN);
    const base = cleaned.length > 0 ? cleaned : 'tool';
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    mapped.set(rawId, candidate);
    used.add(candidate);
    return candidate;
  };
}

export function isOpenAiCompatEndpointBase(endpointBase: string): boolean {
  return /\/openai(?:\/|$)/i.test(endpointBase.trim());
}

export function isAnthropicEndpointBase(endpointBase: string): boolean {
  const clean = endpointBase.trim().toLowerCase().replace(/\/+$/, '');
  if (!clean || isOpenAiCompatEndpointBase(clean)) return false;
  try {
    return new URL(clean).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return clean.includes('api.anthropic.com');
  }
}

const CREDENTIAL_HEADER_KEY_RE =
  /(?:authorization|api[-_]?key|token|secret|cookie|password|passwd|auth|credential)/i;

export function normalizeWireEndpointBase(endpointBase: string, fallback = ''): string {
  const normalized = endpointBase
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/v1beta\/models$/i, '/v1beta')
    .replace(/\/v1\/(?:models|chat\/completions|responses|messages)$/i, '/v1')
    .replace(/\/openai\/(?:models|chat\/completions)$/i, '/openai')
    .replace(/\/+$/, '');
  return normalized || fallback;
}

export function isGeminiEndpointBase(endpointBase: string): boolean {
  const clean = normalizeWireEndpointBase(endpointBase).toLowerCase();
  if (isOpenAiCompatEndpointBase(clean)) return false;
  return clean.includes('generativelanguage.googleapis.com') || clean.endsWith('/v1beta');
}

/** Takes the URL as configured: native Gemini uses `/v1beta/models`, bare `/openai` serves `/models`, `/openai/v1` keeps its version. */
export function resolveModelListUrl(endpointBase: string): string {
  const base = normalizeWireEndpointBase(endpointBase);
  if (isGeminiEndpointBase(base)) {
    return `${base.replace(/\/(?:v1beta|v1)$/i, '')}/v1beta/models`;
  }
  return /[^/]\/openai$/i.test(base) ? `${base}/models` : `${base.replace(/\/v1$/i, '')}/v1/models`;
}

export function collectWireSecretsToRedact(
  apiKey?: string,
  extraHeaders?: Record<string, string>,
): string[] {
  const secrets: string[] = [];
  if (apiKey?.trim()) secrets.push(apiKey.trim());
  if (extraHeaders) {
    for (const [key, rawVal] of Object.entries(extraHeaders)) {
      if (!rawVal || !CREDENTIAL_HEADER_KEY_RE.test(key)) continue;
      const trimmed = rawVal.trim();
      if (!trimmed) continue;
      secrets.push(trimmed);
      const schemeMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
      if (schemeMatch?.[1]) secrets.push(schemeMatch[1].trim());
    }
  }
  return secrets;
}

export function extractHttpErrorDetail(
  rawText: string,
  statusText: string,
  secretsToRedact?: ReadonlyArray<string | null | undefined>,
): string {
  const trimmed = rawText.trim();
  if (!trimmed) return redactSecretsInErrorText(statusText || 'Upstream request failed', secretsToRedact);
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | string | undefined;
    if (typeof errObj === 'string' && errObj) return redactSecretsInErrorText(errObj, secretsToRedact);
    if (errObj && typeof errObj === 'object' && typeof errObj.message === 'string') {
      return redactSecretsInErrorText(errObj.message, secretsToRedact);
    }
    if (typeof parsed.message === 'string' && parsed.message) {
      return redactSecretsInErrorText(parsed.message, secretsToRedact);
    }
  } catch {
    // Use plain text slice below
  }
  return redactSecretsInErrorText(trimmed, secretsToRedact).slice(0, 400);
}

export function buildWireErrorTurnResult(params: {
  protocol: WireProtocol;
  resolvedModel: string;
  resolvedProvider: string;
  errorMessage: string;
  ttftMs?: number;
  partialOutcome?: ProtocolParseOutcome;
  streamInterrupted?: boolean;
}): WireTurnResult {
  const partial = params.partialOutcome;
  return {
    ok: false,
    protocolUsed: params.protocol,
    stopReason: 'error',
    text: partial?.text ?? '',
    thinking: partial?.thinking ?? '',
    ...(partial?.thinkingSignature ? { thinkingSignature: partial.thinkingSignature } : {}),
    ...(partial?.redactedThinking ? { redactedThinking: partial.redactedThinking } : {}),
    ...(partial?.thinkingBlocks ? { thinkingBlocks: partial.thinkingBlocks } : {}),
    toolCalls: partial?.toolCalls ?? [],
    resolvedModel: params.resolvedModel,
    resolvedProvider: params.resolvedProvider,
    ttftMs: params.ttftMs ?? 0,
    usage: partial?.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: false,
    },
    errorMessage: params.errorMessage,
    ...(params.streamInterrupted ? { streamInterrupted: true } : {}),
  };
}

export function supportsOpenAiReasoningContentField(
  modelId: string,
  endpointBase: string,
  defaultEndpointBase: string,
): boolean {
  if (isOpenAiCompatEndpointBase(endpointBase)) return false;
  if (/(?:^|\/)gemini-/i.test(modelId)) return false;
  try {
    const host = new URL(endpointBase.trim() || defaultEndpointBase).hostname.toLowerCase();
    if (
      host === 'api.openai.com' ||
      host === 'generativelanguage.googleapis.com' ||
      host.endsWith('.openai.azure.com')
    ) {
      return false;
    }
  } catch {
    // Non-URL base string: fall through to allow Magpie / OpenAI-compatible gateways.
  }
  return true;
}

export function requiresOpenAiReasoningContentOnToolTurn(
  modelId: string,
  endpointBase: string,
  defaultEndpointBase: string,
): boolean {
  if (/(?:^|\/)deepseek-(?:reasoner|r1)(?:$|[-._])/i.test(modelId.trim())) return true;
  try {
    const host = new URL(endpointBase.trim() || defaultEndpointBase).hostname.toLowerCase();
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  } catch {
    return false;
  }
}

export function isOpenAiReasoningModel(modelId: string): boolean {
  const slash = modelId.lastIndexOf('/');
  const bare = slash >= 0 ? modelId.slice(slash + 1) : modelId;
  return /^(o1|o3|o4|gpt-5)/i.test(bare.trim());
}

export function supportsAnthropicExtendedThinking(modelId: string): boolean {
  return /claude-(?:3[.-]7|[45]|opus-[45]|sonnet-[45]|haiku-[45])/i.test(modelId);
}

export const WIRE_IMAGE_OMITTED_PLACEHOLDER = '[Image omitted: model does not support image input]';

/**
 * Returns `false` only when the model explicitly declares text-only input modalities
 * (`!modalitiesUnknown && !modalities.input.includes('image')`).
 */
export function modelSupportsImageInput(
  model: Pick<ModelDescriptor, 'modalities' | 'modalitiesUnknown'>,
): boolean {
  if (model.modalitiesUnknown) return true;
  return model.modalities.input.includes('image');
}

export function resolveWireUserText(
  content: string,
  hasImages: boolean,
  allowImages: boolean,
): string {
  return !allowImages && hasImages && content.trim().length === 0
    ? WIRE_IMAGE_OMITTED_PLACEHOLDER
    : content;
}

export function toAnthropicImageBlocks(images?: WireImageAttachment[]): Array<Record<string, unknown>> {
  if (!images || images.length === 0) return [];
  return images.map((img) => ({
    type: 'image',
    source: { type: 'base64', media_type: img.mediaType, data: img.dataBase64 },
  }));
}

export function isWhitespaceOnlyAnthropicTextBlock(block: Record<string, unknown>): boolean {
  return block.type === 'text' && (typeof block.text !== 'string' || block.text.trim().length === 0);
}

/**
 * Merges consecutive Anthropic assistant blocks, hoisting `thinking` and
 * `redacted_thinking` blocks ahead of `text` / `tool_use` blocks while
 * preserving relative order inside each group.
 */
export function mergeAnthropicAssistantBlocks(
  existing: ReadonlyArray<Record<string, unknown>>,
  incoming: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const thinking: Array<Record<string, unknown>> = [];
  const rest: Array<Record<string, unknown>> = [];
  for (const block of existing) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking.push(block);
    else rest.push(block);
  }
  for (const block of incoming) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking.push(block);
    else rest.push(block);
  }
  return [...thinking, ...rest];
}

/**
 * Walks backward over Anthropic user content blocks, skipping whitespace-only
 * `text` blocks, and attaches `cache_control: { type: 'ephemeral' }` to the
 * last eligible block only. Returns `true` when a breakpoint was attached.
 */
export function attachAnthropicUserCacheBreakpoint(blocks: Array<Record<string, unknown>>): boolean {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (isWhitespaceOnlyAnthropicTextBlock(block)) continue;
    block.cache_control = { type: 'ephemeral' };
    return true;
  }
  return false;
}

export type ThinkingBudgetProtocol = 'anthropic-messages' | 'gemini-generate-content';

/**
 * Maps `ReasoningEffort` monotonically to a thinking token budget for Anthropic
 * and Gemini wire requests, preserving tiers above `xhigh` (`16384`) at `32768`.
 */
export function resolveThinkingBudgetTokens(
  effort: ReasoningEffort | undefined,
  protocol: ThinkingBudgetProtocol,
): number {
  switch (effort) {
    case 'minimal':
      return protocol === 'gemini-generate-content' ? 512 : 1024;
    case 'low':
      return protocol === 'gemini-generate-content' ? 1024 : 2048;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    case 'xhigh':
      return 16384;
    case 'max':
    case 'ultra':
    case 'persistent':
      return 32768;
    case 'none':
    case undefined:
    default:
      return 0;
  }
}

/**
 * Returns `true` when the formatted Anthropic `messages` list ends with a `user`
 * message containing a `tool_result` block whose immediately preceding `assistant`
 * message does not start with a `thinking` or `redacted_thinking` block.
 * Fresh `user` turns without `tool_result` blocks return `false` so extended
 * thinking remains enabled after older unsigned turns.
 */
export function hasUnsignedAnthropicToolContinuation(
  messages: ReadonlyArray<Record<string, unknown>>,
): boolean {
  if (messages.length < 2) return false;
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return false;
  const hasToolResult = last.content.some((block) => asPlainObject(block)?.type === 'tool_result');
  if (!hasToolResult) return false;
  const prev = messages[messages.length - 2];
  if (!prev || prev.role !== 'assistant') return false;
  if (!Array.isArray(prev.content) || prev.content.length === 0) return true;
  const firstType = asPlainObject(prev.content[0])?.type;
  return firstType !== 'thinking' && firstType !== 'redacted_thinking';
}
