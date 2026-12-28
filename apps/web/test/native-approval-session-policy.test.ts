import { describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NON_SESSION_BYPASSABLE_APPROVAL_CODES } from '@osmat/harness';
import { I18nProvider, type Locale } from '../src/i18n/messages';
import { ComposerApprovalBanner } from '../src/components/ComposerAuxiliaryBars';
import { supportsSessionApproval } from '../src/state/nativeApprovalStore';
import type { PendingRuntimeApproval } from '../src/types/product';

function makeApproval(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'apr_policy_1',
    approvalId: 'apr_policy_1',
    runId: 'run_policy_1',
    sessionId: 'sess_policy_1',
    toolName: 'exec_shell',
    title: 'exec_shell 需要你的确认',
    detail: 'rm -rf ./tmp',
    risk: 'high',
    code: 'HIGH_RISK_SHELL_APPROVAL',
    ...overrides,
  };
}

function findButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (typeof cur === 'object' && 'type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (el.type === 'button') out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function renderBanner(
  approval: PendingRuntimeApproval,
  locale: Locale,
  onResolve = vi.fn(),
): {
  html: string;
  buttons: Array<ReactElement<Record<string, unknown>>>;
  onResolve: ReturnType<typeof vi.fn>;
} {
  let tree: ReactNode = null;
  function Capture() {
    tree = ComposerApprovalBanner({ approval, onResolve });
    return null;
  }
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      setLocale: () => {},
      children: createElement(ComposerApprovalBanner, { approval, onResolve }),
    }),
  );
  renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      setLocale: () => {},
      children: createElement(Capture),
    }),
  );
  return { html, buttons: findButtons(tree), onResolve };
}

describe('native approval session-allow policy', () => {
  const nonBypassableCodes = [...NON_SESSION_BYPASSABLE_APPROVAL_CODES];

  it('rejects all 8 NON_SESSION_BYPASSABLE_APPROVAL_CODES, fallback risk codes, and critical risk in supportsSessionApproval', () => {
    expect(nonBypassableCodes).toHaveLength(8);
    for (const code of nonBypassableCodes) {
      expect(supportsSessionApproval({ code, risk: 'high' })).toBe(false);
      expect(supportsSessionApproval({ code: `  ${code.toLowerCase()} `, risk: 'medium' })).toBe(false);
      expect(supportsSessionApproval({ code: undefined, risk: code })).toBe(false);
      expect(supportsSessionApproval({ code: undefined, risk: ` ${code.toLowerCase()} ` })).toBe(false);
    }
    expect(supportsSessionApproval({ code: undefined, risk: 'critical' })).toBe(false);
    expect(supportsSessionApproval({ code: 'POST_TOOL_REVIEW', risk: ' CRITICAL ' })).toBe(false);
  });

  it('allows session approval for bypassable and unknown non-critical codes', () => {
    expect(supportsSessionApproval({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' })).toBe(true);
    expect(supportsSessionApproval({ code: 'CATEGORY_APPROVAL_REQUIRED', risk: 'high' })).toBe(true);
    expect(supportsSessionApproval({ code: 'POLICY', risk: 'high' })).toBe(true);
    expect(supportsSessionApproval({ code: undefined, risk: undefined })).toBe(true);
  });

  it.each(['zh', 'en'] as const)(
    'omits session-allow button for all 8 non-bypassable codes and critical risk (%s)',
    (locale) => {
      const expectedDecline = locale === 'en' ? 'Decline' : '拒绝';
      const expectedAllowOnce = locale === 'en' ? 'Allow once' : '允许一次';
      const forbiddenSessionLabel = locale === 'en' ? 'Allow tool for session' : '本会话允许此工具';

      const cases: PendingRuntimeApproval[] = [
        ...nonBypassableCodes.map((code) => makeApproval({ code, risk: 'high' })),
        makeApproval({ code: undefined, risk: 'critical', toolName: 'write_file' }),
        makeApproval({ code: undefined, risk: 'DELETE_FILE_APPROVAL', toolName: 'delete_file' }),
      ];

      for (const approval of cases) {
        const { html, buttons, onResolve } = renderBanner(approval, locale);
        expect(buttons).toHaveLength(2);
        expect(html).toContain(expectedDecline);
        expect(html).toContain(expectedAllowOnce);
        expect(html).not.toContain(forbiddenSessionLabel);

        (buttons[0]!.props.onClick as () => void)();
        (buttons[1]!.props.onClick as () => void)();
        expect(onResolve).toHaveBeenNthCalledWith(1, false, false);
        expect(onResolve).toHaveBeenNthCalledWith(2, true, false);
      }
    },
  );

  it.each(['zh', 'en'] as const)(
    'renders all 3 buttons and invokes onResolve(true, true) for bypassable approvals (%s)',
    (locale) => {
      const expectedSessionLabel = locale === 'en' ? 'Allow tool for session' : '本会话允许此工具';
      const bypassableCases: PendingRuntimeApproval[] = [
        makeApproval({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' }),
        makeApproval({ code: 'CATEGORY_APPROVAL_REQUIRED', risk: 'high' }),
        makeApproval({ code: 'POLICY', risk: 'high' }),
      ];

      for (const approval of bypassableCases) {
        const { html, buttons, onResolve } = renderBanner(approval, locale);
        expect(buttons).toHaveLength(3);
        expect(html).toContain(expectedSessionLabel);

        (buttons[1]!.props.onClick as () => void)();
        expect(onResolve).toHaveBeenCalledTimes(1);
        expect(onResolve).toHaveBeenCalledWith(true, true);
      }
    },
  );
});
