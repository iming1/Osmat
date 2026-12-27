/**
 * Host-owned declarative settings form renderer (`plugins/DeclarativePluginSettingsForm.tsx`).
 * Renders constrained field descriptors (`boolean`, `text`, `url`, `secret`, `select`, `number`)
 * strictly with native host primitives and input validation. Zero raw HTML or third-party JS execution.
 * Author: Tanner
 */
import { Fragment, useEffect, useId, useState, type FormEvent } from 'react';
import type {
  OsmatPluginSettingsField,
  OsmatPluginSettingsValues,
} from '@osmat/protocol';
import {
  SettingsDivider,
  SettingsFieldRow,
  SettingsSwitchRow,
} from '../components/Primitives';

export interface DeclarativeSettingsValidationResult {
  valid: boolean;
  errors: Record<string, string>;
  values: OsmatPluginSettingsValues;
  clearedSecrets: string[];
}

function isValidUrlWithProtocols(raw: string, allowedProtocols?: readonly ('http:' | 'https:')[]): boolean {
  try {
    const parsed = new URL(raw);
    const protocols = allowedProtocols && allowedProtocols.length > 0
      ? allowedProtocols
      : (['http:', 'https:'] as const);
    return (protocols as readonly string[]).includes(parsed.protocol);
  } catch {
    return false;
  }
}

function fieldLabel(field: OsmatPluginSettingsField, isEn: boolean): string {
  return isEn ? (field.labelEn ?? field.label) : field.label;
}

function fieldDescription(field: OsmatPluginSettingsField, isEn: boolean): string | undefined {
  return isEn ? (field.descriptionEn ?? field.description) : field.description;
}

function fieldPlaceholder(field: OsmatPluginSettingsField, isEn: boolean): string | undefined {
  return isEn ? (field.placeholderEn ?? field.placeholder) : field.placeholder;
}

export function buildInitialDeclarativeDraft(
  schema: readonly OsmatPluginSettingsField[],
  initialValues?: OsmatPluginSettingsValues,
): Record<string, boolean | string> {
  const draft: Record<string, boolean | string> = {};
  for (const field of schema) {
    const existing = initialValues?.[field.key];
    if (field.type === 'boolean') {
      draft[field.key] = typeof existing === 'boolean' ? existing : Boolean(field.defaultValue);
    } else if (field.type === 'secret') {
      draft[field.key] = '';
    } else if (field.type === 'number') {
      if (typeof existing === 'number' && Number.isFinite(existing)) {
        draft[field.key] = String(existing);
      } else if (typeof field.defaultValue === 'number' && Number.isFinite(field.defaultValue)) {
        draft[field.key] = String(field.defaultValue);
      } else {
        draft[field.key] = '';
      }
    } else if (field.type === 'select') {
      const candidate = typeof existing === 'string' ? existing : (field.defaultValue ?? field.options[0]?.value ?? '');
      draft[field.key] = candidate;
    } else {
      draft[field.key] = typeof existing === 'string' ? existing : (field.defaultValue ?? '');
    }
  }
  return draft;
}

export function validateDeclarativeSettings(
  schema: readonly OsmatPluginSettingsField[],
  draft: Record<string, boolean | string>,
  clearedSecrets: ReadonlySet<string>,
  isEn: boolean,
): DeclarativeSettingsValidationResult {
  const errors: Record<string, string> = {};
  const values: OsmatPluginSettingsValues = {};
  const cleared: string[] = [];

  for (const field of schema) {
    const label = fieldLabel(field, isEn);
    const raw = draft[field.key];

    if (field.type === 'boolean') {
      values[field.key] = Boolean(raw);
      continue;
    }

    if (field.type === 'secret') {
      const str = typeof raw === 'string' ? raw.trim() : '';
      const isCleared = clearedSecrets.has(field.key);
      if (isCleared) {
        cleared.push(field.key);
        if (field.required) {
          errors[field.key] = isEn ? `${label} is required` : `请填写 ${label}`;
        }
      } else if (str) {
        values[field.key] = str;
      } else if (field.required && !field.hasValue) {
        errors[field.key] = isEn ? `${label} is required` : `请填写 ${label}`;
      }
      continue;
    }

    if (field.type === 'number') {
      const str = typeof raw === 'string' ? raw.trim() : '';
      if (!str) {
        if (field.required) {
          errors[field.key] = isEn ? `${label} is required` : `请填写 ${label}`;
        }
        continue;
      }
      const parsed = Number(str);
      if (!Number.isFinite(parsed)) {
        errors[field.key] = isEn ? `${label} must be a valid number` : `${label} 必须是有效数字`;
        continue;
      }
      if (field.integer && !Number.isInteger(parsed)) {
        errors[field.key] = isEn ? `${label} must be an integer` : `${label} 必须是整数`;
        continue;
      }
      if (field.min !== undefined && parsed < field.min) {
        errors[field.key] = isEn ? `${label} must be >= ${field.min}` : `${label} 不能小于 ${field.min}`;
        continue;
      }
      if (field.max !== undefined && parsed > field.max) {
        errors[field.key] = isEn ? `${label} must be <= ${field.max}` : `${label} 不能大于 ${field.max}`;
        continue;
      }
      values[field.key] = parsed;
      continue;
    }

    if (field.type === 'select') {
      const str = typeof raw === 'string' ? raw : '';
      const allowed = field.options.some((opt) => opt.value === str);
      if (!str) {
        if (field.required) {
          errors[field.key] = isEn ? `Please select ${label}` : `请选择 ${label}`;
        }
      } else if (!allowed) {
        errors[field.key] = isEn ? `Invalid selection for ${label}` : `${label} 选项无效`;
      } else {
        values[field.key] = str;
      }
      continue;
    }

    if (field.type === 'url') {
      const str = typeof raw === 'string' ? raw.trim() : '';
      if (!str) {
        if (field.required) {
          errors[field.key] = isEn ? `${label} is required` : `请填写 ${label}`;
        } else {
          values[field.key] = '';
        }
        continue;
      }
      if (!isValidUrlWithProtocols(str, field.allowedProtocols)) {
        errors[field.key] = isEn
          ? `${label} must be a valid http(s) URL`
          : `${label} 必须是有效的 http/https 地址`;
        continue;
      }
      values[field.key] = str;
      continue;
    }

    // field.type === 'text'
    const str = typeof raw === 'string' ? raw.trim() : '';
    if (!str) {
      if (field.required) {
        errors[field.key] = isEn ? `${label} is required` : `请填写 ${label}`;
      } else {
        values[field.key] = '';
      }
      continue;
    }
    if (field.minLength !== undefined && str.length < field.minLength) {
      errors[field.key] = isEn
        ? `${label} must be at least ${field.minLength} characters`
        : `${label} 至少需要 ${field.minLength} 个字符`;
      continue;
    }
    if (field.maxLength !== undefined && str.length > field.maxLength) {
      errors[field.key] = isEn
        ? `${label} must be at most ${field.maxLength} characters`
        : `${label} 不能超过 ${field.maxLength} 个字符`;
      continue;
    }
    if (field.pattern) {
      try {
        const re = new RegExp(field.pattern);
        if (!re.test(str)) {
          errors[field.key] = isEn ? `${label} format is invalid` : `${label} 格式不正确`;
          continue;
        }
      } catch {
        // Ignore malformed schema regex to keep host UI resilient
      }
    }
    values[field.key] = str;
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    values,
    clearedSecrets: cleared,
  };
}

export interface DeclarativePluginSettingsFormProps {
  pluginId: string;
  schema: readonly OsmatPluginSettingsField[];
  values?: OsmatPluginSettingsValues;
  saving?: boolean;
  locale: 'zh' | 'en';
  redlineNote?: string;
  onSave?: (next: OsmatPluginSettingsValues, clearedSecrets: readonly string[]) => Promise<boolean> | boolean;
  onToast?: (message: string) => void;
}

export function DeclarativePluginSettingsForm({
  pluginId,
  schema,
  values,
  saving = false,
  locale,
  redlineNote,
  onSave,
  onToast,
}: DeclarativePluginSettingsFormProps) {
  const isEn = locale === 'en';
  const baseId = useId().replace(/:/g, '');
  const [draft, setDraft] = useState<Record<string, boolean | string>>(() =>
    buildInitialDeclarativeDraft(schema, values),
  );
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setDraft(buildInitialDeclarativeDraft(schema, values));
    setClearedSecrets(new Set());
    setErrors({});
  }, [pluginId, schema, values]);

  const updateField = (key: string, nextVal: boolean | string) => {
    setDraft((prev) => ({ ...prev, [key]: nextVal }));
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const result = validateDeclarativeSettings(schema, draft, clearedSecrets, isEn);
    if (!result.valid) {
      setErrors(result.errors);
      const firstError = Object.values(result.errors)[0];
      if (firstError) onToast?.(firstError);
      return;
    }
    setErrors({});
    if (!onSave) return;
    setSubmitting(true);
    try {
      const ok = await onSave(result.values, result.clearedSecrets);
      if (ok) {
        setClearedSecrets(new Set());
        setDraft((prev) => {
          const next = { ...prev };
          for (const field of schema) {
            if (field.type === 'secret') next[field.key] = '';
          }
          return next;
        });
        onToast?.(isEn ? 'Plugin settings saved' : '插件配置已保存');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const busy = saving || submitting;

  return (
    <form
      className="settings-inline-form"
      noValidate
      data-plugin-declarative-form={pluginId}
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
    >
      {schema.map((field, idx) => {
        const inputId = `${baseId}-${field.key}`;
        const errorText = errors[field.key];
        const label = fieldLabel(field, isEn);
        const detail = fieldDescription(field, isEn);
        const placeholder = fieldPlaceholder(field, isEn);

        return (
          <Fragment key={field.key}>
            {idx > 0 ? <SettingsDivider /> : null}
            {field.type === 'boolean' ? (
              <SettingsSwitchRow
                title={label}
                detail={detail}
                checked={Boolean(draft[field.key])}
                disabled={busy || field.disabled}
                onChange={(next) => updateField(field.key, next)}
              />
            ) : (
              <SettingsFieldRow title={label} detail={detail}>
                {field.type === 'select' ? (
                  <select
                    id={inputId}
                    aria-label={label}
                    aria-invalid={errorText ? 'true' : undefined}
                    disabled={busy || field.disabled}
                    value={String(draft[field.key] ?? '')}
                    onChange={(e) => updateField(field.key, e.target.value)}
                  >
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {isEn ? (opt.labelEn ?? opt.label) : opt.label}
                      </option>
                    ))}
                  </select>
                ) : field.type === 'secret' ? (
                  <div className="settings-inline-form">
                    <input
                      id={inputId}
                      type="password"
                      autoComplete="new-password"
                      aria-label={label}
                      aria-invalid={errorText ? 'true' : undefined}
                      disabled={busy || field.disabled}
                      placeholder={
                        clearedSecrets.has(field.key)
                          ? (isEn ? 'Will clear saved secret on save' : '保存后将清除已存凭据')
                          : field.hasValue && field.maskedPreview
                            ? field.maskedPreview
                            : (placeholder ?? (isEn ? 'Enter secret' : '输入凭据'))
                      }
                      value={String(draft[field.key] ?? '')}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val) {
                          setClearedSecrets((prev) => {
                            if (!prev.has(field.key)) return prev;
                            const next = new Set(prev);
                            next.delete(field.key);
                            return next;
                          });
                        }
                        updateField(field.key, val);
                      }}
                    />
                    {field.allowClear !== false && field.hasValue ? (
                      <button
                        type="button"
                        className="btn btn-compact btn-subtle"
                        disabled={busy || field.disabled}
                        onClick={() => {
                          setClearedSecrets((prev) => {
                            const next = new Set(prev);
                            if (next.has(field.key)) next.delete(field.key);
                            else next.add(field.key);
                            return next;
                          });
                          updateField(field.key, '');
                        }}
                      >
                        {clearedSecrets.has(field.key)
                          ? (isEn ? 'Keep Saved Secret' : '撤销清除')
                          : (isEn ? 'Clear Saved Secret' : '清除已存凭据')}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <input
                    id={inputId}
                    type={field.type === 'url' ? 'url' : field.type === 'number' ? 'number' : 'text'}
                    aria-label={label}
                    aria-invalid={errorText ? 'true' : undefined}
                    disabled={busy || field.disabled}
                    placeholder={placeholder}
                    min={field.type === 'number' ? field.min : undefined}
                    max={field.type === 'number' ? field.max : undefined}
                    step={field.type === 'number' ? field.step : undefined}
                    minLength={field.type === 'text' ? field.minLength : undefined}
                    maxLength={field.type === 'text' ? field.maxLength : undefined}
                    value={String(draft[field.key] ?? '')}
                    onChange={(e) => updateField(field.key, e.target.value)}
                  />
                )}
                {errorText ? (
                  <div className="osmat-auth-alert is-error" role="alert">
                    {errorText}
                  </div>
                ) : null}
              </SettingsFieldRow>
            )}
          </Fragment>
        );
      })}

      {redlineNote ? (
        <p className="muted-text" style={{ margin: '8px 0 0', fontSize: 12, lineHeight: 1.5 }}>
          {redlineNote}
        </p>
      ) : null}

      {onSave ? (
        <div className="settings-inline-actions" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
          <button type="submit" className="btn btn-compact btn-primary" disabled={busy}>
            {busy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Settings' : '保存配置')}
          </button>
        </div>
      ) : null}
    </form>
  );
}
