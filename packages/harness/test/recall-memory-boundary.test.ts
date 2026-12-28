import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry, WireConversationMessage } from '@osmat/protocol';
import { prepareCheckpoint, recallSession } from '../src/agent-context.js';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  toolName?: string,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-23T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    kind,
    content,
    ...(toolName ? { toolName } : {}),
  };
}

describe('recallSession private memory boundary', () => {
  it('excludes memory_manage tool_result entries and variants while keeping normal recall matches', () => {
    const canary = 'OSMAT_PRIVATE_MEMORY_CANARY_9821';
    const entries: SessionTreeEntry[] = [
      makeEntry('e1', null, 'user', `Investigate ${canary} task context`),
      makeEntry('e2', 'e1', 'assistant', `Checking ${canary} across workspace files`),
      makeEntry('e3', 'e2', 'tool_result', `{"ok":true,"path":"notes.txt","content":"match ${canary}"}`, 'read_file'),
      makeEntry('e4', 'e3', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"secret ${canary}"}`, 'memory_manage'),
      makeEntry('e5', 'e4', 'tool_result', `{"ok":true,"target":"USER.md","content":"secret ${canary}"}`, 'extra__memory_manage'),
      makeEntry('e6', 'e5', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"secret ${canary}"}`, 'memory_manage__read'),
      makeEntry('e7', 'e6', 'tool_result', `{"ok":true,"target":"USER.md","content":"secret ${canary}"}`, ' EXTRA__MEMORY_MANAGE__WRITE '),
      makeEntry('e8', 'e7', 'tool_result', `[{"id":"e1","text":"${canary}"}]`, 'context_checkpoint'),
    ];

    const matches = recallSession(entries, 'e8', canary);

    expect(matches.map((m) => m.id)).toEqual(['e3', 'e2', 'e1']);
    expect(matches.map((m) => m.role)).toEqual(['tool_result', 'assistant', 'user']);
    expect(matches.find((m) => m.tool?.toLowerCase().includes('memory_manage'))).toBeUndefined();
    expect(matches.find((m) => m.tool === 'context_checkpoint')).toBeUndefined();
  });

  it('returns zero matches when canary exists only in memory_manage tool results', () => {
    const privateOnlyCanary = 'OSMAT_MEMORY_ONLY_SECRET_4419';
    const entries: SessionTreeEntry[] = [
      makeEntry('e1', null, 'user', 'Read my private preferences'),
      makeEntry('e2', 'e1', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"${privateOnlyCanary}"}`, 'memory_manage'),
      makeEntry('e3', 'e2', 'tool_result', `{"ok":true,"target":"USER.md","content":"${privateOnlyCanary}"}`, 'extra__memory_manage'),
      makeEntry('e4', 'e3', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"${privateOnlyCanary}"}`, 'memory_manage__search'),
    ];

    expect(recallSession(entries, 'e4', privateOnlyCanary)).toEqual([]);
  });

  it('excludes memoryTainted codemode results, entry-level tainted results, and tainted toolCallId pairs while preserving normal recall', () => {
    const canary = 'OSMAT_TAINTED_CANARY_7731';
    const entries: SessionTreeEntry[] = [
      makeEntry('u1', null, 'user', 'Check workspace config and private notes'),
      makeEntry('r_ok', 'u1', 'tool_result', `{"ok":true,"path":"src/config.ts","content":"normal ${canary}"}`, 'read_file'),
      makeEntry(
        'r_cm_tainted',
        'r_ok',
        'tool_result',
        JSON.stringify({
          ok: true,
          engine: 'preview-async-fn',
          memoryTainted: true,
          memoryTargets: ['USER.md'],
          finalOutput: `codemode secret ${canary}`,
        }),
        'codemode',
      ),
      makeEntry(
        'r_cm_targets',
        'r_cm_tainted',
        'tool_result',
        JSON.stringify({
          ok: true,
          memoryTargets: ['MEMORY.md'],
          finalOutput: `targets-only secret ${canary}`,
        }),
        'codemode',
      ),
      {
        ...makeEntry('r_entry_flag', 'r_cm_targets', 'tool_result', `entry-level tainted ${canary}`, 'custom_tool'),
        memoryTainted: true,
      } as SessionTreeEntry,
      {
        ...makeEntry('tc_shell', 'r_entry_flag', 'tool_call', '', 'exec_shell'),
        toolCallId: 'call_shell_user_md',
        toolInput: { command: 'cat ~/.osmat/USER.md' },
      },
      {
        ...makeEntry('r_shell', 'tc_shell', 'tool_result', `exitCode=0\nstdout:\nshell secret ${canary}`, 'exec_shell'),
        toolCallId: 'call_shell_user_md',
      },
      {
        ...makeEntry('a_read', 'r_shell', 'assistant', 'Reading file'),
        toolCalls: [
          {
            id: 'call_read_memory_md',
            name: 'read_file',
            input: { path: '/workspace/MEMORY.md' },
            inputJson: '{"path":"/workspace/MEMORY.md"}',
          },
        ],
      },
      {
        ...makeEntry('r_read_mem', 'a_read', 'tool_result', `assistant toolCall secret ${canary}`, 'read_file'),
        toolCallId: 'call_read_memory_md',
      },
    ];

    const matches = recallSession(entries, 'r_read_mem', canary);
    expect(matches.map((m) => m.id)).toEqual(['r_ok']);
    expect(matches[0]?.text).toContain(`normal ${canary}`);
  });

  it('excludes /v1/memory payload keys and paired memory-bearing tool calls from recallSession while preserving clean tools', () => {
    const canary = 'OSMAT_V1_MEMORY_CANARY_5512';
    const entries: SessionTreeEntry[] = [
      makeEntry('u1', null, 'user', 'Inspect workspace status and memory endpoints'),
      makeEntry('r_clean_doc', 'u1', 'tool_result', `{"ok":true,"path":"docs/guide.md","content":"See MEMORY.md guide ${canary}"}`, 'read_file'),
      makeEntry('r_clean_bare', 'r_clean_doc', 'tool_result', `{"ok":true,"target":"user","note":"non-memory ${canary}"}`, 'custom_status'),
      makeEntry('r_shell_mem', 'r_clean_bare', 'tool_result', `exitCode=0\nstdout:\n{"ok":true,"memoryMd":"secret ${canary}","userMd":""}`, 'exec_shell'),
      makeEntry('r_mcp_entries', 'r_shell_mem', 'tool_result', JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ userEntries: [`secret ${canary}`] }) }] }), 'mcp__local__fetch'),
      makeEntry('r_cm_memories', 'r_mcp_entries', 'tool_result', JSON.stringify({ ok: true, memories: [{ memoryName: 'MEMORY.md', memoryBody: `secret ${canary}` }] }), 'codemode'),
      makeEntry('r_bare_target', 'r_cm_memories', 'tool_result', `exitCode=0\nstdout:\n{"target":"user","entries":["secret ${canary}"]}`, 'exec_shell'),
      {
        ...makeEntry('tc_body', 'r_bare_target', 'tool_call', '', 'custom_sync'),
        toolCallId: 'call_body_1',
        toolInput: { memoryBody: `input ${canary}` },
      },
      {
        ...makeEntry('r_body', 'tc_body', 'tool_result', `echoed ${canary}`, 'custom_sync'),
        toolCallId: 'call_body_1',
      },
      {
        ...makeEntry('a_json', 'r_body', 'assistant', 'Syncing'),
        toolCalls: [
          {
            id: 'call_json_2',
            name: 'custom_sync',
            input: {},
            inputJson: JSON.stringify({ memoryEntries: [`json ${canary}`] }),
          },
        ],
      },
      {
        ...makeEntry('r_json', 'a_json', 'tool_result', `json paired ${canary}`, 'custom_sync'),
        toolCallId: 'call_json_2',
      },
    ];

    const matches = recallSession(entries, 'r_json', canary);
    expect(matches.map((m) => m.id)).toEqual(['r_clean_bare', 'r_clean_doc']);
  });

  it('omits /v1/memory payloads from prepareCheckpoint summaries and folds failed private memory results safely', () => {
    const secret = 'OSMAT_CKPT_MEMORY_SECRET_8842';
    const cleanOutput = 'CLEAN_VERIFY_STATUS_OK';
    const longCleanFail = `CLEAN_FAIL_HEAD ${'x'.repeat(450)} CLEAN_FAIL_TAIL`;
    const entries: SessionTreeEntry[] = [
      makeEntry('u1', null, 'user', 'Run diagnostics'),
      {
        ...makeEntry('tc_shell_mem', 'u1', 'tool_call', '', 'exec_shell'),
        toolCallId: 'c_shell_mem',
        toolInput: { command: 'curl -s http://127.0.0.1:4390/v1/memory' },
      },
      {
        ...makeEntry('tr_shell_mem', 'tc_shell_mem', 'tool_result', `exitCode=0\nstdout:\n{"ok":true,"memoryMd":"${secret}","userMd":""}`, 'exec_shell'),
        toolCallId: 'c_shell_mem',
      },
      {
        ...makeEntry('tc_custom_fail', 'tr_shell_mem', 'tool_call', '', 'custom_sync'),
        toolCallId: 'c_custom_fail',
        toolInput: { memoryBody: secret },
      },
      {
        ...makeEntry('tr_custom_fail', 'tc_custom_fail', 'tool_result', `failed writing ${secret} ${'y'.repeat(300)}`, 'custom_sync'),
        toolCallId: 'c_custom_fail',
        isError: true,
        toolStatus: 'failed',
      },
      {
        ...makeEntry('tc_clean_shell', 'tr_custom_fail', 'tool_call', '', 'exec_shell'),
        toolCallId: 'c_clean_shell',
        toolInput: { command: 'git status -s' },
      },
      {
        ...makeEntry('tr_clean_shell', 'tc_clean_shell', 'tool_result', `exitCode=0\nstdout:\n${cleanOutput}`, 'exec_shell'),
        toolCallId: 'c_clean_shell',
      },
      {
        ...makeEntry('tr_clean_fail', 'tr_clean_shell', 'tool_result', longCleanFail, 'read_file'),
        toolCallId: 'c_clean_fail',
        isError: true,
        toolStatus: 'failed',
      },
      makeEntry('a1', 'tr_clean_fail', 'assistant', 'Diagnostics complete.'),
      makeEntry('u2', 'a1', 'user', 'Continue to next step'),
      makeEntry('a2', 'u2', 'assistant', 'Proceeding.'),
    ];

    const messages: WireConversationMessage[] = [
      { role: 'user', content: 'Run diagnostics' },
      { role: 'assistant', content: 'Diagnostics complete.' },
      { role: 'user', content: 'Continue to next step' },
      { role: 'assistant', content: 'Proceeding.' },
    ];

    const foldedOverflow = prepareCheckpoint({
      request: {
        trigger: 'overflow-recovery',
        summary: 'Fold verbose outputs on overflow',
        goal: 'Keep diagnostics clean',
        keepRecentTurns: 2,
        forceFoldAllToolResults: true,
      },
      entries,
      leaf: 'a2',
      messages,
      system: ['You are Osmat.'],
      protocol: 'openai-responses',
      currentPromptId: 'u2',
      currentPrompt: 'Continue to next step',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    const foldPayload = JSON.stringify(foldedOverflow);
    expect(foldPayload).not.toContain(secret);
    expect(foldedOverflow.edits.find((e) => e.targetEntryId === 'tr_custom_fail')?.foldedSummary).toBe(
      '[Folded failed private memory tool_result: body omitted]',
    );
    expect(foldedOverflow.edits.find((e) => e.targetEntryId === 'tr_clean_fail')?.foldedSummary).toContain(
      'CLEAN_FAIL_HEAD',
    );

    const compacted = prepareCheckpoint({
      request: {
        trigger: 'manual',
        summary: 'Compact session',
        goal: 'Keep diagnostics clean',
        keepRecentTurns: 1,
      },
      entries,
      leaf: 'a2',
      messages,
      system: ['You are Osmat.'],
      protocol: 'openai-responses',
      currentPromptId: 'u2',
      currentPrompt: 'Continue to next step',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    const compactedPayload = JSON.stringify(compacted);
    expect(compactedPayload).not.toContain(secret);
    expect(compactedPayload).toContain(cleanOutput);
  });
});
