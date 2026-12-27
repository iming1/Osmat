/**
 * Regression tests for:
 * 1. Bounded server pagination in `discoverMagpieModelsReadOnly` (Gemini `nextPageToken` & Anthropic `has_more`/`last_id`)
 * 2. Loop/timeout safety (repeated cursor, 10-page hard cap, shared timeout deadline, later-page errors not cached)
 * 3. Live `osmatModels` precedence in `mergeModelCatalogs`
 * 4. `POST /v1/runs/stream` live discovery when only `body.apiBaseUrl` is supplied
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { mergeModelCatalogs } from '../src/local-runner-models.js';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { OsmatHubStore } from '../src/store.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Server discovery pagination, runner catalog merge priority & apiBaseUrl probing', () => {
  const origFetch = globalThis.fetch;
  const dirs: string[] = [];

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    invalidateMagpieDiscoveryCache();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('paginates multi-page Gemini catalogs with pageSize=100 and pageToken, deduplicating by id in order', async () => {
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      expect(init?.redirect).toBe('manual');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-goog-api-key')).toBe('gem-secret-key');
      const parsed = new URL(url);
      const token = parsed.searchParams.get('pageToken');
      if (!token) {
        return jsonResponse({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'tok-page-2',
        });
      }
      if (token === 'tok-page-2') {
        return jsonResponse({
          models: [
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro-exp', supportedGenerationMethods: ['generateContent'] },
          ],
        });
      }
      return jsonResponse({ error: { message: 'unexpected token' } }, 400);
    }) as typeof fetch;

    const outcome = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://generativelanguage.googleapis.com/v1beta?key=leaked-query-secret',
      'gem-secret-key',
      mockFetch,
      { useCache: false },
    );

    expect(outcome.connected).toBe(true);
    expect(outcome.endpoint).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(outcome.endpoint).not.toContain('pageSize');
    expect(outcome.endpoint).not.toContain('leaked-query-secret');
    expect(outcome.models.map((m) => m.id)).toEqual([
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'gemini-2.5-pro-exp',
    ]);
    expect(seenUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&pageToken=tok-page-2',
    ]);
  });

  it('paginates multi-page Anthropic catalogs (native and proxy) with limit=100 and after_id', async () => {
    const nativeUrls: string[] = [];
    const nativeFetch: typeof fetch = (async (input) => {
      const url = String(input);
      nativeUrls.push(url);
      const afterId = new URL(url).searchParams.get('after_id');
      if (!afterId) {
        return jsonResponse({
          data: [{ id: 'claude-3-5-haiku-20241022' }, { id: 'claude-sonnet-4-5' }],
          has_more: true,
          last_id: 'claude-sonnet-4-5',
        });
      }
      return jsonResponse({
        data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-6' }],
        has_more: false,
        last_id: 'claude-opus-4-6',
      });
    }) as typeof fetch;

    const nativeOutcome = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://api.anthropic.com/v1',
      'sk-ant-test',
      nativeFetch,
      { useCache: false },
    );

    expect(nativeOutcome.connected).toBe(true);
    expect(nativeOutcome.endpoint).toBe('https://api.anthropic.com/v1/models');
    expect(nativeOutcome.models.map((m) => m.id)).toEqual([
      'claude-3-5-haiku-20241022',
      'claude-sonnet-4-5',
      'claude-opus-4-6',
    ]);
    expect(nativeUrls).toEqual([
      'https://api.anthropic.com/v1/models?limit=100',
      'https://api.anthropic.com/v1/models?limit=100&after_id=claude-sonnet-4-5',
    ]);

    const proxyUrls: string[] = [];
    const proxyFetch: typeof fetch = (async (input) => {
      const url = String(input);
      proxyUrls.push(url);
      const afterId = new URL(url).searchParams.get('after_id');
      if (!afterId) {
        return jsonResponse({
          data: [{ id: 'anthropic/claude-haiku' }],
          has_more: true,
          last_id: 'anthropic/claude-haiku',
        });
      }
      return jsonResponse({
        data: [{ id: 'anthropic/claude-opus-4-6' }],
        has_more: false,
        last_id: 'anthropic/claude-opus-4-6',
      });
    }) as typeof fetch;

    const proxyOutcome = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://proxy.example.com/v1',
      'sk-proxy-test',
      proxyFetch,
      { useCache: false },
    );

    expect(proxyOutcome.connected).toBe(true);
    expect(proxyOutcome.endpoint).toBe('https://proxy.example.com/v1/models');
    expect(proxyOutcome.models.map((m) => m.id)).toEqual([
      'anthropic/claude-haiku',
      'anthropic/claude-opus-4-6',
    ]);
    expect(proxyUrls).toEqual([
      'https://proxy.example.com/v1/models',
      'https://proxy.example.com/v1/models?limit=100&after_id=anthropic%2Fclaude-haiku',
    ]);
  });

  it('stops cleanly on repeated cursors and enforces the 10-page hard cap', async () => {
    let repeatCalls = 0;
    const repeatFetch: typeof fetch = (async () => {
      repeatCalls += 1;
      return jsonResponse({
        models: [{ name: `models/gemini-repeat-${repeatCalls}`, supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: 'stuck-token',
      });
    }) as typeof fetch;

    const repeatOutcome = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://generativelanguage.googleapis.com/v1beta',
      'gem-key',
      repeatFetch,
      { useCache: false },
    );
    expect(repeatOutcome.connected).toBe(true);
    expect(repeatCalls).toBe(2);
    expect(repeatOutcome.models.map((m) => m.id)).toEqual(['gemini-repeat-1', 'gemini-repeat-2']);

    let capCalls = 0;
    const capFetch: typeof fetch = (async () => {
      capCalls += 1;
      return jsonResponse({
        data: [{ id: `claude-page-${capCalls}` }],
        has_more: true,
        last_id: `cursor-${capCalls}`,
      });
    }) as typeof fetch;

    const capOutcome = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://api.anthropic.com/v1',
      'sk-ant-cap',
      capFetch,
      { useCache: false },
    );
    expect(capOutcome.connected).toBe(true);
    expect(capCalls).toBe(10);
    expect(capOutcome.models).toHaveLength(10);
    expect(capOutcome.models[0]?.id).toBe('claude-page-1');
    expect(capOutcome.models[9]?.id).toBe('claude-page-10');
  });

  it('shares a single timeout budget across pages and does not cache partial payloads on later-page errors', async () => {
    const store = new OsmatHubStore();
    let page2Fails = true;
    let calls = 0;
    globalThis.fetch = (async (input) => {
      calls += 1;
      const token = new URL(String(input)).searchParams.get('pageToken');
      if (!token) {
        return jsonResponse({
          models: [{ name: 'models/gemini-p1', supportedGenerationMethods: ['generateContent'] }],
          nextPageToken: 'p2',
        });
      }
      if (page2Fails) {
        return jsonResponse({ error: { message: 'backend error' } }, 502);
      }
      return jsonResponse({
        models: [{ name: 'models/gemini-p2', supportedGenerationMethods: ['generateContent'] }],
      });
    }) as typeof fetch;

    const failed = await discoverMagpieModelsReadOnly(
      store,
      'https://generativelanguage.googleapis.com/v1beta',
      'gem-key',
    );
    expect(failed.connected).toBe(false);
    expect(failed.upstreamStatus).toBe(502);
    expect(failed.models).toEqual([]);
    expect(failed.endpoint).toBe('https://generativelanguage.googleapis.com/v1beta/models');

    // Subsequent call must hit upstream again (nothing partial cached) and succeed
    page2Fails = false;
    const recovered = await discoverMagpieModelsReadOnly(
      store,
      'https://generativelanguage.googleapis.com/v1beta',
      'gem-key',
    );
    expect(recovered.connected).toBe(true);
    expect(recovered.models.map((m) => m.id)).toEqual(['gemini-p1', 'gemini-p2']);
    expect(calls).toBe(4);

    // Shared timeout budget across pages
    let slowCalls = 0;
    const slowFetch: typeof fetch = (async (_input, init) => {
      slowCalls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 40);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error('aborted'));
        }, { once: true });
      });
      return jsonResponse({
        models: [{ name: `models/gemini-slow-${slowCalls}`, supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: `tok-${slowCalls}`,
      });
    }) as typeof fetch;

    const timedOut = await discoverMagpieModelsReadOnly(
      new OsmatHubStore(),
      'https://generativelanguage.googleapis.com/v1beta',
      'gem-key',
      slowFetch,
      { useCache: false, timeoutMs: 65 },
    );
    expect(timedOut.connected).toBe(false);
    expect(timedOut.errorCode).toBe('UPSTREAM_TIMEOUT');
    expect(timedOut.models).toEqual([]);
    expect(slowCalls).toBeLessThanOrEqual(2);
  });

  it('gives non-empty live osmatModels precedence over cached agents.osmat while preserving cached fallback when empty', () => {
    const base = {
      agents: {
        osmat: [{ id: 'stale/base-model' }],
        claude_code: [{ id: 'claude-sonnet-4-5' }],
      },
      data: [{ id: 'base-data' }],
    };
    const overlay = {
      agents: {
        osmat: [{ id: 'stale/overlay-model' }],
        codex: [{ id: 'gpt-5-codex' }],
      },
    };
    const liveOsmat = [
      { id: 'fresh/gemini-2.5-pro', is_default: true },
      { id: 'fresh/claude-opus-4-6', is_default: false },
    ];

    const overridden = mergeModelCatalogs(base, overlay, liveOsmat);
    expect(overridden).toEqual({
      agents: {
        osmat: liveOsmat,
        claude_code: [{ id: 'claude-sonnet-4-5' }],
        codex: [{ id: 'gpt-5-codex' }],
      },
      data: [{ id: 'base-data' }],
    });

    const fallback = mergeModelCatalogs(base, overlay, []);
    expect(fallback).toEqual({
      agents: {
        osmat: [{ id: 'stale/overlay-model' }],
        claude_code: [{ id: 'claude-sonnet-4-5' }],
        codex: [{ id: 'gpt-5-codex' }],
      },
      data: [{ id: 'base-data' }],
    });
  });

  it('probes live discovery on POST /v1/runs/stream when only body.apiBaseUrl is provided on an unconfigured server', async () => {
    const dir = makeTempDir('osmat-apibaseurl-probe-');
    const discoveryUrls: string[] = [];
    const capturedWireApis: string[] = [];
    const capturedModels: string[] = [];

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: dir,
      dataDir: join(dir, 'data'),
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: (async (input) => {
        const url = String(input);
        discoveryUrls.push(url);
        return jsonResponse({
          data: [
            {
              id: 'custom/native-claude',
              owned_by: 'anthropic',
              native_endpoints: ['/v1/messages'],
              context_window: 200_000,
            },
          ],
        });
      }) as typeof fetch,
      streamTurnOverride: async (req) => {
        capturedModels.push(req.model.id);
        capturedWireApis.push(req.model.preferredWireApi);
        return {
          ok: true,
          protocolUsed: req.model.preferredWireApi,
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');
      const res = await origFetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-apibaseurl',
          prompt: 'hello',
          modelId: 'custom/native-claude',
          apiBaseUrl: 'https://custom-gw.example.com/v1',
          apiKey: 'sk-apibase',
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain('run_error');
      expect(discoveryUrls).toEqual(['https://custom-gw.example.com/v1/models']);
      expect(capturedModels).toEqual(['custom/native-claude']);
      expect(capturedWireApis).toEqual(['anthropic-messages']);
    } finally {
      await srv.shutdown();
    }
  });
});
