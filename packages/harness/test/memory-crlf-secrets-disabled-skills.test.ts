import { describe, expect, it } from 'vitest';
import {
  DeclarativeMemoryStore,
  MEMORY_CHAR_LIMIT,
  SkillsRegistry,
  USER_CHAR_LIMIT,
  analyzeTaskPrompt,
  dispatchExtendedProductionTool,
  redactMemorySecrets,
  routeTaskAndModel,
} from '../src/index.js';
import { CLAUDE_MODEL, createV2Workspace, makeCall, makeDiy } from './helpers/v2-test-fixtures.js';

/**
 * Regression suite for:
 * 1. CRLF / CR raw memory hydration in `DeclarativeMemoryStore`.
 * 2. Quoted multi-word secret redaction (with idempotency and newline termination).
 * 3. Metadata-only projection for disabled/blocked skills in `skill_manage`.
 * Author: Tanner
 */

describe('@osmat/harness — CRLF memory, quoted secrets, and disabled skill masking', () => {
  it('hydrates CRLF, CR, and mixed line endings in memoryRaw and userRaw into separate entries while preserving limits', () => {
    const crlfStore = new DeclarativeMemoryStore({
      memoryRaw: 'Fact A\r\n§\r\nFact B\r\n§\r\nFact C',
      userRaw: 'Pref 1\r§\rPref 2\r\n§\nPref 3',
    });
    expect(crlfStore.getState().memoryEntries).toEqual(['Fact A', 'Fact B', 'Fact C']);
    expect(crlfStore.getState().userEntries).toEqual(['Pref 1', 'Pref 2', 'Pref 3']);

    // Embedded section signs inside an entry stay within that entry and char limits still apply
    const oversizedMemory = ['A'.repeat(1200), 'B'.repeat(1200)].join('\r\n§\r\n');
    const oversizedUser = ['U'.repeat(900), 'V'.repeat(900)].join('\r§\r');
    const boundedStore = new DeclarativeMemoryStore({
      memoryRaw: oversizedMemory,
      userRaw: oversizedUser,
    });
    expect(boundedStore.getState().memoryChars).toBeLessThanOrEqual(MEMORY_CHAR_LIMIT);
    expect(boundedStore.getState().userChars).toBeLessThanOrEqual(USER_CHAR_LIMIT);
    expect(boundedStore.getState().memoryEntries).toEqual(['B'.repeat(1200)]);
    expect(boundedStore.getState().userEntries).toEqual(['V'.repeat(900)]);
  });

  it('redacts quoted multi-word secrets in JSON and key-value formats idempotently and stops at newlines', () => {
    const raw = [
      '{"password": "correct horse battery staple", "username": "safe_user_123"}',
      'api_key="my secret key 12345"',
      "secret_key='my single quoted passphrase 42'",
      '{"client_secret": "escaped \\"quote\\" secret value"}',
      'access_token="unclosed value on line one\nnext_line="keep_this_intact"',
    ].join('\n');

    const first = redactMemorySecrets(raw);
    expect(first.redactedCount).toBe(4);
    expect(first.sanitized).toContain('{"password": "[REDACTED]", "username": "safe_user_123"}');
    expect(first.sanitized).toContain('api_key="[REDACTED]"');
    expect(first.sanitized).toContain("secret_key='[REDACTED]'");
    expect(first.sanitized).toContain('{"client_secret": "[REDACTED]"}');
    expect(first.sanitized).toContain('access_token="unclosed value on line one\nnext_line="keep_this_intact"');

    const second = redactMemorySecrets(first.sanitized);
    expect(second.redactedCount).toBe(0);
    expect(second.sanitized).toBe(first.sanitized);
  });

  it('omits content for disabled skills in skill_manage create, patch, and toggle while keeping enabled payloads', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('Manage skills', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createV2Workspace();
    const memoryStore = new DeclarativeMemoryStore();
    const registry = new SkillsRegistry();

    // 1. create with enabled: false omits content
    const disabledCreate = await dispatchExtendedProductionTool({
      call: makeCall('sm-create-off', 'skill_manage', {
        action: 'create',
        id: 'disabled-created-skill',
        name: 'Disabled Created Skill',
        summary: 'Created disabled',
        content: 'SECRET_DISABLED_CREATE_BODY',
        enabled: false,
      }),
      decision,
      workspace,
      memoryStore,
      skillsRegistry: registry,
    });
    expect(disabledCreate?.isError).toBe(false);
    expect(disabledCreate?.content).not.toContain('SECRET_DISABLED_CREATE_BODY');
    const createdOffPayload = JSON.parse(disabledCreate!.content) as { ok: boolean; skill: Record<string, unknown> };
    expect(createdOffPayload.ok).toBe(true);
    expect(createdOffPayload.skill.enabled).toBe(false);
    expect(createdOffPayload.skill).not.toHaveProperty('content');

    // 2. create with enabled: true preserves content
    const enabledCreate = await dispatchExtendedProductionTool({
      call: makeCall('sm-create-on', 'skill_manage', {
        action: 'create',
        id: 'enabled-skill',
        name: 'Enabled Skill',
        summary: 'Created enabled',
        content: 'SECRET_DISABLED_PLAYBOOK_BODY',
        enabled: true,
      }),
      decision,
      workspace,
      memoryStore,
      skillsRegistry: registry,
    });
    expect(enabledCreate?.isError).toBe(false);
    expect(JSON.parse(enabledCreate!.content).skill.content).toBe('SECRET_DISABLED_PLAYBOOK_BODY');

    // 3. toggle disabling an enabled skill omits content
    const disabledToggle = await dispatchExtendedProductionTool({
      call: makeCall('sm-toggle-off', 'skill_manage', {
        action: 'toggle',
        id: 'enabled-skill',
        enabled: false,
      }),
      decision,
      workspace,
      memoryStore,
      skillsRegistry: registry,
    });
    expect(disabledToggle?.isError).toBe(false);
    expect(disabledToggle?.content).not.toContain('SECRET_DISABLED_PLAYBOOK_BODY');
    const toggledOffPayload = JSON.parse(disabledToggle!.content) as { ok: boolean; skill: Record<string, unknown> };
    expect(toggledOffPayload.skill).toMatchObject({ id: 'enabled-skill', enabled: false });
    expect(toggledOffPayload.skill).not.toHaveProperty('content');

    // 4. patch on a disabled skill omits content
    const disabledPatch = await dispatchExtendedProductionTool({
      call: makeCall('sm-patch-off', 'skill_manage', {
        action: 'patch',
        id: 'enabled-skill',
        summary: 'Updated summary while disabled',
      }),
      decision,
      workspace,
      memoryStore,
      skillsRegistry: registry,
    });
    expect(disabledPatch?.isError).toBe(false);
    expect(disabledPatch?.content).not.toContain('SECRET_DISABLED_PLAYBOOK_BODY');
    const patchedOffPayload = JSON.parse(disabledPatch!.content) as { ok: boolean; skill: Record<string, unknown> };
    expect(patchedOffPayload.skill).toMatchObject({
      id: 'enabled-skill',
      summary: 'Updated summary while disabled',
      enabled: false,
    });
    expect(patchedOffPayload.skill).not.toHaveProperty('content');

    // 5. toggle re-enabling restores full skill payload with content
    const reenabledToggle = await dispatchExtendedProductionTool({
      call: makeCall('sm-toggle-on', 'skill_manage', {
        action: 'toggle',
        id: 'enabled-skill',
        enabled: true,
      }),
      decision,
      workspace,
      memoryStore,
      skillsRegistry: registry,
    });
    expect(reenabledToggle?.isError).toBe(false);
    expect(JSON.parse(reenabledToggle!.content).skill.content).toBe('SECRET_DISABLED_PLAYBOOK_BODY');
  });
});
