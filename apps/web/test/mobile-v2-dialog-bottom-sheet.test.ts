import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CheckpointsModal, CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { KeyboardShortcutsModal } from '../src/components/KeyboardShortcutsModal';
import { I18nProvider } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';

interface ParsedCssRule {
  selector: string;
  body: string;
  media: string | null;
  order: number;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Lightweight block parser that tracks top-level rules and `@media (...)` blocks
 * with exact source order so cascade/specificity invariants can be verified.
 */
function parseCssRulesWithMedia(rawCss: string): ParsedCssRule[] {
  const css = stripCssComments(rawCss);
  const rules: ParsedCssRule[] = [];
  let i = 0;
  let order = 0;

  const parseBlockList = (endIndex: number, media: string | null) => {
    while (i < endIndex) {
      while (i < endIndex && /\s/.test(css[i]!)) i += 1;
      if (i >= endIndex) break;
      const braceStart = css.indexOf('{', i);
      if (braceStart === -1 || braceStart >= endIndex) break;
      const prelude = css.slice(i, braceStart).trim().replace(/\s+/g, ' ');

      // Find matching closing brace
      let depth = 1;
      let j = braceStart + 1;
      while (j < endIndex && depth > 0) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') depth -= 1;
        j += 1;
      }
      const bodyStart = braceStart + 1;
      const bodyEnd = j - 1;

      if (prelude.startsWith('@media')) {
        i = bodyStart;
        parseBlockList(bodyEnd, prelude);
        i = j;
      } else if (prelude.startsWith('@')) {
        i = j;
      } else {
        rules.push({
          selector: prelude,
          body: css.slice(bodyStart, bodyEnd).trim(),
          media,
          order: order++,
        });
        i = j;
      }
    }
  };

  parseBlockList(css.length, null);
  return rules;
}

/**
 * Computes CSS selector specificity `[id, classAttrPseudoClass, type]` for a single
 * compound selector, respecting `:where(...)` contributing `(0, 0, 0)`.
 */
function computeSpecificity(selector: string): [number, number, number] {
  // Remove `:where(...)` arguments since `:where()` always contributes 0 specificity.
  let cleaned = selector;
  while (/:where\([^()]*\)/.test(cleaned)) {
    cleaned = cleaned.replace(/:where\([^()]*\)/g, '');
  }
  const ids = (cleaned.match(/#[a-zA-Z_-][\w-]*/g) ?? []).length;
  const classes = (cleaned.match(/\.[a-zA-Z_-][\w-]*/g) ?? []).length;
  const attrs = (cleaned.match(/\[[^\]]+\]/g) ?? []).length;
  const pseudoClasses = (cleaned.match(/(?<!:):[a-zA-Z-]+/g) ?? []).length;
  const withoutPseudoAndAttrs = cleaned
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/::?[a-zA-Z-]+(?:\([^)]*\))?/g, ' ')
    .replace(/[#.][a-zA-Z_-][\w-]*/g, ' ');
  const types = (withoutPseudoAndAttrs.match(/\b[a-zA-Z][\w-]*/g) ?? []).length;
  return [ids, classes + attrs + pseudoClasses, types];
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  for (let idx = 0; idx < 3; idx += 1) {
    if (a[idx]! !== b[idx]!) return a[idx]! - b[idx]!;
  }
  return 0;
}

function parseDeclarations(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop) decls.set(prop, val);
  }
  return decls;
}

function createMinimalDialogStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'web' },
    commandPaletteOpen: false,
    setCommandPaletteOpen: () => {},
    checkpointsModalOpen: false,
    setCheckpointsModalOpen: () => {},
    activeSession: null,
    sessions: [],
    checkpoints: [],
    skills: [],
    activePage: 'chat',
    setActivePage: () => {},
    selectSession: () => {},
    createSession: async () => null,
    setSettingsOpen: () => {},
    refreshBootstrap: async () => ({ ok: true, models: [] }),
    rollbackCheckpoint: async () => ({ ok: true }),
    showToast: () => {},
    agentHub: {
      sessions: [],
      selectSession: () => {},
    },
  } as unknown as OsmatProductStore;
}

describe('mobile v2 dialog bottom-sheet cascade & --vvh height clamping', () => {
  it('renders CommandPaletteModal, KeyboardShortcutsModal, and CheckpointsModal with v2-dialog variant classes', () => {
    const store = createMinimalDialogStore();
    const cmdkHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
          onOpenShortcuts: () => {},
        }),
      ),
    );
    const shortcutsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(KeyboardShortcutsModal, { open: false, onClose: () => {} }),
      ),
    );
    const checkpointsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(CheckpointsModal, { store }),
      ),
    );

    expect(cmdkHtml).toContain('class="v2-dialog cmdk-dialog"');
    expect(shortcutsHtml).toContain('class="v2-dialog shortcuts-dialog"');
    expect(checkpointsHtml).toContain('class="v2-dialog checkpoints-dialog"');
  });

  it('keeps desktop variant selectors at (0,1,1) specificity via :where() so @media (max-width: 700px) bottom-sheet rule wins without !important', () => {
    const cssPath = resolve(import.meta.dirname, '../src/styles/product-v2.css');
    const rules = parseCssRulesWithMedia(readFileSync(cssPath, 'utf8'));

    const baseDialogRule = rules.find((r) => r.media === null && r.selector === 'dialog.v2-dialog');
    expect(baseDialogRule).toBeDefined();
    expect(computeSpecificity(baseDialogRule!.selector)).toEqual([0, 1, 1]);

    const mobileDialogRule = rules.find(
      (r) => r.media === '@media (max-width: 700px)' && r.selector === 'dialog.v2-dialog',
    );
    expect(mobileDialogRule).toBeDefined();
    const mobileSpec = computeSpecificity(mobileDialogRule!.selector);
    expect(mobileSpec).toEqual([0, 1, 1]);

    const variantClasses = ['checkpoints-dialog', 'cmdk-dialog', 'shortcuts-dialog'] as const;
    for (const variant of variantClasses) {
      const variantRule = rules.find(
        (r) => r.media === null && r.selector === `dialog.v2-dialog:where(.${variant})`,
      );
      expect(variantRule, `expected :where() desktop rule for .${variant}`).toBeDefined();
      expect(variantRule!.body).not.toMatch(/!\s*important/i);

      const variantSpec = computeSpecificity(variantRule!.selector);
      expect(variantSpec).toEqual([0, 1, 1]);
      // Desktop variant overrides base dialog.v2-dialog by source order
      expect(variantRule!.order).toBeGreaterThan(baseDialogRule!.order);
      // Mobile bottom-sheet rule overrides desktop variant by equal specificity + later source order
      expect(compareSpecificity(mobileSpec, variantSpec)).toBeGreaterThanOrEqual(0);
      expect(mobileDialogRule!.order).toBeGreaterThan(variantRule!.order);
    }

    // LocalIntegrationPromptDialog retains its desktop padding and yields to mobile docking
    const localIntRule = rules.find((r) => r.media === null && r.selector === 'dialog.local-int-dialog');
    expect(localIntRule).toBeDefined();
    expect(computeSpecificity(localIntRule!.selector)).toEqual([0, 1, 1]);
    expect(mobileDialogRule!.order).toBeGreaterThan(localIntRule!.order);
    expect(parseDeclarations(localIntRule!.body).get('padding')).toBe('20px 22px 18px');

    // Mobile rule sets full-width bottom sheet geometry and uses zoom-adjusted --vvh without double zoom division
    expect(mobileDialogRule!.body).not.toMatch(/!\s*important/i);
    const mobileDecls = parseDeclarations(mobileDialogRule!.body);
    expect(mobileDecls.get('width')).toBe('100%');
    expect(mobileDecls.get('max-width')).toBe('100%');
    expect(mobileDecls.get('margin')).toBe('auto 0 var(--vv-bottom-inset, 0px)');
    expect(mobileDecls.get('border-radius')).toBe('20px 20px 0 0');
    expect(mobileDecls.get('max-height')).toBe(
      'calc(0.9 * var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1))))',
    );
  });
});
