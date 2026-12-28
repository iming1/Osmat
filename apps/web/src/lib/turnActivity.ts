export function inferToolCategory(name: string) {
  const key = name.toLowerCase();
  if (key.startsWith('mcp__')) return 'integration';
  if (/edit|write_file|write_to_file|patch|replace|create_file|delete_file|rename|hashline|rollback|filechange|文件修改|^write$/.test(key)) return 'edit';
  if (/web|fetch|http|url/.test(key)) return 'web';
  if (/search|grep|find|glob|list|检索/.test(key)) return 'search';
  if (/bash|shell|command|exec|terminal|write_stdin|run|命令/.test(key)) return 'command';
  if (/read|view|open_file|^cat$|读取/.test(key)) return 'read';
  return 'other';
}

const executables = {
  bash: 'bash', sh: 'bash', zsh: 'bash', pwsh: 'powershell', powershell: 'powershell',
  python: 'python', py: 'python', node: 'node', nodejs: 'node', bun: 'node', deno: 'node',
  git: 'git', docker: 'docker', podman: 'docker', npm: 'package', pnpm: 'package', yarn: 'package',
  pip: 'package', uv: 'package', cargo: 'package', gradle: 'build', gradlew: 'build', make: 'build',
  pytest: 'test', vitest: 'test', jest: 'test', adb: 'android', sqlite3: 'sql', psql: 'sql', mysql: 'sql',
  rg: 'search', grep: 'search', curl: 'web', wget: 'web', cat: 'read',
} as const;

export type TurnActivity = ReturnType<typeof inferToolCategory> | typeof executables[keyof typeof executables]
  | 'thinking' | 'reply' | 'waiting' | `tool:${string}`;

interface ToolSnapshot {
  kind?: string; status?: string; background?: boolean; title?: string; name?: string;
  command?: string; text?: string; summary?: string;
}

export function toolActivity(tool: ToolSnapshot): TurnActivity {
  const name = tool.name || tool.title || '';
  const category = inferToolCategory(name);
  if (category !== 'command' && category !== 'other' && category !== 'integration') return category;
  const raw = (tool.command || tool.summary || tool.text || '').slice(0, 512).trim();
  const command = raw.startsWith('{') ? raw.match(/"(?:cmd|command|CommandLine)"\s*:\s*"([^"]+)/)?.[1] : raw;
  const executable = command?.match(/^(?:[$>]\s*)?(?:sudo\s+)?["']?(?:[\w.:/\\-]+[/\\])?([\w-]+)(?:\.\d+)?(?:\.exe|\.cmd|\.bat)?["']?(?:\s|$)/i)?.[1];
  for (const token of [executable, name.split(/[._]/)[0]]) {
    const program = token?.toLowerCase().replace(/^python[23]$/, 'python');
    if (program && Object.hasOwn(executables, program)) return executables[program as keyof typeof executables];
  }
  if (category === 'other' || category === 'integration') {
    const initials = name.replace(/^mcp__/, '').match(/^[a-z][a-z0-9]?/i)?.[0];
    if (initials) return `tool:${initials.toUpperCase()}`;
  }
  return category;
}

export function runningActivity(items?: readonly ToolSnapshot[]): TurnActivity | undefined {
  if (!items) return;
  for (let index = items.length - 1; index >= 0; index--) {
    const tool = items[index]!;
    if (tool.kind === 'user') break;
    if ((!tool.kind || tool.kind === 'tool') && !tool.background && tool.status === 'running') return toolActivity(tool);
  }
}
