/**
 * ACP（Agent Client Protocol）主进程 ↔ 渲染进程共享契约。
 *
 * 只放 DTO 与常量：不引入任何运行时代码，协议类型用 `import type` 从 SDK 引入，
 * 编译期会被擦除，因此渲染器不会把 SDK 打进 bundle。
 */
import type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PlanEntry,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCall,
  ToolCallUpdate,
  UsageUpdate
} from '@agentclientprotocol/sdk'

export type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PlanEntry,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCall,
  ToolCallUpdate,
  UsageUpdate
}

/* -------------------------------------------------------------------------- */
/* 配置                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 一个**外部** ACP Agent 的配置。
 *
 * 内置引擎 MIR Harness 不再以本记录的形式混在 `agents[]` 里：它是 MIR 本体，
 * 由 {@link getBuiltinHarnessAgent} 合成描述符承载，不可禁用、不可删除。
 */
export interface AcpAgentConfig {
  /** 稳定 id，用于会话归属与配置持久化 */
  id: string
  /** 展示名 */
  name: string
  /** 可执行文件或命令（经登录 shell 执行，支持 npx/uvx 等） */
  command: string
  args?: string[]
  env?: Record<string, string>
  description?: string
  /** 默认 true */
  enabled?: boolean
  /**
   * 历史字段：旧版本用它标记内置引擎 `mir-harness`。
   * 现在只保留给「解析旧数据」用，`agents[]` 里不应再出现 true。
   */
  builtin?: boolean
}

export interface AgentProbePayload {
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface AgentProbeResult {
  ok: boolean
  resolvedPath?: string
  message?: string
}

export interface AcpMcpServerConfig {
  id: string
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
}

export type AcpAutoApprove = 'ask' | 'safe' | 'allowAll'

export interface AcpConfig {
  agents: AcpAgentConfig[]
  autoApprovePermissions: AcpAutoApprove
  logTraffic: boolean
  /**
   * 对「整段到达」的回复做打字机式渐进显示。
   *
   * 有些 Agent（如 DeepSeek Harness 的 ACP profile）按设计只在 assistant 消息
   * 提交后才下发一个 agent_message_chunk，协议层没有 token 增量；开启后渲染层
   * 会把这类整段文本匀速展开，纯粹是呈现效果，不改变协议流量。
   */
  smoothStreaming: boolean
  /** Agent 写入文件后自动在编辑器中打开 */
  autoOpenModifiedFiles?: boolean
  /** 严格限制 Agent 只能写入工作目录内的文件 */
  restrictFsToWorkspace?: boolean
  /** 新建会话时的默认工作目录（空则用当前项目路径） */
  defaultWorkingDirectory?: string
  /** 注入给 ACP 会话的 MCP Server 列表 */
  mcpServers?: AcpMcpServerConfig[]
}

/* -------------------------------------------------------------------------- */
/* Agent 运行时                                                                 */
/* -------------------------------------------------------------------------- */

export type AcpAgentStatus = 'idle' | 'starting' | 'ready' | 'error' | 'closed'

export interface AcpAgentCapabilities {
  loadSession: boolean
  listSessions: boolean
  resumeSession: boolean
  promptImages: boolean
  promptAudio: boolean
  promptEmbeddedContext: boolean
  terminal: boolean
}

export interface AcpAgentRuntimeInfo {
  agentId: string
  status: AcpAgentStatus
  pid?: number
  error?: string
  /** stderr 尾部（诊断用） */
  stderrTail?: string
  capabilities?: AcpAgentCapabilities
  /** 该 Agent 上存活的会话数 */
  sessionCount?: number
}

export interface AcpAuthMethod {
  id: string
  name: string
  description?: string
}

/* -------------------------------------------------------------------------- */
/* 会话                                                                        */
/* -------------------------------------------------------------------------- */

export type AcpSessionStatus = 'active' | 'loading' | 'interrupted' | 'closed'

/**
 * 会话角色：
 * - `assistant-main`: Mir 全局唯一常驻主会话（固定在 ~/.mir/assistant-workspace）
 * - `assistant-branch`: Mir 分支/支线会话（项目目录中的 mir-harness 或 Mir 面板临时支线）
 * - `worker`: 外部独立 Agent（如 pi、deepseek-harness 等）
 */
export type AcpSessionRole = 'assistant-main' | 'assistant-branch' | 'worker'

/**
 * 会话创建来源：
 * - `user`: 用户手动新建的会话
 * - `assistant`: Mir 助理派出的 Worker / Agent 会话
 */
export type AcpSessionOrigin = 'user' | 'assistant'

export interface AcpSessionSummary {
  sessionId: string
  agentId: string
  agentName: string
  cwd: string
  role?: AcpSessionRole
  origin?: AcpSessionOrigin
  title?: string
  titleCustomized?: boolean
  firstPrompt?: string
  createdAt: number
  updatedAt: number
  status: AcpSessionStatus
  supportsLoad: boolean
  supportsResume: boolean
}

export interface AcpStepMetrics {
  genIndex: number
  turnStepIndex: number
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  contextUsed: number
  contextWindow: number
  outputTokens: number
  thinkingTokens?: number
  textOrToolTokens?: number
  startedAt: number
  ttftMs?: number
  streamDurationMs?: number
  durationMs: number
  genTps?: number
  e2eTps?: number
}

export interface AcpUsageMeta {
  totalTokens?: number
  totalInputTokens?: number
  totalOutputTokens?: number
  totalCalls?: number
  totalUncachedInputTokens?: number
  totalCacheReadTokens?: number
  totalCacheWriteTokens?: number
  totalThinkingTokens?: number
  totalTextOrToolTokens?: number
  lastStep?: AcpStepMetrics
  turnStepCount?: number
  turnUncachedInputTokens?: number
  turnCacheReadTokens?: number
  turnCacheWriteTokens?: number
  turnThinkingTokens?: number
  turnTextOrToolTokens?: number
}

export interface AcpUsageState {
  used: number
  size: number
  cost?: UsageUpdate['cost']
  _meta?: AcpUsageMeta | null
  totalTokens?: number
  totalInputTokens?: number
  totalOutputTokens?: number
  totalCalls?: number
  totalUncachedInputTokens?: number
  totalCacheReadTokens?: number
  totalCacheWriteTokens?: number
  totalThinkingTokens?: number
  totalTextOrToolTokens?: number
  lastStep?: AcpStepMetrics
}

export interface AcpSessionDetail extends AcpSessionSummary {
  modes?: SessionModeState
  configOptions?: SessionConfigOption[]
  availableCommands?: AvailableCommand[]
  usage?: AcpUsageState
}

/** Agent 端 session/list 返回的条目（用于历史会话列表） */
export interface AcpRemoteSession {
  sessionId: string
  cwd?: string
  title?: string
  updatedAt?: number
}

export interface AcpHistoryEntry {
  agentId: string
  sessionId: string
  cwd: string
  role?: AcpSessionRole
  origin?: AcpSessionOrigin
  title?: string
  titleCustomized?: boolean
  firstPrompt?: string
  archived?: boolean
  createdAt: number
  lastActiveAt: number
}

/* -------------------------------------------------------------------------- */
/* 左栏会话未读角标                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 一条会话的未读记录（**按轮次**计数：一轮对话结束记 1，不是按消息 chunk / 按条）。
 *
 * `cwd` / `agentId` / `role` / `origin` 一并落库，是为了让左栏能直接按项目聚合，
 * 而不必在渲染器里再和 `acp-history`（每 Agent 上限 100 条）做 join。
 */
export interface AcpUnreadEntry {
  sessionId: string
  /** 未读轮次数（≥1；清零即删除整条记录，不留 count=0 的僵尸项） */
  count: number
  /** 最近一次计入未读的 turn 结束时间（ms） */
  lastTurnEndAt: number
  /** 会话工作目录（已归一化，见 shared/acpUnread.ts 的 normalizeCwdKey） */
  cwd: string
  agentId?: string
  role?: AcpSessionRole
  /**
   * 会话创建来源（`'user' | 'assistant'`）。左栏口径过滤靠它区分「用户手动开的会话」
   * 与「Mirai 派发的后台会话」—— `role` 区分不了（两者都是 `assistant-branch`）。
   * 可选：老数据没有这个字段，聚合时按「缺失即放行」处理，启动时从历史回填。
   */
  origin?: AcpSessionOrigin
}

/** 主进程广播给所有窗口的未读快照（多窗口天然一致） */
export interface AcpUnreadSnapshot {
  entries: AcpUnreadEntry[]
  /** 全部未读轮次之和（折叠态黄点 / 应用 Dock 角标用） */
  total: number
  updatedAt: number
}

/* -------------------------------------------------------------------------- */
/* Agent Registry                                                              */
/* -------------------------------------------------------------------------- */

export interface AcpRegistryAgent {
  id: string
  name: string
  version?: string
  description?: string
  repository?: string
  website?: string
  authors?: string[]
  license?: string
  icon?: string
  /** 可直接落库的启动配置（npx / 本机二进制） */
  command?: string
  args?: string[]
  /** 无法在当前平台运行时给出说明 */
  unavailableReason?: string
  /** 本机是否已安装（检测到可执行命令或全局包） */
  installed?: boolean
}

/* -------------------------------------------------------------------------- */
/* 请求 / 事件                                                                  */
/* -------------------------------------------------------------------------- */

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string }
  | { type: 'image'; data: string; mimeType: string; name?: string }

/* -------------------------------------------------------------------------- */
/* 对话中随时插话（steering）                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 用户在 Agent 正在干活时又发了一条消息，Agent 打算怎么接：
 * - `started`   会话空闲，直接开了新一轮
 * - `steered`   插进当前任务：当前 turn 的工具跑完后、下一次模型调用前送达
 * - `preempted` 硬打断：中止当前运行（可能留下半成品），立刻按新消息重来
 * - `deferred`  做完手头的事再看（排队）
 * - `queued`    Agent 不支持插话，由 MIR 主进程代为排队，等本轮结束后再发
 */
export type AcpInputDisposition = 'started' | 'steered' | 'preempted' | 'deferred' | 'queued'

/** 用户对「要不要打断」的显式意图；`auto` 表示交给 Agent 自己判断 */
export type AcpInputMode = 'auto' | 'steer' | 'preempt' | 'defer'

export interface AcpSubmitInputResult {
  inputId: string
  disposition: AcpInputDisposition
  /** Agent 顺手给的一句即时回应（「收到，我做完这个再看」） */
  note?: string
}

export type AcpPromptSource = 'user' | 'assistant-wake' | 'worker-dispatch' | 'remote' | 'system'

export type AcpInputChannel = 'desktop' | 'qq' | 'feishu' | 'wechat' | 'telegram' | 'web' | 'system'

export interface AcpPromptMeta {
  source?: AcpPromptSource
  /** 输入来源渠道（桌面 / QQ / 飞书 / 微信 / Web / 系统） */
  channel?: AcpInputChannel
  /** 渠道展示标签（如 'QQ' / '飞书' / '微信' / 'Telegram' / 'Web'） */
  channelLabel?: string
  /** 展示给用户的原始输入文本（若发往模型的文本注入了信道提示等元信息，排队展示与回放优先使用该字段） */
  displayText?: string
  /** 后台唤醒/系统触发时给前端展示的极简摘要（如 "子任务已完成，已唤醒主会话验收"） */
  wakeLabel?: string
  /** 关联任务 ID（可选） */
  taskId?: string
  /** 唤醒类型（如 worker_idle / queue_wake / startup_recovery / ingress_event 等） */
  wakeKind?: string
  /** 入站事件回复策略 */
  replyPolicy?: string
  /** 入站事件是否以静默模式处理 */
  silent?: boolean
}

export interface AcpQueuedInputItem {
  inputId: string
  text: string
  images?: Array<{ data: string; mimeType: string; name?: string }>
  source: AcpPromptSource
  channel: AcpInputChannel
  channelLabel?: string
  disposition: AcpInputDisposition
  at: number
  /** 主进程 queuedInputs 托管项为 true；内核 agentQueuedMeta 项为 false */
  editable?: boolean
  /** 是否正被原地编辑锁定 */
  editing?: boolean
}

export interface AcpQueueActionResult {
  ok: boolean
  reason?: 'not_found' | 'not_editable' | 'empty_content' | 'session_missing'
}

export interface AcpPersistedChatItem {
  kind: 'user' | 'agent' | 'thought' | 'tool' | 'plan' | 'notice'
  id: string
  at: number
  /** 结束时间戳（thought / tool / agent 可用于展示耗时与 TPS） */
  endedAt?: number
  /** 模型输出字符数或 token 估算/实际数，用于单条统计 */
  durationMs?: number
  outputChars?: number
  text?: string
  images?: Array<{ data: string; mimeType: string; name?: string }>
  messageId?: string
  streaming?: boolean
  replay?: boolean
  /** 模型是否因达到 max_tokens / length 上限而截断本条回复 */
  maxTokensTruncated?: boolean
  toolCall?: ToolCall
  entries?: PlanEntry[]
  level?: 'info' | 'warn' | 'error'
  /** 轻量唤醒/系统轮次标记（用于历史持久化与紧凑渲染） */
  wakeMeta?: {
    kind?: string
    taskId?: string
    summary: string
    detail?: string
  }
  /** 用户气泡对应的投递 id（用于回执） */
  inputId?: string
  /** 回执状态：pending 发送中 → acked 已收到 → delivered 已送达模型 */
  delivery?: 'pending' | 'acked' | 'delivered'
  /** Agent 决定怎么接这条消息 */
  disposition?: AcpInputDisposition
  /** Agent 的即时回应（不进入主上下文） */
  ackNote?: string
  /** 本轮提示词开始执行的时间戳 */
  turnStartedAt?: number
  /** 本轮提示词执行结束的时间戳 */
  turnEndedAt?: number
  /** 本轮提示词从开始等待到结束的总耗时（ms） */
  turnDurationMs?: number
}

export interface AcpTurnMetrics {
  turnIndex: number
  startedAt: number
  endedAt?: number
  durationMs: number
  modelDurationMs: number
  toolDurationMs: number
  toolCount: number
  inputTokens: number
  outputTokens: number
  tps: number
  modelId?: string
  stepCount?: number
  uncachedInputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thinkingTokens?: number
  textOrToolTokens?: number
  lastStep?: AcpStepMetrics
}

export interface AcpSessionMetrics {
  turns: number
  totalDurationMs: number
  totalModelDurationMs: number
  totalToolDurationMs: number
  totalToolCount: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCalls?: number
  totalUncachedInputTokens?: number
  totalCacheReadTokens?: number
  totalCacheWriteTokens?: number
  totalThinkingTokens?: number
  totalTextOrToolTokens?: number
  lastStep?: AcpStepMetrics
  lastTurn?: AcpTurnMetrics
}

export interface AcpTokenStatsRecord {
  date: string
  agentId: string
  agentName: string
  modelId: string
  sessionId: string
  sessionTitle?: string
  turns: number
  inputTokens: number
  outputTokens: number
  durationMs: number
  updatedAt: number
}

export interface AcpTokenStatsSummary {
  totalInputTokens: number
  totalOutputTokens: number
  totalTurns: number
  totalDurationMs: number
  byDay: Array<{ date: string; inputTokens: number; outputTokens: number; turns: number }>
  byModel: Array<{ modelId: string; inputTokens: number; outputTokens: number; turns: number; durationMs: number }>
  byAgent: Array<{ agentId: string; agentName: string; inputTokens: number; outputTokens: number; turns: number }>
  records: AcpTokenStatsRecord[]
}

export interface AcpChatSearchResult {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  updatedAt: number
  snippet: string
}

export interface AcpPermissionRequest {
  requestId: string
  sessionId: string
  agentId: string
  toolCall: ToolCallUpdate
  options: PermissionOption[]
  createdAt: number
}

export interface AcpTrafficEntry {
  id: number
  at: number
  direction: 'send' | 'receive'
  agentId: string
  /** JSON-RPC method 或响应 id */
  label: string
  payload: unknown
}

/**
 * `session-removed` 的成因：只有 `'closed'` 是「用户真的关掉了这个会话」。
 * - `'closed'`：`closeSession()`；
 * - `'load-failed'`：`loadSession()` / `resumeSession()` 失败后回滚占位会话；
 * - `'agent-disconnected'`：`disconnectAgent()` 把该 Agent 的所有内存会话一起丢弃。
 *
 * 区分它是为了让「未读角标」只在真关闭时清零：断连 / 加载失败时历史里的会话还在，
 * 未读必须保留，否则手动断开一次 Agent 会把所有角标一起抹掉。
 */
export type AcpSessionRemoveReason = 'closed' | 'load-failed' | 'agent-disconnected'

export type AcpEvent =
  | { type: 'agent-status'; info: AcpAgentRuntimeInfo }
  | { type: 'session-created'; session: AcpSessionDetail }
  | { type: 'session-updated'; sessionId: string; patch: Partial<AcpSessionDetail> }
  | { type: 'session-removed'; sessionId: string; reason?: AcpSessionRemoveReason }
  | { type: 'session-update'; sessionId: string; update: SessionUpdate }
  | { type: 'permission-request'; request: AcpPermissionRequest }
  | { type: 'permission-resolved'; requestId: string; optionId: string | null }
  | { type: 'prompt-start'; sessionId: string; source?: AcpPromptSource; wakeLabel?: string; wakeDetail?: string; taskId?: string; wakeKind?: string }
  | {
      type: 'prompt-end'
      sessionId: string
      stopReason?: StopReason
      error?: string
      durationMs?: number
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
      source?: AcpPromptSource
      wakeKind?: string
      taskId?: string
      replyPolicy?: string
      silent?: boolean
      hasRemoteInput?: boolean
      desktopPromptPreview?: string
    }
  /** Agent 收到一条「对话中插话」并决定了怎么接 */
  | {
      type: 'input-ack'
      sessionId: string
      inputId: string
      disposition: AcpInputDisposition
      note?: string
    }
  /** 这条插话已经真正送达模型 */
  | { type: 'input-delivered'; sessionId: string; inputId: string; item?: AcpQueuedInputItem }
  /** 待投递队列变化（用户可撤回） */
  | { type: 'input-queue'; sessionId: string; pending: number; items?: AcpQueuedInputItem[] }
  | { type: 'auth-required'; agentId: string; sessionId?: string; methods: AcpAuthMethod[] }
  | { type: 'file-written'; sessionId?: string; path: string }
  | { type: 'agent-stderr'; agentId: string; chunk: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string; sessionId?: string; wakeDetail?: string }
  | { type: 'history-updated'; entry: AcpHistoryEntry }

export interface AcpStateSnapshot {
  agents: AcpAgentRuntimeInfo[]
  sessions: AcpSessionDetail[]
  permissions: AcpPermissionRequest[]
}

/* -------------------------------------------------------------------------- */
/* 全局 Agent 运行态监控                                                        */
/* -------------------------------------------------------------------------- */

export type AgentRunState = 'idle' | 'running' | 'retrying' | 'waiting_permission' | 'error'

export interface AgentMonitorRetryInfo {
  attempt: number
  maxAttempts: number
  nextRetryAt: number
  lastError: string
}

export interface AgentMonitorEntry {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd: string
  role?: AcpSessionRole
  taskId?: string
  runState: AgentRunState
  retryInfo?: AgentMonitorRetryInfo
  currentTool?: string
  lastActivityAt: number
  startedAt?: number
  error?: string
}

export interface AgentRetryNowResult {
  ok: boolean
  sessionId: string
  action: 'skipped_wait' | 'restarted' | 'noop'
  message: string
}

/* -------------------------------------------------------------------------- */
/* 默认 Agent 列表（与参考实现对齐）                                             */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 内置引擎（MIR Harness）：合成描述符，不在 agents[] 里                      */
/* -------------------------------------------------------------------------- */

/** 内置引擎的稳定 id（Mirai 主会话 / 任务派发固定使用它） */
export const BUILTIN_HARNESS_AGENT_ID = 'mir-harness'

/**
 * 内置引擎 MIR Harness 的**合成**描述符。
 *
 * 它是 MIR 本体：随应用打包、随热更新升级，不可禁用、不可删除、不可配置启动命令，
 * 因此不落盘到 `agents[]`（`agents[]` 只存外部 ACP Agent）。
 * 每次返回新的副本，调用方可以安全修改。
 */
export function getBuiltinHarnessAgent(): AcpAgentConfig {
  return {
    id: BUILTIN_HARNESS_AGENT_ID,
    name: 'MIR Harness',
    // 用 Electron 自身当 Node（用户机器不一定装了 node），脚本在 asar 内
    command: '{{EXEC_PATH}}',
    args: ['{{APP_PATH}}/out/main/agent/index.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    description:
      'MIR 内置 Agent（基于 @earendil-works/pi-coding-agent 内核），支持任意 OpenAI 兼容接口与 Pi 原生工具链',
    enabled: true,
    builtin: true
  }
}

/**
 * 可选的 Agent 列表：内置引擎永远在首位且永远启用，其后是启用的外部 ACP Agent。
 *
 * 用于「新建会话 / 切换 Agent」类候选列表（空面板、聊天标签页、定时任务等）。
 * 注意：它**不**用于设置页的外部 Agent 管理列表（那里只列 `config.agents`）。
 */
export function getSelectableAgents(agents: AcpAgentConfig[]): AcpAgentConfig[] {
  return [
    getBuiltinHarnessAgent(),
    ...agents.filter(
      (agent) => agent.id !== BUILTIN_HARNESS_AGENT_ID && agent.enabled !== false
    )
  ]
}

/**
 * 默认的**外部** ACP Agent 列表。
 *
 * 内置引擎 MIR Harness 不在此列（见 {@link getBuiltinHarnessAgent}）。
 * mock agent（scripts/acp-mock-agent.mjs）只保留给自动化测试，不再出现在默认列表里。
 */
export const DEFAULT_ACP_AGENTS: AcpAgentConfig[] = [
  {
    id: 'pi',
    name: 'Pi Coding Agent',
    command: 'npx',
    args: ['-y', 'pi-acp@latest'],
    description: 'pi 编码智能体，经 pi-acp 适配为 ACP'
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    command: 'dsh',
    args: ['--profile', 'acp'],
    description: 'DeepSeek Harness 的 ACP 服务（dsh --profile acp）'
  }
]

export const DEFAULT_ACP_CONFIG: AcpConfig = {
  agents: DEFAULT_ACP_AGENTS,
  autoApprovePermissions: 'ask',
  logTraffic: false,
  // 默认开启：DeepSeek Harness 等 Agent 按设计整段下发文本，开启后观感更接近流式；
  // 真正流式的 Agent（pi 等）增量很小，会原样透传，不受影响。
  smoothStreaming: true,
  autoOpenModifiedFiles: true,
  mcpServers: []
}
