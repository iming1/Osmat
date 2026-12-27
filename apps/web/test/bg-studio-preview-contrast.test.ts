import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hookStates: unknown[] = [];
const hookRefs: Array<{ current: unknown }> = [];
let stateCursor = 0;
let refCursor = 0;

function resetHooks() {
  hookStates.length = 0;
  hookRefs.length = 0;
  stateCursor = 0;
  refCursor = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const idx = stateCursor++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookStates[idx] = typeof next === 'function' ? (next as (prev: T) => T)(hookStates[idx] as T) : next;
      };
      return [hookStates[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const idx = refCursor++;
      if (!(idx in hookRefs)) {
        hookRefs[idx] = { current: initial };
      }
      return hookRefs[idx] as { current: T };
    },
    useContext<T>(ctx: { _currentValue?: T }) {
      return ctx._currentValue as T;
    },
    useEffect() {},
  };
});

import { SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import { isLightUltraGlassActive } from '../src/state/uiPrefsAppearance';

type Rgb = readonly [number, number, number];

function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function srgbToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function parseRgbaStops(gradient: string): Array<{ rgb: Rgb; alpha: number }> {
  const matches = [...gradient.matchAll(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/g)];
  return matches.map((m) => ({
    rgb: [Number(m[1]), Number(m[2]), Number(m[3])] as const,
    alpha: Number(m[4]),
  }));
}

function minGradientContrastOver(inkHex: string, gradient: string, backdropHex: string): number {
  const ink = hexToRgb(inkHex);
  const backdrop = hexToRgb(backdropHex);
  const stops = parseRgbaStops(gradient);
  expect(stops.length).toBeGreaterThanOrEqual(2);
  return Math.min(...stops.map((s) => contrastRatio(ink, compositeOver(s.rgb, s.alpha, backdrop))));
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node);
    collectElements(node.props.children as ReactNode, predicate, out);
  }
  return out;
}

function makePrefs(overrides: Partial<OsmatUiPreferences> = {}): OsmatUiPreferences {
  return {
    ...DEFAULT_UI_PREFS,
    ...overrides,
    background: {
      ...DEFAULT_UI_PREFS.background,
      ...(overrides.background ?? {}),
    },
    chat: {
      ...DEFAULT_UI_PREFS.chat,
      ...(overrides.chat ?? {}),
    },
  };
}

function renderSheet(
  resolvedTheme: 'light' | 'dark',
  prefs: OsmatUiPreferences,
  customMediaObjectUrl = '',
) {
  stateCursor = 0;
  refCursor = 0;
  const tree = SettingsBackgroundSheet({
    open: true,
    inline: true,
    resolvedTheme,
    onClose: () => {},
    prefs,
    updateUiPrefs: () => {},
    customMediaObjectUrl,
    setCustomMediaObjectUrl: () => {},
    onToast: () => {},
  });
  const preview = collectElements(tree, (el) => el.props.className === 'bg-studio-preview')[0]!;
  const card = collectElements(tree, (el) => el.props.className === 'bg-studio-glass-card')[0]!;
  const img = collectElements(tree, (el) => el.type === 'img')[0];
  const alert = collectElements(tree, (el) => el.props.role === 'alert')[0];
  expect(preview).toBeDefined();
  expect(card).toBeDefined();
  return {
    previewStyle: preview.props.style as Record<string, string>,
    cardStyle: card.props.style as Record<string, string>,
    img,
    alert,
  };
}

describe('Background Studio preview ink, scrim floor, and ultra-glass alignment', () => {
  beforeEach(() => {
    resetHooks();
  });

  it('activates isLightUltraGlassActive only for light non-solid default mode below alpha/veil thresholds', () => {
    expect(isLightUltraGlassActive(false, 'acrylic', { mode: 'default', glassAlpha: 0.30, veilPct: 14 })).toBe(true);
    expect(isLightUltraGlassActive(false, 'acrylic', { mode: 'media', glassAlpha: 0.30, veilPct: 14 })).toBe(false);
    expect(isLightUltraGlassActive(false, 'acrylic', { mode: 'default', glassAlpha: 0.36, veilPct: 14 })).toBe(false);
    expect(isLightUltraGlassActive(false, 'acrylic', { mode: 'default', glassAlpha: 0.30, veilPct: 35 })).toBe(false);
    expect(isLightUltraGlassActive(false, 'solid', { mode: 'default', glassAlpha: 0.30, veilPct: 14 })).toBe(false);
    expect(isLightUltraGlassActive(true, 'acrylic', { mode: 'default', glassAlpha: 0.30, veilPct: 14 })).toBe(false);
  });

  it('falls back to var(--remote-bg) and keeps >= 4.5:1 contrast when light-mode media is unconfigured', () => {
    for (const glassAlpha of [0.30, 0.00]) {
      resetHooks();
      const { previewStyle, cardStyle, img } = renderSheet('light', makePrefs({
        surfaceStyle: 'acrylic',
        background: { ...DEFAULT_UI_PREFS.background, mode: 'media', mediaExternalUrl: '', glassAlpha, veilPct: 14 },
      }));
      expect(img).toBeUndefined();
      expect(previewStyle.background).toBe('var(--remote-bg)');
      expect(cardStyle.color).toBe('#121821');
      expect(cardStyle.textShadow).toBe('none');
      expect(minGradientContrastOver(cardStyle.color, cardStyle.background, '#f7f4ee')).toBeGreaterThanOrEqual(4.5);
      expect(minGradientContrastOver(cardStyle.color, cardStyle.background, '#171926')).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('falls back to var(--remote-bg) and keeps >= 4.5:1 contrast when light-mode media fails to load', () => {
    const prefs = makePrefs({
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://example.com/broken-wallpaper.jpg',
        glassAlpha: 0.30,
        veilPct: 14,
      },
    });
    const initial = renderSheet('light', prefs);
    expect(initial.previewStyle.background).toBe('#171926');
    expect(initial.img).toBeDefined();
    expect(initial.alert).toBeUndefined();

    // Simulate image load failure
    (initial.img!.props.onError as () => void)();

    const failed = renderSheet('light', prefs);
    expect(failed.img).toBeUndefined();
    expect(failed.alert).toBeDefined();
    expect(failed.previewStyle.background).toBe('var(--remote-bg)');
    expect(failed.cardStyle.color).toBe('#121821');
    expect(failed.cardStyle.textShadow).toBe('none');
    expect(minGradientContrastOver(failed.cardStyle.color, failed.cardStyle.background, '#f7f4ee')).toBeGreaterThanOrEqual(4.5);
    expect(minGradientContrastOver(failed.cardStyle.color, failed.cardStyle.background, '#171926')).toBeGreaterThanOrEqual(4.5);
  });

  it('maintains >= 4.5:1 WCAG contrast over dark custom media even at low glassAlpha while still tracking slider opacity', () => {
    const lowAlpha = renderSheet('light', makePrefs({
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://example.com/night-photo.jpg',
        glassAlpha: 0.30,
        veilPct: 14,
      },
    }));
    expect(lowAlpha.cardStyle.color).toBe('#121821');
    expect(lowAlpha.cardStyle.textShadow).toBe('none');
    expect(minGradientContrastOver(lowAlpha.cardStyle.color, lowAlpha.cardStyle.background, '#000000')).toBeGreaterThanOrEqual(4.5);
    expect(minGradientContrastOver(lowAlpha.cardStyle.color, lowAlpha.cardStyle.background, '#171926')).toBeGreaterThanOrEqual(4.5);

    resetHooks();
    const zeroAlpha = renderSheet('light', makePrefs({
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://example.com/night-photo.jpg',
        glassAlpha: 0.00,
        veilPct: 14,
      },
    }));
    expect(minGradientContrastOver(zeroAlpha.cardStyle.color, zeroAlpha.cardStyle.background, '#000000')).toBeGreaterThanOrEqual(4.5);

    resetHooks();
    const highAlpha = renderSheet('light', makePrefs({
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://example.com/night-photo.jpg',
        glassAlpha: 0.80,
        veilPct: 14,
      },
    }));
    const zeroTop = parseRgbaStops(zeroAlpha.cardStyle.background)[0]!.alpha;
    const lowTop = parseRgbaStops(lowAlpha.cardStyle.background)[0]!.alpha;
    const highTop = parseRgbaStops(highAlpha.cardStyle.background)[0]!.alpha;
    expect(zeroTop).toBeLessThan(lowTop);
    expect(lowTop).toBeLessThan(highTop);
  });

  it('keeps #f8fafc ink on dark smoked glass for light default ultra-glass and dark media, and reverts with >= 4.5:1 contrast when veil >= 35%', () => {
    const lightDefault = renderSheet('light', makePrefs({
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.30, veilPct: 14 },
    }));
    expect(lightDefault.cardStyle.color).toBe('#f8fafc');
    expect(lightDefault.cardStyle.textShadow).not.toBe('none');
    expect(lightDefault.cardStyle.background).toContain('rgba(34, 39, 52, 0.25)');

    resetHooks();
    const lightDefaultHighVeil = renderSheet('light', makePrefs({
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.30, veilPct: 35 },
    }));
    expect(lightDefaultHighVeil.cardStyle.color).toBe('#121821');
    expect(lightDefaultHighVeil.cardStyle.textShadow).toBe('none');
    expect(minGradientContrastOver(lightDefaultHighVeil.cardStyle.color, lightDefaultHighVeil.cardStyle.background, '#171926')).toBeGreaterThanOrEqual(4.5);

    resetHooks();
    const darkMedia = renderSheet('dark', makePrefs({
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'media', glassAlpha: 0.30, veilPct: 14 },
    }));
    expect(darkMedia.cardStyle.color).toBe('#f8fafc');
    expect(darkMedia.cardStyle.textShadow).not.toBe('none');
    expect(darkMedia.cardStyle.background).toContain('rgba(34, 39, 52, 0.25)');
  });
});
