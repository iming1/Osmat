/**
 * Osmat Bundled Curated Local MCP Catalog Dialog (`LocalMcpCatalogDialog.tsx`).
 * - Searchable, category-filtered directory of verified MCP servers from `@osmat/protocol`
 * - Exact command/URL preview, duplicate detection, guided required field validation,
 *   and plaintext storage/execution warning before saving
 * - Supports both direct install and prefill into `LocalMcpAddDialog` via Customize
 *
 * Author: Tanner
 */
import { useId, useMemo, useState, type FormEvent } from 'react';
import {
  buildLocalMcpCatalogEntry,
  filterLocalMcpCatalog,
  formatLocalMcpCatalogTarget,
  getLocalMcpCatalogFields,
  LOCAL_MCP_CATALOG,
  LOCAL_MCP_CATALOG_CATEGORIES,
  type LocalMcpCatalogCategory,
  type LocalMcpCatalogEntry,
} from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { LocalMcpScope } from '../state/localMcpApi';
import type { LocalMcpDraft } from '../state/localMcpEdit';
import { IconAlertFence, IconSearch, IconShieldKey } from './Icons';
import { ModalDialog, SegmentedControl } from './Primitives';

export interface LocalMcpCatalogDialogProps {
  canUseWorkspace: boolean;
  initialScope?: LocalMcpScope;
  existingNamesByScope: {
    global: ReadonlySet<string>;
    workspace: ReadonlySet<string>;
  };
  onClose: () => void;
  /** Returns what went wrong, or an empty string once saved. */
  onInstall: (scope: LocalMcpScope, name: string, entry: Record<string, unknown>) => Promise<string>;
  onCustomize: (scope: LocalMcpScope, draft: LocalMcpDraft) => void;
}

export function catalogEntryToDraft(
  entry: LocalMcpCatalogEntry,
  fieldValues: Record<string, string> = {},
): LocalMcpDraft {
  const isHttp = entry.transport === 'http';
  const sep = isHttp ? ': ' : '=';
  const pairs = getLocalMcpCatalogFields(entry)
    .filter((field) => field.required || Boolean((fieldValues[field.key] ?? '').trim()))
    .map((field) => {
      const value = field.secret ? '' : (fieldValues[field.key] ?? '').trim();
      return `${field.key}${sep}${value}`;
    })
    .join('\n');

  return {
    name: entry.name,
    transport: entry.transport,
    command: isHttp ? '' : (entry.command ?? ''),
    args: isHttp ? '' : (entry.args ?? []).join('\n'),
    url: isHttp ? (entry.url ?? '') : '',
    pairs,
  };
}

export function LocalMcpCatalogDialog({
  canUseWorkspace,
  initialScope = 'global',
  existingNamesByScope,
  onClose,
  onInstall,
  onCustomize,
}: LocalMcpCatalogDialogProps) {
  const id = useId();
  const isEn = useI18n().locale === 'en';
  const [scope, setScope] = useState<LocalMcpScope>(canUseWorkspace ? initialScope : 'global');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<LocalMcpCatalogCategory | 'all'>('all');
  const [selectedId, setSelectedId] = useState<string>(LOCAL_MCP_CATALOG[0]?.id ?? '');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const filtered = useMemo(
    () => filterLocalMcpCatalog(LOCAL_MCP_CATALOG, query, category),
    [query, category],
  );
  const activeEntry = useMemo(
    () => filtered.find((item) => item.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  const existingInScope = scope === 'workspace' ? existingNamesByScope.workspace : existingNamesByScope.global;
  const activeExists = activeEntry ? existingInScope.has(activeEntry.name) : false;
  const activeFields = activeEntry ? getLocalMcpCatalogFields(activeEntry) : [];
  const activeTarget = activeEntry ? formatLocalMcpCatalogTarget(activeEntry) : '';

  const selectEntry = (nextId: string) => {
    if (nextId === selectedId) return;
    setSelectedId(nextId);
    setFieldValues({});
    setError('');
  };

  const applyFilter = (nextQuery: string, nextCategory: LocalMcpCatalogCategory | 'all') => {
    setQuery(nextQuery);
    setCategory(nextCategory);
    setError('');
    const nextFiltered = filterLocalMcpCatalog(LOCAL_MCP_CATALOG, nextQuery, nextCategory);
    if (!nextFiltered.some((item) => item.id === selectedId)) {
      setSelectedId(nextFiltered[0]?.id ?? '');
      setFieldValues({});
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !activeEntry) return;
    if (activeExists) {
      setError(
        isEn
          ? `"${activeEntry.name}" already exists in this scope. Use Customize to choose another name.`
          : `当前作用域已存在 "${activeEntry.name}"，可点"自定义配置"修改名称后再添加。`,
      );
      return;
    }
    const built = buildLocalMcpCatalogEntry(activeEntry, fieldValues, isEn);
    if (!built.ok) {
      setError(built.message);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const problem = await onInstall(scope, activeEntry.name, built.entry);
      if (problem) setError(problem);
      else onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleCustomize = () => {
    if (!activeEntry || busy) return;
    onCustomize(scope, catalogEntryToDraft(activeEntry, fieldValues));
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      titleId={`${id}-title`}
      title={isEn ? 'Curated MCP Catalog' : '精选 MCP 目录'}
    >
      <form className="local-mcp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
        <div className="local-mcp-catalog-toolbar">
          <SegmentedControl<LocalMcpScope>
            ariaLabel={isEn ? 'Install to' : '安装到'}
            compact
            disabled={busy}
            value={scope}
            onChange={(next) => {
              setScope(next);
              setError('');
            }}
            options={[
              { value: 'global', label: isEn ? 'Global' : '全局' },
              ...(canUseWorkspace ? [{ value: 'workspace' as const, label: isEn ? 'This workspace' : '当前工作区' }] : []),
            ]}
          />
          <label className="field-shell local-mcp-catalog-search" htmlFor={`${id}-search`}>
            <IconSearch size={14} />
            <span className="visually-hidden">{isEn ? 'Search MCP servers' : '搜索 MCP 服务'}</span>
            <input
              id={`${id}-search`}
              type="search"
              className="field-input"
              placeholder={isEn ? 'Search servers or packages…' : '搜索服务名称或包名…'}
              value={query}
              onChange={(e) => applyFilter(e.target.value, category)}
            />
          </label>
        </div>

        <div className="local-mcp-catalog-pills" role="group" aria-label={isEn ? 'Filter by category' : '按分类筛选'}>
          <button
            type="button"
            className={`local-mcp-catalog-pill${category === 'all' ? ' is-active' : ''}`}
            aria-pressed={category === 'all'}
            onClick={() => applyFilter(query, 'all')}
          >
            {isEn ? 'All' : '全部'}
          </button>
          {LOCAL_MCP_CATALOG_CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                className={`local-mcp-catalog-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => applyFilter(query, cat.id)}
              >
                {isEn ? cat.labelEn : cat.labelZh}
              </button>
            );
          })}
        </div>

        {filtered.length === 0 ? (
          <p className="muted-text" data-testid="local-mcp-catalog-empty">
            {isEn ? 'No catalog servers match your filter.' : '没有匹配当前筛选条件的目录服务。'}
          </p>
        ) : (
          <div className="local-mcp-catalog-list" data-testid="local-mcp-catalog-list">
            {filtered.map((item) => {
              const selected = activeEntry?.id === item.id;
              const exists = existingInScope.has(item.name);
              const fields = getLocalMcpCatalogFields(item);
              const requiredCount = fields.filter((f) => f.required).length;
              const target = formatLocalMcpCatalogTarget(item);

              return (
                <button
                  key={item.id}
                  type="button"
                  className={`local-mcp-catalog-card${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  data-catalog-entry={item.id}
                  onClick={() => selectEntry(item.id)}
                >
                  <span className="local-mcp-server-meta">
                    <code className="local-mcp-server-name">{item.name}</code>
                    {item.verified ? (
                      <span className="pill pill-ok local-mcp-catalog-verified">
                        <IconShieldKey size={11} />
                        <span>{isEn ? 'Verified' : '已验证'}</span>
                      </span>
                    ) : null}
                    <span className="pill pill-muted">{item.sourceLabel}</span>
                    <span className="pill pill-muted">{item.transport}</span>
                    {requiredCount > 0 ? (
                      <span className="pill pill-muted tabular">
                        {item.transport === 'http'
                          ? (isEn ? `${requiredCount} required header${requiredCount === 1 ? '' : 's'}` : `${requiredCount} 个必填请求头`)
                          : (isEn ? `${requiredCount} required var${requiredCount === 1 ? '' : 's'}` : `${requiredCount} 个必填变量`)}
                      </span>
                    ) : null}
                    {exists ? (
                      <span className="pill pill-warn">{isEn ? 'Exists' : '已存在'}</span>
                    ) : null}
                  </span>
                  <span className="local-mcp-catalog-summary">{isEn ? item.summaryEn : item.summaryZh}</span>
                  <code className="local-mcp-import-target">{target}</code>
                </button>
              );
            })}
          </div>
        )}

        {activeEntry ? (
          <div className="local-mcp-catalog-setup" data-testid="local-mcp-catalog-setup">
            <div className="local-mcp-catalog-preview">
              <span className="local-mcp-catalog-preview-label">
                {activeEntry.transport === 'http'
                  ? (isEn ? 'Endpoint URL' : '远程地址')
                  : (isEn ? 'Command to execute' : '将执行的本机命令')}
              </span>
              <code className="local-mcp-catalog-preview-code">{activeTarget}</code>
            </div>

            {activeFields.length > 0 ? (
              <div className="local-mcp-catalog-fields">
                {activeFields.map((field) => {
                  const inputId = `${id}-field-${field.key}`;
                  return (
                    <label key={field.key} className="local-mcp-field" htmlFor={inputId}>
                      <span className="local-mcp-catalog-field-label">
                        <span>{isEn ? field.labelEn : field.labelZh}</span>
                        <code className="local-mcp-catalog-field-key">{field.key}</code>
                        {field.required ? (
                          <span className="pill pill-warn">{isEn ? 'Required' : '必填'}</span>
                        ) : null}
                      </span>
                      <span className="field-shell">
                        <input
                          id={inputId}
                          type={field.secret ? 'password' : 'text'}
                          className="field-input mono"
                          autoComplete="off"
                          spellCheck={false}
                          aria-required={field.required}
                          placeholder={field.placeholder ?? ''}
                          value={fieldValues[field.key] ?? ''}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setFieldValues((prev) => ({ ...prev, [field.key]: nextVal }));
                            if (error) setError('');
                          }}
                        />
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : null}

            <p className="muted-text" data-testid="local-mcp-catalog-warning">
              {activeEntry.transport === 'http'
                ? (isEn
                    ? 'Headers are stored unencrypted in mcp.json.'
                    : '请求头会以明文写入 mcp.json。')
                : scope === 'workspace'
                  ? (isEn
                      ? 'Saving writes this command to .Osmat/mcp.json. Workspace servers require explicit SHA-256 trust approval before execution, and variables are stored unencrypted.'
                      : '保存后会写入工作区 .Osmat/mcp.json。工作区服务需先通过 SHA-256 信任授权才会执行，且环境变量以明文保存。')
                  : (isEn
                      ? 'Saving runs this command on the computer running Osmat. Variables are stored unencrypted in mcp.json.'
                      : '保存后会在运行 Osmat 的电脑上执行这条命令。环境变量会以明文写入 mcp.json。')}
            </p>
          </div>
        ) : null}

        {error ? (
          <div className="local-mcp-error-box" role="alert" data-testid="local-mcp-catalog-error">
            <IconAlertFence size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="settings-inline-actions">
          <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            disabled={busy || !activeEntry}
            onClick={handleCustomize}
          >
            {isEn ? 'Customize' : '自定义配置'}
          </button>
          <button
            type="submit"
            className="btn btn-compact btn-primary"
            disabled={busy || !activeEntry || activeExists}
          >
            {busy ? (isEn ? 'Saving…' : '保存并连接中…') : (isEn ? 'Add' : '添加')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
