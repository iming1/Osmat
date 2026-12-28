/**
 * Web client sync tests for Assistant Personas (`productSseClient`, `productAndroidBridge`, `productSessionTree`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings } from '../src/state/productSseClient';
import { buildAndroidConfigUpdatePayload, mapAndroidRecordToSession } from '../src/state/productAndroidBridge';
import { applyLocalSessionPatch } from '../src/state/productSessionTree';

describe('Web assistantPersonas settings & Android bridge sync', () => {
  it('normalizes assistantPersonas in product settings and mirrors them in Android config payload', () => {
    expect(DEFAULT_PRODUCT_SETTINGS.assistantPersonas).toEqual([]);

    const normalized = normalizeProductSettings({
      assistantPersonas: [
        {
          id: 'p_1',
          name: 'Architect',
          description: 'Designs clean systems',
          systemInstruction: 'Think in interfaces first.',
          modelId: 'gpt-4o',
          effort: 'high',
          generationParams: { temperature: 0.3 },
          order: 0,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    });
    expect(normalized.assistantPersonas).toHaveLength(1);
    expect(normalized.assistantPersonas![0]!.name).toBe('Architect');

    const payload = buildAndroidConfigUpdatePayload({ assistantPersonas: normalized.assistantPersonas }, normalized);
    expect(payload.assistantPersonas).toHaveLength(1);
    expect((payload.assistantPersonas as Array<{ id: string }>)[0]!.id).toBe('p_1');
  });

  it('preserves assistantId and assistantInstruction in Android overlay mapping and local session patches', () => {
    const mapped = mapAndroidRecordToSession(
      { id: 'sess_1', title: 'Test', createdAt: 1000, updatedAt: 2000, messages: [] },
      { sess_1: { assistantId: 'p_1', assistantInstruction: 'Think in interfaces first.' } },
    );
    expect(mapped.assistantId).toBe('p_1');
    expect(mapped.assistantInstruction).toBe('Think in interfaces first.');

    const patched = applyLocalSessionPatch(mapped, { assistantId: 'p_2', assistantInstruction: 'New instruction' });
    expect(patched.assistantId).toBe('p_2');
    expect(patched.assistantInstruction).toBe('New instruction');
  });
});
