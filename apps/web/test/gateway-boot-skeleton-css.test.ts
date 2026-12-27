/**
 * Osmat — Regression test ensuring gateway BootSkeleton and AccountGateView
 * `.osmat-skeleton-card` placeholders are styled by the eager `cds-tokens.css`
 * entry stylesheet without duplicating rules in lazy `ux-craft.css`
 * (`gateway-boot-skeleton-css.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountGateView, BootSkeleton } from '../src/components/PlatformGatewayShell';

const WEB_SRC_DIR = resolve(__dirname, '../src');

describe('gateway boot & auth skeleton card CSS ownership', () => {
  it('renders 9 .osmat-skeleton-card placeholders in BootSkeleton and 3 in AccountGateView before auth status resolves', () => {
    const bootZhHtml = renderToStaticMarkup(createElement(BootSkeleton, { locale: 'zh' }));
    const bootEnHtml = renderToStaticMarkup(createElement(BootSkeleton, { locale: 'en' }));
    expect(bootZhHtml.match(/class="osmat-skeleton-card"/g)).toHaveLength(9);
    expect(bootEnHtml.match(/class="osmat-skeleton-card"/g)).toHaveLength(9);

    const authGateHtml = renderToStaticMarkup(
      createElement(AccountGateView, {
        locale: 'zh',
        onToggleLocale: () => {},
        themeMode: 'light',
        onToggleTheme: () => {},
        onAuthenticated: () => {},
      }),
    );
    expect(authGateHtml).toContain('role="status"');
    expect(authGateHtml).toContain('aria-busy="true"');
    expect(authGateHtml.match(/class="osmat-skeleton-card"/g)).toHaveLength(3);
  });

  it('defines .osmat-skeleton-card, @keyframes osmat-skeleton-sweep, and reduced-motion gating in eager cds-tokens.css', () => {
    const mainSrc = readFileSync(resolve(WEB_SRC_DIR, 'main.tsx'), 'utf8');
    expect(mainSrc).toMatch(/import\s+['"]\.\/styles\/cds-tokens\.css['"]/);

    const cdsTokensCss = readFileSync(resolve(WEB_SRC_DIR, 'styles/cds-tokens.css'), 'utf8');
    const cardRuleMatch = cdsTokensCss.match(/\.osmat-skeleton-card\s*\{[^}]*border-radius:[^}]*\}/);
    expect(cardRuleMatch).not.toBeNull();
    const cardRule = cardRuleMatch![0];
    expect(cardRule).toContain('border: 1px solid var(--remote-line)');
    expect(cardRule).toContain('var(--cds-surface-1)');
    expect(cardRule).toContain('var(--cds-clay)');
    expect(cardRule).toContain('var(--remote-surface)');
    expect(cardRule).not.toContain('!important');

    expect(cdsTokensCss).toMatch(/@keyframes\s+osmat-skeleton-sweep\s*\{/);
    expect(cdsTokensCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[^}]*\.osmat-skeleton-card\s*\{[^}]*animation:\s*osmat-skeleton-sweep\b/,
    );
  });

  it('removes duplicate skeleton rules from lazy ux-craft.css while preserving text shimmer and spin rules', () => {
    const uxCraftCss = readFileSync(resolve(WEB_SRC_DIR, 'styles/ux-craft.css'), 'utf8');
    expect(uxCraftCss).not.toContain('.osmat-skeleton-card');
    expect(uxCraftCss).not.toContain('osmat-skeleton-sweep');
    expect(uxCraftCss).toContain('.osmat-text-shimmer');
    expect(uxCraftCss).toContain('@keyframes osmat-text-shimmer-sweep');
    expect(uxCraftCss).toContain('.is-spinning');
    expect(uxCraftCss).toContain('@keyframes osmat-spin');
  });
});
