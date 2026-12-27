import { describe, expect, it } from 'vitest';
import { cleanAttachmentTitle, codexDisplayItem, firstPromptTitle } from '../src/lib/codexTranscript';
import { dedupeAdjacentReplayUserItems, foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { sanitizeSessionTitle } from '../src/lib/agenthubSessionTree';

function wrapInlineAttachment(name: string, body: string, path = '[local_path_redacted]', eol = '\n'): string {
  const normalized = eol === '\n' ? body : body.replace(/\r?\n/g, eol);
  return `[附件 ${name} (${path})]:${eol}\`\`\`${eol}${normalized}${eol}\`\`\``;
}

describe('codexTranscript fence-aware inline attachment scanner', () => {
  it('strips a Markdown attachment containing language-tagged fenced code blocks', () => {
    const md = [
      '# Architecture',
      '',
      '```ts',
      'export const answer = 42;',
      '```',
      '',
      'Trailing private note after code block.',
    ].join('\n');
    const text = `${wrapInlineAttachment('design.md', md)}\n\n请总结这份设计文档`;

    const display = codexDisplayItem({ id: 'u1', kind: 'user', text });
    expect(display.text).toBe('[附件: design.md]\n请总结这份设计文档');
    expect(cleanAttachmentTitle(text)).toBe('请总结这份设计文档');
    expect(firstPromptTitle(text)).toBe('总结这份设计文档');
  });

  it('handles bare triple-backtick inner fences without leaking trailing content', () => {
    const md = [
      'Before fence',
      '',
      '```',
      'plain code line',
      '```',
      '',
      'After fence',
    ].join('\n');
    const text = `${wrapInlineAttachment('notes.md', md, '/tmp/run/attachments/notes.md')}\n\n检查这段说明`;

    expect(codexDisplayItem({ id: 'u2', kind: 'user', text }).text).toBe('[附件: notes.md]\n检查这段说明');
    expect(firstPromptTitle(text)).toBe('检查这段说明');
  });

  it('handles 4-backtick fences and tilde fences containing inner triple-backtick blocks', () => {
    const fourBackticks = [
      '````markdown',
      '```ts',
      'const nested = true;',
      '```',
      '',
      'Still inside 4-backtick fence',
      '````',
      '',
      'Secret after 4-backtick fence',
    ].join('\n');
    const tilde = [
      '~~~md',
      '```bash',
      'echo hello',
      '```',
      '',
      'Still inside tilde fence',
      '~~~',
      '',
      'Secret after tilde fence',
    ].join('\n');

    const textA = `${wrapInlineAttachment('nested.md', fourBackticks)}\n\n审阅嵌套文档`;
    const textB = `${wrapInlineAttachment('tilde.md', tilde)}\n\n审阅波浪线文档`;

    expect(codexDisplayItem({ id: 'u3', kind: 'user', text: textA }).text).toBe('[附件: nested.md]\n审阅嵌套文档');
    expect(codexDisplayItem({ id: 'u4', kind: 'user', text: textB }).text).toBe('[附件: tilde.md]\n审阅波浪线文档');
  });

  it('strips multiple consecutive fenced attachments and preserves user prompt code blocks', () => {
    const first = wrapInlineAttachment('a.md', '```js\nconsole.log(1);\n```\n\nfirst tail');
    const second = wrapInlineAttachment('b.md', '~~~py\nprint(2)\n~~~\n\nsecond tail', 'C:\\work\\attachments\\b.md');
    const prompt = '对比两份文件并保留下方代码\n\n```ts\nconst keepMe = 1;\n```';
    const text = `${first}\n\n${second}\n\n${prompt}`;

    const display = codexDisplayItem({ id: 'u5', kind: 'user', text });
    expect(display.text).toBe(`[附件: a.md] [附件: b.md]\n${prompt}`);
    expect(firstPromptTitle(text)).toBe('对比两份文件并保留下方代码');
  });

  it('handles CRLF line endings and attachment-only messages at end of string', () => {
    const md = 'Intro\r\n\r\n```json\r\n{"ok":true}\r\n```\r\n\r\nFooter';
    const withPrompt = `${wrapInlineAttachment('win.md', md, '[local_path_redacted]', '\r\n')}\r\n\r\n检查配置`;
    const onlyAttachment = wrapInlineAttachment('only.md', md, '[local_path_redacted]', '\r\n');

    expect(codexDisplayItem({ id: 'u6', kind: 'user', text: withPrompt }).text).toBe('[附件: win.md]\n检查配置');
    expect(codexDisplayItem({ id: 'u7', kind: 'user', text: onlyAttachment }).text).toBe('[附件: only.md]');
    expect(firstPromptTitle(onlyAttachment)).toBe('');
  });

  it('closes attachments with unclosed inner fences via fallback while keeping truncated attachments unparsed', () => {
    const unclosedBacktick = `${wrapInlineAttachment('broken.md', '```ts\nconst broken = 1;')}\n\n修复语法`;
    const unclosedTilde = `${wrapInlineAttachment('broken-tilde.md', '~~~sh\necho hi')}\n\n修复脚本`;
    const truncated = '[附件 report.md ([local_path_redacted])]:\n```\n```ts\nconst cut = 1;';

    expect(codexDisplayItem({ id: 'u8', kind: 'user', text: unclosedBacktick }).text).toBe('[附件: broken.md]\n修复语法');
    expect(codexDisplayItem({ id: 'u9', kind: 'user', text: unclosedTilde }).text).toBe('[附件: broken-tilde.md]\n修复脚本');
    expect(codexDisplayItem({ id: 'u10', kind: 'user', text: truncated }).text).toBe(truncated);
    expect(firstPromptTitle(truncated)).toBe('');
    expect(sanitizeSessionTitle(truncated, 'fallback')).toBe('fallback');
  });

  it('preserves manual user examples without redacted or attachments path markers', () => {
    const manual = '[附件 example.txt (example)]:\n```\n```ts\nconst sample = 1;\n```\n```\n\n保留手动示例';
    expect(codexDisplayItem({ id: 'u11', kind: 'user', text: manual }).text).toBe(manual);
  });

  it('deduplicates replayed user messages with fenced attachments during Codex takeover', () => {
    const md = '# Spec\n\n```ts\nexport type Id = string;\n```\n\ninternal details';
    const wrapped = `${wrapInlineAttachment('spec.md', md)}\n\n按文档实现接口`;
    const snapshotText = '[附件: spec.md]\n按文档实现接口';

    const deduped = dedupeAdjacentReplayUserItems([
      { id: 'snap-1', kind: 'user', text: snapshotText },
      { id: 'replay-1', kind: 'user', turnId: 'turn-1', text: wrapped },
    ]);
    expect(deduped).toHaveLength(1);
    expect(codexDisplayItem(deduped[0]!).text).toBe(snapshotText);

    const folded = foldRemoteEvents(
      [
        {
          cursor: 1,
          runner_id: 'pc',
          payload: {
            type: 'event',
            event: {
              kind: 'history/snapshot',
              hub_session_id: 'hub',
              raw: {
                params: {
                  items: [{ role: 'user', kind: 'message', id: 'snap-1', turnId: 'turn-1', text: snapshotText }],
                },
              },
            },
          },
        },
        {
          cursor: 2,
          runner_id: 'pc',
          payload: {
            type: 'event',
            event: {
              kind: 'item/completed',
              hub_session_id: 'hub',
              raw: {
                params: {
                  turnId: 'turn-1',
                  item: { type: 'userMessage', id: 'replay-1', text: wrapped },
                },
              },
            },
          },
        },
      ],
      'hub',
    );
    const userItems = folded.items.filter(item => item.kind === 'user');
    expect(userItems).toHaveLength(1);
    expect(codexDisplayItem(userItems[0]!).text).toBe(snapshotText);
  });
});
