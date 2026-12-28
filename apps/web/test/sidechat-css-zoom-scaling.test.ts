import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Sidechat } from '../src/components/Sidechat';
import type { OsmatProductStore } from '../src/types/product';

interface ParsedCssRule {
  selector: string;
  body: string;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseTopLevelCssRules(rawCss: string): ParsedCssRule[] {
  const css = stripCssComments(rawCss);
  const rules: ParsedCssRule[] = [];
  let i = 0;

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1;
    if (i >= css.length) break;
    const braceStart = css.indexOf('{', i);
    if (braceStart === -1) break;
    const prelude = css.slice(i, braceStart).trim().replace(/\s+/g, ' ');

    let depth = 1;
    let j = braceStart + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') depth -= 1;
      j += 1;
    }

    if (!prelude.startsWith('@')) {
      rules.push({
        selector: prelude,
        body: css.slice(braceStart + 1, j - 1).trim(),
      });
    }
    i = j;
  }

  return rules;
}

function parseDeclarations(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim().replace(/\s+/g, ' ');
    if (prop) decls.set(prop, val);
  }
  return decls;
}

function createMinimalStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    activeSession: null,
  } as unknown as OsmatProductStore;
}

describe('Sidechat CSS --osmat-css-zoom viewport scaling', () => {
  it('renders dialog.sidechat > .sidechat-panel containing the input form and submit button', () => {
    const html = renderToStaticMarkup(
      createElement(Sidechat, {
        open: false,
        onClose: () => {},
        store: createMinimalStore(),
        isEn: false,
      }),
    );

    expect(html).toContain('<dialog class="sidechat"');
    expect(html).toContain('<div class="sidechat-panel">');
    expect(html).toContain('<form>');
    expect(html).toContain('type="submit"');
  });

  it('scales dialog.sidechat width/max-height and .sidechat-panel height by var(--osmat-css-zoom, 1) without !important or double-dividing --vvh', () => {
    const cssPath = resolve(import.meta.dirname, '../src/styles/sidechat.css');
    const rules = parseTopLevelCssRules(readFileSync(cssPath, 'utf8'));

    const dialogRule = rules.find((r) => r.selector === 'dialog.sidechat');
    const panelRule = rules.find((r) => r.selector === '.sidechat-panel');
    expect(dialogRule).toBeDefined();
    expect(panelRule).toBeDefined();

    expect(dialogRule!.body).not.toMatch(/!\s*important/i);
    expect(panelRule!.body).not.toMatch(/!\s*important/i);

    const dialogDecls = parseDeclarations(dialogRule!.body);
    const panelDecls = parseDeclarations(panelRule!.body);

    expect(dialogDecls.get('width')).toBe('min(500px, calc(100vw / var(--osmat-css-zoom, 1) - 24px))');
    expect(dialogDecls.get('max-height')).toBe(
      'calc(var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1))) - 24px)',
    );
    expect(panelDecls.get('height')).toBe(
      'min(556px, calc(var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1))) - 44px))',
    );
  });

  it('keeps rendered panel height within dialog inner max-height and viewport height across 100% and 125% zoom viewports', () => {
    const DIALOG_VERTICAL_BORDER_PX = 2;
    const cases: Array<{ name: string; vw: number; vh: number; zoom: number; vvh?: number }> = [
      { name: 'desktop 1280x720 @ 100%', vw: 1280, vh: 720, zoom: 1 },
      { name: 'desktop 1024x640 @ 100%', vw: 1024, vh: 640, zoom: 1 },
      { name: 'desktop 1280x720 @ 125%', vw: 1280, vh: 720, zoom: 1.25 },
      { name: 'desktop 1024x640 @ 125%', vw: 1024, vh: 640, zoom: 1.25 },
      { name: 'desktop 768x600 @ 125%', vw: 768, vh: 600, zoom: 1.25 },
      { name: 'mobile 390x844 keyboard open @ 100%', vw: 390, vh: 844, zoom: 1, vvh: 420 },
      { name: 'mobile 390x844 keyboard open @ 125%', vw: 390, vh: 844, zoom: 1.25, vvh: Math.round(420 / 1.25) },
    ];

    for (const c of cases) {
      const effectiveVvh = c.vvh ?? c.vh / c.zoom;
      const dialogWidthCss = Math.min(500, c.vw / c.zoom - 24);
      const dialogMaxHeightCss = effectiveVvh - 24;
      const dialogInnerMaxHeightCss = dialogMaxHeightCss - DIALOG_VERTICAL_BORDER_PX;
      const panelHeightCss = Math.min(556, effectiveVvh - 44);

      expect(dialogWidthCss * c.zoom, `${c.name} rendered width`).toBeLessThanOrEqual(c.vw);
      expect(panelHeightCss, `${c.name} panel fits inside dialog without clipping`).toBeLessThanOrEqual(
        dialogInnerMaxHeightCss,
      );
      expect(
        (panelHeightCss + DIALOG_VERTICAL_BORDER_PX) * c.zoom,
        `${c.name} rendered dialog height fits in viewport`,
      ).toBeLessThanOrEqual(c.vvh ? c.vvh * c.zoom : c.vh);
    }
  });
});
