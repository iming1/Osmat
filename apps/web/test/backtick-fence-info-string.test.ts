/**
 * Osmat — Regression tests for CommonMark 4.5 backtick fence info-string guard.
 * Verifies that line-start multi-backtick inline code does not hijack block splitting,
 * fenced code parsing, Find-in-Chat indexing, `<details>` closure, or streaming cache
 * settlement, while preserving tilde fences (`~~~`) with backticks in info strings.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubThinkingAccordion } from '../src/components/AgentHubThinkingAccordion';
import {
  splitMarkdownBlocks,
  splitMarkdownBlocksWithSettleOffset,
} from '../src/components/MarkdownExtras';
import { MarkdownView } from '../src/components/MarkdownView';
import {
  parseFencedCodeBlock,
  visitMarkdownHighlightSegments,
} from '../src/components/markdownInlineParser';
import {
  EMPTY_STREAMING_CACHE,
  stepStreamingMarkdownCache,
} from '../src/components/markdownStreamingCache';

function collectHighlightSegments(md: string): string[] {
  const segments: string[] = [];
  visitMarkdownHighlightSegments(md, (seg) => segments.push(seg));
  return segments;
}

describe('CommonMark backtick fence info-string guard', () => {
  it('renders line-start triple-backtick inline code as paragraphs in MarkdownView and AgentHubThinkingAccordion', () => {
    const md = [
      '```const x = 1``` 是行内代码示例。',
      '',
      '第二段正常正文。',
      '',
      '第三段包含 **加粗**。',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(3);

    const viewHtml = renderToStaticMarkup(createElement(MarkdownView, { content: md, isStreaming: false }));
    expect(viewHtml).not.toContain('<pre');
    expect(viewHtml).toContain('<code class="md-inline-code">const x = 1</code>');
    expect(viewHtml).toContain('第二段正常正文。');
    expect(viewHtml).toContain('<strong>加粗</strong>');

    const thinkingHtml = renderToStaticMarkup(
      createElement(AgentHubThinkingAccordion, { text: md, defaultOpen: true }),
    );
    expect(thinkingHtml).not.toContain('<pre');
    expect(thinkingHtml).toContain('<code class="md-inline-code">const x = 1</code>');
    expect(thinkingHtml).toContain('第二段正常正文。');
    expect(thinkingHtml).toContain('<strong>加粗</strong>');
  });

  it('keeps 4-backtick escaped fence inline code searchable in Find-in-Chat and rendered inline', () => {
    const md = '```` ```ts ```` 用于展示三反引号标记。';

    expect(parseFencedCodeBlock(md)).toBeNull();

    const segments = collectHighlightSegments(md);
    expect(segments).not.toEqual(['']);
    expect(segments.join('')).toContain('```ts');
    expect(segments.join('')).toContain('用于展示三反引号标记。');

    const html = renderToStaticMarkup(
      createElement(MarkdownView, { content: md, findQuery: '三反引号', isStreaming: false }),
    );
    expect(html).not.toContain('<pre');
    expect(html).toContain('<code class="md-inline-code">```ts</code>');
    expect(html).toContain('<mark class="chat-find-mark">三反引号</mark>');
  });

  it('closes <details> cleanly after line-start multi-backtick inline code', () => {
    const md = [
      '<details open>',
      '<summary>示例</summary>',
      '',
      '```inlineTag``` 在折叠块内部。',
      '</details>',
      '',
      '折叠块之后的外部段落。',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toBe('折叠块之后的外部段落。');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md, isStreaming: false }));
    const closeIdx = html.indexOf('</details>');
    const outsideIdx = html.indexOf('折叠块之后的外部段落。');
    expect(closeIdx).toBeGreaterThan(-1);
    expect(outsideIdx).toBeGreaterThan(closeIdx);
  });

  it('rejects indented (spaces/tabs) line-start backtick inline code as fences', () => {
    const spaced = '  ```alpha()``` 空格缩进行内代码。\n\n后续段落 A。';
    const tabbed = '\t```beta()``` 制表符缩进行内代码。\n\n后续段落 B。';

    expect(splitMarkdownBlocks(spaced)).toHaveLength(2);
    expect(splitMarkdownBlocks(tabbed)).toHaveLength(2);
  });

  it('settles streaming blocks after line-start inline code and defers safely when LaTeX delimiters coexist', () => {
    const paragraphs = [
      '```const seed = 0``` 首段行内代码。',
      ...Array.from({ length: 39 }, (_, idx) => `第 ${idx + 2} 段常规流式正文内容。`),
    ];

    let cache = EMPTY_STREAMING_CACHE;
    let built = '';
    for (let i = 0; i < paragraphs.length; i += 1) {
      built += (i === 0 ? '' : '\n\n') + paragraphs[i]!;
      const step = stepStreamingMarkdownCache(cache, built);
      cache = step.nextCache;
      expect(step.blocks).toEqual(splitMarkdownBlocks(built));
    }
    expect(cache.settledBlocks.length).toBeGreaterThanOrEqual(39);

    // Coexistence with vendored normalizeLatexDelimiters (`\(` / `\[`) defers settlement safely
    const latexDoc = [
      '```inlineCode()``` 与公式共存。',
      '',
      '这里有行内公式 \\(x + 1\\) 以及后续段落。',
      '',
      '末尾段落。',
    ].join('\n');
    const latexStep = stepStreamingMarkdownCache(EMPTY_STREAMING_CACHE, latexDoc);
    expect(latexStep.nextCache.settledBlocks).toHaveLength(0);
    expect(latexStep.blocks).toEqual(splitMarkdownBlocks(latexDoc));

    // Unclosed `\[` after line-start triple-backtick inline code must still block settlement past `\[`
    const unclosedMathDoc = [
      '```codeSpan``` 开头段落。',
      '',
      '\\[ x + y',
      '',
      '后续未闭合公式段落。',
    ].join('\n');
    const unclosedSplit = splitMarkdownBlocksWithSettleOffset(unclosedMathDoc);
    expect(unclosedSplit.settledOffset).toBeLessThanOrEqual(unclosedMathDoc.indexOf('\\['));
  });

  it('preserves CommonMark tilde fences (~~~) with backticks in info strings and strict closing fences', () => {
    const md = [
      '~~~ `backticks` ts',
      'const value = 42;',
      '```not-a-closing-fence',
      '~~~',
      '',
      '围栏后的正文段落。',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(2);

    const parsed = parseFencedCodeBlock(blocks[0]!);
    expect(parsed).not.toBeNull();
    expect(parsed?.lang).toBe('`backticks` ts');
    expect(parsed?.code).toBe('const value = 42;\n```not-a-closing-fence');
    expect(parsed?.isValidClosingFence).toBe(true);

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md, isStreaming: false }));
    expect(html).toContain('<pre');
    expect(html).toContain('const value = 42;');
    expect(html).toContain('围栏后的正文段落。');

    const segments = collectHighlightSegments(md);
    expect(segments.join('\n')).toContain('const value = 42;');
    expect(segments.join('\n')).toContain('围栏后的正文段落。');

    const step = stepStreamingMarkdownCache(EMPTY_STREAMING_CACHE, md);
    expect(step.nextCache.settledBlocks).toHaveLength(1);
    expect(step.blocks).toEqual(blocks);
  });
});
