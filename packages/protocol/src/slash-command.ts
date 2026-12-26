/**
 * Osmat File-Backed Markdown Slash Commands Contract (`slash-command.ts`).
 * Zero-dependency types shared across `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type SlashCommandScope = 'global' | 'project';

export interface SlashCommandDocument {
  /** Validated command slug matching `[a-z0-9][a-z0-9-_]*` (invoked as `/<id>`). */
  id: string;
  /** Human-readable description parsed from optional YAML frontmatter or fallback summary. */
  description: string;
  /** Markdown prompt template body (with optional `$ARGUMENTS` placeholder). */
  body: string;
  /** Discovery scope: `'global'` (`~/.Osmat/commands/`) or `'project'` (`<workspace>/.Osmat/commands/`). */
  scope: SlashCommandScope;
  /** Disk file path for inspection and read-only project guidance. */
  filePath?: string;
  /** ISO-8601 modification timestamp. */
  updatedAt: string;
}

export interface PromptVariableDescriptor {
  /** Unique variable name extracted from `{{var}}` or `${var}` placeholders. */
  name: string;
  /** Optional plain-text default value specified in the placeholder. */
  defaultValue?: string;
}

export interface PromptSnippet {
  /** Stable unique snippet identifier. */
  id: string;
  /** Human-readable title displayed in the prompt library and composer picker. */
  title: string;
  /** Optional short summary for search and preview. */
  description: string;
  /** Plain-text prompt body (may contain `{{var}}` or `${var}` placeholders). */
  body: string;
  /** Empty array applies to all agents; non-empty restricts visibility to matching agent IDs. */
  agentIds: string[];
  /** Zero-based display order. */
  order: number;
  /** ISO-8601 modification timestamp. */
  updatedAt: string;
}

export const MAX_PROMPT_SNIPPETS = 200;

export function normalizePromptSnippets(raw: unknown): PromptSnippet[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const out: PromptSnippet[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_PROMPT_SNIPPETS; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 80) : '';
    const title = typeof rec.title === 'string' ? rec.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
    const body = typeof rec.body === 'string' ? rec.body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() : '';
    if (!id || !title || !body || seenIds.has(id)) continue;
    seenIds.add(id);
    const description = typeof rec.description === 'string'
      ? rec.description.replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
      : '';
    const agentIds = Array.isArray(rec.agentIds)
      ? Array.from(new Set(rec.agentIds.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean))).slice(0, 32)
      : [];
    const order = typeof rec.order === 'number' && Number.isFinite(rec.order) ? Math.max(0, Math.trunc(rec.order)) : out.length;
    const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : '';
    out.push({ id, title, description, body, agentIds, order, updatedAt });
  }
  out.sort((a, b) => a.order - b.order);
  return out.map((item, idx) => (item.order === idx ? item : { ...item, order: idx }));
}

