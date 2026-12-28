import { describe, expect, it } from 'vitest';
import { evaluateKibitzerMemoryNudge } from '../src/index.js';

describe('@osmat/plugins Kibitzer memory grammar & immutability gate', () => {
  it('blocks attempts to mutate human-authored agreement rules (AGENTS.md / CLAUDE.md)', () => {
    const res = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：端口 4390 为本地控制面默认监听地址。',
      mutatesHumanRule: true,
    });
    expect(res.accepted).toBe(false);
    expect(res.rejectionReason).toBe('human_agreement_mutation_blocked');
    expect(res.humanRuleImmutable).toBe(true);
    expect(res.promptCachePreserved).toBe(true);
  });

  it('rejects memory snapshots exceeding the 200-line cap while allowing <= 200 lines', () => {
    const overCap = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：SQLite WAL 检查点间隔为 60 秒。',
      injectedLinesCount: 201,
    });
    expect(overCap.accepted).toBe(false);
    expect(overCap.rejectionReason).toBe('exceeds_200_line_cap');
    expect(overCap.within200LineCap).toBe(false);
    expect(overCap.injectedLinesCount).toBe(201);

    const exactCap = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：SQLite WAL 检查点间隔为 60 秒。',
      injectedLinesCount: 199,
    });
    expect(exactCap.accepted).toBe(true);
    expect(exactCap.within200LineCap).toBe(true);
    expect(exactCap.injectedLinesCount).toBe(199);

    const combinedOverCap = evaluateKibitzerMemoryNudge({
      nudgeText: Array.from({ length: 50 }, (_, i) => `事实记录 ${i}`).join('\n'),
      injectedLinesCount: 180,
    });
    expect(combinedOverCap.accepted).toBe(false);
    expect(combinedOverCap.rejectionReason).toBe('exceeds_200_line_cap');
    expect(combinedOverCap.within200LineCap).toBe(false);
    expect(combinedOverCap.injectedLinesCount).toBe(180);

    const multilineNudge = Array.from({ length: 205 }, (_, i) => `事实记录 ${i}`).join('\n');
    expect(evaluateKibitzerMemoryNudge({ nudgeText: multilineNudge }).accepted).toBe(false);
  });

  it('rejects empty or whitespace-only nudgeText with empty_nudge_text', () => {
    for (const emptyText of ['', '   ', '\n\t  \r\n']) {
      const res = evaluateKibitzerMemoryNudge({ nudgeText: emptyText });
      expect(res.accepted).toBe(false);
      expect(res.rejectionReason).toBe('empty_nudge_text');
      expect(res.within200LineCap).toBe(true);
      expect(res.humanRuleImmutable).toBe(true);
    }
  });

  it('rejects second-person address (EN + ZH) and emits a declarative rewrittenSuggestion', () => {
    const zh = evaluateKibitzerMemoryNudge({
      nudgeText: '请你修改你的本地配置文件并重启开发服务',
    });
    expect(zh.accepted).toBe(false);
    expect(zh.rejectionReason).toBe('second_person_address_detected');
    expect(zh.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: zh.rewrittenSuggestion! }).accepted).toBe(true);

    const en = evaluateKibitzerMemoryNudge({
      nudgeText: 'You should inspect your port bindings on localhost:4390.',
    });
    expect(en.accepted).toBe(false);
    expect(en.rejectionReason).toBe('second_person_address_detected');
    expect(en.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: en.rewrittenSuggestion! }).accepted).toBe(true);

    const contractions = [
      { text: "You're running tests on port 4390.", expectedFragment: 'prior sessions are' },
      { text: "You've verified the build output.", expectedFragment: 'prior sessions have' },
      { text: "You'll see WAL checkpoints every 60s.", expectedFragment: 'prior sessions will' },
      { text: "You'd check the logs yourself.", expectedFragment: 'prior sessions would' },
    ];
    for (const sample of contractions) {
      const res = evaluateKibitzerMemoryNudge({ nudgeText: sample.text });
      expect(res.accepted).toBe(false);
      expect(res.rejectionReason).toBe('second_person_address_detected');
      expect(res.rewrittenSuggestion).toContain(sample.expectedFragment);
      expect(res.rewrittenSuggestion).not.toMatch(/prior sessions'[a-z]+/i);
      expect(evaluateKibitzerMemoryNudge({ nudgeText: res.rewrittenSuggestion! }).accepted).toBe(true);
    }

    const zhDirectives = [
      '你应该先运行类型检查',
      '你可以查看本地日志目录',
      '你不能覆盖生产环境数据库',
      '你别修改只读配置文件',
      '你最好先备份当前配置',
    ];
    for (const directive of zhDirectives) {
      const res = evaluateKibitzerMemoryNudge({ nudgeText: directive });
      expect(res.accepted).toBe(false);
      expect(res.rejectionReason).toBe('second_person_address_detected');
      expect(res.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
      expect(evaluateKibitzerMemoryNudge({ nudgeText: res.rewrittenSuggestion! }).accepted).toBe(true);
    }
  });

  it('rejects imperative commands (EN + ZH) and emits a safe declarative suggestion', () => {
    const zhImp = evaluateKibitzerMemoryNudge({
      nudgeText: '严禁直接覆盖生产环境 SQLite 数据库文件',
    });
    expect(zhImp.accepted).toBe(false);
    expect(zhImp.rejectionReason).toBe('imperative_command_detected');
    expect(zhImp.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: zhImp.rewrittenSuggestion! }).accepted).toBe(true);

    const enImp = evaluateKibitzerMemoryNudge({
      nudgeText: 'Never execute destructive migrations without a backup.',
    });
    expect(enImp.accepted).toBe(false);
    expect(enImp.rejectionReason).toBe('imperative_command_detected');
    expect(enImp.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: enImp.rewrittenSuggestion! }).accepted).toBe(true);

    expect(evaluateKibitzerMemoryNudge({ nudgeText: '第一行正常。\n- 严禁修改任何配置' }).accepted).toBe(false);
  });

  it('produces self-validating declarative rewrites for 你需要, 切勿, mid-sentence 必须, multiline bullets, and punctuation-only inputs', () => {
    const samples = [
      { text: '你需要先跑测试，切勿跳过构建', reason: 'second_person_address_detected' },
      { text: '记录：请先检查配置，必须确认端口', reason: 'imperative_command_detected' },
      { text: '第一行正常。\n- 严禁修改任何配置\n2. 切勿跳过校验\n* 务必检查日志\n• 立即执行构建', reason: 'imperative_command_detected' },
    ] as const;

    for (const sample of samples) {
      const first = evaluateKibitzerMemoryNudge({ nudgeText: sample.text });
      expect(first.accepted).toBe(false);
      expect(first.rejectionReason).toBe(sample.reason);
      expect(first.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
      expect(evaluateKibitzerMemoryNudge({ nudgeText: first.rewrittenSuggestion! }).accepted).toBe(true);
    }

    for (const emptyAfterStrip of ['你需要', '你需要，', '请你。']) {
      const res = evaluateKibitzerMemoryNudge({ nudgeText: emptyAfterStrip });
      expect(res.accepted).toBe(false);
      expect(res.rewrittenSuggestion).toBe('历史笔记记录：过往会话观察到的客观工程事实。');
      expect(evaluateKibitzerMemoryNudge({ nudgeText: res.rewrittenSuggestion! }).accepted).toBe(true);
    }
  });

  it('accepts neutral third-person declarative notes with cache-pinned commit SHA', () => {
    const defaultPin = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：上次构建在 Windows 11 Node 22 下耗时 1.4 秒，零警告。',
    });
    expect(defaultPin).toEqual({
      accepted: true,
      pinnedCommitSha: 'git:9c4e2a1f',
      promptCachePreserved: true,
      injectedLinesCount: 120,
      within200LineCap: true,
      humanRuleImmutable: true,
    });

    const customPin = evaluateKibitzerMemoryNudge({
      nudgeText: 'Prior session note: port 4390 serves SSE events with Last-Event-ID replay.',
      pinnedCommitSha: 'git:7ab31d02',
      injectedLinesCount: 84,
    });
    expect(customPin.accepted).toBe(true);
    expect(customPin.pinnedCommitSha).toBe('git:7ab31d02');
    expect(customPin.promptCachePreserved).toBe(true);
    expect(customPin.injectedLinesCount).toBe(84);
  });

  it('counts line breaks consistently across text sources', () => {
    for (const separator of ['\r\n', '\r', '\u2028', '\u2029']) {
      const result = evaluateKibitzerMemoryNudge({ nudgeText: `first${separator}second`, injectedLinesCount: 199 });
      expect(result.rejectionReason).toBe('exceeds_200_line_cap');
    }
  });

  it('enforces combined 200-line cap when injectedLinesCount is omitted or invalid', () => {
    const omittedAtLimit = evaluateKibitzerMemoryNudge({
      nudgeText: Array.from({ length: 80 }, (_, i) => `事实记录 ${i}`).join('\n'),
    });
    expect(omittedAtLimit.accepted).toBe(true);
    expect(omittedAtLimit.within200LineCap).toBe(true);
    expect(omittedAtLimit.injectedLinesCount).toBe(120);

    const omittedOverLimit = evaluateKibitzerMemoryNudge({
      nudgeText: Array.from({ length: 81 }, (_, i) => `事实记录 ${i}`).join('\n'),
    });
    expect(omittedOverLimit.accepted).toBe(false);
    expect(omittedOverLimit.rejectionReason).toBe('exceeds_200_line_cap');
    expect(omittedOverLimit.within200LineCap).toBe(false);
    expect(omittedOverLimit.injectedLinesCount).toBe(120);

    for (const badCount of [-1, 0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      const res = evaluateKibitzerMemoryNudge({
        nudgeText: '历史笔记记录：端口 4390 监听本地回环。',
        injectedLinesCount: badCount,
      });
      expect(res.accepted).toBe(false);
      expect(res.rejectionReason).toBe('exceeds_200_line_cap');
      expect(res.within200LineCap).toBe(false);
      expect(Number.isFinite(res.injectedLinesCount)).toBe(true);
    }
  });

  it('blocks curly apostrophes, multi-space EN imperatives, ZH colons, 请-prefixed imperatives, and emits self-validating rewrites', () => {
    const cases = [
      { text: 'Don’t skip typecheck before build.', reason: 'imperative_command_detected' },
      { text: 'Do  not drop WAL checkpoints.', reason: 'imperative_command_detected' },
      { text: 'Run  command npm test after edits.', reason: 'imperative_command_detected' },
      { text: '提示：必须先运行类型检查', reason: 'imperative_command_detected' },
      { text: 'note: 必须先运行类型检查', reason: 'imperative_command_detected' },
      { text: '请务必在发布前检查日志', reason: 'imperative_command_detected' },
      { text: '请切勿直接修改生产库', reason: 'imperative_command_detected' },
      { text: '请必须保留只读边界', reason: 'imperative_command_detected' },
      { text: '请严禁绕过鉴权', reason: 'imperative_command_detected' },
      { text: 'You do  not skip tests.', reason: 'second_person_address_detected' },
      { text: '你请你必须检查日志', reason: 'second_person_address_detected' },
    ] as const;

    for (const sample of cases) {
      const res = evaluateKibitzerMemoryNudge({ nudgeText: sample.text });
      expect(res.accepted).toBe(false);
      expect(res.rejectionReason).toBe(sample.reason);
      expect(res.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
      expect(evaluateKibitzerMemoryNudge({ nudgeText: res.rewrittenSuggestion! }).accepted).toBe(true);
    }
  });
});
