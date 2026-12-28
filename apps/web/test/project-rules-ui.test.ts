import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectRulesSummary } from '@osmat/protocol';
import { ComposerRulesPopoverContent } from '../src/components/ComposerRulesPopover';
import { RulesHubTab } from '../src/components/RulesHubTab';
import type { OsmatProductStore } from '../src/types/product';

function makeStore(summary: ProjectRulesSummary): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/tmp/demo-workspace',
    gatewayBaseUrl: 'http://127.0.0.1:4390',
    rulesSummary: summary,
    refreshRules: vi.fn(async () => undefined),
    createRule: vi.fn(async () => ({ ok: true })),
    patchRule: vi.fn(async () => ({ ok: true })),
    deleteRule: vi.fn(async () => ({ ok: true })),
    openContextSidebar: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

const TRUNCATED_SUMMARY: ProjectRulesSummary = {
  rules: [
    {
      id: 'global:style.md',
      name: 'style.md',
      scope: 'global',
      relativePath: '~/.Osmat/rules/style.md',
      enabled: true,
      charCount: 1200,
      content: '# Global Style\nKeep diffs minimal.',
      updatedAt: '2026-12-26T00:00:00.000Z',
    },
    {
      id: 'workspace-root:AGENTS.md',
      name: 'AGENTS.md',
      scope: 'workspace-root',
      relativePath: 'AGENTS.md',
      enabled: true,
      charCount: 24500,
      content: '# Repo Agents\nLarge instruction file.',
      updatedAt: '2026-12-26T00:00:00.000Z',
    },
    {
      id: 'workspace:api.md',
      name: 'api.md',
      scope: 'workspace',
      relativePath: '.Osmat/rules/api.md',
      enabled: false,
      charCount: 420,
      content: '# API Rules\nReturn structured errors.',
      updatedAt: '2026-12-26T00:00:00.000Z',
    },
  ],
  enabledCount: 2,
  totalCount: 3,
  totalChars: 25740,
  maxChars: 24000,
  truncated: true,
  omittedHeadings: ['## Middle Security Checklist'],
};

describe('RulesHubTab and ComposerRulesPopoverContent SSR', () => {
  it('renders active counts, 24,000-char budget, truncation warning, and rule switches in RulesHubTab (zh & en)', () => {
    const store = makeStore(TRUNCATED_SUMMARY);
    const zhHtml = renderToStaticMarkup(createElement(RulesHubTab, { store, isEn: false }));
    expect(zhHtml).toContain('已启用 2/3');
    expect(zhHtml).toContain('25,740 / 24,000');
    expect(zhHtml).toContain('data-rules-truncated="true"');
    expect(zhHtml).toContain('## Middle Security Checklist');
    expect(zhHtml).toContain('AGENTS.md');
    expect(zhHtml).toContain('.Osmat/rules/api.md');
    expect(zhHtml).toContain('role="switch"');

    const enHtml = renderToStaticMarkup(createElement(RulesHubTab, { store, isEn: true }));
    expect(enHtml).toContain('2/3 active');
    expect(enHtml).toContain('smart-truncated');
    expect(enHtml).toContain('New Rule');
  });

  it('renders quick-toggle rows, truncation alert, and hub jump button in ComposerRulesPopoverContent', () => {
    const store = makeStore(TRUNCATED_SUMMARY);
    const zhHtml = renderToStaticMarkup(
      createElement(ComposerRulesPopoverContent, {
        store,
        isEn: false,
        onBack: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(zhHtml).toContain('项目规则');
    expect(zhHtml).toContain('25,740 / 24,000');
    expect(zhHtml).toContain('data-composer-rules-truncated="true"');
    expect(zhHtml).toContain('data-rule-toggle="workspace-root:AGENTS.md"');
    expect(zhHtml).toContain('data-rule-toggle="workspace:api.md"');
    expect(zhHtml).toContain('data-open-rules-hub="true"');

    const enHtml = renderToStaticMarkup(
      createElement(ComposerRulesPopoverContent, {
        store,
        isEn: true,
        onBack: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(enHtml).toContain('Project Rules');
    expect(enHtml).toContain('Truncated over 24,000 chars');
    expect(enHtml).toContain('Manage Rules in Hub');
  });
});
