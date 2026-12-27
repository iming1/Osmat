import { describe, expect, it } from 'vitest';
import type { ParkedRunTicket, SessionTreeEntry } from '@osmat/protocol';
import {
  DurableParkError,
  parkRunOnSignal,
  resumeParkedRunWithSignal,
  sliceTranscriptWithGap,
} from '../src/index.js';

function makeEntries(count: number): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `entry-${String(n).padStart(2, '0')}`,
      parentId: idx === 0 ? null : `entry-${String(idx).padStart(2, '0')}`,
      timestamp: new Date(1_765_000_000_000 + n * 1000).toISOString(),
      kind: n % 2 === 0 ? 'assistant' : 'tool_result',
      harnessMode: 'pi-sovereign',
      title: `Step ${n}`,
      content: `Transcript payload for step ${n} with streaming chunks coalesced.`,
      tokenEstimate: 120 + n * 10,
    };
  });
}

describe('@osmat/harness — Durable ToolPark & Gap-Aware Transcript Slicing', () => {
  it('suspends runs with activeMemoryBytes=0, resumes once on signal, and rejects expired, blank, or replayed resumes', () => {
    const ticket = parkRunOnSignal({
      runId: 'run-checkout-09',
      sessionId: 'sess-mobile-01',
      reason: 'cashier_handoff',
      checkpointStep: 4,
      replaySafety: 'unsafe',
    });
    expect(ticket.activeMemoryBytes).toBe(0);
    expect(ticket.status).toBe('parked');
    expect(ticket.parkId).toBe('park-run-checkout-09-s4');
    expect(ticket.wakeSignalKey).toContain('cashier_handoff');
    expect(ticket.resumedAt).toBeUndefined();

    const resumed = resumeParkedRunWithSignal(ticket, '{"ownerConfirmed":true,"sig":"ecdsa-p256"}');
    expect(ticket.status).toBe('parked');
    expect(resumed.status).toBe('resumed');
    expect(resumed.activeMemoryBytes).toBe(0);
    expect(resumed.signalPayload).toContain('ecdsa-p256');
    expect(resumed.resumedAt).toBeTruthy();

    // Double-resume replay must throw typed DurableParkError
    expect(() => resumeParkedRunWithSignal(resumed, 'sig_replay')).toThrow(/already been resumed/);
    try {
      resumeParkedRunWithSignal(resumed, 'sig_replay');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('already_resumed');
    }

    const expired: ParkedRunTicket = { ...ticket, status: 'expired' };
    expect(() => resumeParkedRunWithSignal(expired, 'ok')).toThrow(/expired/);
    try {
      resumeParkedRunWithSignal(expired, 'ok');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('park_expired');
    }

    expect(() => resumeParkedRunWithSignal(ticket, '   ')).toThrow(/Signal payload required/);
    try {
      resumeParkedRunWithSignal(ticket, '   ');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('invalid_signal');
    }
  });

  it('enforces optional ttlMs/expiresAt with deterministic now and keeps omitted ttlMs non-expiring', () => {
    const baseMs = Date.parse('2026-12-26T10:00:00.000Z');
    const ttlTicket = parkRunOnSignal({
      runId: 'run-ttl-01',
      sessionId: 'sess-ttl-01',
      reason: 'strongbox_biometric',
      checkpointStep: 2,
      replaySafety: 'unsafe',
      ttlMs: 5_000,
      now: baseMs,
    });
    expect(ttlTicket.parkedAt).toBe('2026-12-26T10:00:00.000Z');
    expect(ttlTicket.expiresAt).toBe('2026-12-26T10:00:05.000Z');

    // Before expiry succeeds using deterministic now
    const resumedBeforeExpiry = resumeParkedRunWithSignal(ttlTicket, 'sig-before', baseMs + 4_999);
    expect(resumedBeforeExpiry.status).toBe('resumed');
    expect(resumedBeforeExpiry.resumedAt).toBe('2026-12-26T10:00:04.999Z');

    // At exact expiry boundary (now >= Date.parse(expiresAt)) throws DurableParkError('park_expired')
    for (const expiredClock of [baseMs + 5_000, new Date(baseMs + 5_001), '2026-12-26T10:01:00.000Z']) {
      try {
        resumeParkedRunWithSignal(ttlTicket, 'sig-late', expiredClock);
        expect.unreachable('Expected DurableParkError(park_expired)');
      } catch (err) {
        expect(err).toBeInstanceOf(DurableParkError);
        expect((err as DurableParkError).code).toBe('park_expired');
      }
    }

    // Omitted ttlMs / missing expiresAt remains non-expiring even far in the future
    const legacyTicket = parkRunOnSignal({
      runId: 'run-legacy-01',
      sessionId: 'sess-legacy-01',
      reason: 'desktop_owner_confirm',
      checkpointStep: 1,
      replaySafety: 'safe',
      now: baseMs,
    });
    expect(legacyTicket.expiresAt).toBeUndefined();
    const resumedLegacy = resumeParkedRunWithSignal(legacyTicket, 'sig-future', { now: baseMs + 365 * 86_400_000 });
    expect(resumedLegacy.status).toBe('resumed');

    // Invalid ttlMs values fail fast
    expect(() =>
      parkRunOnSignal({
        runId: 'run-bad-ttl',
        sessionId: 'sess-bad-ttl',
        reason: 'cashier_handoff',
        checkpointStep: 1,
        replaySafety: 'unsafe',
        ttlMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() =>
      parkRunOnSignal({
        runId: 'run-bad-ttl',
        sessionId: 'sess-bad-ttl',
        reason: 'cashier_handoff',
        checkpointStep: 1,
        replaySafety: 'unsafe',
        ttlMs: -100,
      }),
    ).toThrow(RangeError);
  });

  it('inserts typed gap item, keeps newest maxWindow entries, and bounds 200k-char entry summaries', () => {
    const entries = makeEntries(12);

    const gapped = sliceTranscriptWithGap(entries, 'sess-subway-01', 3, 5);
    expect(gapped.hasGap).toBe(true);
    expect(gapped.totalEntries).toBe(12);
    expect(gapped.windowMin).toBe(8);
    expect(gapped.windowMax).toBe(12);
    expect(gapped.items).toHaveLength(6);

    const gapItem = gapped.items[0]!;
    expect(gapItem.kind).toBe('gap');
    expect(gapItem.gapAfterSeq).toBe(3);
    expect(gapItem.gapUpToSeq).toBe(7);
    expect(gapItem.summary).toContain('seq 4..7');

    const retained = gapped.items.slice(1);
    expect(retained.map((i) => i.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(retained.every((i) => i.kind === 'entry' && (i.coalescedDeltas ?? 0) >= 1)).toBe(true);

    const contiguous = sliceTranscriptWithGap(entries, 'sess-subway-01', 9);
    expect(contiguous.hasGap).toBe(false);
    expect(contiguous.items.map((i) => i.seq)).toEqual([10, 11, 12]);

    const empty = sliceTranscriptWithGap([], 'sess-empty', 0);
    expect(empty.hasGap).toBe(false);
    expect(empty.items).toEqual([]);

    const hugeSlice = sliceTranscriptWithGap(
      [
        {
          id: 'e-huge',
          parentId: null,
          timestamp: '2026-12-05T00:00:00.000Z',
          kind: 'tool_result',
          harnessMode: 'pi-sovereign',
          title: 'Tool Result',
          content: '   alpha   beta   gamma   ' + 'x'.repeat(200_000),
        },
      ],
      'sess-huge',
      0,
      1,
    );
    expect(hugeSlice.items[0]?.summary?.endsWith('...')).toBe(true);
    expect(hugeSlice.items[0]?.summary).toContain('alpha beta gamma');
    expect((hugeSlice.items[0]?.summary ?? '').length).toBeLessThan(120);
  });
});
