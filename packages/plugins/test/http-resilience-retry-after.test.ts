/**
 * Unit tests for isomorphic RFC 9110 `parseRetryAfterMs` and `computeRetryDelayMs` (`http-resilience-retry-after.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeRetryDelayMs,
  DEFAULT_RETRY_AFTER_CAP_MS,
  describeFetchError,
  fetchWithIdempotentRetry,
  parseRetryAfterMs,
} from '../src/http-resilience.js';

describe('parseRetryAfterMs', () => {
  const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);

  it('parses RFC 9110 delta-seconds and clamps oversized values to cap', () => {
    expect(parseRetryAfterMs('60', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(60_000);
    expect(parseRetryAfterMs(' 0 ', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(0);
    expect(parseRetryAfterMs('1.5', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(1_500);
    expect(parseRetryAfterMs('9999', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(300_000);
    expect(parseRetryAfterMs('90', 30_000, fixedNow)).toBe(30_000);
  });

  it('parses RFC 9110 HTTP-date values relative to local clock and clamps past/oversized dates', () => {
    const plus45s = new Date(fixedNow + 45_000).toUTCString();
    const plus10m = new Date(fixedNow + 600_000).toUTCString();
    const past = new Date(fixedNow - 10_000).toUTCString();

    expect(parseRetryAfterMs(plus45s, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(45_000);
    expect(parseRetryAfterMs(plus10m, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(300_000);
    expect(parseRetryAfterMs(past, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(0);
  });

  it('returns null for missing, negative, or malformed headers without falling through to Date.parse', () => {
    expect(parseRetryAfterMs(null, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs(undefined, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('   ', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('-10', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('-1', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('Infinity', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
  });

  it('preserves computeRetryDelayMs 50ms floor and 10s default cap', () => {
    expect(computeRetryDelayMs(0, 250, '0')).toBe(50);
    expect(computeRetryDelayMs(0, 250, '60')).toBe(10_000);
    expect(computeRetryDelayMs(0, 250, '2')).toBe(2_000);
  });
});

describe('describeFetchError truncated gzip & stream drop classification', () => {
  it('classifies Z_BUF_ERROR and ERR_STREAM_PREMATURE_CLOSE as retryable', () => {
    const zbufCause = Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR' });
    const wrapped = new TypeError('terminated', { cause: zbufCause });
    expect(describeFetchError(wrapped)).toMatchObject({ code: 'Z_BUF_ERROR', retryable: true, timedOut: false });

    const premature = Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    expect(describeFetchError(premature)).toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
      retryable: true,
      timedOut: false,
    });
  });

  it('classifies premature close and unexpected end messages as retryable without code', () => {
    expect(describeFetchError(new Error('Stream ended with premature close'))).toMatchObject({
      retryable: true,
      timedOut: false,
    });
    expect(describeFetchError(new Error('Unexpected end of JSON input'))).toMatchObject({
      retryable: true,
      timedOut: false,
    });
  });

  it('keeps non-retryable TLS certificate errors non-retryable', () => {
    const tlsErr = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
    expect(describeFetchError(tlsErr)).toMatchObject({
      code: 'CERT_HAS_EXPIRED',
      retryable: false,
      timedOut: false,
    });
  });
});

describe('fetchWithIdempotentRetry Retry-After budget and cap enforcement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function spyRetryDelays(): number[] {
    const recordedDelaysMs: number[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number') recordedDelaysMs.push(ms);
      queueMicrotask(() => fn(...args));
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    return recordedDelaysMs;
  }

  it('returns 429 immediately without sleeping when Retry-After: 60 exceeds timeoutMs: 4000', async () => {
    const recordedDelaysMs = spyRetryDelays();
    let fetchCalls = 0;

    const res = await fetchWithIdempotentRetry({
      url: 'https://magpie.example.com/v1/magpie/usage',
      init: { method: 'GET' },
      timeoutMs: 4_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
        });
      }) as typeof fetch,
    });

    expect(res.status).toBe(429);
    expect(fetchCalls).toBe(1);
    expect(recordedDelaysMs).toEqual([]);
    await expect(res.json()).resolves.toEqual({ error: 'rate_limited' });
  });

  it('returns 503 immediately when Retry-After exceeds the 10000ms max retry wait cap even with large timeoutMs', async () => {
    const recordedDelaysMs = spyRetryDelays();
    let fetchCalls = 0;

    const res = await fetchWithIdempotentRetry({
      url: 'https://magpie.example.com/v1/magpie/quotas/cards',
      init: { method: 'GET' },
      timeoutMs: 30_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ error: 'overloaded' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '15' },
        });
      }) as typeof fetch,
    });

    expect(res.status).toBe(503);
    expect(fetchCalls).toBe(1);
    expect(recordedDelaysMs).toEqual([]);
    await expect(res.json()).resolves.toEqual({ error: 'overloaded' });
  });

  it('returns 429 immediately when Retry-After is <= 10000ms but exceeds remaining timeoutMs budget, including HTTP-date', async () => {
    const recordedDelaysMs = spyRetryDelays();
    let numericCalls = 0;

    const numericRes = await fetchWithIdempotentRetry({
      url: 'https://magpie.example.com/v1/magpie/accounts',
      init: { method: 'GET' },
      timeoutMs: 4_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        numericCalls += 1;
        return new Response('slow down', {
          status: 429,
          headers: { 'Retry-After': '5' },
        });
      }) as typeof fetch,
    });

    expect(numericRes.status).toBe(429);
    expect(numericCalls).toBe(1);
    expect(recordedDelaysMs).toEqual([]);

    let dateCalls = 0;
    const futureDate = new Date(Date.now() + 60_000).toUTCString();
    const dateRes = await fetchWithIdempotentRetry({
      url: 'https://magpie.example.com/v1/magpie/accounts',
      init: { method: 'GET' },
      timeoutMs: 4_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        dateCalls += 1;
        return new Response('slow down', {
          status: 429,
          headers: { 'Retry-After': futureDate },
        });
      }) as typeof fetch,
    });

    expect(dateRes.status).toBe(429);
    expect(dateCalls).toBe(1);
    expect(recordedDelaysMs).toEqual([]);
  });

  it('still retries once after bounded delay when short Retry-After fits within timeoutMs and 10000ms cap', async () => {
    const recordedDelaysMs = spyRetryDelays();
    let fetchCalls = 0;

    const res = await fetchWithIdempotentRetry({
      url: 'https://magpie.example.com/v1/magpie/statusline',
      init: { method: 'GET' },
      timeoutMs: 5_000,
      maxRetries: 1,
      fetchImpl: (async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return new Response(JSON.stringify({ error: 'busy' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    expect(res.status).toBe(200);
    expect(fetchCalls).toBe(2);
    expect(recordedDelaysMs).toEqual([1_000]);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});
