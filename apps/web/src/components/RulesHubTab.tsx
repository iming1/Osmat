/**
 * Osmat Project & Global Rules Management Tab (`RulesHubTab.tsx`).
 * Extracted from `PromptSkillsMemoryPage.tsx` to keep all components cleanly under 800 lines.
 * - Lists global (`~/.Osmat/rules/*.md`), root workspace (`AGENTS.md`/`AGENT.md`/`CLAUDE.md`),
 *   and modular workspace (`.Osmat/rules/*.md`) instruction files.
 * - Supports live per-rule enable/disable switches, atomic Markdown creation/editing, deletion,
 *   and honest 24,000-char budget + truncation reporting from `truncateAgentsMdSmart`.
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ProjectRuleItem, ProjectRuleScope } from '@osmat/protocol';
import { EMPTY_RULES_SUMMARY } from '../state/productRulesApi';
import type { OsmatProductStore } from '../types/product';
import {
  IconAlertFence,
  IconArrowLeft,
  IconChevronRight,
  IconEdit,
  IconFileText,
  IconPlus,
} from './Icons';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { ModernSwitch, registerOverlayBackHandler } from './Primitives';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface RulesHubTabProps {
  store: OsmatProductStore;
  isEn: boolean;
}

function scopeBadge(scope: ProjectRuleScope, isEn: boolean): { label: string; className: string } {
  if (scope === 'workspace') return { label: isEn ? '.Osmat/rules' : '工作区规则', className: 'pill pill-ok' };
  if (scope === 'workspace-root') return { label: isEn ? 'Root' : '根目录', className: 'pill pill-ok' };
  return { label: isEn ? 'Global' : '全局', className: 'pill pill-muted' };
}

function formatChars(count: number, isEn: boolean): string {
  const num = count.toLocaleString('en-US');
  return isEn ? `${num} chars` : `${num} 字符`;
}

export function RulesHubTab({ store, isEn }: RulesHubTabProps) {
  const baseId = useId().replace(/:/g, '');
  const summary = store.rulesSummary ?? EMPTY_RULES_SUMMARY;
  const rules = summary.rules;
  const hasWorkspace = Boolean(store.selectedWorkspacePath?.trim());
  const canMutate = store.connectionMode === 'server-hub' && Boolean(store.createRule);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);

  const [newScope, setNewScope] = useState<ProjectRuleScope>(hasWorkspace ? 'workspace' : 'global');
  const [newName, setNewName] = useState('');
  const [newContent, setNewContent] = useState('');
  const [createError, setCreateError] = useState('');
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [editContent, setEditContent] = useState('');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scopeKey = `${store.connectionMode}\0${store.selectedWorkspacePath?.trim() ?? ''}\0${store.gatewayBaseUrl ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  useEffect(() => {
    void store.refreshRules?.();
  }, [store.refreshRules, store.selectedWorkspacePath, store.connectionMode, store.gatewayBaseUrl]);

  useEffect(() => {
    if (!hasWorkspace && newScope !== 'global') setNewScope('global');
  }, [hasWorkspace, newScope]);

  useEffect(() => {
    setSelectedId(null);
    setCreating(false);
    setEditing(false);
    setEditContent('');
    setEditError('');
    setCreateError('');
    setConfirmDelete(false);
    setTogglingId(null);
    setSavingEdit(false);
    setSubmittingCreate(false);
    setDeleting(false);
  }, [store.selectedWorkspacePath, store.connectionMode, store.gatewayBaseUrl]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [selectedId]);

  const selectedRule = useMemo(
    () => (selectedId ? rules.find((r) => r.id === selectedId) ?? null : null),
    [rules, selectedId],
  );

  useEffect(() => {
    if (!creating && !selectedRule) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) { setConfirmDelete(false); return; }
      if (editing) { setEditing(false); setEditError(''); return; }
      if (creating) { setCreating(false); setCreateError(''); return; }
      setSelectedId(null);
    });
  }, [confirmDelete, creating, editing, selectedRule]);

  const handleToggle = async (rule: ProjectRuleItem, nextEnabled: boolean) => {
    if (!store.patchRule || togglingId) return;
    const startedScope = scopeKeyRef.current;
    setTogglingId(rule.id);
    try {
      const res = await store.patchRule({ id: rule.id, enabled: nextEnabled });
      if (scopeKeyRef.current !== startedScope) return;
      if (!res.ok) store.pushToast(res.error || (isEn ? 'Failed to toggle rule' : '切换规则状态失败'));
    } finally {
      if (scopeKeyRef.current === startedScope) setTogglingId(null);
    }
  };

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!store.createRule || submittingCreate) return;
    const trimmedName = newName.trim();
    if (!trimmedName) {
      setCreateError(isEn ? 'Rule filename is required.' : '请填写规则文件名。');
      return;
    }
    if (!newContent.trim()) {
      setCreateError(isEn ? 'Rule Markdown content cannot be empty.' : '规则正文不能为空。');
      return;
    }
    const startedScope = scopeKeyRef.current;
    setSubmittingCreate(true);
    setCreateError('');
    try {
      const res = await store.createRule({
        scope: newScope,
        name: trimmedName,
        content: newContent,
      });
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setNewName('');
        setNewContent('');
        setCreating(false);
      } else {
        setCreateError(res.error || (isEn ? 'Failed to create rule.' : '创建规则失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setSubmittingCreate(false);
    }
  };

  const handleSaveEdit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedRule || !store.patchRule || savingEdit) return;
    const startedScope = scopeKeyRef.current;
    setSavingEdit(true);
    setEditError('');
    try {
      const res = await store.patchRule({ id: selectedRule.id, content: editContent });
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setEditing(false);
        store.pushToast(isEn ? `Saved ${selectedRule.name}` : `已保存规则 ${selectedRule.name}`);
      } else {
        setEditError(res.error || (isEn ? 'Failed to save rule.' : '保存规则失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setSavingEdit(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedRule || !store.deleteRule || deleting) return;
    const startedScope = scopeKeyRef.current;
    setDeleting(true);
    setEditError('');
    try {
      const res = await store.deleteRule(selectedRule.id);
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setConfirmDelete(false);
        setEditing(false);
        setSelectedId(null);
      } else {
        setEditError(res.error || (isEn ? 'Failed to delete rule.' : '删除规则失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setDeleting(false);
    }
  };

  const grouped = useMemo(() => {
    const groups: Array<{ key: ProjectRuleScope; title: string; items: ProjectRuleItem[] }> = [
      { key: 'global', title: isEn ? 'Global Rules (~/.Osmat/rules)' : '全局规则（~/.Osmat/rules）', items: [] },
      { key: 'workspace-root', title: isEn ? 'Workspace Root (AGENTS.md / CLAUDE.md)' : '工作区根目录（AGENTS.md / CLAUDE.md）', items: [] },
      { key: 'workspace', title: isEn ? 'Workspace Modular (.Osmat/rules)' : '工作区模块化规则（.Osmat/rules）', items: [] },
    ];
    for (const rule of rules) {
      groups.find((g) => g.key === rule.scope)?.items.push(rule);
    }
    return groups.filter((g) => g.items.length > 0);
  }, [rules, isEn]);

  if (creating) {
    return (
      <div className="rules-hub-panel" data-rules-hub-view="create">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setCreating(false); setCreateError(''); }}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Rules' : '返回规则列表'}</span>
          </button>
          <strong>{isEn ? 'New Rule File' : '新建规则文件'}</strong>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="rules-hub-form">
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field-shell">
              <label htmlFor={`${baseId}-scope`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                {isEn ? 'Scope' : '作用域'}
              </label>
              <select
                id={`${baseId}-scope`}
                className="field-select"
                value={newScope}
                onChange={(e) => {
                  const next = e.target.value as ProjectRuleScope;
                  setNewScope(next);
                  if (next === 'workspace-root' && !['AGENTS.md', 'AGENT.md', 'CLAUDE.md'].includes(newName.trim())) {
                    setNewName('AGENTS.md');
                  }
                }}
              >
                {hasWorkspace ? <option value="workspace">{isEn ? 'Workspace (.Osmat/rules/)' : '工作区 (.Osmat/rules/)'}</option> : null}
                {hasWorkspace ? <option value="workspace-root">{isEn ? 'Workspace Root (AGENTS.md)' : '工作区根目录 (AGENTS.md)'}</option> : null}
                <option value="global">{isEn ? 'Global (~/.Osmat/rules/)' : '全局 (~/.Osmat/rules/)'}</option>
              </select>
            </div>
            <div className="field-shell">
              <label htmlFor={`${baseId}-name`} className="visually-hidden">{isEn ? 'Filename' : '文件名'}</label>
              <input
                id={`${baseId}-name`}
                type="text"
                className="field-input mono"
                placeholder={newScope === 'workspace-root' ? 'AGENTS.md' : (isEn ? 'coding-style.md' : '例如：coding-style.md')}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </div>
          </div>

          <div className="field-shell" style={{ alignItems: 'stretch' }}>
            <label htmlFor={`${baseId}-body`} className="visually-hidden">{isEn ? 'Rule instructions' : '规则正文'}</label>
            <textarea
              id={`${baseId}-body`}
              className="field-textarea mono"
              rows={8}
              placeholder={isEn ? 'Write Markdown coding guidelines and constraints…' : '编写 Markdown 工程规范、约束与检查清单…'}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
            />
          </div>

          {createError ? (
            <div className="rules-hub-error" role="alert">
              <IconAlertFence size={14} />
              <span>{createError}</span>
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="submit" className="btn btn-primary btn-compact" disabled={submittingCreate || !newName.trim() || !newContent.trim()}>
              {submittingCreate ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Create Rule' : '创建规则')}
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (selectedRule) {
    const badge = scopeBadge(selectedRule.scope, isEn);
    return (
      <div className="rules-hub-panel" data-rules-hub-view="detail">
        <div className="settings-sub-back-bar">
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => { setSelectedId(null); setEditing(false); setEditError(''); setConfirmDelete(false); }}
          >
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Rules' : '返回规则列表'}</span>
          </button>
          <strong className="mono">{selectedRule.name}</strong>
          <span className={badge.className}>{badge.label}</span>
          <span className="pill pill-muted tabular">{formatChars(selectedRule.charCount, isEn)}</span>
        </div>

        <div className="stat-tile" style={{ gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <code className="muted-text" style={{ fontSize: '0.78125rem' }}>{selectedRule.relativePath}</code>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
                {selectedRule.enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Disabled' : '已停用')}
              </span>
              <ModernSwitch
                checked={selectedRule.enabled}
                disabled={!canMutate || togglingId === selectedRule.id}
                onChange={(next) => { void handleToggle(selectedRule, next); }}
                ariaLabel={isEn ? `Toggle ${selectedRule.name}` : `切换规则 ${selectedRule.name}`}
              />
            </div>
          </div>
        </div>

        {editing ? (
          <form onSubmit={(e) => void handleSaveEdit(e)} className="rules-hub-form">
            <div className="field-shell" style={{ alignItems: 'stretch' }}>
              <label htmlFor={`${baseId}-edit`} className="visually-hidden">{isEn ? 'Rule content' : '规则正文'}</label>
              <textarea
                id={`${baseId}-edit`}
                className="field-textarea mono"
                rows={10}
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
              />
            </div>
            {editError ? (
              <div className="rules-hub-error" role="alert">
                <IconAlertFence size={14} />
                <span>{editError}</span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setEditing(false); setEditError(''); }}>
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button type="submit" className="btn btn-primary btn-compact" disabled={savingEdit}>
                {savingEdit ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存更改')}
              </button>
            </div>
          </form>
        ) : (
          <>
            <ScrollableCodeRegion
              className="stat-tile mono rules-hub-preview"
              aria-label={isEn ? `Rule content for ${selectedRule.name}` : `规则 ${selectedRule.name} 正文预览`}
              style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.8125rem' }}
            >
              {selectedRule.content || (isEn ? '(Empty file)' : '（空文件）')}
            </ScrollableCodeRegion>
            {editError ? (
              <div className="rules-hub-error" role="alert">
                <IconAlertFence size={14} />
                <span>{editError}</span>
              </div>
            ) : null}
            {canMutate ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  onClick={() => { setEditContent(selectedRule.content); setEditing(true); setEditError(''); }}
                >
                  <IconEdit size={13} />
                  <span>{isEn ? 'Edit Markdown' : '编辑正文'}</span>
                </button>
                <InlineConfirmDelete
                  confirming={confirmDelete}
                  busy={deleting}
                  isEn={isEn}
                  onArm={() => setConfirmDelete(true)}
                  onCancel={() => setConfirmDelete(false)}
                  onConfirm={() => { void handleDelete(); }}
                />
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="rules-hub-panel" data-rules-hub-view="list">
      <div className="rules-hub-header">
        <div className="rules-hub-budget">
          <span className="pill pill-ok tabular" data-rules-enabled-count={summary.enabledCount}>
            {isEn ? `${summary.enabledCount}/${summary.totalCount} active` : `已启用 ${summary.enabledCount}/${summary.totalCount}`}
          </span>
          <span
            className={`pill tabular ${summary.truncated ? 'pill-warn' : 'pill-muted'}`}
            data-rules-char-budget={`${summary.totalChars}/${summary.maxChars}`}
          >
            {summary.totalChars.toLocaleString('en-US')} / {summary.maxChars.toLocaleString('en-US')} {isEn ? 'chars' : '字符'}
          </span>
        </div>
        {canMutate ? (
          <button type="button" className="btn btn-primary btn-compact" onClick={() => { setCreating(true); setCreateError(''); }}>
            <IconPlus size={14} />
            <span>{isEn ? 'New Rule' : '新建规则'}</span>
          </button>
        ) : null}
      </div>

      {summary.truncated ? (
        <div className="rules-truncation-alert" role="status" data-rules-truncated="true">
          <IconAlertFence size={15} />
          <div className="rules-truncation-body">
            <strong>
              {isEn
                ? `Combined rules exceed ${summary.maxChars.toLocaleString('en-US')} chars and will be smart-truncated`
                : `已启用规则超出 ${summary.maxChars.toLocaleString('en-US')} 字符上限，系统提示词将自动截断中段`}
            </strong>
            {summary.omittedHeadings.length > 0 ? (
              <span className="muted-text">
                {isEn ? 'Omitted headings: ' : '已省略章节：'}
                {summary.omittedHeadings.slice(0, 6).join(' · ')}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {grouped.length === 0 ? (
        <div className="stat-tile" style={{ alignItems: 'center', textAlign: 'center', padding: '24px 16px', gap: 8 }}>
          <IconFileText size={20} />
          <strong style={{ fontSize: '0.875rem', fontWeight: 600 }}>
            {isEn ? 'No project or global rules found' : '尚未发现项目或全局规则'}
          </strong>
          <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
            {isEn
              ? 'Create Markdown guidelines in ~/.Osmat/rules/, AGENTS.md, or .Osmat/rules/.'
              : '可在 ~/.Osmat/rules/、工作区 AGENTS.md 或 .Osmat/rules/ 中维护 Markdown 规范。'}
          </span>
        </div>
      ) : (
        <div className="rules-hub-scroll-list">
          {grouped.map((group) => (
            <section key={group.key} className="rules-hub-group">
              <h3 className="rules-hub-group-title">{group.title}</h3>
              <div className="rules-hub-rows">
                {group.items.map((rule) => {
                  const badge = scopeBadge(rule.scope, isEn);
                  return (
                    <div key={rule.id} className="stat-tile rules-hub-row" data-rule-id={rule.id}>
                      <button
                        type="button"
                        className="rules-hub-row-main"
                        onClick={() => { setSelectedId(rule.id); setEditing(false); setEditError(''); }}
                      >
                        <div className="rules-hub-row-top">
                          <IconFileText size={14} />
                          <strong className="mono">{rule.name}</strong>
                          <span className={badge.className}>{badge.label}</span>
                        </div>
                        <div className="rules-hub-row-meta">
                          <span className="muted-text mono">{rule.relativePath}</span>
                          <span className="muted-text tabular">{formatChars(rule.charCount, isEn)}</span>
                        </div>
                      </button>
                      <div className="rules-hub-row-actions">
                        <ModernSwitch
                          checked={rule.enabled}
                          disabled={!canMutate || togglingId === rule.id}
                          onChange={(next) => { void handleToggle(rule, next); }}
                          ariaLabel={isEn ? `Toggle ${rule.name}` : `切换规则 ${rule.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-compact btn-subtle"
                          aria-label={isEn ? `Inspect ${rule.name}` : `查看 ${rule.name}`}
                          onClick={() => { setSelectedId(rule.id); setEditing(false); setEditError(''); }}
                        >
                          <IconChevronRight size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
