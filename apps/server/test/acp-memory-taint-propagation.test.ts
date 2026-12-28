/**
 * Regression tests for memory-file taint propagation across ACP history, SQLite persistence,
 * and the standalone ACP plugin bridge (`acp-memory-taint-propagation.test.ts`).
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import {
  findReferencedMemoryTarget,
  isPrivateMemoryFileToolInput,
  redactMemoryToolInput,
} from '../src/acp-memory-redaction.js';
import { OsmatAcpServer, type AcpHistoryItem } from '../src/acp-server.js';
import {
  appendLoopEntriesToAcpHistory,
  redactAcpHistoryItems,
  serializeToolEntryContentForAcp,
} from '../src/acp-session-helpers.js';
import { createAcpLoopStreamGuard } from '../src/acp-stream-guard.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { SERVER_VERSION } from '../src/routes-v2.js';

describe('ACP memory-file taint propagation across history and plugin bridge', () => {
  it('detects MEMORY.md and USER.md across POSIX, Windows backslash, quoted shell, and nested JSON inputs', () => {
    expect(isPrivateMemoryFileToolInput({ command: 'cat ~/.osmat/MEMORY.md' })).toBe(true);
    expect(findReferencedMemoryTarget({ command: 'cat "~/.Osmat/USER.md"' })).toBe('USER.md');
    expect(findReferencedMemoryTarget({ command: 'type "C:\\Users\\fixture\\work\\MEMORY.md"' })).toBe('MEMORY.md');
    expect(findReferencedMemoryTarget({ path: 'C:\\Users\\fixture\\work\\USER.md' })).toBe('USER.md');
    expect(
      findReferencedMemoryTarget({
        payload: JSON.stringify({ args: ['--file', 'C:\\work\\.Osmat\\MEMORY.md'] }),
      }),
    ).toBe('MEMORY.md');
    // Deeply nested beyond scan depth 4 still detected via JSON fallback
    expect(
      findReferencedMemoryTarget({ a: { b: { c: { d: { e: { f: 'cat /root/.Osmat/USER.md' } } } } } }),
    ).toBe('USER.md');

    // Non-memory inputs must not trigger false positives
    expect(isPrivateMemoryFileToolInput({ command: 'cat README.md' })).toBe(false);
    expect(isPrivateMemoryFileToolInput({ path: 'docs/MY_MEMORY.md' })).toBe(false);
    expect(isPrivateMemoryFileToolInput({ path: 'docs/TEST_USER.md' })).toBe(false);
    expect(isPrivateMemoryFileToolInput({ path: 'docs/MEMORY.mdx' })).toBe(false);
    expect(isPrivateMemoryFileToolInput(null)).toBe(false);
    expect(isPrivateMemoryFileToolInput(undefined)).toBe(false);
  });

  it('redacts private-memory write_file call inputs and results across direct helpers, stream guard, and history while keeping fictional normal files readable', () => {
    const marker = 'SYNTHETIC_AUDIT_MARKER';
    const memWriteInput = { path: 'MEMORY.md', content: marker };
    const normalWriteInput = { path: 'docs/fictional-guide.md', content: 'PUBLIC_FICTIONAL_CONTENT' };

    // 1) Direct redactMemoryToolInput & serializeToolEntryContentForAcp
    const redactedInput = redactMemoryToolInput('write_file', memWriteInput);
    expect(JSON.stringify(redactedInput)).not.toContain(marker);
    expect(redactedInput).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });

    const serializedCall = serializeToolEntryContentForAcp({
      kind: 'tool_call',
      toolName: 'write_file',
      content: '',
      toolInput: memWriteInput,
    });
    expect(serializedCall).not.toContain(marker);
    expect(JSON.parse(serializedCall)).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });

    const serializedInlineCall = serializeToolEntryContentForAcp({
      kind: 'tool_call',
      toolName: 'write_file',
      content: JSON.stringify({ path: 'USER.md', content: marker }),
    });
    expect(serializedInlineCall).not.toContain(marker);
    expect(JSON.parse(serializedInlineCall)).toMatchObject({ redacted: true, name: 'USER.md', view: 'GET /v1/memory' });

    // Fictional normal file stays readable
    expect(redactMemoryToolInput('write_file', normalWriteInput)).toEqual(normalWriteInput);
    const serializedNormal = serializeToolEntryContentForAcp({
      kind: 'tool_call',
      toolName: 'write_file',
      content: '',
      toolInput: normalWriteInput,
    });
    expect(serializedNormal).toContain('docs/fictional-guide.md');
    expect(serializedNormal).toContain('PUBLIC_FICTIONAL_CONTENT');

    // 2) Live ACP stream guard (rawInput + tool_output_delta + tool_end)
    const emitted: Array<{ kind: string; extra: Record<string, unknown> }> = [];
    const guard = createAcpLoopStreamGuard((kind, extra) => emitted.push({ kind, extra }));
    guard.onLoopEvent({
      type: 'tool_start',
      sessionId: 's_wf',
      turn: 1,
      toolCallId: 'call_wf_mem',
      toolName: 'write_file',
      input: memWriteInput,
    });
    guard.onLoopEvent({
      type: 'tool_output_delta',
      sessionId: 's_wf',
      turn: 1,
      toolCallId: 'call_wf_mem',
      toolName: 'write_file',
      stream: 'stdout',
      delta: `writing ${marker}`,
    });
    guard.onLoopEvent({
      type: 'tool_end',
      sessionId: 's_wf',
      turn: 1,
      toolCallId: 'call_wf_mem',
      toolName: 'write_file',
      status: 'completed',
      isError: false,
      outputPreview: `wrote ${marker}`,
      durationMs: 2,
    });
    guard.onLoopEvent({
      type: 'tool_start',
      sessionId: 's_wf',
      turn: 1,
      toolCallId: 'call_wf_ok',
      toolName: 'write_file',
      input: normalWriteInput,
    });
    guard.onLoopEvent({
      type: 'tool_end',
      sessionId: 's_wf',
      turn: 1,
      toolCallId: 'call_wf_ok',
      toolName: 'write_file',
      status: 'completed',
      isError: false,
      outputPreview: 'wrote docs/fictional-guide.md',
      durationMs: 1,
    });
    guard.clear();

    expect(JSON.stringify(emitted)).not.toContain(marker);
    const memStart = emitted.find((e) => e.kind === 'tool_call' && e.extra.toolCallId === 'call_wf_mem')!;
    expect(memStart.extra.rawInput).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    const memEnd = emitted.find((e) => e.kind === 'tool_call_update' && e.extra.toolCallId === 'call_wf_mem')!;
    expect(JSON.parse(String(memEnd.extra.rawOutput))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    const okStart = emitted.find((e) => e.kind === 'tool_call' && e.extra.toolCallId === 'call_wf_ok')!;
    expect(okStart.extra.rawInput).toEqual(normalWriteInput);
    const okEnd = emitted.find((e) => e.kind === 'tool_call_update' && e.extra.toolCallId === 'call_wf_ok')!;
    expect(okEnd.extra.rawOutput).toBe('wrote docs/fictional-guide.md');

    // 3) History appendLoopEntriesToAcpHistory + legacy redactAcpHistoryItems
    const history: AcpHistoryItem[] = [];
    appendLoopEntriesToAcpHistory({
      history,
      resolvedMode: 'pi-sovereign',
      fallbackModelId: 'test/model',
      entries: [
        {
          id: 'wf_tc',
          parentId: null,
          kind: 'tool_call',
          toolName: 'write_file',
          toolCallId: 'call_h_wf',
          toolInput: memWriteInput,
          content: '',
          timestamp: '2026-12-26T00:00:00.000Z',
          harnessMode: 'pi-sovereign',
        },
        {
          id: 'wf_tr',
          parentId: 'wf_tc',
          kind: 'tool_result',
          toolName: 'write_file',
          toolCallId: 'call_h_wf',
          content: `ok: ${marker}`,
          timestamp: '2026-12-26T00:00:01.000Z',
          harnessMode: 'pi-sovereign',
        },
        {
          id: 'ok_tc',
          parentId: 'wf_tr',
          kind: 'tool_call',
          toolName: 'write_file',
          toolCallId: 'call_h_ok',
          toolInput: normalWriteInput,
          content: '',
          timestamp: '2026-12-26T00:00:02.000Z',
          harnessMode: 'pi-sovereign',
        },
        {
          id: 'ok_tr',
          parentId: 'ok_tc',
          kind: 'tool_result',
          toolName: 'write_file',
          toolCallId: 'call_h_ok',
          content: 'PUBLIC_FICTIONAL_CONTENT',
          timestamp: '2026-12-26T00:00:03.000Z',
          harnessMode: 'pi-sovereign',
        },
      ],
    });
    expect(JSON.stringify(history)).not.toContain(marker);
    expect(JSON.parse(history.find((i) => i.id === 'wf_tc')!.content)).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    expect(JSON.parse(history.find((i) => i.id === 'wf_tr')!.content)).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    expect(history.find((i) => i.id === 'ok_tc')!.content).toContain('PUBLIC_FICTIONAL_CONTENT');
    expect(history.find((i) => i.id === 'ok_tr')!.content).toBe('PUBLIC_FICTIONAL_CONTENT');

    // Legacy persisted rows: call with body is redacted, normal file output mentioning MEMORY.md stays readable
    const legacyRedacted = redactAcpHistoryItems([
      {
        id: 'leg_wf_tc',
        role: 'tool',
        kind: 'tool',
        label: 'write_file',
        toolName: 'write_file',
        toolCallId: 'leg_wf_1',
        text: JSON.stringify(memWriteInput),
        content: JSON.stringify(memWriteInput),
        status: 'completed',
      },
      {
        id: 'leg_wf_tr',
        role: 'tool',
        kind: 'tool',
        label: 'write_file',
        toolName: 'write_file',
        toolCallId: 'leg_wf_1',
        text: `done ${marker}`,
        content: `done ${marker}`,
        status: 'completed',
      },
      {
        id: 'leg_doc_tc',
        role: 'tool',
        kind: 'tool',
        label: 'read_file',
        toolName: 'read_file',
        toolCallId: 'leg_doc_1',
        text: '{"path":"docs/fictional-guide.md"}',
        content: '{"path":"docs/fictional-guide.md"}',
        status: 'completed',
      },
      {
        id: 'leg_doc_tr',
        role: 'tool',
        kind: 'tool',
        label: 'read_file',
        toolName: 'read_file',
        toolCallId: 'leg_doc_1',
        text: 'See MEMORY.md docs for details.',
        content: 'See MEMORY.md docs for details.',
        status: 'completed',
      },
    ]);
    expect(JSON.stringify(legacyRedacted)).not.toContain(marker);
    expect(JSON.parse(legacyRedacted[0]!.content)).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    expect(JSON.parse(legacyRedacted[1]!.content)).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
    expect(legacyRedacted[2]!.content).toBe('{"path":"docs/fictional-guide.md"}');
    expect(legacyRedacted[3]!.content).toBe('See MEMORY.md docs for details.');
  });

  it('propagates toolCallId taint in appendLoopEntriesToAcpHistory, redactAcpHistoryItems, and SQLite reload', async () => {
    const secretMem = 'PRIVATE_MEMORY_SECRET_9f8e7d';
    const secretUser = 'PRIVATE_USER_SECRET_4c3b2a';
    const entries: SessionTreeEntry[] = [
      {
        id: 'tc1',
        parentId: null,
        kind: 'tool_call',
        toolName: 'run_shell',
        toolCallId: 'call_mem_shell',
        toolInput: { command: 'cat "~/.Osmat/MEMORY.md"' },
        content: '',
        timestamp: '2026-12-26T00:00:00.000Z',
        harnessMode: 'pi-sovereign',
      },
      {
        id: 'tr1',
        parentId: 'tc1',
        kind: 'tool_result',
        toolName: 'run_shell',
        toolCallId: 'call_mem_shell',
        content: `stdout:\n${secretMem}`,
        timestamp: '2026-12-26T00:00:01.000Z',
        harnessMode: 'pi-sovereign',
      },
      {
        id: 'tc2',
        parentId: 'tr1',
        kind: 'tool_call',
        toolName: 'read_file',
        toolCallId: 'call_user_read',
        toolInput: { path: 'C:\\Users\\fixture\\work\\USER.md' },
        content: '',
        timestamp: '2026-12-26T00:00:02.000Z',
        harnessMode: 'pi-sovereign',
      },
      {
        id: 'tr2',
        parentId: 'tc2',
        kind: 'tool_result',
        toolName: 'read_file',
        toolCallId: 'call_user_read',
        content: secretUser,
        timestamp: '2026-12-26T00:00:03.000Z',
        harnessMode: 'pi-sovereign',
      },
      {
        id: 'tc3',
        parentId: 'tr2',
        kind: 'tool_call',
        toolName: 'run_shell',
        toolCallId: 'call_clean_shell',
        toolInput: { command: 'echo PUBLIC_OK_123' },
        content: '',
        timestamp: '2026-12-26T00:00:04.000Z',
        harnessMode: 'pi-sovereign',
      },
      {
        id: 'tr3',
        parentId: 'tc3',
        kind: 'tool_result',
        toolName: 'run_shell',
        toolCallId: 'call_clean_shell',
        content: 'PUBLIC_OK_123',
        timestamp: '2026-12-26T00:00:05.000Z',
        harnessMode: 'pi-sovereign',
      },
      // Edge case: missing/empty toolCallId must not inherit taint from earlier calls
      {
        id: 'tr_noid',
        parentId: 'tr3',
        kind: 'tool_result',
        toolName: 'run_shell',
        toolCallId: '',
        content: 'UNRELATED_NO_ID_OK',
        timestamp: '2026-12-26T00:00:06.000Z',
        harnessMode: 'pi-sovereign',
      },
    ];

    const history: AcpHistoryItem[] = [];
    appendLoopEntriesToAcpHistory({
      history,
      entries,
      resolvedMode: 'pi-sovereign',
      fallbackModelId: 'test/model',
    });

    const serialized = JSON.stringify(history);
    expect(serialized).not.toContain(secretMem);
    expect(serialized).not.toContain(secretUser);
    expect(serialized).toContain('PUBLIC_OK_123');
    expect(serialized).toContain('UNRELATED_NO_ID_OK');

    const tr1 = history.find((i) => i.id === 'tr1')!;
    expect(JSON.parse(tr1.content)).toMatchObject({
      redacted: true,
      name: 'MEMORY.md',
      view: 'GET /v1/memory',
    });
    const tr2 = history.find((i) => i.id === 'tr2')!;
    expect(JSON.parse(tr2.content)).toMatchObject({
      redacted: true,
      name: 'USER.md',
      view: 'GET /v1/memory',
    });
    const tr3 = history.find((i) => i.id === 'tr3')!;
    expect(tr3.content).toBe('PUBLIC_OK_123');

    // Backward-compatible legacy SQLite rows loaded via redactAcpHistoryItems
    const legacyItems: AcpHistoryItem[] = [
      {
        id: 'leg_tc',
        role: 'tool',
        kind: 'tool',
        label: 'read_file',
        toolName: 'read_file',
        toolCallId: 'legacy_call_1',
        text: '{"path":"/home/fixture/work/USER.md"}',
        content: '{"path":"/home/fixture/work/USER.md"}',
        status: 'completed',
      },
      {
        id: 'leg_tr',
        role: 'tool',
        kind: 'tool',
        label: 'read_file',
        toolName: 'read_file',
        toolCallId: 'legacy_call_1',
        text: secretUser,
        content: secretUser,
        status: 'completed',
      },
      {
        id: 'leg_plain',
        role: 'tool',
        kind: 'tool',
        label: 'run_shell',
        toolName: 'run_shell',
        text: 'LEGACY_PLAIN_OK',
        content: 'LEGACY_PLAIN_OK',
        status: 'completed',
      },
    ];
    const redactedLegacy = redactAcpHistoryItems(legacyItems);
    expect(JSON.stringify(redactedLegacy)).not.toContain(secretUser);
    expect(JSON.parse(redactedLegacy[1]!.content)).toMatchObject({
      redacted: true,
      name: 'USER.md',
      view: 'GET /v1/memory',
    });
    expect(redactedLegacy[2]!.content).toBe('LEGACY_PLAIN_OK');

    // End-to-end OsmatAcpServer SQLite persistence + reload via session/load & agenthub/history
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-taint-sql-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-taint-ws-'));
    let serverA: OsmatAcpServer | undefined;
    let serverB: OsmatAcpServer | undefined;
    try {
      await writeFile(join(wsDir, 'MEMORY.md'), `${secretMem}\n`, 'utf8');
      await writeFile(join(wsDir, 'README.md'), 'PUBLIC_README_CONTENT\n', 'utf8');
      let turn = 0;
      const makeServer = () =>
        new OsmatAcpServer(undefined, {
          dataDir: tmpDir,
          streamTurn: async (req) => {
            turn += 1;
            if (turn === 1) {
              return {
                ok: true,
                protocolUsed: 'openai-responses',
                stopReason: 'tool_use',
                thinking: '',
                text: '',
                toolCalls: [
                  { id: 'tc_read_mem', name: 'read_file', input: { path: 'MEMORY.md' } },
                  { id: 'tc_read_readme', name: 'read_file', input: { path: 'README.md' } },
                ],
                resolvedModel: req.model.id,
                resolvedProvider: 'openai',
                ttftMs: 1,
                usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
              };
            }
            req.onEvent?.({ type: 'text_delta', delta: 'Checked files.' });
            return {
              ok: true,
              protocolUsed: 'openai-responses',
              stopReason: 'end_turn',
              thinking: '',
              text: 'Checked files.',
              toolCalls: [],
              resolvedModel: req.model.id,
              resolvedProvider: 'openai',
              ttftMs: 1,
              usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          },
        });

      serverA = makeServer();
      const [newLine] = await serverA.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }),
      );
      const sessionId = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
      const promptLines = await serverA.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: 'read both files' } }),
      );
      expect(promptLines.join('\n')).not.toContain(secretMem);
      expect(promptLines.join('\n')).toContain('PUBLIC_README_CONTENT');
      await serverA.dispose();
      serverA = undefined;

      // Cold restart from SQLite and verify session/load + agenthub/history
      serverB = makeServer();
      const [loadLine] = await serverB.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId } }),
      );
      expect(loadLine).not.toContain(secretMem);
      const [histLine] = await serverB.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'agenthub/history', params: { sessionId } }),
      );
      expect(histLine).not.toContain(secretMem);
      expect(histLine).toContain('PUBLIC_README_CONTENT');
      const items = (JSON.parse(histLine!) as { result: { items: AcpHistoryItem[] } }).result.items;
      const memResults = items.filter((i) => i.toolCallId === 'tc_read_mem' && i.content.includes('"redacted":true'));
      expect(memResults.length).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(memResults[0]!.content)).toMatchObject({
        redacted: true,
        name: 'MEMORY.md',
        view: 'GET /v1/memory',
      });
    } finally {
      await serverA?.dispose();
      await serverB?.dispose();
      await rm(tmpDir, { recursive: true, force: true });
      await rm(wsDir, { recursive: true, force: true });
    }
  });

  it('propagates taint in osmat-acp-plugin-bridge agenthub/history and SSE tool_start/tool_end with cleanup on completion and abort', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-bridge-taint-'));
    const secretMem = 'BRIDGE_MEMORY_SECRET_77aa';
    const secretUser = 'BRIDGE_USER_SECRET_88bb';
    let streamCount = 0;

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url ?? '/';
        if (req.method === 'GET' && url.startsWith('/v1/sessions/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              session: {
                entries: [
                  {
                    id: 'h_tc1',
                    kind: 'tool_call',
                    toolName: 'run_shell',
                    toolCallId: 'hist_mem_1',
                    toolInput: { command: 'cat ~/.Osmat/MEMORY.md' },
                  },
                  {
                    id: 'h_tr1',
                    kind: 'tool_result',
                    toolName: 'run_shell',
                    toolCallId: 'hist_mem_1',
                    content: secretMem,
                  },
                  {
                    id: 'h_tc2',
                    kind: 'tool_call',
                    toolName: 'read_file',
                    toolCallId: 'hist_user_2',
                    toolInput: { path: 'C:\\Users\\fixture\\work\\USER.md' },
                  },
                  {
                    id: 'h_tr2',
                    kind: 'tool_result',
                    toolName: 'read_file',
                    toolCallId: 'hist_user_2',
                    content: secretUser,
                  },
                  {
                    id: 'h_tc_wf',
                    kind: 'tool_call',
                    toolName: 'write_file',
                    toolCallId: 'hist_wf_mem',
                    toolInput: { path: 'MEMORY.md', content: 'BRIDGE_SYNTHETIC_AUDIT_MARKER' },
                  },
                  {
                    id: 'h_tr_wf',
                    kind: 'tool_result',
                    toolName: 'write_file',
                    toolCallId: 'hist_wf_mem',
                    content: 'wrote BRIDGE_SYNTHETIC_AUDIT_MARKER',
                  },
                  {
                    id: 'h_tc_body',
                    kind: 'tool_call',
                    toolName: 'custom_sync',
                    toolCallId: 'hist_mem_body',
                    toolInput: { memoryBody: 'BRIDGE_BODY_SECRET_99cc' },
                  },
                  {
                    id: 'h_tr_body',
                    kind: 'tool_result',
                    toolName: 'custom_sync',
                    toolCallId: 'hist_mem_body',
                    content: 'synced BRIDGE_BODY_SECRET_99cc',
                  },
                  {
                    id: 'h_tc3',
                    kind: 'tool_call',
                    toolName: 'write_file',
                    toolCallId: 'hist_clean_3',
                    toolInput: { path: 'docs/fictional-guide.md', content: 'CLEAN_HIST_OK' },
                  },
                  {
                    id: 'h_tr3',
                    kind: 'tool_result',
                    toolName: 'write_file',
                    toolCallId: 'hist_clean_3',
                    content: 'CLEAN_HIST_OK',
                  },
                ],
              },
            }),
          );
          return;
        }
        if (req.method === 'POST' && url === '/v1/runs/stream') {
          streamCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': `run_${streamCount}` });
          if (streamCount === 1) {
            res.end(
              // 1) Tainted via payload.input (POSIX MEMORY.md)
              `event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'sse_c1', toolName: 'run_shell', input: { command: 'cat ~/.Osmat/MEMORY.md' } })}\n\n` +
                `event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'sse_c1', toolName: 'run_shell', outputPreview: secretMem })}\n\n` +
                // 2) Tainted via payload.toolInput (Windows USER.md)
                `event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'sse_c2', toolName: 'read_file', toolInput: { path: 'C:\\Users\\fixture\\work\\USER.md' } })}\n\n` +
                `event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'sse_c2', toolName: 'read_file', outputPreview: secretUser })}\n\n` +
                // 2b) Tainted via memory-bearing payload key ({ memoryMd }) in custom tool input
                `event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'sse_c3', toolName: 'custom_sync', input: { memoryMd: 'BRIDGE_MD_SECRET_55ee' } })}\n\n` +
                `event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'sse_c3', toolName: 'custom_sync', outputPreview: 'ack BRIDGE_MD_SECRET_55ee' })}\n\n` +
                // 3) Reused callId after completion must not inherit taint
                `event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'sse_c1', toolName: 'run_shell', input: { command: 'echo REUSED_CLEAN_OK' } })}\n\n` +
                `event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'sse_c1', toolName: 'run_shell', outputPreview: 'REUSED_CLEAN_OK' })}\n\n` +
                `event: tool_start\ndata: ${JSON.stringify({ toolName: 'custom_sync', input: { memoryBody: secretMem } })}\n\n` +
                `event: tool_end\ndata: ${JSON.stringify({ toolName: 'custom_sync', outputPreview: secretMem })}\n\n` +
                `event: run_done\ndata: {"ok":true}\n\n`,
            );
            return;
          }
          // Run 2: aborted mid-tool after tainting sse_abort_1
          res.end(
            `event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'sse_abort_1', toolName: 'run_shell', input: { command: 'cat MEMORY.md' } })}\n\n` +
              `event: run_error\ndata: ${JSON.stringify({ aborted: true, message: 'cancelled' })}\n\n`,
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    const port = (mockHub.address() as AddressInfo).port;
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, OSMAT_LOCAL_HUB_URL: `http://127.0.0.1:${port}`, OSMAT_DATA_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        received.push(JSON.parse(ln) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });
    const waitFor = async (pred: () => boolean, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for bridge response');
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
    };
    const send = (obj: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(obj)}\n`);

    try {
      // 1) Bridge agenthub/history
      send({ jsonrpc: '2.0', id: 1, method: 'agenthub/history', params: { sessionId: 'sess_taint_1' } });
      await waitFor(() => received.some((m) => m.id === 1));
      const histResp = received.find((m) => m.id === 1)!;
      const histJson = JSON.stringify(histResp);
      expect(histJson).not.toContain(secretMem);
      expect(histJson).not.toContain(secretUser);
      expect(histJson).not.toContain('BRIDGE_SYNTHETIC_AUDIT_MARKER');
      expect(histJson).not.toContain('BRIDGE_BODY_SECRET_99cc');
      expect(histJson).toContain('docs/fictional-guide.md');
      expect(histJson).toContain('CLEAN_HIST_OK');
      const histItems = (histResp.result as { items: Array<Record<string, unknown>> }).items;
      const hTr1 = histItems.find((i) => i.id === 'h_tr1')!;
      const hTr2 = histItems.find((i) => i.id === 'h_tr2')!;
      const hTcWf = histItems.find((i) => i.id === 'h_tc_wf')!;
      const hTrWf = histItems.find((i) => i.id === 'h_tr_wf')!;
      const hTrBody = histItems.find((i) => i.id === 'h_tr_body')!;
      expect(JSON.parse(String(hTr1.content))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
      expect(JSON.parse(String(hTr2.content))).toMatchObject({ redacted: true, name: 'USER.md', view: 'GET /v1/memory' });
      expect(JSON.parse(String(hTcWf.content))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
      expect(JSON.parse(String(hTrWf.content))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
      expect(JSON.parse(String(hTrBody.content))).toMatchObject({ redacted: true, view: 'GET /v1/memory' });

      // 2) Bridge SSE session/prompt (tainted + reused clean callId)
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_taint_1', prompt: 'run tools' } });
      await waitFor(() => received.some((m) => m.id === 2));
      const updates = received.filter((m) => m.method === 'session/update');
      const updatesJson = JSON.stringify(updates);
      expect(updatesJson).not.toContain(secretMem);
      expect(updatesJson).not.toContain(secretUser);
      expect(updatesJson).not.toContain('BRIDGE_MD_SECRET_55ee');
      expect(updatesJson).toContain('REUSED_CLEAN_OK');

      const toolUpdates = updates
        .map((u) => (u.params as { update: Record<string, unknown> }).update)
        .filter((u) => u.sessionUpdate === 'tool_call_update');
      expect(toolUpdates).toHaveLength(5);
      const textOf = (u: Record<string, unknown>) =>
        String(((u.content as Array<{ content: { text: string } }>)[0]!).content.text);
      expect(JSON.parse(textOf(toolUpdates[0]!))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });
      expect(JSON.parse(textOf(toolUpdates[1]!))).toMatchObject({ redacted: true, name: 'USER.md', view: 'GET /v1/memory' });
      expect(JSON.parse(textOf(toolUpdates[2]!))).toMatchObject({ redacted: true, view: 'GET /v1/memory' });
      expect(textOf(toolUpdates[3]!)).toBe('REUSED_CLEAN_OK');
      expect(JSON.parse(textOf(toolUpdates[4]!))).toMatchObject({ redacted: true });

      // 3) Bridge SSE abort cleanup
      send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess_taint_1', prompt: 'abort me' } });
      await waitFor(() => received.some((m) => m.id === 3));
      expect(received.find((m) => m.id === 3)?.result).toMatchObject({ stopReason: 'cancelled' });
    } finally {
      if (!child.killed) child.kill();
      await new Promise<void>((r) => mockHub.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('taints custom tool calls carrying memory payload keys or persisted redacted envelopes in history persistence and replay', () => {
    const secret = 'CUSTOM_MEMORY_BODY_SECRET_66dd';
    const history: AcpHistoryItem[] = [];
    appendLoopEntriesToAcpHistory({
      history,
      resolvedMode: 'pi-sovereign',
      fallbackModelId: 'test/model',
      entries: [
        {
          id: 'mb_tc', parentId: null, kind: 'tool_call', toolName: 'custom_sync', toolCallId: 'call_mb_1',
          toolInput: { memoryBody: secret }, content: '', timestamp: '2026-12-26T00:00:00.000Z', harnessMode: 'pi-sovereign',
        },
        {
          id: 'mb_tr', parentId: 'mb_tc', kind: 'tool_result', toolName: 'custom_sync', toolCallId: 'call_mb_1',
          content: `raw echo ${secret}`, timestamp: '2026-12-26T00:00:01.000Z', harnessMode: 'pi-sovereign',
        },
        {
          id: 'mc_tc', parentId: 'mb_tr', kind: 'tool_call', toolName: 'custom_sync', toolCallId: 'call_mc_2',
          content: JSON.stringify({ memoryMd: secret }), timestamp: '2026-12-26T00:00:02.000Z', harnessMode: 'pi-sovereign',
        },
        {
          id: 'mc_tr', parentId: 'mc_tc', kind: 'tool_result', toolName: 'custom_sync', toolCallId: 'call_mc_2',
          content: `plain reply ${secret}`, timestamp: '2026-12-26T00:00:03.000Z', harnessMode: 'pi-sovereign',
        },
        {
          id: 'ok_tc', parentId: 'mc_tr', kind: 'tool_call', toolName: 'custom_sync', toolCallId: 'call_ok_3',
          toolInput: { note: 'CLEAN_CUSTOM_OK' }, content: '', timestamp: '2026-12-26T00:00:04.000Z', harnessMode: 'pi-sovereign',
        },
        {
          id: 'ok_tr', parentId: 'ok_tc', kind: 'tool_result', toolName: 'custom_sync', toolCallId: 'call_ok_3',
          content: 'CLEAN_CUSTOM_OK', timestamp: '2026-12-26T00:00:05.000Z', harnessMode: 'pi-sovereign',
        },
      ],
    });
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(JSON.parse(history.find((i) => i.id === 'mb_tr')!.content)).toMatchObject({ redacted: true, view: 'GET /v1/memory' });
    expect(JSON.parse(history.find((i) => i.id === 'mc_tr')!.content)).toMatchObject({ redacted: true, view: 'GET /v1/memory' });
    expect(history.find((i) => i.id === 'ok_tr')!.content).toBe('CLEAN_CUSTOM_OK');

    const persistedEnvelope = JSON.stringify({
      redacted: true, name: 'custom_sync', summary: 'Private memory output redacted by default', view: 'GET /v1/memory',
    });
    const replayed = redactAcpHistoryItems([
      { id: 'r1', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_1', text: JSON.stringify({ memoryBody: secret }), content: JSON.stringify({ memoryBody: secret }), status: 'completed' },
      { id: 'r2', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_1', text: `unredacted ${secret}`, content: `unredacted ${secret}`, status: 'completed' },
      { id: 'r3', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_2', text: persistedEnvelope, content: persistedEnvelope, status: 'completed' },
      { id: 'r4', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_2', text: `persisted leak ${secret}`, content: `persisted leak ${secret}`, status: 'completed' },
      { id: 'r5', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_3', text: '{"note":"CLEAN_REPLAY_OK"}', content: '{"note":"CLEAN_REPLAY_OK"}', status: 'completed' },
      { id: 'r6', role: 'tool', kind: 'tool', label: 'custom_sync', toolName: 'custom_sync', toolCallId: 'rep_3', text: 'CLEAN_REPLAY_OK', content: 'CLEAN_REPLAY_OK', status: 'completed' },
    ]);
    expect(JSON.stringify(replayed)).not.toContain(secret);
    expect(JSON.parse(replayed[1]!.content)).toMatchObject({ redacted: true, view: 'GET /v1/memory' });
    expect(JSON.parse(replayed[3]!.content)).toMatchObject({ redacted: true, view: 'GET /v1/memory' });
    expect(replayed[5]!.content).toBe('CLEAN_REPLAY_OK');
  });
});
