/**
 * Bilingual fallback tool catalog, Android standalone tool schemas,
 * and tool group classifier for `PromptSkillsMemoryPage.tsx`.
 * Author: Tanner
 */
import type { CompiledPromptToolDescriptor, CompiledSystemPrompt } from '@osmat/protocol';

interface BilingualToolCopy {
  readonly zh: string;
  readonly en: string;
}

export const FALLBACK_TOOL_DESCRIPTIONS = {
  glob_files: {
    zh: '按路径模式快速查找工作区内的匹配文件',
    en: 'Find matching workspace files by path pattern',
  },
  grep_search: {
    zh: '在项目源码中按关键词或正则检索内容与行号',
    en: 'Search project source code by keyword or regex with line numbers',
  },
  code_outline: {
    zh: '提取源码文件的类、函数、接口与符号大纲结构',
    en: 'Extract classes, functions, interfaces, and symbol outlines from source files',
  },
  symbol_search: {
    zh: '跨工作区按名称检索函数、类与类型定义位置',
    en: 'Search function, class, and type definitions across the workspace by name',
  },
  read_file: {
    zh: '读取指定文件的文本内容与行号片段',
    en: 'Read text content and line slices of a workspace file',
  },
  write_file: {
    zh: '创建或写入工作区文件并自动生成变更快照',
    en: 'Create or write a workspace file with an automatic rollback snapshot',
  },
  edit_file: {
    zh: '对已有文件执行精确替换并保留可回滚检查点',
    en: 'Apply targeted edits to an existing file with a rollback checkpoint',
  },
  delete_file: {
    zh: '安全删除工作区文件并自动生成可回滚检查点',
    en: 'Safely delete a workspace file with an automatic rollback checkpoint',
  },
  list_files: {
    zh: '列出工作区目录结构与文件清单',
    en: 'List workspace directory structure and files',
  },
  exec_shell: {
    zh: '在工作区中执行构建、测试、Git 等命令行操作',
    en: 'Run build, test, Git, and other shell commands in the workspace',
  },
  todo_write: {
    zh: '记录与更新多步骤任务的执行进度清单',
    en: 'Record and update progress checklists for multi-step tasks',
  },
  codemode: {
    zh: '在受限沙箱内批量执行计算与真实工作区编排脚本',
    en: 'Run sandboxed computation and workspace orchestration scripts in batch',
  },
  desktop_inspect: {
    zh: '无焦点干扰地枚举桌面窗口、控件树与离屏截图',
    en: 'Inspect desktop windows, control trees, and offscreen captures without stealing focus',
  },
  desktop_act: {
    zh: '在安全护栏下对桌面窗口执行聚焦、UI Automation 控件调用与键鼠操作',
    en: 'Focus desktop windows and run guarded UI Automation, keyboard, and mouse actions',
  },
  web_fetch: {
    zh: '抓取公开网页正文、API 文档或纯文本内容并转为结构化摘要',
    en: 'Fetch public web pages, API docs, or plain text as structured summaries',
  },
  web_search: {
    zh: '联网检索公开网页与文档结果并返回摘要与链接',
    en: 'Search public web pages and documentation and return summaries with links',
  },
  skill_view: {
    zh: '按需读取已启用技能的完整执行指引与注意事项',
    en: 'Read full instructions and guardrails for an enabled skill on demand',
  },
  skill_manage: {
    zh: '创建、更新或管理工作区自定义技能文档（SKILL.md）',
    en: 'Create, update, or manage custom workspace skill documents (SKILL.md)',
  },
  context_checkpoint: {
    zh: '主动压缩当前对话上下文并保留关键进展检查点',
    en: 'Compact the current conversation context while preserving key progress checkpoints',
  },
  tool_search: {
    zh: '按需检索并激活当前分层中延迟加载的扩展工具',
    en: 'Search and activate deferred extended tools in the current tier on demand',
  },
  delegate_subagent: {
    zh: '派发独立子智能体执行专项只读调研或定向代码修改',
    en: 'Delegate focused read-only research or targeted code changes to an isolated subagent',
  },
  phone_screen_launch: {
    zh: '在手机端启动目标应用或虚拟屏幕会话',
    en: 'Launch a target app or virtual display session on the phone',
  },
  phone_screen_observe: {
    zh: '观察手机界面控件索引树并截取屏幕以定位可交互元素',
    en: 'Inspect the phone UI control tree and capture screenshots to locate interactive elements',
  },
  phone_screen_act: {
    zh: '按控件索引在手机端执行受护栏保护的点击、输入与滑动',
    en: 'Perform guarded taps, text input, and swipes on the phone by control index',
  },
  android_media_control: {
    zh: '控制手机端系统媒体会话（切歌、暂停、音量等）',
    en: 'Control Android system media sessions (track skip, pause, volume, etc.)',
  },
  termux_exec: {
    zh: '在手机端执行内置 Termux / Shizuku 命令行诊断',
    en: 'Run built-in Termux or Shizuku shell diagnostics on the phone',
  },
  memory_manage: {
    zh: '读写手机本地私有长期记忆（MEMORY.md / USER.md）',
    en: 'Read and write local private long-term memory (MEMORY.md / USER.md)',
  },
  pc_list_devices: {
    zh: '列出当前在线的电脑工作站（AgentHub Runner）与工作区',
    en: 'List online PC workstations (AgentHub Runners) and their workspaces',
  },
  pc_control: {
    zh: '向指定在线电脑工作站委派命令或远程任务执行',
    en: 'Delegate commands or remote tasks to a selected online PC workstation',
  },
  remote_phone_list: {
    zh: '列出当前在线的跨端手机节点与已连接 ADB 设备',
    en: 'List online remote phone nodes and connected ADB devices',
  },
  remote_phone_control: {
    zh: '向指定在线手机节点或 ADB 设备委派受控操作',
    en: 'Delegate guarded actions to a selected online phone node or ADB device',
  },
  magpie_mcp: {
    zh: '调用云端 Magpie MCP 扩展工具与托管服务',
    en: 'Invoke cloud Magpie MCP extended tools and hosted services',
  },
  local_mcp: {
    zh: '调用全局 ~/.Osmat/mcp.json 与工作区 .Osmat/mcp.json 配置的本地 MCP 服务（可在 设置 > 本地 MCP 服务 中查看状态、重连与编辑）',
    en: 'Invoke local MCP servers configured in ~/.Osmat/mcp.json and workspace .Osmat/mcp.json (manage status, reconnect, and edit in Settings > Local MCP Servers)',
  },
  team: {
    zh: '组建多个 Agent 的团队，通过共享留言板派活、互相唤醒和汇报',
    en: 'Coordinate a multi-agent team to assign tasks, wake peers, and report via a shared board',
  },
  schedule_manage: {
    zh: '新建和管理一次性、固定间隔或 cron 定时任务，到点自动运行',
    en: 'Create and manage one-shot, interval, or cron scheduled tasks that run automatically',
  },
  bg_process: {
    zh: '在工作区内启停长运行后台进程（开发服务器/构建/监听），查看实时日志与发送 stdin',
    en: 'Start and stop long-running workspace background processes (dev servers/builds/watchers), stream logs, and send stdin',
  },
  android_notifications_read: {
    zh: '读取手机端 Tier 0 本地通知缓冲（自动脱敏支付与密码通知）',
    en: 'Read the phone Tier 0 local notification buffer (auto-redacting payment and password alerts)',
  },
  phone_assist_read: {
    zh: '读取手机端 Tier 1 前台识屏文本快照（无需 Shizuku，受收银台围栏保护）',
    en: 'Read the phone Tier 1 foreground screen text snapshot (no Shizuku required, protected by cashier fence)',
  },
  dovet_deliver: {
    zh: '通过 Dovet Relay 向手机或电脑交付最终成品文件',
    en: 'Deliver final output files to phone or PC via Dovet Relay',
  },
  dovet_inbox: {
    zh: '查看 Dovet 收件箱中跨端分享的文件与消息',
    en: 'Inspect cross-device files and messages in the Dovet inbox',
  },
  dovet_pull: {
    zh: '从 Dovet 收件箱拉取文件到手机本地沙箱工作区',
    en: 'Pull files from the Dovet inbox into the local sandbox workspace',
  },
  dovet_rooms: {
    zh: '列出或参与 Dovet 多端/多智能体协作房间',
    en: 'List or join Dovet multi-device and multi-agent collaboration rooms',
  },
} as const satisfies Record<string, BilingualToolCopy>;

const ANDROID_EXEC_SHELL_COPY: BilingualToolCopy = {
  zh: '在手机内置 POSIX 沙箱终端中执行命令、文件操作与脚本诊断',
  en: 'Run commands, file operations, and script diagnostics in the phone built-in POSIX sandbox shell',
};

const ANDROID_NATIVE_TOOL_ORDER: ReadonlyArray<keyof typeof FALLBACK_TOOL_DESCRIPTIONS> = [
  'list_files',
  'read_file',
  'write_file',
  'edit_file',
  'delete_file',
  'grep_search',
  'web_fetch',
  'web_search',
  'skill_view',
  'android_notifications_read',
  'phone_assist_read',
  'exec_shell',
  'termux_exec',
  'phone_screen_launch',
  'phone_screen_observe',
  'phone_screen_act',
  'android_media_control',
  'memory_manage',
  'todo_write',
  'pc_list_devices',
  'pc_control',
  'magpie_mcp',
  'dovet_deliver',
  'dovet_inbox',
  'dovet_pull',
  'dovet_rooms',
];

function buildAndroidNativeToolSchemas(isEn: boolean): ReadonlyArray<CompiledPromptToolDescriptor> {
  const key = isEn ? 'en' : 'zh';
  return ANDROID_NATIVE_TOOL_ORDER.map((name) => ({
    name,
    description: name === 'exec_shell' ? ANDROID_EXEC_SHELL_COPY[key] : FALLBACK_TOOL_DESCRIPTIONS[name][key],
  }));
}

const ANDROID_NATIVE_TOOL_SCHEMAS_ZH = buildAndroidNativeToolSchemas(false);
const ANDROID_NATIVE_TOOL_SCHEMAS_EN = buildAndroidNativeToolSchemas(true);

export function getAndroidNativeToolSchemas(isEn: boolean): ReadonlyArray<CompiledPromptToolDescriptor> {
  return isEn ? ANDROID_NATIVE_TOOL_SCHEMAS_EN : ANDROID_NATIVE_TOOL_SCHEMAS_ZH;
}

export function classifyToolGroup(name: string, isEn: boolean): string {
  if (
    [
      'list_files',
      'glob_files',
      'grep_search',
      'code_outline',
      'symbol_search',
      'read_file',
      'write_file',
      'edit_file',
      'delete_file',
    ].includes(name)
  ) {
    return isEn ? 'Workspace & Code' : '工作区代码';
  }
  if (
    [
      'exec_shell',
      'bg_process',
      'schedule_manage',
      'team',
      'board',
      'termux_exec',
      'codemode',
      'delegate_subagent',
    ].includes(name)
  ) {
    return isEn ? 'Terminal & Sandbox' : '终端与沙箱';
  }
  if (name.startsWith('phone_screen_') || name.startsWith('android_') || name === 'phone_assist_read') {
    return isEn ? 'Phone Control' : '手机控屏';
  }
  if (name.startsWith('desktop_')) {
    return isEn ? 'Windows Desktop' : 'Windows 桌面';
  }
  if (
    name === 'pc_list_devices' ||
    name === 'pc_control' ||
    name === 'remote_phone_list' ||
    name === 'remote_phone_control'
  ) {
    return isEn ? 'Cross-Device Workstations' : '跨端工作站';
  }
  if (name === 'magpie_mcp' || name === 'local_mcp' || name.startsWith('dovet_')) {
    return isEn ? 'Cloud & Transfer' : '云端与互传';
  }
  return isEn ? 'Capabilities & Context' : '能力与上下文';
}

export function hasLiveAndroidToolCatalog(
  isAndroidStandalone: boolean,
  compiledPrompt: CompiledSystemPrompt | null | undefined,
): boolean {
  return isAndroidStandalone && Boolean(compiledPrompt?.registeredTools?.length);
}
