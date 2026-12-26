import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireTurnRequest } from '@osmat/protocol';
import { expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

it('finishes the run before predicting and returns the suggestion only for the source session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'osmat-prompt-suggestion-'));
  const prediction = Promise.withResolvers<string>();
  const calls: WireTurnRequest[] = [];
  const server = createOsmatServer({
    port: 0, dataDir: join(dir, 'data'), workspaceDir: dir, skipAdbProbe: true, autoStartRunner: false,
    streamTurnOverride: async req => {
      calls.push(req);
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
        text: req.sessionId.endsWith(':prompt-suggestion') ? await prediction.promise : '草稿写好了。',
        thinking: 'private reasoning', toolCalls: [], resolvedModel: req.model.id, resolvedProvider: req.model.provider,
        ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  });
  try {
    const { url } = await server.start(0, '127.0.0.1');
    const response = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'predict-1', sessionId: 'source', modelId: 'anthropic/claude-opus-4-6',
        prompt: '写一份草稿', maxTurns: 1, suggestNextPrompt: true,
      }),
    });
    expect(await response.text()).toContain('event: run_done');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      endpointBase: calls[0]!.endpointBase, model: calls[0]!.model, tools: [],
      messages: [{ role: 'user', content: JSON.stringify({ user: '写一份草稿', assistant: '草稿写好了。' }) }],
    });
    const path = `${url}/v1/runs/predict-1/prompt-suggestion`;
    const wrong = await fetch(`${path}?sessionId=other`);
    expect(await wrong.json()).toEqual({ suggestion: null });
    prediction.resolve('把草稿缩短一点。');
    const correct = await fetch(`${path}?sessionId=source`);
    expect(correct.headers.get('cache-control')).toBe('no-store');
    const reply = await correct.json();
    expect(reply).toEqual({ suggestion: { sourceEntryId: expect.any(String), text: '把草稿缩短一点。' } });
    const saved = await fetch(`${url}/v1/sessions/source`).then(res => res.json());
    expect(saved.session.entries.at(-1)).toMatchObject({ id: reply.suggestion.sourceEntryId, content: '草稿写好了。' });
    expect(JSON.stringify(saved)).not.toContain('把草稿缩短一点。');
  } finally {
    prediction.resolve('NONE');
    await server.shutdown();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
