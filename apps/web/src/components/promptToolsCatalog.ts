/**
 * Tool catalog descriptors, grouping, and live/fallback resolution for `PromptSkillsMemoryPage`.
 * Author: Tanner
 */
import type { CompiledPromptToolDescriptor, CompiledSystemPrompt } from '@osmat/protocol';

export const FALLBACK_TOOL_DESCRIPTIONS = {
  glob_files: '按路径模式快速查找工作区内的匹配文件',
  grep_search: '在项目源码中按关键词或正则检索内容与行号',
  code_outline: '提取源码文件的类、函数、接口与符号大纲结构',
  symbol_search: '跨工作区按名称检索函数、类与类型定义位置',
  read_file: '读取指定文件的文本内容与行号片段',
  write_file: '创建或写入工作区文件并自动生成变更快照',
  edit_file: '对已有文件执行精确替换并保留可回滚检查点',
  delete_file: '安全删除工作区文件并自动生成可回滚检查点',
  list_files: '列出工作区目录结构与文件清单',
  exec_shell: '在工作区中执行构建、测试、Git 等命令行操作',
  todo_write: '记录与更新多步骤任务的执行进度清单',
  codemode: '在受限沙箱内批量执行计算与真实工作区编排脚本',
  desktop_inspect: '无焦点干扰地枚举桌面窗口、控件树与离屏截图',
  desktop_act: '在安全护栏下对桌面窗口执行聚焦、UI Automation 控件调用与键鼠操作',
  web_fetch: '抓取公开网页正文、API 文档或纯文本内容并转为结构化摘要',
  web_search: '联网检索公开网页与文档结果并返回摘要与链接',
  skill_view: '按需读取已启用技能的完整执行指引与注意事项',
  skill_manage: '创建、更新或管理工作区自定义技能文档（SKILL.md）',
  context_checkpoint: '主动压缩当前对话上下文并保留关键进展检查点',
  tool_search: '按需检索并激活当前分层中延迟加载的扩展工具',
  delegate_subagent: '派发独立子智能体执行专项只读调研或定向代码修改',
  phone_screen_launch: '在手机端启动目标应用或虚拟屏幕会话',
  phone_screen_observe: '观察手机界面控件索引树并截取屏幕以定位可交互元素',
  phone_screen_act: '按控件索引在手机端执行受护栏保护的点击、输入与滑动',
  android_media_control: '控制手机端系统媒体会话（切歌、暂停、音量等）',
  termux_exec: '在手机端执行内置 Termux / Shizuku 命令行诊断',
  memory_manage: '读写手机本地私有长期记忆（MEMORY.md / USER.md）',
  pc_list_devices: '列出当前在线的电脑工作站（AgentHub Runner）与工作区',
  pc_control: '向指定在线电脑工作站委派命令或远程任务执行',
  remote_phone_list: '列出当前在线的跨端手机节点与已连接 ADB 设备',
  remote_phone_control: '向指定在线手机节点或 ADB 设备委派受控操作',
  magpie_mcp: '调用云端 Magpie MCP 扩展工具与托管服务',
  local_mcp: '调用全局 ~/.Osmat/mcp.json 与工作区 .Osmat/mcp.json 配置的本地 MCP 服务（可在 设置 > 本地 MCP 服务 中查看状态、重连与编辑）',
  team: '组建多个 Agent 的团队，通过共享留言板派活、互相唤醒和汇报',
  schedule_manage: '新建和管理一次性、固定间隔或 cron 定时任务，到点自动运行',
  bg_process: '在工作区内启停长运行后台进程（开发服务器/构建/监听），查看实时日志与发送 stdin',
  android_notifications_read: '读取手机端 Tier 0 本地通知缓冲（自动脱敏支付与密码通知）',
  phone_assist_read: '读取手机端 Tier 1 前台识屏文本快照（无需 Shizuku，受收银台围栏保护）',
  dovet_deliver: '通过 Dovet Relay 向手机或电脑交付最终成品文件',
  dovet_inbox: '查看 Dovet 收件箱中跨端分享的文件与消息',
  dovet_pull: '从 Dovet 收件箱拉取文件到手机本地沙箱工作区',
  dovet_rooms: '列出或参与 Dovet 多端/多智能体协作房间',
} as const satisfies Record<string, string>;

export const ANDROID_NATIVE_TOOL_SCHEMAS: ReadonlyArray<CompiledPromptToolDescriptor> = [
  { name: 'list_files', description: FALLBACK_TOOL_DESCRIPTIONS.list_files },
  { name: 'read_file', description: FALLBACK_TOOL_DESCRIPTIONS.read_file },
  { name: 'write_file', description: FALLBACK_TOOL_DESCRIPTIONS.write_file },
  { name: 'edit_file', description: FALLBACK_TOOL_DESCRIPTIONS.edit_file },
  { name: 'delete_file', description: FALLBACK_TOOL_DESCRIPTIONS.delete_file },
  { name: 'grep_search', description: FALLBACK_TOOL_DESCRIPTIONS.grep_search },
  { name: 'web_fetch', description: FALLBACK_TOOL_DESCRIPTIONS.web_fetch },
  { name: 'web_search', description: FALLBACK_TOOL_DESCRIPTIONS.web_search },
  { name: 'skill_view', description: FALLBACK_TOOL_DESCRIPTIONS.skill_view },
  { name: 'android_notifications_read', description: FALLBACK_TOOL_DESCRIPTIONS.android_notifications_read },
  { name: 'phone_assist_read', description: FALLBACK_TOOL_DESCRIPTIONS.phone_assist_read },
  { name: 'exec_shell', description: '在手机内置 POSIX 沙箱终端中执行命令、文件操作与脚本诊断' },
  { name: 'termux_exec', description: FALLBACK_TOOL_DESCRIPTIONS.termux_exec },
  { name: 'phone_screen_launch', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_launch },
  { name: 'phone_screen_observe', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_observe },
  { name: 'phone_screen_act', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_act },
  { name: 'android_media_control', description: FALLBACK_TOOL_DESCRIPTIONS.android_media_control },
  { name: 'memory_manage', description: FALLBACK_TOOL_DESCRIPTIONS.memory_manage },
  { name: 'todo_write', description: FALLBACK_TOOL_DESCRIPTIONS.todo_write },
  { name: 'pc_list_devices', description: FALLBACK_TOOL_DESCRIPTIONS.pc_list_devices },
  { name: 'pc_control', description: FALLBACK_TOOL_DESCRIPTIONS.pc_control },
  { name: 'magpie_mcp', description: FALLBACK_TOOL_DESCRIPTIONS.magpie_mcp },
  { name: 'dovet_deliver', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_deliver },
  { name: 'dovet_inbox', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_inbox },
  { name: 'dovet_pull', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_pull },
  { name: 'dovet_rooms', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_rooms },
];

export function classifyToolGroup(name: string): string {
  if (['list_files', 'glob_files', 'grep_search', 'code_outline', 'symbol_search', 'read_file', 'write_file', 'edit_file', 'delete_file'].includes(name)) return '工作区代码';
  if (['exec_shell', 'bg_process', 'schedule_manage', 'team', 'board', 'termux_exec', 'codemode', 'delegate_subagent'].includes(name)) return '终端与沙箱';
  if (name.startsWith('phone_screen_') || name.startsWith('android_') || name === 'phone_assist_read') return '手机控屏';
  if (name.startsWith('desktop_')) return 'Windows 桌面';
  if (name === 'pc_list_devices' || name === 'pc_control' || name === 'remote_phone_list' || name === 'remote_phone_control') return '跨端工作站';
  if (name === 'magpie_mcp' || name === 'local_mcp' || name.startsWith('dovet_')) return '云端与互传';
  return '能力与上下文';
}

export function hasLiveAndroidToolCatalog(
  isAndroidStandalone: boolean,
  compiledPrompt: CompiledSystemPrompt | null | undefined,
): boolean {
  return isAndroidStandalone && Boolean(compiledPrompt?.registeredTools?.length);
}
