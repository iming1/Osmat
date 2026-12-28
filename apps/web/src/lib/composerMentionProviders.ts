/**
 * Osmat — Unified `@` Context Mention Provider Registry (`composerMentionProviders.ts`).
 * Defines structured `@` mention providers (`@git`, `@url`, `@terminal`, `@file`, `@dir`)
 * with local workspace vs remote capability flags and typed-argument autocomplete helpers.
 * Author: Tanner
 */
import type { ModelDescriptor, WorkspaceTreeFileItem } from '@osmat/protocol';

export type MentionProviderId = 'model' | 'git' | 'url' | 'terminal' | 'file' | 'dir';

export interface ComposerMentionCapabilities {
  workspaceFiles: boolean;
  git: boolean;
  terminal: boolean;
  url: boolean;
  models?: boolean;
}

export const LOCAL_MENTION_CAPABILITIES: ComposerMentionCapabilities = {
  workspaceFiles: true,
  git: true,
  terminal: true,
  url: true,
  models: true,
};

// Remote AgentHub send pipeline does not yet invoke resolvePromptMentions.
export const REMOTE_MENTION_CAPABILITIES: ComposerMentionCapabilities = {
  workspaceFiles: false,
  git: false,
  terminal: false,
  url: false,
  models: false,
};

export const NO_MENTION_CAPABILITIES: ComposerMentionCapabilities = {
  workspaceFiles: false,
  git: false,
  terminal: false,
  url: false,
  models: false,
};

export function resolveMentionCapabilities(params: {
  mentionCapabilities?: ComposerMentionCapabilities;
  disableFileMention?: boolean;
}): ComposerMentionCapabilities {
  if (params.mentionCapabilities) return params.mentionCapabilities;
  return params.disableFileMention ? REMOTE_MENTION_CAPABILITIES : LOCAL_MENTION_CAPABILITIES;
}

export function hasAnyMentionCapability(caps: ComposerMentionCapabilities): boolean {
  return caps.workspaceFiles || caps.git || caps.terminal || caps.url || Boolean(caps.models);
}

export interface MentionProviderDescriptor {
  id: MentionProviderId;
  token: string;
  insertText: string;
  labelEn: string;
  labelZh: string;
  descEn: string;
  descZh: string;
  badgeEn: string;
  badgeZh: string;
  capability: keyof ComposerMentionCapabilities;
}

export const COMPOSER_MENTION_PROVIDERS: readonly MentionProviderDescriptor[] = [
  {
    id: 'git',
    token: '@git',
    insertText: '@git ',
    labelEn: '@git',
    labelZh: '@git',
    descEn: 'Attach current Git working tree diff',
    descZh: '附加当前 Git 工作区变更 diff',
    badgeEn: 'Git',
    badgeZh: 'Git',
    capability: 'git',
  },
  {
    id: 'url',
    token: '@url:',
    insertText: '@url:',
    labelEn: '@url:',
    labelZh: '@url:',
    descEn: 'Fetch a public web page via server SSRF guard',
    descZh: '抓取公开网页内容（服务端 SSRF 校验）',
    badgeEn: 'Web',
    badgeZh: '网页',
    capability: 'url',
  },
  {
    id: 'terminal',
    token: '@terminal',
    insertText: '@terminal ',
    labelEn: '@terminal',
    labelZh: '@terminal',
    descEn: 'Attach latest background terminal output (or @terminal:<taskId>)',
    descZh: '附加最近后台终端输出（或 @terminal:<任务ID>）',
    badgeEn: 'Terminal',
    badgeZh: '终端',
    capability: 'terminal',
  },
  {
    id: 'file',
    token: '@file:',
    insertText: '@file:',
    labelEn: '@file:',
    labelZh: '@file:',
    descEn: 'Reference a workspace file by path',
    descZh: '按路径引用工作区文件',
    badgeEn: 'File',
    badgeZh: '文件',
    capability: 'workspaceFiles',
  },
  {
    id: 'dir',
    token: '@dir:',
    insertText: '@dir:',
    labelEn: '@dir:',
    labelZh: '@dir:',
    descEn: 'Summarize a workspace directory listing',
    descZh: '引用工作区目录结构摘要',
    badgeEn: 'Dir',
    badgeZh: '目录',
    capability: 'workspaceFiles',
  },
  {
    id: 'model',
    token: '@model:',
    insertText: '@model:',
    labelEn: '@model:',
    labelZh: '@model:',
    descEn: 'Target a model for parallel side-by-side comparison',
    descZh: '指定模型参与并行并排对比',
    badgeEn: 'Model',
    badgeZh: '模型',
    capability: 'models',
  },
] as const;

export function getEnabledMentionProviders(
  capabilities: ComposerMentionCapabilities,
): MentionProviderDescriptor[] {
  return COMPOSER_MENTION_PROVIDERS.filter((provider) => Boolean(capabilities[provider.capability]));
}

export interface MentionProviderSuggestionItem {
  id: string;
  mode: 'mention' | 'file';
  label: string;
  description: string;
  badge?: string;
  icon: MentionProviderId;
  action: 'insert_text';
  insertText: string;
}

export function providerToAutocompleteItem(
  provider: MentionProviderDescriptor,
  isEn: boolean,
): MentionProviderSuggestionItem {
  return {
    id: `mention:${provider.id}`,
    mode: 'mention',
    label: isEn ? provider.labelEn : provider.labelZh,
    description: isEn ? provider.descEn : provider.descZh,
    badge: isEn ? provider.badgeEn : provider.badgeZh,
    icon: provider.id,
    action: 'insert_text',
    insertText: provider.insertText,
  };
}

export function parseTypedMentionPrefix(query: string): {
  provider: 'model' | 'url' | 'terminal' | 'file' | 'dir';
  argument: string;
} | null {
  const match = /^(model|url|terminal|file|dir):(.*)$/i.exec(query);
  if (!match) return null;
  const provider = match[1]!.toLowerCase() as 'model' | 'url' | 'terminal' | 'file' | 'dir';
  const rawArg = match[2] ?? '';
  const argument = provider === 'file' || provider === 'dir'
    ? rawArg.replace(/^"+|"+$/g, '')
    : rawArg;
  return { provider, argument };
}

export function parseModelMentionsFromPrompt(
  text: string,
  models: ReadonlyArray<Pick<ModelDescriptor, 'id' | 'displayName'>>,
): { mentionedModelIds: string[]; cleanedPrompt: string } {
  if (!text.includes('@model:') && !text.includes('@MODEL:')) {
    return { mentionedModelIds: [], cleanedPrompt: text };
  }
  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const m of models) {
    byId.set(m.id.toLowerCase(), m.id);
    if (m.displayName) byName.set(m.displayName.toLowerCase(), m.id);
  }
  const seen = new Set<string>();
  const mentionedModelIds: string[] = [];
  const cleaned = text.replace(/(^|\s)@model:([^\s]+)/gi, (full, prefix: string, rawToken: string) => {
    const token = rawToken.trim();
    const lower = token.toLowerCase();
    const resolved = byId.get(lower) ?? byName.get(lower) ?? (models.length === 0 ? token : undefined);
    if (!resolved) return full;
    if (!seen.has(resolved) && mentionedModelIds.length < 4) {
      seen.add(resolved);
      mentionedModelIds.push(resolved);
    }
    return prefix;
  });
  return {
    mentionedModelIds,
    cleanedPrompt: mentionedModelIds.length > 0 ? cleaned.replace(/[ \t]{2,}/g, ' ').trim() : text,
  };
}

export function buildTypedArgumentMentionItem(
  provider: 'url' | 'terminal',
  argument: string,
  isEn: boolean,
): MentionProviderSuggestionItem {
  const trimmed = argument.trim();
  if (provider === 'url') {
    const hasArg = trimmed.length > 0;
    return {
      id: `mention:url:${trimmed}`,
      mode: 'mention',
      label: hasArg ? `@url:${trimmed}` : '@url:<https://...>',
      description: hasArg
        ? (isEn ? `Attach public web page ${trimmed}` : `抓取公开网页：${trimmed}`)
        : (isEn ? 'Type or paste a public http(s) URL' : '输入或粘贴公开 http(s) 网页链接'),
      badge: isEn ? 'Web' : '网页',
      icon: 'url',
      action: 'insert_text',
      insertText: hasArg ? `@url:${trimmed} ` : '@url:',
    };
  }
  const hasArg = trimmed.length > 0;
  return {
    id: `mention:terminal:${trimmed}`,
    mode: 'mention',
    label: hasArg ? `@terminal:${trimmed}` : '@terminal:<taskId>',
    description: hasArg
      ? (isEn ? `Attach logs for background task ${trimmed}` : `附加后台任务 ${trimmed} 的终端日志`)
      : (isEn ? 'Type a background task ID or select @terminal for latest' : '输入后台任务 ID，或直接用 @terminal 获取最新日志'),
    badge: isEn ? 'Terminal' : '终端',
    icon: 'terminal',
    action: 'insert_text',
    insertText: hasArg ? `@terminal:${trimmed} ` : '@terminal:',
  };
}

export function extractWorkspaceTreeQuery(query: string, bareQuoted = false): string | null {
  if (bareQuoted) return query;
  const parsed = parseTypedMentionPrefix(query);
  if (parsed) {
    return parsed.provider === 'file' || parsed.provider === 'dir' ? parsed.argument : null;
  }
  const lower = query.trim().toLowerCase();
  if (lower === 'git' || lower === 'terminal') return null;
  if (/^[a-z][a-z0-9_-]*:/i.test(query)) return null;
  return query;
}

export function isWorkspaceTreeMentionQuery(query: string, bareQuoted = false): boolean {
  return extractWorkspaceTreeQuery(query, bareQuoted) !== null;
}

export function stripTypedFileQueryPrefix(query: string): string {
  const parsed = parseTypedMentionPrefix(query);
  if (parsed && (parsed.provider === 'file' || parsed.provider === 'dir')) {
    return parsed.argument;
  }
  return query;
}

export function formatWorkspaceMentionItem(
  item: WorkspaceTreeFileItem,
  opts: { isEn: boolean; quoted: boolean; prefix?: 'file' | 'dir' },
): MentionProviderSuggestionItem {
  const { isEn, quoted, prefix } = opts;
  const useQuotes = quoted || /\s/.test(item.path);
  const labelPrefix = prefix ? `@${prefix}:` : '@';
  const suffix = item.isDir && !prefix ? '/' : '';
  const needsExplicitFilePrefix = !prefix
    && !item.isDir
    && !item.path.includes('/')
    && !item.path.includes('\\')
    && !item.path.includes('.');
  const effectiveInsertPrefix = prefix ?? (needsExplicitFilePrefix ? 'file' : undefined);
  let insertText: string;
  if (effectiveInsertPrefix) {
    insertText = useQuotes
      ? `@${effectiveInsertPrefix}:"${item.path}" `
      : `@${effectiveInsertPrefix}:${item.path} `;
  } else if (useQuotes) {
    insertText = item.isDir ? `@"${item.path}/` : `@"${item.path}" `;
  } else {
    insertText = item.isDir ? `@${item.path}/` : `@${item.path} `;
  }
  return {
    id: `${item.isDir ? 'dir' : 'file'}:${item.path}`,
    mode: prefix ? 'mention' : 'file',
    label: `${labelPrefix}${item.path}${suffix}`,
    description: item.name,
    badge: item.isDir ? (isEn ? 'Dir' : '目录') : (isEn ? 'File' : '文件'),
    icon: item.isDir ? 'dir' : 'file',
    action: 'insert_text',
    insertText,
  };
}
