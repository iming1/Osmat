/**
 * Osmat — Pure Keyboard Shortcut Override Sanitization, Recording, Conflict & Matching (`shortcutKeybindings.ts`).
 * Keeps `uiPreferences.ts` and `globalShortcutGuard.ts` modular and well under the 800-line ceiling.
 * Author: Tanner
 */
import {
  KEYBOARD_SHORTCUTS,
  detectShortcutPlatform,
  type ShortcutEntry,
  type ShortcutKeyToken,
  type ShortcutPlatform,
} from '../constants/keyboardShortcuts';

export interface ShortcutOverride {
  readonly binding?: readonly ShortcutKeyToken[];
  readonly enabled?: boolean;
}

export type ShortcutKeybindingsMap = Readonly<Record<string, ShortcutOverride>>;

export interface ResolvedShortcutEntry extends ShortcutEntry {
  readonly defaultBindings: readonly (readonly ShortcutKeyToken[])[];
  readonly enabled: boolean;
  readonly customized: boolean;
}

export interface ShortcutConflict {
  readonly entryId: string;
  readonly entry: ResolvedShortcutEntry;
}

export interface ShortcutMutationResult {
  readonly ok: boolean;
  readonly keybindings: ShortcutKeybindingsMap;
  readonly conflict?: ShortcutConflict;
  readonly combo?: readonly ShortcutKeyToken[];
}

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

const MODIFIER_ORDER: readonly ShortcutKeyToken[] = ['Mod', 'Ctrl', 'Alt', 'Shift'];
const MODIFIER_SET = new Set<string>(MODIFIER_ORDER);
const FUNCTION_KEYS = new Set<string>([
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);
const ALLOWED_PRIMARY_KEYS = new Set<string>([
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)),
  ...Array.from({ length: 10 }, (_, i) => String(i)),
  '/', '.', ',', ';', "'", '[', ']', '\\', '-', '=', '`',
  'Space', 'Backspace', 'Delete',
  ...FUNCTION_KEYS,
]);

const CODE_TO_TOKEN: Readonly<Record<string, ShortcutKeyToken>> = {
  Slash: '/',
  Period: '.',
  Comma: ',',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
};

const LONE_MODIFIER_KEYS = new Set([
  'Control', 'Meta', 'Alt', 'Shift', 'OS', 'AltGraph', 'Dead', 'Process', 'Unidentified',
]);

export const CUSTOMIZABLE_SHORTCUT_IDS: ReadonlySet<string> = new Set(
  KEYBOARD_SHORTCUTS.filter((entry) => entry.customizable).map((entry) => entry.id),
);

const ENTRY_BY_ID: ReadonlyMap<string, ShortcutEntry> = new Map(
  KEYBOARD_SHORTCUTS.map((entry) => [entry.id, entry]),
);

function combosExactEqual(
  a: readonly ShortcutKeyToken[],
  b: readonly ShortcutKeyToken[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface PlatformModifierState {
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

function modifiersFromCombo(
  combo: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform,
): PlatformModifierState {
  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  for (const token of combo) {
    if (token === 'Mod') mod = true;
    else if (token === 'Ctrl') {
      if (platform === 'mac') ctrl = true;
      else mod = true;
    } else if (token === 'Alt') alt = true;
    else if (token === 'Shift') shift = true;
  }
  return { mod, ctrl, alt, shift };
}

function modifiersFromEvent(
  event: Pick<ShortcutKeyEventLike, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  platform: ShortcutPlatform,
): PlatformModifierState {
  if (platform === 'mac') {
    return {
      mod: Boolean(event.metaKey),
      ctrl: Boolean(event.ctrlKey),
      alt: Boolean(event.altKey),
      shift: Boolean(event.shiftKey),
    };
  }
  return {
    mod: Boolean(event.ctrlKey || event.metaKey),
    ctrl: false,
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
  };
}

function modifierStateToTokens(mods: PlatformModifierState): ShortcutKeyToken[] {
  const tokens: ShortcutKeyToken[] = [];
  if (mods.mod) tokens.push('Mod');
  if (mods.ctrl) tokens.push('Ctrl');
  if (mods.alt) tokens.push('Alt');
  if (mods.shift) tokens.push('Shift');
  return tokens;
}

function matchesPlatformModifiers(
  event: Pick<ShortcutKeyEventLike, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  combo: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform,
): boolean {
  const eventMods = modifiersFromEvent(event, platform);
  const comboMods = modifiersFromCombo(combo, platform);
  if (eventMods.alt !== comboMods.alt || eventMods.shift !== comboMods.shift) return false;
  if (platform === 'mac') {
    return eventMods.mod === comboMods.mod && eventMods.ctrl === comboMods.ctrl;
  }
  if (combo.includes('Ctrl') && !combo.includes('Mod')) {
    return Boolean(event.ctrlKey && !event.metaKey);
  }
  return eventMods.mod === comboMods.mod;
}

function canonicalConflictKey(
  combo: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform,
): string {
  const mods = modifiersFromCombo(combo, platform);
  const primary = combo.find((token) => !MODIFIER_SET.has(token)) ?? '';
  return [...modifierStateToTokens(mods), primary].join('+');
}

export function normalizeShortcutCombo(raw: unknown): ShortcutKeyToken[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5) return null;
  const mods = new Set<ShortcutKeyToken>();
  let primary: ShortcutKeyToken | null = null;
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    if (MODIFIER_SET.has(item)) {
      mods.add(item as ShortcutKeyToken);
    } else if (ALLOWED_PRIMARY_KEYS.has(item)) {
      if (primary !== null) return null;
      primary = item as ShortcutKeyToken;
    } else {
      return null;
    }
  }
  if (!primary) return null;
  const hasPrimaryModifier = mods.has('Mod') || mods.has('Ctrl') || mods.has('Alt');
  if (!hasPrimaryModifier && !FUNCTION_KEYS.has(primary)) return null;
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, primary];
}

export function sanitizeShortcutKeybindings(
  raw: unknown,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutKeybindingsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const parsed: Record<string, ShortcutOverride> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!CUSTOMIZABLE_SHORTCUT_IDS.has(id)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const candidate = value as { binding?: unknown; enabled?: unknown };
    const entry = ENTRY_BY_ID.get(id);
    if (!entry) continue;
    const normalizedBinding = candidate.binding !== undefined
      ? normalizeShortcutCombo(candidate.binding)
      : null;
    const isDefaultSingle =
      normalizedBinding !== null &&
      entry.bindings.length === 1 &&
      combosExactEqual(normalizedBinding, entry.bindings[0]!);
    const binding = normalizedBinding && !isDefaultSingle ? normalizedBinding : undefined;
    const disabled = candidate.enabled === false;
    if (binding && disabled) {
      parsed[id] = { binding, enabled: false };
    } else if (binding) {
      parsed[id] = { binding };
    } else if (disabled) {
      parsed[id] = { enabled: false };
    }
  }

  // Pass 1: reserve canonical keys of all enabled entries using default bindings.
  const usedKeys = new Set<string>();
  for (const entry of KEYBOARD_SHORTCUTS) {
    const override = entry.customizable ? parsed[entry.id] : undefined;
    if (override?.enabled === false || override?.binding) continue;
    for (const combo of entry.bindings) {
      usedKeys.add(canonicalConflictKey(combo, platform));
    }
  }

  // Pass 2: validate enabled custom bindings in registry order, dropping conflicts cleanly.
  const result: Record<string, ShortcutOverride> = {};
  for (const entry of KEYBOARD_SHORTCUTS) {
    if (!entry.customizable) continue;
    const override = parsed[entry.id];
    if (!override) continue;
    if (override.enabled === false || !override.binding) {
      result[entry.id] = override;
      continue;
    }
    const key = canonicalConflictKey(override.binding, platform);
    if (!usedKeys.has(key)) {
      usedKeys.add(key);
      result[entry.id] = override;
      continue;
    }
    const defaultKeys = entry.bindings.map((combo) => canonicalConflictKey(combo, platform));
    if (defaultKeys.some((defaultKey) => usedKeys.has(defaultKey))) {
      result[entry.id] = { enabled: false };
    } else {
      for (const defaultKey of defaultKeys) usedKeys.add(defaultKey);
    }
  }
  return result;
}

export function resolveShortcutEntry(
  id: string,
  keybindings?: ShortcutKeybindingsMap,
): ResolvedShortcutEntry | undefined {
  const entry = ENTRY_BY_ID.get(id);
  if (!entry) return undefined;
  const override = entry.customizable && keybindings ? keybindings[id] : undefined;
  const normalizedBinding = override?.binding ? normalizeShortcutCombo(override.binding) : null;
  const enabled = override?.enabled !== false;
  const customized = Boolean(
    override && (
      override.enabled === false ||
      (normalizedBinding && !(entry.bindings.length === 1 && combosExactEqual(normalizedBinding, entry.bindings[0]!)))
    ),
  );
  return {
    ...entry,
    bindings: normalizedBinding ? [normalizedBinding] : entry.bindings,
    defaultBindings: entry.bindings,
    enabled,
    customized,
  };
}

export function resolveShortcutEntries(
  keybindings?: ShortcutKeybindingsMap,
): ResolvedShortcutEntry[] {
  return KEYBOARD_SHORTCUTS.map((entry) => resolveShortcutEntry(entry.id, keybindings)!);
}

function eventCodeToPrimaryToken(code?: string): ShortcutKeyToken | null {
  if (!code) return null;
  if (code.length === 4 && code.startsWith('Key')) {
    const ch = code.slice(3).toUpperCase();
    if (ch >= 'A' && ch <= 'Z') return ch as ShortcutKeyToken;
  }
  if (code.length === 6 && code.startsWith('Digit')) {
    const d = code.slice(5);
    if (d >= '0' && d <= '9') return d as ShortcutKeyToken;
  }
  if (FUNCTION_KEYS.has(code)) return code as ShortcutKeyToken;
  return CODE_TO_TOKEN[code] ?? null;
}

function eventKeyToPrimaryToken(key: string): ShortcutKeyToken | null {
  if (!key || LONE_MODIFIER_KEYS.has(key)) return null;
  if (key === ' ') return 'Space';
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (ALLOWED_PRIMARY_KEYS.has(upper)) return upper as ShortcutKeyToken;
    if (ALLOWED_PRIMARY_KEYS.has(key)) return key as ShortcutKeyToken;
    return null;
  }
  if (ALLOWED_PRIMARY_KEYS.has(key)) return key as ShortcutKeyToken;
  return null;
}

export function isLoneModifierEvent(event: Pick<ShortcutKeyEventLike, 'key'>): boolean {
  return LONE_MODIFIER_KEYS.has(event.key);
}

export function eventToShortcutCombo(
  event: ShortcutKeyEventLike,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutKeyToken[] | null {
  if (event.isComposing || isLoneModifierEvent(event)) return null;
  const primary = eventCodeToPrimaryToken(event.code) ?? eventKeyToPrimaryToken(event.key);
  if (!primary) return null;
  const tokens = [...modifierStateToTokens(modifiersFromEvent(event, platform)), primary];
  return normalizeShortcutCombo(tokens);
}

export function matchesShortcutCombo(
  event: ShortcutKeyEventLike,
  combo: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform = detectShortcutPlatform(),
): boolean {
  if (event.isComposing) return false;
  const primaryToken = combo.find((token) => !MODIFIER_SET.has(token));
  if (!primaryToken) return false;
  if (!matchesPlatformModifiers(event, combo, platform)) return false;

  const eventPrimary = eventCodeToPrimaryToken(event.code) ?? eventKeyToPrimaryToken(event.key);
  return eventPrimary === primaryToken;
}

export function findShortcutConflict(
  targetId: string,
  combo: readonly ShortcutKeyToken[],
  keybindings?: ShortcutKeybindingsMap,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutConflict | null {
  const normalized = normalizeShortcutCombo(combo);
  if (!normalized) return null;
  const targetKey = canonicalConflictKey(normalized, platform);
  const resolved = resolveShortcutEntries(keybindings);
  for (const entry of resolved) {
    if (entry.id === targetId || !entry.enabled) continue;
    if (entry.bindings.some((existing) => canonicalConflictKey(existing, platform) === targetKey)) {
      return { entryId: entry.id, entry };
    }
  }
  return null;
}

function findCombosConflict(
  entryId: string,
  combos: readonly (readonly ShortcutKeyToken[])[],
  current: ShortcutKeybindingsMap,
  platform: ShortcutPlatform,
): { conflict: ShortcutConflict; combo: readonly ShortcutKeyToken[] } | null {
  for (const combo of combos) {
    const conflict = findShortcutConflict(entryId, combo, current, platform);
    if (conflict) return { conflict, combo };
  }
  return null;
}

export function setShortcutEnabled(
  entryId: string,
  enabled: boolean,
  keybindings?: ShortcutKeybindingsMap,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutMutationResult {
  const current = sanitizeShortcutKeybindings(keybindings, platform);
  const entry = ENTRY_BY_ID.get(entryId);
  if (!entry || !CUSTOMIZABLE_SHORTCUT_IDS.has(entryId)) return { ok: true, keybindings: current };
  if (enabled) {
    const targetCombos = current[entryId]?.binding ? [current[entryId]!.binding!] : entry.bindings;
    const hit = findCombosConflict(entryId, targetCombos, current, platform);
    if (hit) {
      return { ok: false, keybindings: current, conflict: hit.conflict, combo: hit.combo };
    }
  }
  const next = sanitizeShortcutKeybindings(
    {
      ...current,
      [entryId]: { ...current[entryId], enabled },
    },
    platform,
  );
  return { ok: true, keybindings: next };
}

export function resetShortcutEntry(
  entryId: string,
  keybindings?: ShortcutKeybindingsMap,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutMutationResult {
  const current = sanitizeShortcutKeybindings(keybindings, platform);
  const entry = ENTRY_BY_ID.get(entryId);
  if (!entry || !CUSTOMIZABLE_SHORTCUT_IDS.has(entryId)) return { ok: true, keybindings: current };
  const hit = findCombosConflict(entryId, entry.bindings, current, platform);
  if (hit) {
    return { ok: false, keybindings: current, conflict: hit.conflict, combo: hit.combo };
  }
  const rest: Record<string, ShortcutOverride> = { ...current };
  delete rest[entryId];
  const next = sanitizeShortcutKeybindings(rest, platform);
  return { ok: true, keybindings: next };
}

export function formatAriaKeyshortcuts(
  combo: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  return combo
    .map((token) => {
      if (token === 'Mod') return platform === 'mac' ? 'Meta' : 'Control';
      if (token === 'Ctrl') return 'Control';
      return token;
    })
    .join('+');
}

// Lightweight snapshot bridge so leaf controls (e.g. ComposerModelControl) stay in sync with uiPreferences.
let currentKeybindingsSnapshot: ShortcutKeybindingsMap = {};
const keybindingListeners = new Set<() => void>();

export function getShortcutKeybindingsSnapshot(): ShortcutKeybindingsMap {
  return currentKeybindingsSnapshot;
}

export function syncShortcutKeybindingsSnapshot(next?: ShortcutKeybindingsMap): void {
  currentKeybindingsSnapshot = sanitizeShortcutKeybindings(next);
  for (const listener of keybindingListeners) listener();
}

export function subscribeShortcutKeybindings(listener: () => void): () => void {
  keybindingListeners.add(listener);
  return () => {
    keybindingListeners.delete(listener);
  };
}
