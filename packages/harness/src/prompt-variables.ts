/**
 * Osmat Isomorphic Prompt Variable Extractor & Plain-Text Substitutor (`prompt-variables.ts`).
 * Pure TypeScript ESM with zero `node:*` or DOM imports.
 * Security: Plain-text variable substitution only — never evaluates expressions,
 * never executes shell commands, and never recursively expands substituted values.
 * Author: Tanner
 */
import type { PromptVariableDescriptor } from '@osmat/protocol';

const VAR_NAME_RE = /^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.\-\u4e00-\u9fff]*$/;

interface ParsedVariableToken {
  name: string;
  defaultValue?: string;
  endIndex: number;
}

function parseMustacheToken(template: string, start: number): ParsedVariableToken | null {
  // Starts at `{{`
  const closeIdx = template.indexOf('}}', start + 2);
  if (closeIdx === -1) return null;
  const inner = template.slice(start + 2, closeIdx);
  if (!inner || inner.includes('\n') || inner.includes('{') || inner.includes('}')) return null;

  let namePart = inner;
  let defaultValue: string | undefined;
  const eqIdx = inner.indexOf('=');
  const colonIdx = inner.indexOf(':');
  const sepIdx =
    eqIdx >= 0 && colonIdx >= 0 ? Math.min(eqIdx, colonIdx) : eqIdx >= 0 ? eqIdx : colonIdx;

  if (sepIdx >= 0) {
    namePart = inner.slice(0, sepIdx);
    const rawDefault = inner.slice(sepIdx + 1);
    defaultValue = rawDefault.startsWith('-') && inner[sepIdx] === ':' ? rawDefault.slice(1) : rawDefault;
  }

  const name = namePart.trim();
  if (!VAR_NAME_RE.test(name)) return null;
  return {
    name,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    endIndex: closeIdx + 2,
  };
}

function parseDollarBraceToken(template: string, start: number): ParsedVariableToken | null {
  // Starts at `${`
  const closeIdx = template.indexOf('}', start + 2);
  if (closeIdx === -1) return null;
  const inner = template.slice(start + 2, closeIdx);
  if (!inner || inner.includes('\n') || inner.includes('{') || inner.includes('}')) return null;

  let namePart = inner;
  let defaultValue: string | undefined;
  const colonDashIdx = inner.indexOf(':-');
  const eqIdx = inner.indexOf('=');
  const colonIdx = inner.indexOf(':');

  if (colonDashIdx >= 0 && (eqIdx === -1 || colonDashIdx < eqIdx)) {
    namePart = inner.slice(0, colonDashIdx);
    defaultValue = inner.slice(colonDashIdx + 2);
  } else if (eqIdx >= 0 && (colonIdx === -1 || eqIdx < colonIdx)) {
    namePart = inner.slice(0, eqIdx);
    defaultValue = inner.slice(eqIdx + 1);
  } else if (colonIdx >= 0) {
    namePart = inner.slice(0, colonIdx);
    defaultValue = inner.slice(colonIdx + 1);
  }

  const name = namePart.trim();
  if (!VAR_NAME_RE.test(name)) return null;
  return {
    name,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    endIndex: closeIdx + 1,
  };
}

/**
 * Extract unique `{{var}}` and `${var}` placeholders in first-appearance order.
 * Skips backslash-escaped `\{{...}}` and `\${...}` tokens and leaves `$ARGUMENTS` untouched.
 */
export function extractPromptVariables(template: string): PromptVariableDescriptor[] {
  const result: PromptVariableDescriptor[] = [];
  const indexByName = new Map<string, number>();
  let i = 0;

  while (i < template.length) {
    const ch = template[i];
    if (ch === '\\') {
      if (template.startsWith('\\{{', i) || template.startsWith('\\${', i)) {
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    let token: ParsedVariableToken | null = null;
    if (ch === '{' && template[i + 1] === '{') {
      token = parseMustacheToken(template, i);
    } else if (ch === '$' && template[i + 1] === '{') {
      token = parseDollarBraceToken(template, i);
    }

    if (token) {
      const existingIdx = indexByName.get(token.name);
      if (existingIdx === undefined) {
        indexByName.set(token.name, result.length);
        result.push({
          name: token.name,
          ...(token.defaultValue !== undefined ? { defaultValue: token.defaultValue } : {}),
        });
      } else if (result[existingIdx]!.defaultValue === undefined && token.defaultValue !== undefined) {
        result[existingIdx] = { name: token.name, defaultValue: token.defaultValue };
      }
      i = token.endIndex;
      continue;
    }

    i += 1;
  }

  return result;
}

export function hasPromptVariables(template: string): boolean {
  return extractPromptVariables(template).length > 0;
}

/**
 * Substitute `{{var}}` and `${var}` placeholders with plain-text values in a single pass.
 * - Unescapes `\{{` -> `{{` and `\${` -> `${`.
 * - Never re-scans substituted values (no nested macro recursion).
 * - Leaves `$ARGUMENTS` and malformed/unclosed braces untouched.
 */
export function substitutePromptVariables(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
): string {
  const descriptors = extractPromptVariables(template);
  const fallbackDefaults = new Map<string, string>();
  for (const desc of descriptors) {
    if (desc.defaultValue !== undefined) fallbackDefaults.set(desc.name, desc.defaultValue);
  }

  const out: string[] = [];
  let i = 0;

  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '\\') {
      if (template.startsWith('\\{{', i)) {
        out.push('{{');
        i += 3;
        continue;
      }
      if (template.startsWith('\\${', i)) {
        out.push('${');
        i += 3;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    let token: ParsedVariableToken | null = null;
    if (ch === '{' && template[i + 1] === '{') {
      token = parseMustacheToken(template, i);
    } else if (ch === '$' && template[i + 1] === '{') {
      token = parseDollarBraceToken(template, i);
    }

    if (token) {
      const provided = values[token.name];
      const replacement =
        provided !== undefined
          ? provided
          : token.defaultValue ?? fallbackDefaults.get(token.name) ?? '';
      out.push(replacement);
      i = token.endIndex;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Substitute named `{{var}}` / `${var}` placeholders in a slash command template body
 * while keeping user-supplied `$ARGUMENTS` strictly literal (single pass, no re-parsing).
 */
export function substituteSlashCommandTemplate(
  body: string,
  values: Readonly<Record<string, string | undefined>>,
  rawArguments: string,
): string {
  const trimmedBody = body.trim();
  const args = rawArguments.trim();
  if (trimmedBody.includes('$ARGUMENTS')) {
    const descriptors = extractPromptVariables(trimmedBody);
    const resolvedValues: Record<string, string | undefined> = { ...values };
    for (const desc of descriptors) {
      if (resolvedValues[desc.name] === undefined && desc.defaultValue !== undefined) {
        resolvedValues[desc.name] = desc.defaultValue;
      }
    }
    return trimmedBody
      .split('$ARGUMENTS')
      .map((segment) => substitutePromptVariables(segment, resolvedValues))
      .join(args)
      .trim();
  }
  const substituted = substitutePromptVariables(trimmedBody, values);
  if (!args) return substituted;
  return `${substituted}\n\n${args}`;
}
