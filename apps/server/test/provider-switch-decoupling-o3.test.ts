/**
 * Isolated O3 provider-switch decoupling regression suite.
 * Uses synthetic endpoints, local mock fetch, and temporary directories (zero external network calls).
 * Covers all 5 O3 matrix cases:
 *   1. Provider switch leak prevention (Magpie -> OpenAI / Anthropic / Gemini -> Magpie) + env-fallback gating.
 *   2. Two concurrent sessions on distinct providers & sessionIds keeping isolated headers/endpoints/state.
 *   3. Mid-stream abort cancellation.
 *   4. Gateway-offline (ECONNREFUSED and HTTP 502) structured error handling.
 *   5. Local multi-turn orchestration via `runAdaptiveAgentLoop`.
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireStreamFn, WorkspaceOperations } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '@osmat/harness';
import {
  createOsmatServer,
  MagpiePluginStore,
  OsmatHubStore,
  ProductStore,
  type OsmatServerHandle,
} from '../src/index.js';
import {
  discoverMagpieModelsReadOnly,
  invalidateMagpieDiscoveryCache,
  resolveEffectiveUpstreamBase,
} from '../src/magpie-model-discovery.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const MAGPIE_BASE = 'https://magpie.example.invalid/v1';
const THIRD_PARTY_PROVIDERS = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai-o3', modelId: 'openai/gpt-5.4' },
  { name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant-o3', modelId: 'anthropic/claude-sonnet-4-6' },
  { name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIza-gemini-o3', modelId: 'google/gemini-2.5-pro' },
] as const;

function parseSseEvents(rawSse: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of rawSse.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch { /* ignore non-JSON SSE lines */ }
  }
  return events;
}

describe('@osmat/server — O3 provider-switch decoupling matrix', () => {
  const servers: OsmatServerHandle[] = [];
  const productStores: ProductStore[] = [];
  const tempDirs: string[] = [];
  const envRestoreQueue: Array<() => void> = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (productStores.length > 0) productStores.pop()!.close();
    while (envRestoreQueue.length > 0) envRestoreQueue.pop()!();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    invalidateMagpieDiscoveryCache();
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function withEnv(overrides: Record<string, string | undefined>): void {
    const snapshot: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(overrides)) {
      snapshot[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    envRestoreQueue.push(() => {
      for (const [k, v] of Object.entries(snapshot)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
  }

  it('1) binds pinnedAccount to credentialOrigin across provider switches and gates env fallback on explicit empty URL', async () => {
    const dataDir = makeDir('osmat-o3-switch-data-');
    const wsDir = makeDir('osmat-o3-switch-ws-');
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    productStores.push(productStore);
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_BASE, upstreamApiKey: 'sk-magpie-secret' });

    const magpieStore = new MagpiePluginStore({ dataDir, productStore });
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-magpie-prod',
      cfClientId: 'cf-client-prod',
      cfClientSecret: 'cf-secret-prod',
    });

    // Bound Magpie origin receives pinnedAccount and CF headers
    expect(magpieStore.resolveEffectiveConnection().pinnedAccount).toBe('acct-magpie-prod');
    expect(magpieStore.getPublicConfig().pinnedAccount).toBe('acct-magpie-prod');
    expect(magpieStore.modelHeaders(MAGPIE_BASE)).toEqual({
      'X-Magpie-Account': 'acct-magpie-prod',
      'CF-Access-Client-Id': 'cf-client-prod',
      'CF-Access-Client-Secret': 'cf-secret-prod',
    });

    // Switching ProductStore to OpenAI, Anthropic, or Gemini must fail closed with zero header leaks
    for (const provider of THIRD_PARTY_PROVIDERS) {
      productStore.updateSettings({ upstreamBaseUrl: provider.baseUrl, upstreamApiKey: provider.apiKey });
      expect(magpieStore.modelHeaders(provider.baseUrl), provider.name).toBeUndefined();
      expect(magpieStore.resolveEffectiveConnection().pinnedAccount, provider.name).toBe('');
      expect(magpieStore.resolveEffectiveConnection().cfClientId, provider.name).toBe('');
      expect(magpieStore.resolveEffectiveConnection().cfClientSecret, provider.name).toBe('');
      expect(magpieStore.getPublicConfig().pinnedAccount, provider.name).toBe('');
    }

    // Switching back to the original bound Magpie origin restores pinnedAccount
    productStore.updateSettings({ upstreamBaseUrl: MAGPIE_BASE, upstreamApiKey: 'sk-magpie-secret' });
    expect(magpieStore.resolveEffectiveConnection().pinnedAccount).toBe('acct-magpie-prod');
    expect(magpieStore.modelHeaders(MAGPIE_BASE)?.['X-Magpie-Account']).toBe('acct-magpie-prod');

    // Reload from disk preserves credentialOrigin binding for pinnedAccount-only configs
    const pinnedOnlyDir = makeDir('osmat-o3-pinned-only-');
    const pinnedProductStore = new ProductStore({ dataDir: pinnedOnlyDir, workspaceRoot: wsDir });
    productStores.push(pinnedProductStore);
    pinnedProductStore.updateSettings({ upstreamBaseUrl: MAGPIE_BASE, upstreamApiKey: 'sk-magpie-secret' });
    const storeA = new MagpiePluginStore({ dataDir: pinnedOnlyDir, productStore: pinnedProductStore });
    storeA.updateConfig({ enabled: true, reusePrimaryEndpoint: true, pinnedAccount: 'acct-magpie-prod' });

    const reloaded = new MagpiePluginStore({ dataDir: pinnedOnlyDir, productStore: pinnedProductStore });
    expect(reloaded.resolveEffectiveConnection().pinnedAccount).toBe('acct-magpie-prod');
    pinnedProductStore.updateSettings({ upstreamBaseUrl: 'https://api.openai.com/v1', upstreamApiKey: 'sk-openai' });
    expect(reloaded.modelHeaders('https://api.openai.com/v1')).toBeUndefined();
    expect(reloaded.resolveEffectiveConnection().pinnedAccount).toBe('');

    // Updating MagpiePluginStore to a new origin clears stale pinnedAccount unless explicitly supplied
    magpieStore.updateConfig({ reusePrimaryEndpoint: false, baseUrl: 'https://magpie-other.example.invalid' });
    expect(magpieStore.resolveEffectiveConnection().pinnedAccount).toBe('');
    expect(magpieStore.getPublicConfig().pinnedAccount).toBe('');
    expect(magpieStore.getRawConfig().pinnedAccount).toBe('');

    // Explicit empty string must never silently fall back to Magpie env vars
    withEnv({
      OSMAT_MAGPIE_URL: 'https://env-magpie.example.invalid/v1',
      MAGPIE_BASE_URL: 'https://env-base.example.invalid/v1',
      MAGPIE_URL: 'https://env-url.example.invalid/v1',
    });
    expect(resolveEffectiveUpstreamBase('')).toBe('');
    expect(resolveEffectiveUpstreamBase('   ')).toBe('');
    expect(resolveEffectiveUpstreamBase(undefined)).toBe('https://env-magpie.example.invalid');

    let outboundCalls = 0;
    const spyFetch: typeof fetch = (async () => {
      outboundCalls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const emptyDiscovery = await discoverMagpieModelsReadOnly(new OsmatHubStore(), '', '', spyFetch, { useCache: false });
    expect(emptyDiscovery.connected).toBe(false);
    expect(emptyDiscovery.endpoint).toBe('');
    expect(emptyDiscovery.errorCode).toBe('MODEL_ENDPOINT_NOT_CONFIGURED');
    expect(outboundCalls).toBe(0);
  });

  it('2) isolates two concurrent sessions on distinct providers and sessionIds without header or state bleed', async () => {
    const dataDir = makeDir('osmat-o3-conc-data-');
    const wsDir = makeDir('osmat-o3-conc-ws-');
    const captured = new Map<string, { endpointBase: string; apiKey: string; modelId: string; extraHeaders?: Record<string, string> }>();
    let inFlight = 0;
    let releaseBarrier: (() => void) | null = null;
    const bothEntered = new Promise<void>((resolve) => { releaseBarrier = resolve; });

    const mockFetch: typeof fetch = (async (input) => {
      const u = String(input);
      if (u.startsWith('https://api.openai.com/')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5.4', owned_by: 'openai' }] }), { status: 200, headers: JSON_HEADERS });
      }
      if (u.startsWith('https://api.anthropic.com/')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' }] }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const streamTurn: WireStreamFn = async (req) => {
      captured.set(req.sessionId, {
        endpointBase: req.endpointBase,
        apiKey: req.apiKey,
        modelId: req.model.id,
        extraHeaders: req.extraHeaders,
      });
      inFlight += 1;
      if (inFlight === 2) releaseBarrier?.();
      await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 150))]);
      const reply = `reply-for-${req.sessionId}-via-${req.model.id}`;
      req.onEvent?.({ type: 'text_delta', delta: reply });
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        thinking: '',
        text: reply,
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 2,
        usage: { inputTokens: 6, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: mockFetch,
      streamTurnOverride: streamTurn,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Bind Magpie plugin to Magpie origin so neither third-party session should inherit X-Magpie-Account
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: MAGPIE_BASE, upstreamApiKey: 'sk-magpie-secret' }),
    });
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: true, pinnedAccount: 'acct-magpie-prod' }),
    });

    const [resA, resB] = await Promise.all([
      fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId: 'sess-o3-openai',
          prompt: 'hello openai',
          modelId: 'openai/gpt-5.4',
          upstreamBaseUrl: 'https://api.openai.com/v1',
          upstreamApiKey: 'sk-openai-a',
        }),
      }),
      fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId: 'sess-o3-anthropic',
          prompt: 'hello anthropic',
          modelId: 'anthropic/claude-sonnet-4-6',
          upstreamBaseUrl: 'https://api.anthropic.com/v1',
          upstreamApiKey: 'sk-anthropic-b',
        }),
      }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.text();
    const bodyB = await resB.text();
    expect(bodyA).toContain('reply-for-sess-o3-openai-via-openai/gpt-5.4');
    expect(bodyA).not.toContain('sess-o3-anthropic');
    expect(bodyB).toContain('reply-for-sess-o3-anthropic-via-anthropic/claude-sonnet-4-6');
    expect(bodyB).not.toContain('sess-o3-openai');

    expect(captured.get('sess-o3-openai')).toEqual({
      endpointBase: 'https://api.openai.com',
      apiKey: 'sk-openai-a',
      modelId: 'openai/gpt-5.4',
      extraHeaders: undefined,
    });
    expect(captured.get('sess-o3-anthropic')).toEqual({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'sk-anthropic-b',
      modelId: 'anthropic/claude-sonnet-4-6',
      extraHeaders: undefined,
    });
  });

  it('3) cancels an active run cleanly on mid-stream abort without hanging subsequent runs', async () => {
    const dataDir = makeDir('osmat-o3-abort-data-');
    const wsDir = makeDir('osmat-o3-abort-ws-');
    let observedAbort = false;
    let notifyTurnStarted: (() => void) | null = null;
    const turnStarted = new Promise<void>((resolve) => { notifyTurnStarted = resolve; });

    const mockFetch: typeof fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5.4', owned_by: 'openai' }] }), {
        status: 200,
        headers: JSON_HEADERS,
      })) as typeof fetch;

    const streamTurn: WireStreamFn = async (req) => {
      if (req.sessionId === 'sess-o3-abort') {
        req.onEvent?.({ type: 'text_delta', delta: 'partial-chunk-' });
        notifyTurnStarted?.();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) {
            observedAbort = true;
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 3_000);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            observedAbort = true;
            resolve();
          }, { once: true });
        });
        return {
          ok: false,
          protocolUsed: req.model.preferredWireApi,
          stopReason: 'error',
          thinking: '',
          text: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          errorMessage: 'Aborted by client',
          ttftMs: 1,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      req.onEvent?.({ type: 'text_delta', delta: 'post-abort-healthy' });
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        thinking: '',
        text: 'post-abort-healthy',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: mockFetch,
      streamTurnOverride: streamTurn,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const ac = new AbortController();
    const runPromise = fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      signal: ac.signal,
      body: JSON.stringify({
        sessionId: 'sess-o3-abort',
        prompt: 'long task',
        modelId: 'openai/gpt-5.4',
        upstreamBaseUrl: 'https://api.openai.com/v1',
        upstreamApiKey: 'sk-openai-abort',
      }),
    }).catch(() => null);

    await turnStarted;
    const activeRuns = srv.productStore.listActiveRuns();
    expect(activeRuns.some((r) => r.sessionId === 'sess-o3-abort')).toBe(true);
    const activeRunId = activeRuns.find((r) => r.sessionId === 'sess-o3-abort')!.runId;
    const abortRes = await fetch(`${url}/v1/runs/${encodeURIComponent(activeRunId)}/abort`, { method: 'POST' });
    expect(abortRes.status).toBe(200);
    ac.abort();
    await runPromise;
    expect(observedAbort).toBe(true);

    // Subsequent run on a fresh session succeeds cleanly
    const nextRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess-o3-after-abort',
        prompt: 'ping',
        modelId: 'openai/gpt-5.4',
        upstreamBaseUrl: 'https://api.openai.com/v1',
        upstreamApiKey: 'sk-openai-abort',
      }),
    });
    expect(nextRes.status).toBe(200);
    expect(await nextRes.text()).toContain('post-abort-healthy');
  });

  it('4) reports structured offline errors for ECONNREFUSED and HTTP 502 without crashing', async () => {
    const hubStore = new OsmatHubStore();

    const refusedFetch: typeof fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:39999'), { code: 'ECONNREFUSED' }),
      });
    }) as typeof fetch;

    const refusedDiscovery = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://offline-gw.example.invalid/v1',
      'sk-offline',
      refusedFetch,
      { useCache: false },
    );
    expect(refusedDiscovery.connected).toBe(false);
    expect(refusedDiscovery.errorCode).toBe('UPSTREAM_CONNECTION_REFUSED');
    expect(refusedDiscovery.models).toEqual([]);

    const badGatewayFetch: typeof fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'bad gateway upstream' } }), {
        status: 502,
        headers: JSON_HEADERS,
      })) as typeof fetch;

    const badGatewayDiscovery = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://bad-gw.example.invalid/v1',
      'sk-offline',
      badGatewayFetch,
      { useCache: false },
    );
    expect(badGatewayDiscovery.connected).toBe(false);
    expect(badGatewayDiscovery.upstreamStatus).toBe(502);
    expect(badGatewayDiscovery.errorCode).toBe('UPSTREAM_HTTP_502');
    expect(badGatewayDiscovery.models).toEqual([]);

    // Runtime /v1/runs/stream also surfaces structured run_error on HTTP 502
    const dataDir = makeDir('osmat-o3-502-data-');
    const wsDir = makeDir('osmat-o3-502-ws-');
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: badGatewayFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess-o3-502',
        prompt: 'hi',
        modelId: 'openai/gpt-5.4',
        upstreamBaseUrl: 'https://bad-gw.example.invalid/v1',
        upstreamApiKey: 'sk-offline',
      }),
    });
    expect(streamRes.status).toBe(200);
    const events = parseSseEvents(await streamRes.text());
    const errEvent = events.find((e) => e.type === 'run_error');
    expect(errEvent).toBeDefined();
    expect(String(errEvent?.message ?? '')).toMatch(/502|bad gateway/i);
  });

  it('5) executes local multi-turn orchestration via runAdaptiveAgentLoop with zero external network calls', async () => {
    const wsDir = makeDir('osmat-o3-loop-ws-');
    writeFileSync(join(wsDir, 'notes.txt'), 'osmat-o3-local-fact=42\n', 'utf8');

    const workspace: WorkspaceOperations = {
      rootDir: wsDir,
      listFiles: async () => [{ path: 'notes.txt', sizeBytes: 23, updatedAt: new Date().toISOString(), lineCount: 2 }],
      readFile: async ({ path }) => {
        const content = readFileSync(join(wsDir, path), 'utf8');
        const lines = content.split('\n');
        return {
          ok: true,
          path,
          content,
          totalLines: lines.length,
          returnedLines: lines.length,
          startLine: 1,
          endLine: lines.length,
          truncated: false,
          lineEnding: 'LF',
          readToken: 'rtok-o3-1',
        };
      },
      writeFile: async ({ path, content }) => {
        writeFileSync(join(wsDir, path), content, 'utf8');
        return { ok: true, path, bytesWritten: Buffer.byteLength(content, 'utf8'), created: false };
      },
      editFile: async ({ path }) => ({ ok: false, path, error: 'not implemented in test' }),
    };

    const model: ModelDescriptor = {
      id: 'openai/gpt-5.4',
      displayName: 'GPT-5.4',
      provider: 'openai',
      tier: 'frontier',
      tierScore: 95,
      tierReasons: ['frontier'],
      preferredWireApi: 'openai-completions',
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      reasoning: true,
      supportedEfforts: ['low', 'medium', 'high'],
      modalities: { input: ['text'], output: ['text'] },
    };

    const prompt = 'Read notes.txt and report the value of osmat-o3-local-fact.';
    const diy = { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'https://api.openai.com/v1', liveApiKey: 'sk-local-loop' };
    const decision = routeTaskAndModel(model, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');

    let turn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      turn += 1;
      const usage = { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'openai-completions',
          stopReason: 'tool_use',
          thinking: 'Inspect notes.txt locally.',
          text: '',
          toolCalls: [{ id: 'tc_o3_read', name: 'read_file', inputJson: '{"path":"notes.txt"}', input: { path: 'notes.txt' } }],
          resolvedModel: model.id,
          resolvedProvider: 'openai',
          ttftMs: 2,
          usage,
        };
      }
      const toolResult = req.messages.find((m) => m.role === 'tool_result');
      expect(toolResult?.content).toContain('osmat-o3-local-fact=42');
      return {
        ok: true,
        protocolUsed: 'openai-completions',
        stopReason: 'end_turn',
        thinking: 'Synthesize local fact.',
        text: 'Local fact confirmed: osmat-o3-local-fact=42.',
        toolCalls: [],
        resolvedModel: model.id,
        resolvedProvider: 'openai',
        ttftMs: 2,
        usage,
      };
    };

    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-o3-local-loop',
      model,
      decision,
      diy,
      streamTurn,
      workspace,
    });

    expect(result.ok).toBe(true);
    expect(result.turnsExecuted).toBe(2);
    const assistantEntries = result.entries.filter((e) => e.kind === 'assistant');
    expect(assistantEntries.at(-1)?.content).toContain('osmat-o3-local-fact=42');
    expect(result.entries.some((e) => e.kind === 'tool_result')).toBe(true);
  });

  it('6) clears stale pinnedAccount on URL-only change and reusePrimary toggle, while preserving same-origin edits in modelHeaders', () => {
    const dataDir = makeDir('osmat-o3-form-headers-');
    const wsDir = makeDir('osmat-o3-form-ws-');
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    productStores.push(productStore);
    const ORIGIN_A = 'https://magpie-a.example.invalid';
    const ORIGIN_B = 'https://magpie-b.example.invalid';
    productStore.updateSettings({ upstreamBaseUrl: `${ORIGIN_B}/v1`, upstreamApiKey: 'sk-primary-b' });

    const magpieStore = new MagpiePluginStore({ dataDir, productStore });

    // (a) URL-only change (A -> B): form submits loaded public config with new baseUrl B
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_A}/v1`,
      pinnedAccount: 'acct-origin-a',
    });
    expect(magpieStore.modelHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-origin-a');

    const loadedA = magpieStore.getPublicConfig();
    expect(loadedA.pinnedAccount).toBe('acct-origin-a');
    // Both legacy form echo (re-submitting loadedA.pinnedAccount) and updated form (omitting pinnedAccount) must clear stale account
    const afterUrlOnlyEcho = magpieStore.updateConfig({
      enabled: loadedA.enabled,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_B}/v1`,
      pinnedAccount: loadedA.pinnedAccount,
    });
    expect(afterUrlOnlyEcho.pinnedAccount).toBe('');
    expect(magpieStore.modelHeaders(`${ORIGIN_B}/v1`)).toBeUndefined();

    // Explicit new account chosen for B binds to B
    const afterExplicitB = magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_B}/v1`,
      pinnedAccount: 'acct-origin-b',
    });
    expect(afterExplicitB.pinnedAccount).toBe('acct-origin-b');
    expect(magpieStore.modelHeaders(`${ORIGIN_B}/v1`)?.['X-Magpie-Account']).toBe('acct-origin-b');

    // (b) Toggle reusePrimaryEndpoint (custom A -> primary B, and primary B -> custom A)
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_A}/v1`,
      pinnedAccount: 'acct-custom-a',
    });
    expect(magpieStore.modelHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-custom-a');

    const loadedCustomA = magpieStore.getPublicConfig();
    const afterToggleToPrimary = magpieStore.updateConfig({
      enabled: loadedCustomA.enabled,
      reusePrimaryEndpoint: true,
      baseUrl: '',
      pinnedAccount: loadedCustomA.pinnedAccount,
    });
    expect(afterToggleToPrimary.pinnedAccount).toBe('');
    expect(magpieStore.modelHeaders(`${ORIGIN_B}/v1`)).toBeUndefined();

    // Primary B with pinned account -> toggle off reusePrimary to custom A without re-specifying pinnedAccount
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: true,
      pinnedAccount: 'acct-primary-b',
    });
    expect(magpieStore.modelHeaders(`${ORIGIN_B}/v1`)?.['X-Magpie-Account']).toBe('acct-primary-b');
    const afterToggleToCustom = magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_A}/v1`,
    });
    expect(afterToggleToCustom.pinnedAccount).toBe('');
    expect(magpieStore.modelHeaders(`${ORIGIN_A}/v1`)).toBeUndefined();

    // (c) Same-origin edit preserves pinnedAccount in modelHeaders and allows explicit same-origin updates
    magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: ORIGIN_A,
      pinnedAccount: 'acct-same-origin',
    });
    const afterSameOriginPathEdit = magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_A}/v1`,
    });
    expect(afterSameOriginPathEdit.pinnedAccount).toBe('acct-same-origin');
    expect(magpieStore.modelHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-same-origin');

    const afterSameOriginRename = magpieStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: `${ORIGIN_A}/v1`,
      pinnedAccount: 'acct-same-origin-v2',
    });
    expect(afterSameOriginRename.pinnedAccount).toBe('acct-same-origin-v2');
    expect(magpieStore.modelHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-same-origin-v2');
  });

  it('7) distinguishes legacy same-name pinnedAccount echo from explicit new-form re-selection across origins A -> B', async () => {
    const dataDir = makeDir('osmat-o3-same-name-data-');
    const wsDir = makeDir('osmat-o3-same-name-ws-');
    const ORIGIN_A = 'https://magpie-a.example.invalid';
    const ORIGIN_B = 'https://magpie-b.example.invalid';

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);
    const readHeaders = (endpoint: string) =>
      new MagpiePluginStore({ dataDir, productStore: srv.productStore }).modelHeaders(endpoint);

    // Bind same-name route 'acct-shared' to Origin A
    const bindA = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: `${ORIGIN_A}/v1`,
        pinnedAccount: 'acct-shared',
        pinnedAccountExplicit: true,
      }),
    });
    expect(bindA.status).toBe(200);
    expect(readHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-shared');

    // Legacy form echo: submits same 'acct-shared' without pinnedAccountExplicit when changing origin A -> B -> must clear
    const legacyEcho = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: `${ORIGIN_B}/v1`,
        pinnedAccount: 'acct-shared',
      }),
    });
    expect(legacyEcho.status).toBe(200);
    const legacyJson = (await legacyEcho.json()) as { config: { pinnedAccount: string } };
    expect(legacyJson.config.pinnedAccount).toBe('');
    expect(readHeaders(`${ORIGIN_B}/v1`)).toBeUndefined();

    // Reset back to Origin A with 'acct-shared'
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: `${ORIGIN_A}/v1`,
        pinnedAccount: 'acct-shared',
        pinnedAccountExplicit: true,
      }),
    });
    expect(readHeaders(`${ORIGIN_A}/v1`)?.['X-Magpie-Account']).toBe('acct-shared');

    // New form explicit re-selection: user switches A -> B and manually re-enters 'acct-shared' (pinnedAccountExplicit: true) -> must bind to B
    const explicitReselect = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: `${ORIGIN_B}/v1`,
        pinnedAccount: 'acct-shared',
        pinnedAccountExplicit: true,
      }),
    });
    expect(explicitReselect.status).toBe(200);
    const explicitJson = (await explicitReselect.json()) as { config: { pinnedAccount: string } };
    expect(explicitJson.config.pinnedAccount).toBe('acct-shared');
    expect(readHeaders(`${ORIGIN_B}/v1`)?.['X-Magpie-Account']).toBe('acct-shared');
    expect(readHeaders(`${ORIGIN_A}/v1`)).toBeUndefined();
  });
});
