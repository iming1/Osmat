/**
 * Osmat Bundled Curated Local MCP Catalog (`local-mcp-catalog.ts`):
 * - Zero-dependency static directory of verified MCP servers shared by server and web
 * - Pure filtering and required-field entry builder; never executes commands or touches I/O
 *
 * Author: Tanner
 */

export const LOCAL_MCP_CATALOG_VERSION = 1;

export type LocalMcpCatalogCategory = 'files' | 'developer' | 'web' | 'productivity';

export interface LocalMcpCatalogCategoryMeta {
  id: LocalMcpCatalogCategory;
  labelEn: string;
  labelZh: string;
}

export interface LocalMcpCatalogField {
  key: string;
  labelEn: string;
  labelZh: string;
  placeholder?: string;
  required: boolean;
  secret?: boolean;
}

export interface LocalMcpCatalogEntry {
  id: string;
  name: string;
  category: LocalMcpCatalogCategory;
  transport: 'stdio' | 'http';
  command?: string;
  args?: readonly string[];
  url?: string;
  summaryEn: string;
  summaryZh: string;
  verified: boolean;
  sourceLabel: string;
  envFields?: readonly LocalMcpCatalogField[];
  headerFields?: readonly LocalMcpCatalogField[];
}

export const LOCAL_MCP_CATALOG_CATEGORIES: readonly LocalMcpCatalogCategoryMeta[] = [
  { id: 'files', labelEn: 'Files', labelZh: '文件' },
  { id: 'developer', labelEn: 'Developer', labelZh: '开发' },
  { id: 'web', labelEn: 'Web', labelZh: '网页' },
  { id: 'productivity', labelEn: 'Productivity', labelZh: '效率' },
];

export const LOCAL_MCP_CATALOG: readonly LocalMcpCatalogEntry[] = [
  {
    id: 'filesystem',
    name: 'filesystem',
    category: 'files',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    summaryEn: 'Read, write, and search files within allowed local directories.',
    summaryZh: '在允许的本地目录内读取、写入和搜索文件。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [],
  },
  {
    id: 'github',
    name: 'github',
    category: 'developer',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    summaryEn: 'Inspect repositories, issues, pull requests, and commits via GitHub API.',
    summaryZh: '通过 GitHub API 查看仓库、Issue、Pull Request 与提交记录。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        labelEn: 'GitHub Personal Access Token',
        labelZh: 'GitHub 个人访问令牌',
        placeholder: 'ghp_...',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'context7',
    name: 'context7',
    category: 'developer',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    summaryEn: 'Fetch up-to-date library documentation and code examples over HTTPS.',
    summaryZh: '通过 HTTPS 获取最新的开源库文档与代码示例。',
    verified: true,
    sourceLabel: 'Upstash',
    headerFields: [
      {
        key: 'CONTEXT7_API_KEY',
        labelEn: 'Context7 API Key (optional)',
        labelZh: 'Context7 API 密钥（可选）',
        placeholder: 'ctx7sk-...',
        required: false,
        secret: true,
      },
    ],
  },
  {
    id: 'playwright',
    name: 'playwright',
    category: 'web',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    summaryEn: 'Automate browser navigation, accessibility snapshots, and page inspection.',
    summaryZh: '自动化浏览器访问、无障碍快照与页面检查。',
    verified: true,
    sourceLabel: 'Microsoft',
    envFields: [],
  },
  {
    id: 'brave-search',
    name: 'brave-search',
    category: 'web',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    summaryEn: 'Run web and local search queries using the Brave Search API.',
    summaryZh: '使用 Brave Search API 执行网页与本地检索。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [
      {
        key: 'BRAVE_API_KEY',
        labelEn: 'Brave Search API Key',
        labelZh: 'Brave Search API 密钥',
        placeholder: 'BSA...',
        required: true,
        secret: true,
      },
    ],
  },
  {
    id: 'memory',
    name: 'memory',
    category: 'productivity',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    summaryEn: 'Persist entities and relations in a local knowledge graph across sessions.',
    summaryZh: '在本地知识图谱中跨会话保存实体与关系记忆。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [],
  },
  {
    id: 'sequential-thinking',
    name: 'sequential-thinking',
    category: 'productivity',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    summaryEn: 'Break complex problems into structured, revisable reasoning steps.',
    summaryZh: '将复杂问题拆解为结构化、可修订的推理步骤。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [],
  },
  {
    id: 'slack',
    name: 'slack',
    category: 'productivity',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    summaryEn: 'List channels, read threads, and post messages in a Slack workspace.',
    summaryZh: '查看 Slack 频道、读取讨论串并发送消息。',
    verified: true,
    sourceLabel: 'Official MCP',
    envFields: [
      {
        key: 'SLACK_BOT_TOKEN',
        labelEn: 'Slack Bot Token',
        labelZh: 'Slack Bot 令牌',
        placeholder: 'xoxb-...',
        required: true,
        secret: true,
      },
      {
        key: 'SLACK_TEAM_ID',
        labelEn: 'Slack Team ID',
        labelZh: 'Slack 团队 ID',
        placeholder: 'T01234567',
        required: true,
      },
    ],
  },
];

export function formatLocalMcpCatalogTarget(entry: LocalMcpCatalogEntry): string {
  if (entry.transport === 'http') return entry.url ?? '';
  return [entry.command ?? '', ...(entry.args ?? [])].filter(Boolean).join(' ');
}

export function getLocalMcpCatalogFields(entry: LocalMcpCatalogEntry): readonly LocalMcpCatalogField[] {
  return entry.transport === 'http' ? (entry.headerFields ?? []) : (entry.envFields ?? []);
}

export function filterLocalMcpCatalog(
  entries: readonly LocalMcpCatalogEntry[],
  query: string,
  category: LocalMcpCatalogCategory | 'all' = 'all',
): LocalMcpCatalogEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (category !== 'all' && entry.category !== category) return false;
    if (!needle) return true;
    const haystack = [
      entry.id,
      entry.name,
      entry.summaryEn,
      entry.summaryZh,
      entry.sourceLabel,
      entry.transport,
      formatLocalMcpCatalogTarget(entry),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export type LocalMcpCatalogBuildResult =
  | { ok: true; entry: Record<string, unknown> }
  | { ok: false; missingKeys: string[]; message: string };

export function buildLocalMcpCatalogEntry(
  catalogEntry: LocalMcpCatalogEntry,
  fieldValues: Record<string, string>,
  isEn: boolean,
): LocalMcpCatalogBuildResult {
  const fields = getLocalMcpCatalogFields(catalogEntry);
  const missingKeys: string[] = [];
  const pairs: Array<[string, string]> = [];

  for (const field of fields) {
    const value = (fieldValues[field.key] ?? '').trim();
    if (!value) {
      if (field.required) missingKeys.push(field.key);
      continue;
    }
    pairs.push([field.key, value]);
  }

  if (missingKeys.length > 0) {
    const joined = missingKeys.join(', ');
    return {
      ok: false,
      missingKeys,
      message: isEn
        ? `Please fill in required field${missingKeys.length === 1 ? '' : 's'}: ${joined}.`
        : `请填写必填项：${joined}。`,
    };
  }

  const extra =
    pairs.length > 0
      ? { [catalogEntry.transport === 'http' ? 'headers' : 'env']: Object.fromEntries(pairs) }
      : {};

  if (catalogEntry.transport === 'http') {
    return {
      ok: true,
      entry: {
        url: (catalogEntry.url ?? '').trim(),
        ...extra,
      },
    };
  }

  const args = (catalogEntry.args ?? []).map((arg) => arg.trim()).filter(Boolean);
  return {
    ok: true,
    entry: {
      command: (catalogEntry.command ?? '').trim(),
      ...(args.length > 0 ? { args } : {}),
      ...extra,
    },
  };
}
