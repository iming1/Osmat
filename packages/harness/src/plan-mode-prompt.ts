import type { PermissionPolicy } from '@osmat/protocol';

/**
 * Concise read-only planning instruction block injected into the volatile prompt layer
 * when `permissionPolicy === 'plan'` so `stable + context` KV-Cache prefixes remain intact.
 * Zero `node:*` or DOM imports.
 * Author: Tanner
 */
export function buildPlanModeInstructionBlock(permissionPolicy?: PermissionPolicy): string | null {
  if (permissionPolicy !== 'plan') return null;
  return [
    '<plan_mode_readonly>',
    'Plan Mode is active (read-only). Mutating tools, shell execution, and device actuation are disabled.',
    '- Inspect the workspace with read-only tools and track steps with `todo_write` as needed.',
    '- Do NOT attempt to edit, create, or delete files, run shell commands, or spawn writable subagents.',
    '- Present a clear, grounded implementation plan with exact file paths and verification steps so the user can switch out of Plan Mode to execute.',
    '</plan_mode_readonly>',
  ].join('\n');
}
