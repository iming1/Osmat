/**
 * Regression tests for gateway auth theme toggle accent synchronization and
 * short-viewport auth page vertical scrolling (`gateway-auth-theme-scroll.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCENT_PALETTES, type AccentPresetId } from '../src/utils/accentTokens';
import { applyOsmatTheme } from '../src/utils/osmatTheme';
import { applyUiPrefsToDom, readStoredUiPrefs } from '../src/state/uiPreferences';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';

const THEME_BOOT_SOURCE = readFileSync(
  resolve(process.cwd(), 'apps/web/public/theme-boot.js'),
  'utf8',
);

const PLATFORM_GATEWAY_CSS = readFileSync(
  resolve(process.cwd(), 'apps/web/src/styles/platform-gateway.css'),
  'utf8',
);

const ACCENT_CSS_VARS = [
  '--osmat-light-clay-ink',
  '--osmat-light-clay-soft',
  '--cds-clay',
  '--cds-clay-ink',
  '--cds-clay-hover',
  '--cds-clay-soft',
  '--cds-on-clay',
  '--remote-accent',
  '--accent-primary',
  '--remote-selected',
  '--remote-user-msg-bg',
  '--remote-user-msg-border',
] as const;

const LIGHT_CARD_SURFACE = '#ffffff';
const DARK_CARD_SURFACE = '#161c29';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(hexToRgb(fgHex));
  const l2 = relativeLuminance(hexToRgb(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
    key(index: number) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

function setupBootAndRuntimeDom(options: {
  initialTheme: 'light' | 'dark';
  storedPrefs?: Record<string, string>;
  runBoot?: boolean;
}) {
  const storage = createMemoryStorage({
    'osmat-theme': options.initialTheme,
    ...(options.storedPrefs ?? {}),
  });
  const cssVars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const metaAttrs = new Map<string, string>();
  const meta = {
    content: '',
    setAttribute(name: string, value: string) {
      metaAttrs.set(name, value);
      if (name === 'content') this.content = value;
    },
  };
  const setOverlayAppearance = vi.fn();
  const setSystemBarAppearance = vi.fn();
  const root = {
    lang: '',
    dataset,
    style: {
      setProperty(name: string, value: string) { cssVars.set(name, value); },
      getPropertyValue(name: string) { return cssVars.get(name) ?? ''; },
    },
  };
  const doc = {
    documentElement: root,
    querySelector: (sel: string) => (sel === 'meta[name="color-scheme"]' ? meta : null),
  };
  const win = {
    localStorage: storage,
    location: { search: '' },
    matchMedia: () => ({ matches: false }),
    OsmatAndroidBridge: { setOverlayAppearance, setSystemBarAppearance },
  };

  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', doc);

  if (options.runBoot !== false) {
    const bootFn = new Function('window', 'document', 'localStorage', THEME_BOOT_SOURCE);
    bootFn(win, doc, storage);
  }

  return { storage, cssVars, dataset, meta, setOverlayAppearance, setSystemBarAppearance };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gateway auth theme toggle accent synchronization', () => {
  it('syncs all 12 accent tokens, dataset.accent, Android overlay bridge, and >= 4.5:1 contrast across all 7 accents in both directions', () => {
    const accents = Object.keys(ACCENT_PALETTES) as AccentPresetId[];
    expect(accents).toHaveLength(7);

    for (const accent of accents) {
      for (const startTheme of ['dark', 'light'] as const) {
        const nextTheme = startTheme === 'dark' ? 'light' : 'dark';
        const storedPrefs = {
          [UI_PREFS_STORAGE_KEY]: JSON.stringify({ paletteVer: 2, accent }),
        };

        const env = setupBootAndRuntimeDom({ initialTheme: startTheme, storedPrefs });
        expect(env.dataset.accent).toBe(accent);
        expect(env.dataset.theme).toBe(startTheme);

        env.setOverlayAppearance.mockClear();
        env.setSystemBarAppearance.mockClear();

        const resolved = applyOsmatTheme(nextTheme);
        expect(resolved).toBe(nextTheme);
        expect(env.dataset.theme).toBe(nextTheme);
        expect(env.dataset.accent).toBe(accent);

        const pal = ACCENT_PALETTES[accent];
        const expectedDark = nextTheme === 'dark';
        expect(env.setOverlayAppearance).toHaveBeenCalledWith(
          expectedDark,
          expectedDark ? pal.darkFill : pal.lightFill,
          expectedDark ? pal.darkInk : pal.lightInk,
        );
        expect(env.setSystemBarAppearance).toHaveBeenCalledWith(expectedDark, false);

        // Verify exact 12-token parity with applyUiPrefsToDom for the target theme
        const runtimeSnapshot = new Map(env.cssVars);
        applyUiPrefsToDom(readStoredUiPrefs());
        for (const key of ACCENT_CSS_VARS) {
          expect(runtimeSnapshot.get(key), `${accent} ${startTheme}->${nextTheme} ${key}`).toBe(env.cssVars.get(key));
        }

        // Verify WCAG AA >= 4.5:1 contrast for auth link text and submit button
        const surface = expectedDark ? DARK_CARD_SURFACE : LIGHT_CARD_SURFACE;
        const linkContrast = contrastRatio(runtimeSnapshot.get('--cds-clay-ink')!, surface);
        const submitContrast = contrastRatio(
          runtimeSnapshot.get('--cds-on-clay')!,
          runtimeSnapshot.get('--cds-clay')!,
        );
        expect(linkContrast, `${accent} ${startTheme}->${nextTheme} link contrast`).toBeGreaterThanOrEqual(4.5);
        expect(submitContrast, `${accent} ${startTheme}->${nextTheme} submit contrast`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('recomputes data-ultra-glass and accent tokens when toggling light <-> dark with ultra-glass preferences', () => {
    const storedPrefs = {
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        paletteVer: 2,
        accent: 'blue',
        surfaceStyle: 'acrylic',
        background: {
          mode: 'default',
          glassSchemaVer: 7,
          glassAlpha: 0.24,
          acrylicBlurPx: 26,
          veilPct: 12,
        },
      }),
    };

    // Light (ultra-glass true) -> Dark (ultra-glass false) -> Light (ultra-glass true)
    const fromLight = setupBootAndRuntimeDom({ initialTheme: 'light', storedPrefs });
    expect(fromLight.dataset.ultraGlass).toBe('true');
    expect(fromLight.cssVars.get('--cds-clay-ink')).toBe(ACCENT_PALETTES.blue.darkInk);
    expect(fromLight.cssVars.get('--cds-clay-soft')).toBe(ACCENT_PALETTES.blue.darkSoft);

    applyOsmatTheme('dark');
    expect(fromLight.dataset.ultraGlass).toBe('false');
    expect(fromLight.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.darkFill);
    expect(fromLight.cssVars.get('--cds-clay-ink')).toBe(ACCENT_PALETTES.blue.darkInk);
    expect(fromLight.cssVars.get('--cds-on-clay')).toBe('#0b1410');

    applyOsmatTheme('light');
    expect(fromLight.dataset.ultraGlass).toBe('true');
    expect(fromLight.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.blue.lightFill);
    expect(fromLight.cssVars.get('--cds-clay-ink')).toBe(ACCENT_PALETTES.blue.darkInk);
    expect(fromLight.cssVars.get('--cds-clay-soft')).toBe(ACCENT_PALETTES.blue.darkSoft);
    expect(fromLight.cssVars.get('--remote-selected')).toBe(ACCENT_PALETTES.blue.darkSoft);
    expect(fromLight.cssVars.get('--cds-on-clay')).toBe('#ffffff');

    // Booting directly in dark mode then toggling to light also restores ultra-glass
    const fromDark = setupBootAndRuntimeDom({ initialTheme: 'dark', storedPrefs });
    expect(fromDark.dataset.ultraGlass).toBe('false');
    applyOsmatTheme('light');
    expect(fromDark.dataset.ultraGlass).toBe('true');
    expect(fromDark.cssVars.get('--cds-clay-ink')).toBe(ACCENT_PALETTES.blue.darkInk);
  });

  it('falls back to osmat.v24.ui-prefs with paletteVer < 2 migration and rejects malformed or prototype keys', () => {
    // Legacy paletteVer < 2 forest migrates to osmanthus when dataset.accent is absent
    const legacy = setupBootAndRuntimeDom({
      initialTheme: 'light',
      runBoot: false,
      storedPrefs: {
        [UI_PREFS_STORAGE_KEY]: JSON.stringify({ paletteVer: 1, accent: 'forest' }),
      },
    });
    applyOsmatTheme('dark');
    expect(legacy.dataset.accent).toBe('osmanthus');
    expect(legacy.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.darkFill);

    // Valid stored accent is honored when dataset.accent is absent
    const valid = setupBootAndRuntimeDom({
      initialTheme: 'light',
      runBoot: false,
      storedPrefs: {
        [UI_PREFS_STORAGE_KEY]: JSON.stringify({ paletteVer: 2, accent: 'teal' }),
      },
    });
    applyOsmatTheme('dark');
    expect(valid.dataset.accent).toBe('teal');
    expect(valid.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.teal.darkFill);

    // Malformed JSON and prototype keys safely fall back to osmanthus
    for (const raw of ['{corrupt-json', JSON.stringify({ paletteVer: 2, accent: 'toString' })]) {
      const bad = setupBootAndRuntimeDom({
        initialTheme: 'dark',
        runBoot: false,
        storedPrefs: { [UI_PREFS_STORAGE_KEY]: raw },
      });
      applyOsmatTheme('light');
      expect(bad.dataset.accent).toBe('osmanthus');
      expect(bad.cssVars.get('--cds-clay')).toBe(ACCENT_PALETTES.osmanthus.lightFill);
    }
  });
});

describe('Gateway auth page scroll container CSS contract', () => {
  it('enables vertical scroll on .osmat-auth-page, prevents .osmat-auth-main shrink, and uses zero !important', () => {
    const cssWithoutComments = PLATFORM_GATEWAY_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toContain('!important');

    const authPageMatch = PLATFORM_GATEWAY_CSS.match(/\.osmat-auth-page\s*\{([^}]*)\}/);
    expect(authPageMatch).not.toBeNull();
    const authPageBody = authPageMatch![1];
    expect(authPageBody).toContain('height: 100%');
    expect(authPageBody).toContain('overflow-y: auto');
    expect(authPageBody).toContain('overflow-x: hidden');
    expect(authPageBody).toContain('overscroll-behavior: contain');
    expect(authPageBody).toContain('scrollbar-gutter: stable');

    const mobileGutterMatch = PLATFORM_GATEWAY_CSS.match(
      /@media\s*\(max-width:\s*700px\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.osmat-auth-page\s*\{([^}]*)\}[\s\S]*?\}/,
    );
    expect(mobileGutterMatch).not.toBeNull();
    expect(mobileGutterMatch![1]).toContain('scrollbar-gutter: auto');

    const authMainMatch = PLATFORM_GATEWAY_CSS.match(/\.osmat-auth-main\s*\{([^}]*)\}/);
    expect(authMainMatch).not.toBeNull();
    expect(authMainMatch![1]).toContain('flex: 1 0 auto');
  });
});
