/**
 * Behavioral regression tests for MagpieCloudClient hello-only auth failure health evaluation
 * and 429 Retry-After retry budget enforcement during dashboard fan-out.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MagpieCloudClient } from '../src/index.js';

const API_KEY = 'sk_magpie_live_auth_fail_secret_123456';
const CF_SECRET = 'cf_access_auth_fail_secret_abcdef';
const BEARER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.auth_fail_payload.sig';

describe('@osmat/plugins MagpieCloudClient auth health and 429 retry budget', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns ok: false with redacted error and 9 degradedEndpoints when only /api/hello succeeds and all 9 authenticated endpoints return 401', async () => {
    const leakedMsg = `Unauthorized Bearer ${BEARER_TOKEN} key=${API_KEY} cf=${CF_SECRET}`;
    const client = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.endsWith('/api/hello')) {
          return new Response(
            JSON.stringify({ service: 'magpie', version: '2.10.9', commit: 'abc1234', models_count: 18 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ error: { code: 'unauthorized', message: leakedMsg } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const snapshot = await client.fetchDashboardSnapshot('24h');
    expect(snapshot.ok).toBe(false);
    expect(snapshot.error).toBeTruthy();
    expect(snapshot.error).not.toContain(API_KEY);
    expect(snapshot.error).not.toContain(CF_SECRET);
    expect(snapshot.error).not.toContain(BEARER_TOKEN);
    expect(snapshot.degradedEndpoints).toHaveLength(9);
    expect(snapshot.degradedEndpoints).not.toContain('hello');
    expect(snapshot.hello).toEqual({
      ok: true,
      service: 'magpie',
      version: '2.10.9',
      commit: 'abc1234',
      modelsCount: 18,
    });
    expect(snapshot.accounts).toEqual([]);
    expect(snapshot.quotas).toBeNull();
    expect(snapshot.statusline).toBeNull();
  });

  it('preserves ok: true partial reachability when at least one authenticated endpoint succeeds alongside /api/hello', async () => {
    const client = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.endsWith('/api/hello')) {
          return new Response(JSON.stringify({ service: 'magpie', version: '2.10.9' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1/magpie/statusline')) {
          return new Response(JSON.stringify({ text: 'Codex 80%', compact: '80%', active_requests: 1 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'service unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const snapshot = await client.fetchDashboardSnapshot('24h');
    expect(snapshot.ok).toBe(true);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.degradedEndpoints).toHaveLength(8);
    expect(snapshot.hello?.version).toBe('2.10.9');
    expect(snapshot.statusline?.ok).toBe(true);
  });

  it('does not amplify 10-endpoint dashboard fan-out under HTTP 429 with Retry-After: 60 and timeoutMs: 4000', async () => {
    const recordedDelaysMs: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number' && ms > 0) {
        recordedDelaysMs.push(ms);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);

    let fetchCalls = 0;
    const client = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 4_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '60',
          },
        });
      }) as typeof fetch,
    });

    const snapshot = await client.fetchDashboardSnapshot('24h');
    expect(fetchCalls).toBe(10);
    expect(recordedDelaysMs).toEqual([]);
    expect(snapshot.ok).toBe(false);
    expect(snapshot.error).toBeTruthy();
    expect(snapshot.degradedEndpoints).toHaveLength(10);
  });
});
