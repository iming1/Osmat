/**
 * Server protocol regression tests for `turn_changed` / `turn_not_active` conflict mapping
 * and `indeterminate` `ok: false` contract in `local-runner-protocol.ts`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  isHostGenerationMismatchCode,
  isTurnMismatchConflictCode,
  normalizeCommandReceiptResponse,
  translateLocalExecuteResponse,
} from '../src/local-runner-protocol.js';

describe('local-runner-protocol turn mismatch conflict alignment', () => {
  it('distinguishes turn mismatch conflict codes from host generation mismatch codes', () => {
    expect(isTurnMismatchConflictCode('turn_changed')).toBe(true);
    expect(isTurnMismatchConflictCode('turn_not_active')).toBe(true);
    expect(isTurnMismatchConflictCode(' TURN_CHANGED ')).toBe(true);
    expect(isTurnMismatchConflictCode('host_generation_mismatch')).toBe(false);
    expect(isTurnMismatchConflictCode('command_rejected')).toBe(false);
    expect(isTurnMismatchConflictCode(undefined)).toBe(false);

    expect(isHostGenerationMismatchCode('turn_changed')).toBe(false);
    expect(isHostGenerationMismatchCode('turn_not_active')).toBe(false);
  });

  it('maps turn_changed and turn_not_active receipts to HTTP 409 without runner-status invalidation', () => {
    for (const code of ['turn_changed', 'turn_not_active'] as const) {
      const normalized = normalizeCommandReceiptResponse(
        200,
        { ok: true, receipt: { status: 'rejected', code, client_cmd_id: 'cmd-1' } },
        { runnerId: 'runner-1', fallbackHubSessionId: 'hub-1', fallbackCommandId: 'cmd-1' },
      );
      expect(normalized.status).toBe(409);
      expect(normalized.body).toMatchObject({
        ok: false,
        error: code,
        receipt: { status: 'rejected', code, client_cmd_id: 'cmd-1' },
      });
      expect(normalized.invalidateRunnerStatus).toBe(false);
      expect(normalized.invalidateSnapshots).toBe(true);
    }

    const otherReject = normalizeCommandReceiptResponse(
      200,
      { ok: true, receipt: { status: 'rejected', code: 'session_closed', client_cmd_id: 'cmd-2' } },
      { runnerId: 'runner-1' },
    );
    expect(otherReject.status).toBe(400);
    expect(otherReject.invalidateRunnerStatus).toBe(false);
    expect(otherReject.invalidateSnapshots).toBe(false);
  });

  it('aligns translateLocalExecuteResponse across error envelopes, rejected receipts, and 4xx responses while keeping indeterminate ok:false', () => {
    for (const code of ['turn_changed', 'turn_not_active'] as const) {
      const envelopeErr = translateLocalExecuteResponse(
        { ok: true, status: 200, json: { type: 'error', result: { code } } },
        'runner-1',
        'hub-1',
      );
      expect(envelopeErr.result.status).toBe(409);
      expect(envelopeErr.result.body).toMatchObject({ ok: false, local_direct: true, error: code });
      expect(envelopeErr.invalidateRunnerStatus).toBe(false);
      expect(envelopeErr.invalidateSnapshots).toBe(true);

      const receiptReject = translateLocalExecuteResponse(
        { ok: true, status: 200, json: { type: 'receipt', result: { status: 'rejected', code, client_cmd_id: 'cmd-r' } } },
        'runner-1',
        'hub-1',
        'cmd-r',
      );
      expect(receiptReject.result.status).toBe(409);
      expect(receiptReject.result.body).toMatchObject({
        ok: false,
        local_direct: true,
        error: code,
        receipt: { status: 'rejected', code, client_cmd_id: 'cmd-r' },
      });
      expect(receiptReject.invalidateRunnerStatus).toBe(false);
      expect(receiptReject.invalidateSnapshots).toBe(true);

      const http400 = translateLocalExecuteResponse(
        { ok: false, status: 400, json: { error: code, message: 'stale turn' } },
        'runner-1',
        'hub-1',
      );
      expect(http400.result.status).toBe(409);
      expect(http400.result.body).toMatchObject({ ok: false, local_direct: true, error: code });
      expect(http400.invalidateRunnerStatus).toBe(false);
      expect(http400.invalidateSnapshots).toBe(true);

      const http409 = translateLocalExecuteResponse(
        { ok: false, status: 409, json: { error: code, message: 'stale turn' } },
        'runner-1',
        'hub-1',
      );
      expect(http409.result.status).toBe(409);
      expect(http409.invalidateRunnerStatus).toBe(false);
      expect(http409.invalidateSnapshots).toBe(true);
    }

    const genMismatch = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'error', result: { code: 'host_generation_mismatch' } } },
      'runner-1',
      'hub-1',
    );
    expect(genMismatch.result.status).toBe(409);
    expect(genMismatch.invalidateRunnerStatus).toBe(true);
    expect(genMismatch.invalidateSnapshots).toBe(true);

    const indeterminate = translateLocalExecuteResponse(
      { ok: true, status: 200, json: { type: 'receipt', result: { status: 'indeterminate', client_cmd_id: 'cmd-i' } } },
      'runner-1',
      'hub-1',
      'cmd-i',
    );
    expect(indeterminate.result.status).toBe(200);
    expect(indeterminate.result.body).toMatchObject({
      ok: false,
      error: 'indeterminate',
      indeterminate: true,
    });
    expect(indeterminate.invalidateRunnerStatus).toBe(false);
  });
});
