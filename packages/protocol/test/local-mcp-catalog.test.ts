/**
 * Osmat — Unit tests for bundled curated Local MCP catalog (`local-mcp-catalog.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  buildLocalMcpCatalogEntry,
  filterLocalMcpCatalog,
  formatLocalMcpCatalogTarget,
  getLocalMcpCatalogFields,
  LOCAL_MCP_CATALOG,
  LOCAL_MCP_CATALOG_CATEGORIES,
  LOCAL_MCP_CATALOG_VERSION,
  validateLocalMcpJsonText,
} from '../src/index.js';

describe('@osmat/protocol local-mcp-catalog schema integrity', () => {
  it('exports a versioned, unique, verified catalog where every entry passes validateLocalMcpJsonText', () => {
    expect(LOCAL_MCP_CATALOG_VERSION).toBe(1);
    expect(LOCAL_MCP_CATALOG.length).toBeGreaterThanOrEqual(6);

    const validCategories = new Set(LOCAL_MCP_CATALOG_CATEGORIES.map((c) => c.id));
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();

    for (const entry of LOCAL_MCP_CATALOG) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(entry.name.trim().length).toBeGreaterThan(0);
      expect(seenIds.has(entry.id)).toBe(false);
      expect(seenNames.has(entry.name)).toBe(false);
      seenIds.add(entry.id);
      seenNames.add(entry.name);

      expect(validCategories.has(entry.category)).toBe(true);
      expect(entry.verified).toBe(true);
      expect(entry.sourceLabel.trim().length).toBeGreaterThan(0);
      expect(entry.summaryEn.trim().length).toBeGreaterThan(0);
      expect(entry.summaryZh.trim().length).toBeGreaterThan(0);

      if (entry.transport === 'stdio') {
        expect(entry.command?.trim().length).toBeGreaterThan(0);
        expect(entry.url).toBeUndefined();
      } else {
        expect(entry.url).toMatch(/^https:\/\//);
        expect(entry.command).toBeUndefined();
      }

      const fields = getLocalMcpCatalogFields(entry);
      const dummyValues: Record<string, string> = {};
      for (const field of fields) {
        expect(field.key.trim().length).toBeGreaterThan(0);
        expect(field.labelEn.trim().length).toBeGreaterThan(0);
        expect(field.labelZh.trim().length).toBeGreaterThan(0);
        if (field.required) dummyValues[field.key] = 'test-value';
      }

      const built = buildLocalMcpCatalogEntry(entry, dummyValues, true);
      expect(built.ok).toBe(true);
      if (built.ok) {
        const validated = validateLocalMcpJsonText(
          JSON.stringify({ mcpServers: { [entry.name]: built.entry } }, null, 2),
        );
        expect(validated.ok).toBe(true);
      }
      expect(formatLocalMcpCatalogTarget(entry).length).toBeGreaterThan(0);
    }
  });

  it('filters catalog entries accurately by English/Chinese keywords and category', () => {
    expect(filterLocalMcpCatalog(LOCAL_MCP_CATALOG, '', 'all')).toHaveLength(LOCAL_MCP_CATALOG.length);

    const devEntries = filterLocalMcpCatalog(LOCAL_MCP_CATALOG, '', 'developer');
    expect(devEntries.length).toBeGreaterThan(0);
    expect(devEntries.every((e) => e.category === 'developer')).toBe(true);

    const byEn = filterLocalMcpCatalog(LOCAL_MCP_CATALOG, 'github', 'all');
    expect(byEn.map((e) => e.id)).toContain('github');

    const byZh = filterLocalMcpCatalog(LOCAL_MCP_CATALOG, '知识图谱', 'all');
    expect(byZh.map((e) => e.id)).toEqual(['memory']);

    const byPackage = filterLocalMcpCatalog(LOCAL_MCP_CATALOG, '@playwright/mcp', 'web');
    expect(byPackage.map((e) => e.id)).toEqual(['playwright']);

    expect(filterLocalMcpCatalog(LOCAL_MCP_CATALOG, 'nonexistent-xyz', 'all')).toHaveLength(0);
  });

  it('blocks missing required env variables with bilingual error messages and omits empty optional headers', () => {
    const github = LOCAL_MCP_CATALOG.find((e) => e.id === 'github')!;
    const missingEn = buildLocalMcpCatalogEntry(github, {}, true);
    expect(missingEn.ok).toBe(false);
    if (!missingEn.ok) {
      expect(missingEn.missingKeys).toEqual(['GITHUB_PERSONAL_ACCESS_TOKEN']);
      expect(missingEn.message).toContain('GITHUB_PERSONAL_ACCESS_TOKEN');
    }

    const missingZh = buildLocalMcpCatalogEntry(github, { GITHUB_PERSONAL_ACCESS_TOKEN: '   ' }, false);
    expect(missingZh.ok).toBe(false);
    if (!missingZh.ok) {
      expect(missingZh.message).toContain('请填写必填项');
      expect(missingZh.message).toContain('GITHUB_PERSONAL_ACCESS_TOKEN');
    }

    const okGithub = buildLocalMcpCatalogEntry(github, { GITHUB_PERSONAL_ACCESS_TOKEN: ' ghp_demo ' }, true);
    expect(okGithub).toEqual({
      ok: true,
      entry: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_demo' },
      },
    });

    const context7 = LOCAL_MCP_CATALOG.find((e) => e.id === 'context7')!;
    const withoutOptional = buildLocalMcpCatalogEntry(context7, {}, true);
    expect(withoutOptional).toEqual({
      ok: true,
      entry: { url: 'https://mcp.context7.com/mcp' },
    });

    const withOptional = buildLocalMcpCatalogEntry(context7, { CONTEXT7_API_KEY: 'ctx7-key' }, true);
    expect(withOptional).toEqual({
      ok: true,
      entry: {
        url: 'https://mcp.context7.com/mcp',
        headers: { CONTEXT7_API_KEY: 'ctx7-key' },
      },
    });
  });
});
