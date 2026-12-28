import { expect, it } from 'vitest';
import { runningActivity, toolActivity } from '../src/lib/turnActivity';

it('tracks the current foreground operation and clears at completion or a new turn', () => {
  const shell = { kind: 'tool', title: 'exec_command', command: 'git status', status: 'running' };
  expect(runningActivity([shell])).toBe('git');
  expect(runningActivity([{ ...shell, command: 'python3 check.py' }])).toBe('python');
  expect(runningActivity([{ name: 'apply_patch', status: 'running' }])).toBe('edit');
  expect(runningActivity([{ ...shell, status: 'completed' }])).toBeUndefined();
  expect(runningActivity([shell, { kind: 'user' }, { ...shell, background: true }])).toBeUndefined();
});

it('identifies executables in local previews, remote JSON and paths without treating filenames as tools', () => {
  expect(toolActivity({ name: 'Bash', summary: 'echo ok' })).toBe('bash');
  expect(toolActivity({ title: 'exec_command', command: '{"cmd":"python3.12 -V"}' })).toBe('python');
  expect(toolActivity({ name: 'shell', summary: 'C:\\bin\\pwsh.exe -NoProfile' })).toBe('powershell');
  expect(toolActivity({ name: 'shell', summary: 'npm test' })).toBe('package');
  expect(toolActivity({ name: 'read_file', summary: 'git' })).toBe('read');
  expect(toolActivity({ name: 'mcp__figma__read' })).toBe('tool:FI');
  expect(toolActivity({ name: 'exec_command', command: 'constructor' })).toBe('command');
});
