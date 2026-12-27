/**
 * Focused behavioral regression tests for hardened Magpie normalizers and model classifier.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import {
  firstNonEmptyStr,
  firstOptNum,
  normalizeBucketList,
  normalizeQuotaCard,
  normalizeQuotaWindow,
  normalizeRequestRow,
  normalizeUsageSummary,
  summarizeUsageWindowFromSeries,
} from '../src/magpie-cloud-normalizers.js';
import { classifyMagpieModel } from '../src/magpie-plugin.js';
import { MagpieCloudClient } from '../src/magpie-cloud-client.js';

describe('@osmat/plugins Magpie normalizers and classifier hardening', () => {
  const nowMs = Date.parse('2026-12-26T12:00:00Z');
  const recentIso = '2026-12-26T10:00:00Z';

  it('propagates unanimous Anthropic nested cache hints to series headline totalTokens and non-vendor byAccount buckets', () => {
    const payload = {
      series: [
        {
          time: recentIso,
          calls: 1,
          input_tokens: 4000,
          output_tokens: 500,
          cache_read_tokens: 3000,
          cache_write_tokens: 0,
          by: {
            model: {
              'claude-sonnet-4-6': {
                calls: 1,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
            },
            provider: {
              anthropic: {
                calls: 1,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
            },
            account: {
              'acct-1': {
                calls: 1,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
            },
          },
        },
      ],
    };

    const summary = normalizeUsageSummary(payload, '24h', nowMs);
    expect(summary.totalTokens).toBe(7500);
    expect(summary.byModel[0]?.totalTokens).toBe(7500);
    expect(summary.byProvider[0]?.totalTokens).toBe(7500);
    expect(summary.byAccount[0]?.totalTokens).toBe(7500);

    // Also propagates nested by_provider/by_model hints on top-level 30d summaries
    const topLevelSummary = normalizeUsageSummary(
      {
        totals: {
          requests: 1,
          input_tokens: 4000,
          output_tokens: 500,
          cache_read_tokens: 3000,
          cache_write_tokens: 0,
        },
        by_provider: {
          anthropic: { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
        },
        by_account: {
          'acct-1': { requests: 1, input_tokens: 4000, output_tokens: 500, cache_read_tokens: 3000, cache_write_tokens: 0 },
        },
      },
      '30d',
      nowMs,
    );
    expect(topLevelSummary.totalTokens).toBe(7500);
    expect(topLevelSummary.byAccount[0]?.totalTokens).toBe(7500);
  });

  it('computes mixed-provider series entry totals from normalized nested buckets when total_tokens is absent', () => {
    const mixedPayload = {
      series: [
        {
          time: recentIso,
          calls: 2,
          input_tokens: 5000,
          output_tokens: 700,
          cache_read_tokens: 3800,
          cache_write_tokens: 0,
          by: {
            provider: {
              anthropic: {
                calls: 1,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
              openai: {
                calls: 1,
                input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 800,
                cache_write_tokens: 0,
              },
            },
            model: {
              'claude-sonnet-4-6': {
                calls: 1,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
              'gpt-5': {
                calls: 1,
                input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 800,
                cache_write_tokens: 0,
              },
            },
          },
        },
      ],
    };

    const agg = summarizeUsageWindowFromSeries(mixedPayload, '24h', nowMs);
    expect(agg?.totalTokens).toBe(8700);
    expect(agg?.byProvider.find((b) => b.key === 'anthropic')?.totalTokens).toBe(7500);
    expect(agg?.byProvider.find((b) => b.key === 'openai')?.totalTokens).toBe(1200);

    // Explicit total_tokens on a mixed entry still takes precedence
    const explicitMixed = summarizeUsageWindowFromSeries(
      {
        series: [
          {
            ...mixedPayload.series[0],
            total_tokens: 9123,
          },
        ],
      },
      '24h',
      nowMs,
    );
    expect(explicitMixed?.totalTokens).toBe(9123);
  });

  it('gives explicit remaining_pct precedence over bare used <= 100 heuristic in normalizeQuotaWindow', () => {
    expect(normalizeQuotaWindow({ used: 50, remaining_pct: 80 })).toMatchObject({
      usedPct: 20,
      remainingPct: 80,
      used: 50,
    });

    // Clamps derived usedPct to [0, 100] when remaining_pct is out of range
    expect(normalizeQuotaWindow({ used: 50, remaining_pct: 120 })).toMatchObject({
      usedPct: 0,
      remainingPct: 120,
    });
    expect(normalizeQuotaWindow({ used: 50, remaining_pct: -15 })).toMatchObject({
      usedPct: 100,
      remainingPct: -15,
    });

    // Still falls back to bare used <= 100 when remaining_pct and limit are absent
    expect(normalizeQuotaWindow({ used: 50 })).toMatchObject({
      usedPct: 50,
      remainingPct: 50,
    });
  });

  it('falls through empty-string aliases while preserving explicit zeros and unknown null/undefined', () => {
    expect(firstOptNum('', '   ', 'bad', 0, 5)).toBe(0);
    expect(firstOptNum('', null, undefined, '1000')).toBe(1000);
    expect(firstOptNum('', null, undefined)).toBeUndefined();
    expect(firstNonEmptyStr('', '   ', 123, 'fallback')).toBe('fallback');
    expect(firstNonEmptyStr('', null, undefined)).toBe('');

    const req = normalizeRequestRow(
      {
        id: '',
        request_id: 'req-fallback',
        input_tokens: '',
        prompt_tokens: 1000,
        output_tokens: '',
        completion_tokens: 200,
        cache_read_tokens: '',
        cache_read: 0,
        cost_usd: '',
        cost: 0,
        latencyMs: '',
        duration_ms: 42,
      },
      0,
    );
    expect(req.id).toBe('req-fallback');
    expect(req.inputTokens).toBe(1000);
    expect(req.outputTokens).toBe(200);
    expect(req.cacheReadTokens).toBe(0);
    expect(req.costUsd).toBe(0);
    expect(req.latencyMs).toBe(42);
    expect(req.totalTokens).toBe(1200);

    const zeroReq = normalizeRequestRow(
      {
        input_tokens: 0,
        prompt_tokens: 999,
        output_tokens: 0,
        completion_tokens: 888,
      },
      1,
    );
    expect(zeroReq.inputTokens).toBe(0);
    expect(zeroReq.outputTokens).toBe(0);
    expect(zeroReq.totalTokens).toBe(0);

    const unknownReq = normalizeRequestRow({ input_tokens: '', output_tokens: '' }, 2);
    expect(unknownReq.inputTokens).toBeNull();
    expect(unknownReq.outputTokens).toBeNull();
    expect(unknownReq.totalTokens).toBeNull();

    const win = normalizeQuotaWindow({
      limit: '',
      total: 500,
      used: 100,
      remaining_pct: '',
      percent_remaining: 80,
      runsOutAt: '',
      runs_out_at: '2026-12-27T00:00:00Z',
    });
    expect(win.limit).toBe(500);
    expect(win.usedPct).toBe(20);
    expect(win.remainingPct).toBe(80);
    expect(win.runsOutAt).toBe('2026-12-27T00:00:00Z');

    const card = normalizeQuotaCard(
      {
        used_pct: '',
        usedPct: 0,
        plan: '',
        tier: 'pro',
        status: '',
        state: 'active',
      },
      0,
    );
    expect(card.usedPct).toBe(0);
    expect(card.remainingPct).toBe(100);
    expect(card.plan).toBe('pro');
    expect(card.status).toBe('active');

    const buckets = normalizeBucketList([
      {
        id: '',
        model: 'gpt-5',
        label: '',
        name: 'GPT-5',
        requests: '',
        calls: 3,
        input_tokens: '',
        input: 100,
        output_tokens: 0,
        output: 99,
      },
    ]);
    expect(buckets[0]).toMatchObject({
      key: 'gpt-5',
      label: 'GPT-5',
      requests: 3,
      inputTokens: 100,
      outputTokens: 0,
      totalTokens: 100,
    });
  });

  it('safely classifies malformed /v1/models payloads without throwing and keeps listModels resilient', async () => {
    const nonArrayEndpoints = classifyMagpieModel({
      id: 'm1',
      endpoints: '/v1/messages' as unknown as string[],
    });
    expect(nonArrayEndpoints.preferredWireApi).toBe('openai-completions');
    expect(nonArrayEndpoints.provider).toBe('unknown');

    const nullInNativeEndpoints = classifyMagpieModel({
      id: 'm2',
      native_endpoints: [null as unknown as string, '/v1/messages'],
    });
    expect(nullInNativeEndpoints.preferredWireApi).toBe('anthropic-messages');

    const invalidNativeFallsBackToValidEndpoints = classifyMagpieModel({
      id: 'm2b',
      native_endpoints: [null as unknown as string],
      endpoints: ['/v1/responses'],
    });
    expect(invalidNativeFallsBackToValidEndpoints.preferredWireApi).toBe('openai-responses');

    const nonStringOwnerAndDisplay = classifyMagpieModel({
      id: 'm3',
      owned_by: 12345 as unknown as string,
      display_name: { bad: true } as unknown as string,
    });
    expect(nonStringOwnerAndDisplay.provider).toBe('unknown');
    expect(nonStringOwnerAndDisplay.displayName).toBe('m3');
    expect(nonStringOwnerAndDisplay.preferredWireApi).toBe('openai-completions');

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'm1', endpoints: '/v1/messages' },
            { id: 'm2', native_endpoints: [null, '/v1/messages'] },
            { id: 'm3', owned_by: 12345, display_name: 99 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const models = await client.listModels();
    expect(models).toHaveLength(3);
    expect(models.map((m) => [m.id, m.provider, m.preferredWireApi])).toEqual([
      ['m1', 'unknown', 'openai-completions'],
      ['m2', 'unknown', 'anthropic-messages'],
      ['m3', 'unknown', 'openai-completions'],
    ]);
  });
});
