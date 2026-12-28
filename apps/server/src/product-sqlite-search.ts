/**
 * Osmat Embedded SQLite Session Search SQL, Query Planning & Snippet Helpers (`product-sqlite-search.ts`).
 * Extracted from `product-sqlite.ts` and `product-sqlite-schema.ts` to keep every module cohesive and below line limits.
 * Author: Tanner
 */

import type { SqliteDatabaseLike, SqliteStatementLike } from './product-sqlite-schema.js';
import {
  hasActiveSearchFilters,
  normalizeHitsPerSession,
  type SessionSearchOptions,
  type SessionSearchRole,
} from './product-search-params.js';

export type { SessionSearchOptions, SessionSearchRole };

export interface SessionSearchMatch {
  entryId?: string;
  role?: string;
  snippet: string;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: string;
  entryId?: string;
  role?: string;
  snippet: string;
  matchCount?: number;
  matches?: SessionSearchMatch[];
}

export interface SessionSearchPlan {
  mode: 'fts' | 'fts-like' | 'like';
  ftsQuery: string;
  likePattern: string;
}

export const SQL_SEARCH_SESSIONS_FTS = `
  WITH matched AS (
    SELECT
      f.session_id,
      MAX(f.rowid) AS best_rowid
    FROM session_fts f
    WHERE session_fts MATCH ?
    GROUP BY f.session_id
  ),
  paged AS (
    SELECT
      m.session_id,
      m.best_rowid,
      s.title,
      s.updated_at,
      s.pinned
    FROM matched m
    JOIN sessions s ON s.session_id = m.session_id
    ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
    LIMIT ? OFFSET ?
  )
  SELECT
    p.session_id,
    CASE WHEN p.best_rowid > 0 THEN e.entry_id ELSE '__title__' END AS entry_id,
    p.title,
    p.updated_at,
    e.payload_json
  FROM paged p
  LEFT JOIN session_entries e ON p.best_rowid > 0 AND e.row_id = p.best_rowid
  ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC
`;

const SAFE_ENTRY_CONTENT_SQL = `CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json, '$.content') END`;

export function buildSearchSessionsFtsLikeSql(lowerFn: 'unicode_lower' | 'lower' = 'unicode_lower'): string {
  return `
  WITH matched AS (
    SELECT
      e.session_id,
      MAX(e.row_id) AS best_rowid
    FROM session_fts f
    JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid
    WHERE session_fts MATCH ?
      AND ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'
    GROUP BY e.session_id
  ),
  paged AS (
    SELECT
      s.session_id,
      s.title,
      s.updated_at,
      s.last_preview,
      s.pinned,
      m.best_rowid
    FROM sessions s
    LEFT JOIN matched m ON m.session_id = s.session_id
    WHERE ${lowerFn}(s.title) LIKE ? ESCAPE '\\'
       OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\'
       OR m.session_id IS NOT NULL
    ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
    LIMIT ? OFFSET ?
  )
  SELECT
    p.session_id,
    p.title,
    p.updated_at,
    p.last_preview,
    e.entry_id AS matched_entry_id,
    ${SAFE_ENTRY_CONTENT_SQL} AS matched_content
  FROM paged p
  LEFT JOIN session_entries e ON p.best_rowid IS NOT NULL AND e.row_id = p.best_rowid
  ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC
`;
}

export function buildSearchSessionsLikeSql(lowerFn: 'unicode_lower' | 'lower' = 'unicode_lower'): string {
  return `
  SELECT
    s.session_id,
    s.title,
    s.updated_at,
    s.last_preview,
    m.entry_id AS matched_entry_id,
    m.matched_content
  FROM sessions s
  LEFT JOIN (
    SELECT
      e.session_id,
      e.entry_id,
      ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
      ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC) AS rn
    FROM session_entries e
    WHERE ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'
  ) m ON m.session_id = s.session_id AND m.rn = 1
  WHERE ${lowerFn}(s.title) LIKE ? ESCAPE '\\'
     OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\'
     OR m.session_id IS NOT NULL
  ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
  LIMIT ? OFFSET ?
`;
}

export function tokenizeForFts(raw: string): string {
  // Insert spaces around CJK unified ideographs so SQLite unicode61 indexes CJK fast without heavy trigram write amplification
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(raw)
    ? raw.replace(/([\u3400-\u9fff\uf900-\ufaff])/g, ' $1 ')
    : raw;
}

export function buildFtsMatchQuery(raw: string): string {
  const segments = raw.trim().split(/\s+/).filter(Boolean);
  if (segments.length === 0) return '';
  const phrases: string[] = [];
  for (const segment of segments) {
    if (!/[\p{L}\p{N}]/u.test(segment)) continue;
    const tokenized = tokenizeForFts(segment).replace(/\s+/g, ' ').trim();
    if (!tokenized) continue;
    phrases.push(`"${tokenized.replace(/"/g, '""')}"`);
  }
  return phrases.join(' ');
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function requiresLikeFallback(raw: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(raw)) return true;
  return /[^\p{L}\p{N}\p{M}\s]/u.test(raw);
}

const GUARANTEED_FTS_BOUNDARY_RE = /^[\x01-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f\u3400-\u9fff\uf900-\ufaff]$/;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
const CJK_ANCHOR_RE = /[\u4e00-\u9fcc]+/g;

function isGuaranteedFtsBoundary(ch: string | undefined): boolean {
  return ch !== undefined && GUARANTEED_FTS_BOUNDARY_RE.test(ch);
}

/**
 * Builds an FTS5 `unicode61` pre-filter query that is a guaranteed superset of
 * `lower(content) LIKE '%raw%' ESCAPE '\'`.
 *
 * Only ASCII tokens (`[A-Za-z0-9]{2,}`) preceded by a guaranteed `unicode61`
 * boundary (ASCII non-alphanumeric or CJK ideograph spaced by `tokenizeForFts`)
 * and BMP CJK runs (`U+4E00..U+9FCC`, always space-isolated by `tokenizeForFts`)
 * are used as anchors. Returns `''` when no safe anchor exists (e.g. `100%`,
 * `abc_`, `🚀`, `%%`) so callers fall back to full `stSearchLike`.
 */
export function buildFtsLikePrefilterQuery(raw: string): string {
  const anchors: string[] = [];
  const seen = new Set<string>();
  const addAnchor = (term: string): void => {
    if (seen.has(term)) return;
    seen.add(term);
    anchors.push(term);
  };

  for (const match of raw.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0];
    const start = match.index ?? 0;
    const end = start + token.length;
    if (token.length < 2 || start === 0 || !isGuaranteedFtsBoundary(raw[start - 1])) continue;
    const exact = end < raw.length && isGuaranteedFtsBoundary(raw[end]);
    const lower = token.toLowerCase();
    addAnchor(exact ? `"${lower}"` : `"${lower}"*`);
  }

  for (const match of raw.matchAll(CJK_ANCHOR_RE)) {
    addAnchor(`"${match[0].split('').join(' ')}"`);
  }

  return anchors.join(' ');
}

export function buildSessionSearchPlan(cleanQuery: string, ftsEnabled: boolean): SessionSearchPlan {
  const likePattern = `%${escapeLikePattern(cleanQuery.toLowerCase())}%`;
  if (!ftsEnabled) return { mode: 'like', ftsQuery: '', likePattern };
  if (requiresLikeFallback(cleanQuery)) {
    const ftsQuery = buildFtsLikePrefilterQuery(cleanQuery);
    return ftsQuery
      ? { mode: 'fts-like', ftsQuery, likePattern }
      : { mode: 'like', ftsQuery: '', likePattern };
  }
  const ftsQuery = buildFtsMatchQuery(cleanQuery);
  if (!ftsQuery) return { mode: 'like', ftsQuery: '', likePattern };
  return { mode: 'fts', ftsQuery, likePattern };
}

export function extractEntryContent(payloadJson: unknown): string {
  if (typeof payloadJson !== 'string' || !payloadJson) return '';
  try {
    const parsed = JSON.parse(payloadJson) as { content?: unknown };
    return typeof parsed?.content === 'string' ? parsed.content : '';
  } catch {
    return '';
  }
}

function adjustSurrogateBounds(text: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s += 1;
  }
  if (e > s && e < text.length) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e -= 1;
  }
  return [s, e];
}

export function extractRawSnippet(rawText: string, query: string, maxLen = 180): string {
  const cleanText = rawText.replace(/\s+/g, ' ').trim();
  if (!cleanText || maxLen <= 0) return '';
  if (cleanText.length <= maxLen) return cleanText;

  const lowerText = cleanText.toLowerCase();
  const cleanQuery = query.replace(/\s+/g, ' ').trim().toLowerCase();
  let matchIdx = cleanQuery ? lowerText.indexOf(cleanQuery) : -1;
  let matchLen = matchIdx >= 0 ? cleanQuery.length : 0;

  if (matchIdx < 0 && cleanQuery) {
    const terms = cleanQuery.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const term of terms) {
      const idx = lowerText.indexOf(term);
      if (idx >= 0) {
        matchIdx = idx;
        matchLen = term.length;
        break;
      }
    }
  }

  if (matchIdx < 0) {
    const budget = Math.max(1, maxLen - 1);
    const [, end] = adjustSurrogateBounds(cleanText, 0, Math.min(cleanText.length, budget));
    return `${cleanText.slice(0, end)}…`;
  }

  let start = Math.max(0, matchIdx - Math.floor(Math.max(0, maxLen - matchLen) / 2));
  let end = Math.min(cleanText.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }

  const hasPrefix = start > 0;
  const hasSuffix = end < cleanText.length;
  const ellipsisCount = (hasPrefix ? 1 : 0) + (hasSuffix ? 1 : 0);
  if (ellipsisCount > 0 && end - start > maxLen - ellipsisCount) {
    const trim = end - start - (maxLen - ellipsisCount);
    const trimLeft = hasPrefix ? Math.ceil(trim / 2) : 0;
    const trimRight = trim - trimLeft;
    start = Math.min(matchIdx, start + trimLeft);
    end = Math.max(matchIdx + Math.min(matchLen, maxLen - ellipsisCount), end - trimRight);
    if (end - start > maxLen - ellipsisCount) {
      end = start + (maxLen - ellipsisCount);
    }
  }

  const [safeStart, safeEnd] = adjustSurrogateBounds(cleanText, start, end);
  return `${hasPrefix ? '…' : ''}${cleanText.slice(safeStart, safeEnd)}${hasSuffix ? '…' : ''}`;
}

export function rowToFtsSearchHit(row: Record<string, unknown>, cleanQuery: string): SessionSearchHit {
  const title = String(row.title ?? '');
  const isTitleHit = typeof row.entry_id !== 'string' || !row.entry_id || row.entry_id === '__title__';
  const rawText = isTitleHit ? title : extractEntryContent(row.payload_json) || title;
  return {
    sessionId: String(row.session_id),
    title,
    updatedAt: String(row.updated_at ?? ''),
    ...(!isTitleHit ? { entryId: String(row.entry_id) } : {}),
    snippet: extractRawSnippet(rawText, cleanQuery, 180),
  };
}

export function rowToLikeSearchHit(row: Record<string, unknown>, cleanQuery: string): SessionSearchHit {
  const title = String(row.title ?? '');
  const preview = String(row.last_preview ?? '');
  const matchedEntryId = typeof row.matched_entry_id === 'string' && row.matched_entry_id
    ? row.matched_entry_id
    : undefined;
  const matchedContent = typeof row.matched_content === 'string' ? row.matched_content : '';
  const rawText = matchedEntryId && matchedContent
    ? matchedContent
    : title.toLowerCase().includes(cleanQuery.toLowerCase())
      ? title
      : preview || title;
  return {
    sessionId: String(row.session_id),
    title,
    updatedAt: String(row.updated_at ?? ''),
    ...(matchedEntryId ? { entryId: matchedEntryId } : {}),
    snippet: extractRawSnippet(rawText, cleanQuery, 180),
  };
}

function buildRolePredicateSql(role: SessionSearchRole | undefined, alias = 'e'): string {
  if (!role) return '';
  if (role === 'user') return `${alias}.kind = 'user'`;
  if (role === 'assistant') return `${alias}.kind = 'assistant'`;
  return `${alias}.kind IN ('tool_call', 'tool_result')`;
}

function buildSessionFilterClauses(options: SessionSearchOptions): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.includeArchived === false) {
    clauses.push('s.archived = 0');
  }
  if (options.workspacePath) {
    clauses.push('s.workspace_path = ?');
    params.push(options.workspacePath);
  }
  if (options.groupId) {
    clauses.push('s.group_id = ?');
    params.push(options.groupId);
  }
  if (options.modelId) {
    clauses.push('s.model_id = ?');
    params.push(options.modelId);
  }
  if (options.updatedAfter) {
    clauses.push('s.updated_at >= ?');
    params.push(options.updatedAfter);
  }
  return { clauses, params };
}

function groupMultiHitRows(
  rows: readonly Record<string, unknown>[],
  cleanQuery: string,
  fromPayloadJson: boolean,
): SessionSearchHit[] {
  const grouped = new Map<string, SessionSearchHit>();
  for (const row of rows) {
    const sessionId = String(row.session_id);
    const title = String(row.title ?? '');
    const updatedAt = String(row.updated_at ?? '');
    const preview = String(row.last_preview ?? '');
    const rawCount = Number(row.match_count ?? 1);
    const matchCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 1;

    const rawEntryId = typeof row.entry_id === 'string' && row.entry_id && row.entry_id !== '__title__'
      ? row.entry_id
      : undefined;
    const role = typeof row.kind === 'string' && row.kind ? row.kind : undefined;

    let match: SessionSearchMatch;
    if (rawEntryId) {
      const content = fromPayloadJson
        ? extractEntryContent(row.payload_json) || title
        : (typeof row.matched_content === 'string' && row.matched_content ? row.matched_content : title);
      match = {
        entryId: rawEntryId,
        ...(role ? { role } : {}),
        snippet: extractRawSnippet(content, cleanQuery, 180),
      };
    } else {
      const rawText = title.toLowerCase().includes(cleanQuery.toLowerCase()) ? title : preview || title;
      match = { snippet: extractRawSnippet(rawText, cleanQuery, 180) };
    }

    const existing = grouped.get(sessionId);
    if (!existing) {
      grouped.set(sessionId, {
        sessionId,
        title,
        updatedAt,
        ...(match.entryId ? { entryId: match.entryId } : {}),
        ...(match.role ? { role: match.role } : {}),
        snippet: match.snippet,
        matchCount,
        matches: [match],
      });
    } else if (match.entryId && !existing.matches!.some((m) => m.entryId === match.entryId)) {
      existing.matches!.push(match);
    }
  }
  return Array.from(grouped.values());
}

function runFilteredFtsSearch(
  db: SqliteDatabaseLike,
  ftsQuery: string,
  cleanQuery: string,
  limit: number,
  offset: number,
  options: SessionSearchOptions,
  hitsPerSession: number,
): SessionSearchHit[] {
  const { clauses, params: sessionParams } = buildSessionFilterClauses(options);
  const sessionWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const roleSql = buildRolePredicateSql(options.role, 'e');

  if (roleSql) {
    const sql = `
      WITH entry_hits AS (
        SELECT
          e.session_id,
          e.entry_id,
          e.kind,
          e.payload_json,
          ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
        FROM session_fts f
        JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid
        WHERE session_fts MATCH ?
          AND ${roleSql}
      ),
      paged AS (
        SELECT
          s.session_id,
          s.title,
          s.updated_at,
          s.pinned,
          eh.match_count
        FROM (SELECT DISTINCT session_id, match_count FROM entry_hits) eh
        JOIN sessions s ON s.session_id = eh.session_id
        ${sessionWhere}
        ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
        LIMIT ? OFFSET ?
      )
      SELECT
        p.session_id,
        p.title,
        p.updated_at,
        p.match_count,
        eh.entry_id,
        eh.kind,
        eh.payload_json
      FROM paged p
      JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
      ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, eh.rn ASC
    `;
    const rows = db.prepare(sql).all(ftsQuery, ...sessionParams, limit, offset, hitsPerSession);
    return groupMultiHitRows(rows, cleanQuery, true);
  }

  const sql = `
    WITH fts_rows AS (
      SELECT f.session_id, f.rowid AS fts_rowid
      FROM session_fts f
      WHERE session_fts MATCH ?
    ),
    session_counts AS (
      SELECT
        fr.session_id,
        MAX(1, SUM(CASE WHEN fr.fts_rowid > 0 THEN 1 ELSE 0 END)) AS match_count
      FROM fts_rows fr
      GROUP BY fr.session_id
    ),
    paged AS (
      SELECT
        s.session_id,
        s.title,
        s.updated_at,
        s.pinned,
        sc.match_count
      FROM session_counts sc
      JOIN sessions s ON s.session_id = sc.session_id
      ${sessionWhere}
      ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
      LIMIT ? OFFSET ?
    ),
    ranked_entries AS (
      SELECT
        e.session_id,
        e.entry_id,
        e.kind,
        e.payload_json,
        ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn
      FROM paged p
      JOIN fts_rows fr ON fr.session_id = p.session_id AND fr.fts_rowid > 0
      JOIN session_entries e ON e.row_id = fr.fts_rowid
    )
    SELECT
      p.session_id,
      p.title,
      p.updated_at,
      p.match_count,
      re.entry_id,
      re.kind,
      re.payload_json
    FROM paged p
    LEFT JOIN ranked_entries re ON re.session_id = p.session_id AND re.rn <= ?
    ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, coalesce(re.rn, 0) ASC
  `;
  const rows = db.prepare(sql).all(ftsQuery, ...sessionParams, limit, offset, hitsPerSession);
  return groupMultiHitRows(rows, cleanQuery, true);
}

function runFilteredLikeOrFtsLikeSearch(
  db: SqliteDatabaseLike,
  mode: 'fts-like' | 'like',
  ftsQuery: string,
  likePattern: string,
  cleanQuery: string,
  lowerFn: 'unicode_lower' | 'lower',
  limit: number,
  offset: number,
  options: SessionSearchOptions,
  hitsPerSession: number,
): SessionSearchHit[] {
  const { clauses, params: sessionParams } = buildSessionFilterClauses(options);
  const roleSql = buildRolePredicateSql(options.role, 'e');
  const entrySourceSql = mode === 'fts-like'
    ? `FROM session_fts f JOIN session_entries e ON f.rowid > 0 AND e.row_id = f.rowid WHERE session_fts MATCH ? AND ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'`
    : `FROM session_entries e WHERE ${lowerFn}(coalesce(${SAFE_ENTRY_CONTENT_SQL}, '')) LIKE ? ESCAPE '\\'`;
  const entryParams = mode === 'fts-like' ? [ftsQuery, likePattern] : [likePattern];
  const entryRoleClause = roleSql ? ` AND ${roleSql}` : '';

  if (roleSql) {
    const sessionWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      WITH entry_hits AS (
        SELECT
          e.session_id,
          e.entry_id,
          e.kind,
          ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
          ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
        ${entrySourceSql}${entryRoleClause}
      ),
      paged AS (
        SELECT
          s.session_id,
          s.title,
          s.updated_at,
          s.last_preview,
          s.pinned,
          eh.match_count
        FROM (SELECT DISTINCT session_id, match_count FROM entry_hits) eh
        JOIN sessions s ON s.session_id = eh.session_id
        ${sessionWhere}
        ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
        LIMIT ? OFFSET ?
      )
      SELECT
        p.session_id,
        p.title,
        p.updated_at,
        p.last_preview,
        p.match_count,
        eh.entry_id,
        eh.kind,
        eh.matched_content
      FROM paged p
      JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
      ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, eh.rn ASC
    `;
    const rows = db.prepare(sql).all(...entryParams, ...sessionParams, limit, offset, hitsPerSession);
    return groupMultiHitRows(rows, cleanQuery, false);
  }

  const allWhereClauses = [
    `(${lowerFn}(s.title) LIKE ? ESCAPE '\\' OR ${lowerFn}(s.last_preview) LIKE ? ESCAPE '\\' OR ec.session_id IS NOT NULL)`,
    ...clauses,
  ];
  const sql = `
    WITH entry_hits AS (
      SELECT
        e.session_id,
        e.entry_id,
        e.kind,
        ${SAFE_ENTRY_CONTENT_SQL} AS matched_content,
        ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.seq DESC, e.row_id DESC) AS rn,
        COUNT(*) OVER (PARTITION BY e.session_id) AS match_count
      ${entrySourceSql}
    ),
    entry_counts AS (
      SELECT DISTINCT session_id, match_count FROM entry_hits
    ),
    paged AS (
      SELECT
        s.session_id,
        s.title,
        s.updated_at,
        s.last_preview,
        s.pinned,
        coalesce(ec.match_count, 1) AS match_count
      FROM sessions s
      LEFT JOIN entry_counts ec ON ec.session_id = s.session_id
      WHERE ${allWhereClauses.join(' AND ')}
      ORDER BY s.pinned DESC, s.updated_at DESC, s.session_id ASC
      LIMIT ? OFFSET ?
    )
    SELECT
      p.session_id,
      p.title,
      p.updated_at,
      p.last_preview,
      p.match_count,
      eh.entry_id,
      eh.kind,
      eh.matched_content
    FROM paged p
    LEFT JOIN entry_hits eh ON eh.session_id = p.session_id AND eh.rn <= ?
    ORDER BY p.pinned DESC, p.updated_at DESC, p.session_id ASC, coalesce(eh.rn, 0) ASC
  `;
  const rows = db
    .prepare(sql)
    .all(...entryParams, likePattern, likePattern, ...sessionParams, limit, offset, hitsPerSession);
  return groupMultiHitRows(rows, cleanQuery, false);
}

export interface SqliteSessionSearchDeps {
  db: SqliteDatabaseLike;
  ftsEnabled: boolean;
  lowerFn: 'unicode_lower' | 'lower';
  stSearchFts?: SqliteStatementLike;
  stSearchFtsLike?: SqliteStatementLike;
  stSearchLike: SqliteStatementLike;
}

export function executeSqliteSessionSearch(
  deps: SqliteSessionSearchDeps,
  cleanQuery: string,
  capped: number,
  safeOffset: number,
  options?: SessionSearchOptions,
): SessionSearchHit[] {
  const plan = buildSessionSearchPlan(cleanQuery, deps.ftsEnabled);
  const hitsPerSession = normalizeHitsPerSession(options?.hitsPerSession);
  const useFilteredPath = hasActiveSearchFilters(options) || hitsPerSession > 1;

  if (!useFilteredPath) {
    if (plan.mode === 'fts' && deps.stSearchFts) {
      try {
        return deps.stSearchFts.all(plan.ftsQuery, capped, safeOffset).map((r) => rowToFtsSearchHit(r, cleanQuery));
      } catch { /* fallback to LIKE */ }
    } else if (plan.mode === 'fts-like' && deps.stSearchFtsLike) {
      try {
        const rows = deps.stSearchFtsLike.all(
          plan.ftsQuery,
          plan.likePattern,
          plan.likePattern,
          plan.likePattern,
          capped,
          safeOffset,
        );
        return rows.map((r) => rowToLikeSearchHit(r, cleanQuery));
      } catch { /* fallback to LIKE */ }
    }
    return deps.stSearchLike
      .all(plan.likePattern, plan.likePattern, plan.likePattern, capped, safeOffset)
      .map((r) => rowToLikeSearchHit(r, cleanQuery));
  }

  const opts = options ?? {};
  if (plan.mode === 'fts') {
    try {
      return runFilteredFtsSearch(deps.db, plan.ftsQuery, cleanQuery, capped, safeOffset, opts, hitsPerSession);
    } catch { /* fallback to LIKE */ }
  } else if (plan.mode === 'fts-like') {
    try {
      return runFilteredLikeOrFtsLikeSearch(
        deps.db, 'fts-like', plan.ftsQuery, plan.likePattern, cleanQuery, deps.lowerFn, capped, safeOffset, opts, hitsPerSession,
      );
    } catch { /* fallback to LIKE */ }
  }

  return runFilteredLikeOrFtsLikeSearch(
    deps.db, 'like', '', plan.likePattern, cleanQuery, deps.lowerFn, capped, safeOffset, opts, hitsPerSession,
  );
}
