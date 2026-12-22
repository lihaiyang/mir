/**
 * ACP 会话管理：Agent 进程生命周期 + 会话状态 + 提示词轮次。
 *
 * 关键约定：
 * - 一个 agentId 只对应一个子进程，该进程可承载多个 ACP session
 * - 会话以 ACP sessionId 为 key，loadSession 必须在 await 之前登记占位会话，
 *   否则 agent 回放的历史 session/update 通知会因为找不到会话被丢弃
 * - 任何等待都不会悬空：Agent 退出 / 会话关闭时 pending 权限会以 cancelled 结束
 */
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import type {
  ClientSideConnection,
  ContentBlock,
  McpServer,
  SessionConfigOption,
  SessionInfo,
  SessionModeState,
  SessionModelState,
  SessionNotification,
  SessionUpdate,
  StopReason
} from '@agentclientprotocol/sdk'
import type {
  AcpAgentCapabilities,
  AcpAgentConfig,
  AcpAgentRuntimeInfo,
  AcpAgentStatus,
  AcpAuthMethod,
  AcpHistoryEntry,
  AcpInputChannel,
  AcpInputDisposition,
  AcpInputMode,
  AcpMcpServerConfig,
  AcpPromptBlock,
  AcpPromptMeta,
  AcpPromptSource,
  AcpQueueActionResult,
  AcpQueuedInputItem,
  AcpRemoteSession,
  AcpSessionDetail,
  AcpSessionOrigin,
  AcpSessionRole,
  AcpSessionSummary,
  AcpStateSnapshot,
  AcpStepMetrics,
  AcpSubmitInputResult,
  AcpUsageMeta,
  AgentMonitorEntry,
  AgentMonitorRetryInfo,
  AgentRetryNowResult,
  AgentRunState
} from '../../shared/acp'
import { getAcpConfig, getAgentConfig } from './config'
import { BUILTIN_HARNESS_AGENT_ID } from '../../shared/acp'
import { getEnabledPluginMcpServers } from '../plugins'
import { buildAugmentedPathEnv, getShellPath } from '../../shared/commandPath'
import { recordTokenUsage } from './tokenStats'
import { deleteChatItems, hasNonEmptyChatSnapshot, searchChatContentsMap } from './chatStore'
import { searchChatContentsMapIndexed } from './transcriptIndex'
import { inferSessionRole, listHistory, patchHistory, reconcile, removeHistory, upsertHistory } from './history'
import {
  generateSessionTitleWithLlm,
  isLowQualityGeneratedTitle,
  sanitizePromptForTitle
} from './titleGenerator'
import {
  getRememberedSessionConfig,
  isRememberedOption,
  rememberConfigValue,
  rememberMode,
  rememberModel
} from './sessionPrefs'
import { openAcpConnection } from './connection'
import type { AgentExit, AgentProcess } from './agentProcess'
import { emitAcpEvent } from './events'
import {
  cancelAgentPermissions,
  cancelAllPermissions,
  cancelSessionPermissions,
  getPendingPermissions,
  requestPermission,
  respondPermission as respondToPermission
} from './handlers/permission'
import { disposeAllTerminals } from './handlers/terminal'
import { registerSessionCwd, unregisterSessionCwd } from './handlers/fs'
import {
  bindSessionRemote,
  handleRemoteExtMethod,
  handleRemoteExtNotification,
  unbindSessionRemote,
  type RemotePushChannel
} from './handlers/remote'
import { REMOTE_EXT_PREFIX, readMirSessionMeta } from '../../shared/remoteAgent'
import { ensureRemoteConnected, getRemoteFileSystem, getRemotePool } from '../remote/projectIpc'
import { findRemoteBindingByAnchor } from '../remote/projectIpc'
import { getMirControlMcpServer } from '../assistant'

type SessionConfigSource = {
  modes?: SessionModeState | null
  models?: SessionModelState | null
  configOptions?: SessionConfigOption[] | null
}

interface AgentRuntime {
  agentId: string
  config: AcpAgentConfig
  proc: AgentProcess | null
  connection: ClientSideConnection | null
  capabilities: AcpAgentCapabilities
  authMethods: AcpAuthMethod[]
  status: AcpAgentStatus
  error?: string
  stderrTail?: string
  connecting: Promise<void> | null
  /** 主进程 → 本 Agent 进程的 extNotification 推送通道（远程 exec 流式输出） */
  push?: RemotePushChannel
  /** 主动 disconnect / shutdown 时置位，用于区分意外崩溃 */
  stopping: boolean
}

type AcpConnection = ClientSideConnection

interface QueuedPromptEntry {
  inputId: string
  blocks: AcpPromptBlock[]
  meta?: AcpPromptMeta
  item: AcpQueuedInputItem
}

interface SessionRuntime {
  detail: AcpSessionDetail
  agentId: string
  prompting: boolean
  /** 已交给 Agent 内核排队、尚未送达模型的消息元数据（权威队列镜像） */
  agentQueuedMeta: AcpQueuedInputItem[]
  /** Agent 不支持插话时，由主进程代排队的用户消息（本轮结束后按序补发） */
  queuedInputs: QueuedPromptEntry[]
  /** Agent 硬打断后，等本轮收尾完成就要立刻重开的一轮 */
  pendingRestart: QueuedPromptEntry | null
  /** 当前正被原地编辑锁定的排队项 inputId（锁定期间若位于队首则暂缓自动出队） */
  editingInputId: string | null
  /** 该 Agent 是否已经确认不支持 mir/session/submit_input 扩展（避免每次都试一次） */
  steeringUnsupported?: boolean
  /** 最近一轮提示词（用于彻底 error 后的一键重跑） */
  lastBlocks?: AcpPromptBlock[]
  lastMeta?: AcpPromptMeta
  /** 当前活跃轮次是否混入过远程输入（例如忙时 steered/deferred 进来的远程用户输入） */
  activeTurnHasRemoteInput?: boolean
  /** 当前活跃轮次收集到的桌面端用户提问摘要（用于在 IM 通道回复开头附加引用） */
  activeTurnDesktopPrompts?: string[]
  /** 监控态字段 */
  runState: AgentRunState
  retryInfo?: AgentMonitorRetryInfo
  currentTool?: string
  lastActivityAt: number
  startedAt?: number
  error?: string
  taskId?: string
  waitingPermission?: boolean
  /** 标题自动生成追踪：是否手动改名 / 是否已完成过首轮 AI 命名 / 首轮文本缓冲 */
  titleCustomized: boolean
  autoTitled: boolean
  firstUserPromptRaw?: string
  firstAssistantReplyBuffer: string
  capturingFirstReply: boolean
}

/** ACP 扩展方法 / 通知名（与 mir-harness 约定一致） */
const EXT_SUBMIT_INPUT = 'mir/session/submit_input'
const EXT_WITHDRAW_INPUT = 'mir/session/withdraw_input'
const EXT_RETRY_NOW = 'mir/session/retry_now'
const EXT_INPUT_DELIVERED = 'mir/session/input_delivered'
const EXT_INPUT_QUEUE = 'mir/session/input_queue'
const EXT_RETRY_STATUS = 'mir/retry_status'
/** ACP 扩展通知：MIR Harness 配置已保存，让 Agent 重读配置并推新 configOptions */
const EXT_CONFIG_RELOAD = 'mir/config/reload'

function newInputId(): string {
  return `in_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function newSessionRuntime(
  detail: AcpSessionDetail,
  agentId: string,
  options?: { skipAutoTitle?: boolean }
): SessionRuntime {
  const corruptedTitle = isLowQualityGeneratedTitle(detail.title)
  return {
    detail,
    agentId,
    prompting: false,
    agentQueuedMeta: [],
    queuedInputs: [],
    pendingRestart: null,
    editingInputId: null,
    runState: 'idle',
    lastActivityAt: detail.updatedAt || Date.now(),
    titleCustomized: Boolean(detail.titleCustomized),
    autoTitled: Boolean(
      options?.skipAutoTitle ||
        detail.titleCustomized ||
        (!corruptedTitle &&
          detail.title &&
          detail.firstPrompt &&
          detail.title !== sanitizePromptForTitle(detail.firstPrompt))
    ),
    firstAssistantReplyBuffer: '',
    capturingFirstReply: false
  }
}

const agents = new Map<string, AgentRuntime>()
const sessions = new Map<string, SessionRuntime>()

type AgentMonitorListener = (snapshot: AgentMonitorEntry[]) => void
const monitorListeners = new Set<AgentMonitorListener>()
let monitorTimer: NodeJS.Timeout | null = null
const MONITOR_THROTTLE_MS = 300

export function addAgentMonitorListener(listener: AgentMonitorListener): () => void {
  monitorListeners.add(listener)
  return () => {
    monitorListeners.delete(listener)
  }
}

function toMonitorEntry(s: SessionRuntime): AgentMonitorEntry {
  const entry: AgentMonitorEntry = {
    sessionId: s.detail.sessionId,
    agentId: s.agentId,
    agentName: s.detail.agentName,
    cwd: s.detail.cwd,
    runState: s.runState,
    lastActivityAt: s.lastActivityAt
  }
  if (s.detail.title) entry.title = s.detail.title
  if (s.detail.role) entry.role = s.detail.role
  if (s.taskId) entry.taskId = s.taskId
  if (s.retryInfo) entry.retryInfo = { ...s.retryInfo }
  if (s.currentTool) entry.currentTool = s.currentTool
  if (s.startedAt !== undefined) entry.startedAt = s.startedAt
  if (s.error) entry.error = s.error
  return entry
}

export function getAgentMonitorSnapshot(): AgentMonitorEntry[] {
  return [...sessions.values()]
    .map(toMonitorEntry)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
}

function flushAgentMonitor(): void {
  if (monitorTimer) {
    clearTimeout(monitorTimer)
    monitorTimer = null
  }
  const snap = getAgentMonitorSnapshot()
  for (const listener of monitorListeners) {
    try {
      listener(snap)
    } catch {
      // ignore
    }
  }
}

function scheduleAgentMonitorBroadcast(immediate = false): void {
  if (monitorListeners.size === 0) return
  if (immediate) {
    flushAgentMonitor()
    return
  }
  if (monitorTimer) return
  monitorTimer = setTimeout(() => {
    flushAgentMonitor()
  }, MONITOR_THROTTLE_MS)
  monitorTimer.unref?.()
}

function recomputeRunState(session: SessionRuntime): void {
  if (session.waitingPermission) {
    session.runState = 'waiting_permission'
  } else if (session.retryInfo) {
    session.runState = 'retrying'
  } else if (session.prompting) {
    session.runState = 'running'
  } else if (session.error) {
    session.runState = 'error'
  } else {
    session.runState = 'idle'
  }
}

function setSessionWaitingPermission(sessionId: string, waiting: boolean): void {
  const session = sessions.get(sessionId)
  if (!session) return
  session.waitingPermission = waiting
  session.lastActivityAt = Date.now()
  recomputeRunState(session)
  scheduleAgentMonitorBroadcast(true)
}

/**
 * SDK 并发分发入站消息（不 await 处理），agent 有可能在 session/new 的响应到达
 * 之前就推送该会话的 session/update。先短时缓存，会话登记后按序补发，避免丢失。
 */
const pendingUpdates = new Map<string, { updates: SessionNotification[], timer: NodeJS.Timeout }>()
const PENDING_UPDATE_LIMIT = 64
const PENDING_UPDATE_TTL_MS = 15_000

function bufferSessionUpdate(notification: SessionNotification): void {
  const sessionId = notification.sessionId
  let entry = pendingUpdates.get(sessionId)
  if (!entry) {
    const timer = setTimeout(() => pendingUpdates.delete(sessionId), PENDING_UPDATE_TTL_MS)
    timer.unref?.()
    entry = { updates: [], timer }
    pendingUpdates.set(sessionId, entry)
  }
  if (entry.updates.length >= PENDING_UPDATE_LIMIT) entry.updates.shift()
  entry.updates.push(notification)
}

/** 会话登记后补发缓存的通知（调用方负责先广播 session-created） */
function drainPendingUpdates(sessionId: string): void {
  const entry = pendingUpdates.get(sessionId)
  if (!entry) return
  pendingUpdates.delete(sessionId)
  clearTimeout(entry.timer)
  for (const notification of entry.updates) applySessionUpdate(notification)
}

const EMPTY_CAPABILITIES: AcpAgentCapabilities = {
  loadSession: false,
  listSessions: false,
  resumeSession: false,
  promptImages: false,
  promptAudio: false,
  promptEmbeddedContext: false,
  terminal: true
}

/* -------------------------------------------------------------------------- */
/* helpers                                                                     */
/* -------------------------------------------------------------------------- */

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isAuthRequired(error: unknown): boolean {
  if (error instanceof RequestError) {
    if (error.code === RequestError.authRequired().code) return true
    return /auth.?required/i.test(error.message)
  }
  return /auth.?required/i.test(errorMessage(error))
}

function requireConnection(runtime: AgentRuntime): AcpConnection {
  if (!runtime.connection) throw new Error(`Agent ${runtime.config.name} 尚未连接`)
  return runtime.connection
}

function resolveCwd(cwd?: string): string {
  const config = getAcpConfig()
  const candidate = cwd?.trim() || config.defaultWorkingDirectory?.trim()
  return candidate || process.cwd()
}

/**
 * 会话的远程绑定元数据（`session/new` / `load` / `resume` 的 `_meta`）。
 *
 * 方案选择：**主进程从 `cwd` 反查 `mir-state.json` 的 `projects[].remote`**，
 * 再随 `_meta.mir.remote` 下发给 Agent。理由：
 *   1. ACP 的 `session/new` 只带 `cwd`，主进程拿不到渲染层 store，而项目数据本来就落在主进程
 *      的 electron-store（`mir-state.json` 的 `projects` 键），反查零新增存储；
 *   2. `_meta` 是 ACP 官方扩展口子，不用改 capability、不用新增握手字段；
 *   3. 比「锚点目录下放标记文件」干净：锚点目录 Phase 1 刻意保持为空（插件侧也这么用）。
 *
 * `assistant-main` 会话的 cwd 是 `~/.mir/assistant-workspace`，不会命中任何远程锚点，
 * 自然拿不到 remote 字段 —— 主会话绝不会误走远程执行。
 */
function remoteSessionMetaFor(
  cwd: string,
  role: AcpSessionRole
): { mir: { remote: Record<string, unknown> } } | undefined {
  if (role === 'assistant-main') return undefined
  let binding: ReturnType<typeof findRemoteBindingByAnchor>
  try {
    binding = findRemoteBindingByAnchor(cwd)
  } catch {
    binding = undefined
  }
  if (!binding) return undefined
  return {
    mir: {
      remote: {
        poolKey: binding.poolKey,
        remotePath: binding.remotePath,
        anchorPath: binding.anchorPath,
        host: binding.host,
        port: binding.port,
        user: binding.user,
        alias: binding.alias
      }
    }
  }
}

/** 把 `_meta.mir.remote` 登记进主进程的会话→远程绑定表（`mir/remote/*` handler 靠它换算路径）。 */
function bindRemoteFromMeta(
  sessionId: string,
  meta: { mir: { remote: Record<string, unknown> } } | undefined
): void {
  if (!meta) return
  const parsed = readMirSessionMeta({ mir: meta.mir })
  if (!parsed.remote) return
  bindSessionRemote(sessionId, {
    poolKey: parsed.remote.poolKey,
    remotePath: parsed.remote.remotePath,
    anchorPath: parsed.remote.anchorPath
  })
}

function countSessions(agentId: string): number {
  let count = 0
  for (const session of sessions.values()) {
    if (session.agentId === agentId) count += 1
  }
  return count
}

function toRuntimeInfo(runtime: AgentRuntime): AcpAgentRuntimeInfo {
  const info: AcpAgentRuntimeInfo = {
    agentId: runtime.agentId,
    status: runtime.status,
    sessionCount: countSessions(runtime.agentId)
  }
  if (runtime.proc?.pid) info.pid = runtime.proc.pid
  if (runtime.error) info.error = runtime.error
  if (runtime.stderrTail) info.stderrTail = runtime.stderrTail
  if (runtime.status === 'ready') info.capabilities = runtime.capabilities
  return info
}

function emitStatus(runtime: AgentRuntime): void {
  emitAcpEvent({ type: 'agent-status', info: toRuntimeInfo(runtime) })
}

function historyEntryFromDetail(detail: AcpSessionDetail): AcpHistoryEntry {
  const entry: AcpHistoryEntry = {
    agentId: detail.agentId,
    sessionId: detail.sessionId,
    cwd: detail.cwd,
    role: detail.role ?? inferSessionRole(detail.agentId, detail.cwd),
    createdAt: detail.createdAt,
    lastActiveAt: detail.updatedAt
  }
  if (detail.origin) entry.origin = detail.origin
  if (detail.title) entry.title = detail.title
  if (detail.titleCustomized) entry.titleCustomized = true
  if (detail.firstPrompt) entry.firstPrompt = detail.firstPrompt
  return entry
}

function modelStateToConfigOption(models: SessionModelState | null | undefined): SessionConfigOption | undefined {
  if (!models || models.availableModels.length === 0) return undefined
  return {
    id: 'model',
    name: 'Model',
    type: 'select',
    category: 'model',
    currentValue: models.currentModelId,
    options: models.availableModels.map((model) => {
      const option: { value: string, name: string, description?: string } = {
        value: model.modelId,
        name: model.name
      }
      if (model.description) option.description = model.description
      return option
    })
  }
}

/**
 * 会话的配置项：优先用 Agent 返回的 configOptions；
 * 只有 models 没有 configOptions 的 Agent，补一个 category=model 的选项，
 * 这样渲染进程只需按 configOptions 渲染，setModel 也能走统一路径。
 */
function collectConfigOptions(source: SessionConfigSource): SessionConfigOption[] | undefined {
  const options: SessionConfigOption[] = []
  if (Array.isArray(source.configOptions)) options.push(...source.configOptions)

  const modelOption = modelStateToConfigOption(source.models)
  if (modelOption && !options.some((option) => option.id === 'model')) options.push(modelOption)

  return options.length > 0 ? options : undefined
}

function buildDetail(
  runtime: AgentRuntime,
  sessionId: string,
  cwd: string,
  source: SessionConfigSource = {},
  previous?: AcpHistoryEntry,
  explicitRole?: AcpSessionRole,
  explicitOrigin?: AcpSessionOrigin
): AcpSessionDetail {
  const now = Date.now()
  const role = explicitRole ?? previous?.role ?? inferSessionRole(runtime.agentId, cwd)
  const origin = explicitOrigin ?? previous?.origin
  const detail: AcpSessionDetail = {
    sessionId,
    agentId: runtime.agentId,
    agentName: runtime.config.name,
    cwd,
    role,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    status: 'active',
    supportsLoad: runtime.capabilities.loadSession,
    supportsResume: runtime.capabilities.resumeSession
  }
  const isMain = role === 'assistant-main'
  if (origin) detail.origin = origin
  if (!isMain && previous?.title) detail.title = previous.title
  if (!isMain && previous?.titleCustomized) detail.titleCustomized = true
  if (previous?.firstPrompt) detail.firstPrompt = previous.firstPrompt
  if (source.modes) detail.modes = source.modes
  const configOptions = collectConfigOptions(source)
  if (configOptions) detail.configOptions = configOptions
  return detail
}

function summaryPatch(detail: AcpSessionDetail): Partial<AcpSessionSummary> {
  const patch: Partial<AcpSessionSummary> = {
    cwd: detail.cwd,
    updatedAt: detail.updatedAt,
    status: detail.status
  }
  if (detail.title !== undefined) patch.title = detail.title
  if (detail.titleCustomized !== undefined) patch.titleCustomized = detail.titleCustomized
  if (detail.firstPrompt !== undefined) patch.firstPrompt = detail.firstPrompt
  return patch
}

function contentText(content: ContentBlock): string | undefined {
  if (content.type === 'text') return content.text
  if (content.type === 'resource_link') return content.name
  return undefined
}

function deriveTitle(update: SessionUpdate): string | undefined {
  if (update.sessionUpdate !== 'user_message_chunk') return undefined
  const text = contentText(update.content)
  if (!text) return undefined
  return sanitizePromptForTitle(text) || undefined
}

function findSelectOption(
  options: SessionConfigOption[] | undefined,
  match: (option: SessionConfigOption & { type: 'select' }) => boolean
): (SessionConfigOption & { type: 'select' }) | undefined {
  return options?.find(
    (option): option is SessionConfigOption & { type: 'select' } =>
      option.type === 'select' && match(option)
  )
}

/** 展平 select 的选项值；ACP 允许把选项分组（group）返回 */
function selectValues(options: SessionConfigOption & { type: 'select' }): string[] {
  const values: string[] = []
  for (const entry of options.options) {
    if ('options' in entry) {
      for (const nested of entry.options) values.push(nested.value)
    } else {
      values.push(entry.value)
    }
  }
  return values
}

/** 上次记住的值在新会话里是否仍然可选（模型下架、Agent 改配置时跳过） */
function optionAcceptsValue(option: SessionConfigOption, value: string | boolean): boolean {
  if (option.type === 'boolean') return typeof value === 'boolean'
  if (typeof value !== 'string') return false
  return selectValues(option).includes(value)
}

/** 套用顺序：模型 → 推理强度 → 其它（模式通常与模型无关，放最后） */
function rankOf(option: SessionConfigOption): number {
  if (option.category === 'model' || option.id === 'model') return 0
  if (option.category === 'thought_level' || option.id === 'thought_level') return 1
  return 2
}

/**
 * 推理强度属于「模型配置」的 Agent：它的 effort 由每个模型的配置决定，
 * 切换模型时 Agent 自己会重置，所以不套用也不记录用户上次的选择。
 * （其它 Agent 没有模型级配置，仍按旧行为记住 thought_level。）
 */
const PER_MODEL_EFFORT_AGENTS = new Set(['mir-harness'])

function skipsRememberedOption(
  agentId: string,
  option: { id: string; category?: string | null }
): boolean {
  const isEffort = option.id === 'thought_level' || option.category === 'thought_level'
  return isEffort && PER_MODEL_EFFORT_AGENTS.has(agentId)
}

/**
 * 把上次会话里用户选过的 model / mode / thought_level 套用到新会话。
 * 只处理「Agent 仍然提供、且值仍然合法」的项，失败静默跳过。
 */
async function applyRememberedConfig(
  runtime: AgentRuntime,
  detail: AcpSessionDetail,
  connection: ClientSideConnection
): Promise<void> {
  const remembered = getRememberedSessionConfig(runtime.agentId)
  if (!remembered) return

  /**
   * 先套模型再套其它项：部分 Agent 切换模型会把推理强度重置为默认值，
   * 反过来先设推理强度就会被覆盖。每次循环都重新读取最新的 configOptions，
   * 因为上一次 setSessionConfigOption 的返回值可能已经改了其它项。
   */
  const order = (options: SessionConfigOption[]): string[] =>
    options
      .filter((option) => isRememberedOption(option) && !skipsRememberedOption(runtime.agentId, option))
      .sort((a, b) => rankOf(a) - rankOf(b))
      .map((option) => option.id)

  for (const configId of order(detail.configOptions ?? [])) {
    const option = detail.configOptions?.find((item) => item.id === configId)
    if (!option || !isRememberedOption(option)) continue
    if (!Object.prototype.hasOwnProperty.call(remembered.values, configId)) continue
    const wanted = remembered.values[configId]
    if (wanted === option.currentValue) continue
    if (!optionAcceptsValue(option, wanted)) continue
    try {
      const request =
        typeof wanted === 'boolean'
          ? { sessionId: detail.sessionId, configId, type: 'boolean' as const, value: wanted }
          : { sessionId: detail.sessionId, configId, value: wanted }
      const response = await connection.setSessionConfigOption(request)
      detail.configOptions = response.configOptions
    } catch {
      // 值已不可用（模型下线等）：保持 Agent 默认即可
    }
  }

  const options = detail.configOptions ?? []
  const hasModeOption = options.some((option) => option.category === 'mode' || option.id === 'mode')
  if (
    remembered.modeId &&
    !hasModeOption &&
    detail.modes &&
    detail.modes.currentModeId !== remembered.modeId &&
    detail.modes.availableModes.some((mode) => mode.id === remembered.modeId)
  ) {
    try {
      await connection.setSessionMode({ sessionId: detail.sessionId, modeId: remembered.modeId })
      detail.modes = { ...detail.modes, currentModeId: remembered.modeId }
    } catch {
      // 模式不可用：保持默认
    }
  }

  const hasModelOption = options.some((option) => option.category === 'model' || option.id === 'model')
  if (
    remembered.modelId &&
    !hasModelOption &&
    typeof connection.unstable_setSessionModel === 'function'
  ) {
    try {
      await connection.unstable_setSessionModel({ sessionId: detail.sessionId, modelId: remembered.modelId })
    } catch {
      // 模型不可用：保持默认
    }
  }
}

function toRemoteSession(info: SessionInfo): AcpRemoteSession {
  const session: AcpRemoteSession = { sessionId: info.sessionId }
  if (info.cwd) session.cwd = info.cwd
  if (info.title) session.title = info.title
  if (info.updatedAt) {
    const parsed = Date.parse(info.updatedAt)
    if (Number.isFinite(parsed)) session.updatedAt = parsed
  }
  return session
}

function createRuntime(config: AcpAgentConfig): AgentRuntime {
  return {
    agentId: config.id,
    config,
    proc: null,
    connection: null,
    capabilities: { ...EMPTY_CAPABILITIES },
    authMethods: [],
    status: 'idle',
    connecting: null,
    stopping: false
  }
}

/* -------------------------------------------------------------------------- */
/* Agent 连接                                                                  */
/* -------------------------------------------------------------------------- */

function handleAgentExit(runtime: AgentRuntime, exit: AgentExit): void {
  if (agents.get(runtime.agentId) !== runtime) return

  runtime.connection = null
  runtime.proc = null
  cancelAgentPermissions(runtime.agentId)

  for (const session of sessions.values()) {
    if (session.agentId !== runtime.agentId) continue
    const wasPrompting = session.prompting
    const turnMeta = session.lastMeta
    const turnHasRemoteInput = Boolean(session.activeTurnHasRemoteInput)
    const desktopPromptPreview = mergeDesktopPromptPreviews(session.activeTurnDesktopPrompts)
    session.prompting = false
    session.activeTurnHasRemoteInput = false
    session.activeTurnDesktopPrompts = []
    session.waitingPermission = false
    session.retryInfo = undefined
    session.currentTool = undefined
    session.detail.status = 'interrupted'
    session.detail.updatedAt = Date.now()
    session.lastActivityAt = session.detail.updatedAt
    if (!runtime.stopping) {
      session.error = `agent 进程异常退出（code ${exit.code ?? exit.signal ?? 'unknown'}）`
    }
    recomputeRunState(session)
    emitAcpEvent({
      type: 'session-updated',
      sessionId: session.detail.sessionId,
      patch: { status: 'interrupted', updatedAt: session.detail.updatedAt }
    })
    patchHistory(runtime.agentId, session.detail.sessionId, { lastActiveAt: session.detail.updatedAt })
    if (wasPrompting) {
      emitAcpEvent({
        type: 'prompt-end',
        sessionId: session.detail.sessionId,
        error: 'agent process exited',
        // 用量看板：这一轮确实跑过，必须带上耗时（此前只有 error，统计里会丢 duration）
        ...(typeof session.startedAt === 'number'
          ? { durationMs: Math.max(0, Date.now() - session.startedAt) }
          : {}),
        ...(turnMeta?.source ? { source: turnMeta.source } : {}),
        ...(turnMeta?.wakeKind ? { wakeKind: turnMeta.wakeKind } : {}),
        ...(turnMeta?.taskId ? { taskId: turnMeta.taskId } : {}),
        ...(turnMeta?.replyPolicy ? { replyPolicy: turnMeta.replyPolicy } : {}),
        ...(typeof turnMeta?.silent === 'boolean' ? { silent: turnMeta.silent } : {}),
        ...(turnHasRemoteInput ? { hasRemoteInput: true } : {}),
        ...(desktopPromptPreview ? { desktopPromptPreview } : {})
      })
    }
  }
  scheduleAgentMonitorBroadcast(true)

  if (runtime.stopping) {
    runtime.status = 'closed'
  } else {
    runtime.status = 'error'
    const reason =
      exit.code === null
        ? `agent 进程被信号 ${exit.signal ?? 'unknown'} 终止`
        : `agent 进程异常退出（code ${exit.code}）`
    runtime.error = runtime.stderrTail ? `${reason}\n${runtime.stderrTail}` : reason
    emitAcpEvent({
      type: 'notice',
      level: 'error',
      message: `${runtime.config.name} 已断开，进行中的会话标记为中断`
    })
  }

  emitStatus(runtime)
}

async function connect(runtime: AgentRuntime): Promise<void> {
  const config = getAcpConfig()
  const latest = getAgentConfig(runtime.agentId)
  if (latest) runtime.config = latest
  runtime.stopping = false
  runtime.error = undefined

  const workingDirectory = config.defaultWorkingDirectory?.trim() || process.cwd()

  try {
    const handle = await openAcpConnection({
      agent: runtime.config,
      cwd: workingDirectory,
      logTraffic: config.logTraffic,
      onStderr: (chunk, stderrTail) => {
        runtime.stderrTail = stderrTail
        emitAcpEvent({ type: 'agent-stderr', agentId: runtime.agentId, chunk })
      },
      onExit: (exit) => handleAgentExit(runtime, exit),
      onSessionUpdate: (notification) => applySessionUpdate(notification),
      requestPermission: async (params) => {
        setSessionWaitingPermission(params.sessionId, true)
        try {
          return await requestPermission(params, runtime.agentId)
        } finally {
          setSessionWaitingPermission(params.sessionId, false)
        }
      },
      onExtNotification: (method, params) => applyExtNotification(method, params),
      onExtMethod: (method, params) => handleRemoteExtMethod(method, params, remoteHandlerDeps(runtime)),
      onPushReady: (push) => {
        runtime.push = push
      }
    })

    runtime.proc = handle.proc
    runtime.connection = handle.connection
    runtime.capabilities = handle.capabilities
    runtime.authMethods = handle.authMethods
    runtime.status = 'ready'

    if (handle.protocolVersion !== PROTOCOL_VERSION) {
      emitAcpEvent({
        type: 'notice',
        level: 'warn',
        message: `${runtime.config.name} 使用协议版本 ${handle.protocolVersion}，MIR 期望 ${PROTOCOL_VERSION}，部分能力可能不可用`
      })
    }

    emitStatus(runtime)
  } catch (error) {
    runtime.status = 'error'
    const reason = errorMessage(error)
    runtime.error = runtime.stderrTail ? `${reason}\n${runtime.stderrTail}` : reason
    runtime.connection = null
    runtime.proc = null
    emitStatus(runtime)
    throw error instanceof Error ? error : new Error(reason)
  }
}

export async function ensureAgentConnected(agentId: string): Promise<AgentRuntime> {
  const existing = agents.get(agentId)
  if (existing?.status === 'ready' && existing.connection) return existing
  if (existing?.connecting) {
    await existing.connecting
    const ready = agents.get(agentId)
    if (ready?.status === 'ready' && ready.connection) return ready
    throw new Error(ready?.error ?? `Agent ${agentId} 连接失败`)
  }

  const agentConfig = getAgentConfig(agentId)
  if (!agentConfig) throw new Error(`未知的 Agent: ${agentId}`)

  const runtime = existing ?? createRuntime(agentConfig)
  agents.set(agentId, runtime)
  runtime.status = 'starting'
  runtime.error = undefined
  emitStatus(runtime)

  const task = connect(runtime)
  runtime.connecting = task
  try {
    await task
  } finally {
    runtime.connecting = null
  }

  // 注意：这里不能用 runtime.status 判断——TS 会把 'starting' 赋值收窄成字面量类型；
  // connect() 成功时才会挂上 connection，失败时两者一并清空。
  if (!runtime.connection) {
    throw new Error(runtime.error ?? `Agent ${agentConfig.name} 连接失败`)
  }
  return runtime
}

/* -------------------------------------------------------------------------- */
/* 会话生命周期                                                                  */
/* -------------------------------------------------------------------------- */

function configuredMcpServers(): McpServer[] {
  const servers = getAcpConfig().mcpServers ?? []
  const pluginServers = getEnabledPluginMcpServers()
  const byId = new Map<string, AcpMcpServerConfig>()
  for (const s of servers) {
    byId.set(s.id, s)
  }
  // Ensure plugin-declared MCP servers are present in runtime even if global acp config
  // hasn't been opened/saved yet, while respecting explicit user disable in acp config.
  for (const ps of pluginServers) {
    if (!byId.has(ps.id)) {
      byId.set(ps.id, ps)
    }
  }
  return [...byId.values()]
    .filter((s) => s.enabled !== false && s.command.trim())
    .map((s) => ({
      name: s.name || s.id,
      command: s.command.trim(),
      args: s.args ?? [],
      env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value }))
    }))
}

function enrichMcpServerEnv(server: McpServer): McpServer {
  if (!('command' in server) || typeof server.command !== 'string') return server
  const envArr = Array.isArray(server.env) ? [...server.env] : []
  const pathIndex = envArr.findIndex((item) => item && item.name === 'PATH')
  const existingPath = pathIndex >= 0 ? envArr[pathIndex].value : process.env.PATH ?? ''
  const shellPath = getShellPath()
  const basePath = [existingPath, shellPath].filter(Boolean).join(process.platform === 'win32' ? ';' : ':')
  const augmentedPath = buildAugmentedPathEnv({ ...process.env, PATH: basePath })
  if (augmentedPath) {
    if (pathIndex >= 0) envArr[pathIndex] = { name: 'PATH', value: augmentedPath }
    else envArr.push({ name: 'PATH', value: augmentedPath })
  }
  return { ...server, env: envArr }
}

async function resolveSessionMcpServers(
  agentId: string,
  role: AcpSessionRole,
  extra?: McpServer[]
): Promise<McpServer[]> {
  const servers = [...configuredMcpServers(), ...(extra ?? [])].map(enrichMcpServerEnv)
  if (agentId === 'mir-harness' && !servers.some((s) => s.name === 'mir-ide')) {
    try {
      servers.push(await getMirControlMcpServer(role))
    } catch (err) {
      console.warn('[acp] attach mir-ide MCP failed:', err)
    }
  }
  return servers
}

export async function createSession(
  agentId: string,
  cwd?: string,
  options?: {
    extraMcpServers?: McpServer[]
    role?: AcpSessionRole
    origin?: AcpSessionOrigin
    title?: string
    skipAutoTitle?: boolean
  }
): Promise<AcpSessionDetail> {
  const runtime = await ensureAgentConnected(agentId)
  const connection = requireConnection(runtime)
  const workingDirectory = resolveCwd(cwd)
  const role: AcpSessionRole = options?.role ?? inferSessionRole(agentId, workingDirectory)
  const initialTitle = options?.title?.trim()

  try {
    const mcpServers = await resolveSessionMcpServers(agentId, role, options?.extraMcpServers)
    // 远程项目会话：把项目绑定随 `_meta` 下发给 Agent（让 Agent 知道自己的工具要落到容器里）。
    const remoteMeta = remoteSessionMetaFor(workingDirectory, role)
    const response = await connection.newSession({
      cwd: workingDirectory,
      mcpServers,
      ...(remoteMeta ? { _meta: remoteMeta } : {})
    })
    const detail = buildDetail(runtime, response.sessionId, workingDirectory, {
      models: response.models ?? undefined,
      configOptions: response.configOptions ?? undefined
    }, undefined, role, options?.origin)
    if (response.modes) detail.modes = response.modes
    if (initialTitle) detail.title = initialTitle

    // 新会话沿用上一次选择的模型 / 模式 / 推理强度（Agent 仍然提供时）
    await applyRememberedConfig(runtime, detail, connection)

    sessions.set(
      detail.sessionId,
      newSessionRuntime(detail, agentId, { skipAutoTitle: Boolean(options?.skipAutoTitle) })
    )
    registerSessionCwd(detail.sessionId, workingDirectory)
    bindRemoteFromMeta(detail.sessionId, remoteMeta)
    emitAcpEvent({ type: 'session-created', session: { ...detail } })
    drainPendingUpdates(detail.sessionId)
    upsertHistory(historyEntryFromDetail(detail))
    emitStatus(runtime)
    scheduleAgentMonitorBroadcast(true)
    return detail
  } catch (error) {
    if (isAuthRequired(error)) {
      emitAcpEvent({
        type: 'auth-required',
        agentId,
        methods: runtime.authMethods
      })
      throw new Error(
        `${runtime.config.name} 需要先完成认证（${runtime.authMethods.map((m) => m.name).join(' / ') || '未提供认证方式'}）`
      )
    }
    throw error
  }
}

export async function loadSession(
  agentId: string,
  sessionId: string,
  cwd?: string,
  options?: { extraMcpServers?: McpServer[]; role?: AcpSessionRole }
): Promise<AcpSessionDetail> {
  const runtime = await ensureAgentConnected(agentId)
  if (!runtime.capabilities.loadSession) {
    throw new Error(`${runtime.config.name} 不支持恢复历史会话（session/load）`)
  }
  const connection = requireConnection(runtime)

  const previous = listHistory().find(
    (entry) => entry.agentId === agentId && entry.sessionId === sessionId
  )
  const workingDirectory = resolveCwd(
    options?.role === 'assistant-main' ? (cwd ?? previous?.cwd) : (previous?.cwd ?? cwd)
  )
  const role: AcpSessionRole = options?.role ?? previous?.role ?? inferSessionRole(agentId, workingDirectory)
  const detail = buildDetail(runtime, sessionId, workingDirectory, {}, previous, role)
  detail.status = 'loading'

  // 先登记占位会话：loadSession 期间 agent 会回放历史 session/update
  sessions.set(sessionId, newSessionRuntime(detail, agentId))
  registerSessionCwd(sessionId, workingDirectory)
  emitAcpEvent({ type: 'session-created', session: { ...detail } })
  drainPendingUpdates(sessionId)
  emitStatus(runtime)

  try {
    const mcpServers = await resolveSessionMcpServers(agentId, role, options?.extraMcpServers)
    const remoteMeta = remoteSessionMetaFor(workingDirectory, role)

    // 性能优化：若 Agent 支持 session/resume 且本地 acp-chats/<sessionId>.jsonl 已有非空快照，
    // 优先走 resumeSession 跳过逐条 replayHistory()（Agent 侧仍会 seedEngineHistory 恢复完整模型上下文）；
    // 若不支持、本地无快照或 resumeSession 失败，则自动降级走原有的 connection.loadSession(...)。
    let response: SessionConfigSource
    const canFastResume = Boolean(
      runtime.capabilities.resumeSession && (await hasNonEmptyChatSnapshot(sessionId))
    )
    if (canFastResume) {
      try {
        response = await connection.resumeSession({
          sessionId,
          cwd: workingDirectory,
          mcpServers,
          ...(remoteMeta ? { _meta: remoteMeta } : {})
        })
      } catch (resumeErr) {
        console.warn(`[acp] fast resumeSession failed for ${sessionId}, falling back to loadSession:`, resumeErr)
        response = await connection.loadSession({
          sessionId,
          cwd: workingDirectory,
          mcpServers,
          ...(remoteMeta ? { _meta: remoteMeta } : {})
        })
      }
    } else {
      response = await connection.loadSession({
        sessionId,
        cwd: workingDirectory,
        mcpServers,
        ...(remoteMeta ? { _meta: remoteMeta } : {})
      })
    }
    bindRemoteFromMeta(sessionId, remoteMeta)

    const current = sessions.get(sessionId)
    const target = current?.detail ?? detail
    target.status = 'active'
    target.updatedAt = Date.now()
    if (response.modes) target.modes = response.modes
    const configOptions = collectConfigOptions({
      models: response.models ?? undefined,
      configOptions: response.configOptions ?? undefined
    })
    if (configOptions) target.configOptions = configOptions

    // 关键：模式 / 模型 / 推理强度必须随这次事件一起下发给渲染进程。
    // loadSession 之前登记的占位会话（detail.status === 'loading'）是空壳——它没有
    // modes / configOptions（Agent 要等 session/load 或 session/resume 返回才给），所以 header 上的
    // 三个下拉在回放期间一直是空的；只发 status/updatedAt 的话，渲染进程永远补不上。
    const patch: Partial<AcpSessionDetail> = { status: 'active', updatedAt: target.updatedAt }
    if (target.modes) patch.modes = target.modes
    if (target.configOptions) patch.configOptions = target.configOptions
    if (target.availableCommands) patch.availableCommands = target.availableCommands
    emitAcpEvent({ type: 'session-updated', sessionId, patch })
    upsertHistory(historyEntryFromDetail(target))
    scheduleAgentMonitorBroadcast(false)
    return target
  } catch (error) {
    sessions.delete(sessionId)
    emitAcpEvent({ type: 'session-removed', sessionId, reason: 'load-failed' })
    emitStatus(runtime)
    throw error
  }
}

export async function resumeSession(
  agentId: string,
  sessionId: string,
  cwd?: string
): Promise<AcpSessionDetail> {
  const runtime = await ensureAgentConnected(agentId)
  if (!runtime.capabilities.resumeSession) {
    throw new Error(`${runtime.config.name} 不支持恢复历史会话（session/resume）`)
  }
  const connection = requireConnection(runtime)

  const previous = listHistory().find(
    (entry) => entry.agentId === agentId && entry.sessionId === sessionId
  )
  const workingDirectory = resolveCwd(previous?.cwd ?? cwd)
  const role: AcpSessionRole = previous?.role ?? inferSessionRole(agentId, workingDirectory)
  const detail = buildDetail(runtime, sessionId, workingDirectory, {}, previous, role)
  detail.status = 'loading'

  sessions.set(sessionId, newSessionRuntime(detail, agentId))
  emitAcpEvent({ type: 'session-created', session: { ...detail } })
  drainPendingUpdates(sessionId)

  try {
    const mcpServers = await resolveSessionMcpServers(agentId, role)
    const remoteMeta = remoteSessionMetaFor(workingDirectory, role)
    const response = await connection.resumeSession({
      sessionId,
      cwd: workingDirectory,
      mcpServers,
      ...(remoteMeta ? { _meta: remoteMeta } : {})
    })
    bindRemoteFromMeta(sessionId, remoteMeta)

    detail.status = 'active'
    detail.updatedAt = Date.now()
    if (response.modes) detail.modes = response.modes
    const configOptions = collectConfigOptions({
      models: response.models ?? undefined,
      configOptions: response.configOptions ?? undefined
    })
    if (configOptions) detail.configOptions = configOptions

    // 同 loadSession：把模式 / 模型 / 推理强度一起下发，否则 header 控件一直是空的
    const patch: Partial<AcpSessionDetail> = { status: 'active', updatedAt: detail.updatedAt }
    if (detail.modes) patch.modes = detail.modes
    if (detail.configOptions) patch.configOptions = detail.configOptions
    if (detail.availableCommands) patch.availableCommands = detail.availableCommands
    emitAcpEvent({ type: 'session-updated', sessionId, patch })
    upsertHistory(historyEntryFromDetail(detail))
    emitStatus(runtime)
    return detail
  } catch (error) {
    sessions.delete(sessionId)
    emitAcpEvent({ type: 'session-removed', sessionId, reason: 'load-failed' })
    emitStatus(runtime)
    throw error
  }
}

export async function closeSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId)
  if (!session) return

  const runtime = agents.get(session.agentId)
  cancelSessionPermissions(sessionId)
  unregisterSessionCwd(sessionId)
  unbindSessionRemote(sessionId)

  if (session.prompting && runtime?.connection) {
    try {
      await runtime.connection.cancel({ sessionId })
    } catch {
      // Agent 可能已经结束本轮
    }
  }

  if (runtime?.connection && runtime.capabilities.loadSession !== undefined) {
    try {
      await runtime.connection.closeSession({ sessionId })
    } catch {
      // 不支持 session/close 的 Agent 会报错，本地丢弃即可
    }
  }

  session.prompting = false
  session.waitingPermission = false
  session.retryInfo = undefined
  session.currentTool = undefined
  sessions.delete(sessionId)
  emitAcpEvent({ type: 'session-removed', sessionId, reason: 'closed' })
  scheduleAgentMonitorBroadcast(true)
  if (runtime) emitStatus(runtime)
}

export async function disconnectAgent(agentId: string): Promise<void> {
  const runtime = agents.get(agentId)
  if (!runtime) return

  runtime.stopping = true
  cancelAgentPermissions(agentId)

  for (const [sessionId, session] of [...sessions.entries()]) {
    if (session.agentId !== agentId) continue
    session.prompting = false
    session.waitingPermission = false
    session.retryInfo = undefined
    session.currentTool = undefined
    sessions.delete(sessionId)
    emitAcpEvent({ type: 'session-removed', sessionId, reason: 'agent-disconnected' })
  }
  scheduleAgentMonitorBroadcast(true)

  runtime.proc?.kill()
  runtime.connection = null
  runtime.proc = null
  runtime.status = 'closed'
  runtime.error = undefined
  emitStatus(runtime)
  agents.delete(agentId)
}

/* -------------------------------------------------------------------------- */
/* 提示词                                                                      */
/* -------------------------------------------------------------------------- */

function toContentBlock(block: AcpPromptBlock): ContentBlock {
  if (block.type === 'text') return { type: 'text', text: block.text }
  if (block.type === 'image') {
    return {
      type: 'image',
      data: block.data,
      mimeType: block.mimeType
    }
  }
  const content: ContentBlock = {
    type: 'resource_link',
    uri: block.uri,
    name: block.name
  }
  if (block.mimeType) content.mimeType = block.mimeType
  return content
}

function ensureTitleFromPrompt(session: SessionRuntime, blocks: AcpPromptBlock[]): void {
  const firstText = blocks.find((block) => block.type === 'text' && block.text.trim())
  if (!firstText || firstText.type !== 'text') return

  const rawText = firstText.text.trim()
  const compact = rawText.replace(/\s+/g, ' ').trim()
  if (!compact) return

  if (!session.firstUserPromptRaw) session.firstUserPromptRaw = rawText
  if (!session.detail.firstPrompt) session.detail.firstPrompt = compact

  const isMain = session.detail.role === 'assistant-main'
  const sanitized = isMain
    ? ''
    : sanitizePromptForTitle(rawText) || (compact.length > 40 ? `${compact.slice(0, 40)}…` : compact)
  let changed = false
  if (!isMain && (!session.detail.title || isLowQualityGeneratedTitle(session.detail.title)) && !session.titleCustomized && sanitized) {
    session.detail.title = sanitized
    changed = true
  }

  session.detail.updatedAt = Date.now()
  emitAcpEvent({
    type: 'session-updated',
    sessionId: session.detail.sessionId,
    patch: {
      ...(!isMain && (changed || session.detail.title) ? { title: session.detail.title } : {}),
      firstPrompt: session.detail.firstPrompt,
      updatedAt: session.detail.updatedAt
    }
  })
  const updatedEntry = patchHistory(session.agentId, session.detail.sessionId, {
    ...(!isMain && (changed || session.detail.title) ? { title: session.detail.title } : {}),
    firstPrompt: session.detail.firstPrompt,
    lastActiveAt: session.detail.updatedAt
  })
  if (updatedEntry) {
    emitAcpEvent({ type: 'history-updated', entry: updatedEntry })
  }
}

function applyGeneratedSessionTitle(
  session: SessionRuntime,
  sessionId: string,
  agentId: string,
  finalTitle: string
): void {
  if (!finalTitle) return
  if (session.titleCustomized) return
  const live = sessions.get(sessionId)
  if (live && live.titleCustomized) return

  const now = Date.now()
  session.detail.title = finalTitle
  session.detail.updatedAt = now

  emitAcpEvent({
    type: 'session-updated',
    sessionId,
    patch: {
      title: finalTitle,
      updatedAt: now
    }
  })

  const updatedEntry = patchHistory(agentId, sessionId, {
    title: finalTitle,
    lastActiveAt: now
  })
  if (updatedEntry) {
    emitAcpEvent({ type: 'history-updated', entry: updatedEntry })
  }
  scheduleAgentMonitorBroadcast(true)
}

function scheduleAutoTitleGeneration(
  session: SessionRuntime,
  userPrompt: string,
  assistantReply: string
): void {
  const hasCorruptedTitle = isLowQualityGeneratedTitle(session.detail.title)
  if (session.titleCustomized) return
  if (session.autoTitled && !hasCorruptedTitle) return
  if (session.detail.role === 'assistant-main') return
  if (!userPrompt.trim()) return

  // 正在请求期间先标记，防止并发重复发起；仅在拿到有效标题或完成回退后定稿
  session.autoTitled = true
  const sessionId = session.detail.sessionId
  const agentId = session.agentId
  const modelOption = session.detail.configOptions?.find(
    (o): o is Extract<SessionConfigOption, { type: 'select' }> => o.type === 'select' && o.category === 'model'
  )
  const preferredModelId = modelOption?.currentValue

  void generateSessionTitleWithLlm({
    userPrompt,
    assistantReply,
    preferredModelId
  })
    .then((generatedTitle) => {
      if (generatedTitle) {
        applyGeneratedSessionTitle(session, sessionId, agentId, generatedTitle)
        return
      }
      // LLM 返回空或被脏 JSON / 废话校验拒绝时，回退使用 sanitizePromptForTitle(prompt)
      const fallbackTitle = sanitizePromptForTitle(userPrompt)
      if (fallbackTitle && (!session.detail.title || isLowQualityGeneratedTitle(session.detail.title))) {
        applyGeneratedSessionTitle(session, sessionId, agentId, fallbackTitle)
      } else if (!fallbackTitle) {
        // 未能产出任何有效标题，允许后续轮次再试
        session.autoTitled = false
      }
    })
    .catch(() => {
      const fallbackTitle = sanitizePromptForTitle(userPrompt)
      if (fallbackTitle && (!session.detail.title || isLowQualityGeneratedTitle(session.detail.title))) {
        applyGeneratedSessionTitle(session, sessionId, agentId, fallbackTitle)
      } else if (!fallbackTitle) {
        session.autoTitled = false
      }
    })
}

/**
 * 真正发起一轮（run）。只有这里会翻转 prompting；插话不会。
 * 本轮结束后自动处理「被硬打断后要重开的那一轮」与「代排队的消息」。
 */
async function startRun(
  session: SessionRuntime,
  connection: AcpConnection,
  blocks: AcpPromptBlock[],
  meta?: AcpPromptMeta
): Promise<{ stopReason: StopReason }> {
  const sessionId = session.detail.sessionId
  const hasCorruptedTitle = isLowQualityGeneratedTitle(session.detail.title)
  if (hasCorruptedTitle && !session.titleCustomized) {
    session.autoTitled = false
  }
  const hasValidWorkerTitle =
    meta?.source === 'worker-dispatch' && Boolean(session.detail.title?.trim()) && !hasCorruptedTitle
  const hadAutoTitleEligibleTurn =
    !session.titleCustomized &&
    !hasValidWorkerTitle &&
    (!session.autoTitled || hasCorruptedTitle) &&
    session.detail.role !== 'assistant-main'
  ensureTitleFromPrompt(session, blocks)
  session.capturingFirstReply = hadAutoTitleEligibleTurn
  if (hadAutoTitleEligibleTurn) {
    session.firstAssistantReplyBuffer = ''
  }
  session.prompting = true
  session.lastBlocks = blocks
  session.lastMeta = meta
  session.activeTurnHasRemoteInput = meta?.source === 'remote'
  if (meta?.source === 'user') {
    const preview = summarizeBlocksForQuote(blocks)
    session.activeTurnDesktopPrompts = preview ? [preview] : []
  } else {
    session.activeTurnDesktopPrompts = []
  }
  if (meta?.taskId) session.taskId = meta.taskId
  session.error = undefined
  session.retryInfo = undefined
  session.currentTool = undefined
  const startedAt = Date.now()
  session.startedAt = startedAt
  session.lastActivityAt = startedAt
  recomputeRunState(session)
  scheduleAgentMonitorBroadcast(true)
  const isWakeOrDispatch = meta?.source === 'worker-dispatch' || meta?.source === 'assistant-wake'
  const wakeDetail = isWakeOrDispatch ? textOfBlocks(blocks) : ''
  emitAcpEvent({
    type: 'prompt-start',
    sessionId,
    ...(meta?.source ? { source: meta.source } : {}),
    ...(meta?.wakeLabel ? { wakeLabel: meta.wakeLabel } : {}),
    ...(wakeDetail ? { wakeDetail } : {}),
    ...(meta?.taskId ? { taskId: meta.taskId } : {}),
    ...(meta?.wakeKind ? { wakeKind: meta.wakeKind } : {})
  })

  try {
    const response = await connection.prompt({
      sessionId,
      prompt: blocks.map(toContentBlock)
    })

    const durationMs = Math.max(0, Date.now() - startedAt)
    const rawUsage = (response as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }).usage
    const modelOption = session.detail.configOptions?.find(
      (o): o is Extract<SessionConfigOption, { type: 'select' }> => o.type === 'select' && o.category === 'model'
    )
    const modelId = modelOption?.currentValue ?? ''
    if (rawUsage && (rawUsage.inputTokens || rawUsage.outputTokens)) {
      recordTokenUsage({
        agentId: session.agentId,
        agentName: session.detail.agentName,
        modelId,
        sessionId,
        sessionTitle: session.detail.title,
        inputTokens: rawUsage.inputTokens ?? 0,
        outputTokens: rawUsage.outputTokens ?? 0,
        durationMs
      })
    }

    session.detail.updatedAt = Date.now()
    session.lastActivityAt = session.detail.updatedAt
    session.prompting = false
    session.retryInfo = undefined
    session.currentTool = undefined
    session.error = undefined
    const shouldGenerateTitle =
      session.capturingFirstReply &&
      response.stopReason === 'end_turn' &&
      !session.titleCustomized &&
      !session.autoTitled
    const firstUserPrompt = session.firstUserPromptRaw || session.detail.firstPrompt || ''
    const firstAssistantReply = session.firstAssistantReplyBuffer
    session.capturingFirstReply = false
    recomputeRunState(session)
    scheduleAgentMonitorBroadcast(true)
    patchHistory(session.agentId, sessionId, { lastActiveAt: session.detail.updatedAt })
    const hasRemoteInput = Boolean(session.activeTurnHasRemoteInput)
    const desktopPromptPreview = mergeDesktopPromptPreviews(session.activeTurnDesktopPrompts)
    session.activeTurnHasRemoteInput = false
    session.activeTurnDesktopPrompts = []
    emitAcpEvent({
      type: 'prompt-end',
      sessionId,
      stopReason: response.stopReason,
      durationMs,
      usage: rawUsage,
      ...(meta?.source ? { source: meta.source } : {}),
      ...(meta?.wakeKind ? { wakeKind: meta.wakeKind } : {}),
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      ...(meta?.replyPolicy ? { replyPolicy: meta.replyPolicy } : {}),
      ...(typeof meta?.silent === 'boolean' ? { silent: meta.silent } : {}),
      ...(hasRemoteInput ? { hasRemoteInput: true } : {}),
      ...(desktopPromptPreview ? { desktopPromptPreview } : {})
    })
    if (shouldGenerateTitle) {
      scheduleAutoTitleGeneration(session, firstUserPrompt, firstAssistantReply)
    }
    return { stopReason: response.stopReason }
  } catch (error) {
    session.capturingFirstReply = false
    const durationMs = Math.max(0, Date.now() - startedAt)
    const errMsg = errorMessage(error)
    const hasRemoteInput = Boolean(session.activeTurnHasRemoteInput)
    const desktopPromptPreview = mergeDesktopPromptPreviews(session.activeTurnDesktopPrompts)
    session.activeTurnHasRemoteInput = false
    session.activeTurnDesktopPrompts = []
    session.prompting = false
    session.retryInfo = undefined
    session.currentTool = undefined
    session.error = errMsg
    session.lastActivityAt = Date.now()
    recomputeRunState(session)
    scheduleAgentMonitorBroadcast(true)
    emitAcpEvent({
      type: 'prompt-end',
      sessionId,
      error: errMsg,
      durationMs,
      ...(meta?.source ? { source: meta.source } : {}),
      ...(meta?.wakeKind ? { wakeKind: meta.wakeKind } : {}),
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      ...(meta?.replyPolicy ? { replyPolicy: meta.replyPolicy } : {}),
      ...(typeof meta?.silent === 'boolean' ? { silent: meta.silent } : {}),
      ...(hasRemoteInput ? { hasRemoteInput: true } : {}),
      ...(desktopPromptPreview ? { desktopPromptPreview } : {})
    })
    throw error
  } finally {
    session.prompting = false
    session.activeTurnHasRemoteInput = false
    session.activeTurnDesktopPrompts = []
    session.waitingPermission = false
    recomputeRunState(session)
    // 兜底：一轮结束且主进程本地队列与 pendingRestart 均为空时，若 agentQueuedMeta 仍有残留，
    // 按 FIFO 补发 input-delivered 并清空，避免队列条长期残留。
    if (
      session.queuedInputs.length === 0 &&
      !session.pendingRestart &&
      session.agentQueuedMeta.length > 0
    ) {
      const leftover = [...session.agentQueuedMeta]
      session.agentQueuedMeta = []
      for (const item of leftover) {
        emitAcpEvent({
          type: 'input-delivered',
          sessionId,
          inputId: item.inputId,
          item
        })
      }
      emitQueueSnapshot(session)
    }
    // 本轮收尾后统一在这里续跑，任何调用点都不会漏。
    // 用微任务而不是同步：让调用方的 await 先返回，同时仍然早于任何新的 I/O 事件，
    // 因此不会与「用户紧接着又发一条」撞车。
    queueMicrotask(() => drainAfterRun(session, connection))
  }
}

function imagesOfBlocks(
  blocks: AcpPromptBlock[]
): Array<{ data: string; mimeType: string; name?: string }> | undefined {
  const imgs = blocks
    .filter((b): b is Extract<AcpPromptBlock, { type: 'image' }> => b.type === 'image')
    .map((b) => ({
      data: b.data,
      mimeType: b.mimeType,
      ...(b.name ? { name: b.name } : {})
    }))
  return imgs.length > 0 ? imgs : undefined
}

function buildQueuedItem(
  inputId: string,
  blocks: AcpPromptBlock[],
  disposition: AcpInputDisposition,
  meta?: AcpPromptMeta
): AcpQueuedInputItem {
  const source: AcpPromptSource = meta?.source ?? 'user'
  const channel: AcpInputChannel =
    meta?.channel ?? (source === 'user' ? 'desktop' : source === 'remote' ? 'web' : 'system')
  const images = imagesOfBlocks(blocks)
  const item: AcpQueuedInputItem = {
    inputId,
    text: meta?.displayText?.trim() ? meta.displayText : textOfBlocks(blocks),
    source,
    channel,
    disposition,
    at: Date.now()
  }
  if (images) item.images = images
  if (meta?.channelLabel) item.channelLabel = meta.channelLabel
  return item
}

function isUserFacingQueueSource(source: AcpPromptSource | undefined): boolean {
  const s = source ?? 'user'
  return s === 'user' || s === 'remote'
}

/** 推送当前会话的权威排队列表快照（agentQueuedMeta + queuedInputs 有序合并，仅含用户/远程来源） */
function emitQueueSnapshot(session: SessionRuntime): void {
  const items: AcpQueuedInputItem[] = [
    ...session.agentQueuedMeta
      .filter((item) => isUserFacingQueueSource(item.source))
      .map((item) => ({
        ...item,
        editable: false,
        editing: false
      })),
    ...session.queuedInputs
      .filter((entry) => isUserFacingQueueSource(entry.item.source))
      .map((entry) => ({
        ...entry.item,
        editable: true,
        editing: session.editingInputId === entry.inputId
      }))
  ]
  emitAcpEvent({
    type: 'input-queue',
    sessionId: session.detail.sessionId,
    pending: items.length,
    items
  })
}

/** 本轮收尾后：先重开被硬打断的那一轮，再按序补发代排队的消息 */
function drainAfterRun(session: SessionRuntime, connection: AcpConnection): void {
  // 已经有新一轮在跑（比如用户刚好又发了一条）：交给那一轮的收尾去续跑，
  // 否则会出现两个 run 并行写同一个会话。
  if (session.prompting) return

  const restart = session.pendingRestart
  if (!restart) {
    if (session.queuedInputs.length === 0) return
    // 队首正被原地编辑锁定：暂缓出队，等用户保存或取消编辑解锁后再自动续跑
    if (session.editingInputId && session.queuedInputs[0].inputId === session.editingInputId) {
      return
    }
  }

  const queued = [...session.queuedInputs]
  session.pendingRestart = null
  session.queuedInputs = []

  const next = restart ?? queued[0]
  const rest = restart ? queued : queued.slice(1)
  session.queuedInputs = rest
  if (session.editingInputId === next.inputId) {
    session.editingInputId = null
  }

  emitQueueSnapshot(session)
  emitAcpEvent({
    type: 'input-delivered',
    sessionId: session.detail.sessionId,
    inputId: next.inputId,
    item: next.item
  })
  emitAcpEvent({
    type: 'input-ack',
    sessionId: session.detail.sessionId,
    inputId: next.inputId,
    disposition: 'started'
  })
  void startRun(session, connection, next.blocks, next.meta).catch((error) => {
    console.warn('[acp] 续跑失败:', error)
  })
}

/**
 * 发起一轮对话。会话忙时不再报错，而是转成「对话中插话」交给 Agent 自己决定怎么接。
 */
export async function sendPrompt(
  sessionId: string,
  blocks: AcpPromptBlock[],
  meta?: AcpPromptMeta
): Promise<{ stopReason: StopReason }> {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`会话不存在: ${sessionId}`)
  const runtime = agents.get(session.agentId)
  const connection = runtime ? requireConnection(runtime) : null
  if (!connection) throw new Error('Agent 未连接')
  if (blocks.length === 0) throw new Error('提示词内容为空')

  if (session.prompting) {
    // 忙时不拒绝、且默认不打断当前轮次（严格 FIFO 排队）。
    // 这一轮的所有权仍在先前那次调用上，这里立刻返回，不阻塞调用方。
    await submitInput(sessionId, blocks, 'defer', undefined, meta)
    return { stopReason: 'end_turn' as StopReason }
  }

  return await startRun(session, connection, blocks, meta)
}

/**
 * 对话中随时投一条用户消息，永不拒绝、永不丢：
 * - 空闲 → 直接开新一轮
 * - 忙   → 走 ACP 扩展 `mir/session/submit_input`，由 Agent 自己决定打断 / 插话 / 排队
 * - Agent 不支持扩展 → 主进程代排队，本轮结束后按序补发
 */
export async function submitInput(
  sessionId: string,
  blocks: AcpPromptBlock[],
  mode: AcpInputMode = 'auto',
  inputId: string = newInputId(),
  meta?: AcpPromptMeta
): Promise<AcpSubmitInputResult> {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`会话不存在: ${sessionId}`)
  const runtime = agents.get(session.agentId)
  const connection = runtime ? requireConnection(runtime) : null
  if (!connection) throw new Error('Agent 未连接')
  if (blocks.length === 0) throw new Error('提示词内容为空')

  // Mir 全局主会话（assistant-main）在忙碌时默认采用严格 FIFO 排队（defer），
  // 避免桌面端默认 mode='auto' 被下游 Agent 判定为 steer 而打断/插话当前轮次；
  // 若调用方显式指定 'steer' 或 'preempt'，则尊重显式意图。
  const effectiveMode: AcpInputMode =
    session.detail.role === 'assistant-main' && mode === 'auto' ? 'defer' : mode

  if (!session.prompting) {
    if (session.queuedInputs.length > 0) {
      if (effectiveMode === 'preempt') {
        // 保留未消费的 queuedInputs（如队首处于编辑锁暂缓出队），直接开跑新消息，
        // 本轮结束后由 drainAfterRun 继续按序消费队列。
        emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'started' })
        void startRun(session, connection, blocks, meta).catch((error) => {
          console.warn('[acp] 发起对话失败:', error)
        })
        return { inputId, disposition: 'started' }
      }
      // 存在未消费队列时绝不清空：将新消息追加到队尾，若队首未锁定则尝试自动出队
      ensureTitleFromPrompt(session, blocks)
      const queuedItem = buildQueuedItem(inputId, blocks, 'deferred', meta)
      queuedItem.editable = true
      session.queuedInputs.push({ inputId, blocks, meta, item: queuedItem })
      if (isUserFacingQueueSource(meta?.source)) {
        emitQueueSnapshot(session)
      } else if (meta?.source === 'assistant-wake' || meta?.source === 'worker-dispatch') {
        const wakeDetail = textOfBlocks(blocks)
        emitAcpEvent({
          type: 'notice',
          level: 'info',
          sessionId,
          message: meta.wakeLabel || '后台任务通知已排队等待本轮结束',
          ...(wakeDetail ? { wakeDetail } : {})
        })
      }
      const note = '已排队，做完本轮接着看'
      emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'deferred', note })
      scheduleDrainIfIdle(session)
      return { inputId, disposition: 'deferred', note }
    }

    const hadPendingQueue =
      session.pendingRestart !== null ||
      session.agentQueuedMeta.length > 0 ||
      session.editingInputId !== null
    session.pendingRestart = null
    session.agentQueuedMeta = []
    session.editingInputId = null
    if (hadPendingQueue) {
      emitQueueSnapshot(session)
    }
    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'started' })
    void startRun(session, connection, blocks, meta).catch((error) => {
      console.warn('[acp] 发起对话失败:', error)
    })
    return { inputId, disposition: 'started' }
  }

  ensureTitleFromPrompt(session, blocks)

  // 单源排队：effectiveMode === 'defer' 统一收口到主进程 session.queuedInputs，
  // 不再提前通过 EXT_SUBMIT_INPUT 交给 Agent 内核 followUp，从而支持编辑、重排、单条撤回、插队。
  if (effectiveMode === 'defer') {
    const queuedItem = buildQueuedItem(inputId, blocks, 'deferred', meta)
    queuedItem.editable = true
    session.queuedInputs.push({ inputId, blocks, meta, item: queuedItem })
    if (isUserFacingQueueSource(meta?.source)) {
      emitQueueSnapshot(session)
    } else if (meta?.source === 'assistant-wake' || meta?.source === 'worker-dispatch') {
      const wakeDetail = textOfBlocks(blocks)
      emitAcpEvent({
        type: 'notice',
        level: 'info',
        sessionId,
        message: meta.wakeLabel || '后台任务通知已排队等待本轮结束',
        ...(wakeDetail ? { wakeDetail } : {})
      })
    }
    const note = '已排队，做完本轮接着看'
    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'deferred', note })
    return { inputId, disposition: 'deferred', note }
  }

  // 强制打断（preempt）：走 pendingRestart + cancel，保留其余 queuedInputs 原样继续等待。
  if (effectiveMode === 'preempt') {
    const preemptItem = buildQueuedItem(inputId, blocks, 'preempted', meta)
    preemptItem.editable = true
    if (session.pendingRestart) {
      session.queuedInputs.unshift(session.pendingRestart)
    }
    session.pendingRestart = { inputId, blocks, meta, item: preemptItem }
    emitQueueSnapshot(session)
    const note = '已打断，做完这一步就按新消息重来。'
    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'preempted', note })
    try {
      await connection.cancel({ sessionId })
    } catch {
      // 忽略：本轮可能已经结束
    }
    return { inputId, disposition: 'preempted', note }
  }

  // Agent 不支持扩展：降级为主进程排队，不打断当前轮次。
  if (session.steeringUnsupported) {
    const queuedItem = buildQueuedItem(inputId, blocks, 'queued', meta)
    queuedItem.editable = true
    session.queuedInputs.push({ inputId, blocks, meta, item: queuedItem })
    if (isUserFacingQueueSource(meta?.source)) {
      emitQueueSnapshot(session)
    }
    const note = '已排队，做完本轮接着看'
    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'queued', note })
    return { inputId, disposition: 'queued', note }
  }

  try {
    const raw = (await connection.extMethod(EXT_SUBMIT_INPUT, {
      sessionId,
      inputId,
      mode: effectiveMode,
      prompt: blocks.map(toContentBlock)
    })) as { inputId?: string; disposition?: AcpInputDisposition; note?: string }

    const disposition = raw?.disposition ?? 'queued'
    const note = typeof raw?.note === 'string' ? raw.note : undefined
    const queuedItem = buildQueuedItem(inputId, blocks, disposition, meta)

    if (disposition === 'preempted') {
      if (session.pendingRestart) {
        session.queuedInputs.unshift(session.pendingRestart)
      }
      queuedItem.editable = true
      session.pendingRestart = { inputId, blocks, meta, item: queuedItem }
      emitQueueSnapshot(session)
    } else if (disposition === 'started') {
      session.pendingRestart = { inputId, blocks, meta, item: queuedItem }
    } else {
      if (meta?.source === 'remote') {
        session.activeTurnHasRemoteInput = true
      } else if (
        meta?.source === 'user' &&
        (disposition === 'steered' || disposition === 'deferred' || disposition === 'queued')
      ) {
        const preview = summarizeBlocksForQuote(blocks)
        if (preview) {
          if (!session.activeTurnDesktopPrompts) session.activeTurnDesktopPrompts = []
          session.activeTurnDesktopPrompts.push(preview)
        }
      }
      if (isUserFacingQueueSource(meta?.source)) {
        queuedItem.editable = false
        session.agentQueuedMeta.push(queuedItem)
        emitQueueSnapshot(session)
      }
      if (meta?.source === 'assistant-wake' || meta?.source === 'worker-dispatch') {
        // 忙时被 steered/deferred 插入本轮时，仍发一个轻量 notice，让前端在当前/后续可见明确唤醒分隔，不致漏掉
        const wakeDetail = textOfBlocks(blocks)
        emitAcpEvent({
          type: 'notice',
          level: 'info',
          sessionId,
          message: meta.wakeLabel || '后台任务通知已排队等待本轮结束',
          ...(wakeDetail ? { wakeDetail } : {})
        })
      }
    }

    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition, note })
    return { inputId, disposition, note }
  } catch (error) {
    // Agent 不认识这个扩展方法（或中途出错）：降级为主进程排队，绝不丢消息
    session.steeringUnsupported = true
    const queuedItem = buildQueuedItem(inputId, blocks, 'queued', meta)
    queuedItem.editable = true
    session.queuedInputs.push({ inputId, blocks, meta, item: queuedItem })
    if (isUserFacingQueueSource(meta?.source)) {
      emitQueueSnapshot(session)
    }
    const note = '已排队，做完本轮接着看'
    emitAcpEvent({ type: 'input-ack', sessionId, inputId, disposition: 'queued', note })
    debugOnce(`submit_input 降级排队: ${errorMessage(error)}`)
    return { inputId, disposition: 'queued', note }
  }
}

/** 撤回还没送达模型的插话 */
export async function withdrawInputs(sessionId: string): Promise<{ withdrawn: string[] }> {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`会话不存在: ${sessionId}`)
  const runtime = agents.get(session.agentId)
  const connection = runtime?.connection

  const local = [...session.queuedInputs]
  session.queuedInputs = []
  const hadRestart = Boolean(session.pendingRestart)
  session.pendingRestart = null
  session.agentQueuedMeta = []
  session.editingInputId = null
  const withdrawn = local.map((item) => textOfBlocks(item.blocks)).filter(Boolean)
  if (hadRestart) withdrawn.push('(正在重开的那一轮)')

  if (connection && !session.steeringUnsupported) {
    try {
      const raw = (await connection.extMethod(EXT_WITHDRAW_INPUT, { sessionId })) as {
        withdrawn?: string[]
      }
      if (Array.isArray(raw?.withdrawn)) withdrawn.push(...raw.withdrawn)
    } catch {
      session.steeringUnsupported = true
    }
  }
  emitQueueSnapshot(session)
  return { withdrawn }
}

function scheduleDrainIfIdle(session: SessionRuntime): void {
  if (session.prompting || session.queuedInputs.length === 0) return
  const runtime = agents.get(session.agentId)
  const connection = runtime?.connection
  if (!connection) return
  queueMicrotask(() => drainAfterRun(session, connection))
}

/** 原子移除主进程托管队列中的单条消息 */
export function removeQueuedInput(sessionId: string, inputId: string): AcpQueueActionResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, reason: 'session_missing' }
  const idx = session.queuedInputs.findIndex((entry) => entry.inputId === inputId)
  if (idx < 0) {
    if (session.agentQueuedMeta.some((item) => item.inputId === inputId)) {
      return { ok: false, reason: 'not_editable' }
    }
    return { ok: false, reason: 'not_found' }
  }
  session.queuedInputs.splice(idx, 1)
  if (session.editingInputId === inputId) {
    session.editingInputId = null
  }
  emitQueueSnapshot(session)
  scheduleDrainIfIdle(session)
  return { ok: true }
}

/** 原子更新主进程托管队列中单条消息的文本（保留所有图片 / resource_link 等非文本块） */
export function updateQueuedInput(
  sessionId: string,
  inputId: string,
  text: string
): AcpQueueActionResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, reason: 'session_missing' }
  const entry = session.queuedInputs.find((e) => e.inputId === inputId)
  if (!entry) {
    if (session.agentQueuedMeta.some((item) => item.inputId === inputId)) {
      return { ok: false, reason: 'not_editable' }
    }
    return { ok: false, reason: 'not_found' }
  }
  const trimmed = text.trim()
  const nonTextBlocks = entry.blocks.filter((b) => b.type !== 'text')
  if (!trimmed && nonTextBlocks.length === 0) {
    return { ok: false, reason: 'empty_content' }
  }
  const nextBlocks: AcpPromptBlock[] = []
  if (trimmed) {
    nextBlocks.push({ type: 'text', text: trimmed })
  }
  nextBlocks.push(...nonTextBlocks)
  entry.blocks = nextBlocks
  entry.item.text = trimmed
  if (entry.meta && entry.meta.displayText !== undefined) {
    entry.meta = { ...entry.meta, displayText: trimmed }
  }
  if (session.editingInputId === inputId) {
    session.editingInputId = null
  }
  emitQueueSnapshot(session)
  scheduleDrainIfIdle(session)
  return { ok: true }
}

/** 原子重排主进程托管队列（并发新入队且不在 orderedInputIds 中的条目保留在末尾） */
export function reorderQueuedInputs(
  sessionId: string,
  orderedInputIds: string[]
): AcpQueueActionResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, reason: 'session_missing' }
  if (session.queuedInputs.length <= 1) {
    return { ok: true }
  }
  const byId = new Map<string, QueuedPromptEntry>()
  for (const entry of session.queuedInputs) {
    byId.set(entry.inputId, entry)
  }
  const reordered: QueuedPromptEntry[] = []
  const seen = new Set<string>()
  for (const id of orderedInputIds) {
    if (seen.has(id)) continue
    const entry = byId.get(id)
    if (entry) {
      reordered.push(entry)
      seen.add(id)
    }
  }
  for (const entry of session.queuedInputs) {
    if (!seen.has(entry.inputId)) {
      reordered.push(entry)
    }
  }
  session.queuedInputs = reordered
  emitQueueSnapshot(session)
  scheduleDrainIfIdle(session)
  return { ok: true }
}

/** 原子插队：立即发送指定排队项（若当前正在推理，则打断当前轮次并保留其余队列） */
export async function promoteQueuedInput(
  sessionId: string,
  inputId: string
): Promise<AcpQueueActionResult> {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, reason: 'session_missing' }
  const runtime = agents.get(session.agentId)
  const connection = runtime ? requireConnection(runtime) : null
  if (!connection) return { ok: false, reason: 'session_missing' }

  const idx = session.queuedInputs.findIndex((entry) => entry.inputId === inputId)
  if (idx < 0) {
    if (session.agentQueuedMeta.some((item) => item.inputId === inputId)) {
      return { ok: false, reason: 'not_editable' }
    }
    return { ok: false, reason: 'not_found' }
  }

  const [target] = session.queuedInputs.splice(idx, 1)
  if (session.editingInputId === inputId) {
    session.editingInputId = null
  }

  if (session.prompting) {
    if (session.pendingRestart) {
      session.queuedInputs.unshift(session.pendingRestart)
    }
    target.item.disposition = 'preempted'
    session.pendingRestart = target
    emitQueueSnapshot(session)
    try {
      await connection.cancel({ sessionId })
    } catch {
      // 忽略：本轮可能已经结束
    }
    return { ok: true }
  }

  emitQueueSnapshot(session)
  emitAcpEvent({
    type: 'input-delivered',
    sessionId,
    inputId: target.inputId,
    item: target.item
  })
  emitAcpEvent({
    type: 'input-ack',
    sessionId,
    inputId: target.inputId,
    disposition: 'started'
  })
  void startRun(session, connection, target.blocks, target.meta).catch((error) => {
    console.warn('[acp] 插队启动失败:', error)
  })
  return { ok: true }
}

/** 设置或清除排队项的原地编辑锁；解锁后若空闲且队列非空则自动续跑 */
export function setQueuedInputEditing(
  sessionId: string,
  inputId: string,
  editing: boolean
): AcpQueueActionResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, reason: 'session_missing' }

  if (editing) {
    const exists = session.queuedInputs.some((entry) => entry.inputId === inputId)
    if (!exists) {
      if (session.agentQueuedMeta.some((item) => item.inputId === inputId)) {
        return { ok: false, reason: 'not_editable' }
      }
      return { ok: false, reason: 'not_found' }
    }
    session.editingInputId = inputId
    emitQueueSnapshot(session)
    return { ok: true }
  }

  if (session.editingInputId === inputId || !inputId) {
    session.editingInputId = null
    emitQueueSnapshot(session)
    scheduleDrainIfIdle(session)
  }
  return { ok: true }
}

function textOfBlocks(blocks: AcpPromptBlock[]): string {
  return blocks
    .filter((b): b is Extract<AcpPromptBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .trim()
}

const QUOTE_PREVIEW_MAX_CHARS = 120

function truncateQuotePreview(str: string, maxChars = QUOTE_PREVIEW_MAX_CHARS): string {
  const chars = Array.from(str)
  if (chars.length <= maxChars) return str
  return `${chars.slice(0, maxChars).join('')}…`
}

export function summarizeBlocksForQuote(blocks: AcpPromptBlock[]): string {
  const text = blocks
    .filter((b): b is Extract<AcpPromptBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()

  const imageCount = blocks.filter((b) => b.type === 'image').length
  const imageTag = imageCount > 1 ? `[图片×${imageCount}]` : imageCount === 1 ? '[图片]' : ''

  let summary = ''
  if (text && imageTag) {
    summary = `${text} ${imageTag}`
  } else if (text) {
    summary = text
  } else if (imageTag) {
    summary = imageTag
  } else {
    const resource = blocks.find(
      (b): b is Extract<AcpPromptBlock, { type: 'resource_link' }> => b.type === 'resource_link'
    )
    if (resource) {
      const name = resource.name?.trim()
      summary = name ? `[文件: ${name}]` : '[附件]'
    }
  }

  return summary ? truncateQuotePreview(summary) : ''
}

function mergeDesktopPromptPreviews(previews?: string[]): string {
  if (!previews || previews.length === 0) return ''
  const nonEmpty = previews.map((p) => p.trim()).filter(Boolean)
  if (nonEmpty.length === 0) return ''
  return truncateQuotePreview(nonEmpty.join(' / '))
}

const warnedOnce = new Set<string>()
function debugOnce(message: string): void {
  if (warnedOnce.has(message)) return
  warnedOnce.add(message)
  console.warn('[acp]', message)
}

/** 远程执行面的 handler 依赖（惰性取池：ssh2 只在真要跑远程操作时才解析）。 */
function remoteHandlerDeps(runtime: AgentRuntime): {
  pool: ReturnType<typeof getRemotePool>
  files: ReturnType<typeof getRemoteFileSystem>
  push: RemotePushChannel
  ensureConnected: (poolKey: string) => Promise<void>
} {
  return {
    pool: getRemotePool(),
    files: getRemoteFileSystem(),
    push: { notify: (method, params) => runtime.push?.notify(method, params) },
    // 未连接时由主进程按需自动连一次（有预算、可失败、绝不绕过主机指纹确认）。
    ensureConnected: async (poolKey: string) => {
      const result = await ensureRemoteConnected(poolKey)
      if (!result.ok) throw new Error(result.error ?? '远程连接不可用')
    }
  }
}

/** Agent → 客户端的扩展通知（插话回执 / 送达 / 队列 / 重试状态） */
export function applyExtNotification(method: string, params: Record<string, unknown>): void {
  // 远程执行面的通知没有 sessionId（只有 execId），必须在 sessionId 守卫之前分流。
  if (method.startsWith(REMOTE_EXT_PREFIX)) {
    try {
      handleRemoteExtNotification(method, params ?? {})
    } catch (error) {
      console.warn('[acp] 远程扩展通知处理失败：' + String((error as Error)?.message ?? error))
    }
    return
  }
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) return
  if (method === EXT_INPUT_DELIVERED) {
    const inputId = typeof params.inputId === 'string' ? params.inputId : ''
    if (!inputId) return
    const session = sessions.get(sessionId)
    let item: AcpQueuedInputItem | undefined
    if (session) {
      const idx = session.agentQueuedMeta.findIndex((entry) => entry.inputId === inputId)
      if (idx >= 0) {
        ;[item] = session.agentQueuedMeta.splice(idx, 1)
      }
    }
    emitAcpEvent({
      type: 'input-delivered',
      sessionId,
      inputId,
      ...(item ? { item } : {})
    })
    if (session) {
      emitQueueSnapshot(session)
    }
    return
  }
  if (method === EXT_INPUT_QUEUE) {
    const session = sessions.get(sessionId)
    if (session) {
      // 以主进程权威快照为准，附带完整 items
      emitQueueSnapshot(session)
    } else {
      const pending = typeof params.pending === 'number' ? params.pending : 0
      emitAcpEvent({ type: 'input-queue', sessionId, pending })
    }
    return
  }
  if (method === EXT_RETRY_STATUS) {
    const session = sessions.get(sessionId)
    if (!session) return
    const retrying = Boolean(params.retrying)
    session.lastActivityAt = Date.now()
    if (retrying) {
      session.retryInfo = {
        attempt: typeof params.attempt === 'number' ? params.attempt : 1,
        maxAttempts: typeof params.maxAttempts === 'number' ? params.maxAttempts : 4,
        nextRetryAt: typeof params.nextRetryAt === 'number' ? params.nextRetryAt : Date.now(),
        lastError: typeof params.lastError === 'string' ? params.lastError : ''
      }
    } else {
      session.retryInfo = undefined
    }
    recomputeRunState(session)
    scheduleAgentMonitorBroadcast(true)
  }
}

/**
 * 立即重试：
 * - 若会话正在等待 L2 退避，通知 Agent 立刻跳过等待开跑；
 * - 若会话已因错误停止且保留了上一轮提示词，自动重跑续接。
 */
export async function retrySessionNow(sessionId: string): Promise<AgentRetryNowResult> {
  const session = sessions.get(sessionId)
  if (!session) {
    throw new Error(`会话不存在: ${sessionId}`)
  }
  const runtime = agents.get(session.agentId)
  const connection = runtime?.connection

  if (session.prompting && session.retryInfo && connection) {
    try {
      const res = (await connection.extMethod(EXT_RETRY_NOW, { sessionId })) as { skipped?: boolean }
      if (res?.skipped) {
        session.retryInfo = undefined
        session.lastActivityAt = Date.now()
        recomputeRunState(session)
        scheduleAgentMonitorBroadcast(true)
        return { ok: true, sessionId, action: 'skipped_wait', message: '已跳过等待，立即开始重试' }
      }
    } catch {
      // Agent 不支持扩展或已脱离等待，回落下面分支
    }
  }

  if (!session.prompting && session.runState === 'error' && connection) {
    const blocks: AcpPromptBlock[] =
      session.lastBlocks && session.lastBlocks.length > 0
        ? session.lastBlocks
        : [{ type: 'text', text: '模型调用刚才因异常中断，请从刚才中断处继续完成剩余任务。' }]
    session.error = undefined
    session.retryInfo = undefined
    recomputeRunState(session)
    scheduleAgentMonitorBroadcast(true)
    void startRun(session, connection, blocks, session.lastMeta).catch((err) => {
      console.warn('[acp] retrySessionNow restart failed:', err)
    })
    return { ok: true, sessionId, action: 'restarted', message: '已重新发起中断轮次' }
  }

  return { ok: false, sessionId, action: 'noop', message: '当前会话未处于等待重试或异常状态' }
}

export async function cancelPrompt(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId)
  if (!session) return
  const connection = agents.get(session.agentId)?.connection
  if (!connection) return
  try {
    await connection.cancel({ sessionId })
  } catch {
    // 连接已断开时忽略
  }
}

/* -------------------------------------------------------------------------- */
/* 会话配置                                                                    */
/* -------------------------------------------------------------------------- */

function emitConfigUpdate(sessionId: string, configOptions: SessionConfigOption[]): void {
  emitAcpEvent({
    type: 'session-update',
    sessionId,
    update: { sessionUpdate: 'config_option_update', configOptions }
  })
}

function emitModeUpdate(sessionId: string, currentModeId: string): void {
  emitAcpEvent({
    type: 'session-update',
    sessionId,
    update: { sessionUpdate: 'current_mode_update', currentModeId }
  })
}

function requireSession(sessionId: string): SessionRuntime {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`会话不存在: ${sessionId}`)
  return session
}

export async function setConfigOption(
  sessionId: string,
  configId: string,
  value: string | boolean
): Promise<SessionConfigOption[]> {
  const session = requireSession(sessionId)
  const runtime = agents.get(session.agentId)
  if (!runtime) throw new Error('Agent 未连接')
  const connection = requireConnection(runtime)

  // 布尔型配置项在协议里是带 type 判别的联合，不能直接塞 { value: boolean }
  const request =
    typeof value === 'boolean'
      ? { sessionId, configId, type: 'boolean' as const, value }
      : { sessionId, configId, value }
  const response = await connection.setSessionConfigOption(request)
  const option = session.detail.configOptions?.find((item) => item.id === configId)
  session.detail.configOptions = response.configOptions
  emitConfigUpdate(sessionId, response.configOptions)
  if (option && isRememberedOption(option) && !skipsRememberedOption(session.agentId, option)) {
    rememberConfigValue(session.agentId, configId, value)
  }
  return response.configOptions
}

export async function setMode(sessionId: string, modeId: string): Promise<void> {
  const session = requireSession(sessionId)
  const runtime = agents.get(session.agentId)
  if (!runtime) throw new Error('Agent 未连接')
  const connection = requireConnection(runtime)

  const modeOption = findSelectOption(
    session.detail.configOptions,
    (option) => option.category === 'mode' || option.id === 'mode'
  )

  if (modeOption) {
    const response = await connection.setSessionConfigOption({
      sessionId,
      configId: modeOption.id,
      value: modeId
    })
    session.detail.configOptions = response.configOptions
    emitConfigUpdate(sessionId, response.configOptions)
    rememberConfigValue(session.agentId, modeOption.id, modeId)
  } else {
    await connection.setSessionMode({ sessionId, modeId })
  }
  rememberMode(session.agentId, modeId)

  if (session.detail.modes) {
    session.detail.modes = { ...session.detail.modes, currentModeId: modeId }
  }
  session.detail.updatedAt = Date.now()
  emitModeUpdate(sessionId, modeId)
}

export async function setModel(sessionId: string, modelId: string): Promise<void> {
  const session = requireSession(sessionId)
  const runtime = agents.get(session.agentId)
  if (!runtime) throw new Error('Agent 未连接')
  const connection = requireConnection(runtime)

  const modelOption = findSelectOption(
    session.detail.configOptions,
    (option) => option.category === 'model' || option.id === 'model'
  )

  if (modelOption) {
    const response = await connection.setSessionConfigOption({
      sessionId,
      configId: modelOption.id,
      value: modelId
    })
    session.detail.configOptions = response.configOptions
    emitConfigUpdate(sessionId, response.configOptions)
    rememberConfigValue(session.agentId, modelOption.id, modelId)
    rememberModel(session.agentId, modelId)
    return
  }

  if (typeof connection.unstable_setSessionModel === 'function') {
    await connection.unstable_setSessionModel({ sessionId, modelId })
    rememberModel(session.agentId, modelId)
    return
  }

  throw new Error(`${runtime.config.name} 不支持切换模型`)
}

/* -------------------------------------------------------------------------- */
/* MIR Harness 配置热刷新（mir/config/reload）                                   */
/* -------------------------------------------------------------------------- */

/** 连续保存设置时的合并防抖窗口（毫秒）：防抖窗口内的多次保存只发一轮通知 */
const HARNESS_CONFIG_REFRESH_DEBOUNCE_MS = 150
/** 只有内置 MIR Harness 认识 mir/config/reload，不要广播给其它 ACP Agent */
const HARNESS_AGENT_ID = 'mir-harness'

const harnessConfigRefresh = {
  timer: null as NodeJS.Timeout | null,
  sessionIds: new Set<string>(),
  refreshAll: false,
  inFlight: null as Promise<void> | null
}

async function sendHarnessConfigReload(refreshAll: boolean, sessionIds: Set<string>): Promise<void> {
  const targets: Array<{ sessionId: string; connection: AcpConnection }> = []
  for (const session of sessions.values()) {
    if (session.agentId !== HARNESS_AGENT_ID) continue
    const sessionId = session.detail.sessionId
    if (!refreshAll && !sessionIds.has(sessionId)) continue
    const connection = agents.get(session.agentId)?.connection
    if (!connection) continue
    targets.push({ sessionId, connection })
  }
  await Promise.all(
    targets.map(async ({ sessionId, connection }) => {
      try {
        await connection.extNotification(EXT_CONFIG_RELOAD, { sessionId })
      } catch (error) {
        // 老版本 / 断开中的 Agent 不认识该通知：逐条静默失败，绝不阻塞保存
        debugOnce(`mir/config/reload ${sessionId} 失败: ${errorMessage(error)}`)
      }
    })
  )
}

function drainHarnessSessionConfigRefresh(): Promise<void> {
  if (harnessConfigRefresh.inFlight) return harnessConfigRefresh.inFlight
  if (!harnessConfigRefresh.refreshAll && harnessConfigRefresh.sessionIds.size === 0) {
    return Promise.resolve()
  }
  const refreshAll = harnessConfigRefresh.refreshAll
  const sessionIds = new Set(harnessConfigRefresh.sessionIds)
  harnessConfigRefresh.refreshAll = false
  harnessConfigRefresh.sessionIds.clear()

  const run = sendHarnessConfigReload(refreshAll, sessionIds).finally(() => {
    harnessConfigRefresh.inFlight = null
    // 发送期间又攒下了新的刷新请求：定时器还没触发就交给定时器，已触发过则立刻补一轮
    if (
      !harnessConfigRefresh.timer &&
      (harnessConfigRefresh.refreshAll || harnessConfigRefresh.sessionIds.size > 0)
    ) {
      void drainHarnessSessionConfigRefresh()
    }
  })
  harnessConfigRefresh.inFlight = run
  return run
}

/**
 * MIR 设置里保存了 MIR Harness 配置后调用：通知运行中的 mir-harness 会话
 * 重读配置并推新的 configOptions（修复「改完模型设置，harness 模型列表不刷新，需重启」）。
 * 不重建 runtime、不走 setConfigOption（避免污染 sessionPrefs）；防抖 + in-flight 合并，
 * 连续保存只发一轮；逐条 try/catch 静默失败，向前兼容旧 Agent。
 */
export function refreshHarnessSessionConfig(sessionId?: string): void {
  if (typeof sessionId === 'string' && sessionId) {
    harnessConfigRefresh.sessionIds.add(sessionId)
  } else {
    harnessConfigRefresh.refreshAll = true
  }
  if (harnessConfigRefresh.timer) clearTimeout(harnessConfigRefresh.timer)
  harnessConfigRefresh.timer = setTimeout(() => {
    harnessConfigRefresh.timer = null
    void drainHarnessSessionConfigRefresh()
  }, HARNESS_CONFIG_REFRESH_DEBOUNCE_MS)
  if (typeof harnessConfigRefresh.timer.unref === 'function') harnessConfigRefresh.timer.unref()
}

/* -------------------------------------------------------------------------- */
/* session/update 归约                                                          */
/* -------------------------------------------------------------------------- */

export function applySessionUpdate(notification: SessionNotification): void {
  const session = sessions.get(notification.sessionId)
  if (!session) {
    bufferSessionUpdate(notification)
    return
  }

  const update = notification.update
  let patch: Partial<AcpSessionSummary> | undefined
  let monitorChanged = false
  let monitorImmediate = false

  session.lastActivityAt = Date.now()

  switch (update.sessionUpdate) {
    case 'agent_thought_chunk': {
      monitorChanged = true
      break
    }
    case 'agent_message_chunk': {
      if (session.capturingFirstReply && update.content.type === 'text' && update.content.text) {
        if (session.firstAssistantReplyBuffer.length < 1200) {
          session.firstAssistantReplyBuffer += update.content.text
        }
      }
      monitorChanged = true
      break
    }
    case 'tool_call': {
      const title = (update.title || update.toolCallId || '').trim()
      if (update.status === 'completed' || update.status === 'failed') {
        if (session.currentTool) session.currentTool = undefined
      } else if (title) {
        session.currentTool = title
      }
      monitorChanged = true
      monitorImmediate = true
      break
    }
    case 'tool_call_update': {
      if (update.status === 'completed' || update.status === 'failed') {
        session.currentTool = undefined
        monitorImmediate = true
      } else if (update.title) {
        session.currentTool = update.title
      }
      monitorChanged = true
      break
    }
    case 'available_commands_update':
      session.detail.availableCommands = update.availableCommands
      break
    case 'config_option_update':
      session.detail.configOptions = update.configOptions
      break
    case 'current_mode_update':
      if (session.detail.modes) {
        session.detail.modes = { ...session.detail.modes, currentModeId: update.currentModeId }
      }
      break
    case 'session_info_update': {
      const isMain = session.detail.role === 'assistant-main'
      if (!isMain && update.title !== undefined) {
        if (update.title === null || update.title === '') delete session.detail.title
        else if (!session.titleCustomized) session.detail.title = update.title
      }
      if (update.updatedAt) {
        const parsed = Date.parse(update.updatedAt)
        session.detail.updatedAt = Number.isFinite(parsed) ? parsed : Date.now()
      } else {
        session.detail.updatedAt = Date.now()
      }
      patch = isMain
        ? { updatedAt: session.detail.updatedAt }
        : { title: session.detail.title, updatedAt: session.detail.updatedAt }
      break
    }
    case 'usage_update': {
      const meta = (update._meta ?? null) as Record<string, unknown> | null
      const nonNegInt = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
      const totalInputTokens = nonNegInt(meta?.totalInputTokens)
      const totalOutputTokens = nonNegInt(meta?.totalOutputTokens)
      const totalTokens =
        nonNegInt(meta?.totalTokens) ??
        (totalInputTokens !== undefined || totalOutputTokens !== undefined
          ? (totalInputTokens ?? 0) + (totalOutputTokens ?? 0)
          : undefined)
      const totalCalls = nonNegInt(meta?.totalCalls)
      const totalUncachedInputTokens = nonNegInt(meta?.totalUncachedInputTokens)
      const totalCacheReadTokens = nonNegInt(meta?.totalCacheReadTokens)
      const totalCacheWriteTokens = nonNegInt(meta?.totalCacheWriteTokens)
      const totalThinkingTokens = nonNegInt(meta?.totalThinkingTokens)
      const totalTextOrToolTokens = nonNegInt(meta?.totalTextOrToolTokens)
      const lastStep =
        meta?.lastStep && typeof meta.lastStep === 'object' && !Array.isArray(meta.lastStep)
          ? (meta.lastStep as AcpStepMetrics)
          : undefined
      session.detail.usage = {
        used: update.used,
        size: update.size,
        cost: update.cost,
        ...(meta ? { _meta: meta as AcpUsageMeta } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
        ...(totalOutputTokens !== undefined ? { totalOutputTokens } : {}),
        ...(totalCalls !== undefined ? { totalCalls } : {}),
        ...(totalUncachedInputTokens !== undefined ? { totalUncachedInputTokens } : {}),
        ...(totalCacheReadTokens !== undefined ? { totalCacheReadTokens } : {}),
        ...(totalCacheWriteTokens !== undefined ? { totalCacheWriteTokens } : {}),
        ...(totalThinkingTokens !== undefined ? { totalThinkingTokens } : {}),
        ...(totalTextOrToolTokens !== undefined ? { totalTextOrToolTokens } : {}),
        ...(lastStep ? { lastStep } : {})
      }
      break
    }
    default: {
      if (session.detail.role !== 'assistant-main') {
        const derived = deriveTitle(update)
        if (derived && !session.detail.title) {
          session.detail.title = derived
          session.detail.firstPrompt = session.detail.firstPrompt ?? derived
          session.detail.updatedAt = Date.now()
          patch = {
            title: session.detail.title,
            firstPrompt: session.detail.firstPrompt,
            updatedAt: session.detail.updatedAt
          }
        }
      }
      break
    }
  }

  if (patch) {
    emitAcpEvent({ type: 'session-updated', sessionId: notification.sessionId, patch })
    patchHistory(session.agentId, notification.sessionId, {
      ...(session.detail.role !== 'assistant-main' && patch.title ? { title: patch.title } : {}),
      lastActiveAt: session.detail.updatedAt
    })
  }

  emitAcpEvent({ type: 'session-update', sessionId: notification.sessionId, update })
  if (monitorChanged) {
    // 历史回放期间（status === 'loading'）抑制 immediate 同步广播，避免数百条 tool_call 回放引发 monitor 广播洪峰
    const immediate = session.detail.status === 'loading' ? false : monitorImmediate
    scheduleAgentMonitorBroadcast(immediate)
  }
}

/* -------------------------------------------------------------------------- */
/* 列表 / 认证 / 快照                                                            */
/* -------------------------------------------------------------------------- */

export async function listSessions(agentId: string, cwd?: string): Promise<AcpRemoteSession[]> {
  const runtime = await ensureAgentConnected(agentId)
  if (!runtime.capabilities.listSessions) return []
  const connection = requireConnection(runtime)

  const response = await connection.listSessions(cwd ? { cwd } : {})
  const remote = response.sessions.map(toRemoteSession)
  reconcile(agentId, remote)
  return remote
}

export async function authenticate(agentId: string, methodId: string): Promise<AcpAuthMethod[]> {
  const runtime = await ensureAgentConnected(agentId)
  const connection = requireConnection(runtime)
  await connection.authenticate({ methodId })
  return runtime.authMethods
}

export function isSessionPrompting(sessionId: string): boolean {
  return Boolean(sessions.get(sessionId)?.prompting)
}

export function getSessionDetail(sessionId: string): AcpSessionDetail | undefined {
  const s = sessions.get(sessionId)
  return s ? { ...s.detail } : undefined
}

export function getState(): AcpStateSnapshot {
  const config = getAcpConfig()
  // 内置引擎 MIR Harness 不在 agents[] 里，但它有真实 runtime（pid / 会话数），
  // 设置页与监视器都要看到它，所以合成一份排在首位。
  const ids = [BUILTIN_HARNESS_AGENT_ID, ...config.agents.map((agent) => agent.id)]
  const infos = ids.map((agentId) => {
    const runtime = agents.get(agentId)
    return runtime ? toRuntimeInfo(runtime) : { agentId, status: 'idle' as const, sessionCount: 0 }
  })

  return {
    agents: infos,
    sessions: [...sessions.values()].map((session) => ({ ...session.detail })),
    permissions: getPendingPermissions()
  }
}

export function getAgents(): AcpAgentRuntimeInfo[] {
  return getState().agents
}

export function getHistory(): AcpHistoryEntry[] {
  return listHistory()
}

export interface AcpHistoryQueryOptions {
  query?: string
  role?: 'all' | AcpSessionRole
  archived?: 'all' | 'active' | 'archived'
  cwd?: string
  since?: number
  until?: number
  limit?: number
  offset?: number
}

export interface AcpHistoryQueryItem {
  sessionId: string
  agentId: string
  role: AcpSessionRole
  archived: boolean
  cwd: string
  title?: string
  firstPrompt?: string
  createdAt: number
  lastActiveAt: number
  snippet?: string
  matchedIn?: Array<'title' | 'firstPrompt' | 'cwd' | 'sessionId' | 'content'>
}

export interface AcpHistoryQueryResult {
  total: number
  offset: number
  limit: number
  hasMore: boolean
  items: AcpHistoryQueryItem[]
}

export async function queryHistory(opts: AcpHistoryQueryOptions = {}): Promise<AcpHistoryQueryResult> {
  const roleFilter = opts.role ?? 'all'
  const archivedFilter = opts.archived ?? 'all'
  const cwdFilter = typeof opts.cwd === 'string' ? opts.cwd.trim().toLowerCase() : ''
  const since = typeof opts.since === 'number' && Number.isFinite(opts.since) ? opts.since : undefined
  const until = typeof opts.until === 'number' && Number.isFinite(opts.until) ? opts.until : undefined
  const limit = Math.min(100, Math.max(1, Math.floor(typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 20)))
  const offset = Math.max(0, Math.floor(typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? opts.offset : 0))
  const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : ''

  // 先按结构化条件过滤（role / archived / cwd / since / until），按 lastActiveAt 降序
  const candidates = listHistory()
    .filter((entry) => {
      const entryRole = entry.role ?? inferSessionRole(entry.agentId, entry.cwd)
      if (roleFilter !== 'all' && entryRole !== roleFilter) return false
      const isArchived = Boolean(entry.archived)
      if (archivedFilter === 'active' && isArchived) return false
      if (archivedFilter === 'archived' && !isArchived) return false
      if (cwdFilter && !(entry.cwd || '').toLowerCase().includes(cwdFilter)) return false
      if (since !== undefined && entry.lastActiveAt < since) return false
      if (until !== undefined && entry.lastActiveAt > until) return false
      return true
    })
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)

  if (!q) {
    const sliced = candidates.slice(offset, offset + limit)
    return {
      total: candidates.length,
      offset,
      limit,
      hasMore: offset + sliced.length < candidates.length,
      items: sliced.map((entry) => ({
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        role: entry.role ?? inferSessionRole(entry.agentId, entry.cwd),
        archived: Boolean(entry.archived),
        cwd: entry.cwd,
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.firstPrompt ? { firstPrompt: entry.firstPrompt } : {}),
        createdAt: entry.createdAt,
        lastActiveAt: entry.lastActiveAt
      }))
    }
  }

  // 有关键词时：优先走 SQLite 全文索引（命中回读校验）；索引未就绪 / 不可用 / 查询不可表达时
  // 回退旧的文件扫描（searchChatContentsMap），排序与分页语义完全不变。
  const contentMatches = await searchChatContentsMapIndexed(q, candidates.map((c) => c.sessionId), searchChatContentsMap)

  const matched: AcpHistoryQueryItem[] = []
  for (const entry of candidates) {
    const matchedIn: Array<'title' | 'firstPrompt' | 'cwd' | 'sessionId' | 'content'> = []
    if (entry.title && entry.title.toLowerCase().includes(q)) matchedIn.push('title')
    if (entry.firstPrompt && entry.firstPrompt.toLowerCase().includes(q)) matchedIn.push('firstPrompt')
    if (entry.cwd && entry.cwd.toLowerCase().includes(q)) matchedIn.push('cwd')
    if (entry.sessionId.toLowerCase().includes(q)) matchedIn.push('sessionId')
    const contentMatch = contentMatches.get(entry.sessionId)
    if (contentMatch) matchedIn.push('content')

    if (matchedIn.length === 0) continue

    const snippet =
      contentMatch?.snippet ||
      (matchedIn.includes('title') ? entry.title : undefined) ||
      (matchedIn.includes('firstPrompt') ? entry.firstPrompt : undefined)

    matched.push({
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      role: entry.role ?? inferSessionRole(entry.agentId, entry.cwd),
      archived: Boolean(entry.archived),
      cwd: entry.cwd,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.firstPrompt ? { firstPrompt: entry.firstPrompt } : {}),
      createdAt: entry.createdAt,
      lastActiveAt: entry.lastActiveAt,
      ...(snippet ? { snippet } : {}),
      matchedIn
    })
  }

  const sliced = matched.slice(offset, offset + limit)
  return {
    total: matched.length,
    offset,
    limit,
    hasMore: offset + sliced.length < matched.length,
    items: sliced
  }
}

/** 只删除本地摘要；正在运行的会话保持不动（renderer 的 forget 也仅刷新历史列表） */
export async function forgetSession(agentId: string, sessionId: string): Promise<void> {
  removeHistory(agentId, sessionId)
  deleteChatItems(sessionId)
}

/** 归档或取消归档一条会话历史 */
export function archiveSession(agentId: string, sessionId: string, archived: boolean): AcpHistoryEntry | undefined {
  const updated = patchHistory(agentId, sessionId, {
    archived,
    ...(archived ? {} : { lastActiveAt: Date.now() })
  })
  if (updated) {
    emitAcpEvent({ type: 'history-updated', entry: updated })
  }
  return updated
}

/**
 * 为复用中的空闲 Worker 会话补齐任务标题（不置 titleCustomized，允许用户后续手动改名）。
 * 仅在会话尚无有效标题（或当前标题为脏标题/低质量标题）且未被用户手动改名时生效，并置 autoTitled = true。
 */
export function setSessionTaskTitle(sessionId: string, title: string): boolean {
  const trimmed = title.trim()
  if (!trimmed) return false
  const session = sessions.get(sessionId)
  if (!session || session.titleCustomized) return false

  const currentTitle = session.detail.title?.trim() || ''
  if (currentTitle && !isLowQualityGeneratedTitle(currentTitle)) {
    return false
  }

  const now = Date.now()
  session.detail.title = trimmed
  session.detail.updatedAt = now
  session.autoTitled = true

  emitAcpEvent({
    type: 'session-updated',
    sessionId,
    patch: {
      title: trimmed,
      updatedAt: now
    }
  })

  const updatedEntry = patchHistory(session.agentId, sessionId, {
    title: trimmed,
    lastActiveAt: now
  })
  if (updatedEntry) {
    emitAcpEvent({ type: 'history-updated', entry: updatedEntry })
  }
  scheduleAgentMonitorBroadcast(true)
  return true
}

/** 手动重命名会话：标记 titleCustomized = true，防止自动命名覆盖用户自定义标题 */
export function renameSession(agentId: string, sessionId: string, title: string): AcpHistoryEntry | undefined {
  const trimmed = title.trim()
  if (!trimmed) return undefined

  const session = sessions.get(sessionId)
  const historyEntry = listHistory().find((item) => item.agentId === agentId && item.sessionId === sessionId)
  if (session?.detail.role === 'assistant-main' || historyEntry?.role === 'assistant-main') {
    return historyEntry
  }

  const now = Date.now()
  if (session) {
    session.titleCustomized = true
    session.autoTitled = true
    session.detail.title = trimmed
    session.detail.titleCustomized = true
    session.detail.updatedAt = now
    emitAcpEvent({
      type: 'session-updated',
      sessionId,
      patch: {
        title: trimmed,
        titleCustomized: true,
        updatedAt: now
      }
    })
    scheduleAgentMonitorBroadcast(true)
  }

  const updated = patchHistory(agentId, sessionId, {
    title: trimmed,
    titleCustomized: true,
    lastActiveAt: now
  })
  if (updated) {
    emitAcpEvent({ type: 'history-updated', entry: updated })
  }
  return updated
}

export function respondPermission(requestId: string, optionId: string | null): void {
  respondToPermission(requestId, optionId)
}

/* -------------------------------------------------------------------------- */
/* 关闭                                                                        */
/* -------------------------------------------------------------------------- */

export function shutdownAcpState(): void {
  cancelAllPermissions()
  disposeAllTerminals()

  for (const runtime of agents.values()) {
    runtime.stopping = true
    runtime.proc?.kill()
    runtime.connection = null
    runtime.proc = null
    runtime.status = 'closed'
  }

  agents.clear()
  sessions.clear()
  if (harnessConfigRefresh.timer) {
    clearTimeout(harnessConfigRefresh.timer)
    harnessConfigRefresh.timer = null
  }
  harnessConfigRefresh.sessionIds.clear()
  harnessConfigRefresh.refreshAll = false
  harnessConfigRefresh.inFlight = null
  if (monitorTimer) {
    clearTimeout(monitorTimer)
    monitorTimer = null
  }
  monitorListeners.clear()
}
