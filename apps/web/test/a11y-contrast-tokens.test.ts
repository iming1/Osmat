import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const STYLES_DIR = resolve(process.cwd(), 'apps/web/src/styles');

type Theme = 'light' | 'dark';
interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}
interface CssRule {
  selectors: string[];
  declarations: Record<string, string>;
}

const WCAG_AA_NORMAL_TEXT = 4.5;

function readStyle(filename: string): string {
  return readFileSync(resolve(STYLES_DIR, filename), 'utf8');
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDeclarations(body: string): Record<string, string> {
  const decls: Record<string, string> = {};
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop && val) decls[prop] = val;
  }
  return decls;
}

function parseTopLevelRules(css: string): CssRule[] {
  const cleaned = stripComments(css);
  const rules: CssRule[] = [];
  let i = 0;
  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i])) i += 1;
    if (i >= cleaned.length) break;

    if (cleaned[i] === '@') {
      const openBrace = cleaned.indexOf('{', i);
      const semi = cleaned.indexOf(';', i);
      if (semi !== -1 && (openBrace === -1 || semi < openBrace)) {
        i = semi + 1;
        continue;
      }
      if (openBrace === -1) break;
      let depth = 1;
      let j = openBrace + 1;
      while (j < cleaned.length && depth > 0) {
        if (cleaned[j] === '{') depth += 1;
        else if (cleaned[j] === '}') depth -= 1;
        j += 1;
      }
      i = j;
      continue;
    }

    const openBrace = cleaned.indexOf('{', i);
    if (openBrace === -1) break;
    const selectorText = cleaned.slice(i, openBrace).trim();
    let depth = 1;
    let j = openBrace + 1;
    while (j < cleaned.length && depth > 0) {
      if (cleaned[j] === '{') depth += 1;
      else if (cleaned[j] === '}') depth -= 1;
      j += 1;
    }
    const body = cleaned.slice(openBrace + 1, j - 1);
    const selectors = selectorText
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    rules.push({ selectors, declarations: parseDeclarations(body) });
    i = j;
  }
  return rules;
}

function extractThemeTokens(files: string[]): Record<Theme, Record<string, string>> {
  const light: Record<string, string> = {};
  const darkOverrides: Record<string, string> = {};

  for (const file of files) {
    const rules = parseTopLevelRules(readStyle(file));
    for (const rule of rules) {
      const isLightBlock = rule.selectors.some(
        (s) => s === ':root' || s === ':root[data-theme="light"]',
      );
      const isDarkBlock = rule.selectors.some(
        (s) => s === ':root[data-theme="dark"]' || s === '[data-theme="dark"]',
      );
      for (const [prop, val] of Object.entries(rule.declarations)) {
        if (!prop.startsWith('--')) continue;
        if (isLightBlock) light[prop] = val;
        if (isDarkBlock) darkOverrides[prop] = val;
      }
    }
  }

  return {
    light,
    dark: { ...light, ...darkOverrides },
  };
}

function getRuleDeclarations(rules: CssRule[], selector: string): Record<string, string> {
  const normalized = selector.trim().replace(/\s+/g, ' ');
  const merged: Record<string, string> = {};
  for (const rule of rules) {
    if (rule.selectors.includes(normalized)) {
      Object.assign(merged, rule.declarations);
    }
  }
  return merged;
}

function substituteVars(expr: string, tokens: Record<string, string>, depth = 0): string {
  if (depth > 10) throw new Error(`CSS var() cycle while resolving: ${expr}`);
  return expr.replace(/var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)/gi, (_, name: string, fallback?: string) => {
    const raw = tokens[name.toLowerCase()];
    if (raw !== undefined) return substituteVars(raw, tokens, depth + 1);
    if (fallback !== undefined) return substituteVars(fallback.trim(), tokens, depth + 1);
    throw new Error(`Undefined CSS token: ${name}`);
  });
}

function parseColorAtom(raw: string): Rgba {
  const v = raw.trim().toLowerCase();
  if (v === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3) {
      return {
        r: parseInt(digits[0] + digits[0], 16),
        g: parseInt(digits[1] + digits[1], 16),
        b: parseInt(digits[2] + digits[2], 16),
        a: 1,
      };
    }
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: 1,
    };
  }

  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(v);
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
    };
  }

  throw new Error(`Unsupported color expression: ${raw}`);
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  if (a >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  const outA = a + bg.a * (1 - a);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * a + bg.r * bg.a * (1 - a)) / outA,
    g: (fg.g * a + bg.g * bg.a * (1 - a)) / outA,
    b: (fg.b * a + bg.b * bg.a * (1 - a)) / outA,
    a: outA,
  };
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function evaluateColor(expr: string, tokens: Record<string, string>, baseSurface?: Rgba): Rgba {
  const resolved = substituteVars(expr.trim(), tokens).trim();

  const mixMatch = /^color-mix\(\s*in\s+(srgb|oklab)\s*,(.+)\)$/i.exec(resolved);
  if (mixMatch) {
    const space = mixMatch[1].toLowerCase();
    const args = splitTopLevelComma(mixMatch[2]);
    if (args.length !== 2) throw new Error(`Unexpected color-mix args: ${resolved}`);

    const parseMixStop = (stop: string): { color: Rgba; pct: number | null } => {
      const m = /^(.*?)\s+([\d.]+)%$/.exec(stop.trim());
      if (m) return { color: evaluateColor(m[1], tokens), pct: Number(m[2]) / 100 };
      return { color: evaluateColor(stop.trim(), tokens), pct: null };
    };

    const s1 = parseMixStop(args[0]);
    const s2 = parseMixStop(args[1]);
    const p1 = s1.pct ?? (s2.pct !== null ? 1 - s2.pct : 0.5);
    const p2 = s2.pct ?? 1 - p1;

    let mixed: Rgba;
    if (s2.color.a === 0) {
      mixed = { r: s1.color.r, g: s1.color.g, b: s1.color.b, a: s1.color.a * p1 };
    } else if (s1.color.a === 0) {
      mixed = { r: s2.color.r, g: s2.color.g, b: s2.color.b, a: s2.color.a * p2 };
    } else if (space === 'srgb') {
      const a = s1.color.a * p1 + s2.color.a * p2;
      mixed = {
        r: (s1.color.r * s1.color.a * p1 + s2.color.r * s2.color.a * p2) / a,
        g: (s1.color.g * s1.color.a * p1 + s2.color.g * s2.color.a * p2) / a,
        b: (s1.color.b * s1.color.a * p1 + s2.color.b * s2.color.a * p2) / a,
        a,
      };
    } else {
      throw new Error(`Non-transparent oklab color-mix not supported in test: ${resolved}`);
    }
    return baseSurface ? compositeOver(mixed, baseSurface) : mixed;
  }

  const atom = parseColorAtom(resolved);
  return baseSurface ? compositeOver(atom, baseSurface) : atom;
}

function relativeLuminance({ r, g, b }: Rgba): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('WCAG 2.2 SC 1.4.3 contrast tokens for alerts, Dovet pills, and Swarm cards', () => {
  const themeTokens = extractThemeTokens(['cds-tokens.css', 'product-v2.css']);
  const markdownRules = parseTopLevelRules(readStyle('markdown.css'));
  const dovetRules = parseTopLevelRules(readStyle('dovet-stage.css'));
  const swarmRules = parseTopLevelRules(readStyle('ux-v269.css'));

  it('defines theme-aware --info-ink and --violet-ink without altering --remote-blue', () => {
    expect(themeTokens.light['--info-ink']).toBe('#1d4ed8');
    expect(themeTokens.dark['--info-ink']).toBe('#93c5fd');
    expect(themeTokens.light['--violet-ink']).toBe('#6d28d9');
    expect(themeTokens.dark['--violet-ink']).toBe('#c4b5fd');
    expect(themeTokens.light['--remote-blue']).toBe('#b8591e');
    expect(themeTokens.dark['--remote-blue']).toBe('#e08b52');
  });

  it('keeps all five Markdown GFM alert variants on semantic tokens with >= 4.5:1 contrast in light and dark themes', () => {
    const alertBase = getRuleDeclarations(markdownRules, '.md-alert');
    expect(alertBase.background).toBeTruthy();

    const variants = [
      { cls: '.md-alert-note', expectedToken: 'var(--info-ink)' },
      { cls: '.md-alert-tip', expectedToken: 'var(--remote-green)' },
      { cls: '.md-alert-important', expectedToken: 'var(--violet-ink)' },
      { cls: '.md-alert-warning', expectedToken: 'var(--warn-ink)' },
      { cls: '.md-alert-caution', expectedToken: 'var(--danger-ink)' },
    ];

    for (const { cls, expectedToken } of variants) {
      const borderDecl = getRuleDeclarations(markdownRules, cls);
      const titleDecl = getRuleDeclarations(markdownRules, `${cls} .md-alert-title`);
      expect(borderDecl['border-left-color']).toBe(expectedToken);
      expect(titleDecl.color).toBe(expectedToken);

      for (const theme of ['light', 'dark'] as const) {
        const tokens = themeTokens[theme];
        const bg = evaluateColor(alertBase.background, tokens);
        const fg = evaluateColor(titleDecl.color, tokens, bg);
        const ratio = contrastRatio(fg, bg);
        expect(ratio, `${cls} (${theme}) contrast ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(
          WCAG_AA_NORMAL_TEXT,
        );
      }
    }
  });

  it('keeps Dovet live reconnecting and sender pills at >= 4.5:1 over both --remote-surface and --remote-bg', () => {
    const reconnecting = getRuleDeclarations(dovetRules, '.dovet-live-pill.is-reconnecting');
    expect(reconnecting.color).toBe('var(--warn-ink)');
    expect(reconnecting.background).toBe('var(--warn-tint)');

    const osmanthus = getRuleDeclarations(dovetRules, '.dovet-sender-pill.is-osmanthus');
    expect(osmanthus.color).toBe('var(--cds-clay-ink)');
    expect(osmanthus.background).toBe('var(--cds-clay-soft)');

    const blue = getRuleDeclarations(dovetRules, '.dovet-sender-pill.is-blue');
    expect(blue.color).toBe('var(--info-ink)');

    const violet = getRuleDeclarations(dovetRules, '.dovet-sender-pill.is-violet');
    expect(violet.color).toBe('var(--violet-ink)');

    // Redundant dark overrides for token-backed sender pills must stay removed.
    expect(getRuleDeclarations(dovetRules, ':root[data-theme="dark"] .dovet-sender-pill.is-osmanthus')).toEqual({});
    expect(getRuleDeclarations(dovetRules, ':root[data-theme="dark"] .dovet-sender-pill.is-blue')).toEqual({});
    expect(getRuleDeclarations(dovetRules, ':root[data-theme="dark"] .dovet-sender-pill.is-violet')).toEqual({});

    const pills = [
      '.dovet-live-pill.is-reconnecting',
      '.dovet-sender-pill.is-osmanthus',
      '.dovet-sender-pill.is-blue',
      '.dovet-sender-pill.is-emerald',
      '.dovet-sender-pill.is-violet',
      '.dovet-sender-pill.is-slate',
    ];

    for (const selector of pills) {
      const baseDecl = getRuleDeclarations(dovetRules, selector);
      const darkOverride = getRuleDeclarations(dovetRules, `:root[data-theme="dark"] ${selector}`);

      for (const theme of ['light', 'dark'] as const) {
        const tokens = themeTokens[theme];
        const fgExpr = theme === 'dark' && darkOverride.color ? darkOverride.color : baseDecl.color;
        const bgExpr = theme === 'dark' && darkOverride.background ? darkOverride.background : baseDecl.background;

        for (const surfaceToken of ['--remote-surface', '--remote-bg'] as const) {
          const surface = evaluateColor(`var(${surfaceToken})`, tokens);
          const pillBg = evaluateColor(bgExpr, tokens, surface);
          const pillFg = evaluateColor(fgExpr, tokens, pillBg);
          const ratio = contrastRatio(pillFg, pillBg);
          expect(
            ratio,
            `${selector} (${theme} on ${surfaceToken}) contrast ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
        }
      }
    }
  });

  it('keeps clickable ended Swarm member cards at full opacity with >= 4.5:1 contrast across name, role, and subtitle', () => {
    const killedCard = getRuleDeclarations(swarmRules, '.ah-swarm-member.is-killed');
    expect(killedCard.opacity).toBeUndefined();
    expect(killedCard.background).toBe('var(--well-bg)');
    expect(killedCard['border-style']).toBe('dashed');

    const killedName = getRuleDeclarations(swarmRules, '.ah-swarm-member.is-killed .ah-swarm-member-name');
    const roleDecl = getRuleDeclarations(swarmRules, '.ah-swarm-member-role');
    const subDecl = getRuleDeclarations(swarmRules, '.ah-swarm-member-sub');
    expect(killedName.color).toBe('var(--remote-secondary)');

    const textSlots = [
      { label: 'name', colorExpr: killedName.color },
      { label: 'role', colorExpr: roleDecl.color },
      { label: 'subtitle', colorExpr: subDecl.color },
    ];

    for (const theme of ['light', 'dark'] as const) {
      const tokens = themeTokens[theme];
      const panelSurface = evaluateColor('var(--step-surface-1)', tokens);
      const cardBg = evaluateColor(killedCard.background, tokens, panelSurface);

      for (const { label, colorExpr } of textSlots) {
        const fg = evaluateColor(colorExpr, tokens, cardBg);
        const ratio = contrastRatio(fg, cardBg);
        expect(
          ratio,
          `.ah-swarm-member.is-killed ${label} (${theme}) contrast ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
      }
    }
  });
});
