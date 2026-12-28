# 13 — O4 跨端插件迁移、回滚与验收指南（Windows / Web / Android）

- **作者**：Tanner · **适用范围**：`apps/desktop-win`、`apps/server`、`apps/web`、`apps/android-edge`、`packages/plugins`、`packages/protocol`
- **关联分册**：[00-INDEX.md](00-INDEX.md)、[05-PLUGIN-ECOSYSTEM.md](05-PLUGIN-ECOSYSTEM.md)、[06-MIGRATION-ROADMAP.md](06-MIGRATION-ROADMAP.md)、[android.md](android.md)
- **文档边界（Non-goals）**：本指南是面向维护者与用户的 O4 插件化迁移与验收操作手册，不修改任何运行时代码、前端界面或 `vendor/agenthub`；**严禁预先编造尚未合入的上游 A1/A2/A3/P2、外部动态插件包或 Android 动态宿主 API 结构与 CLI 参数**，所有未合入能力均明确标注"待上游契约合入后补齐"。

---

## 1. 契约先行门禁：上游依赖与内置 Magpie 移除条件

插件化演进严格遵循 **"上游契约合入（A1/A2/A3/P2）与 `vendor/agenthub` 同步 -> Osmat 宿主接入（O1/O2/O3）-> O4 跨端兼容性实测通过 -> 才允许移除内置 Magpie"** 的单向推进顺序。当前 Osmat 侧 O1（可选 Magpie 插件生命周期宿主与适配器边界）、O2（Web 宿主插件槽位注册表与声明式配置表单）及 O3 协议/模型发现层（中性 `GatewayModelAdapter`）契约已合入 `main`；但上游 `vendor/agenthub` 仍锁定于 `2.8.81`（`agenthub-compat.json` 提交 `160de72e1a6b58429b28fabb1160194f5d88d1b2`），上游 CLI 路由对等、外部动态插件包安装与 Android 动态插件宿主仍未合入。

在以下全部剩余阻断项合入并通过 O4 跨端兼容验收之前：
1. **外部动态插件包安装/卸载命令、上游 CLI 路由对等与 Android 动态插件生命周期**：维持阻塞态（待上游契约同步及 Android 侧适配合入后补齐，当前不得在文档或脚本中伪造未合入命令与清单字段）；
2. **移除内置 Magpie 逻辑**（`packages/plugins/src/magpie-*.ts`、`apps/server/src/routes-magpie-plugin.ts`、`apps/server/src/magpie-plugin-store.ts`、`apps/android-edge/.../magpie/*` 与 `LoopbackMagpieRoutes.kt`）：**一律硬阻断**（受 `MAGPIE_CUTOVER_GATE_CHECKLIST` 三项切换门禁约束），严禁提前删改或破坏既有只读链路。

| 依赖阶段 | 依赖范围与目标 | 当前状态 | 对 O4 验收与内置移除的门禁约束 |
| :--- | :--- | :--- | :--- |
| **A1** | 插件清单、版本兼容与宿主能力声明契约（上游） | 待合入（阻塞，`vendor/agenthub` 锁定于 `2.8.81`） | 未合入且 `vendor/agenthub` 未同步前，禁止声明外部动态插件清单 Schema 或版本号校验规则 |
| **A2** | 插件安装、启用、停用、卸载生命周期、配置持久化与上游 CLI 路由对等契约（上游） | 待合入（阻塞，`vendor/agenthub` 锁定于 `2.8.81`） | 未合入前，外部动态插件包安装/卸载与上游 CLI 路由标注"待上游契约合入后补齐"；Osmat 服务端暂以已合入的 `/v1/plugins/magpie/lifecycle/*` 宿主接口为准 |
| **A3** | 插件签名、来源隔离、只读/权限边界与错误码治理契约（上游） | 待合入（阻塞，`vendor/agenthub` 锁定于 `2.8.81`） | 未合入前严禁放宽既有 `:3430` 硬拦截、同源凭据隔离与 fail-closed 策略 |
| **P2** | 独立 Magpie 插件包实现与只读 `:3425` 协议适配（插件仓） | 待合入（阻塞） | 未合入前不得移除仓内 `@osmat/plugins` 及 Android 内置 Magpie 客户端 |
| **O1** | Osmat 服务端可选 Magpie 插件生命周期宿主（`apps/server/src/magpie-plugin-lifecycle.ts`）与适配器边界（`apps/server/src/magpie-plugin-adapter.ts`） | **已合入 `main`（Osmat 宿主契约）**；外部动态包加载与上游 CLI 路由对等仍阻塞于 A1–A3/P2 | 已支持 `GET/POST /v1/plugins/magpie/lifecycle/*` 生命周期管理与显式旧配置迁移；切换至外部插件包或删除内置实现仍受 `MAGPIE_CUTOVER_GATE_CHECKLIST` 硬阻断 |
| **O2** | Osmat Web 宿主插件槽位注册表（`apps/web/src/plugins/`、`createHostPluginRegistry`）与声明式配置渲染器（`DeclarativePluginSettingsForm`） | **已合入 `main`（Osmat 宿主契约）**；外部动态插件包安装 UI 仍阻塞于 A1–A3/P2 | Web 设置页、用量面板、顶栏与舞台已收口至宿主注册表并按需懒加载；外部动态插件包安装入口待上游契约合入后补齐 |
| **O3** | 中性 `GatewayModelAdapter`（`packages/protocol/src/plugin.ts`、`packages/plugins/src/model-discovery-pipeline.ts`）与 Android 动态插件宿主适配 | **部分合入**：中性 `GatewayModelAdapter` 已合入 `main`；**Android 动态插件宿主与动态生命周期待合入（阻塞）** | 模型发现层已解耦至中性 `GatewayModelAdapter`；Android 端动态宿主未合入前，继续以 `LoopbackMagpieRoutes.kt` 与 `SecureConfigStore.kt` 既有内置实现为准 |
| **O4** | Windows / Web / Android 全链路跨端迁移、回滚与边界验收（含 `npm run smoke:plugin-migration`、隔离服务端及 Android JVM 回归） | **当前指南基线（持续门禁）** | **最终放行闸门**：须待全部上游阻断项（`vendor/agenthub` 越过 `2.8.81`、A1–A3、P2、上游 CLI 路由对等与 Android 动态插件宿主）合入，并完成本指南第 2–4 节全部必验项与验证边界报告后，方可解除内置 Magpie 移除阻断 |

---

## 2. O4 跨端验收全旅程（Windows / Web / Android）

每轮涉及插件化迁移、配置升级或跨端兼容性的 PR 与发版，须按以下 7 个核心旅程逐端核对。

### 2.1 跨端旅程总览矩阵

| 验收旅程 | Windows（Tauri v2 + 本地 Hub） | Web（自建/网关工作台） | Android（`dev.tanner.osmat`） | 核心通过判据 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 无插件冷启动** | 托盘与窗口正常启动，无 Magpie/Dovet 配置时不报错、不阻塞主工作台 | 首屏正常渲染，`1440x900` 与 `390x844` 浅/深色零白屏、零溢出 | 冷启动进入本地对话页，`:4391` 回环正常就绪，`DEFAULT_PERSISTENT_KEEPALIVE = false` | 零崩溃、零缺失插件致命弹窗、非插件功能完全可用 |
| **2. 安装/启用与配置** | 经设置页与本地 Hub `/v1/plugins/magpie/lifecycle/{install,migrate,enable}` 安装/显式迁移旧 `magpie-plugin.json` 并配置；外部动态插件包安装待上游契约合入后补齐 | 经宿主插件注册表设置页、`/v1/plugins/magpie/lifecycle/{install,migrate,enable}` 与 `/v1/plugins/magpie/config` 配置；外部动态插件包安装待上游契约合入后补齐 | 现阶段经设置页与 `LoopbackMagpieRoutes.kt` 配置并写入 `SecureConfigStore`；Android 动态插件生命周期待上游同步与 Android 宿主合入后补齐 | 配置校验明确，未安装返回 `404 MAGPIE_PLUGIN_NOT_INSTALLED`，非法字段经 JSONC 剪枝或返回明确 400，不损坏其他设置 |
| **3. 只读 `:3425` 云端数据验证** | 经本地 Hub `/v1/plugins/magpie/*` 代理访问受控测试 `:3425` 端点 | 经服务端 `/v1/plugins/magpie/*` 展示模型、看板、配额、路由与受控 MCP | 经 `MagpieCloudGatewayClient.kt` 直连受控测试 `:3425` 端点 | 仅读 `:3425` 测试夹具/沙箱；硬拦截 `:3430` 与 `3xx` 重定向；绝不触碰生产服务、真实凭据或用户日志 |
| **4. 停用/卸载与回滚** | 经 `/v1/plugins/magpie/lifecycle/{disable,uninstall}` 停用或卸载（卸载删除 `<dataDir>/magpie-plugin.json` 并清空缓存）；外部动态插件包卸载待上游契约合入后补齐 | 停用/卸载后退出过期遥测页、停止后台轮询并清空看板/发现/提示词缓存；外部动态插件包卸载待上游契约合入后补齐 | 停用后停止 Magpie 探测，保留本地会话与非 Magpie 模型配置；Android 动态卸载待上游同步与 Android 宿主合入后补齐 | 零后台泄漏请求、零残留报错，按第 3 节分端回滚清单止血与回退（Android 卸载降级须评估数据丢失风险，不承诺无损） |
| **5. 非 Magpie 模型连续性** | 禁用或移除 Magpie 后，直连模型服务商配置与原生 Osmat 会话照常推理 | 直连模型配置、工作区工具与普通会话不受 Magpie 开关或不可达影响 | 未配置或停用 Magpie 时，直连远程模型 API 的手机本地任务照常完成 | 非 Magpie 模型列表、对话、工具调用与上下文压缩 100% 连续可用 |
| **6. 升级配置保留** | 升级保留模型 Profile、全局/项目 MCP、`MagpiePluginStore` 配置与会话历史 | 升级保留用户配置与 `osmat.backup.v1` 备份恢复兼容性，非法单叶仅局部剪枝 | 覆盖安装 `dev.tanner.osmat` 后保留 `SecureConfigStore`（AES-256-GCM）配置、本地会话与草稿 | 零配置丢失、零跨源凭据泄漏、同目标合并保留本地密钥 |
| **7. Android 脱离 PC/AgentHub 独立运行** | 不适用（仅核对不强依赖 PC 在线即可完成手机端独立验收） | 不适用（手机独立模式不依赖远程网关） | 关闭/未配置 AgentHub 且无 PC 在线时，本地 Agent 独立完成直连模型推理、内置 Termux 命令与文件任务 | 不依赖 PC、不依赖 AgentHub 网关、严格维持 `CashierHardFence` 与 StrongBox/TEE 边界 |

---

### 2.2 逐项验收细则与硬性安全红线

#### 旅程 1：无插件冷启动（No-plugin Startup）
1. 在干净数据目录（未配置 Magpie、Dovet、AgentHub）下启动 Windows、Web 与 Android 端。
2. 核对应用首屏加载时间与控制台/日志：不得出现未捕获异常、无限重试风暴或阻塞输入的空白页。
3. 核对默认产品不变量：Android 维持 `DEFAULT_PERSISTENT_KEEPALIVE = false`（零常驻通知栏图标）；Web 端不预加载未启用的插件运行时。

#### 旅程 2：安装/启用与配置（Install / Enable & Configure）
1. **已合入的 Osmat 宿主生命周期与配置基线**（详见 [05-PLUGIN-ECOSYSTEM.md](05-PLUGIN-ECOSYSTEM.md) 第 2 节）：
   - **Windows Hub / Web（Node 服务端 `apps/server/src/magpie-plugin-lifecycle.ts`）**：
     - 查询状态：`GET /v1/plugins/magpie/lifecycle` 返回 `state`（`not_installed` / `installed_disabled` / `installed_enabled`）、`installed`、`enabled`、`storeInitialized`、`hasLegacyConfig`、`migratedFromLegacy` 与 `updatedAt`。新实例默认为 `not_installed`，不构造 `MagpiePluginStore`、不自动读取遗留 `<dataDir>/magpie-plugin.json`，除生命周期端点外的 `/v1/plugins/magpie/*` 统一返回 `404 MAGPIE_PLUGIN_NOT_INSTALLED`。
     - 安装与启用：通过设置面板或 `POST /v1/plugins/magpie/lifecycle/install`（可选 `{ enabled?: boolean }`，默认进入 `installed_disabled`）惰性初始化 `MagpiePluginStore`，再经 `POST /v1/plugins/magpie/lifecycle/enable` 启用，并经 `/v1/plugins/magpie/config` 与 `/v1/plugins/magpie/probe` 保存和探测配置。
     - 显式旧配置迁移：当数据目录存在遗留 `<dataDir>/magpie-plugin.json` 时，通过 `POST /v1/plugins/magpie/lifecycle/migrate`（可选 `{ enabled?: boolean }`）**显式迁移**（文件缺失时返回 `404 MAGPIE_LEGACY_CONFIG_NOT_FOUND`）；迁移保留原有同源绑定凭据（跨源修改 `baseUrl` 时仍自动清空旧密钥）并在 `<dataDir>/magpie-plugin-lifecycle.json` 中记录 `migratedFromLegacy: true`。
   - **Android**：当前仍沿用内置插件基线，通过设置面板配置并经 `SecureConfigStore.kt`（AndroidKeyStore AES-256-GCM）加密落盘。
   - **JSONC 容错校验**：自定义配置经 `parseAndPruneDiyJsonc` 校验，单叶非法时仅回退该字段并输出 `DiyConfigDiagnostic`，其余配置继续生效。
2. **尚未合入的动态插件阶段（待上游契约同步后补齐）**：
   - 外部动态插件包的发现、下载、校验、安装与上游 CLI 路由入口，以及 **Android 端动态插件生命周期**，均须待上游 A1/A2/A3/P2、`vendor/agenthub` 同步越过 `2.8.81` 及 Android 动态宿主正式合入后按实际代码补充至本节，**严禁提前编造未合入接口、清单字段或 CLI 参数**。

#### 旅程 3：只读 `:3425` 云端数据验证（Read-Only `:3425` Verification）
1. **严格只读与测试隔离红线（硬性禁止项）**：
   - **禁止触碰 `:3430` 控制面**：输入指向 `:3430` 或触发 `3xx` 重定向至非允许目标的 URL 时，服务端、Android 客户端与配置恢复校验必须显式拦截并报错。
   - **禁止触碰生产服务**：O4 自动化与回归验收一律使用本地回环夹具（fixture / mock HTTP server）或隔离的受控 `:3425` 测试实例，严禁将 CI 或回归测试直连生产网关。
   - **禁止使用真实凭据与用户日志**：测试配置仅使用一次性占位令牌（如 `test-token-placeholder`），严禁在测试夹具、截图、PR 描述或仓库文件中出现真实 API Key、Cloudflare Access Secret、内网/Tailscale IP、私有域名、个人本机路径或真实用户会话日志。
2. **只读数据面核对清单**：
   - 覆盖现有只读端点：`/v1/models` 与 `/v1/plugins/magpie/{config,probe,dashboard,models,statusline,quotas,quotas/refresh,accounts,usage,usage/requests,concurrency,limit,route,trace,mcp,mcp/call}`（其中 `mcp/call` 仅在受控测试白名单 `enabledMcpServers` 内校验）。
   - 核对同源凭据隔离：`/probe` 传入跨源覆盖 URL 时，绝不向新 origin 转发已保存的旧密钥；更改主地址至不同 origin 时自动清空旧凭据。
   - 核对降级语义：上游返回 `403 gateway_key_held` 时按只读降级提示处理，不触发死循环重试；网关不可达时明确返回错误码（如 `502 MAGPIE_GATEWAY_UNREACHABLE`），严禁伪造非零指标或静默回退模拟数据。

#### 旅程 4：停用/卸载与回滚（Disable / Uninstall & Rollback）
1. **停用 Magpie 插件**（Windows Hub / Web 经设置页或 `POST /v1/plugins/magpie/lifecycle/disable`，Android 经设置页关闭开关）后，核对：
   - 侧栏/看板入口隐藏并退出过期遥测页，网络面板无遗留 `/v1/plugins/magpie/*` 后台轮询；
   - 服务端同步清空看板、模型发现与提示词缓存；代理端点与未显式传入 `baseUrl` 草稿的 `POST /v1/plugins/magpie/probe` 返回 `403 MAGPIE_PLUGIN_DISABLED`（未安装时返回 `404 MAGPIE_PLUGIN_NOT_INSTALLED`）；
   - 运行中的受控工具列表不再暴露 Magpie 专属工具；
   - 既有非 Magpie 会话历史、草稿与模型配置完好无损。
2. **卸载 Magpie 可选插件（已合入 Windows Hub / Web 服务端宿主）**：
   - 调用 `POST /v1/plugins/magpie/lifecycle/uninstall` 会释放内存中的 `MagpiePluginStore` 引用、删除 `<dataDir>/magpie-plugin.json`、将 `<dataDir>/magpie-plugin-lifecycle.json` 重置为 `not_installed` 并清空看板/模型发现/提示词缓存；
   - 核对在途请求隔离：卸载或卸载后重装期间仍在传输请求体的旧配置/探测请求，在写盘或执行前核对当前已安装实例——已卸载返回 `404 MAGPIE_PLUGIN_NOT_INSTALLED`，已被新实例替换返回 `409 MAGPIE_PLUGIN_INSTANCE_STALE`，确保旧配置不会复活或覆盖新配置。
3. **尚未合入的外部动态包卸载与 Android 动态生命周期**：
   - 外部动态插件包的卸载、版本回退与残余包目录清理，以及 **Android 端动态插件停用/卸载生命周期**，**待上游 A1–A3/P2 同步与 Android 动态宿主合入后补齐**；在合入前，Android 端以"关闭插件开关 + 清空插件独立配置"作为等价停用验证。

#### 旅程 5：非 Magpie 模型连续性（Non-Magpie Model Continuity）
1. 在 Magpie 停用、配置错误或测试端点断开的三种状态下，分别选择独立的非 Magpie 模型 Profile（支持直连 Anthropic `/v1/messages`、OpenAI `/v1/responses`、`/v1/chat/completions` 或 Gemini 兼容接口）。
2. 发起普通对话、单次工具调用与上下文操作，验证：
   - 模型目录解析与活跃会话模型对账正常，不会因 Magpie 不可用而清空非 Magpie Profile；
   - 流式输出、停止生成与错误提示工作正常。

#### 旅程 6：升级配置保留（Upgrade Settings Preservation）
1. **升级前备份（按端区分）**：
   - **Windows Hub / 自建 Web（Node 服务端 `apps/server/src/routes-config-backup.ts`）**：使用内置版本化配置备份导出 `osmat.backup.v1`（服务端 `GET /v1/config/backup` 或设置 -> 系统中的 `SettingsBackupCard`）。默认导出会自动脱敏凭据并严格排除 `memory/MEMORY.md` 与 `memory/USER.md`；仅在受控本机离线迁移且明确知晓风险时才可按需勾选含凭据导出。
   - **Android 独立模式（无 PC、无 Hub）**：回环服务（`LoopbackControlServer.kt`）**未实现** `GET /v1/config/backup` 与 `POST /v1/config/restore`（未匹配的 `/v1/*` 统一返回 `404`），`SettingsBackupCard` 亦无法备份或恢复手机本地会话、`SecureConfigStore` 或内置 Termux 数据。升级前可按需通过 `GET /v1/sessions/:id/export` 导出关键会话的只读 Markdown 归档，并记录非密钥配置项；正常升级须采用同包名高版本覆盖安装。
2. **覆盖升级核对**：
   - Windows：升级安装后检查用户主目录 `.Osmat` 下的模型 Profile、全局/项目 MCP 信任哈希、Magpie 只读配置与本地 SQLite 会话库均完整保留，无重复创建或清空。
   - Web：升级并刷新静态资源后，检查设置项、工作区绑定与 `POST /v1/config/restore`（先 `dryRun: true` 预检，再执行 `merge` 或 `replace`）行为正常；`merge` 模式下仅在同目标 origin 时保留既有本地凭据，目标变更则强制重新配置。
   - Android：覆盖安装同包名 `dev.tanner.osmat` 新版 APK 后，核对 `SecureConfigStore` 加密配置、本地模型 Profile、会话历史与草稿均保持连续，无须重新清空应用数据。

#### 旅程 7：Android 独立本地 Agent（无 PC、无 AgentHub）
1. 在未配置 AgentHub 网关、无在线 PC 工作站的环境下启动 Android 端。
2. 仅配置一个直连模型 API（非 Magpie 或受控测试模型），新建本地 Osmat 会话并执行最小无害任务（如读取测试文件、总结文本或在内置 Termux 中执行无害只读命令）。
3. 核对安全与权限边界：
   - 默认 `armed = false`，普通对话与本地文件任务不强制要求 Shizuku 提权；
   - 涉及设备控制时维持 `CashierHardFence`（硬阻断支付/收银台/密码页并移交主屏）与 StrongBox/TEE EC P-256 签名门禁；
   - 本地会话仅存于手机端，不因缺失远程网关而阻塞发送、重试或分支切换。

---

## 3. 安全回滚与应急恢复清单

当插件化改动或升级在任意平台引发异常时，按以下分端顺序执行止血与回退（**严禁直接删除 `.Osmat` 会话库、Android 应用数据或执行破坏性清库**；各端实际可恢复范围不同，**未验证可恢复前不得执行会清空本地数据的操作，不承诺跨端无损**）：

1. **立即止血（全平台通用）**：
   - 在设置页关闭异常插件开关（Windows Hub / 自建 Web 可调用 `POST /v1/plugins/magpie/lifecycle/disable` 保留配置仅停用，或按需调用 `POST /v1/plugins/magpie/lifecycle/uninstall` 卸载并删除 `<dataDir>/magpie-plugin.json` 重置为 `not_installed`；Android 端关闭 Magpie / Dovet 开关），确认非 Magpie 直连模型与本地会话立即恢复可用。
   - 若旧版升级后需要从既有 `<dataDir>/magpie-plugin.json` 恢复受管状态，在确认配置合法后可通过 `POST /v1/plugins/magpie/lifecycle/migrate` 显式迁移，避免隐式自动加载损坏配置。
2. **服务端配置包恢复（仅限 Windows Hub / 自建 Web）**：
   - `GET /v1/config/backup` 与 `POST /v1/config/restore` 仅由 Node 服务端（`apps/server/src/routes-config-backup.ts`）实现，`SettingsBackupCard` 亦调用该服务端接口；**不适用于 Android 独立模式**，也不覆盖手机本地会话、`SecureConfigStore` 或内置 Termux 数据。
   - 若 Windows Hub 或自建 Web 因配置损坏触发异常，先通过 `POST /v1/config/restore`（`dryRun: true`）预检升级前导出的 `osmat.backup.v1` 备份文件，确认差异摘要无误后再执行 `merge` 或 `replace` 恢复（校验失败时服务端返回 HTTP 400 且零写盘，原子写入失败自动回滚）。
3. **Windows 回滚**：
   - 退出托盘并确认无活跃本地/托管 Runner 任务；回退至上一个已验证的 Windows 安装包/二进制版本，保留 `.Osmat` 用户数据目录。
   - 如涉及内置 Runner，核对不触碰外部 `:4200` Runner 进程，且不手工修改 `vendor/agenthub`。
4. **Web 回滚**：
   - 回退至上一个已验证的构建产物或提交，重启 Node 服务；确认浏览器加载新静态资源后核对 `/v1/config/backup` 与非 Magpie 会话正常。
5. **Android 独立模式回滚（无 PC、无 Hub）**：
   - **实际支持的导出与恢复范围**：
     - Android 本地回环服务（`LoopbackControlServer.kt`）**没有** `/v1/config/backup` 或 `/v1/config/restore` 接口（未匹配的 `/v1/*` 统一走 `404`），且 `AndroidManifest.xml` 显式设置 `android:allowBackup="false"`，因此**不支持**通过 `osmat.backup.v1` 或系统自动备份整包恢复手机本地会话、`SecureConfigStore`（AndroidKeyStore AES-256-GCM）或内置 Termux 环境。
     - 当前仅支持：通过设置页或本地回环接口在线修正/清空插件与模型配置（`/v1/config`、`/v1/plugins/magpie/config`）；按单条会话导出只读 Markdown 归档（`GET /v1/sessions/:id/export`，见 `LoopbackSessionAndRunRoutes.kt`，仅供人工留档，**不能**导入重建本地会话库）；以及在线读写 `/v1/memory` 与手动复制工作区文件。
   - **优先原地止血**：若为配置异常，先停用对应插件并在设置页恢复合法配置，避免盲目"清除全部数据"导致本地会话、`SecureConfigStore` 凭据与内置 Termux 环境丢失。
   - **APK 降级前的数据丢失风险与硬停条件（不承诺无损）**：Android 系统限制同包名低 `versionCode` 无法直接覆盖安装，卸载 `dev.tanner.osmat` 重装旧版 APK **将永久清除**手机本地会话（`filesDir/osmat-store/sessions/`）、`SecureConfigStore` 加密配置与 AndroidKeyStore 密钥、`MEMORY.md`/`USER.md` 及内置 Termux 环境与文件。**卸载前必须先在无 PC、无 Hub 条件下用临时数据核对实际可用的导出与恢复入口；若未验证所需数据可恢复或无法接受本地数据重建成本，须立即停止卸载，不得按"无损回滚"继续操作。** 仅在确认已留存必要记录并明确接受清库后果后，方可卸载重装已校验 SHA-256 的正式 ARM64 旧版 APK 并手动重新配置。
6. **外部动态插件包与 Android 动态宿主回滚（待上游契约同步后补齐）**：
   - 待上游 A2/P2、`vendor/agenthub` 同步越过 `2.8.81` 及 Android 动态宿主合入后，补充外部动态插件包降级、卸载及回退至兼容内置实现的精确命令与校验步骤。

---

## 4. 可复用验证边界报告模板（PR / 发版必填）

Osmat 严格执行 **"如实报告、绝不以夹具或 Linux 沙箱冒充原生/真机通过"** 原则。所有涉及 O4 或 O1–O3 插件化迁移的 PR 与发版说明，均应复制下表并按实际执行结果逐行填报；未执行的环境必须明确填写 `"未运行"` 并写明阻塞原因（如无 Windows 原生宿主、无 Android 模拟器或无物理真机）。

```markdown
### O4 跨端插件迁移验证边界报告

- **验证提交（Commit SHA）**：`<40位或短SHA>`
- **执行环境说明**：`<例如：Linux DevBox / Windows 11 本机 / macOS + 真机>`
- **只读与脱敏声明**：已确认未触碰 `:3430` 控制面、未连生产服务、未使用真实凭据或用户日志。

| 验证层级 | 对应命令 / 入口 | 状态（通过 / 失败 / 未运行） | 关键结果与证据 | 未运行或阻塞原因（如适用） |
| :--- | :--- | :--- | :--- | :--- |
| **Fixture（Node / Vitest 夹具与静态门禁）** | `npm run check:lines` / `npm run verify` | `<状态>` | `<检查文件数、用例通过数、构建结果>` | `<若未运行写明原因>` |
| **Headless Browser（`smoke:viewport` & `smoke:plugin-migration` / CDP）** | `npm run build && npm run smoke:viewport && npm run smoke:plugin-migration`（可选 `OSMAT_SMOKE_CHROME`） | `<状态>` | `<1440x900 与 390x844 浅/深色四场景 + 插件迁移生命周期冒烟结果>` | `<若未运行写明原因>` |
| **Android JVM** | `cd apps/android-edge && ./gradlew :app:testArm64DebugUnitTest --no-daemon` | `<状态>` | `<JUnit 用例与编译结果>` | `<若未运行写明原因>` |
| **Windows Rust / Tauri / WebView2** | `cd apps/desktop-win && npm run fmt:rust:check && npm run lint:rust && npm run test:rust`（含 Tauri/WebView2 实测） | `<状态>` | `<Cargo 测试、Clippy 与窗口/托盘实测结果>` | `<例如：Linux 沙箱无 Windows 原生宿主与 WebView2>` |
| **Android Emulator（模拟器）** | Android 模拟器安装 APK 与冷启/独立 Agent 流程 | `<状态>` | `<ABI、Android 版本与冷启/配置结果>` | `<例如：当前环境未启动 Android 模拟器>` |
| **Physical Device（物理真机）** | Windows 实机 / Android ARM64 真机（含升级保留、无 PC 独立运行、StrongBox/TEE 与 `CashierHardFence`） | `<状态>` | `<设备型号、系统版本、覆盖升级与独立运行结果>` | `<例如：当前无物理真机连接，待人工真机复验>` |

#### O4 核心旅程覆盖勾选（仅勾选已在对应环境实测通过的项）
- [ ] 无插件冷启动（Windows / Web / Android）
- [ ] 安装/启用与配置（Windows Hub / Web：`GET/POST /v1/plugins/magpie/lifecycle/{install,migrate,enable}` 与旧 `magpie-plugin.json` 显式迁移；注明：外部动态插件包安装与 Android 动态生命周期待上游同步后补齐）
- [ ] 只读 `:3425` 云端数据验证（已验证禁 `:3430`、禁生产/真实凭据、同源密钥隔离）
- [ ] 停用/卸载与安全回滚清单（按 Windows Hub / 自建 Web 与 Android 独立模式分别验收；Android 须用无 PC、无 Hub 临时数据核对实际恢复入口与卸载数据丢失硬停条件）
- [ ] 非 Magpie 模型连续性
- [ ] 升级配置保留（Windows Hub / 自建 Web：`osmat.backup.v1` 备份/恢复；Android 独立模式：覆盖升级保留 `SecureConfigStore`/本地会话/草稿）
- [ ] Android 独立本地 Agent（脱离 PC 与 AgentHub）
```
