/**
 * Accessible create, rename, and delete confirmation dialogs for sidebar session groups (`SidebarGroupDialog.tsx`).
 * Enforces trimmed non-empty names up to 64 characters with case-insensitive duplicate validation.
 * Author: Tanner
 */
import { useEffect, useState, type FormEvent } from 'react';
import {
  normalizeSessionGroupName,
  SESSION_GROUP_NAME_MAX_LENGTH,
  validateSessionGroupName,
  type SessionGroup,
} from '@osmat/protocol';
import { formatGroupValidationError, type GroupDialogState } from '../hooks/useSidebarSessionGroups';
import { BottomSheet } from './Primitives';

export interface SidebarGroupDialogProps {
  dialog: GroupDialogState;
  groups: readonly SessionGroup[];
  isEn: boolean;
  onClose: () => void;
  onCreate: (name: string) => Promise<string | null>;
  onRename: (groupId: string, name: string) => Promise<string | null>;
  onDelete: (group: SessionGroup) => Promise<void>;
}

export function SidebarGroupDialog({
  dialog,
  groups,
  isEn,
  onClose,
  onCreate,
  onRename,
  onDelete,
}: SidebarGroupDialogProps) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!dialog) {
      setName('');
      setError(null);
      setSubmitting(false);
      return;
    }
    if (dialog.mode === 'rename') {
      setName(dialog.group.name);
      setError(null);
    } else if (dialog.mode === 'create') {
      setName('');
      setError(null);
    }
  }, [dialog]);

  if (!dialog) return null;

  if (dialog.mode === 'delete') {
    const handleConfirmDelete = async () => {
      if (submitting) return;
      setSubmitting(true);
      try {
        await onDelete(dialog.group);
      } finally {
        setSubmitting(false);
      }
    };
    return (
      <BottomSheet
        open
        onClose={() => { if (!submitting) onClose(); }}
        title={isEn ? 'Delete folder?' : '删除分组？'}
        subtitle={isEn ? 'Conversations inside will not be deleted.' : '分组内的会话不会被删除。'}
      >
        <div className="ah-sb-group-dialog-body">
          <p className="ah-sb-batch-confirm-copy">
            {isEn
              ? `Remove folder "${dialog.group.name}"? ${dialog.memberCount > 0 ? `${dialog.memberCount} ${dialog.memberCount === 1 ? 'session' : 'sessions'} will move back to Ungrouped.` : 'All sessions remain untouched.'}`
              : `确定删除分组「${dialog.group.name}」吗？${dialog.memberCount > 0 ? `其中的 ${dialog.memberCount} 个会话将移回「未分组」，不会丢失任何对话历史。` : '所有会话历史均不受影响。'}`}
          </p>
          <div className="ah-sb-batch-confirm-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={submitting}
              onClick={onClose}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={submitting}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {submitting
                ? (isEn ? 'Deleting…' : '正在删除…')
                : (isEn ? 'Delete folder' : '确认删除')}
            </button>
          </div>
        </div>
      </BottomSheet>
    );
  }

  const isRename = dialog.mode === 'rename';
  const excludeId = isRename ? dialog.group.id : undefined;
  const trimmedLen = normalizeSessionGroupName(name).length;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const check = validateSessionGroupName(name, groups, excludeId);
    if (!check.ok) {
      setError(formatGroupValidationError(check.code, isEn));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const serverErr = isRename
        ? await onRename(dialog.group.id, check.name)
        : await onCreate(check.name);
      if (serverErr) setError(serverErr);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BottomSheet
      open
      onClose={() => { if (!submitting) onClose(); }}
      title={isRename ? (isEn ? 'Rename folder' : '重命名分组') : (isEn ? 'New folder' : '新建分组')}
    >
      <form className="ah-sb-group-dialog-body" onSubmit={(e) => { void handleSubmit(e); }} noValidate>
        <label className="ah-sb-group-field">
          <span className="ah-sb-group-field-head">
            <span>{isEn ? 'Folder name' : '分组名称'}</span>
            <span className={`ah-sb-group-counter tabular${trimmedLen > SESSION_GROUP_NAME_MAX_LENGTH ? ' is-over' : ''}`}>
              {trimmedLen}/{SESSION_GROUP_NAME_MAX_LENGTH}
            </span>
          </span>
          <input
            type="text"
            className="ah-sb-group-input"
            value={name}
            autoFocus
            maxLength={SESSION_GROUP_NAME_MAX_LENGTH + 16}
            placeholder={isEn ? 'e.g. Frontend, Infra, Research' : '例如：前端开发、服务端、资料整理'}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'ah-sb-group-error' : undefined}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        {error ? (
          <p id="ah-sb-group-error" className="ah-sb-group-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="ah-sb-batch-confirm-actions">
          <button
            type="button"
            className="btn btn-subtle"
            disabled={submitting}
            onClick={onClose}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting}
          >
            {submitting
              ? (isEn ? 'Saving…' : '正在保存…')
              : isRename
                ? (isEn ? 'Save' : '保存')
                : (isEn ? 'Create' : '创建')}
          </button>
        </div>
      </form>
    </BottomSheet>
  );
}
