/**
 * Osmat — Behavioral regressions for unified thinking/signature/toolCall token estimation,
 * protocol-aware compaction cut metering, and legacy under-stamped session recovery.
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { canCommitStagedCompaction, prepareCheckpoint } from '../src/agent-context.js';
import { findAssistantCutEntryId, messagesFromProjection } from '../src/agent-loop-helpers.js';
import {
  estimateEntryPayloadTokens,
  estimateEntryTokens,
  estimateTranscriptTokens,
  findFirstKeptEntryId,
} from '../src/index.js';

function makeGeminiSignedTurns(turnCount: number, legacyTokenEstimate?: number): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  let parentId: string | null = null;
  for (let i = 1; i <= turnCount; i += 1) {
    const uid = `u${i}`;
    const aid = `a${i}`;
    const tid = `t${i}`;
    const userEntry: SessionTreeEntry = {
      id: uid,
      parentId,
      timestamp: `2026-12-26T00:0${i}:00Z`,
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: `Turn ${i}: inspect workspace`,
    };
    const assistantEntry: SessionTreeEntry = {
      id: aid,
      parentId: uid,
      timestamp: `2026-12-26T00:0${i}:01Z`,
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: '',
      thinkingBlocks: [
        {
          type: 'thinking',
          thinking: 'T'.repeat(4000),
          thoughtSignature: 'S'.repeat(28000),
        },
      ],
      toolCalls: [
        {
          id: `c${i}`,
          name: 'read_file',
          inputJson: '{"path":"src/index.ts"}',
          input: { path: 'src/index.ts' },
          thoughtSignature: 'G'.repeat(120),
        },
      ],
    };
    const toolEntry: SessionTreeEntry = {
      id: tid,
      parentId: aid,
      timestamp: `2026-12-26T00:0${i}:02Z`,
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolCallId: `c${i}`,
      toolName: 'read_file',
      content: `Result ${i}`,
    };
    entries.push(
      { ...userEntry, tokenEstimate: legacyTokenEstimate ?? estimateEntryTokens(userEntry) },
      { ...assistantEntry, tokenEstimate: legacyTokenEstimate ?? estimateEntryTokens(assistantEntry) },
      { ...toolEntry, tokenEstimate: legacyTokenEstimate ?? estimateEntryTokens(toolEntry) },
    );
    parentId = tid;
  }
  return entries;
}

describe('unified thinking and tool token estimation', () => {
  it('prices Anthropic redacted_thinking, signed thinking, Gemini thoughtSignature, and toolCalls within 5% of wire metering', () => {
    const anthropicRedacted: SessionTreeEntry = {
      id: 'a-anth-redacted',
      parentId: 'u1',
      timestamp: '2026-12-26T00:00:01Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: '',
      thinkingBlocks: [{ type: 'redacted_thinking', data: 'R'.repeat(24000) }],
      toolCalls: [
        {
          id: 'tc-1',
          name: 'write_file',
          inputJson: JSON.stringify({ path: 'src/app.ts', content: 'A'.repeat(8000) }),
          input: { path: 'src/app.ts', content: 'A'.repeat(8000) },
        },
      ],
    };
    const anthWire = estimateTranscriptTokens([], messagesFromProjection([anthropicRedacted], false), 'anthropic-messages');
    const anthEst = estimateEntryTokens(anthropicRedacted);
    expect(anthEst).toBeGreaterThan(7900);
    expect(Math.abs(anthEst - anthWire) / anthWire).toBeLessThan(0.05);
    expect(estimateEntryPayloadTokens(anthropicRedacted, 'anthropic-messages')).toBe(anthEst);

    const anthropicSigned: SessionTreeEntry = {
      id: 'a-anth-signed',
      parentId: 'u1',
      timestamp: '2026-12-26T00:00:02Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'Done.',
      thinking: 'X'.repeat(4000),
      thinkingBlocks: [{ type: 'thinking', thinking: 'X'.repeat(4000), signature: 'sig'.repeat(1000) }],
    };
    const anthSignedWire = estimateTranscriptTokens([], messagesFromProjection([anthropicSigned], false), 'anthropic-messages');
    expect(Math.abs(estimateEntryTokens(anthropicSigned) - anthSignedWire) / anthSignedWire).toBeLessThan(0.05);

    const legacyAnthropic: SessionTreeEntry = {
      id: 'a-anth-legacy',
      parentId: 'u1',
      timestamp: '2026-12-26T00:00:03Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'Done.',
      thinking: 'P'.repeat(2000),
      thinkingSignature: 'Q'.repeat(4000),
      redactedThinking: 'Z'.repeat(6000),
    };
    const legacyWire = estimateTranscriptTokens([], messagesFromProjection([legacyAnthropic], false), 'anthropic-messages');
    expect(Math.abs(estimateEntryTokens(legacyAnthropic) - legacyWire) / legacyWire).toBeLessThan(0.05);

    const geminiSigned: SessionTreeEntry = {
      id: 'a-gem-signed',
      parentId: 'u1',
      timestamp: '2026-12-26T00:00:04Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: '',
      thinkingBlocks: [{ type: 'thinking', thinking: 'T'.repeat(4000), thoughtSignature: 'S'.repeat(28000) }],
      toolCalls: [
        {
          id: 'tc-g1',
          name: 'read_file',
          inputJson: '',
          input: { path: 'README.md', notes: 'N'.repeat(400) },
          thoughtSignature: 'G'.repeat(800),
        },
      ],
    };
    const gemWire = estimateTranscriptTokens([], messagesFromProjection([geminiSigned], false), 'gemini-generate-content');
    const gemEst = estimateEntryTokens(geminiSigned);
    expect(gemEst).toBeGreaterThan(8000);
    expect(Math.abs(gemEst - gemWire) / gemWire).toBeLessThan(0.05);
    expect(estimateEntryPayloadTokens(geminiSigned, 'gemini-generate-content')).toBe(gemEst);

    // Explicit non-negative tokenEstimate (including 0 on context_edit) is preserved in estimateEntryTokens.
    expect(estimateEntryTokens({ ...geminiSigned, tokenEstimate: 12 })).toBe(12);
    expect(estimateEntryTokens({ ...geminiSigned, kind: 'context_edit', tokenEstimate: 0 })).toBe(0);
  });

  it('trims older turns and satisfies canCommitStagedCompaction on 4-turn 32k Gemini sessions (stamped and legacy)', () => {
    for (const mode of ['stamped', 'legacy'] as const) {
      const entries = makeGeminiSignedTurns(4, mode === 'legacy' ? 12 : undefined);
      const messages = messagesFromProjection(entries, false);
      const tokensBeforeWire = estimateTranscriptTokens(['sys'], messages, 'gemini-generate-content');
      expect(tokensBeforeWire).toBeGreaterThan(32000);

      expect(findFirstKeptEntryId(entries, 4, 4000, undefined, 'gemini-generate-content')).toBe('u4');
      expect(findAssistantCutEntryId(entries, 4, 4000, undefined, 'gemini-generate-content')).toBe('a4');

      const staged = prepareCheckpoint({
        request: { trigger: 'threshold', summary: 'Compact older Gemini turns', goal: 'Inspect workspace', keepRecentTurns: 4 },
        entries,
        leaf: 't4',
        messages,
        system: ['sys'],
        protocol: 'gemini-generate-content',
        currentPromptId: 'u4',
        currentPrompt: 'Turn 4: inspect workspace',
        keepRecentTokens: 4000,
        readFiles: new Set(),
        modifiedFiles: [],
        todos: [],
        constraints: [],
      });

      expect(staged.compaction.firstKeptEntryId).toBe('u4');
      expect(staged.compaction.tokensBefore).toBeGreaterThan(32000);
      expect(staged.compaction.tokensAfter).toBeLessThan(10000);
      expect(canCommitStagedCompaction(staged)).toBe(true);
    }
  });

  it('does not over-count Anthropic or Gemini signatures when protocol switches to openai-completions', () => {
    const geminiStamped = makeGeminiSignedTurns(4);
    const anthropicStamped: SessionTreeEntry[] = [];
    let parentId: string | null = null;
    for (let i = 1; i <= 4; i += 1) {
      const uid = `au${i}`;
      const aid = `aa${i}`;
      const u: SessionTreeEntry = {
        id: uid,
        parentId,
        timestamp: `2026-12-26T00:1${i}:00Z`,
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: `User ${i}`,
      };
      const a: SessionTreeEntry = {
        id: aid,
        parentId: uid,
        timestamp: `2026-12-26T00:1${i}:01Z`,
        kind: 'assistant',
        harnessMode: 'pi-sovereign',
        content: `Answer ${i}`,
        thinkingBlocks: [{ type: 'redacted_thinking', data: 'R'.repeat(24000) }],
      };
      anthropicStamped.push(
        { ...u, tokenEstimate: estimateEntryTokens(u) },
        { ...a, tokenEstimate: estimateEntryTokens(a) },
      );
      parentId = aid;
    }

    // On Gemini / Anthropic, 4000-token budget trims down to the latest turn.
    expect(findFirstKeptEntryId(geminiStamped, 4, 4000, undefined, 'gemini-generate-content')).toBe('u4');
    expect(findFirstKeptEntryId(anthropicStamped, 4, 4000, undefined, 'anthropic-messages')).toBe('au4');

    // After switching to openai-completions, signatures and redacted blocks are not transmitted on the wire,
    // so cut selection keeps all 4 lightweight turns instead of over-trimming.
    expect(estimateEntryPayloadTokens(geminiStamped[1]!, 'openai-completions')).toBeLessThan(100);
    expect(estimateEntryPayloadTokens(anthropicStamped[1]!, 'openai-completions')).toBeLessThan(50);
    expect(findFirstKeptEntryId(geminiStamped, 4, 4000, undefined, 'openai-completions')).toBe('u1');
    expect(findFirstKeptEntryId(anthropicStamped, 4, 4000, undefined, 'openai-completions')).toBe('au1');
    expect(findAssistantCutEntryId(geminiStamped, 4, 4000, undefined, 'openai-completions')).toBeNull();
  });

  it('preserves explicit tokenEstimate stubs on entries without thinking or tool payloads', () => {
    const stubEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'a', tokenEstimate: 1500 },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-26T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'b', tokenEstimate: 1500 },
      { id: 'u2', parentId: 'a1', timestamp: '2026-12-26T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'c', tokenEstimate: 1500 },
      { id: 'a2', parentId: 'u2', timestamp: '2026-12-26T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'd', tokenEstimate: 1500 },
    ];
    expect(findFirstKeptEntryId(stubEntries, 4, 2000, undefined, 'openai-completions')).toBe('u2');
  });
});
