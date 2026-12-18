# MIR 接入 ACP（Agent Client Protocol）客户端能力 — 设计方案

> 状态：已实施（M1–M6）
> 参考实现：`formulahendry.acp-client` 0.2.0（VS Code 扩展，`~/Downloads/formulahendry.acp-client-0.2.0.vsix`）
> 协议 SDK：`@agentclientprotocol/sdk@0.21.1`（与参考实现同版本，`PROTOCOL_VERSION = 1`）

---

## 1. 背景与目标

[ACP（Agent Client Protocol）](https://agentclientprotocol.com) 是编辑器与编码 Agent 之间的双向 JSON-RPC 协议：编辑器侧（client）启动 Agent 子进程，Agent 通过协议上报消息流、思考、工具调用、计划、权限申请，并反向调用编辑器的文件系统与终端能力。

参考实现 `formulahendry.acp-client` 把这个能力带进了 VS Code：侧边栏管理 Agent 与会话、Webview 聊天、工具调用卡片、权限确认、模式/模型切换、历史会话恢复、官方 Agent Registry 浏览。MIR 在该功能落地前的 "Agent" 能力仅是一个命令启动器弹窗（把 `opencode` 之类的 CLI 丢进终端 Tab；该弹窗已于 v0.3.135 随左栏菜单精简删除），没有任何协议层打通。

**目标**：在 MIR 内实现一等公民的 ACP 客户端能力——

1. 在 MIR 里配置任意 ACP Agent（内置默认列表 + 自定义 + 官方 Registry），一键拉起；
2. 每个会话一个聊天 Tab（流式消息、思考、工具调用、计划、用量），支持多会话并行；
3. 权限申请以卡片形式在会话内确认（可配置全自动放行）；
4. Agent 反向调用 MIR 的文件读写与终端能力；
5. 模式 / 模型 / 配置项切换，斜杠命令，会话历史与恢复；
6. 与 MIR 现有工程约定一致（主进程 IPC、preload 白名单、Tab/右栏注册、i18n、插件式图标）。

**非目标（本期不做）**：

- 不做 Agent 侧实现（MIR 只是 client）；
- 不把聊天消息全文持久化到磁盘（Agent 支持 `session/load` 时由 Agent 回放；否则只保留会话摘要）；
- 不做 MCP server 注入（`newSession` 的 `mcpServers` 传空数组）；
- 不做 ACP 的 `document/*`、elicitation 等前沿扩展方法。

---

## 2. 参考实现拆解（VSIX 0.2.0）

从 `extension.js.map` 还原出 29 个 TS 源文件，核心结构与映射关系：

| VSIX 模块 | 职责 | MIR 对应 |
| --- | --- | --- |
| `core/AgentManager` | 用登录 shell 启动 Agent 子进程，管理 pid/退出，`SIGTERM`→5s→`SIGKILL` | `src/main/acp/agentProcess.ts` |
| `core/ConnectionManager` | `node:stream` ↔ Web Streams、`ndJsonStream`、报文 tap 日志、`initialize` 握手 | `src/main/acp/connection.ts` |
| `core/AcpClientImpl` | 实现 ACP `Client` 接口（permission / sessionUpdate / fs / terminal） | `src/main/acp/client.ts` |
| `core/SessionManager` | 会话状态机、`session/new`、prompt/cancel、mode/model/config、load/resume、auth 重试 | `src/main/acp/sessionManager.ts` |
| `core/SessionHistoryStore` | Agent 不支持 `session/list` 时用 `workspaceState` 兜底 | `src/main/acp/history.ts` |
| `handlers/FileSystemHandler` | `fs/read_text_file`（优先未保存缓冲区）、`fs/write_text_file` | `src/main/acp/handlers/fs.ts` |
| `handlers/TerminalHandler` | `terminal/create|output|wait_for_exit|kill|release` | `src/main/acp/handlers/terminal.ts` |
| `handlers/PermissionHandler` | QuickPick 选择权限选项 / `allowAll` 自动放行 | `src/main/acp/handlers/permission.ts` |
| `ui/ChatWebviewProvider`（2559 行） | Webview 聊天界面 | `components/center/AcpChatTab.vue` + `components/center/acp/*` |
| `ui/SessionTreeProvider` | 侧边栏 Agent/会话树 | `components/right/AcpAgentsPanel.vue` |
| `config/AgentConfig` + `RegistryClient` | Agent 配置、官方 Registry 拉取（5 分钟缓存） | `src/main/acp/config.ts`、`registry.ts` |
| `utils/StreamAdapter` | `Readable.toWeb` / `Writable.toWeb` | `src/main/acp/agentProcess.ts` 内联 |
| `utils/Logger` + `TelemetryManager` | 日志 / 遥测 | `logTraffic` + MIR 主进程日志；不做遥测 |

**关键行为（照搬协议语义，不照搬 UI）**：

- 启动命令：macOS/Linux 用 `spawn(loginShell, ['-l', '-c', 'cmd args...'], { stdio: 'pipe', env: {...process.env, ...agent.env}, cwd })`，参数逐项 `shellEscape`；`zsh/bash/ksh` 加 `-l`，`fish/sh/dash` 不加，找不到 `$SHELL` 时探测 `/bin/bash`、`/usr/bin/bash`、`/bin/sh`。这样 `npx`、`uvx`、`kiro-cli` 等都能用用户的 PATH。
- 握手：`initialize({ protocolVersion: 1, clientInfo: { name, version }, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } })`。
- 认证：`session/new` 返回 code `-32000`（或错误信息匹配 `/auth.?required/i`）时，向 UI 暴露 `authMethods`，用户选择后调 `authenticate({ methodId })` 并重试一次。
- `session/load` 前必须先把会话登记进内存（否则回放的通知会被丢弃），并广播 `load-start` / `load-end`。
- 会话能力探测：`initialize` 返回的 `agentCapabilities.loadSession`、`sessionCapabilities.list`、`sessionCapabilities.resume`，能力缺失时 UI 禁用对应按钮、用本地历史兜底。

---

## 3. 架构决策

### 3.1 为什么放主进程，而不是做成 MIR 插件

MIR 有插件体系（`src/main/plugins.ts` + `src/renderer/src/plugins/loader.ts`），ACP 理论上可以做成插件，但：

1. **进程生命周期**：Agent 子进程必须跟随应用退出、跟随窗口销毁，需要在 `before-quit` 统一收口；插件没有这个钩子。
2. **终端与文件系统**：`terminal/*` 需要 node-pty 与统一回收，`fs/*` 需要与编辑器未保存缓冲区协作；插件拿不到 `pty.ts` 的内部状态（也没有对外契约）。
3. **分发**：插件目录在 `userData/plugins`，装/升级/签名是另一套流程；ACP 是产品核心能力，不该依赖插件安装。
4. **类型与构建**：插件主进程入口是独立构建产物（`build:plugins`），与主进程共享类型不方便；放主进程可以直接用 `@shared` 类型、`tsconfig.node.json` 全量类型检查。

结论：**主进程内建模块 + 渲染器内建 Tab/面板**，后续如需扩展再把稳定 API 抽成插件契约。

### 3.2 为什么用 SDK 0.21.1，而不是最新 2.x

- 2.x 换了 API 风格（`client({name})` + `onRequest`/`onNotification` + `connectWith`）并拆出 `./unstable`、`./experimental/v2` 子路径，生态里的 Agent 仍以协议 v1 为准；
- 参考实现用 0.21.1 已在真实 Agent（Claude Code / Gemini / Codex / opencode 等）上验证；
- 0.21.1 的 `ClientSideConnection`/`AgentSideConnection`/`ndJsonStream` 正好覆盖客户端与 Mock Agent 两侧，测试可以复用同一份 SDK。

SDK 为 ESM-only（`"type": "module"`），而 MIR 主进程产物是 CJS。因此把 `@agentclientprotocol/sdk` + `zod` 放在 **devDependencies**，由 electron-vite 打进 `out/main/index.js`（`externalizeDepsPlugin` 只外部化 `dependencies`），打包配置（`files`、`asarUnpack`、`verify-package.sh`）完全不用改。若放 `dependencies`，运行时需要 `require()` 一个 ESM 包，且要把 ~3MB 代码再拷进 app.asar。

### 3.3 一个 Agent 进程承载多个会话

VSIX 的做法是「一个 Agent 只能有一个活动会话」（`agentSessions: Map<agentName, sessionId>`）。ACP 协议本身允许一个连接上开多个 session，MIR 是多 Tab IDE，希望：

- 同一个 Agent（如 Claude Code）可以开多个聊天 Tab，并行跑不同任务；
- 减少重复拉起 `npx ...` 的开销（冷启动几秒）。

因此模型改为：**`agentId` → 唯一的 Agent 进程 + 连接；`sessionId` → 多个会话**。进程崩溃时该 Agent 下所有会话标记 `interrupted`，UI 提供「重连并恢复」（有 `session/load`/`resume` 能力时）。

### 3.4 会话消息不落盘（v1；**已过时，见 §15.12**）

> ⚠️ 本节描述的是 v1 的取舍，**现状已不同**：会话正文现在落在
> `<userData>/acp-chats/<sessionId>.jsonl`（一会话一个 JSONL：首行定宽 meta + 一行一条 item），
> 用于「秒开本地快照 / 跨会话全文搜索 / 无 `session/load` 时的只读历史」。
> 实现细节、写入三模式、尾部倒读与存量迁移见 **§15.12**。

聊天记录体量大，且 ACP 允许 `session/load` 由 Agent 回放。本地只持久化**会话摘要**（`agentId / sessionId / cwd / title / firstPrompt / 时间`），用于面板展示与「恢复」入口；Agent 不支持 load/resume 时，历史条目只读（可复制 sessionId、可删除）。

---

## 4. 总体架构

```
┌───────────────────────────── Electron 主进程 ─────────────────────────────┐
│ src/main/acp/                                                             │
│   config.ts        Agent 配置（electron-store: acp:config）                 │
│   registry.ts      官方 Registry（cdn.agentclientprotocol.com，5min 缓存）   │
│   agentProcess.ts  登录 shell 启动 / ndjson 流 / 退出与信号                   │
│   connection.ts    ClientSideConnection + initialize + 能力探测 + 报文日志    │
│   client.ts        AcpClientImpl（Client 接口，转交 handlers）               │
│   handlers/fs.ts        fs/read_text_file, fs/write_text_file              │
│   handlers/terminal.ts  terminal/create|output|wait_for_exit|kill|release  │
│   handlers/permission.ts requestPermission（UI 审批 / 自动放行）             │
│   sessionManager.ts 会话状态机 + Agent 进程池 + 事件广播                      │
│   history.ts       会话摘要持久化（electron-store: acp:history）             │
│   index.ts         registerAcpIpc() → ipcMain.handle('acp:*') + 事件推送     │
└──────────────▲───────────────────────────────────┬────────────────────────┘
               │ ipcRenderer.invoke               │ webContents.send('acp:event')
┌──────────────┴───────────────────────────────────▼────────────────────────┐
│ preload/index.ts   window.electronAPI.acpXxx(...) / onAcpEvent(cb)         │
├────────────────────────────────────────────────────────────────────────────┤
│ Renderer                                                                   │
│   stores/acp.ts                 agents / sessions / chat items / perm 状态  │
│   components/center/AcpChatTab.vue          会话 Tab（聊天）                │
│   components/center/acp/*                   消息/工具/计划/权限/输入组件      │
│   components/right/AcpAgentsPanel.vue       Agent 面板（已不注册，历史区复用      │
│                                             AcpSessionList）                │
│   components/settings/AcpSettingsSection.vue 设置分区（Agent CRUD/Registry） │
│   plugins/builtin.ts           注册 tab 类型 'acp-chat'（不再注册右栏面板）    │
│   components/acp/WorkspaceChatToolbar.vue   工作区会话页顶栏工具栏           │
│   components/acp/AcpSessionList.vue         会话列表（范围/搜索/分组/归档）   │
│   composables/useWorkspaceSessionSidebar.ts 工作区会话侧栏开关/范围（模块级）   │
└────────────────────────────────────────────────────────────────────────────┘
```

新增目录/文件：

```
src/shared/acp.ts                      # 主/渲染共用 DTO（IPC 契约）
src/main/acp/{index,config,registry,agentProcess,connection,client,sessionManager,history,types}.ts
src/main/acp/handlers/{fs,terminal,permission}.ts
src/renderer/src/stores/acp.ts
src/renderer/src/components/center/AcpChatTab.vue
src/renderer/src/components/center/acp/{ChatMessage,ToolCallCard,PlanCard,PermissionCard,ChatComposer,SessionHeader}.vue
src/renderer/src/components/right/AcpAgentsPanel.vue
src/renderer/src/components/settings/AcpSettingsSection.vue
scripts/acp-mock-agent.mjs            # 基于 SDK AgentSideConnection 的 Mock Agent
scripts/acp-selftest.mjs              # 协议层自动化自测
docs/acp-client.md                    # 本文档
```

---

## 5. 进程与连接层

### 5.1 启动（`agentProcess.ts`）

```ts
spawn(loginShell, ['-l', '-c', [command, ...args].map(shellEscape).join(' ')],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...agent.env }, cwd })
```

- `stderr` 逐块收集（尾部 8KB 环形缓冲，用于错误提示），并广播 `agent-stderr`；
- 退出时广播 `agent-status = closed`，原因（code/signal/stderr 尾部）带给 UI；
- `kill()`：`SIGTERM` → 5s 后 `SIGKILL`；应用退出时 `shutdownAll()` 同步遍历 kill。

### 5.2 连接（`connection.ts`）

```ts
const readable = Readable.toWeb(proc.stdout as Readable) as ReadableStream<Uint8Array>
const writable = Writable.toWeb(proc.stdin as Writable) as WritableStream<Uint8Array>
const stream = ndJsonStream(writable, readable)
const connection = new ClientSideConnection(() => clientImpl, stream)
const init = await connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientInfo, clientCapabilities })
```

- `logTraffic` 开启时用两个 `TransformStream` 夹一层 tap，把 JSON-RPC 双向报文写入环形缓冲（`acp:traffic` 可查，用于调试 Agent 兼容问题）；
- 能力汇总：`agentCapabilities.loadSession`、`sessionCapabilities.list/resume`、`promptCapabilities`（image/audio/embeddedContext），存入 `AgentRuntime`，供 IPC 与 UI 使用。

### 5.3 客户端实现（`client.ts`）

`Client` 接口只有 `requestPermission` 与 `sessionUpdate` 是必需方法，其余为可选：

| 方法 | 实现 |
| --- | --- |
| `requestPermission(params)` | `handlers/permission.ts`：`allowAll` → 选第一个 `allow_once/allow_always`；否则发 `permission-request` 事件，等 UI 回传 `optionId`（60s 超时/取消 → `{outcome:'cancelled'}`） |
| `sessionUpdate(notification)` | 直接透传给渲染器（`session-update` 事件），主进程只做 `session_info_update` / `config_option_update` / `available_commands_update` 的本地状态同步 |
| `readTextFile` | 读磁盘 UTF-8（保留 BOM 处理），支持 `line`（1-based）/`limit` |
| `writeTextFile` | 建父目录 + 写入；完成后广播 `file-written`（渲染器据此 reload 已打开且未修改的编辑器） |
| `createTerminal` / `terminalOutput` / `waitForTerminalExit` / `killTerminal` / `releaseTerminal` | node-pty 起进程；输出环形缓冲（`outputByteLimit`，默认 1MB，超出从头截断）；`waitForTerminalExit` 支持超时 |

---

## 6. 会话模型与状态机

```ts
interface LiveSession {
  sessionId: string
  agentId: string
  cwd: string
  title?: string
  status: 'active' | 'loading' | 'interrupted' | 'closed'
  modes?: SessionModeState
  configOptions?: SessionConfigOption[]
  availableCommands: AvailableCommand[]
  firstPrompt?: string
  createdAt: number
  updatedAt: number
}
```

- 创建：`newSession({ cwd, mcpServers: [] })`；`cwd` 默认 `project.path`，可在面板里覆盖。
- 发送：`prompt({ sessionId, prompt: ContentBlock[] })`，返回 `{ stopReason }`；期间广播 `prompt-start` / `prompt-end`。
- 取消：`cancel({ sessionId })`。
- 配置：`setSessionConfigOption({ sessionId, configId, value })` → 用返回的 `configOptions` 覆盖本地；`mode`/`model` 优先走 `category === 'mode'|'model'` 的配置项，否则 `setSessionMode` / `unstable_setSessionModel`。
- 加载：`loadSession({ sessionId, cwd, mcpServers: [] })` 前先登记占位会话（状态 `loading`），回放通知先进入渲染器 store 的 per-session 缓冲，`load-end` 后落定；失败（`/not found|no such|unknown session/i`）时清理本地历史。
- 恢复：`resumeSession`（能力存在时），不重放历史。
- 认证：`session/new` 失败且为 auth-required → 返回 `{ authRequired: true, methods }`，UI 展示登录按钮 → `acpAuthenticate(agentId, methodId)` → 重试。

---

## 7. IPC 契约

`src/shared/acp.ts` 导出 DTO；`preload` 逐个方法暴露；主进程 `ipcMain.handle('acp:xxx')`。

### 7.1 请求/响应

| preload 方法 | 主进程 channel | 说明 |
| --- | --- | --- |
| `acpGetConfig()` | `acp:get-config` | 读配置 |
| `acpSetConfig(patch)` | `acp:set-config` | 写配置，返回新配置 |
| `acpGetHarnessConfig()` | `acp:get-harness-config` | 读 MIR Harness 配置文件快照（含默认值 / 环境变量覆盖 / 解析错误） |
| `acpSetHarnessConfig(config)` | `acp:set-harness-config` | 原子写 MIR Harness 配置 |
| `acpDiscoverHarnessModels({apiBase,apiKey})` | `acp:discover-harness-models` | 从接口拉取模型列表（OpenAI / Anthropic / Gemini / Ollama / 通用 JSON） |
| `acpGetState()` | `acp:get-state` | 重载后恢复：运行中的 Agent + 会话 |
| `acpGetAgents()` | `acp:get-agents` | Agent 运行时状态列表 |
| `acpGetRegistry()` | `acp:get-registry` | 官方 Registry |
| `acpCreateSession({agentId,cwd})` | `acp:create-session` | 拉起 Agent（如需）+ newSession |
| `acpLoadSession({agentId,sessionId,cwd})` | `acp:load-session` | 恢复并由 Agent 回放 |
| `acpResumeSession({agentId,sessionId,cwd})` | `acp:resume-session` | 恢复但不回放 |
| `acpCloseSession(sessionId)` | `acp:close-session` | 关闭单个会话（`session/close` 可选） |
| `acpDisconnectAgent(agentId)` | `acp:disconnect-agent` | 关会话 + 杀进程 |
| `acpSendPrompt({sessionId,blocks})` | `acp:send-prompt` | 返回 `{stopReason}` |
| `acpCancelPrompt(sessionId)` | `acp:cancel-prompt` | 取消本轮 |
| `acpSetConfigOption({sessionId,configId,value})` | `acp:set-config-option` | 返回最新 options |
| `acpSetMode({sessionId,modeId})` | `acp:set-mode` | |
| `acpSetModel({sessionId,modelId})` | `acp:set-model` | |
| `acpListSessions({agentId,cwd})` | `acp:list-sessions` | Agent 端历史 |
| `acpListHistory()` | `acp:list-history` | 本地会话摘要 |
| `acpForgetSession({agentId,sessionId})` | `acp:forget-session` | 删除本地摘要 |
| `acpAuthenticate({agentId,methodId})` | `acp:authenticate` | 认证并重试 |
| `acpRespondPermission({requestId,optionId})` | `acp:respond-permission` | `optionId=null` 表示取消 |
| `acpGetTraffic()` | `acp:get-traffic` | 调试报文（`logTraffic` 开启时） |

**聊天持久化相关 channel 的契约（v0.3.136 起未变，只是磁盘格式变了）**：

- `acp:save-chat-items` / `acp:load-chat-items` / `acp:load-chat-items-window` / `acp:delete-chat-items` /
  `acp:search-chats` 的**入参与返回形状一字未改**（仍传 `items: AcpPersistedChatItem[]` 数组，
  `loadChatItemsWindow` 仍返回 `{…meta, total, from, items, completeness}`）；
- 变化的只有磁盘格式：`acp-chats/<sessionId>.json`（单行整写）→
  `acp-chats/<sessionId>.jsonl`（首行定宽 meta + 一行一条 item）。渲染进程 / preload 零改动，
  详见 §15.12。

### 7.2 事件（`webContents.send('acp:event', event)`）

```ts
type AcpEvent =
  | { type: 'agent-status'; info: AgentRuntimeInfo }
  | { type: 'session-created'; session: AcpSessionSummary }
  | { type: 'session-updated'; sessionId: string; patch: Partial<AcpSessionSummary> }
  | { type: 'session-removed'; sessionId: string }
  | { type: 'session-update'; sessionId: string; update: SessionUpdate }
  | { type: 'permission-request'; requestId: string; sessionId: string; toolCall: ToolCallUpdate; options: PermissionOption[] }
  | { type: 'permission-resolved'; requestId: string }
  | { type: 'prompt-start'; sessionId: string }
  | { type: 'prompt-end'; sessionId: string; stopReason?: string; error?: string }
  | { type: 'auth-required'; agentId: string; sessionId?: string; methods: AcpAuthMethod[] }
  | { type: 'file-written'; sessionId?: string; path: string }
  | { type: 'agent-stderr'; agentId: string; chunk: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string; sessionId?: string }
```

渲染器只依赖这些 DTO；协议类型（`SessionUpdate`、`ToolCallContent`、`PermissionOption`…）通过 `import type` 从 SDK 引入（编译期擦除，不会把 SDK 打进渲染器）。

---

## 8. 渲染器设计

### 8.1 状态模型（`stores/acp.ts`）

```ts
type ChatItem =
  | { kind: 'user'; id: string; text: string; at: number }
  | { kind: 'agent'; id: string; text: string; streaming: boolean; at: number }
  | { kind: 'thought'; id: string; text: string; at: number }
  | { kind: 'tool'; id: string; toolCall: ToolCall; at: number }
  | { kind: 'plan'; id: string; entries: PlanEntry[]; at: number }
  | { kind: 'notice'; id: string; level: 'info'|'warn'|'error'; text: string; at: number }

interface SessionState {
  summary: AcpSessionSummary
  items: ChatItem[]
  pendingPermissions: PermissionRequest[]
  promptInFlight: boolean
  modes?: SessionModeState
  configOptions?: SessionConfigOption[]
  commands: AvailableCommand[]
  usage?: UsageUpdate
}
```

Reducer 规则（对齐 ACP 语义）：

- `agent_message_chunk` → 追加到最后一条 `agent` 项（不存在或已结束则新建），`messageId` 变化时新起一条；
- `agent_thought_chunk` → 追加到 `thought` 项（默认折叠）；
- `tool_call` → upsert（按 `toolCallId`）；`tool_call_update` → 字段级合并（`undefined` 保留、`null` 清空）；
- `plan` → 替换整条计划卡片；
- `available_commands_update` / `current_mode_update` / `config_option_update` / `session_info_update` / `usage_update` → 更新会话级状态；
- `user_message_chunk` → 仅在 `session/load` 回放时使用。

**快照窗口与 `preserveHeadCount` 的服务端语义（v0.3.136 起，主进程侧实现）**：

- 渲染进程只把尾部窗口读进内存：`items` = 尾部窗口，`historyHeadCount` = `saved.from`（更早历史的条数偏移）；
- 落盘时传 `preserveHeadCount = historyHeadCount`，主进程按
  **`disk[0..min(H,T)) ++ items`** 组合（`H` = `preserveHeadCount`，`T` = 磁盘上的 item 条数，
  `min` 让 `H>T` 也不会越界 —— 与 v0.3.135 的 `disk.slice(0,H) ++ W` 逐项等价，包括 `H===0` 的整份覆盖语义）；
- `loadChatItemsWindow` 返回的 `completeness` 始终是**整份快照**的度量（不是窗口的），
  渲染进程 `shouldPreferLocalSnapshot` 依赖它；JSONL 下该值 O(1) 取自 meta 并在全量读路径自愈。

### 8.2 聊天 Tab（`AcpChatTab.vue`）

**工作区顶栏工具栏（`components/acp/WorkspaceChatToolbar.vue`，v0.3.131 新增）**：

仅在工作区（非 Mirai 内嵌）的 `acp-chat` tab 顶部渲染，一行轻量按钮：

| 按钮 | 行为 |
| --- | --- |
| `会话 (N)` | 展开下拉浮层（复用 `components/acp/AcpSessionList.vue`）：默认当前项目范围、可切「全部 / 当前项目」、可搜索；`N` = 当前项目未归档会话数 |
| `＋ 新会话` | `acpStore.startQuickSession(cwd, undefined, projectId)`；当前 tab 还是空壳时复用（开完关掉空 tab），已有活跃会话则新开一个 `acp-chat` tab（**新建一律新开标签**） |
| `＋ 新会话`（所有项目，含 `mir-workspace`） | 与普通项目一致：新建也新开标签（v0.3.135 的复用已回退，见 15.14）；**切换已有会话**才就地复用当前标签（所有项目，除 `__remote__`，见 15.15） |
| `打开目录 · <项目名>` | `window.electronAPI.openPath(projectPath)`；虚拟项目 `mir-workspace` 隐藏 |
| `记忆 (N)` | 打开 `MemoryEditorModal` 查看/编辑**项目记忆**（`assistant:project-memory-get/save/open-file`） |
| `预览` | 就地预览幕布（`useMirPreviewStore`，与 Mirai 页同一个 store，互斥只挂一个实例） |

右端：`● Agent 名 + 状态`（运行中 / 空闲 / 连接中 / 已中断 / 未连接）。

守卫：`shouldShowWorkspaceToolbar(hideHeaderActions, projectId, REMOTE_PROJECT_ID)`（`utils/sessionPick.ts`）——
Mirai 页内嵌的 `<AcpChatTab :tab="remoteStore.remoteTab" hide-header-actions />` 与 `__remote__` 项目**不渲染工具栏**，避免双份顶栏。

浮层里点选一条历史会话后的分支决策由纯函数 `decideSessionPick()` 给出（便于自测）：

1. 该 session 已在某个 `acp-chat` tab 打开 → `setActiveTab` 切过去（同项目优先，跨项目先切 `activeProject`）；
2. 当前 tab 还是空会话 → `restore-here` 就地恢复（先把本 tab 的 `acpSessionId` 指过去，再 `loadSession`）；
3. 当前 tab 已有活跃会话：
   - `shouldReuseChatTab(projectId)` 为真（**所有项目，除 `__remote__`**，v0.3.139 起）→ `rebind-here`：**就地改绑当前 tab**
     （同一个 agent 标签切换会话；目标会话仍存活时只 `updateTab` + `setActiveTab`，不重发 `session/load`，见 15.14 / 15.15）；
   - `reuseCurrentTab` 为 false（缺省值 / 权限守卫退回 / **⌘/Ctrl/Alt + 点击**逃生舱）→ `open-new-tab`：新开一个 `acp-chat` tab。

会话正文顶栏：Agent 名 + 会话标题（可重命名）+ 状态点（运行中/中断/错误）+ 配置选择器（mode ⚡ / model 🧠 / thought_level 💭，来自 `configOptions.category`）+ 断开/新建按钮。

消息区：

- 用户消息右对齐气泡；Agent 消息左侧 Markdown（复用 `markdown-it`，延迟渲染最后一条流式消息以控制重绘）；
- 思考块默认折叠（"思考过程 · N 字"）；
- 工具调用卡片：图标按 `kind`（read/edit/execute/search/think…）、标题、状态（running ⟳ / completed ✓ / failed ✗）、`content` 里 diff 渲染为左右/统一 diff 文本、terminal 内容折叠展示、`locations` 可点击跳转到编辑器对应行；
- 计划卡片：条目状态（pending/in_progress/completed）+ 优先级色条；
- 权限卡片：工具标题 + 选项按钮（allow_once / allow_always / reject_once / reject_always），一次选择后置灰；
- 空态：Agent 提示 + 推荐命令（来自 Registry 的 `example` 或内置文案）。

消息里的文件引用（`a.md-file-ref`，见 `utils/markdown.ts` 的 `file_ref` 规则）：

- **自动链接**：反引号内的路径（`` `src/main/ipc.ts` `` / `` `package.json` ``）与散文里形如路径的裸文本
  （`src/main/ipc.ts:42`）都会被渲染成可点的 `<a class="md-file-ref" data-path="…">`。
  渲染侧是**纯函数、无 IO、不读 store**（模块级 `MarkdownIt` 单例缓存不被项目状态污染），不做任何存在性预检。
- **解析顺序**（`utils/openTarget.ts` 的 `resolveFileCandidates`，规则在 `utils/openTargetPaths.ts` 的纯函数里）：
  1. 绝对路径 / `~/...`：直接 `fs:exists`，不拼任何项目目录；
  2. **会话内路径**（归一化剥掉前导 `./` 后不含 `/` 的裸文件名 `README.md` / `./README.md` / `gateway.ts`，
     以及显式父目录 `../README.md`）：**只在本次会话范围内解析**——同消息上下文的绝对目录 →
     `remoteStore.currentCwd`，并允许在 `currentCwd` 内做 `searchFiles` 全树后缀搜索。
     **不拿** `activeProject` / 其余项目当基准目录，也**不跨项目**搜索；
  3. **含 `/` 的相对路径**（`src/main/foo.ts`）：保留全部降级——上下文目录/所属项目根 → `currentCwd` →
     `activeProject`(非虚拟) → 其余非虚拟项目，并允许跨项目 `searchFiles` 后缀搜索；
  4. 每档内部顺序：直连探测 → 上下文目录前缀组合 → `searchFiles`（10s TTL 缓存）按「上下文前缀 > 路径更浅 > 字典序」排序。
- **不存在的路径不跨项目兜底、置灰并提示**：
  - 悬停预检（`utils/markdownLink.ts` 的 `handleMarkdownLinkHover`，45s TTL 缓存，`mir-file-written` 时失效）：
    未命中 → 给锚点加 `md-file-ref--missing` + `aria-disabled="true"` + title「文件不存在」（灰字、`cursor: default`，
    **保留 `pointer-events`** 以便点击仍能弹提示）；
  - 点击未命中（或点击已置灰锚点）→ **不打开任何文件**（不用幽灵 `fallbackPath` 开预览幕布/项目标签/系统默认应用），
    只弹一次 `mir-notification`（`type: 'error'`、**`force: true`**，因为 `settings.showNotificationToasts` 默认 `false`）；
  - 右键菜单的「在访达中显示」同样不用幽灵路径；「复制路径」未命中时复制消息原文。
- 显式 Markdown 链接 `[text](relative/path.md)`（`file_ref` 规则用 `linkDepth` 跳过，不带 `md-file-ref` 类）
  也走同一条解析 + 提示链路（`handleMarkdownLinkClick`），不再 `preventDefault()` 后静默 no-op。

输入区：多行文本框（Enter 发送、Shift+Enter 换行）、发送/停止按钮、附加文件（走 `showOpenDialog`，转成 `resource_link` block）、斜杠命令补全（`availableCommands`）。

### 8.3 右栏 Agents 面板（`AcpAgentsPanel.vue`，**已不再注册**）

> v0.3.131 起 `plugins/builtin.ts` 不再 `registerRightPanel({ id: 'acp-agents', … })`（右栏只留 files/git/search），
> 老版本持久化的 `rightActivePanel: 'acp-agents'` 由 `stores/layout.ts` 强制回落 `files`，避免右栏空白。
> 历史会话入口统一为工作区 `acp-chat` tab 顶栏「会话 (N)」开合同一个左侧会话侧栏（`AcpChatTab.vue` 渲染，
> 复用 `components/acp/AcpSessionList.vue`；`composables/useWorkspaceSessionSidebar.ts` 负责开关状态）。
> 左栏项目行右键「历史会话（N）」入口已于 v0.3.135 删除（见 15.11）。
> 面板文件保留（Agent 卡片 / 运行中会话 / registry 弹窗），历史区已改为嵌入同一个 `AcpSessionList`。
- Agent 列表：状态点（idle/starting/ready/error）、displayName、命令摘要；行内操作（新建会话、断开、重启、查看 stderr）；
- 每个 Agent 展开：运行中会话（点击打开/激活对应 Tab，显示 Turn 状态）+ 历史会话（来自 `acp:list-history` 与 Agent 的 `session/list`，支持恢复/复制 sessionId/忘记）；
- 顶部：`+ 新建会话`（选 Agent + 工作目录）、`刷新`、`设置`（跳设置页 ACP 分区）。

### 8.4 设置分区（`AcpSettingsSection.vue`）

- Agent 列表编辑：name / command / args（按空格或 JSON 数组）/ env（KEY=VALUE 多行）/ 启用开关 / 删除；
- 恢复内置默认 Agent；
- 浏览官方 Registry：搜索、一键添加（npx 或二进制分发）；
- 全局：`autoApprovePermissions`（ask / allowAll）、`logTraffic`、默认工作目录。

### 8.5 Tab / 面板注册与图标

- `plugins/builtin.ts`：`registerTabType({ type: 'acp-chat', component: AcpChatTab, icon: 'message-square', defaultTitle })`；**不再注册右栏 `acp-agents` 面板**（v0.3.130 的注册是错位入口，右栏只留 files/git/search，旧持久化值由 `stores/layout.ts` 强制回落到 files）；会话历史改由「工作区 Agent 会话页顶栏工具栏的 `会话 (N)` 开合左侧会话侧栏（`components/acp/WorkspaceChatToolbar.vue` + `AcpChatTab.vue` + `AcpSessionList.vue`）」提供；左栏行右键菜单的历史入口已于 v0.3.135 删除（见 15.11）；
- `Tab` 增加可选字段 `acpSessionId?: string`，由面板/`acp-store` 打开会话时写入；
- 新图标写入 `components/ui/icons.ts`：`bot`、`message-square`、`sparkles`、`shield-check`、`terminal-square`、`plug`、`brain`、`list-checks`、`loader`。

---

## 9. 内置默认 Agent 列表

内置引擎只有**一个**：MIR 自己的 `mir-harness`（详见 [`docs/mir-harness.md`](./mir-harness.md)），
它**不落盘在 `agents[]` 里**，而是由 `getBuiltinHarnessAgent()`（`src/shared/acp.ts`）合成描述符；
`agents[]` 只存用户可增删的外部 ACP Agent（默认播种 `pi` 与 `deepseek-harness` 两个）。
内置引擎**不可删除、不可禁用**（`setAcpConfig` 与 v4 读取路径都会剔除任何混入的 `mir-harness` 条目，
旧版本里曾被禁用的会自动恢复并打一条警告日志）；主会话固定跑在内置引擎上，`/agent <id>` 只作用于支线会话。
本地 mock agent 只保留给离线自测，不在默认列表里。

| id | 名称 | 命令 | 实测能力 |
| --- | --- | --- | --- |
| `mir-harness` | MIR Harness（内置引擎，合成描述符，不在 `agents[]`） | `{{EXEC_PATH}} {{APP_PATH}}/out/main/agent/index.js`（env `ELECTRON_RUN_AS_NODE=1`） | MIR 内置 Agent，OpenAI 兼容接口 + 5 个工具；`loadSession` + `sessionCapabilities.{list,resume,close}`，配置项 `model` / `thought_level`，模式 `ask` / `code` |
| `pi` | Pi Coding Agent（外部 Agent，默认播种） | `npx -y pi-acp@latest` | `initialize` → `agentInfo.name=pi-acp`，`loadSession: true`，`sessionCapabilities.{list,delete}`，auth method `pi_terminal_login`（terminal 类型，登录走 `pi` 自身配置） |
| `deepseek-harness` | DeepSeek Harness（外部 Agent，默认播种） | `dsh --profile acp` | `initialize` → `agentInfo.name=deepseek-harness-acp`，`sessionCapabilities.{close,list,resume}`，`authMethods: []` |
| `mock` | Mock Agent (调试) | `node scripts/acp-mock-agent.mjs` | 本地假 Agent，覆盖全部 `SessionUpdate` 形状，供 `npm run acp:selftest` 与 UI 自测（不在默认列表） |

其它 Agent（Claude Code / Gemini / Codex / Copilot / Qwen / OpenCode / Auggie / Qoder / OpenClaw / Kiro / Hermes）
不再默认内置，可在设置里「添加智能体」或从注册表浏览添加，命令与 VSIX 默认值一致。

> **升级迁移（`ACP_CONFIG_VERSION=4`）**：
> - v1→v2：历史默认项按 `command|args` 签名识别并替换；
> - v2→v3：旧默认的 `mock` 签名替换为新的默认项；
> - **v3→v4**：把 `mir-harness` 从 `agents[]` 里彻底剔除（内置引擎改为合成描述符，不落盘），
>   外部 agent 的 command / args / env / enabled 一项不丢；旧数据里 `mir-harness` 被禁用过会打一条恢复日志。
>
> 用户自建过、或改过命令的条目一律原样保留；迁移只做一次（版本号写在 `acpSchemaVersion` 键），
> 且 v4 及以后的读取路径还有一层幂等兜底（混入的 `mir-harness` 会被清掉）。

---

## 10. 安全与权限

- Agent 进程以当前用户权限运行（与 VS Code 扩展一致）；MIR 不做沙箱，但**默认 `autoApprovePermissions = 'ask'`**，所有工具调用都需用户确认；
- 权限卡片展示 `toolCall.title`、`kind`、`rawInput`（折叠）；`reject` 直接回 `cancelled`；
- `fs/write_text_file` 若路径在项目根之外，聊天里提示「Agent 在项目外写入」并记录 `notice`（v1 不阻断，后续可加路径白名单）；
- 终端命令由 Agent 发起、由 MIR 执行，输出上限 1MB；`kill_terminal`/`release_terminal` 保证不泄漏进程；
- `stderr` 仅作为诊断信息展示，不执行任何内容。

---

## 11. 错误处理与降级

| 场景 | 行为 |
| --- | --- |
| Agent 启动失败/命令不存在 | `agent-status: error`，stderr 尾部展示；面板可编辑配置后重试 |
| 进程中途崩溃 | 该 Agent 所有会话 `interrupted`，聊天里插入 notice；可「重连并恢复」 |
| 协议版本不匹配 | `initialize` 报错原样展示，提示升级 Agent |
| 认证要求 | 返回 `authRequired`，UI 展示登录方法按钮；成功后重试一次 |
| 无 `session/list` | 仅展示本地历史（`history.ts`） |
| 无 `loadSession`/`resume` | 历史条目禁用「恢复」，悬浮提示不支持 |
| 权限审批超时（60s） | 回 `cancelled`，卡片标记「已超时」 |
| 文本体积过大 | 消息渲染上限（单条 200KB 折叠）、终端输出 1MB 截断 |
| 窗口 reload（dev HMR） | 主进程状态保留，渲染器启动时 `acpGetState()` 重建 Tab 与会话状态；消息流丢失则显示「已重载」提示 |

---

## 12. 测试与验证

1. **协议自测（无需联网）**：`node scripts/acp-selftest.mjs`
   - 用 SDK `ClientSideConnection` 直接驱动 `scripts/acp-mock-agent.mjs`；
   - 覆盖：`initialize` 能力协商、`session/new`、流式消息顺序、思考块、`tool_call`+`tool_call_update`、`plan`、`requestPermission`（选中与取消）、`fs/read_text_file`（含 line/limit）、`fs/write_text_file`、`terminal/create`→`output`→`wait_for_exit`、`session/cancel`、`session/list`、`session/load` 回放。
   - ⚠️ 已知既有失败 1 项（`assistant-main never stores or inherits a title while branch/worker keep titles`，
     测试夹具把 `history.ts` 拷到临时目录后 `./unread` 相对导入解析不到，与本次改动无关）。
2. **会话内文件引用解析自测**（均在 `npm run selftest` 链里）：
   - `npm run markdown-ref:selftest`（`scripts/markdown-file-ref-selftest.mjs`）：`file_ref` 识别规则的
     正例/反例/XSS/性能护栏（含 `` `README.md` `` 必须仍成链、`.workbuddy/` 与 `.zip` 不成链）；
   - `npm run open-target:selftest`（`scripts/open-target-selftest.mjs`）：`resolveCandidatePaths` /
     `collectResolveBaseDirs` / `collectResolveSearchRoots` / `isBareFileName` 的严格降级规则；
   - `npm run file-ref-resolve:selftest`（`scripts/file-ref-resolve-selftest.mjs`，67 条 A1-A13）：用假
     `window.electronAPI.exists` / `searchFiles` 打桩跑真实 `openTarget.ts` + `markdownLink.ts` +
     pinia store，断言「裸文件名与 `./` 写法都不跨项目、未命中不开文件只弹 `force: true` toast、悬停置灰、
     `mir-file-written` 失效缓存、访达不用幽灵路径、显式相对链接不再静默、百分号编码伪协议短路」。
   - 其它与聊天/工作区相关的自测：`npm run acp-tab-restore:selftest`（R7 新建一律新开标签 / R8 切换会话就地改绑 +
     `loadSession` 并发去重，见 §15.14）、`npm run project-memory:selftest`。
3. **主进程端到端**：用临时 harness 把 `src/main/acp/**` 用 esbuild 打包、`electron` 模块打桩，走真实 IPC 通道对 `scripts/acp-mock-agent.mjs` 跑完整流程（建/载/续会话、prompt、权限、取消、崩溃恢复、fs/terminal handler）。仓库内只保留协议自测，避免引入 esbuild 依赖。
4. **类型与构建**：`npm run typecheck`、`npm run build`。
5. **手工冒烟**：设置里把 `mock` 设为默认，新建会话 → 发消息 → 看到流式回复/工具卡片/权限卡片 → 取消 → 断开；再用真实 Agent（如 `opencode` / `claude-code`）验证登录与真实工具调用。
6. **打包验证**：`npm run pack:dmg && bash scripts/verify-package.sh`（确认新增依赖没有破坏 asar / spawn-helper 检查）。

---

## 13. 里程碑与任务拆分

| 里程碑 | 内容 | 验收 |
| --- | --- | --- |
| M1 协议层 | `agentProcess` / `connection` / `client` / handlers / Mock Agent + selftest | `node scripts/acp-selftest.mjs` 全绿 |
| M2 会话与 IPC | `sessionManager` / `history` / `config` / `registry` / `index.ts` / preload / `@shared` 类型 | 主进程可建会话、收发 prompt，事件能到渲染器 |
| M3 聊天 UI | `stores/acp.ts` + `AcpChatTab` + 子组件 | 流式消息、工具卡片、计划、权限、配置选择可用 |
| M4 面板与设置 | `AcpAgentsPanel` + 设置分区 + i18n + 图标 | 可配置/拉起/切换/断开 Agent，历史会话可恢复 |
| M5 收尾 | 认证流、错误降级、reload 恢复、文档、README | typecheck/build/pack 通过，文档齐全 |

---

## 14. 风险与后续

- **Agent 兼容性差异**：不同 Agent 对 `session/list`、`config_option_update`、`tool_call_update` 的字段填充不一致；渲染器 reducer 必须容忍缺字段，必要时按 `rawInput` 兜底展示。
- **npx 冷启动**：首次拉起 `npx xxx@latest` 可能下载数十秒，UI 需要「启动中」状态与 stderr 流；后续可加「预热」。
- **多窗口**：ACP 事件目前广播给所有窗口；MIR 单窗口暂不涉及，后续按 `sender` 定向。
- **消息持久化**：如需离线历史，可在 `ChatItem` 上做增量落盘（`acp:session:<id>`），注意体积与隐私。
- **终端镜像**：当前 ACP 终端内容在聊天卡片里展示；后续可扩展 `pty.ts` 支持「绑定既有 pty」，让终端出现在 MIR 终端 Tab 里。
- **MCP 注入**：后续可在设置里配置 MCP server，随 `newSession` 传入（协议已支持）。

---

## 15. 实施状态与验收记录（2026-11-09）

### 15.1 已落盘文件

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `src/shared/acp.ts` | ~300 | 协议类型 re-export、DTO、`AcpEvent` 事件联合、`DEFAULT_ACP_AGENTS` / `DEFAULT_ACP_CONFIG` |
| `src/main/store.ts` | 13 | 懒创建的 electron-store（`getStore()`），供 ipc 与 acp 共用 |
| `src/main/acp/index.ts` | 250 | 25 个 IPC handler、事件广播、`shutdownAcp()` |
| `src/main/acp/config.ts` | ~195 | 配置归一化与持久化、首次运行 seed 默认 Agent、`ACP_CONFIG_VERSION` 迁移 |
| `src/main/acp/history.ts` | 161 | 本地会话摘要（每 Agent 50 条）、`reconcile()` |
| `src/main/acp/agentProcess.ts` | 165 | 登录 shell 解析、参数转义、`{{APP_PATH}}` 展开、stderr 尾部、SIGTERM→SIGKILL |
| `src/main/acp/connection.ts` | 264 | `ndJsonStream`、双向报文 tap（200 条环形）、`initialize` 30s 超时、能力映射 |
| `src/main/acp/client.ts` | 106 | `Client` 实现（fs / terminal 可选方法委托给 handlers） |
| `src/main/acp/events.ts` | 24 | 事件 sink，打破 `index.ts` ↔ `sessionManager.ts` 循环依赖 |
| `src/main/acp/sessionPrefs.ts` | 120 | 按 Agent 记住上次选过的 model / mode / thought_level（electron-store `acp-last-session-config`；`mir-harness` 不记 thought_level，见 §15.7） |
| `src/main/acp/sessionManager.ts` | ~1105 | Agent/会话状态、prompt 生命周期、配置项、load/resume、崩溃处理、新建会话套用记忆 |
| `src/main/acp/handlers/fs.ts` | 35 | 读（支持 `line`/`limit`）、写（建父目录）+ `file-written` 事件 |
| `src/main/acp/handlers/permission.ts` | 111 | 挂起表、60s 超时、各关闭路径取消、`allowAll` 自动批准 |
| `src/main/acp/handlers/terminal.ts` | 173 | 输出上限/截断、kill 宽限 2s、`disposeAllTerminals()` |
| `src/main/acp/registry.ts` | 193 | CDN registry、5 分钟缓存、10s 超时、失败降级 |
| `src/preload/index.ts` | +63 | 25 个 `acp:*` invoke 方法 + `onAcpEvent()` 订阅 |
| `src/renderer/src/stores/acp.ts` | ~560 | 事件 reducer、会话/对话/权限/Tab 同步 |
| `src/renderer/src/components/center/AcpChatTab.vue` | 543 | 聊天 Tab（滚动锚定、空态、横幅、重连） |
| `src/renderer/src/components/center/acp/*` | 2028 | `ChatMessage` / `ToolCallCard` / `PlanCard` / `PermissionCard` / `ChatComposer` / `SessionHeader` |
| `src/renderer/src/components/right/AcpAgentsPanel.vue` | ~1180 | Agent 卡片、运行中会话、registry 弹窗（历史区已抽为 `AcpSessionList`；面板本身不再注册） |
| `src/renderer/src/components/AcpSettingsSection.vue` | 853 | 通用设置 + Agent 草稿 CRUD + registry 浏览 + 运行状态表 |
| `src/renderer/src/plugins/builtin.ts` | +12 | 注册 tab 类型 `acp-chat`（不再注册右栏 `acp-agents`） |
| `src/renderer/src/stores/tabs.ts` | +2 | `BuiltinTabType` 增 `'acp-chat'`，`Tab` 增 `acpSessionId?` |
| `src/renderer/src/App.vue` | +2 | 启动后 `acpStore.init()` |
| `src/renderer/src/i18n/locales/{en,zh-CN}.json` | 各 ~111 键 | `acp` 命名空间（渲染器实际使用的键已 100% 补齐） |
| `scripts/acp-mock-agent.mjs` | 747 | 无依赖 mock Agent（流式、工具、计划、权限、取消、load/list/resume） |
| `scripts/acp-selftest.mjs` | 482 | 客户端协议自测；`npm run acp:selftest` |
| `package.json` | +1 | `"acp:selftest": "node scripts/acp-selftest.mjs"` |

### 15.2 与设计的差异（及原因）

1. **配置不做“内置合并”**：只在 store 键 `acp` 缺失（或 `agents` 不是数组）时 seed `DEFAULT_ACP_AGENTS`；此后 `set-config` 原样持久化（允许删空）。否则设置界面删除内置 Agent 后会被“复活”。
2. **新增 `events.ts`**：`index.ts` 需要广播事件、`sessionManager.ts` 需要发事件，直接互相 import 会成环。
3. **`session/update` 早到缓冲**：SDK 并发分发入站消息（不 `await` 处理），agent 可能在 `session/new` 响应到达前推送该会话的 update。主进程对未知 `sessionId` 缓存（每会话 64 条、TTL 15s），会话登记并广播 `session-created` 后按序补发。
4. **`forget-session` 只删历史摘要**：不关闭运行中的会话（渲染器侧同样只刷新历史列表）。
5. **`AcpAgentCapabilities.terminal` 恒为 `true`**：ACP 不暴露“客户端是否支持终端”，这是 MIR 自身能力。
6. **mock Agent 用 `{{APP_PATH}}` 占位符**：展开为 `app.getAppPath()`，因此默认配置里写 `node {{APP_PATH}}/scripts/acp-mock-agent.mjs` 即可在开发态直接跑。
7. **SDK 与 zod 放 devDependencies**：`externalizeDepsPlugin()` 只外部化 `dependencies`，devDeps 会被打进 `out/main/index.js`，打包产物不需要 node_modules 里的 SDK。
8. **权限按钮文案优先用 agent 的 `option.name`**（协议要求），缺失时才回退 i18n 文案。
9. **mock Agent 在 Electron 里跑 Node 脚本需要 `ELECTRON_RUN_AS_NODE=1`**；走登录 shell + `node` 时不受影响。
10. **默认 Agent 收窄为 pi + DeepSeek Harness（+ mock）**：详见 §15.5；旧配置通过 `acpSchemaVersion` 一次性迁移。
11. **记住上次的会话配置**（原设计未包含，按用户反馈新增）：新建会话时自动套用该 Agent 上一次选过的模型/模式/推理强度，详见 §15.7。

### 15.3 验证记录

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过（`tsconfig.node.json` + `tsconfig.web.json`，0 error） |
| 构建 | `npm run build` | 通过；`out/main/index.js` ≈ 293 KB（SDK 已内联） |
| 协议自测 | `npm run acp:selftest` | `ALL PASS — 43 checks in 6.3s`（连跑 6 次稳定） |
| 主进程 e2e | 临时 harness（esbuild + electron 打桩 + 真实 IPC 通道） | 30/30：握手/能力、建/载/续/关会话、prompt 流、权限（选中/取消/挂起/allowAll）、并发 prompt 拒绝、cancel、mode/model/config-option、list+reconcile、forget、崩溃→interrupted→重连、fs/terminal handler、shutdown 幂等 |
| 真实 UI 冒烟 | `electron . --remote-debugging-port=9333` + CDP 驱动，mock Agent | 面板列出 Agent → 新建会话（pid/状态 ready）→ 流式思考/工具卡/计划/usage/代码块渲染 → 权限卡（Allow/Always allow/Reject）→ 取消提示“已取消本轮” → 断开 → 历史恢复回放 → 设置页 ACP 分区；控制台 0 异常 |
| IPC 一致性 | 脚本对比 preload 与主进程注册 | 25 个 `acp:*` invoke ↔ 25 个 handler，`acp:event` 单向推送 |

### 15.4 已知限制与后续

- **fs 写入不限制路径**：Agent 可请求写工作区外文件（与 VS Code 参考实现一致）。若要收紧，在 `handlers/fs.ts` 里按会话 cwd 做前缀校验即可。
- **终端输出**在聊天卡片内展示，尚未复用 MIR 终端 Tab；后续可扩展 `pty.ts` 支持“绑定既有 pty”。
- **聊天消息不落盘**（进程内）；重启后只能靠 agent 的 `session/load` 回放，需 Agent 支持该能力。
- **DSH 的回复不是逐字流式**：DeepSeek Harness 的 ACP profile 只投影已提交消息（见 15.6），文本整段到达；
  MIR 默认开启 `smoothStreaming`（设置 → ACP 智能体 → 整段回复渐进显示）做打字机式呈现，
  协议层仍无 token 增量。
- **mock Agent 依赖 `scripts/` 目录**：打包分发时需确认该路径在 asar 外可访问（或改为用户自定义命令）。
- **多窗口**：事件广播给所有窗口；单窗口场景无影响。
- **打包**：本次未跑 `npm run pack:dmg`（耗时且需要签名环境）；`npm run build` + 既有 `verify-package.sh` 逻辑不受影响，建议发版前补跑。

### 15.5 默认 Agent 收窄到 pi / DeepSeek Harness（2026-11-09 下午）

**背景**：用户反馈「启动失败」。定位到根因是 **Codex 自身配置不兼容**，不是 MIR 的问题：

```
Codex → npx @zed-industries/codex-acp@latest → agent 进程异常退出（code 1）
Error: error loading config: failed to parse model_catalog_json path
`~/.codex/magpie-models.json` as JSON: unknown variant `max`,
expected one of `none` `minimal` `low` `medium` `high` `xhigh`
```

即本机 `~/.codex` 里把 `reasoningEffort` 写成了 `max`，而 codex-acp 的 schema 只认到 `xhigh`。
这类「Agent 自身环境问题」不该出现在默认列表里，因此按用户要求：

1. `DEFAULT_ACP_AGENTS` 收窄为 **pi**、**deepseek-harness**、**mock（调试）** 三项；
2. `src/main/acp/config.ts` 增加 `ACP_CONFIG_VERSION = 2` 迁移：按 `command|args` 签名识别历史 12 个内置项并替换，
   用户自建/改过命令的条目保留；版本号落 `acpSchemaVersion` 键，只迁一次；
3. 两个真实 Agent 的握手已实测（见下表），无需登录即可 `initialize` 成功。

| Agent | 探测命令 | `initialize` 结果 |
| --- | --- | --- |
| pi | `npx -y pi-acp@latest` | `pi-acp` 0.0.34，`protocolVersion: 1`，`loadSession: true`，`sessionCapabilities.{list,delete}`，`promptCapabilities.image: true` |
| DeepSeek Harness | `dsh --profile acp` | `deepseek-harness-acp` 0.0.1，`protocolVersion: 1`，`sessionCapabilities.{close,list,resume}`，`authMethods: []` |

**验证**：

| 项 | 结果 |
| --- | --- |
| `npm run typecheck` / `npm run build` / `npm run acp:selftest` | 全部通过（构建后 `out/main/index.js` 仍 ≈294 KB） |
| 配置迁移 | 真实 userData（原 12 个 Agent）启动后自动变为 `pi` / `deepseek-harness` / `mock` 三项 |
| pi 真实会话 | 面板「新建会话」→ `agent-status: ready`（pid）、`session-created: active`、modes `off/low/high/max`、config `model=magpie/workbuddy/deepseek-v4.1-flash`；聊天里发消息 → 流式回复正常（`stopReason: end_turn`） |
| DeepSeek Harness 真实会话 | 面板「新建会话」→ `ready`（pid）、`session-created: active`、config `model=["deepseek-official","deepseek-v4-flash"]`、`reasoning_effort=high`；本机该 profile 的 API key 返回 401，发消息时以「本轮失败」notice 呈现（属 DSH 凭据问题，非客户端缺陷） |
| 旧 Codex 卡片 | 迁移后不再出现在默认列表；如仍需 Codex，可在设置里自行添加（需修正 `~/.codex` 的 `reasoningEffort` 取值为 `xhigh` 或更低） |


### 15.6 流式能力差异：DSH 不提供增量，MIR 增加「平滑呈现」（2026-11-09 晚）

**用户反馈**：`dsh harness 没有支持流式`。

**结论**：这是 DeepSeek Harness 的 ACP profile 的**协议设计选择**，不是 MIR 客户端缺陷。

证据 1：源码（`@deepseek-ai/dsh-acp` 0.2.2-rc.1，随 DeepSeek Harness.app 分发在
`Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-acp`）：

- `lib/index.js` 的 `onSessionEvent()` 只处理 `assistant/message`、`tool/call`、`tool/result` 三类
  **已提交（committed）的持久事件**，再把它们投影成 ACP 更新；
- `assistantUpdates()` 按 `event.data.message.content` 把**一整条** assistant 消息生成一个
  `agent_message_chunk`，而 `assistant/message` 只在模型完成该步后 append；
- `README.zh.md:98` 明确写出：「协议承载已提交消息与 thought、通用工具生命周期、配置与上下文用量；
  **原始提供方增量、重试尝试、DSH 呈现数据与不受支持内容不会进入协议**」。

证据 2：协议级实测（`dsh --profile acp`，模型切到本机 magpie 网关
`magpie-responses/mccodex-mc/deepseek-v4.1-flash`，t = prompt 发出后的毫秒数）：

```
PROMPT resolved in 2623 ms {"stopReason":"end_turn"}
  2618ms  agent_message_chunk  len=143   ← 全文一次性到达
  2623ms  usage_update
chunks = 1
```

带工具的回合是「工具实时、文本整段」：

```
  2850ms  usage_update
  2851ms  tool_call          ← 工具卡片实时出现
  2862ms  tool_call_update   ← 实时完成
  4453ms  agent_message_chunk  len=58   ← 文本整段到达
```

对比 pi（`pi-acp`）：逐块推送 `agent_message_chunk`，MIR 里逐字出现。同一渲染器、同一 IPC，
行为差异完全来自 Agent 侧。

**处理方式**（不改变协议，只补偿呈现）：

1. `AcpConfig` 新增 `smoothStreaming: boolean`，**默认开启**，随配置落 electron-store 的 `acp` 键；
   设置 → ACP 智能体 → 「整段回复渐进显示」可关闭。
2. 新增 `src/renderer/src/components/center/acp/useSmoothReveal.ts`：
   当一次文本追加跨度 **≥ 48 字符**（即「整段到达」）时，用 `requestAnimationFrame` 按约
   110 字符/秒 展开（单次动画 240 ms–1.4 s，ease-out）；小增量（真流式 Agent）原样透传、
   不引入延迟；关闭开关或文本被清空/重放时立即显示全文。
3. `ChatMessage.vue` 的 agent 消息接入该 composable；user / thought / notice 不受影响。
   只对「本次回合刚产生」的消息播放入场动画：`session/load` 回放产生的 item 在 store 里带
   `replay` 标记（`stores/acp.ts` 的 `replayingSessions`），回放与切换 Tab 重挂载都不重播。
4. `AcpChatTab.vue` 增加 `MutationObserver`（吸底时用 rAF 节流滚动）：因为动画只改 DOM、
   不改变 store 里的 `items`，原有的 `scrollSignal` 感知不到文本增长。

**踩坑记录**：第一版动画「不生效」——整段到达的 Agent 只发一个 chunk，消息 item 在创建时就
带着全文，`watch(fullText)` 永远不会再触发，`shown` 初始化为全文所以看不到展开。修复：给
composable 增加 `animateFirst` 选项，挂载时若「已开启 + 文本 ≥ 阈值 + 本回合刚产生」则从空串
开始补跑一次动画。

**验证**（真机 CDP，`dsh --profile acp` + `magpie-responses/mccodex-mc/deepseek-v4.1-flash`，
每 40 ms 采样可见 `.markdown` 的 `textContent.length`）：

| 场景 | 观测 |
| --- | --- |
| 开启 + 实时回复（149 字符） | 34 次长度变化：`t=2522 len=2` → `t=2881 len=70` → `t=3842 len=149`，约 1.3 s 展开完 |
| 开启 + 实时回复（183 字符） | 35 次长度变化，`t=2561 len=5` → `t=3881 len=183` |
| 开启 + 短回复（61 字符） | 15 次长度变化，`t=2001 len=3` → `t=2521 len=61` |
| 关闭 + 实时回复（175 字符） | 仅 2 个变化点：`len=0` → `t=2361 len=175`（一次性到位） |
| 开启 + 历史会话 `session/load` 回放 | 仅 1 个变化点（回放内容一次性出现，不重播动画） |
| 设置界面 | 「整段回复渐进显示」默认勾选，hint 说明「仅影响显示，协议本身仍没有 token 增量」 |

`npm run typecheck`、`npm run build`、`npm run acp:selftest` 均通过。

### 15.7 记住上次使用的模型 / 模式 / 推理强度（2026-11-09 晚）

**问题**：ACP 的 `session/new` 只会返回 Agent 自己的默认配置，用户每次新建会话都要重新选一次模型
（DeepSeek Harness 尤其明显：默认是 `deepseek-official/deepseek-v4-flash`，实际常用的是
`magpie-responses/mccodex-mc/deepseek-v4.1-flash`）。

**方案**：主进程按 `agentId` 记住用户最后一次显式设置过的会话级配置，创建新会话后自动套用。

1. 存储：新增 `src/main/acp/sessionPrefs.ts`，electron-store 键 `acp-last-session-config`，
   与用户配置（`acp`）分开，不污染设置界面；结构为
   `{ [agentId]: { values: Record<string, string|boolean>, modeId?, modelId? } }`。
2. 记什么：`REMEMBERED_CATEGORIES / REMEMBERED_IDS = { mode, model, thought_level }`；
   记录时机是 `sessionManager` 的 `setConfigOption()` / `setMode()` / `setModel()` **成功之后**，
   因此只有用户主动切换才会写，Agent 自己改配置不会覆盖记忆。
3. 什么时候套用：`createSession()` 内、`sessions.set()` 与 `session-created` 事件**之前**执行
   `applyRememberedConfig()`，所以渲染器第一次拿到的 `detail.configOptions` 就已经是记住的值，
   UI 不会先闪一下默认模型。`resumeSession()` / `loadSession()` **不套用**——恢复的是那个会话
   自身的配置，套用记忆反而会把它改掉。
4. 顺序与校验：
   - 先模型 → 再推理强度 → 其它（部分 Agent 切换模型会把 `thought_level` 重置为默认值）；
   - 每次 `setSessionConfigOption` 之后重新读 `response.configOptions` 再处理下一项，避免用过期的 option；
   - `optionAcceptsValue()` 会展开 select 的分组选项（DSH 的 model 是 `[{group,name,options}]` 结构），
     记住的值不在当前可选列表里（模型下线、Agent 升级）就静默跳过，保持 Agent 默认；
   - 布尔选项用 `{ type: 'boolean', value }` 判别参数，select 用 `{ value }`。
5. 例外：`mir-harness`（MIR Harness）不记 `thought_level`——它的推理强度是**每个模型**的配置项
   （默认 `max`），切换模型时 Agent 会重置成该模型的档位，记住用户上次的档位反而会覆盖模型配置。
   `sessionManager` 里用 `PER_MODEL_EFFORT_AGENTS = new Set(['mir-harness'])` +
   `skipsRememberedOption()` 同时跳过「套用」和「记录」。其它 Agent 行为不变。
6. 清理：删除 electron-store 里的 `acp-last-session-config` 键即可恢复“永远用 Agent 默认值”。

**验证**（`npm run typecheck` / `npm run build` 通过后的真机记录）：

| 场景 | 结果 |
| --- | --- |
| mock Agent：选 `mock-deep` + `thought_level=high` 后新建会话 | 新会话 `model=mock-deep, thought_level=high` ✅ |
| **重启 MIR** 后新建 mock 会话 | 仍然 `mock-deep` / `high`（electron-store 持久化生效）✅ |
| DeepSeek Harness：`acpSetModel` 切成 `magpie-responses/mccodex-mc/deepseek-v4.1-flash` 后新建会话 | 新会话 `model=["magpie-responses","mccodex-mc/deepseek-v4.1-flash"]` ✅ |
| DeepSeek Harness：再选 `reasoning_effort=high` 后新建会话 | 新会话 `model`（magpie）+ `reasoning_effort=high` 同时继承 ✅（该选项 `category` 为 `thought_level`，按分类记住）|
| UI 路径：右栏「智能体」→ DeepSeek Harness「新建会话」 | 聊天头部直接显示 `模型 = ["magpie-responses","mccodex-mc/deepseek-v4.1-flash"]`、`Reasoning effort = high`，无需手动重选 ✅ |
| 恢复历史会话（`session/load`） | 保持该会话原有配置，不被记忆覆盖 ✅ |

**注意**：DSH 在切换模型后会把 `reasoning_effort` 的当前值重置为空串（Agent 行为），
因此第一次只记模型时不会带推理强度；用户再显式选一次 `reasoning_effort` 之后就会一起记住。

### 15.8 工作区 Agent 顶栏工具栏 + 会话浮层 + 项目级记忆（2026-11-10，v0.3.131）

**A. 顶栏工具栏**（`components/acp/WorkspaceChatToolbar.vue`，细节见 8.2）

工作区（非 Mirai 内嵌）的 `acp-chat` tab 顶部多一行：`会话 (N)` / `＋ 新会话` / `打开目录 · <项目名>` /
`记忆 (N)` / `预览`，右端 `● Agent 名 + 状态`。守卫 `shouldShowWorkspaceToolbar()`：
`hideHeaderActions`（Mirai 页内嵌实例）或 `projectId === '__remote__'` 时不渲染。
按钮样式复用 `assets/main.css` 的 `.mir-tool-btn`（原先只在 `RemotePanel.vue` 的 scoped 样式里，跨组件无法复用）。

**B. 会话浮层（同一个列表组件，三处复用）**

- 抽出 `components/acp/AcpSessionList.vue`：范围芯片（全部 / 当前项目）+ 搜索 + 按 Agent 分组 +
  归档 / 遗忘 + 点选 `emit('pick', entry)`（组件不碰 tabStore，语义交给调用方）；
- `WorkspaceChatToolbar` 的 `会话 (N)` 下拉：`scopeDefault = projectPath ? 'project' : 'all'`，点选走
  `decideSessionPick()` 三分支（切已有 tab / 空 tab 就地恢复 / 新开 tab）；
- 左栏行右键「历史会话（N）」：该入口已于 v0.3.135 连同菜单项与死代码整体删除（见 15.11）。本版之前它曾不再写
  `layoutStore.rightActivePanel = 'acp-agents'`，而是改为 `useWorkspaceSessionSidebar().openFor(...)`（见 15.9 会话侧栏迁移）；
- 右栏 `acp-agents` 注册从 `plugins/builtin.ts` 移除；`stores/layout.ts` 恢复老持久化值回落 `files`；
- `acpStore` 新增 `historyForScope(mode, path)`（不依赖全局 scope 状态，`mode: 'all' | 'project'`）、`archiveSession()`；
  `historyCountForProject(path, { activeOnly })` 支持「不含已归档」口径（顶栏 `会话 (N)` 用它）。

**C. 项目级记忆（`~/.mir/project-memory/<slug>-<hash8>.md`）**

| 项 | 约定 |
| --- | --- |
| 位置 | `~/.mir/project-memory/<basename>-<sha1(absPath).slice(0,8)>.md`，**绝不写进项目仓库**（隐私硬规则） |
| 路径校验 | `normalizeProjectPath()`：必须绝对路径、不得含 `..` 段（拒绝相对路径 / 目录穿越） |
| 独立预算 | 2000 字 / 15 条 / 单条 300 字（`PROJECT_MEMORY_BUDGET`，比全局核心记忆更紧）——**默认值见 15.18：已改为 3000 字 / 25 条 / 单条 350 字且可配置（`~/.mir-harness/config.json` 的 `memory.project`，0 = 不限，逐次使用热读）** |
| 存储实现 | 复用 `memory.ts` 的 `createMemoryStore()`（`src/main/assistant/projectMemory.ts`） |
| IPC | `assistant:project-memory-get` / `-save` / `-open-file`（入参统一 `{ path: 项目目录 }`），preload + `env.d.ts` 已暴露 |
| 工具 | `mir_remember` / `mir_recall` / `mir_forget` 增加 `scope: 'global' \\| 'project'` + `projectPath`（**不新增工具**）；缺省 `global`，`scope='project'` 缺 `projectPath` 时取渲染进程当前激活项目 |
| 注入 | `agent.ts` 的 `systemMessage` 只在**非主会话**分支调用 `buildProjectContext(cwd)`，其中第 5 段为「项目记忆 (Mirai project memory · <路径>)」；主会话不注入 |
| 弹窗 | 顶栏 `记忆 (N)` 打开 `components/center/MemoryEditorModal.vue`（与 Mirai 全局记忆弹窗同一个组件），支持快速追加 / 直接编辑 / Cmd-Ctrl+S 保存 / 打开文件 |
| 虚拟项目 | `mir-workspace` 的 `path` 是用户 home（见 `stores/projects.ts`），不是真实项目目录 → `shouldShowProjectMemory()` 返回 false，顶栏「记忆 (N)」按钮隐藏（否则会把项目记忆键到 home，与「在 home 下开真实项目」互相覆盖） |
| 标题常量 | 文件标题与弹窗空草稿快速追加的标题统一取 `src/shared/projectMemory.ts` 的 `PROJECT_MEMORY_HEADER` / `PROJECT_MEMORY_DOC_HEADER`（`# Mirai Project Memory`），避免主进程与渲染进程字面量漂移 |
| 计数刷新 | 顶栏「记忆 (N)」在挂载 / 切项目 / 一轮对话结束（`prompt-end` → `busy` true→false）/ 窗口重新 focus / 弹窗保存后重新拉取，模型本轮 `mir_remember(scope="project")` 后数字会即时更新 |
| scope 校验 | `resolveMemoryScope()` 严格校验：`scope` 只接受 `"global"` / `"project"`，其它值直接 `isError` 返回，绝不静默降级成全局记忆 |

自测：`npm run project-memory:selftest`（`scripts/project-memory-selftest.mjs`，P1 key 计算 / P2 不写进仓库 /
P3 预算读写遗忘 / P4 注入段 / P5 IPC + 工具 scope 分发 / P6 UI 结构与三分支决策），已接入 `npm run selftest` 链。

### 15.9 工作区会话侧栏（2026-11-11，v0.3.133）

用户需求：「工作区里的 mir harness 如果点击了会话按钮，不要下拉一个菜单出来，而是像 mirai 主会话一样展开一个左边的侧边栏。」

- **顶栏「会话 (N)」不再下拉浮层**：`WorkspaceChatToolbar.vue` 删除 `.ws-popover` / `<AcpSessionList>` / document 级
  mousedown+Esc 监听，按钮改为 `wsSidebar.toggle()`，高亮绑 `wsSidebar.state.open`，title 随开合切换
  （`acp.workspaceToolbar.sidebarShowTitle` / `sidebarHideTitle`，中英齐平）。
- **共用开关状态**：`composables/useWorkspaceSessionSidebar.ts` 模块级 reactive 单例，localStorage key
  `mir:workspace-session-sidebar-open`（默认展开，只有显式存过 `'false'` 才收起，与 Mirai 侧栏一致），
  `toggle()` / `setOpen()` / `openFor({ scope, projectPath })`（`scope: 'all' | 'project'`，`openFor` 自增 `requestId`，供组件重新对齐列表范围）。
- **侧栏骨架**：`AcpChatTab.vue` 的 `.acp-chat-body` 改为横向 flex（`aside.ws-session-sidebar` + `.ws-sidebar-splitter` +
  `div.acp-chat-main`，聊天列显式 `min-width: 0`），`MirPreviewDrawer` 仍挂在 `.acp-chat-body` 下横跨整个 body（与
  Mirai `RemotePanel.vue` 同构）；`MirPreviewDrawer`/侧栏均受 `showWorkspaceToolbar` 守卫（Mirai 内嵌实例不渲染）。
  侧栏 / 拖拽条骨架样式提到 `assets/main.css` 的 `.mir-session-sidebar` / `.mir-session-splitter`，与 Mirai 主页共用
  （border-right 1px `--border-subtle`、背景 `--bg-secondary`、拖拽条 6px 带 -3px 负 margin + hairline `::after`）。
- **宽度持久化**：`stores/layout.ts` 新增 `workspaceSessionSidebarWidth`（默认 268，`load()` 夹取 200–480，
  `doPersist()` 落盘，与 `remoteSidebarWidth` 同款）；拖拽走 `utils/dragShield` 的 `startDragShield({ cursor: 'col-resize' })`。
- **点选逻辑复用**：侧栏里 `@pick` 直接复用 `decideSessionPick()` 分支决策（`onSidebarPick`：切已有 tab / 空 tab
  就地恢复 / 就地改绑当前 tab（所有项目，除 `__remote__`，v0.3.139 起；⌘/Ctrl/Alt + 点击 强制新开）/ 守卫退回时新开 acp-chat tab，见 15.14 / 15.15）；侧栏**没有** Esc 关闭与点击外部关闭（多个未激活 acp-chat tab 仍在挂载，避免抢键）。
- **左栏「历史会话（N）」入口（已于 v0.3.135 删除，见 15.11）**：v0.3.133 曾把 `LeftPane.vue` 的历史入口改为导航 + 置开侧栏——按 `projectPath` 最长前缀
  解析项目，`activateView({ kind: 'project' })` 切过去，复用同项目已有
  `acp-chat` tab（没有就 `tabStore.addTab(projectId, 'acp-chat')` 建一个空 tab），再 `openFor({ scope: 'project', projectPath })`。
  Mirai 行右键菜单的「历史会话（N）」项已删除（见 15.10）；项目行这一项也已于 v0.3.135 删除。
- **已删除**：原来的「历史会话」全局浮层组件及其状态 composable（`App.vue` 的 import 与挂载同步清理），
  会话列表只在工作区会话侧栏里展示（左栏入口已于 v0.3.135 删除，见 15.11）。
- **自测**：`scripts/project-memory-selftest.mjs` P6 段（P6-10 / P6-19 / P6-20 / P6-23 / P6-33 改写 + P6-34～P6-41 新增）
  覆盖侧栏结构、`min-width:0`、工具栏接线、composable 行为（默认展开 / `'false'` 收起 / `openFor` 递增 requestId）、
  layout 宽度 clamp、左栏入口与文件删除后无残留引用。

### 15.10 删除会话筛选的「Mirai」档（assistant scope）（2026-11-12）

用户需求：会话侧边栏顶部「全部 / 当前项目 / Mirai」三段筛选去掉 **Mirai** 档。

- **调研结论**：`assistant` scope 只是 `stores/acp.ts` 里 `historyForScope()` 的一行前端 filter（`isAssistantGlobalSession`），
  无任何后端 / IPC / 索引 / 存储支撑；结果集是 `all`（全部）的**真子集**；而「Mirai 本体 vs 分支」的核心语义本就由
  `role` / `origin` 字段、未读口径（`acpUnreadStore.totalForMirai`）与 Mirai 页三分区（主会话 / 分支会话 / 任务会话）承担。
  因此**彻底删除 `assistant` scope 值**（而不是只隐藏 UI 选项，避免出现「列表其实被过滤，但两个筛选项都不高亮」的退化态）。
- **改动**：
  - `components/acp/AcpSessionList.vue`：`ScopeMode` 收窄为 `'all' | 'project'`，`scopeOptions` 只剩「全部」「当前项目」两项；
  - `composables/useWorkspaceSessionSidebar.ts`：`WorkspaceSessionSidebarScope` 同步收窄，`openFor({ scope, projectPath })` 签名随之收窄；
  - `stores/acp.ts`：`HistoryScopeMode` 收窄为 `'all' | 'project'`，删除 `historyForScope` 的 `assistant` 分支；
    随收窄而变成死代码的全局 `historyScope` / `setHistoryScope` / `scopedHistory` 一并清除（唯一消费者 `AcpAgentsPanel.vue` 改传 `scope-default="all"`，
    与原先「全局 `historyScope.mode` 恒为 `'all'`」行为一致）。`isGlobalAssistantWorkspace` / `isAssistantGlobalSession` / `historyCountForMirai` /
    `historyCountForProject` **保留**（仍被 `projectHistory` / `historyBelongsToProject` / `projectSessionsForAgent` 复用）；
  - `components/left/LeftPane.vue`：当时把历史面板入口收为单参数（删除 `assistant` 分支与 `ensureMirWorkspace()` 分支），
    Mirai 入口行右键菜单删除「历史会话（N）」项，保留「Mir 工作区」「打开 Mirai 页」与「全部已读」；
    项目行右键的「历史会话（N）」当时保留，**已于 v0.3.135 删除（见 15.11）**；
  - i18n：`zh-CN.json` / `en.json` 删除 `acp.historyFilter.assistant`；历史会话计数 key 当时保留，**已于 v0.3.135 删除（见 15.11）**。
- **为什么删掉 Mirai 行的「历史会话（N）」不是功能缺口**：Mirai 页 `RemotePanel.vue` 侧栏的 `displayedBranches` 已覆盖原 Mirai scope 的全部会话——
  主会话（顶栏主会话条 + `role === 'assistant-main'`）、助理工作区里的用户支线（`isAssistantGlobalWorkspace`）、任务会话
  （`taskSessionIds`，含 cwd 在真实项目目录的 worker）。唯一差别是「非默认 Agent 且 cwd 命中 `~/.mir/(assistant-workspace|workspaces/mir-*)`」的会话
  不在 Mirai 页侧栏（那里要求 `agentId === defaultAgentId`），但它们仍能在工作区会话侧栏的「全部」档里看到（`all` = 全量 history），无不可达数据。
- **自测**：`scripts/project-memory-selftest.mjs` P6-38 / P6-41 改写为两档签名 + 新增 P6-44～P6-50
  （i18n key 不存在、`scopeOptions` 只有两项、全仓源码无 scope 值 `'assistant'`、死代码清除、Mirai 口径未被误删、左栏菜单项、
  docs 措辞）；`scripts/acp-tab-restore-selftest.mjs` R6-4 同步改写。

### 15.11 左栏菜单精简 + Mir 工作区复用 Agent 标签（2026-11-13，v0.3.135）

**A. 左栏右键菜单删除两项 + 死代码 / i18n / 自测清理**

- `components/left/LeftPane.vue`：删除项目行右键菜单的「历史会话（N）」与「AI Agent 命令」两项（保留「新建 Agent 会话」「全部已读」「重命名」「固定/置顶」「上移/下移」「从列表移除」，虚拟项目行 / 浏览器行 / 网页行 / Mirai 行菜单不受影响）；同步删除随之成为死代码的历史面板入口函数、路径解析函数、命令弹窗状态 ref、work 区会话侧栏 import/实例与命令弹窗模板/import。
- 删除整个左栏命令启动器弹窗组件文件（全仓已无引用）。
- `stores/projects.ts`：删除 `Project` 上的命令列表字段、`AgentCommand` 接口、新增项目时的初始化与对应更新 action 及导出（其它 action 不变）。
- `components/center/TerminalTab.vue`：删除命令弹窗触发的全局启动事件监听、cleanup 与 handler 缓存代码。
- i18n（zh-CN / en 同步）：删除左栏这两项及命令弹窗整块文案 key；`i18n:check` 干净。
- **有意保留的公共 API**：`composables/useWorkspaceSessionSidebar.ts` 的 `openFor()`（连同其写入的 `state.scope` / `state.projectPath` / `state.requestId`）不是死代码——左栏历史会话入口删除后它已无生产调用方（全仓源码只剩 composable 自身与自测），由 `scripts/project-memory-selftest.mjs` P6-38 覆盖并断言其存在与行为，后续审计不得当死代码删除。
- 自测：`scripts/project-memory-selftest.mjs` P6-19 / P6-41 / P6-49 / P6-50 改写 + 新增反向守卫断言（左栏源码不含两项菜单与相关死代码、命令弹窗文件不存在、projects store 无命令字段/action、TerminalTab 无启动事件、i18n 两语言对应 key 为 undefined）；`scripts/acp-tab-restore-selftest.mjs` R6-4 改为 `historyMenuCount === 0` 并保留 `showMiraiMenu` 断言。

**B. Mir 工作区新建 Agent 会话复用已有 agent 标签（就地改绑）**

> ⚠️ **本节 B 的「新建也复用」已于 v0.3.138 回退**（v0.3.137 已发布，本次回退落在下一版；用户口径：只有手动点「新建 Agent」才新开标签，切换已有会话才复用当前标签），见 **§15.14**。下文保留为历史记录。

- 需求：在 Mir 工作区（`mir-workspace`）里新建 Agent 会话不再每次新开 `acp-chat` 标签，而是复用该工作区已有的 agent 标签。
- `stores/acp.ts`：
  - `createSession(agentId, cwd?, targetGroupId?, targetProjectId?, options?: { reuseTab?: boolean })`，`reuseTab` 默认 true；
  - 抽出 `resolveChatProject(sessionId, targetProjectId?)`（原 `openChatTab` 的项目解析逻辑，不改变 `openChatTab` 原有行为，含 sessionId 去重）；
  - 新增 `reuseMirWorkspaceChatTab(sessionId, targetGroupId?, targetProjectId?)`：仅当解析出的项目 `project.id === MIR_WORKSPACE_PROJECT_ID` 时生效；该工作区没有 `acp-chat` 标签返回 false 走原 `openChatTab` 新建；有则优先复用当前激活的 `acp-chat` 标签，否则取 `lastAccessedAt` 最大的一个，必要时 `focusPane`，随后 `tabStore.updateTab(project.id, target.id, { acpSessionId: sessionId, title: detail.agentName || detail.agentId })` 并 `setActiveTab`；返回 true 时 `createSession` 不再调 `openChatTab`；
  - `forkSession` 显式传 `{ reuseTab: false }`（分支会话必须保留源会话视图，不能抢 tab）；
  - 普通项目由 `project.id !== 'mir-workspace'` 严格收口，依旧「一会话一 tab」；
  - **与 `decideSessionPick` 无关**：`utils/sessionPick.ts` 的点选三分支与 `AcpChatTab.vue` 的 `onSidebarPick` 均未改动，上一版「点会话侧栏历史行」行为不回退。
- `components/center/AcpChatTab.vue`：
  - 空态 `startSession()` / 顶栏 `onToolbarNewSession()` 关闭空壳标签前增加守卫（`props.tab.acpSessionId !== detail.sessionId`），避免 `mir-workspace` 复用目标正是当前空标签时把自己关掉；
  - `sessionId` 的 watch 补 `createError.value = ''`，就地改绑或切换会话时复位上一个会话的错误态。
- 其余入口（TabBar 机器人按钮 / 空面板启动卡 / 工具栏「＋ 新会话」/ 会话头新建 / 空态 `startSession`）都走 `startQuickSession` / `createSession`，由 store 层统一覆盖。
- 自测：`scripts/project-memory-selftest.mjs` 新增源码守卫（`reuseMirWorkspaceChatTab`、`MIR_WORKSPACE_PROJECT_ID` 比较、`reuseTab` 参数、`forkSession` 传 `reuseTab: false`、`openChatTab` sessionId 去重仍在、`decideSessionPick` 未被改坏）；`scripts/acp-tab-restore-selftest.mjs` 新增 R7 行为自测（mir-workspace 第二次新建复用同一 tab、普通项目仍新开、fork 保持源 tab 并新开）。

**门禁清单（本版）**：`npm run typecheck` → `npm run i18n:check` → `npm run build` → `npm run selftest`（含 `project-memory:selftest` / `acp-tab-restore:selftest`）→ 残留 grep（两项菜单 key、命令弹窗文件/组件、命令 store action、终端启动事件全仓 0 残留，自测反向断言与文档删除说明除外）→ 变异自证（逐项改坏关键点确认自测 FAIL）。

### 15.12 acp-chats 会话正文存储 JSONL 化 + 尾部倒读（2026-11-14，v0.3.136）

设计稿：`docs/plans/acp-chats-jsonl-store.md`（本次一并入库留档）。范围：`src/main/acp/chatStore.ts`
（全部新代码写在这一个文件内，**不新增任何生产依赖、不新增相对 import、不改 IPC 契约、渲染器零改动**）。

**A. 文件格式**

- 路径：`<userData>/acp-chats/<sessionId>.jsonl`（旧格式 `<sessionId>.json` 读路径永久兼容）。
- **第 0 行 = 定宽 meta 行**：`{"$mir":"acp-chat","v":1,sessionId,agentId,agentName,title?,cwd?,
  createdAt,updatedAt,itemCount,sizeAtMeta,completeness,instanceId,instancePid,usage?,metrics?}`
  序列化后补空格（`0x20`）到固定宽度，末尾 `0x0A`。宽度不是常量而是「首个 `0x0A` 的位置」，
  写入侧取 2048 / 4096（装不下则放大到 4096；仍装不下退回精确宽度 = 每次整写，保底可用）。
  把它钉在固定字节宽度里，才能用**一次 pwrite** 原地更新元信息而不必重写 60MB 的 item 区。
  **写入侧收口**：`title` / `agentName` / `cwd` 等自由文本按 UTF-8 字节截断到 `META_TEXT_MAX_BYTES`
  = 1024B（末尾加 `…`，按 code point 截断、不劈代理对），正常路径下首行恒 ≤ 4096
  （`acp:rename-session` 对 title 长度没有任何上限，不收口就会撑爆定宽）。
  **读取侧不设固定硬上限**：定位首个 `0x0A` 走 `readFirstLineFromFd` / `readFirstLineFromHandle`
  （同步 / 异步同一套策略），从 4096 起步**倍增扩读**直到找到 `0x0A`，硬上限
  `META_READ_HARD_MAX_BYTES` = 1MB；`readMetaFromFd`（写入 / 校验 / 迁移 / 窗口读）与
  `searchJsonlFile`（搜索）**共用**它，不再出现写死的 `META_WIDTH_MAX + 1` / 64KB 读取窗口
  （旧实现首行超窗就会「静默读不出 / 静默搜不到 / 新建直接抛错」）。
- **之后每行一条 item**（`JSON.stringify(item)`，不额外包 wrapper）。切行一律按字节 `0x0A`：
  `JSON.stringify` 已把 `\n` / `\r` / `\t` / 控制字符转义，且 U+2028/U+2029 原样输出也不含 `0x0A`
  字节，所以**禁用** `split(/\r?\n|\u2028/)` 这类行分隔符正则（会切断 U+2028 内容）。
- `sizeAtMeta` = 写这份 meta 时文件的字节总长（水位锚点）；`completeness` = **整份快照**的
  `measureChatCompleteness` 折叠结果；`itemCount` = item 行数（读取方以实际可解析行数为准）。

**B. 写入三模式（`saveChatItems`）**

| 模式 | 触发 | 代价（55MB / 10,023 条基准） |
| --- | --- | --- |
| **Mode A 纯追加** | `H>0` 且窗口与磁盘尾部逐条一致（含「尾部只拉长最后一条」） | 读尾窗校验 + 追加 + 一次 meta pwrite ≈ 20ms |
| **Mode B1 尾部改写** | 重叠区有分歧（`delivery` 变化、tool 条 finalize、尾部被改写）→ `copyFile` 克隆 + `ftruncate` + 追加 + `rename` 原子发布 | ≈ 77–124ms（clonefile 命中则快，非 APFS 退化为顺序拷贝） |
| **Mode B2 整写** | 新建 / 首行损坏 / meta 变宽 / `preserveHeadCount=0`（整份覆盖语义）/ 抢占僵死写者 | ≈ 280ms（= 改造前整份落盘） |

- 写入顺序固定「**先 item 行、后 meta**」：崩在中间只留下 `size > sizeAtMeta`，下次写前 `repair`
  按实际内容回卷并重算 `itemCount` / `completeness`；反序会留下 `size < sizeAtMeta`（meta 声称有
  N 条而实际没有），是更危险的漂移方向，禁止。
- **不 fsync**（与改造前 `writeFileSync + renameSync` 一致）：acp-chats 是可从 Agent 回放重建的本地缓存，
  热路径不能付 10–50ms/次的 fsync。
- **跨实例并发防护**：无 `requestSingleInstanceLock`，所以用 `meta.instanceId` 记录写者归属 ——
  别人是活跃写者（`updatedAt` 60s 内）→ 本次保存**直接跳过**（渲染进程下次 flush 会重发）；
  静默 >60s → 抢占：Mode B2 原子重写并写入自己的 `instanceId`（等价于「最后写者赢」，安全）。
  **不引入锁文件**（陈旧锁 / 过期竞态的处理复杂度远大于收益）。

**C. 读取（`loadChatItemsWindow` 尾部倒读）**

- `tail` 窗口：读首行 meta（O(1) 拿 `total` / `completeness`）→ 从文件尾**反向**按 256KB 块扫到
  `tail + 1` 个 `0x0A` → 拼接切行 → 逐行 `JSON.parse`（**解析失败的行一律跳过，绝不抛错**）→
  `from = max(0, total - parsed.length)`。单条巨型 item（5MB base64）也能正确读：终止条件按换行数判，与行长度无关。
- `from` / `to` 区间（「加载更早消息」）：单趟 4MB 分块**正向**流式扫描，只缓冲/解析落在区间内的行；
  `clampIndex` 与 `to < from → to = from` 的既有 clamp 语义原样保留（与旧格式共用同一段收尾代码）。
- `loadChatItems`（全量，bridge / gateway / taskCoordinator 用）：`readFileSync` 拿 Buffer →
  `buf.indexOf(0x0A)` 原生扫描切行（比 `toString('utf8') + split('\n')` 快约 9%）→ 逐行解析；
  顺手做 `completeness` / `itemCount` **自愈**（水位一致时 pwrite 修正 meta）。
- `hasNonEmptyChatSnapshot`：只读前 8KB，`meta` 行之后「有没有非空白字节」为主判据
  （meta 因崩溃偏旧也不会误判空），拿不到就回退 `meta.itemCount > 0`；首行宽 >8KB（异常）退回整文件判定；
  损坏 meta → `false`。旧格式 `.json` 的 8KB 探测逻辑原样保留。
- 读路径遇到 `size !== sizeAtMeta`（崩溃残留）先就地 `repair` 再读，并把修正结果 pwrite 回去。

**D. 语义等价（`preserveHeadCount`）**

`keepEnd = H === 0 ? 0 : min(H, T)`，最终内容 = `disk[0..keepEnd) ++ W`：

| 边界 | 行为 | 与旧实现（`disk.slice(0,H) ++ W`） |
| --- | --- | --- |
| `H = 0` | Mode B2 整写，只留 `W` | 一致（旧代码不进 if 分支） |
| `0 < H < T` | Mode B1，保留磁盘 `[0,H)` 原字节 + 追加 `W` | 一致 |
| `H = T` | Mode A 纯追加，`disk[0,T) ++ W` | 一致 |
| `H > T` | `min(H,T) = T` → Mode A，`disk[0,T) ++ W` | 一致（**含「可能重复」这一既有行为**也一模一样） |

**E. 存储迁移（旧 `.json` → 新 `.jsonl`）**

- **读路径永不迁移**（两个格式都能读，`.jsonl` 优先；`.jsonl` 损坏时回退 `.json`，读与搜索口径一致）。
- **写路径惰性迁移**：`saveChatItems` 发现只有旧 `.json` 时，先按本次保存生成 `.jsonl` 并删旧；
  迁移失败则退回旧格式落盘（本次保存不丢数据），下次再试。
- **后台批量迁移**：`startChatStoreMigration()`（`src/main/index.ts` 在建窗口后触发，20s 延迟、单飞、
  `limitFiles=8` / `budgetMs=1500` / 最多 5 轮），**按文件大小升序**（先搬 p50 290KB 的小文件，
  68MB 主会话放最后），跳过 2 分钟内的热文件与 >96MB 的超限文件，文件之间 `await setImmediate` 让路；
  启动时顺手清理超过 1 天的孤儿 `*.jsonl.tmp` / `*.json.tmp`。
- **硬不变量（I4）**：旧 `.json` **只在**新 `.jsonl` `renameSync` 原子发布且**双重校验**
  （发布前 `verifyJsonlFile(tmp)` + 发布后 `verifyJsonlFile(jsonl)`：meta 可解析、`itemCount` 相等、
  `sizeAtMeta === 文件大小`、行数相等、末行可解析）通过后才 `rmSync`。任何异常分支都不删旧文件。
  中断幂等：`rename` 之后、删旧之前崩 → 两格式共存，读优先 `.jsonl`，下次 `migrateOne` 走「情况 1」校验后删旧。
  **「情况 1」幂等收尾的收口条件**（防止降级期间的新数据被删）：除 `meta.itemCount > 0 &&
  size === sizeAtMeta` 之外，还要求 `legacyLooksNewer()` 为假 —— 即旧 `.json` 的 `updatedAt` 不更新、
  且 items 条数不多于 `meta.itemCount`。否则（降级期间旧版本写过新内容）**不做幂等收尾**，改走正式迁移：
  以旧 `.json` 为准重写 `.jsonl`（先写 tmp → 校验 → `renameSync` 原子覆盖），旧 `.jsonl` 保留到 rename
  成功才被覆盖（不会出现「删了 `.json` 又没写出新 `.jsonl`」的空窗）。
- 逃生阀：`MIR_CHATS_KEEP_LEGACY=1` 保留旧 `.json`（一个版本周期）。

**F. 搜索适配（`searchChatItems` / `searchChatContentsMap`）**

- 文件列举：`listChatSessionFiles` 同时认 `.jsonl` 与 `.json`（`.jsonl`.endsWith(`.json`) 为 false，
  不会误捡），同一 sessionId 两格式共存时优先 `.jsonl`（避免同会话重复命中）。
- 结果字段（`agentId/agentName/title/updatedAt`）直接取自 meta（一次 2KB 读）；
- **预筛不变**：整文件 latin1 视图 + `buildPrefilter` 仍是超集判定（命中 = 「可能含有」，真值仍以解析后的正文为准）；
- **命中后不再整文件 `JSON.parse`**：≥4MB 的 `.jsonl` 走「**行对齐分块**预筛」——块边界对齐到行尾
  （不完整的行留作下一块前缀），只对预筛命中的块逐行解析 + 真值校验（`kind ∈ {user,agent}` 且
  `text.toLowerCase().includes(q)`），命中即按 `snippetOfSegments` 同一规则（前 30 后 50 + 省略号）造 snippet；
- ≥4MB 的 `.jsonl` **不再建 segments 索引**（改造前主会话每次命中要分配约 51MB 堆且永远进不了缓存），
  改为常驻「轻量索引」（只有 meta，`chars ≈ 0`）；小文件仍保留 segments 索引（重复搜索零 I/O，LRU 语义/断言不变）。
- 等价性：`snippetOfSegments` 返回「文件顺序中第一条 `kind ∈ {user,agent}` 且 `text` 命中」的片段，
  行扫描按 `0x0A` 正序推进、只对 user/agent 行做真值校验 → 首个命中即同一段文本 → snippet 逐字符一致
  （自测用「同一份 items 的 `.json` 与 `.jsonl` 孪生文件」逐查询对照，命中集合与 snippet 全等）。

**G. 实测（`node scripts/acp-chatstore-perf.mjs`，/tmp 沙箱 55MB / 10,023 条，Node v22，APFS）**

| 项 | legacy（v0.3.135） | JSONL | 门限 |
| --- | --- | --- | --- |
| 落盘（`preserveHeadCount=500`） | 282–316ms | **19.7–21.5ms**（Mode A 追加） | ≤80ms |
| 落盘（窗口 == 磁盘尾部，无改动） | 同上 | **15.7–18.5ms**（只 pwrite meta） | ≤80ms |
| 落盘（尾部分歧，Mode B1） | 同上 | **77–124ms** | ≤150ms |
| `loadChatItemsWindow(tail=500)` | 211–227ms | **17.7–19.9ms** | ≤80ms |
| `loadChatItemsWindow(from,to)` 500 条 | — | 12.6–29.2ms | ≤400ms |
| `loadChatItems`（全量） | 212–275ms | 208–235ms（持平） | ≤legacy+15% |
| 搜索 miss（全目录） | 24–30ms | 28–31ms（1.0–1.1x） | 仅记录（±25% 告警，不判失败） |
| 搜索 hit（55MB 主会话） | 212–250ms | **19–24ms**（不再整文件 parse / 不再分配 51MB） | ≤legacy |
| 单文件迁移（一次性） | — | 635–750ms | 记账 |

> 沙箱断言：脚本开头校验所有 `userData` 路径前缀都在 `/tmp` 沙箱内，**不读写用户真实 `acp-chats`**；
> 纯 node 进程（esbuild 打包 + stub `electron.app.getPath`），不启动 Electron、不抢焦点；跑完删沙箱。
> **legacy / jsonl / migration 三份数据集各自独立的 userData 目录 + 各自独立的 bundle 实例**
> （不再混装同一目录、也不再共享 `indexCache`）；搜索取样 `bestOf(5)`；`search miss` 门限只记录 +
> 超 legacy ±25% 告警，不进退出码（小目录扫描是 I/O 噪声主导，硬门限会随机抖动）。

**H. 自测**

- `scripts/acp-chatstore-selftest.mjs`：原 26 条 F6 断言（写旧格式 `.json`）**全部保留**当「旧格式读兼容」
  回归网，新增 **C1–C15**（格式往返 / 纯追加 / `preserveHeadCount` 四边界 / 半行恢复 C4 + 中间坏行 C4-b /
  迁移幂等与失败不删旧 C5-a…C5-f + C5-g（写 tmp 成功但校验不通过也不删旧 `.json`）+ C5-h（降级期间旧版
  写入的 `.json` 更新/更多条时不得被幂等收尾删掉）/ 尾部倒读与区间读 / completeness 自愈 / 水位漂移自愈 /
  多实例保护 / 4096 宽首行原地 pwrite C10 / 3000 条冒烟 C11 / 超长 title 四档 C12 / 读取侧无
  4097·64KB 硬上限 C13 / 写入侧按字节截断 C14 / 中间坏行下窗口 `total`·`from` 口径 C15）+ JSONL↔legacy 双格式搜索等价（同一份 items 两种格式，命中集合与 snippet
  逐字符相同）+ 超大 JSONL 跨 2MB 分块边界命中 + `deleteChatItems` 四路径清理 +
  `hasNonEmptyChatSnapshot` 的 6 个 JSONL 用例（**共 86 项全绿**）。
- `scripts/perf-quickwin-renderer-selftest.mjs`：新增 3 条（落盘是 `.jsonl` 且无旧 `.json` / 10 条 → 11 行 /
  `preserveHeadCount` 后仍 11 行），并把「用字符串 `.replace()` 重写 chatStore 的 3 个 import」
  改成 `--alias:electron=<stub>` 直接 bundle 源文件（旧写法对「新增相对 import」零容忍，
  `scripts/acp-selftest.mjs` 同步改，避免再加一处同款脆弱依赖）。
- `scripts/system-resources-selftest.mjs`：`acp-chats` 目录里补一个 `s3.jsonl`（1000B），
  断言 `[6000, 2]` → `[7000, 3]`（证明统计/清理对两种格式一视同仁）；静态 spec 仍为 **33 条**。
- `scripts/assistant-tasks-selftest.mjs`：`readAgentConversation` 增一份 `.jsonl` 孪生用例，
  断言与 legacy 结果完全一致（条数 / 截断标记 / `totalChars`）。
- `scripts/acp-tab-restore-selftest.mjs`：无断言改动（该脚本全程 API stub，不感知磁盘格式），仅注释措辞更新。
- 变异自证（在 `/tmp` 沙箱复刻源码并逐项改坏，**8/8 全部转红**）：M1 追加后不写 `sizeAtMeta` → C2 红
  （meta 在水位与文件大小不符）；M2 `keepEnd = min(H,T)` 改 `= H` → C3 的 `H>T` 边界红
  （注意 meta 必须在 `loadChatItems` 之前断言，否则全量读的自愈会把 `itemCount` 改回真值掩盖缺陷）；
  M3 completeness 只折叠窗口 → C2 / C8 红；M4 尾部倒读少读一个换行 → C6 的 tail 条数 +
  C2/C3/C4/C5-a/C5-e（尾读贯穿写入校验）红；M5 迁移先删旧 `.json` → C5-d（惰性迁移）+ C5-f
  （`migrateLegacyChatFile`）红；M6 搜索只认 `.json` → 双格式搜索等价 + 超大 JSONL 命中 + C11 红；
  M7 读路径对坏行 `throw` → C4 / C4-b 红；M8 用 `split(/\n|\u2028/)` 切行 → C1 红。
  返工轮补测（**5/5 全部转红**）：M19 `writeJsonlFull` 之后、`verifyJsonlFile` 之前 `rmSync(legacyJson)`
  → C5-g 红；M20 `searchJsonlFile` 恢复写死的 4097 读取窗口 → C12（四档 title 全部漏命中）+ C13 红；
  M21 `readMetaFromFd` 恢复 64KB 硬上限 → C13（首行 70KB / 200KB 读不出、搜不到）+ C12 红；
  M22 写入侧去掉 title 截断 → C14（首行 > 4096 / title > 1024B）+ C12 红；
  M23 「情况 1」恢复只校验 `itemCount` / `sizeAtMeta`、不比 `updatedAt` → C5-h 红。

**I. 已知限制**

- **降级风险（R2）**：迁移后降级到 0.3.135 及更早版本会看不到这些会话的本地正文（旧代码只读 `.json`）；
  Agent 侧 `session/load` 仍能回放，再升级即恢复。需要保留旧文件时设 `MIR_CHATS_KEEP_LEGACY=1`。
- **降级期间旧版本又写过新内容（R2-b）**：降级期间旧版本只会写 `.json`（例如 12 条新对话），而 `.jsonl`
  还停在迁移时的 10 条。**回升级前不要直接让迁移器跑**：`.jsonl` 已存在且水位自洽时，旧实现会走
  「情况 1 幂等收尾」把 `.json` 删掉（12 条新对话丢失）。现实现已收口（`legacyLooksNewer()` 比
  `updatedAt` / `itemCount`，更新或更多条就以 `.json` 为准走正式迁移重写 `.jsonl`，同样先 tmp 后校验再
  rename，自测 C5-h 固定）。**手动恢复办法**：先删掉该会话的 `.jsonl`，或设 `MIR_CHATS_KEEP_LEGACY=1`
  让迁移不删旧文件，再让迁移器把 `.json` 搬成 `.jsonl`。
- **中间坏行下两个读接口的 `total` 口径不一致**：`loadChatItems` 跳过无法解析的行并**重算**条数
  （且水位一致时把修正后的 `itemCount` / `completeness` pwrite 回 meta，属自愈）；
  `loadChatItemsWindow` 的 `total` / `from` 直接取自 `meta.itemCount`（O(1) 快路径，不扫全文件），
  因此同一份含中间坏行的文件上，窗口的 `total` 可能比全量读多几条。窗口自身首尾连续，
  `from = total - items.length` 仍成立（自测 C15 固定该行为）。
- 迁移期磁盘峰值 2×（单个大文件 55MB → 110MB，串行迁移、发布后立刻删旧）。
- meta 首行被 torn write（概率极低）时读路径判为「无快照」→ 回落 `session/load`，
  渲染进程下次保存会用完整 items 重建（不会把坏文件当有效数据）。
- 明确**不纳入**本次范围：`~/.mir-harness/sessions/<id>.json`（Agent 侧真相来源、写者与生命周期独立，
  需要单独评审；其 `JSON.stringify(session, null, 2)` 改紧凑 JSON 可省 20–30% 体积，留作独立小 PR）。
- 渲染进程的去抖/流式标脏/15s 安全阀参数未动（`SAVE_DEBOUNCE_MS=2000` 等）：
  主进程侧落盘从 ≈280–440ms 降到 ≈20ms 后，下调去抖属于**行为参数调整**，需单独跑
  `perf-quickwin-renderer:selftest` 与 `acp-tab-restore:selftest`，不在本次改动内。

### 15.13 文件引用严格解析：不跨项目兜底 + 置灰 + 不存在只提示（2026-11-16，feat/file-ref-strict-resolve）

**根因（用户原话：「点最后一行的 README.md 会跳到 mir 的 README.md，你这个降级兜底做的有点过头了，不存在的文件就提示不存在好了。或者改为灰色不能点也可以。」）**

1. 渲染侧 `utils/markdown.ts` 的 `applyFileRefs` 把形似文件名的 inline code / 散文裸路径都渲染成
   `<a class="md-file-ref">`，**不做存在性预检**（纯函数、无 IO、不读 store，这是模块级单例缓存不被项目状态污染的前提）。
2. 点击侧 `utils/markdownLink.ts` 的 `handleMarkdownLinkClick` → `.md-file-ref` 分支 → `openFileForPreview`。
3. 解析侧 `utils/openTarget.ts` 的 `resolveFileCandidates` 四级降级，其中级别 1 的基准目录顺序是
   「上下文绝对目录 → `remoteStore.currentCwd` → `activeProject` → 其余非虚拟项目」，级别 3 还会跨所有项目根做
   `searchFiles` 全树 basename 后缀匹配。**事故命中点**：Mirai 会话 cwd 是 `~/.mir/assistant-workspace`，
   那里没有 `README.md`，下一个候选 `activeProject.path` 正是 MIR 仓库根 → 直接命中 `mir/README.md`。
4. 全部未命中时仍用 `fallbackPath`（幽灵路径）去开预览幕布 / 项目标签 / 系统默认应用，
   于是 `applications.yaml`、`reports/02_x.pdf` 这类不存在的文件会打开「文件不存在」错误页。
5. 附带缺陷：显式 Markdown 链接 `[text](relative)` 不带 `md-file-ref` 类（`file_ref` 规则用 `linkDepth` 跳过），
   点击后 `preventDefault()` 但**无分支 → 静默 no-op**。

**改动文件**

- `src/renderer/src/utils/openTargetPaths.ts`：
  - 新增 `stripLeadingDotSegments`（剥前导 `./`，可连续多个）、`normalizeResolveTarget`
    （`splitLineSuffix` + `normalizeTargetPath` + 剥 `./`，**「是否裸文件名」判定与「相对路径拼接」共用同一口径**）；
  - 新增纯函数 `isBareFileName`（归一化后不含 `/`）与 `isSessionScopedPath`（裸文件名 **或** `../` 前缀）；
  - 新增 `ResolveScopeOptions` / `collectResolveBaseDirs` / `collectResolveSearchRoots`：
    **裸文件名**只拿「同消息上下文绝对目录 + `remoteCwd`」（`contextProjectRoots` 也不参与），
    **含 `/` 的相对路径**才拿上下文项目根 + `remoteCwd` + `activeProject`(非虚拟) + 其余非虚拟项目；
  - `resolveCandidatePaths` 改走 `collectResolveBaseDirs`，与生产实现共享同一份规则（不再有第二份口径）。
- `src/renderer/src/utils/openTarget.ts`：
  - `buildResolveScope(contextPaths)` 从 store 读纯数据（`contextDirs` 与 `contextProjectRoots` 分开）；
  - `resolveFileCandidates` 用 `collectResolveBaseDirs` / `collectResolveSearchRoots` 替换原内联实现，
    JSDoc 改写为新边界；`fallbackPath` 语义保留（仅错误态展示），但裸文件名的兜底基准改为会话 cwd；
  - 新增 `notifyFileNotFound(rawPath)`（`mir-notification` + `type: 'error'` + **`force: true`**，800ms 同路径去重）
    与 `resetNotFoundToastDedupe()`；
  - `openFileForPreview` / `openFileInProjectTab`：`candidates` 为空 → **不打开任何东西**，只 `notifyFileNotFound`；
    `openFileInProjectTab` 不再把不存在路径交给 `electronAPI.openPath`；
  - `revealInFinder` 未命中不再用幽灵 `fallbackPath`；`copyTargetPath` 未命中复制消息原文。
- `src/renderer/src/utils/markdownLink.ts`：
  - 新增 `handleMarkdownLinkHover` + `FILE_REF_MISSING_CLASS` + `invalidateFileRefExistsCache`：
    悬停异步预检（45s TTL 缓存 + in-flight 去重 + `mir-file-written` 失效），未命中 → 加
    `md-file-ref--missing` / `aria-disabled="true"` / title「文件不存在」；命中保持原样；
  - 点击已置灰锚点 → 只弹提示，不跑解析；
  - 新增显式 Markdown 相对链接分支（`normalizeLinkHref` 去 `#`/`?`、百分号解码、去 `./`），
    `http(s)` / `mailto:` / `tel:` / `javascript:` / `data:` / `#` 行为不变。
- `src/renderer/src/components/center/acp/ChatMessage.vue` / `ToolCallCard.vue`：模板挂 `@mouseover="handleMarkdownLinkHover"`，
  `:deep(a.md-file-ref--missing) code` 灰字去下划线（**不用 `pointer-events: none`**，点击仍要能弹提示）。
- `src/renderer/src/assets/main.css`：新增 `.md-file-ref--missing`（`--text-secondary` + `cursor: default` + 去下划线）。
- `src/renderer/src/i18n/locales/{zh-CN,en}.json`：`fileRef.notFound`（「文件不存在：{path}」/「File not found: {path}」）、
  `fileRef.missingTitle`（「文件不存在」/「File not found」）。
- `src/renderer/src/utils/markdown.ts`：**仅注释**同步新语义（实现零改动，保持纯函数无 IO）。
- `scripts/open-target-selftest.mjs`：断言 1 从「跨项目兜底到 mir/README.md」改写为「只含 `<cwd>/README.md`」，
  并新增裸文件名不拿 activeProject / 不拿 contextProjectRoots / 无 cwd 返回空 / 含 `/` 保留跨项目 /
  `isBareFileName` / `collectResolveBaseDirs` / `collectResolveSearchRoots` 断言（共 14 组）。
- `scripts/markdown-file-ref-selftest.mjs`：新增护栏 `` `README.md` `` / `` `README.md:3` `` / `` `docs/README.md` ``
  必须成链，`.workbuddy/` / `.workbuddy` / `.zip` 等不成链（69 条断言）。
- `scripts/file-ref-resolve-selftest.mjs`（**新增**）+ `package.json` 的 scripts 段（新增 `file-ref-resolve:selftest`
  并挂进 `selftest` 链；`version` 未动）：38 条断言，A1-A10 覆盖解析/点击/提示/置灰/缓存失效/访达/显式链接。
- `docs/acp-client.md`：§8.2 补 `.md-file-ref` 说明与新解析顺序；§12 补三条自测命令；本节。

**门禁（本版）**：`npm run typecheck`（exit 0）→ `npm run i18n:check`（exit 0，2 语言 / 2304 key）→
`npm run build`（exit 0）→ `npm run selftest`（exit 0，含 `markdown-ref:selftest` 69 条 / `open-target:selftest` 14 组 /
`file-ref-resolve:selftest` 38 条）→ 变异自证（12 个变异逐个被自测抓红）。

**返工（第 2 轮，独立只读验收后的修复）**

1. **阻塞缺陷 1：`./README.md` / `.\README.md` 仍会跳到 `mir/README.md`**
   - 根因：`isBareFileName` 只看 `normalizeTargetPath` 的结果是否含 `/`，而 `normalizeTargetPath`
     **不解 `./` 前缀** → `./README.md` 被判成「含目录的相对路径」，走完整跨项目降级（`activeProject`
     + 其余项目 + 跨项目 `searchFiles`），用户投诉从 `./` 这个写法原样复现。渲染侧 `` `./README.md` ``
     与散文 `./README.md` 都会成链；R4 的 `[x](./README.md)` 反而因 `normalizeLinkHref` 去掉了 `./` 是对的。
   - 修法：新增 `stripLeadingDotSegments` + `normalizeResolveTarget`（**判定与拼接共用**），
     `isBareFileName` / `collectResolveBaseDirs` / `collectResolveSearchRoots` / `resolveCandidatePaths`
     与 `openTarget.ts` 的 `resolveFileCandidates` / `openFileForPreview` / `openFileInProjectTab` /
     `revealInFinder` / `copyTargetPath` 全部改用 `normalizeResolveTarget`（顺带消掉 `<cwd>/./README.md`
     这种脏候选）。`markdownLink.ts` 的 `normalizeLinkHref` 也改用同一个 `stripLeadingDotSegments`。
   - 同类边界一并收口：`README.md:12` / `./README.md:12` / `.\README.md` / `././README.md` 均判为会话内路径；
     `../README.md` **不算**裸文件名（显式指明了父目录），但新增 `isSessionScopedPath` 把 `../` 前缀也收口到
     会话范围（`contextDirs` + `remoteCwd`）——否则 `<activeProject>/../README.md` 会跑到别的项目上层目录，
     等于换个写法复现同一投诉；普通项目会话 cwd = 项目根时 `../shared/acp.ts` 仍可解析（cwd 在会话范围内）。
     `src/main/foo.ts` / `docs/README.md` / `reports/02_x.pdf` 仍 `isBareFileName=false`（保留跨项目降级）。
   - 自测：`open-target-selftest.mjs` 新增 2c-2/2c-3/2c-4 与 `./README.md` 基准目录断言（14 → 17 组）；
     `file-ref-resolve-selftest.mjs` 新增 A11（`./README.md` 端到端：悬停置灰 + 点击不打开任何文件 +
     恰好 1 次 force toast + 已置灰再点短路）。
2. **百分号编码伪协议**：`%6aavascript:alert(1)` 的 scheme 检查原来只在 `decodeURIComponent` 之前，
   解码后仍会落进文件解析（白跑 `fs:exists(<cwd>/javascript:alert(1))` + 一条误导性「文件不存在」）。
   修法：`normalizeLinkHref` 解码后再用 `hasUrlScheme` 判一次，命中直接短路；`file-ref-resolve-selftest.mjs`
   新增 A12 断言（解码后伪协议 0 次 `fs:exists` / 0 打开 / 0 提示 + 普通相对路径仍照常解析的对照）。
3. **`MarkdownPreview.vue` 补 hover**：该组件的 markdown-it 实例（`html: true`）**没有**挂 `markdown.ts`
   的 `file_ref` 规则，普通文本不会产生 `md-file-ref`；但文档源码里直接写的 `<a class="md-file-ref">`
   会被 `html: true` 原样透传，故补挂 `@mouseover="handleMarkdownLinkHover"`（对非 `.md-file-ref` 锚点直接
   return，零副作用），与聊天侧行为一致。
4. **文档编号**：本节从 §15.12 改为 §15.13（`feat/chats-jsonl-store` 已占用 §15.12），自测脚本注释同步。

**门禁（第 2 轮）**：`npm run typecheck` 0 → `npm run i18n:check` 0（2 语言 / 2304 key）→ `npm run build` 0 →
`npm run selftest` 0（`markdown file-ref` 69 条 / `open-target` 17 组 / `file-ref-resolve` 67 条，含合流 v0.3.137 补的 A13 源码守卫）→
变异自证（新增「`isBareFileName` 不剥 `./`」「协议检查移回 decode 之前」两个变异均被自测抓红）。

**合流 v0.3.137 补强（验收非阻塞建议 1）**：三处 Markdown 渲染容器（`MarkdownPreview.vue` /
`ChatMessage.vue` / `ToolCallCard.vue`）的 `@mouseover="handleMarkdownLinkHover"` 模板接线原先没有任何
自测覆盖（实测删掉仍全绿）。新增 A13 源码守卫（读三个 `.vue` 的 `<template>` 段去 HTML 注释后断言接线，
并断言脚本侧引入），三处逐个变异删除均被抓红；`file-ref-resolve:selftest` 现为 **67 条**断言。

**已知既有失败**：`npm run acp:selftest` 有 1 项失败（`assistant-main never stores or inherits a title…`，
夹具拷贝 `history.ts` 到临时目录后 `./unread` 相对导入解析不到）。已在 `main` 基线副本上复现同一失败，非本次引入。

### 15.14 切换已有会话复用当前 agent 标签（就地改绑）（2026-11-17，v0.3.138 / feat/chat-tab-reuse-switch）

用户原话：「没有复用标签啊，还是点击会话会出一个新的标签页。需要切换会话的时候还是同一个标签页。除非用户手动点击了新建 agent」。

口径：**切换已有会话 = 复用当前 agent 标签（就地改绑）；只有用户手动点「新建 Agent」才新开标签**。
v0.3.135（§15.11 B）改的是「新建会话」链路（`createSession` → `reuseMirWorkspaceChatTab`），
而「点侧栏会话条目」根本不经过 `createSession`，所以用户看到的仍是「点一条会话 → 多一个标签」。本版把两条链路对齐：

- **A. 新建一律新开标签（回退 v0.3.135 的复用）**
  - `stores/acp.ts`：`createSession(agentId, cwd?, targetGroupId?, targetProjectId?)` 删除 `options.reuseTab` 参数，
    直接 `await openChatTab(detail.sessionId, targetGroupId, targetProjectId)`；删除 `reuseMirWorkspaceChatTab()`
    与随之不再使用的 `MIR_WORKSPACE_PROJECT_ID` 导入；`forkSession` 不再传 `{ reuseTab: false }`。
  - 三个新建入口显式透传 `targetProjectId`（避免 `resolveChatProject` 按 cwd 猜错项目，把标签开到别的项目）：
    `AcpChatTab.startSession` / `AcpChatTab.onToolbarNewSession`（→ `startQuickSession`）/
    `SessionHeader.newSession`（新增可选 `projectId` prop，由 `AcpChatTab` 传 `props.tab.projectId`）。
- **B. 切换已有会话 = 就地改绑当前标签（v0.3.138 当时限定 `mir-workspace`；v0.3.139 已放宽到所有项目，除 `__remote__`，见 15.15）**
  - `utils/sessionPick.ts`：新增 `shouldReuseChatTab(projectId)`（v0.3.138 时仅 `MIR_WORKSPACE_PROJECT_ID` 为真，从纯模块
    `stores/tabEviction.ts` 导入，不引入 Vue/Pinia 依赖；**v0.3.139 改为 `projectId !== '__remote__'` 字面量比较，
    所有项目（除 `__remote__`）都为真**）；`decideSessionPick` 入参新增可选 `reuseCurrentTab`，
    分支 ③ 变为 `hasSession → reuseCurrentTab ? 'rebind-here' : 'open-new-tab'`；`reuseCurrentTab` 缺省 false
    → 走 `open-new-tab`（现作为权限守卫退回与 ⌘/Ctrl/Alt + 点击逃生舱的通道）；
    分支 ①（`activate`，该会话已在某 tab 打开就切过去）优先级保持最高。
  - `AcpChatTab.onSidebarPick`：抽出 `openIntoCurrentTab(entry)` 承载 ② `restore-here` 与 ③' `rebind-here`：
    1. **守卫**：当前 tab 绑定的会话 `pendingPermissions.length > 0` 时不改绑（否则权限卡片随旧会话一起从界面上消失，
       旧会话静默卡死）→ 返回 false，退回「新开一个 acp-chat tab」，旧会话及其权限卡片留在原 tab；
    2. `tabStore.updateTab(props.tab.projectId, props.tab.id, { acpSessionId: entry.sessionId, title: entry.title || entry.agentId })`
       （**改绑目标固定为点击发生所在的当前 tab `props.tab`**，不取「激活的 / lastAccessedAt 最大的」标签）；
    3. **存活判定（与 `restoreTabSession` 共用 `utils/acpSessionLiveness.ts`）**：目标会话仍存活
       （`acpStore.sessions[entry.sessionId]` 存在且 `status` 不属于 `loading` / `closed`，即 `planChatRebind(...) === 'rebind-only'`）
       → 只 `setActiveTab` 并返回，**不重发 `session/load`**（主进程 `loadSession` 会覆盖原 runtime，可能打断仍在跑的那一轮；
       对 `capabilities.loadSession === false` 的 Agent 还会直接抛错，把活会话退化成只读本地快照）；否则
    4. `acpStore.loadSession(entry.agentId, entry.sessionId, entry.cwd, { projectId: props.tab.projectId })`，
       失败回落 `openLocalHistory` 只读浏览（与 ② 分支一致）。
  - `components/center/acp/ChatComposer.vue`：`watch(() => props.sessionId)` 补清空 `text` / `images` 与 mention 弹层状态
    （改绑后 A 会话打了一半的字、附图不会带到 B 会话）。
- **C. `loadSession` 并发去重 + 存活判定共用一处**：`stores/acp.ts` 新增 `loadInFlight: Map<string, Promise<AcpSessionDetail>>`，
  同一 `sessionId` 的并发 `loadSession` 共享同一个 Promise（原实现里「改绑触发 `tabVisible` watch →
  `restoreTabSession` → `loadSession`」与 `onSidebarPick` 自己调的 `loadSession` 会并发向主进程发两次
  `session/load`，历史被重复回放）；新增纯模块 `utils/acpSessionLiveness.ts`（`isAcpSessionStatusAlive` /
  `isAcpSessionAlive` / `planChatRebind`），`restoreTabSession` 与 `openIntoCurrentTab` 共用同一份「会话是否存活」口径，
  避免两处判定分叉。
- **D. 文档与自测**
  - `docs/acp-client.md`：§8.2 工具栏表 + 分支决策列表、§15.9 点选逻辑、§15.11 B 加回退提示，新增本节。
  - `scripts/acp-tab-restore-selftest.mjs`：R7 反转为「mir-workspace 新建也新开标签」；新增 R8（v0.3.138 时 25 条，
    v0.3.139 增至 29 条，见 15.15）：纯函数 6 条（`shouldReuseChatTab` / `rebind-here` / 缺省 `open-new-tab` / `restore-here` / `activate` 优先 /
    `planChatRebind` 各状态）、源码守卫 9 条（`onSidebarPick` 接线、`updateTab` 先于 `loadSession`、`pendingPermissions` 守卫、
    改绑固定当前 tab、`createSession` 不再复用、`loadInFlight`、`ChatComposer` 清草稿、`rebind-only` 分支只 `setActiveTab`、
    `restoreTabSession` 复用共用存活判定）、行为对照 10 条（`mir-workspace` 改绑标签数不变、不改绑直接 `loadSession` 仍新开（反事实）、
    改绑后标签数不变的通用口径（v0.3.139 起普通项目与 `mir-workspace` 同口径）、fork 新开、并发 `loadSession` 只发一次 `session/load`、
    改绑到存活会话 `loadSession` 增量 0、`closed` / `loading` / 未知会话仍各调 1 次 `loadSession`）。
  - `scripts/project-memory-selftest.mjs`：P6-50（docs 口径）/ P6-52（新建不再复用）/ P6-53（切换会话 → `rebind-here`）/
    P6-54（`onSidebarPick` 改绑接线 + 守卫 + 顺序）/ P6-55（fork 不带 `reuseTab` + ChatComposer 清草稿）改写。

**已知限制**：改绑只作用于「点击发生所在的那个 tab」（所有项目，除 `__remote__`）；若同一工作区已经存在多个 `acp-chat` 标签
（例如历史上手动新建过多条），它们互不影响——点某条会话时，若该会话已在某个标签打开，仍按分支 ① 切过去。

### 15.15 就地改绑放宽到所有项目（除 `__remote__`）+ 修饰键逃生舱（v0.3.139）

**用户反馈**：「在 002 工作区的会话切换，还是有两个标签」；用户口径本来就是通用的——「需要切换会话的时候还是同一个标签页。
除非用户手动点击了新建 agent」（**不限定项目**）。

- **根因**：`utils/sessionPick.ts` 的 `shouldReuseChatTab(projectId)` 硬编码 `projectId === MIR_WORKSPACE_PROJECT_ID`，
  只有 `mir-workspace` 复用标签；普通项目（002）落进 `decideSessionPick` 分支 ③ 的 `open-new-tab` → 新开 `acp-chat` 标签。
  v0.3.135 / v0.3.138 把它限定在 `mir-workspace` 是当时的 **blast radius 保守决定**（先只动 Mirai 工作区），不是产品语义。
- **改动 A（放宽）**：`shouldReuseChatTab(projectId)` 改为 `return projectId !== '__remote__'`，**所有项目都就地改绑**；
  用字面量 `'__remote__'` 而**不** import `stores/remote`（会引入 Pinia/Vue，破坏 `sessionPick.ts` 作为纯模块能被
  esbuild 单独 bundle 进 Node 自测的特性）。`reuseCurrentTab` 参数与 `decideSessionPick` 三分支结构**不动**，缺省仍为 `false`
  （作为权限守卫退回与逃生舱的通道）。
- **改动 B（逃生舱，成本最低，不做右键菜单）**：`AcpSessionList.vue` 侧栏行 `@click` 把原生事件透传出来
  （`emit('pick', entry, $event)`，emit 签名第二个参数可选，归档/遗忘按钮的 `@click.stop` 不变）；
  `AcpChatTab.onSidebarPick(entry, ev?)` 识别 `⌘/Ctrl/Alt + 点击` → 把 `rebind-here` 降级为 `open-new-tab`（强制新开标签），
  普通点击行为不变（就地改绑）。
- **所有「新建」入口语义不变**：顶栏＋新会话 / TabBar 机器人 / 左栏机器人 / 会话头新建 / fork 仍新开标签
  （走 `createSession` → `openChatTab`，与 `shouldReuseChatTab` 无关）。
- **自测断言反转清单**（`scripts/acp-tab-restore-selftest.mjs` R8 / `scripts/project-memory-selftest.mjs` P6）：
  - R8-1 `shouldReuseChatTab('p2')` 由 `false` 反转为 `true`，并补 `'__remote__'` 为 `false`、随机 projectId 为 `true`；
  - R8-3 措辞改为「缺省 / false → 仍 `open-new-tab`（守卫退回 / 逃生舱通道）」；
  - R8-18 原「普通项目新开标签」断言改写为「复刻组件改绑流程：p2 标签数不变」，并保留 R8-18b 一条 store 层 `loadSession` 直调
    仍新开标签的反事实对照；
  - 新增 R8-6b / R8-6c / R8-6d：`AcpSessionList` 透传 `$event`、`onSidebarPick` 识别 ⌘/Ctrl/Alt 并把 `rebind-here` 降级、
    逃生舱纯函数路径（`reuseCurrentTab: false` → `open-new-tab`）；
  - P6-15 / P6-16 标题改写 + 新增 P6-15b（`reuseCurrentTab: true` → `rebind-here`）；P6-53 反转 `shouldReuseChatTab('p2') === true`
    且 `decideSessionPick({ currentProjectId: 'p2', hasSession: true, reuseCurrentTab: true })` → `rebind-here`；
  - P6-36 / P6-54 的 `onSidebarPick` 签名守卫同步为 `(entry: AcpHistoryEntry, ev?: MouseEvent)`，
    `reuseCurrentTab: shouldReuseChatTab(props.tab.projectId)` 接线守卫保留；
  - 变异自证：把 `shouldReuseChatTab` 改回 `projectId === MIR_WORKSPACE_PROJECT_ID` 时 R8-1 / P6-53 必须 FAIL。
- **文档**：§8.2 工具栏表与分支决策列表、§15.9 点选逻辑、§15.14 B / D / 已知限制的旧口径（「仅 `mir-workspace` 复用」）
  全部改为「所有项目（除 `__remote__`）」；§15.11 B 是历史段（已有回退抬头）保留不动。
- **已知限制（本次明确不做）**：
  1. 改绑**不守卫** `promptInFlight`：当前 tab 正在流式跑一轮时点选另一会话仍会就地改绑（只守卫 `pendingPermissions`）；
  2. 跨项目会话在侧栏「全部」档下点选时，会改绑**进当前项目标签**（标签的 `projectId` 不变，只是 `acpSessionId` 指到别的项目的会话）；
  3. `reopenAcpChatTab` / `duplicateTab` 的既存小问题不在本次范围。

### 15.16 成本与用量看板（feat/usage-dashboard，v0.3.139 基线）

**目标**：统计每个 ACP 会话 / 每个 Mirai 任务 / 每个 Agent / 每个模型的 token 消耗与耗时，
提供可读看板（总量、排行、时间趋势），数据跨重启保留，且不影响会话与调度链路性能。

#### 采集点（主进程侧，`src/main/acp/usageLedger.ts`）

**为什么不复用 `tokenStats.ts`**：`src/main/acp/tokenStats.ts` 只在
`sessionManager.startRun()` 里消费 `response.usage`（`sessionManager.ts:1351-1361`）且要求
input/output 非零；更关键的是 `AcpSessionMetrics` 的落盘由**渲染进程**的
`performSaveChat()` 驱动（`stores/acp.ts:952`）→ 渲染进程没打开过的后台会话 / Worker 会话统计不到。
新模块改挂 `addAcpEventListener()`（`src/main/acp/events.ts:18`），在主进程侧独立采集。

订阅的事件（全部是主进程侧低频事件）：

| 事件 | 用途 |
| --- | --- |
| `prompt-start` | 记本轮起始时间戳 + `taskId`（用于推导 `durationMs`） |
| `session-update` 的 `tool_call` / `tool_call_update` | 累计本轮 `toolCount` / `toolDurationMs`（按 `toolCallId` 配对起止）；**其余 `sessionUpdate` 立刻 return**（`agent_message_chunk` 每个 chunk 一条，绝不解析） |
| `session-update` 的 `usage_update` | 累计本轮 `_meta.turn*` 字段（`turnUncachedInputTokens` / `turnCacheReadTokens` / `turnCacheWriteTokens` / `turnThinkingTokens` / `turnTextOrToolTokens`），给「只报 usage_update、不在 `PromptResponse.usage` 里报」的 Agent 兜底。**只改内存暂存态，绝不写盘**（每次 LLM step 都会发） |
| `prompt-end` | 唯一触发「组装记录 + 落盘」的事件 |

顺带补齐的缺口：`prompt-end` 在 **Agent 进程异常退出**路径（`sessionManager.ts` 的
`handleAgentExit`）此前只有 `error` 没有 `durationMs`，现在用 `session.startedAt` 补上
（只加字段，不改任何既有语义）。异常/取消路径的 `prompt-end` 现在也会记一条
（`usageSource: 'none'`，只有轮次与耗时，**不伪造 token**）。

#### 记录格式（`<userData>/acp-usage-ledger.json`）

```jsonc
{ "v": 1, "records": [ /* UsageTurnRecord[] */ ] }
```

`UsageTurnRecord`（`src/shared/usage.ts`）：

| 字段 | 说明 |
| --- | --- |
| `v` | 格式版本（1） |
| `id` | 记录唯一 id（`t-<at>-<sessionId>-<turnIndex>`；legacy 回填为 `legacy-<date>-<agent>-<model>-<session>`）。多实例归并按它去重 |
| `at` / `date` | 轮次结束时间戳（ms）/ 本地日期键 `YYYY-MM-DD`（由 `at` 推导，不信任入参） |
| `sessionId` / `agentId` / `agentName?` / `modelId?` | 会话与 Agent 标识（`agentId` 缺失落 `unknown`） |
| `taskId?` | `prompt-end.taskId` → `prompt-start.taskId` → 任务账本按 `executorSessionId` 反查（`resolveUsageTaskBySession`，`taskCoordinator.ts`） |
| `cwd?` / `role?` / `origin?` | 来自会话元信息（`getSessionDetail` → `getHistory` 兜底） |
| `turns` | 轮次数（正常记录恒 1；legacy 回填是历史聚合值） |
| `inputTokens` / `outputTokens` / `totalTokens` | token 用量（`totalTokens` 读侧重算） |
| `cacheReadTokens?` / `cacheWriteTokens?` / `thinkingTokens?` | 有则记 |
| `toolCount?` / `toolDurationMs?` | 本轮工具调用数与累计工具耗时 |
| `durationMs` | 本轮耗时 |
| `turnIndex?` | 会话内轮次序号（1 起，仅内存推导） |
| `stopReason?` / `error?` | `error` **只存布尔**，不存错误正文 |
| `usageSource` | `response` / `usage_update` / `none` / `legacy`（token 口径来源）。`usage_update` 口径下 output 优先取 `_meta.turnTextOrToolTokens + turnThinkingTokens`，缺 `turnTextOrToolTokens` 时回落 `totalOutputTokens - thinkingTokens`（负数归零） |
| `cost?` | **预留**：`{ amount, currency } \| null`。当前上游恒为 null（见下「成本缺失说明」） |

**隐私**：落盘前一律经 `normalizeUsageRecord()` **白名单式重建**（只挑上表字段），
任何额外字段（`text` / `prompt` / `apiKey` / `apiBase` / `rawInput` / `firstPrompt` /
`desktopPromptPreview`）都会被丢弃；`usageLedger.ts` 连读都不读 `desktopPromptPreview` /
`wakeDetail`。与 `src/main/remote/remoteLogger.ts` 的脱敏约定一致。
**会话标题不落盘**（可能由首条 prompt 截断而来）：查询时由 `acp/index.ts` 注入的
`sessionLabelResolver` 现查（`getSessionDetail().title` → `getHistory().title`）。

#### 持久化 / 性能 / 并发

- 写入**去抖 1.5s**（`SAVE_DEBOUNCE_MS`）+ **tmp + rename 原子替换**（沿用
  `tokenStats.writeRecordsNow` 范式），紧凑 JSON（无 pretty-print）。
- **多实例**：落盘前 `stat` 指纹比对（`mtimeMs` + `size`）；若被另一个实例改过，先读盘按
  `id` 取并集归并（`mergeUsageRecords`）再写 —— append-only 语义下同 id 记录内容一致，
  并集不会重复计数，比旧的「逐字段取大值」更稳。
- **保留策略（关键改进）**：旧 `tokenStats.ts` 用 `MAX_RECORDS=2000` + `slice(-MAX_RECORDS)`
  静默裁掉历史。新账本改为 `pruneUsageRecords()`：① 按天过期（`USAGE_RETENTION_DAYS = 90`）；
  ② 条数兜底 `USAGE_MAX_RECORDS = 5000`，超限时按 `at` 升序裁掉**最旧**的（绝不裁最新的）。
- **退出刷盘**：`flushUsageLedger()` + `disposeUsageLedger()` 挂在 `shutdownAcp()`
  （`src/main/acp/index.ts`，由 `before-quit` 调用），与 `flushTokenStats()` / `flushUnread()` 同处。
- **legacy 回填**：首次 `initUsageLedger()` 把旧 `acp-token-stats.json` 的聚合记录转成
  `usageSource: 'legacy'` 记录（id 由内容确定性派生 → 幂等，反复调用不重复计数）。
  回填标记 `legacyBackfilledAt` **落盘在账本文件里**（不是只存进程内）：`clearUsageLedger()`
  会同时打标并落盘，因此「清空 → 重启 → 不再回流」；未清空场景下重复回填也因标记 + 确定性 id
  双重保护而不重复计数（对应自测 U10-1 / U10-2 / U10-3）。
- **资源管理登记**：`src/shared/resources.ts` 新增 `acpUsageLedger` spec
  （`<userData>/acp-usage-ledger.json`，`ownership: 'userData'`，**不带 `clean`**），
  并把 `acp-usage-ledger.json` 加进 `CLEAN_PROTECTED_SUFFIXES`（硬禁清理）。

#### 聚合口径（`src/shared/usage.ts` 的 `foldUsageRecords()`，纯函数）

四个维度 + 按天趋势，全部来自同一份记录、同一处折叠（主进程调用，渲染侧不做二次折叠）：

- `totals`：时间窗内所有记录累加（`turns / inputTokens / outputTokens / cache* / thinking / durationMs / toolCount / toolDurationMs`）。
- `byDay`：覆盖时间窗内**每一天**（升序、零填充），**逐日求和恒等于 `totals`**（守恒断言见自测 U5-2）。
- `bySession` / `byAgent` / `byModel`：覆盖时间窗内全部记录（模型缺失归 `unknown`），
  行集合未截断时求和恒等于 `totals`（U5-3）；排序 = token 降序 → turns → durationMs → key。
- `byTask`：**只含带 `taskId` 的记录**（未绑定任务的轮次不进任务维度，故其和 ≤ `totals`，U5-4）。
- `share`：每行 token 占时间窗总量的比例。
- `unreportedAgents`：时间窗内出现过、但从未上报 token 的 Agent id（UI 显式提示）。
- `focus`（`UsageDashboardQuery.focus`）：**过滤语义** —— 只保留命中该维度 key 的记录，因此
  `totals` / `byDay` / 四个维度排行**全部**按过滤后的记录集折叠（排行也会跟着变）。
  需要「完整排行 + 聚焦明细」并存时发两次查询：不带 `focus` 的一次给排行 / 侧栏，
  带 `focus` 的一次只喂详情面板（渲染侧 `stores/usage.ts` 的 `summary` 与 `focusSummary` 即此分工）。
  渲染侧 `refresh()` 用 **pending 意图合并**：已有请求在飞时再触发刷新只置 `pending` 标记，
  在飞那轮收尾后 `do/while` 补跑一轮，因此「聚焦在飞时改点另一行 / 在飞时切时间窗 /
  在飞时取消聚焦」的最终状态必然等于用户最后一次意图（`focus` / `days` / `summary` /
  `focusSummary` 全部对齐），过期结果不写脏（自测 U11-1/2/3）。
  自测健壮性：U11 的放行循环有迭代上界（`MAX_DRAIN_ITERS=20`）与查询次数上界（`MAX_CALLS=8`），
  补查不收敛时给可读 FAIL 而不是挂死（脚本另有 120s 硬超时看门狗）；时序推进统一用宏任务
  `tick()`（`setTimeout(0)`），不依赖打包器内部 await 层数；U11-3 钉住 `currentFocusKey` 过期
  校验分支（放行过期 focus 结果后 `focusSummary` 必须仍为 null）。

#### 成本缺失说明（本期明确不做价目表）

ACP 的 `PromptResponse.usage`（`@agentclientprotocol/sdk@0.21.1`，`types.gen.d.ts:3418`）
只有 token；`UsageUpdate.cost`（`:5137`）是 `@experimental`，而 MIR 内置 Harness 把模型价目
写死为 0（`src/agent/piEngine.ts:714`，且 `HarnessModelConfig`（`src/shared/harness.ts:33-48`）
没有价格字段）→ **上游当前恒不报成本**。

处理方式：记录里保留 `cost` 字段位并原样透传（有就记）；`foldUsageRecords` 给出
`costAvailable` / `costTotal`（只有所有带 cost 的记录币种一致时才给出合计）；
看板在 `costTotal === null` 时明确显示「成本暂不可用（Agent 未上报 cost）」，**绝不编造估算金额**。
要真正算出成本，需另开子需求：给 `HarnessModelConfig` 加 `price{input,output,cacheRead,cacheWrite}`
并在 `piEngine` 接 `calculateCost()`（`node_modules/@earendil-works/pi-ai/dist/models.d.ts:277` 已有）。

#### IPC（沿用 `<域>:<动作>`）

| preload | channel | 说明 |
| --- | --- | --- |
| `acpUsageDashboard(query?)` | `acp:usage-dashboard` | 只读视图，返回 `UsageDashboardSummary`。入参经 `sanitizeUsageQuery()` 白名单归一（`days` 1–365、`topN` 1–500、`focus.dimension` 枚举 + `key` 截断 200 字符） |
| `acpUsageClear()` | `acp:usage-clear` | 唯一写通道：清空本地账本（立即落盘、不做外部归并） |

老通道 `acp:get-token-stats` / `acp:clear-token-stats` **保持不变**（`tokenStats.ts` 一行未改），
`getTokenStatsSummary()` 的返回结构也未变。

#### 界面

- 设置页 `ai.usage`：`src/renderer/src/components/TokenStatsSection.vue` 变为薄壳，
  委托给新的 `src/renderer/src/components/UsageDashboard.vue`（文件名与路径保留，
  `settings/modules/legacy.ts` 与 `settings/registry.ts` 的 `id: 'ai.usage'` 搜索锚点都不用改）。
- **入口唯一**：成本与用量看板只在设置页 `ai.usage` 渲染（`TokenStatsSection.vue` 薄壳 →
  `UsageDashboard.vue`）。Mirai 面板侧栏的「成本与用量」subtab 与中间详情容器已整体移除，
  `sectionTab` 联合类型收窄回 `'branches' | 'tasks' | 'schedules'`（老用户 localStorage 里
  残留的 `'usage'` / `'dag'` 不命中白名单，自动回落 `'branches'`）。
  设置侧栏把该页从「AI 与引擎」组挪到「系统与数据」组（`SettingsShell.vue` 的 NavItem、
  `settings/registry.ts` 与 `settings/modules/{index,legacy}.ts` 三处 `groupKey` 同步为
  `settingsV2.groups.system`），命名与侧栏 Tab 对齐为「成本与用量」；深链
  `resolveSettingsRoute('usage' | 'token-stats') → 'ai.usage'` 保持有效。
- 趋势：**手写 SVG 柱状图**（`UsageTrend.vue` + 纯函数几何 `utils/usageTrend.ts`），
  **不引任何图表库**（`package.json` 依赖零新增）。
- 风格遵循用户偏好：纯文字轻量（无胶囊 / 无圆角徽章堆叠 / 无重边框 / 无阴影）、
  列表紧凑、维度与时间窗切换都是下划线纯文字 tab。

#### 已知限制

1. **成本不可用**：见上；看板只显示「暂不可用」。
2. **只报 `usage_update` 的 Agent**：`_meta.turn*` 是「本轮累计值」而非增量，
   若同一轮内 `usage_update` 多次到达，以最后一次为准（覆盖而非累加）。output 在缺
   `turnTextOrToolTokens` 时回落 `totalOutputTokens - thinkingTokens`（负数归零）。
   若 Agent 两者都不报，记录 `usageSource: 'none'`，只统计轮次与耗时。
3. **`turnIndex` 不跨重启连续**：会话内轮次序号只在内存里推导（重启后从 1 重新计）。
4. **legacy 回填只有「日」粒度**：旧 `acp-token-stats.json` 是 (date, agent, model, session) 聚合，
   回填记录的 `at` 取当日**本地正午**（避免时区把 date 推到前一天），故 legacy 记录在按天趋势里
   落在当天，但没有真实时刻分布。
5. **`byTask` 需要 `taskId`**：未绑定任务的轮次（自由对话、主会话闲聊）只进会话/Agent/模型维度。
   `executorSessionId` 反查先查活跃任务、再查归档任务；两者都没有时该轮次不进任务维度。
6. **跨实例不做「增量合并」**：append-only + 按 id 取并集，两个实例同时写同一文件时由
   tmp+rename 的最后写入者决定文件内容（但落盘前的指纹归并会先把对方记录读进来，故不会丢）。
7. **不记录工具名 / 工具参数**：只有 `toolCount` / `toolDurationMs`（隐私红线）。
8. **自测健壮性**：`usage-dashboard:selftest` 的 U8-6 原先把 `package.json` 的 version
   硬编码成开发期基线（`eq(pkg.version, '0.3.139', '本次任务禁止改 version')`），
   这会在每次正常发版升版时必然变红、与发版流程互斥；已改为只守「脚本已注册 +
   已接入 `selftest` 聚合链 + version 是合法 semver」三件事。

### 15.17 跨会话长期知识库界面（feat/memory-knowledge-base）

**需求**：为 Mirai 的长期记忆增加可视化界面 —— 查看、搜索、编辑、删除 `~/.mir/assistant-memory.md`（全局核心记忆）、
`~/.mir/assistant-memory-archive/<slug>.md`（归档主题）与 `~/.mir/project-memory/<slug>-<hash8>.md`（项目记忆），
**文件格式与预算规则与 `mir_remember` / `mir_recall` / `mir_forget` / `mir_memory_archive` 完全兼容**。

**方案（三层，不复制第二套落盘实现）**

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 共享纯函数 | `src/shared/memoryDoc.ts` | 解析 / 预算统计 / 条目级 diff / 搜索 / 归档标题 + 全部 IPC 契约类型。零 electron、零 fs，渲染进程与自测都能直接加载 |
| 主进程 | `src/main/assistant/memoryLibrary.ts` | 索引聚合、归档 CRUD、条目级写回（原子写 + revision 乐观锁 + 预算守卫） |
| 渲染进程 | `src/renderer/src/components/settings/pages/MemoryLibraryPage.vue` | 设置页 `ai.memory`：侧栏 Tab（全局记忆 / 归档主题 / 项目记忆）+ 264px 紧凑列表 + 中间详情 + 搜索高亮 |

**口径等价性（关键约束）**：`inspectMemoryDoc()` 与 `memory.ts:127-174` 的 `inspect()`、`applyEntryOp(add)` 与
`remember()`（`memory.ts:282-298`）、`applyEntryOp(delete)` 与 `forget()`（`memory.ts:344` 的 `\n{3,} → \n\n`）
必须**逐字段 / 逐字节等价**，由 `scripts/memory-library-selftest.mjs` M1 / M4 / M5 做等价性自证（同一批样例分别过两套实现比对）。
条目口径严格沿用 `memory.ts:116-125`（非空且不以 `#` 开头的行 = 条目），`chars` 为去掉末尾 `\n` 后的 Unicode code point 数。

**IPC 清单**（全部挂 `assistant:` 前缀，`registerAssistantIpc()` `bridge.ts:2904-2923` 之后追加）

| 通道 | 入参 | 说明 |
| --- | --- | --- |
| `assistant:memory-library-index` | — | `{ global, archives, projects, budgets }`，每项带 `revision` |
| `assistant:memory-archive-read` | `{ slug }` | 归档全文 + revision + chars/bytes |
| `assistant:memory-archive-write` | `{ slug, content, revision? }` | 带 revision 时做冲突检测；原子写 |
| `assistant:memory-archive-delete` | `{ slug }` | 整篇删除（归档是「长内容外置」的独立文件） |
| `assistant:memory-entry-apply` | `{ scope, slug?, projectKey?, revision?, op, force? }` | 条目级 add/update/delete |
| `assistant:memory-reveal` | `{ scope, slug?, projectKey? }` | `shell.showItemInFolder` 定位文件 |

preload 对应 `assistantMemoryLibraryIndex` / `assistantMemoryArchiveRead|Write|Delete` / `assistantMemoryEntryApply` /
`assistantMemoryReveal`（`src/preload/index.ts:598+`）；`env.d.ts:365-395` 同步类型（顺手把 `readAssistantMemory()` 运行时
本来就返回的 `stats` 补进类型声明）。

**不新增 bridge 工具**：知识库是纯 UI 能力，`mir_*` 工具集不变 → `MAIN_ALLOWED_TOOLS` 与
`scripts/assistant-bridge-tools-selftest.mjs` 的守恒断言零改动。

**预算与冲突语义**

- **条目级写入走预算守卫**：`global` 3600 字 / 25 条 / 单条 350 字；`project` 2000 / 15 / 300（**默认值已在 15.18 改为可配置：6000/40/400 与 3000/25/350，本节数字为当时口径**）。超限默认**拒绝**
  （`reason: 'over-budget'`），只有显式 `force: true` 才写入 —— 与 `remember()`（`memory.ts:304-309`）同语义。
  **UI 入口**：`MemoryLibraryPage.vue` 的 `applyOp` 收到 `reason === 'over-budget'` 时弹 `window.confirm`
  （文案 `settingsV2.memory.budget.forceConfirm`，提示「超预算的条目在注入时会被截断」），用户确认后以 `force: true` 重试 ——
  「仍然写入」不是死参数（自测 M11-29 / M11-30 锁死）。
- **归档不参与注入预算**：归档不注入 system prompt，预算守卫恒不触发（用 `UNBOUNDED_BUDGET` 只做体积统计）。
- **revision 乐观锁**：`revision = sha256(content)`。渲染侧带回旧 revision，主侧重读比对不一致即返回
  `{ ok:false, conflict:true, content, revision }`，**绝不静默覆盖**；UI 提示「重新加载后再保存」。
  **`null` 语义**：`revision` 的类型是 `string | null | undefined`，**`null` 与 `undefined` 一律归一为「不做乐观锁校验」**
  （`const expectedRevision = revision ?? undefined`），不再把 `null` 当「与当前 revision 不等」的冲突；
  非法**字符串**仍算冲突（自测 M7-8 / M7-9 / M7-10 / M7-11 锁死，含反例对照）。
- **条目级 `expectedText`**：`update` / `delete` 还额外校验目标行文本，防止行号漂移改错条目。
- **条目必须单行**：`memory.ts` 的条目是单行语义（`promptSlice` 按行判条目，`memory.ts:187-196`），
  插入换行会把后半段算成新条目并打破预算统计 → `applyEntryOp` 直接拒绝 `multiline-text`。
- **原子写**：tmp + `fsyncSync` + `renameSync`（照抄 `taskStore.ts:123-135`），权限沿用目标文件 mode，新建 `0o600`；
  **失败路径清理 `.tmp`**（write/rename 两条路径都 `unlinkSync(temp)`，不留垃圾文件，自测 M11-33）。
- **归档 slug 安全**：复用 `memory.ts:413-419` 的 `assertArchiveSlug`（本次仅把它改为 `export`，行为零变化），
  拒绝 `../x` / `a/b` / 空串 / `.hidden` / 超长。**自测断言错误原因**（非「归档不存在」）：
  slug 正则被放宽后 `a/b` 仍会因为「不存在」抛错 → 只断言「抛了错」是假绿（M8-9b / M8-9c / M8-10 + 反例 M8-10b）。
- **项目记忆归属**：扫 `~/.mir/project-memory/`，用 `getStore().get('projects')` 反算 `projectMemoryKey(path)` 匹配项目名，
  **显式跳过 `virtual` 项目**（`mir-workspace` 的 path 是用户 home，对齐 `utils/sessionPick.ts:74-86`）；
  反查不到的「孤儿」文件按文件名展示，仍可读可编辑可删。

**界面（沿用用户偏好）**

- 新增设置路由 `ai.memory`（分组 `settingsV2.groups.aiEngine`），同步改齐 4 处：`stores/ui.ts` 的
  `SettingsRoute` / `VALID_SETTINGS_ROUTES` / `legacyMap`，以及 `components/settings/modules/index.ts` 的
  `LEGACY_MODULES`（`layout: 'page'`，组件自包含 `SettingPage`，与 `system.resources` 同构）；
  另加 `SettingsShell.vue` navGroups 导航项与 `settings/registry.ts` 搜索条目（含拼音 keywords）。
- 骨架照搬 `UserscriptsPage.vue`：`SettingPage width="wide" compact` + `.ml-layout` 两栏（列表 264px）+ 行选中用
  **铺满整行的真实 `<button class="ml-row-select">`**（无障碍写法同源）。
- 预算**纯文字**呈现：`3573/3600 字 · 24/25 条 · 最长 262/350`（无胶囊、无进度条重边框）。
- 搜索高亮走 `splitHighlightSegments` + `v-for` + `<mark>`，**禁止 `v-html`**（自测有源码守卫）。
- 章节列表 `v-for` 的 key 用 **`section.lineIndex`**（同名重复章节 `## A` × 2 的 `heading` 会重复 → 不能做 key）。
- 归档 Markdown 编辑复用 `utils/monacoModels.ts` 的 `acquireModel/releaseModel`（引用计数防泄漏），
  未保存态用 `SettingDirtyBar`；删除归档需二次确认。
- 归档正文里已存在的**字面量 `\n` 两字符**（结构位：后跟另一个 `\n` 转义 / `#` / `-` / `*` / 空白 / 行尾）
  **原样呈现与回写**，绝不自动"修好"，仅加一行只读提示（`hasLiteralNewlineEscape`）。
  实测现网 28 个归档文件：宽口径（任意 `\n`）命中 3 个，其中 `release-hotupdate-verification.md` 是 shell 格式串
  （`"%{http_code} %{size_download}\n"`）误报；结构位口径命中 2 个（`daxiang-userscript-ui.md` / `user-pace-preference.md`），
  且不误报 `C:\new` 类 Windows 路径。

**自测**：`npm run memory-library:selftest`（`scripts/memory-library-selftest.mjs`，184 条断言，已挂进 `npm run selftest`
紧跟 `project-memory:selftest`）—— M1 等价性自证（含 90% 软告警阈值临界档：chars 3239/3240、entries 22/23、
longest 314/315，project 1799/1800、13/14、269/270）/ M2 解析 / M3 update / M4 delete≡forget 逐字节 /
M5 add 分类插入 / M6 预算守卫（global 与 project 共 6 档）/ M7 revision 冲突 + `null` 语义收口 /
M8 归档 CRUD + slug 安全（**断言错误原因**，不是只看抛没抛）/ M9 索引形状 / M10 IPC 注册 /
M11 源码守卫（`memory.ts` 导出签名、路由 4 处、i18n 齐平、禁 `v-html`、v-for key 唯一、force UI 入口、`.tmp` 清理）/
M12 Vite SSR 渲染页面（含同名重复章节）/ M13 变异自证 **5 组**（slug 校验、预算阈值、delete 空行折叠、
**90% 告警阈值 0.9→0.5**、**slug 正则放宽允许 `/`** → 对应断言必须变红）。

**自测盲区教训（返工修掉的两处假绿）**：

1. **只断言「抛了错」是假绿**：`assertArchiveSlug('a/b')` 的正则被放宽后，`deleteMemoryArchive('a/b')` 仍会因
   「归档不存在」抛错 → 必须断言**抛错原因**（或直接调 `assertArchiveSlug`）；
2. **阈值只有一半覆盖等于没覆盖**：只测「超限被拒」无法发现 90% 软告警阈值被改坏 → 必须同时测
   50% / 89.99% / 恰好 90% 三档，并断言 `warnings` 为空数组与文案逐字一致（且与 `memory.ts inspect()` 比对）。

**已知限制**

1. 项目记忆的「孤儿」文件（不在 `mir-state.json` 的 projects 里）无法反解真实路径，只能按 `<slug>-<hash8>` 展示；
2. 归档没有 frontmatter，标题是启发式取（`# ` → `## ` → 首个 bullet → 首个非空行），截断 60 字符；
3. 归档列表 / 项目记忆列表只在主进程按 mtime 排序，不做跨文件全文检索索引（搜索只在当前范围做内存级全文匹配）；
4. 不做记忆版本历史 / 回收站（删除即删，归档删除有二次确认）；
5. 条目级编辑不支持多行条目（与 `memory.ts` 单行口径一致，属设计约束而非缺陷）；
6. `hasLiteralNewlineEscape` 是启发式（结构位判定），极端写作（如正文里直接写 `\n` 加空格）可能漏报；它只控制**提示横幅**，不影响读写语义。

### 15.18 记忆分层改造：温层归档目录 + 额度可配置 + 溢出改为「再次抽象」（feat/memory-layering）

**三个问题**

1. **冷记忆等于不存在**：`~/.mir/assistant-memory-archive/` 里有 20+ 篇归档，但系统提示词里一行都没注入，
   模型根本不知道该查哪一篇；
2. **额度写死**：全局记忆存储 `createMemoryStore()` 在模块加载时就把 3600 字 / 25 条 / 单条 350 字固化，
   存储层本身支持传参（项目记忆就是这么复用的），但全局侧没有出口；
3. **溢出只报错**：`mir_remember` 写超只能返回一句「超出预算，未写入」，模型的自然反应是 `mir_forget` 删旧条目腾位置，
   等于**用丢失信息换空间**。

**① 温层：归档目录常驻注入**

- 渲染函数 `renderMemoryArchiveIndex(items, opts)`（`src/shared/memoryDoc.ts`，纯函数）：
  每行 `- <slug> · <标题> · <mm-dd>`（时间取归档 mtime，标题复用既有 `memoryArchiveTitle()`），按最近更新降序；
- **必须封顶**：默认 25 条 / 整段 1200 字符（含段首标题与汇总句），超出不列，改为段尾一行
  `… 还有 N 篇归档未列出，可用 mir_memory_archive list 查看`；字符上限小到连段首+汇总句都放不下时返回空串（不注入超限文本）；
- 注入位置：`src/agent/agent.ts` 的 `buildMirMemoryPrompt()` 里紧跟核心记忆段落（`memoryNotice` 之后）。
  归档目录对主会话、分支会话与 Worker 一视同仁（凡是拿到记忆段的会话都受益），正文仍不注入，需要时 `mir_memory_archive read`。

**② 额度可配置（热读，主进程 + agent 进程两端生效）**

- 配置落 `~/.mir-harness/config.json` 的 `memory` 字段（`src/shared/harness.ts` 的 `HarnessMemoryConfig`，
  沿用既有文件与 `normalizeHarnessConfig()` 校验/默认值/迁移惯例，**不引入新配置文件**）：

| 项 | 默认值 |
| --- | --- |
| `memory.global` | 6000 字 / 40 条 / 单条 400 字 |
| `memory.project` | 3000 字 / 25 条 / 单条 350 字 |
| `memory.archiveIndex` | 1200 字 / 25 条 |

- **语义：任意一项填 0 = 该项不限**（`memoryBudgetExceeds(value, limit)` / `memoryBudgetNearLimit()` 统一口径，
  `limit <= 0` 恒不超限、恒不告警）；负数 / 非数字 / null / NaN 一律回退默认值；上限另设硬钳制 1e6 防手写天文数字；
- **热读**：新增 `src/main/assistant/memoryConfig.ts`（按 `(path, mtimeMs, size)` 缓存，文件一变立刻失效），
  `createMemoryStore({ budget })` 支持传 `() => MemoryBudget` —— 全局记忆与项目记忆都传函数，
  **改完额度下一次 `remember` / `inspect` / 注入即生效，不需要重启进程**；`memoryLibrary` 的 stats / budgets 同样热读；
- 工具描述（`mir_remember` / `mir_recall` / `mir_memory_compact`）与系统提示词里所有硬编码的
  3600 / 25 条 / 350 字 / 2000 / 15 条 / 300 字全部改为**渲染时读当前额度**：`TOOLS` 由 `buildTools()`
  按 `memoryConfigSignature()` 惰性重建（额度一变缓存失效）；
- 界面：`MemoryLibraryPage.vue` 顶部一栏**轻量纯文字**额度设置（下划线输入框 + 「恢复默认」/「保存额度」，
  无胶囊、无边框容器、无重按钮），保存复用既有 `acpGetHarnessConfig` / `acpSetHarnessConfig` 通道，只改 `memory` 字段；
  i18n 中英双语齐平（`settingsV2.memory.quota.*`）；
- **两处配置往返必须带 `memory` 字段**：`harnessDraft.ts` 的 `HarnessDraft` 与旧 `HarnessSettingsSection.vue` 的
  草稿都加了 `memory`（本页无输入框但原样往返），否则用户点一次「保存模型与接口」就会把额度抹回默认值。

**③ 溢出不再是死路：结构化报告 + 「再次抽象」**

- `mir_remember` 超限抛 `MemoryOverflowError`（`message` 供人读，`.report` 供程序读），文案结构：
  1. 一句话结论（当前字数/条数、上限、最长单条）；
  2. **各章节占用**（按占用字数降序：`小节名：N 条 / M 字`）—— 定位哪一章最臃肿；
  3. **建议下沉 / 合并的候选条目**（最长 + 最早，带 1-based 序号、字数、截断到 80 字的可引用片段）；
     说明：条目没有独立时间戳，用**条目顺序**代理「最久未更新」并在 reason 里写明，不假装精确；
  4. 末尾一行机器可读 JSON（`结构化明细：{"code":"memory-over-budget", ...}`）。
- 新增工具 **`mir_memory_compact`**（已进 `MAIN_ALLOWED_TOOLS`，Worker 也可用）：
  `content`（合并后的全文）+ `superseded`（被合并掉的原文片段）+ `note` / `slug` / `force` / `scope` + `projectPath`。
  **严格顺序**：① 先把将被合并/删除的原文**追加**备份进归档（默认 slug `memory-superseded`，带时间戳分隔块，
  项目记忆用 `project-memory-superseded`）→ ② 再**原子**写回新的核心记忆（tmp + rename）。
  - 校验（空内容 / 与现状完全一致 / 新内容仍超限 / 无可备份项）**全部发生在写盘之前**，不产生副作用；
  - 不传 `superseded` 时**自动**备份「当前有、新内容里没有」的条目行（去重按去 bullet 文本归一），保证不丢原文；
  - ① 失败 ⇒ 不写核心记忆；② 失败 ⇒ 归档回滚到备份前字节，核心记忆仍是旧内容（自测用 spy store 证明
    「写回那一刻归档里已有备份」，并用「父路径被普通文件占住」构造 ② 失败验证回滚，与 uid 无关）。
- `mir_forget` 保留不变（显式遗忘仍需），只是不再用它腾位置；
- **不做自动调模型做摘要**：记忆含内网域名与本机绝对路径，不能外发。

**自测**：`npm run memory-library:selftest` 扩到 **239 条断言**（新增 M14 归档目录渲染/封顶与「还有 N 篇」、
M15 额度热读 + 0=不限 + 非法值回退 + 项目/归档目录热读、M16 溢出结构化报告 + compact 先后顺序 + 失败回滚 +
M11-34..39 源码守卫）；`npm run project-memory:selftest` 117 条、`npm run assistant:bridge-tools-selftest` 317 条
（新增第 12 节：`mir_memory_compact` 可见性 / 描述随额度热读 / 通过 `/call` 走真实溢出与压缩链路）。
所有写死 3600 / 25 / 350 / 2000 / 15 / 300 的断言改为**读默认常量 + 显式断言默认值**（默认值变更必须是显式改动）。
桥自测新增**隔离 HOME**（`process.env.HOME` = 临时目录），不再读写用户真实记忆与配置。

**已知限制**

1. `mir_memory_compact` 只有「整篇覆盖 + 备份」两段式，不做行级 diff 合并；合并质量取决于模型自己写的 `content`；
2. 归档目录只注入目录（slug·标题·日期），不含摘要 —— 想进一步降 token 只能再引入摘要层，但那次就得调模型（隐私不允许）；
3. 额度上限硬钳制 1e6，`0` = 不限会被 `memoryLimitText()` 渲染成「不限」而不是数字 0；
4. 将来新增的记忆相关工具描述必须同样走 `buildTools()` 动态渲染（写死额度会与守卫口径不一致）。
