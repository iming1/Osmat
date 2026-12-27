/**
 * Regression test for ACP `usage_update.used` context window occupancy (`lastTurnUsage`)
 * vs cumulative multi-turn `totalUsage`.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ACP usage_update lastTurnUsage context occupancy', () => {
  it('emits lastTurnUsage as usage_update.used while preserving cumulative session totals in usage', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'osmat-acp-last-turn-'));
    tempDirs.push(workspace);
    let turn = 0;

    const acp = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'http://127.0.0.1:3425', liveApiKey: 'sk-test' },
      {
        dataDir: null,
        streamTurn: async (req) => {
          turn += 1;
          if (turn === 1) {
            return {
              ok: true,
              protocolUsed: 'anthropic-messages',
              stopReason: 'tool_use',
              text: '',
              thinking: '',
              toolCalls: [{ id: 'tc-1', name: 'todo_write', input: { todos: [{ id: '1', content: 'Check usage', status: 'in_progress' }] } }],
              resolvedModel: req.model.id,
              resolvedProvider: 'anthropic',
              ttftMs: 5,
              usage: {
                inputTokens: 1200,
                outputTokens: 300,
                cacheReadTokens: 800,
                cacheWriteTokens: 200,
                totalInputTokens: 2200,
              },
            };
          }
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'end_turn',
            text: 'Done checking usage.',
            thinking: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'anthropic',
            ttftMs: 4,
            usage: {
              inputTokens: 400,
              outputTokens: 150,
              cacheReadTokens: 2300,
              cacheWriteTokens: 0,
              totalInputTokens: 2700,
            },
          };
        },
      },
    );

    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workspace } }),
    );
    const sid = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;

    const frames = (
      await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'Run multi-turn task' } }),
      )
    ).map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(turn).toBe(2);
    const usageFrame = frames.find(
      (f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update',
    );
    expect(usageFrame).toBeDefined();

    const params = usageFrame!.params as {
      used: number;
      size: number;
      usage: {
        inputTokens: number;
        totalInputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        totalTokens: number;
      };
    };

    // Context occupancy `used` reflects last turn only: 2700 totalInput + 150 output = 2850
    // (NOT cumulative multi-turn total: (2200 + 300) + (2700 + 150) = 5350)
    expect(params.used).toBe(2850);
    expect(params.size).toBeGreaterThan(0);

    // Cumulative breakdown remains intact for billing/telemetry consumers
    expect(params.usage.inputTokens).toBe(1600);
    expect(params.usage.outputTokens).toBe(450);
    expect(params.usage.cacheReadTokens).toBe(3100);
    expect(params.usage.cacheWriteTokens).toBe(200);
    expect(params.usage.totalInputTokens).toBe(4900);
    expect(params.usage.totalTokens).toBe(5350);
  });
});
