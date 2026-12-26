/**
 * Zero-dependency Accent Palette & DOM Token Helper (`accentTokens.ts`).
 * Shared by `osmatTheme.ts` (pre-auth gateway cold-start path) and `uiPrefsAppearance.ts`
 * so TypeScript maintains a single palette definition without pulling heavy UI modules
 * into the gateway entry chunk.
 * Author: Tanner
 */
export type AccentPresetId = 'osmanthus' | 'forest' | 'teal' | 'blue' | 'violet' | 'amber' | 'rose';

export interface AccentPaletteTokens {
  swatch: string;
  lightFill: string;
  lightInk: string;
  lightHover: string;
  lightSoft: string;
  lightBubble: string;
  lightBubbleBorder: string;
  darkFill: string;
  darkInk: string;
  darkHover: string;
  darkSoft: string;
  darkBubble: string;
  darkBubbleBorder: string;
}

export const ACCENT_PALETTES: Record<AccentPresetId, AccentPaletteTokens> = {
  osmanthus: {
    swatch: '#c96a2b',
    lightFill: '#b8591e', lightInk: '#9e4812', lightHover: '#9f4a16', lightSoft: 'rgba(184, 89, 30, 0.12)', lightBubble: '#f7ece0', lightBubbleBorder: '#e8d1b8',
    darkFill: '#e08b52', darkInk: '#f2ae72', darkHover: '#ea9d64', darkSoft: 'rgba(224, 139, 82, 0.17)', darkBubble: '#2e231a', darkBubbleBorder: '#4d3928',
  },
  forest: {
    swatch: '#267861',
    lightFill: '#267861', lightInk: '#1f6a57', lightHover: '#1d5e4c', lightSoft: 'rgba(38, 120, 97, 0.12)', lightBubble: '#e5f3ec', lightBubbleBorder: '#c5e0d4',
    darkFill: '#5cb870', darkInk: '#8ee5a1', darkHover: '#73cd94', darkSoft: 'rgba(115, 205, 148, 0.16)', darkBubble: '#1a2b22', darkBubbleBorder: '#2c4637',
  },
  teal: {
    swatch: '#0c7792',
    lightFill: '#0c7792', lightInk: '#095f75', lightHover: '#085266', lightSoft: 'rgba(12, 119, 146, 0.12)', lightBubble: '#e3f4f8', lightBubbleBorder: '#bce1ea',
    darkFill: '#22d3ee', darkInk: '#67e8f9', darkHover: '#38bdf8', darkSoft: 'rgba(34, 211, 238, 0.16)', darkBubble: '#142930', darkBubbleBorder: '#234752',
  },
  blue: {
    swatch: '#2f6bf5',
    lightFill: '#2f6bf5', lightInk: '#1f56d6', lightHover: '#1d4ed8', lightSoft: 'rgba(47, 107, 245, 0.12)', lightBubble: '#e8effe', lightBubbleBorder: '#c6d8fc',
    darkFill: '#6094ff', darkInk: '#93b8ff', darkHover: '#7aa5ff', darkSoft: 'rgba(96, 148, 255, 0.16)', darkBubble: '#17233b', darkBubbleBorder: '#293e66',
  },
  violet: {
    swatch: '#7c3aed',
    lightFill: '#7c3aed', lightInk: '#6d28d9', lightHover: '#5b21b6', lightSoft: 'rgba(124, 58, 237, 0.12)', lightBubble: '#f0eafe', lightBubbleBorder: '#d8c8fc',
    darkFill: '#a78bfa', darkInk: '#c4b5fd', darkHover: '#b69dfc', darkSoft: 'rgba(167, 139, 250, 0.16)', darkBubble: '#241c38', darkBubbleBorder: '#3c2e5e',
  },
  amber: {
    swatch: '#c25e0e',
    lightFill: '#b8590d', lightInk: '#9a4706', lightHover: '#853c05', lightSoft: 'rgba(194, 94, 14, 0.12)', lightBubble: '#fcf0e3', lightBubbleBorder: '#f0d4b6',
    darkFill: '#f59e0b', darkInk: '#fcd34d', darkHover: '#fbbf24', darkSoft: 'rgba(245, 158, 11, 0.16)', darkBubble: '#302312', darkBubbleBorder: '#523b1c',
  },
  rose: {
    swatch: '#be2970',
    lightFill: '#be2970', lightInk: '#9d1757', lightHover: '#831849', lightSoft: 'rgba(190, 41, 112, 0.12)', lightBubble: '#fce8f1', lightBubbleBorder: '#f2c4da',
    darkFill: '#f472b6', darkInk: '#f9a8d4', darkHover: '#f68cc3', darkSoft: 'rgba(244, 114, 182, 0.16)', darkBubble: '#331a27', darkBubbleBorder: '#572b42',
  },
};

export function isAccentPresetId(raw: unknown): raw is AccentPresetId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, raw);
}

export function resolveAccentPresetId(raw: unknown): AccentPresetId {
  return isAccentPresetId(raw) ? raw : 'osmanthus';
}

export function applyAccentTokensToStyle(
  style: Pick<CSSStyleDeclaration, 'setProperty'> | null | undefined,
  resolvedTheme: 'light' | 'dark',
  rawAccentId: unknown,
  isUltraGlass: boolean,
): { accentId: AccentPresetId; palette: AccentPaletteTokens } {
  const accentId = resolveAccentPresetId(rawAccentId);
  const palette = ACCENT_PALETTES[accentId];
  const isDark = resolvedTheme === 'dark';

  if (style && typeof style.setProperty === 'function') {
    style.setProperty('--osmat-light-clay-ink', palette.lightInk);
    style.setProperty('--osmat-light-clay-soft', palette.lightSoft);
    style.setProperty('--cds-clay', isDark ? palette.darkFill : palette.lightFill);
    style.setProperty('--cds-clay-ink', isDark || isUltraGlass ? palette.darkInk : palette.lightInk);
    style.setProperty('--cds-clay-hover', isDark ? palette.darkHover : palette.lightHover);
    style.setProperty('--cds-clay-soft', isDark || isUltraGlass ? palette.darkSoft : palette.lightSoft);
    style.setProperty('--cds-on-clay', isDark ? '#0b1410' : '#ffffff');
    style.setProperty('--remote-accent', isDark ? palette.darkFill : palette.lightFill);
    style.setProperty('--accent-primary', isDark ? palette.darkFill : palette.lightFill);
    style.setProperty('--remote-selected', isDark || isUltraGlass ? palette.darkSoft : palette.lightSoft);
    style.setProperty('--remote-user-msg-bg', isDark ? palette.darkBubble : palette.lightBubble);
    style.setProperty('--remote-user-msg-border', isDark ? palette.darkBubbleBorder : palette.lightBubbleBorder);
  }

  return { accentId, palette };
}
