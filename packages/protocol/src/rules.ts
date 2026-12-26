/**
 * Osmat Project & Global Rules Contract (`rules.ts`).
 * Zero-dependency types shared across `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type ProjectRuleScope = 'global' | 'workspace-root' | 'workspace';

export interface ProjectRuleItem {
  /** Deterministic rule identifier: `<scope>:<filename>` (e.g. `global:style.md`, `workspace-root:AGENTS.md`, `workspace:api.md`). */
  id: string;
  /** File name (e.g. `AGENTS.md`, `coding-style.md`). */
  name: string;
  /** Discovery scope: global (`~/.Osmat/rules/`), workspace root (`AGENTS.md`/`AGENT.md`/`CLAUDE.md`), or modular workspace (`.Osmat/rules/`). */
  scope: ProjectRuleScope;
  /** Display-safe relative path (e.g. `~/.Osmat/rules/style.md`, `AGENTS.md`, `.Osmat/rules/api.md`). */
  relativePath: string;
  /** Whether this rule is currently included when assembling the system prompt. */
  enabled: boolean;
  /** Normalized character count of the rule content. */
  charCount: number;
  /** Raw Markdown content of the rule file. */
  content: string;
  /** ISO-8601 modification timestamp. */
  updatedAt: string;
}

export interface ProjectRulesSummary {
  rules: ProjectRuleItem[];
  enabledCount: number;
  totalCount: number;
  /** Total normalized character count of assembled enabled rules before truncation. */
  totalChars: number;
  /** Hard character budget enforced by `truncateAgentsMdSmart` (24,000). */
  maxChars: number;
  /** Exact truncation flag returned by `truncateAgentsMdSmart`. */
  truncated: boolean;
  /** Markdown headings omitted when `truncated` is true. */
  omittedHeadings: string[];
}

export interface ProjectRuleCreateInput {
  scope: ProjectRuleScope;
  name: string;
  content: string;
  enabled?: boolean;
}

export interface ProjectRulePatchInput {
  id: string;
  content?: string;
  enabled?: boolean;
}
