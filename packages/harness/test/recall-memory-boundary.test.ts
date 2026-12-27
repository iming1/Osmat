import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { recallSession } from '../src/agent-context.js';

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
});
