/**
 * Osmat Config Backup URL Redaction & Merge-Restore Helpers (`config-backup-url-redaction.ts`):
 * - Shared zero-dependency URL credential redaction and merge-mode restore rules across server and web
 * - Uses only standard URL, URLSearchParams, and RegExp APIs
 *
 * Author: Tanner
 */
import { REDACTED_SECRET_PLACEHOLDER, type ConfigRestoreMode } from './config-backup.js';

export const SENSITIVE_KEY_RE =
  /(?:key|token|secret|pass|pwd|auth|cookie|cred|bearer|private|signature|cert|dsn|connection_string|(?:^|[-_])sig(?:$|[-_]))/i;
export const SENSITIVE_VALUE_RE =
  /^(?:bearer\s+\S+|basic\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|xox[baprs]-[a-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})/i;

const ENCODED_REDACTED_RE = /%5BREDACTED%5D/i;

export function hasRedactedPlaceholder(value: string): boolean {
  return value.includes(REDACTED_SECRET_PLACEHOLDER) || ENCODED_REDACTED_RE.test(value);
}

function unencodeRedactedPlaceholder(text: string): string {
  return text.replace(/%5BREDACTED%5D/gi, REDACTED_SECRET_PLACEHOLDER);
}

function redactKeyValueSegment(segment: string): { value: string; changed: boolean } {
  const params = new URLSearchParams(segment);
  const next = new URLSearchParams();
  let changed = false;
  for (const [k, v] of params.entries()) {
    const sensitive = Boolean(v.trim()) && (SENSITIVE_KEY_RE.test(k) || SENSITIVE_VALUE_RE.test(v.trim()));
    if (sensitive) {
      next.append(k, REDACTED_SECRET_PLACEHOLDER);
      changed = true;
    } else {
      next.append(k, v);
    }
  }
  return { value: unencodeRedactedPlaceholder(next.toString()), changed };
}

/**
 * Redacts basic-auth userinfo and sensitive query/hash parameters in URLs when `includeSecrets` is false.
 */
export function redactUrlSecrets(rawUrl: string, includeSecrets: boolean): string {
  if (includeSecrets) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    if (parsed.username !== '') {
      parsed.username = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.password !== '') {
      parsed.password = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.search) {
      const redactedQuery = redactKeyValueSegment(parsed.search.slice(1));
      if (redactedQuery.changed) {
        parsed.search = `?${redactedQuery.value}`;
        changed = true;
      }
    }
    if (parsed.hash.length > 1 && parsed.hash.includes('=')) {
      const redactedHash = redactKeyValueSegment(parsed.hash.slice(1));
      if (redactedHash.changed) {
        parsed.hash = `#${redactedHash.value}`;
        changed = true;
      }
    }
    return changed ? unencodeRedactedPlaceholder(parsed.toString()) : rawUrl;
  } catch {
    if (SENSITIVE_VALUE_RE.test(trimmed)) return REDACTED_SECRET_PLACEHOLDER;
    return rawUrl.replace(/([?&][^=&#]+=)([^&#]+)/g, (full, prefix: string, val: string) => {
      const key = prefix.slice(1, -1);
      if (val.trim() && (SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RE.test(val.trim()))) {
        return `${prefix}${REDACTED_SECRET_PLACEHOLDER}`;
      }
      return full;
    });
  }
}

function resolveRedactedKeyValueSegment(
  incomingSegment: string,
  existingSegment: string,
): { ok: true; value: string } | { ok: false } {
  const incParams = new URLSearchParams(incomingSegment);
  const prevParams = new URLSearchParams(existingSegment);
  const prevByKey = new Map<string, string[]>();
  for (const [k, v] of prevParams.entries()) {
    const list = prevByKey.get(k);
    if (list) list.push(v);
    else prevByKey.set(k, [v]);
  }
  const seen = new Map<string, number>();
  const next = new URLSearchParams();
  for (const [k, v] of incParams.entries()) {
    const idx = seen.get(k) ?? 0;
    seen.set(k, idx + 1);
    if (v === REDACTED_SECRET_PLACEHOLDER) {
      const prevVal = prevByKey.get(k)?.[idx];
      if (!prevVal || !prevVal.trim() || hasRedactedPlaceholder(prevVal)) return { ok: false };
      next.append(k, prevVal);
    } else if (hasRedactedPlaceholder(v)) {
      return { ok: false };
    } else {
      next.append(k, v);
    }
  }
  return { ok: true, value: next.toString() };
}

/**
 * Restores redacted URL credentials only in `merge` mode when origin and pathname match.
 */
export function resolveRedactedUrl(
  incomingUrl: string,
  existingUrl: string | undefined,
  mode: ConfigRestoreMode,
): { ok: true; value: string; hadRedacted: boolean } | { ok: false; hadRedacted: true } {
  if (!hasRedactedPlaceholder(incomingUrl)) return { ok: true, value: incomingUrl, hadRedacted: false };
  if (mode !== 'merge' || !existingUrl?.trim()) return { ok: false, hadRedacted: true };
  let incParsed: URL;
  let prevParsed: URL;
  try {
    incParsed = new URL(incomingUrl.trim());
    prevParsed = new URL(existingUrl.trim());
  } catch {
    return { ok: false, hadRedacted: true };
  }
  if (incParsed.origin !== prevParsed.origin || incParsed.pathname !== prevParsed.pathname) {
    return { ok: false, hadRedacted: true };
  }
  if (hasRedactedPlaceholder(incParsed.username)) {
    const prevUser = prevParsed.username;
    if (decodeURIComponent(incParsed.username) !== REDACTED_SECRET_PLACEHOLDER || !prevUser || hasRedactedPlaceholder(prevUser)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.username = prevUser;
  }
  if (hasRedactedPlaceholder(incParsed.password)) {
    const prevPass = prevParsed.password;
    if (decodeURIComponent(incParsed.password) !== REDACTED_SECRET_PLACEHOLDER || !prevPass || hasRedactedPlaceholder(prevPass)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.password = prevPass;
  }
  if (incParsed.search && hasRedactedPlaceholder(incParsed.search)) {
    const resolvedSearch = resolveRedactedKeyValueSegment(incParsed.search.slice(1), prevParsed.search.slice(1));
    if (!resolvedSearch.ok) return { ok: false, hadRedacted: true };
    incParsed.search = resolvedSearch.value ? `?${resolvedSearch.value}` : '';
  }
  if (incParsed.hash.length > 1 && hasRedactedPlaceholder(incParsed.hash)) {
    if (!incParsed.hash.includes('=') || !prevParsed.hash.includes('=')) return { ok: false, hadRedacted: true };
    const resolvedHash = resolveRedactedKeyValueSegment(incParsed.hash.slice(1), prevParsed.hash.slice(1));
    if (!resolvedHash.ok) return { ok: false, hadRedacted: true };
    incParsed.hash = resolvedHash.value ? `#${resolvedHash.value}` : '';
  }
  const resolved = incParsed.toString();
  if (hasRedactedPlaceholder(resolved)) return { ok: false, hadRedacted: true };
  return { ok: true, value: resolved, hadRedacted: true };
}
