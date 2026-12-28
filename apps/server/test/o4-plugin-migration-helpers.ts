/**
 * Shared isolated fixtures and assertion helpers for O4 Magpie plugin migration lifecycle tests.
 * Author: Tanner
 */
import type { WireStreamFn } from '@osmat/protocol';
import { expect } from 'vitest';

export const JSON_HEADERS = { 'Content-Type': 'application/json' };
export const MAGPIE_FIXTURE_URL = 'https://magpie-fixture.example.test:3425';
export const MAGPIE_CONTROL_URL = 'http://127.0.0.1:3430';
export const MAGPIE_API_KEY = 'mp-o4-secret-key-9876';
export const MAGPIE_CF_CLIENT_ID = 'cf-o4-client-id';
export const MAGPIE_CF_CLIENT_SECRET = 'cf-o4-client-secret-5432';
export const OPENAI_PROFILE_API_KEY = 'sk-openai-o4-non-magpie-4321';
export const NON_MAGPIE_MODEL_ID = 'gpt-5-mini';
export const START_INSTRUCTION = 'Respond concisely and keep non-Magpie runs isolated.';

export interface UpstreamCall {
  url: string;
  method: string;
  auth: string | null;
  cfId: string | null;
  cfSecret: string | null;
}

export interface CapturedTurn {
  modelId: string;
  toolNames: string[];
  extraHeaders?: Record<string, string>;
}

export interface MagpieLifecycleSnapshot {
  state: string;
  installed: boolean;
  enabled: boolean;
  storeInitialized: boolean;
  hasLegacyConfig: boolean;
  migratedFromLegacy: boolean;
}

export function createReadOnlyMagpieFixture(calls: UpstreamCall[]): typeof fetch {
  return (async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: headers.Authorization ?? null,
      cfId: headers['CF-Access-Client-Id'] ?? null,
      cfSecret: headers['CF-Access-Client-Secret'] ?? null,
    });

    if (url.endsWith('/api/hello')) {
      return new Response(
        JSON.stringify({ service: 'magpie', version: '0.1.5568', models_count: 2 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/limit')) {
      return new Response(
        JSON.stringify({ full: true, daily_budget_usd: 25, daily_spent_usd: 3.5 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.includes('/v1/magpie/statusline')) {
      return new Response(
        JSON.stringify({ text: 'Codex 88% · $3.50 today', compact: '88% · $3.50', active_requests: 0 }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/quotas/cards')) {
      return new Response(
        JSON.stringify({
          cards: [{ id: 'card-o4', provider: 'openai', label: 'Codex Plus', remaining_pct: 88 }],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' },
            { id: 'openai/gpt-5', owned_by: 'openai' },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    if (url.endsWith('/v1/magpie/mcp')) {
      return new Response(
        JSON.stringify({ servers: ['web-search', 'docs'] }),
        { status: 200, headers: JSON_HEADERS },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
  }) as typeof fetch;
}

export function createNonMagpieStreamOverride(captured: CapturedTurn[]): WireStreamFn {
  return async (req) => {
    captured.push({
      modelId: req.model.id,
      toolNames: req.tools.map((t) => t.name),
      extraHeaders: req.extraHeaders ? { ...req.extraHeaders } : undefined,
    });
    const reply = `DIRECT_NON_MAGPIE_OK:${req.model.id}`;
    req.onEvent?.({ type: 'text_delta', delta: reply });
    return {
      ok: true,
      protocolUsed: 'openai-completions',
      stopReason: 'end_turn',
      text: reply,
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: 'openai',
      ttftMs: 5,
      usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  };
}

export function assertNoPlaintextSecrets(serialized: string): void {
  expect(serialized).not.toContain(MAGPIE_API_KEY);
  expect(serialized).not.toContain(MAGPIE_CF_CLIENT_SECRET);
  expect(serialized).not.toContain(OPENAI_PROFILE_API_KEY);
}

export function filterMagpieCalls(calls: UpstreamCall[]): UpstreamCall[] {
  return calls.filter((c) => !c.url.startsWith('https://api.openai.com'));
}
