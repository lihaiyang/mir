/**
 * MIR Harness —— ACP Agent 实现。
 *
 * 这一层只做协议与编排：把 ACP 的 session / prompt 请求翻译成
 * 「模型流式输出 → 工具调用 → 结果回灌 → 下一轮」的循环，再把过程实时转成
 * `sessionUpdate` 通知。模型客户端（llm.ts）、工具（tools.ts）、会话持久化
 * （sessions.ts）、配置（config.ts）都在各自模块里，本文件不碰网络与文件格式细节。
 *
 * 几个刻意为之的约束：
 * - **不 import electron**：进程由 Electron 以 `ELECTRON_RUN_AS_NODE=1` 启动，只能当 Node 用；
 * - stdout 归 ACP 流所有，日志一律走 stderr；
 * - 任何「工具 / 文件 / 配置」层面的失败都不应该炸掉 JSON-RPC 流：能降级成一轮错误就降级，
 *   只有鉴权失败（-32000）和内部错误（-32603）会以 JSON-RPC error 返回给客户端。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import type {
  Agent,
  AgentSideConnection,
  AuthenticateRequest,
  AuthenticateResponse,
  AvailableCommand,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionInfo,
  SessionModeState,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  ToolCallContent
} from '@agentclientprotocol/sdk'
import type { HarnessConfig } from '../shared/harness'
import { loadHarnessConfig, modelChoices, resolveModelForSession } from './config'
import { createOpenAiLlmClient } from './llm'
import {
  deriveTitle,
  listPersistedSessions,
  newSessionId,
  readPersistedSession,
  writePersistedSession
} from './sessions'
import { findTool, getToolSpecs } from './tools'
import { SessionMcpRegistry } from './mcp'
import { PiSessionEngine } from './piEngine'
import { buildProjectContext } from './projectContext'
import { memoryPromptSlice } from '../main/assistant/memory'
import {
  REPLAY_MESSAGE_LIMIT,
  describeError,
  isLlmAuthError,
  workingDirectoryNote
} from './types'
import type {
  ChatImage,
  ChatMessage,
  ChatToolCall,
  HarnessMode,
  LlmRequest,
  PersistedSession,
  PersistedSessionSummary,
  PersistedToolCall,
  SessionConfigValues,
  ThoughtLevel,
  ToolContext,
  ToolLocation,
  ToolPermissionOutcome,
  ToolPermissionRequest,
  ToolResult,
  TurnUsage
} from './types'

/* --------------------------------- 常量 --------------------------------- */

const AGENT_INFO = { name: 'mir-harness', title: 'MIR Harness', version: '0.1.0' }

/** MIR 客户端识别 -32000 会走「需要认证 → 打开设置」流程 */
const AUTH_REQUIRED_CODE = -32000
const INVALID_PARAMS_CODE = -32602
const INTERNAL_ERROR_CODE = -32603

const AUTH_METHODS = [
  {
    id: 'config',
    name: '配置模型接口',
    description: '在 MIR 设置 → ACP 智能体 → MIR Harness 配置中填写 API Base / API Key'
  }
]

function extractMirSessionRole(mcpServers: NewSessionRequest['mcpServers'] | undefined): 'assistant-main' | 'assistant-branch' | 'worker' {
  if (!Array.isArray(mcpServers)) return 'assistant-branch'
  const mirIde = mcpServers.find((s) => s && s.name === 'mir-ide')
  if (!mirIde || !('env' in mirIde) || !Array.isArray(mirIde.env)) return 'assistant-branch'
  const roleEnv = mirIde.env.find((e) => e && e.name === 'MIR_SESSION_ROLE')
  if (roleEnv?.value === 'assistant-main' || roleEnv?.value === 'assistant-branch' || roleEnv?.value === 'worker') {
    return roleEnv.value
  }
  return 'assistant-branch'
}

const AVAILABLE_COMMANDS: AvailableCommand[] = [
  { name: 'clear', description: '清空当前会话上下文（保留会话 id 与标题）' },
  { name: 'compact', description: '压缩较早的对话上下文为摘要，释放上下文窗口' },
  { name: 'status', description: '查看当前模型、推理强度、模式与历史条数' }
]

/** 推理强度只有 high / max 两档（默认值来自模型配置，缺省 max） */
const THOUGHT_LEVELS: readonly ThoughtLevel[] = ['high', 'max']
const THOUGHT_LEVEL_OPTIONS: { value: string; name: string }[] = [
  { value: 'max', name: 'Max' },
  { value: 'high', name: 'High' }
]
const THOUGHT_LEVEL_DEFAULT: ThoughtLevel = 'max'

const MODE_DEFINITIONS = [
  { id: 'readonly', name: '仅可查看', description: '仅允许读取与搜索，禁止修改文件或执行命令' },
  { id: 'workspace', name: '工作区内', description: '工作区内的写文件与命令自动批准，越出工作区需审批' },
  { id: 'full', name: '完全控制', description: '自动批准所有文件修改、命令执行与工具调用' }
] as const

/** 单次权限请求超时兜底（MIR 自己也有 60s 超时，这里只是防御） */
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000

/** 工具卡片历史：单个工具输出的落盘上限（字符） */
const TOOL_HISTORY_OUTPUT_LIMIT = 20_000

/** 工具卡片历史：两次落盘之间的最小间隔（毫秒） */
const TOOL_PERSIST_INTERVAL_MS = 2000

function clipToolOutput(output: string): string {
  if (output.length <= TOOL_HISTORY_OUTPUT_LIMIT) return output
  return `${output.slice(0, TOOL_HISTORY_OUTPUT_LIMIT)}\n…（已截断，共 ${output.length} 字符）`
}

/** ACP 扩展方法：MIR 在对话进行中又投来一条用户消息 */
const EXT_SUBMIT_INPUT = 'mir/session/submit_input'
const EXT_WITHDRAW_INPUT = 'mir/session/withdraw_input'
const EXT_RETRY_NOW = 'mir/session/retry_now'
const EXT_INPUT_DELIVERED = 'mir/session/input_delivered'
const EXT_INPUT_QUEUE = 'mir/session/input_queue'
const EXT_RETRY_STATUS = 'mir/retry_status'

/** 明确叫停：命中即硬打断（零成本，不调模型） */
const PREEMPT_PATTERNS: readonly RegExp[] = [
  /^\s*(停|停下|停止|别做了|不要做了|先别|先停|取消|打住|等等|等一下|不对|错了|重来|算了)[\s。！!？?，,、]*$/,
  /^\s*(stop|abort|cancel|halt|never ?mind|wait)\b[\s.!?,]*$/i
]

/** 明显是补充说明：命中即插话，不打断正在跑的工具 */
const STEER_PATTERNS: readonly RegExp[] = [
  /(补充|另外|顺便|还有|对了|差点忘了|再加|追加|额外|另外一条|插一句|插个话)/,
  /^\s*(also|and also|btw|by the way|one more|additionally)\b/i
]

/** 明确要求「做完再看」：命中即排队 */
const DEFER_PATTERNS: readonly RegExp[] = [
  /(做完再说|做完再看|做完这个再|先做完|等你做完|不急|稍后再说|回头再看|先不急)/
]

function matchAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text))
}

/**
 * 用户在 Agent 干活时又发来一条消息，由 Agent 自己决定怎么接：
 * 硬打断（preempt）/ 插话（steer）/ 做完再看（defer）。
 *
 * 现阶段是纯规则裁决（P0/P1）；后续可以在这里挂一个便宜的小模型做语义裁决，
 * 上层接口（submitInput）不变。
 */
function decideInputMode(text: string, explicit: string | undefined): 'preempt' | 'steer' | 'defer' {
  if (explicit === 'preempt' || explicit === 'steer' || explicit === 'defer') return explicit
  const trimmed = text.trim()
  if (matchAny(trimmed, PREEMPT_PATTERNS)) return 'preempt'
  if (matchAny(trimmed, DEFER_PATTERNS)) return 'defer'
  if (matchAny(trimmed, STEER_PATTERNS)) return 'steer'
  // 拿不准时宁可插话：让人感觉「被听见了」，比被默默排队好
  return 'steer'
}

const DEBUG_ENABLED = process.env.MIR_HARNESS_DEBUG === '1' || process.env.MIR_HARNESS_DEBUG === 'true'

/* --------------------------------- 日志 --------------------------------- */

function log(line: string): void {
  try {
    process.stderr.write(`[mir-harness] ${line}\n`)
  } catch {
    // stderr 被父进程关掉时不能再抛，安静丢弃
  }
}

function debug(line: string): void {
  if (DEBUG_ENABLED) log(line)
}

/* ------------------------------- 内部类型 ------------------------------- */

/** 连接 / 会话状态变化导致 sessionUpdate 投递失败：整轮按「已取消」收尾 */
class TurnCancelled extends Error {
  constructor(message = '客户端连接已关闭') {
    super(message)
    this.name = 'TurnCancelled'
  }
}

/** 流式 tool_call 的累积槽：id / name 通常只在第一帧出现 */
interface PendingToolCall {
  id?: string
  name?: string
  arguments: string
}

/** 内存里的一个会话 */
interface HarnessSession {
  sessionId: string
  cwd: string
  title?: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  config: SessionConfigValues
  /** allow_always 之后的会话级授权缓存，键由工具自己定义 */
  allowances: Set<string>
  /** 进行中的一轮；null 表示空闲 */
  abort: AbortController | null
  /** 会话历史累计消耗 tokens（usage_update._meta 展示用） */
  usage: TurnUsage
  /** 当前真实上下文占用（tokens，最新一次有效上下文大小） */
  contextTokens: number
  /** 已经发过 ACP tool_call 的 id，避免同一 id 的卡片互相覆盖 */
  usedToolCallIds: Set<string>
  /** 会话级 MCP client 与工具注册表 */
  mcp: SessionMcpRegistry
  /** 会话角色：assistant-main（主会话）| assistant-branch（分支/支线）| worker */
  sessionRole?: 'assistant-main' | 'assistant-branch' | 'worker'
  /** Pi Coding Agent 内核实例 */
  pi?: PiSessionEngine
  /** 当前活跃轮次的上下文（供 PiSessionEngine 回调读取最新 messageId / turnUsage / signal） */
  turnContext?: { messageId: string; turnUsage: TurnUsage; signal: AbortSignal }
  /** 已经交给 Pi 排队、但还没送达模型的插话（inputId → 文本），用于送达回执与撤回 */
  pendingInputs: Map<string, string>
  /** 本轮是否被用户硬打断过（收尾时要如实告诉模型现场可能不完整） */
  preemptedInTurn?: boolean
  /**
   * 工具调用卡片历史（只用于落盘 / 重启后回放，不进模型上下文）。
   * Pi 内核的 tool 调用不会写进 messages，所以必须单独存一份，
   * 否则 session/load 之后聊天记录里再也看不到工具调用。
   */
  toolHistory: PersistedToolCall[]
  /** toolHistory 里尚未收尾（没收到 tool_execution_end）的调用，按 toolCallId 索引 */
  openToolCalls: Map<string, PersistedToolCall>
  /** 上一次因为工具收尾而落盘的时间戳（节流用） */
  lastToolPersistAt: number
}

/** 客户端声明的 fs 能力（决定文件读写走 ACP 还是本地 node:fs） */
interface ClientFileCapabilities {
  readTextFile: boolean
  writeTextFile: boolean
}

type ParsedArguments = { ok: true; args: Record<string, unknown> } | { ok: false; error: string }

type SlashCommand = 'clear' | 'compact' | 'status'

/* --------------------------------- 工具函数 ------------------------------- */

function textContent(text: string): ToolCallContent {
  return { type: 'content', content: { type: 'text', text } }
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** 新会话的默认模式：`approvalMode: 'auto'` 对应 full，否则默认为 workspace（工作区） */
function defaultMode(config: HarnessConfig): HarnessMode {
  return config.approvalMode === 'auto' ? 'full' : 'workspace'
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const absTarget = resolve(rootDir, targetPath)
  const absRoot = resolve(rootDir)
  return absTarget === absRoot || absTarget.startsWith(`${absRoot}/`) || absTarget.startsWith(`${absRoot}\\`)
}

/**
 * ACP 的 fs 请求不做 cwd 解析（客户端直接用 params.path），所以相对路径必须在这里
 * 按会话 cwd 补全，否则会落到 agent 进程自己的 cwd 上。
 */
function resolveSessionPath(cwd: string, path: string): string {
  const text = typeof path === 'string' ? path.trim() : ''
  if (!text) throw new Error('文件路径为空')
  return isAbsolute(text) ? text : resolve(cwd, text)
}

function normalizeCwd(cwd: string | null | undefined): string | undefined {
  if (typeof cwd !== 'string') return undefined
  const text = cwd.trim()
  return text ? resolve(text) : undefined
}

/** 会话 cwd 优先用持久化的那个；磁盘上的目录被删了就退回落 cwd / 进程 cwd */
function pickSessionCwd(preferred: string | undefined, requested: string | null | undefined): string {
  const candidates = [normalizeCwd(preferred), normalizeCwd(requested)].filter(
    (value): value is string => value !== undefined
  )
  for (const candidate of candidates) {
    if (isDirectory(candidate)) return candidate
  }
  if (candidates.length > 0) {
    log(`会话工作目录不存在：${candidates[0]}，仍按该路径打开（工具调用会失败）`)
    return candidates[0]
  }
  return resolve(process.cwd())
}

function requireWorkingDirectory(cwd: string): string {
  const text = typeof cwd === 'string' ? cwd.trim() : ''
  if (!text) throw new RequestError(INVALID_PARAMS_CODE, '工作目录不存在')
  const absolute = resolve(text)
  if (!isDirectory(absolute)) throw new RequestError(INVALID_PARAMS_CODE, '工作目录不存在')
  return absolute
}

/** 把 ACP 的 prompt blocks 拆成文本与图片（图片为 base64 + mimeType） */
function parsePrompt(blocks: ContentBlock[] | null | undefined): { text: string; images: ChatImage[] } {
  const parts: string[] = []
  const images: ChatImage[] = []
  for (const block of blocks ?? []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      if (block.text) parts.push(block.text)
    } else if (block.type === 'resource_link') {
      // 不把资源内容读进来（不一定是文本），只给模型一个可引用的位置
      parts.push(`[资源] ${block.uri}`)
    } else if (block.type === 'image') {
      if (typeof block.data === 'string' && block.data) {
        images.push({ mimeType: block.mimeType || 'image/png', data: block.data })
      }
    }
  }
  return { text: parts.join('\n').trim(), images }
}

function slashCommandOf(text: string): SlashCommand | undefined {
  const match = /^\s*\/([a-z][\w-]*)/i.exec(text)
  const name = match?.[1]?.toLowerCase()
  if (name === 'clear' || name === 'compact' || name === 'status') return name
  return undefined
}

function parseToolArguments(raw: string): ParsedArguments {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return { ok: true, args: {} }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '参数必须是一个 JSON 对象' }
    }
    return { ok: true, args: parsed as Record<string, unknown> }
  } catch (error) {
    return { ok: false, error: describeError(error) }
  }
}

function collectToolCalls(pending: Map<number, PendingToolCall>): ChatToolCall[] {
  return [...pending.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      id: (call.id ?? '').trim() || `call_${index}`,
      name: (call.name ?? '').trim(),
      arguments: call.arguments
    }))
}

function firstString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'target', 'directory', 'dir'] as const
const PATH_LIST_KEYS = ['paths', 'files'] as const

/** tool_call 卡片上的路径提示：从参数里猜，猜不到就不给 */
function extractLocations(args: Record<string, unknown>, cwd: string): ToolLocation[] | undefined {
  const raw: string[] = []
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) raw.push(value.trim())
  }
  for (const key of PATH_LIST_KEYS) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) raw.push(item.trim())
    }
  }
  const unique = [...new Set(raw)].slice(0, 5)
  if (unique.length === 0) return undefined
  return unique.map((path) => ({
    path: isAbsolute(path) ? path : resolve(cwd, path)
  }))
}

const KIND_RULES: readonly { pattern: RegExp; kind: ToolResult['kind'] }[] = [
  { pattern: /delete|remove|unlink|\brm\b/i, kind: 'delete' },
  { pattern: /move|rename/i, kind: 'move' },
  { pattern: /write|create|edit|patch|replace|insert|apply/i, kind: 'edit' },
  { pattern: /read|view|cat|open|show|list|glob/i, kind: 'read' },
  { pattern: /search|grep|find|query/i, kind: 'search' },
  { pattern: /run|exec|command|shell|bash|terminal|test|build/i, kind: 'execute' },
  { pattern: /fetch|http|web|download|curl/i, kind: 'fetch' },
  { pattern: /think|plan|todo|reason/i, kind: 'think' }
]

/** 工具名 → ACP kind（执行结束后会用工具返回的 result.kind 修正） */
function kindForTool(name: string): ToolResult['kind'] {
  const text = (name ?? '').trim()
  if (!text) return 'other'
  for (const rule of KIND_RULES) {
    if (rule.pattern.test(text)) return rule.kind
  }
  return 'other'
}

/** 工具执行前的兜底标题：工具名 + 关键参数，比光秃秃的 read_file 好读 */
function describeToolCall(name: string, args: Record<string, unknown>): string {
  const label = (name ?? '').trim() || '工具调用'
  const target = firstString(args, ['path', 'file_path', 'filePath', 'file', 'target', 'directory', 'dir', 'command', 'pattern'])
  if (!target) return label
  const single = target.replace(/\s+/g, ' ').trim()
  return single.length > 120 ? `${label} · ${single.slice(0, 120)}…` : `${label} · ${single}`
}

function promptUsage(usage: TurnUsage): PromptResponse['usage'] {
  const inputTokens = Math.max(0, Math.round(usage.inputTokens))
  const outputTokens = Math.max(0, Math.round(usage.outputTokens))
  if (inputTokens === 0 && outputTokens === 0) return undefined
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof TurnCancelled) return true
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'TurnCancelled'
}

/** 与 AbortSignal 竞速用：abort 时返回 null，让权限请求按「拒绝」处理 */
function abortOutcome(signal: AbortSignal): Promise<null> {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise<null>((resolveAbort) => {
    signal.addEventListener('abort', () => resolveAbort(null), { once: true })
  })
}

function replayText(value: string | undefined): string {
  if (typeof value !== 'string') return ''
  if (!value.trim()) return ''
  return value.length > REPLAY_MESSAGE_LIMIT ? `${value.slice(0, REPLAY_MESSAGE_LIMIT)}…` : value
}

/* ------------------------------ HarnessAgent ---------------------------- */

export class HarnessAgent implements Agent {
  private readonly connection: AgentSideConnection
  private readonly sessions = new Map<string, HarnessSession>()
  private clientFs: ClientFileCapabilities = { readTextFile: false, writeTextFile: false }

  constructor(connection: AgentSideConnection) {
    this.connection = connection
  }

  /* ---------------------------- 生命周期 / 能力 ---------------------------- */

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    const capabilities = params.clientCapabilities
    this.clientFs = {
      readTextFile: capabilities?.fs?.readTextFile === true,
      writeTextFile: capabilities?.fs?.writeTextFile === true
    }
    debug(
      `initialize: protocolVersion=${params.protocolVersion} ` +
        `client=${params.clientInfo?.title ?? params.clientInfo?.name ?? 'unknown'} ` +
        `fs=${this.clientFs.readTextFile ? 'read' : '-'}/${this.clientFs.writeTextFile ? 'write' : '-'}`
    )
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: {}, resume: {}, close: {} }
      },
      authMethods: AUTH_METHODS,
      agentInfo: AGENT_INFO
    }
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    // 配置由 MIR 设置界面写文件，认证就是「重新读一遍配置，看看密钥有了没」
    const config = this.loadConfig('authenticate')
    const resolved = resolveModelForSession(config, config.model)
    if (!resolved.apiKey || !resolved.apiKey.trim()) {
      throw new RequestError(AUTH_REQUIRED_CODE, '配置里仍然没有 API Key')
    }
    log('authenticate: API Key 已就绪')
    return {}
  }

  /* -------------------------------- 会话 -------------------------------- */

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const cwd = requireWorkingDirectory(params.cwd)
    const config = this.loadConfig('session/new')
    // 每次新建会话都重新读配置：MIR 设置里改完，下一次新建就生效
    this.requireApiKey(config)

    const resolved = resolveModelForSession(config, config.model)
    const now = Date.now()
    const session: HarnessSession = {
      sessionId: newSessionId(),
      cwd,
      createdAt: now,
      updatedAt: now,
      messages: [],
      config: {
        model: config.model,
        thoughtLevel: resolved.reasoningEffort,
        mode: defaultMode(config)
      },
      allowances: new Set<string>(),
      abort: null,
      usage: { inputTokens: 0, outputTokens: 0 },
      contextTokens: 0,
      usedToolCallIds: new Set<string>(),
      pendingInputs: new Map<string, string>(),
      toolHistory: [],
      openToolCalls: new Map<string, PersistedToolCall>(),
      lastToolPersistAt: 0,
      mcp: new SessionMcpRegistry(),
      sessionRole: extractMirSessionRole(params.mcpServers)
    }
    await session.mcp.init(params.mcpServers, cwd)
    this.sessions.set(session.sessionId, session)
    log(`session/new ${session.sessionId} cwd=${cwd} model=${session.config.model} mode=${session.config.mode}`)
    this.announceCommands(session)

    return {
      sessionId: session.sessionId,
      modes: this.modesFor(session),
      configOptions: this.configOptionsFor(session, config)
    }
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const persisted = readPersistedSession(params.sessionId)
    if (!persisted) throw new RequestError(INVALID_PARAMS_CODE, '会话不存在')

    const config = this.loadConfig('session/load')
    const session = this.restoreSession(persisted, config, params.cwd)
    session.sessionRole = extractMirSessionRole(params.mcpServers)
    await session.mcp.init(params.mcpServers, session.cwd)
    log(`session/load ${session.sessionId} cwd=${session.cwd} messages=${session.messages.length}`)

    // 先登记再回放：MIR 收到回放 chunk 时就能按 sessionId 归位
    this.register(session)
    // 恢复出来的历史要真正交给内核，否则 load 之后的第一轮模型看不到任何上下文
    this.seedEngineHistory(session)
    await this.replayHistory(session)
    this.announceCommands(session)
    if (session.contextTokens > 0 || session.usage.inputTokens > 0 || session.usage.outputTokens > 0) {
      await this.emitUsage(session, config)
    }

    return { modes: this.modesFor(session), configOptions: this.configOptionsFor(session, config) }
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    const persisted = readPersistedSession(params.sessionId)
    if (!persisted) throw new RequestError(INVALID_PARAMS_CODE, '会话不存在')

    const config = this.loadConfig('session/resume')
    const session = this.restoreSession(persisted, config, params.cwd)
    session.sessionRole = extractMirSessionRole(params.mcpServers)
    await session.mcp.init(params.mcpServers, session.cwd)
    log(`session/resume ${session.sessionId} cwd=${session.cwd} messages=${session.messages.length}`)
    this.register(session)
    this.seedEngineHistory(session)
    this.announceCommands(session)
    if (session.contextTokens > 0 || session.usage.inputTokens > 0 || session.usage.outputTokens > 0) {
      await this.emitUsage(session, config)
    }

    return { modes: this.modesFor(session), configOptions: this.configOptionsFor(session, config) }
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    let summaries: PersistedSessionSummary[]
    try {
      summaries = listPersistedSessions(normalizeCwd(params.cwd))
    } catch (error) {
      log(`session/list failed: ${describeError(error)}`)
      throw new RequestError(INTERNAL_ERROR_CODE, `读取会话列表失败：${describeError(error)}`)
    }
    const sessions = summaries.map((summary) => this.toSessionInfo(summary))
    debug(`session/list cwd=${params.cwd ?? '(all)'} -> ${sessions.length}`)
    return { sessions, nextCursor: null }
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    // 只释放内存：磁盘历史保留，之后还能 session/load 回来
    const session = this.sessions.get(params.sessionId)
    if (!session) return {}
    session.abort?.abort()
    session.pi?.dispose()
    session.mcp.dispose()
    this.sessions.delete(params.sessionId)
    log(`session/close ${params.sessionId}`)
    return {}
  }

  /* ------------------------------ 会话配置项 ----------------------------- */

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = this.requireSession(params.sessionId)
    const modeId = params.modeId
    if (modeId !== 'readonly' && modeId !== 'workspace' && modeId !== 'full') {
      throw new RequestError(INVALID_PARAMS_CODE, `不支持的模式：${String(modeId)}`)
    }

    if (modeId !== session.config.mode) {
      session.config = { ...session.config, mode: modeId }
      session.updatedAt = Date.now()
      await this.persist(session)
    }
    await this.emitQuiet(session, { sessionUpdate: 'current_mode_update', currentModeId: modeId })
    debug(`session/set_mode ${session.sessionId} -> ${modeId}`)
    return {}
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.requireSession(params.sessionId)
    // 配置项改完可能影响模型地址 / 密钥，重新读一遍配置文件
    const config = this.loadConfig('session/set_config_option')
    const value = typeof params.value === 'string' ? params.value : undefined

    if (params.configId === 'model') {
      const choices = modelChoices(config)
      const known = choices.some((choice) => choice.value === value)
      if (!value || !known) {
        throw new RequestError(INVALID_PARAMS_CODE, `未知的模型：${String(params.value)}`)
      }
      if (value !== session.config.model) {
        // 切换模型时把推理强度重置成该模型自己的配置
        const resolved = resolveModelForSession(config, value)
        session.config = { ...session.config, model: value, thoughtLevel: resolved.reasoningEffort }
        session.updatedAt = Date.now()
        await this.persist(session)
        log(`session/set_config_option ${session.sessionId} model=${value}`)
      }
    } else if (params.configId === 'thought_level') {
      if (!value || !THOUGHT_LEVELS.includes(value as ThoughtLevel)) {
        throw new RequestError(INVALID_PARAMS_CODE, '推理强度只能是 high / max')
      }
      if (value !== session.config.thoughtLevel) {
        session.config = { ...session.config, thoughtLevel: value as ThoughtLevel }
        session.updatedAt = Date.now()
        await this.persist(session)
        log(`session/set_config_option ${session.sessionId} thought_level=${value}`)
      }
    } else {
      throw new RequestError(INVALID_PARAMS_CODE, `未知的配置项：${params.configId}`)
    }

    const configOptions = this.configOptionsFor(session, config)
    await this.emitQuiet(session, { sessionUpdate: 'config_option_update', configOptions })
    return { configOptions }
  }

  /* -------------------------------- 取消 -------------------------------- */

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId)
    if (!session) {
      debug(`session/cancel for unknown session ${params.sessionId}`)
      return
    }
    if (!session.abort) {
      debug(`session/cancel ${params.sessionId} (idle)`)
      return
    }
    log(`session/cancel ${params.sessionId}`)
    session.abort.abort()
    void session.pi?.abort()
  }

  /* --------------------------- 对话中插话（扩展） -------------------------- */

  /**
   * ACP 扩展方法：MIR 在 Agent 正在干活时又投来一条用户消息。
   * Agent 自己决定是硬打断、插进当前任务，还是做完再看，并立刻回执。
   */
  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === EXT_SUBMIT_INPUT) {
      return (await this.submitInput(params)) as unknown as Record<string, unknown>
    }
    if (method === EXT_WITHDRAW_INPUT) {
      return await this.withdrawInputs(params)
    }
    if (method === EXT_RETRY_NOW) {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const session = this.requireSession(sessionId)
      const skipped = session.pi?.skipRetryWait() ?? false
      return { skipped }
    }
    throw new RequestError(-32601, `未知的扩展方法：${method}`)
  }

  async extNotification(method: string, _params: Record<string, unknown>): Promise<void> {
    debug(`忽略未知扩展通知 ${method}`)
  }

  private async submitInput(params: Record<string, unknown>): Promise<{
    inputId: string
    disposition: 'started' | 'steered' | 'preempted' | 'deferred'
    note?: string
  }> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    const inputId = typeof params.inputId === 'string' && params.inputId ? params.inputId : randomUUID()
    const explicit = typeof params.mode === 'string' ? params.mode : 'auto'
    const session = this.requireSession(sessionId)
    const parsed = parsePrompt((params.prompt as ContentBlock[] | undefined) ?? [])
    const text = parsed.text

    // 空闲：告诉客户端直接开新一轮（run 的归属权在客户端）
    if (!session.abort) {
      return { inputId, disposition: 'started' }
    }
    if (!text && parsed.images.length === 0) {
      throw new RequestError(INVALID_PARAMS_CODE, '提示词为空')
    }

    const engine = session.pi
    if (!engine) {
      // 理论上忙时一定有引擎；没有就按打断处理，让客户端重开一轮
      session.preemptedInTurn = true
      session.abort?.abort()
      return { inputId, disposition: 'preempted', note: '我先停下，重新来。' }
    }

    const decision = decideInputMode(text, explicit)
    log(`session ${sessionId} 收到插话 (${inputId}) mode=${explicit} -> ${decision}`)

    if (decision === 'preempt') {
      // 硬打断：中止当前运行（可能留下半成品），客户端会在本轮收尾后重开一轮
      session.preemptedInTurn = true
      session.pendingInputs.clear()
      session.abort?.abort()
      await engine.abort()
      return { inputId, disposition: 'preempted', note: '好，我先停下手头的事。' }
    }

    // 记进历史，保证落盘 / 回放时能看到这条用户消息
    const userMessage: ChatMessage = { role: 'user', content: text }
    if (parsed.images.length > 0) userMessage.images = parsed.images
    session.messages.push(userMessage)
    session.updatedAt = Date.now()

    if (decision === 'defer') {
      const queued = await engine.followUp(text, parsed.images)
      if (queued) session.pendingInputs.set(inputId, text)
      return {
        inputId,
        disposition: 'deferred',
        note: '已排队，做完本轮接着看'
      }
    }

    const queued = await engine.steer(text, parsed.images)
    if (!queued) {
      // Pi 认为当前没有进行中的 run：让客户端重开一轮
      return { inputId, disposition: 'started' }
    }
    session.pendingInputs.set(inputId, text)
    return { inputId, disposition: 'steered', note: '收到，我插进当前任务里。' }
  }

  /** 撤回还没送达模型的插话 */
  private async withdrawInputs(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    const session = this.requireSession(sessionId)
    const withdrawn = session.pi?.clearQueuedInputs() ?? []
    session.pendingInputs.clear()
    return { withdrawn }
  }

  /** 插话真正送达模型时告诉客户端（用于把气泡上的「已收到」升级成「已送达」） */
  private async emitInputDelivered(session: HarnessSession, inputId: string): Promise<void> {
    try {
      await this.connection.extNotification(EXT_INPUT_DELIVERED, {
        sessionId: session.sessionId,
        inputId
      })
    } catch (error) {
      debug(`input_delivered 投递失败: ${describeError(error)}`)
    }
  }

  /** 排队中的插话条数变化：让 UI 能显示「待投递 N 条」并允许撤回 */
  private async emitInputQueue(session: HarnessSession, pending: number): Promise<void> {
    try {
      await this.connection.extNotification(EXT_INPUT_QUEUE, {
        sessionId: session.sessionId,
        pending
      })
    } catch (error) {
      debug(`input_queue 投递失败: ${describeError(error)}`)
    }
  }

  /* -------------------------------- 提示词 ------------------------------- */

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.requireSession(params.sessionId)
    if (session.abort) {
      // 标准 ACP 语义是「忙时拒绝」。MIR 侧正常会改走 mir/session/submit_input 插话，
      // 走到这里说明是竞态或旧客户端：仍然按插话处理，绝不把用户的消息丢掉。
      log(`session ${session.sessionId} 忙时收到 session/prompt，按插话处理`)
      await this.submitInput({
        sessionId: params.sessionId,
        inputId: randomUUID(),
        mode: 'auto',
        prompt: params.prompt
      })
      return { stopReason: 'end_turn' }
    }

    const parsedPrompt = parsePrompt(params.prompt)
    let promptText = parsedPrompt.text
    if (!promptText && parsedPrompt.images.length === 0) {
      throw new RequestError(INVALID_PARAMS_CODE, '提示词为空')
    }

    const command = promptText ? slashCommandOf(promptText) : undefined
    if (command === 'clear') return this.clearContext(session)
    if (command === 'compact') return this.compactContext(session)
    if (command === 'status') return this.reportStatus(session)

    // 每轮都重新读配置：设置里刚改的 API Key / 模型地址立刻生效
    const config = this.loadConfig('session/prompt')
    this.requireApiKey(config)
    const resolved = resolveModelForSession(config, session.config.model)

    // 模型不支持图片时降级成一句说明，避免把图片塞给会 400 的接口
    let userImages: ChatImage[] = []
    if (parsedPrompt.images.length > 0) {
      if (resolved.supportsImages) {
        userImages = parsedPrompt.images
      } else {
        const note = `（注：当前模型不支持图片输入，已忽略 ${parsedPrompt.images.length} 张图片）`
        promptText = promptText ? `${promptText}\n\n${note}` : note
      }
    }

    const userMessage: ChatMessage = { role: 'user', content: promptText }
    if (userImages.length > 0) userMessage.images = userImages
    session.messages.push(userMessage)
    if (!session.title) {
      const title = deriveTitle(session.messages)
      if (title) session.title = title
    }
    session.updatedAt = Date.now()
    await this.persist(session)
    debug(`session/prompt ${session.sessionId} messages=${session.messages.length} images=${userImages.length}`)

    const controller = new AbortController()
    session.abort = controller
    const signal = controller.signal
    const turnUsage: TurnUsage = { inputTokens: 0, outputTokens: 0 }
    // 上一轮遗留的排队插话不算数，避免送达回执串到新一轮
    session.pendingInputs.clear()
    session.preemptedInTurn = false

    try {
      const messageId = randomUUID()
      session.turnContext = { messageId, turnUsage, signal }
      const engine = this.ensurePiEngine(session)
      await engine.setOneAtATime(true)
      const sysPrompt = String(this.systemMessage(session, config).content ?? '')
      const abortPromise = new Promise<{ cancelled: true; text: string; reasoning: string; errorMessage?: string }>((resolve) => {
        if (signal.aborted) {
          resolve({ cancelled: true, text: '', reasoning: '' })
          return
        }
        signal.addEventListener('abort', () => resolve({ cancelled: true, text: '', reasoning: '' }), { once: true })
      })
      const result = await Promise.race([
        engine.runTurn({
          text: promptText,
          images: userImages,
          config,
          sessionModelId: session.config.model,
          thoughtLevel: session.config.thoughtLevel,
          systemPrompt: sysPrompt,
          signal
        }),
        abortPromise
      ])

      if (result.cancelled || signal.aborted) {
        this.closeDanglingToolCalls(session)
        this.recordAssistant(session, result.text, result.reasoning)
        this.recordPreemptNotice(session)
        return await this.finishCancelled(session)
      }

      if (result.errorMessage) {
        throw new Error(result.errorMessage)
      }

      this.closeDanglingToolCalls(session)
      this.recordAssistant(session, result.text, result.reasoning)
      // 本轮结束时 Pi 队列已空：剩下的插话不会再送达，统一标成已送达
      for (const inputId of [...session.pendingInputs.keys()]) {
        void this.emitInputDelivered(session, inputId)
      }
      session.pendingInputs.clear()
      session.updatedAt = Date.now()
      await this.persist(session)
      await this.emitUsage(session, config)
      return { stopReason: 'end_turn', usage: promptUsage(turnUsage) }
    } catch (error) {
      if (error instanceof RequestError) throw error
      if (isCancellation(error, signal)) {
        this.closeDanglingToolCalls(session)
        this.recordPreemptNotice(session)
        return await this.finishCancelled(session)
      }
      if (isLlmAuthError(error)) {
        log(`session ${session.sessionId} 模型鉴权失败: ${describeError(error)}`)
        throw new RequestError(
          AUTH_REQUIRED_CODE,
          `模型接口鉴权失败，请检查 API Key：${describeError(error)}`,
          { authMethods: AUTH_METHODS }
        )
      }
      log(`session ${session.sessionId} 本轮失败: ${describeError(error)}`)
      // 本轮虽然失败，但已经跑过的工具卡片要留在历史里
      this.closeDanglingToolCalls(session)
      session.updatedAt = Date.now()
      await this.persist(session)
      throw new RequestError(INTERNAL_ERROR_CODE, `模型调用失败：${describeError(error)}`)
    } finally {
      if (session.abort === controller) session.abort = null
    }
  }

  /* ------------------------------ prompt 子流程 --------------------------- */

  /** 斜杠命令 /clear：只清上下文，会话 id、标题、磁盘文件都保留 */
  private async clearContext(session: HarnessSession): Promise<PromptResponse> {
    await session.pi?.reset()
    session.messages = []
    session.toolHistory = []
    session.openToolCalls.clear()
    session.usage = { inputTokens: 0, outputTokens: 0 }
    session.contextTokens = 0
    session.updatedAt = Date.now()
    log(`session ${session.sessionId} 上下文已清空`)
    await this.emitQuiet(session, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '上下文已清空' }
    })
    const clearConfig = this.loadConfig('clear')
    await this.emitUsage(session, clearConfig)
    await this.persist(session)
    return { stopReason: 'end_turn' }
  }

  /** 把外层会话消息与工具卡片同步收口为「摘要 + 最近 N 条」 */
  private applyCompactedSummaryToSession(session: HarnessSession, summaryText: string, keepCount = 6): void {
    const cleanSummary = summaryText.trim()
    if (!cleanSummary || session.messages.length === 0) return

    const kept = session.messages.slice(-Math.min(keepCount, session.messages.length))
    const droppedCount = session.messages.length - kept.length
    const summaryEntry: ChatMessage = {
      role: 'user',
      content: `【早期对话摘要（已压缩早期上下文）】\n${cleanSummary}`
    }
    session.messages = [summaryEntry, ...kept]
    session.toolHistory = session.toolHistory
      .filter((call) => call.anchor >= droppedCount)
      .map((call) => ({ ...call, anchor: call.anchor - droppedCount + 1 }))
    session.updatedAt = Date.now()
  }

  /** 斜杠命令 /compact：优先调用 Pi 内核真压缩，并同步外层持久化与工具卡片 */
  private async compactContext(session: HarnessSession): Promise<PromptResponse> {
    if (session.messages.length <= 4 && !session.pi?.hasActiveSession()) {
      await this.emitQuiet(session, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `当前上下文仅 ${session.messages.length} 条消息，无需压缩。` }
      })
      return { stopReason: 'end_turn' }
    }

    let summary = ''
    if (session.pi?.hasActiveSession()) {
      try {
        summary = await session.pi.compact()
      } catch (error) {
        log(`session ${session.sessionId} 内核压缩失败，降级本地摘要: ${describeError(error)}`)
      }
    }

    if (!summary) {
      const keepCount = 6
      if (session.messages.length <= keepCount) {
        await this.emitQuiet(session, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `当前上下文仅 ${session.messages.length} 条消息，无需压缩。` }
        })
        return { stopReason: 'end_turn' }
      }
      const oldMessages = session.messages.slice(0, session.messages.length - keepCount)
      const summaryLines = oldMessages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => {
          const text = typeof m.content === 'string' ? m.content : ''
          const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 160)
          return `- [${m.role}]: ${snippet}`
        })
        .slice(-20)
      summary = summaryLines.join('\n')
      this.applyCompactedSummaryToSession(session, summary, keepCount)
    }

    await this.persist(session)
    const compactConfig = this.loadConfig('compact')
    await this.emitUsage(session, compactConfig)
    await this.emitQuiet(session, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `上下文已压缩（当前保留最近 ${session.messages.length} 条记录）。`
      }
    })
    return { stopReason: 'end_turn' }
  }

  /** 斜杠命令 /status：直接回复一段状态文本，不写进历史 */
  private async reportStatus(session: HarnessSession): Promise<PromptResponse> {
    let config: HarnessConfig | null = null
    let configPath = ''
    try {
      const loaded = loadHarnessConfig()
      config = loaded.config
      configPath = loaded.path
      if (loaded.error) log(`配置解析失败（${loaded.path}）：${loaded.error}`)
    } catch (error) {
      log(`读取配置失败: ${describeError(error)}`)
    }

    const resolved = config ? resolveModelForSession(config, session.config.model) : null
    const contextUsed = this.currentContextTokens(session)
    const totalInput = Math.max(0, Math.round(session.usage.inputTokens))
    const totalOutput = Math.max(0, Math.round(session.usage.outputTokens))
    const totalUsed = totalInput + totalOutput
    const lines = [
      '当前会话状态：',
      `- 模型：${resolved?.label ?? session.config.model}（${resolved?.id ?? session.config.model}）`,
      resolved?.apiKey ? '- API Key：已配置' : '- API Key：未配置（在 MIR 设置 → ACP 智能体 → MIR Harness 里填写）',
      `- 推理强度：${session.config.thoughtLevel}`,
      `- 模式：${session.config.mode}`,
      `- 历史消息：${session.messages.length} 条`,
      `- 当前上下文占用：${contextUsed} / ${resolved?.contextWindow ?? 0} tokens`,
      `- 历史累计消耗：${totalUsed} tokens（输入 ${totalInput} / 输出 ${totalOutput}）`,
      `- 最大输出：${resolved?.maxTokens ?? 0} tokens`,
      `- 工作目录：${session.cwd}`,
      `- 配置文件：${configPath || '(未知)'}`
    ]

    await this.emitQuiet(session, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: lines.join('\n') }
    })
    return { stopReason: 'end_turn' }
  }

  /** 执行一次工具调用，并保证「一定有一条 tool 消息」回到历史里 */
  private async runToolCall(session: HarnessSession, call: ChatToolCall, signal: AbortSignal): Promise<void> {
    const toolCallId = this.claimToolCallId(session, call.id)
    const definition = findTool(call.name) ?? session.mcp.findTool(call.name)
    const parsed = parseToolArguments(call.arguments)
    const locations = parsed.ok ? extractLocations(parsed.args, session.cwd) : undefined
    const fallbackTitle = parsed.ok ? describeToolCall(call.name, parsed.args) : call.name || '工具调用'
    const kind = kindForTool(call.name)

    if (!definition) {
      const message = `未知工具：${call.name || '(未命名)'}。只可以使用系统提示里列出的工具。`
      log(`未知工具 ${call.name} (${toolCallId})`)
      await this.emitQuiet(session, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: message,
        kind: 'other',
        status: 'failed',
        content: [textContent(message)]
      })
      session.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: message })
      return
    }

    if (!parsed.ok) {
      const message = `工具参数解析失败：${parsed.error}`
      log(`工具参数解析失败 ${call.name} (${toolCallId}): ${parsed.error}`)
      await this.emitQuiet(session, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: fallbackTitle,
        kind,
        status: 'failed',
        content: [textContent(message)]
      })
      session.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: message })
      return
    }

    log(`tool ${call.name} -> in_progress (${toolCallId})`)
    // in_progress 卡片先给用户看：标题 / kind / 路径都是猜的，执行完再用结果修正
    await this.emit(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: fallbackTitle,
      kind,
      status: 'in_progress',
      locations,
      rawInput: parsed.args
    })

    const context = this.toolContext(session, toolCallId, signal)
    let result: ToolResult
    try {
      result = await definition.run(
        { id: call.id, name: call.name, arguments: call.arguments },
        parsed.args,
        context
      )
    } catch (error) {
      // 工具因为取消而抛的 AbortError 不算工具失败，交给 prompt 循环收尾
      if (isCancellation(error, signal)) throw error
      log(`tool ${call.name} failed: ${describeError(error)}`)
      result = {
        title: fallbackTitle,
        kind,
        text: `工具执行失败：${describeError(error)}`,
        isError: true
      }
    }

    const title = result.title?.trim() ? result.title : fallbackTitle
    const finalKind = result.kind ?? kind
    const finalLocations = result.locations ?? locations
    const display = (result.display ?? result.text ?? '').trim() || '(没有输出)'
    const ok = result.isError !== true
    log(`tool ${call.name} -> ${ok ? 'completed' : 'failed'} (${toolCallId})`)

    await this.emitQuiet(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      title,
      kind: finalKind,
      status: ok ? 'completed' : 'failed',
      content: [textContent(display)],
      ...(finalLocations && finalLocations.length > 0 ? { locations: finalLocations } : {})
    })

    session.messages.push({
      role: 'tool',
      toolCallId: call.id,
      toolName: call.name,
      content: result.text?.trim() ? result.text : display
    })
  }

  private toolContext(session: HarnessSession, toolCallId: string, signal: AbortSignal): ToolContext {
    return {
      cwd: session.cwd,
      mode: session.config.mode,
      signal,
      fs: {
        readText: (path: string) => this.readWorkspaceFile(session, path),
        writeText: (path: string, content: string) => this.writeWorkspaceFile(session, path, content)
      },
      requestPermission: (request: ToolPermissionRequest) =>
        this.requestPermission(session, toolCallId, request, signal),
      hasAllowance: (key: string) => session.allowances.has(key),
      rememberAllowance: (key: string) => {
        session.allowances.add(key)
      }
    }
  }

  /** ACP toolCallId：同一会话里不能重复，重复就加序号后缀 */
  private claimToolCallId(session: HarnessSession, rawId: string): string {
    const base = (rawId ?? '').trim() || `call_${session.usedToolCallIds.size + 1}`
    let candidate = base
    let suffix = 1
    while (session.usedToolCallIds.has(candidate)) {
      suffix += 1
      candidate = `${base}#${suffix}`
    }
    session.usedToolCallIds.add(candidate)
    return candidate
  }

  /* ------------------------------- 文件读写桥 ----------------------------- */

  private async readWorkspaceFile(session: HarnessSession, path: string): Promise<string> {
    const absolute = resolveSessionPath(session.cwd, path)
    if (this.clientFs.readTextFile) {
      const response = await this.connection.readTextFile({ sessionId: session.sessionId, path: absolute })
      return response.content
    }
    return readFile(absolute, 'utf8')
  }

  private async writeWorkspaceFile(session: HarnessSession, path: string, content: string): Promise<void> {
    const absolute = resolveSessionPath(session.cwd, path)
    if (this.clientFs.writeTextFile) {
      // 走客户端：MIR 会弹文件变更、广播 file-written 事件
      await this.connection.writeTextFile({ sessionId: session.sessionId, path: absolute, content })
      return
    }
    const parent = dirname(absolute)
    if (parent && parent !== absolute) {
      await mkdir(parent, { recursive: true })
    }
    await writeFile(absolute, content, 'utf8')
  }

  /* -------------------------------- 权限桥 -------------------------------- */

  private async requestPermission(
    session: HarnessSession,
    toolCallId: string,
    request: ToolPermissionRequest,
    signal: AbortSignal
  ): Promise<ToolPermissionOutcome> {
    const text = (request.content ?? request.title ?? '').trim() || '需要你的确认'
    const payload: RequestPermissionRequest = {
      sessionId: session.sessionId,
      toolCall: {
        toolCallId,
        title: request.title,
        kind: request.kind,
        content: [textContent(text)],
        ...(request.locations && request.locations.length > 0 ? { locations: request.locations } : {}),
        ...(request.rawInput === undefined ? {} : { rawInput: request.rawInput })
      },
      options: [
        { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'allow_always', name: '本会话总是允许', kind: 'allow_always' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' }
      ]
    }

    let outcome: RequestPermissionResponse['outcome'] | null = null
    try {
      outcome = await Promise.race([
        this.connection.requestPermission(payload).then((response) => response.outcome),
        abortOutcome(signal),
        timeoutOutcome(PERMISSION_TIMEOUT_MS)
      ])
    } catch (error) {
      log(`权限请求失败: ${describeError(error)}`)
      return 'reject'
    }

    if (!outcome || outcome.outcome === 'cancelled') {
      log(`权限请求未获响应，按拒绝处理 (${toolCallId})`)
      return 'reject'
    }
    if (outcome.optionId === 'allow_once') return 'allow_once'
    if (outcome.optionId === 'allow_always') return 'allow_always'
    return 'reject'
  }

  /* ------------------------------- 通知 / 落盘 ----------------------------- */

  private async emit(session: HarnessSession, update: SessionUpdate): Promise<void> {
    try {
      await this.connection.sessionUpdate({ sessionId: session.sessionId, update })
    } catch (error) {
      // 连接没了：继续跑循环没有意义，按取消收尾，别把 JSON-RPC 流炸掉
      log(`sessionUpdate(${update.sessionUpdate}) 投递失败: ${describeError(error)}`)
      throw new TurnCancelled()
    }
  }

  /** 连接已断开时也允许静默失败（用于收尾类通知：命令列表 / 用量 / 工具结果） */
  private async emitQuiet(session: HarnessSession, update: SessionUpdate): Promise<void> {
    try {
      await this.emit(session, update)
    } catch {
      // 忽略
    }
  }

  /** available_commands_update 延后一个 tick：先让 session/new 的响应写出去 */
  private announceCommands(session: HarnessSession): void {
    const timer = setTimeout(() => {
      void this.emitQuiet(session, {
        sessionUpdate: 'available_commands_update',
        availableCommands: AVAILABLE_COMMANDS
      })
    }, 0)
    if (typeof timer.unref === 'function') timer.unref()
  }

  private currentContextTokens(session: HarnessSession): number {
    const fromPi = session.pi?.getContextTokens() ?? 0
    if (fromPi > 0) {
      session.contextTokens = fromPi
      return fromPi
    }
    return Math.max(0, Math.round(session.contextTokens))
  }

  private async emitUsage(session: HarnessSession, config: HarnessConfig): Promise<void> {
    const used = this.currentContextTokens(session)
    const resolved = resolveModelForSession(config, session.config.model)
    const size = Math.max(1, Math.round(resolved.contextWindow || 1))
    const totalInputTokens = Math.max(0, Math.round(session.usage.inputTokens))
    const totalOutputTokens = Math.max(0, Math.round(session.usage.outputTokens))
    const totalTokens = totalInputTokens + totalOutputTokens
    await this.emitQuiet(session, {
      sessionUpdate: 'usage_update',
      used,
      size,
      _meta: {
        totalTokens,
        totalInputTokens,
        totalOutputTokens
      }
    })
  }

  private async persist(session: HarnessSession): Promise<void> {
    const record: PersistedSession = {
      sessionId: session.sessionId,
      cwd: session.cwd,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messages: session.messages,
      config: session.config
    }
    if (session.title) record.title = session.title
    if (session.toolHistory.length > 0) record.toolHistory = session.toolHistory
    if (session.usage.inputTokens > 0 || session.usage.outputTokens > 0 || session.contextTokens > 0) {
      record.usage = {
        inputTokens: Math.max(0, Math.round(session.usage.inputTokens)),
        outputTokens: Math.max(0, Math.round(session.usage.outputTokens)),
        contextTokens: Math.max(0, Math.round(session.contextTokens))
      }
    }
    try {
      writePersistedSession(record)
    } catch (error) {
      // 落盘失败不该打断对话；磁盘问题会在 session/list 时暴露
      log(`会话落盘失败 ${session.sessionId}: ${describeError(error)}`)
    }
  }

  /* -------------------------------- 配置 -------------------------------- */

  private loadConfig(context: string): HarnessConfig {
    try {
      const loaded = loadHarnessConfig()
      if (loaded.error) log(`配置解析失败（${loaded.path}）：${loaded.error}，已回落到默认值`)
      debug(
        `config(${context}) path=${loaded.path} exists=${loaded.exists} ` +
          `model=${loaded.config.model} approval=${loaded.config.approvalMode} maxTurns=${loaded.config.maxTurns}`
      )
      return loaded.config
    } catch (error) {
      log(`读取配置失败 (${context}): ${describeError(error)}`)
      throw new RequestError(INTERNAL_ERROR_CODE, `读取 MIR Harness 配置失败：${describeError(error)}`)
    }
  }

  /** 没配密钥时回 -32000：MIR 会走「需要认证」提示并打开设置 */
  private requireApiKey(config: HarnessConfig): void {
    const resolved = resolveModelForSession(config, config.model)
    if (!resolved.apiKey || !resolved.apiKey.trim()) {
      throw new RequestError(AUTH_REQUIRED_CODE, '需要先配置 MIR Harness 的 API Key', {
        authMethods: AUTH_METHODS
      })
    }
  }

  private requireSession(sessionId: string): HarnessSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new RequestError(INVALID_PARAMS_CODE, '会话不存在，请新建或加载会话')
    return session
  }

  /* ------------------------------ 会话重建 / 回放 -------------------------- */

  private restoreSession(
    persisted: PersistedSession,
    config: HarnessConfig,
    requestedCwd: string | null | undefined
  ): HarnessSession {
    const cwd = pickSessionCwd(persisted.cwd, requestedCwd)
    const persistedConfig: Partial<SessionConfigValues> = persisted.config ?? {}
    const model =
      typeof persistedConfig.model === 'string' && persistedConfig.model.trim()
        ? persistedConfig.model
        : config.model
    const thoughtLevel = THOUGHT_LEVELS.includes(persistedConfig.thoughtLevel as ThoughtLevel)
      ? (persistedConfig.thoughtLevel as ThoughtLevel)
      : THOUGHT_LEVEL_DEFAULT
    const mode: HarnessMode =
      persistedConfig.mode === 'readonly' || persistedConfig.mode === 'workspace' || persistedConfig.mode === 'full'
        ? persistedConfig.mode
        : defaultMode(config)

    return {
      sessionId: persisted.sessionId,
      cwd,
      title: persisted.title,
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
      messages: persisted.messages,
      config: { model, thoughtLevel, mode },
      allowances: new Set<string>(),
      abort: null,
      usage: {
        inputTokens: persisted.usage?.inputTokens ?? 0,
        outputTokens: persisted.usage?.outputTokens ?? 0
      },
      contextTokens: persisted.usage?.contextTokens ?? 0,
      usedToolCallIds: new Set<string>(),
      pendingInputs: new Map<string, string>(),
      toolHistory: persisted.toolHistory ? [...persisted.toolHistory] : [],
      openToolCalls: new Map<string, PersistedToolCall>(),
      lastToolPersistAt: 0,
      mcp: new SessionMcpRegistry()
    }
  }

  private register(session: HarnessSession): void {
    const existing = this.sessions.get(session.sessionId)
    existing?.abort?.abort()
    existing?.mcp.dispose()
    this.sessions.set(session.sessionId, session)
  }

  /**
   * 回放历史：user / assistant 文本 / 推理 / 工具卡片各发一条 chunk。
   * 单条截断到 REPLAY_MESSAGE_LIMIT，避免一次 load 灌出几 MB 的 JSON 行。
   *
   * 工具卡片（toolHistory）按 anchor 插回对应位置：anchor === i 的调用发生在
   * messages[i - 1] 之后，所以要先把它发完再发 messages[i]。
   */
  private async replayHistory(session: HarnessSession): Promise<void> {
    const messages = Array.isArray(session.messages) ? session.messages : []
    const toolCalls = Array.isArray(session.toolHistory) ? session.toolHistory : []
    const byAnchor = new Map<number, PersistedToolCall[]>()
    for (const call of toolCalls) {
      const anchor = Number.isFinite(call.anchor) ? Math.max(0, Math.min(call.anchor, messages.length)) : messages.length
      const bucket = byAnchor.get(anchor)
      if (bucket) bucket.push(call)
      else byAnchor.set(anchor, [call])
    }

    let toolIndex = 0
    const replayToolsAt = async (anchor: number): Promise<void> => {
      const bucket = byAnchor.get(anchor)
      if (!bucket) return
      for (const call of bucket) {
        toolIndex += 1
        const output = replayText(call.output)
        await this.emit(session, {
          sessionUpdate: 'tool_call',
          toolCallId: `history-tool-${toolIndex}`,
          title: call.title || call.toolName || '工具调用',
          kind: call.kind ?? kindForTool(call.toolName),
          // 中途被打断的工具没有收尾，回放时不要谎报成功
          status: call.status === 'in_progress' ? 'failed' : call.status,
          ...(output ? { content: [textContent(output)] } : {}),
          ...(call.rawInput === undefined ? {} : { rawInput: call.rawInput }),
          ...(call.locations && call.locations.length > 0 ? { locations: call.locations } : {})
        })
      }
    }

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      try {
        // anchor === index 的工具调用发生在上一条消息之后、当前消息之前
        await replayToolsAt(index)

        if (!message || typeof message !== 'object') continue
        if (message.role === 'user') {
          const imageCount = Array.isArray(message.images) ? message.images.length : 0
          const text = replayText(message.content)
          const replayTextValue = imageCount > 0 ? `${text}${text ? ' ' : ''}[图片 ×${imageCount}]` : text
          if (replayTextValue) {
            await this.emit(session, {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: replayTextValue }
            })
          }
        } else if (message.role === 'assistant') {
          const reasoning = replayText(message.reasoning)
          if (reasoning) {
            await this.emit(session, {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: reasoning }
            })
          }
          const text = replayText(message.content)
          if (text) {
            await this.emit(session, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text }
            })
          }
        } else if (message.role === 'tool') {
          // 旧格式（未迁移到 Pi 内核前写入的会话）里的 tool 消息
          toolIndex += 1
          const text = replayText(message.content)
          const toolName = (message.toolName ?? '').trim()
          await this.emit(session, {
            sessionUpdate: 'tool_call',
            toolCallId: `history-tool-${toolIndex}`,
            title: toolName || '工具结果',
            kind: kindForTool(toolName),
            status: 'completed',
            ...(text ? { content: [textContent(text)] } : {})
          })
        }
      } catch (error) {
        // 回放中途连接断了：别让 session/load 挂在一个必然失败的请求上
        log(`历史回放中断（已回放 ${toolIndex} 个工具结果）: ${describeError(error)}`)
        return
      }
    }

    // anchor 落在末尾（最后一轮的工具调用）在这里补发
    try {
      await replayToolsAt(messages.length)
    } catch (error) {
      log(`历史回放中断（已回放 ${toolIndex} 个工具结果）: ${describeError(error)}`)
    }
  }

  /* --------------------------- 工具调用历史记录 --------------------------- */

  /**
   * 工具卡片只存在于 UI / 历史回放里（Pi 内核自己维护上下文），
   * 所以这里单独记一份，保证重启后 session/load 还能把卡片放回去。
   */
  private recordToolStart(
    session: HarnessSession,
    toolCallId: string,
    toolName: string,
    title: string,
    kind: ToolResult['kind'],
    args: Record<string, unknown>
  ): void {
    const record: PersistedToolCall = {
      toolCallId,
      toolName,
      title,
      kind,
      status: 'in_progress',
      rawInput: args,
      anchor: session.messages.length,
      at: Date.now()
    }
    const locations = extractLocations(args, session.cwd)
    if (locations && locations.length > 0) record.locations = locations
    session.toolHistory.push(record)
    session.openToolCalls.set(toolCallId, record)
    session.updatedAt = Date.now()
  }

  private recordToolUpdate(session: HarnessSession, toolCallId: string, output: string): void {
    const record = session.openToolCalls.get(toolCallId)
    if (!record || !output) return
    record.output = clipToolOutput(output)
  }

  private recordToolEnd(session: HarnessSession, toolCallId: string, output: string, isError: boolean): void {
    const record = session.openToolCalls.get(toolCallId)
    if (!record) return
    session.openToolCalls.delete(toolCallId)
    record.status = isError ? 'failed' : 'completed'
    if (output) record.output = clipToolOutput(output)
    session.updatedAt = Date.now()
    // 一轮里工具可能很多：每个工具收尾都落盘，但至少隔 TOOL_PERSIST_INTERVAL_MS 一次，
    // 避免几百个工具把整个会话 JSON 重写几百遍
    const now = Date.now()
    if (now - session.lastToolPersistAt >= TOOL_PERSIST_INTERVAL_MS) {
      session.lastToolPersistAt = now
      void this.persist(session)
    }
  }

  /** 一轮结束时把还没收尾的工具（被取消 / 进程被杀）统一标成失败，避免回放时一直转圈 */
  private closeDanglingToolCalls(session: HarnessSession): void {
    for (const record of session.openToolCalls.values()) {
      record.status = 'failed'
    }
    session.openToolCalls.clear()
  }

  /* ------------------------------- 响应构造 ------------------------------- */

  private modesFor(session: HarnessSession): SessionModeState {
    return {
      currentModeId: session.config.mode,
      availableModes: MODE_DEFINITIONS.map((mode) => ({
        id: mode.id,
        name: mode.name,
        description: mode.description
      }))
    }
  }

  private configOptionsFor(session: HarnessSession, config: HarnessConfig): SessionConfigOption[] {
    return [
      {
        id: 'model',
        name: 'Model',
        description: '选择 MIR Harness 使用的模型',
        category: 'model',
        type: 'select',
        currentValue: session.config.model,
        options: modelChoices(config)
      },
      {
        id: 'thought_level',
        name: 'Reasoning effort',
        description: '推理强度',
        category: 'thought_level',
        type: 'select',
        currentValue: session.config.thoughtLevel,
        options: THOUGHT_LEVEL_OPTIONS
      }
    ]
  }

  private toSessionInfo(summary: PersistedSessionSummary): SessionInfo {
    const info: SessionInfo = { sessionId: summary.sessionId, cwd: summary.cwd }
    if (summary.title) info.title = summary.title
    if (Number.isFinite(summary.updatedAt)) info.updatedAt = new Date(summary.updatedAt).toISOString()
    return info
  }

  private buildMirMemoryPrompt(session: HarnessSession): string {
    if (!session.mcp.findTool('mir_remember')) {
      return ''
    }

    const memoryPath = join(homedir(), '.mir', 'assistant-memory.md')
    let rawContent = ''
    try {
      if (existsSync(memoryPath)) {
        rawContent = readFileSync(memoryPath, 'utf8')
      }
    } catch {
      rawContent = ''
    }
    const { text: slicedMemory, notice: memoryNotice } = memoryPromptSlice(rawContent)

    const isMainAssistant = session.sessionRole === 'assistant-main'
    const taskGuidance = session.mcp.findTool('mir_task_dispatch')
      ? isMainAssistant
        ? [
            '',
            '【Mir 主会话职责定位与强制默认派发规则（最高优先级）】',
            '你是用户的常驻工程主管（Manager / Orchestrator），核心职责是理解意图、拆解任务、异步派发给专业 Worker 并验收闭环，而不是自己下场编码或跑命令。',
            '你必须默认将任务派发给 Worker，严格遵守以下执行边界：',
            '1. **仅限主会话直接处理（例外白名单）**：',
            '   - 纯概念问答、日常闲聊、方案讨论（不涉及读仓库/改代码/跑命令）；',
            '   - 记忆读写（mir_remember / mir_recall / mir_forget / mir_memory_archive）；',
            '   - IDE 界面/状态/浏览器控制（mir_get_state / mir_open_file / mir_browser_* / mir_tab_manage 等）；',
            '   - 仅当用户明确要求「你直接改/就在这里执行/不要派发」时，才允许在主会话直接动用 read/edit/write/bash；',
            '   - 为同仓库多任务并行做调度前置准备（创建 `git worktree`、软链 `node_modules`、更新 `docs/parallel-coordination.md` 锁定文件边界）或最终统一合并/清理 worktree 时，可由主会话直接执行最小必要的 git/协调文件操作。',
            '2. **其他所有工程与多步任务——必须默认派发（先派发，禁止自己动手）**：',
            '   - 即使主会话当前 `cwd` 本身就是一个项目目录（或者你已经对这个仓库很熟悉），凡涉及**读代码/查仓库/检索文件、修改代码/写文件、执行编译/构建/测试/Git/脚本/发版命令、修复 Bug、实现需求、或在某个项目目录下排查问题**等工程任务，仍必须默认通过 `mir_task` + `mir_task_dispatch` 派发给 Worker 执行，不要在主会话直接动手。',
            '   - **禁止**在主会话直接调用 read/grep/find/ls/edit/write/bash 去替 Worker 干活！',
            '   - 正确动作：先调用 `mir_get_state` 确认目标项目绝对路径（或从记忆读取常用路径），随后**立即**调用 `mir_task(action="create")` + `mir_task_dispatch(cwd=..., agentId="mir-harness" 或用户指定 Agent)` 把完整任务异步派发出去。',
            '   - 注意：哪怕只是一个看起来很快的排查、改一行代码、跑一条命令或执行发版流程，默认也必须走 `mir_task` + `mir_task_dispatch`，保持主会话上下文轻量、可并发、可追踪。',
            '3. **同仓库多任务默认并行与 Worktree 协调机制（标准工作流）**：',
            '   - **默认并行，不无故串行**：当用户在同一个项目中提出多个可独立拆分的任务时（如同时改 UI 与改后端/Agent、或文件边界互不重叠的多个需求），**不要无故使用 `dependsOn` 串行排队**，应默认并行派发多个 Worker。仅当任务间存在强前后依赖或必须修改同一组强耦合文件时，才使用 `dependsOn` 串行。',
            '   - **Worktree 隔离与协调文档**：同仓库多任务并行前，主会话先为每个并行任务创建独立 `git worktree` 与分支（如 `/tmp/mir-wt-<slug>`，分支 `feat/<slug>`，并按需软链主仓库 `node_modules`），在项目内维护简洁的协调文档（如 `docs/parallel-coordination.md`）锁定各 Worker 的分支、工作目录（`cwd`）与互不重叠的文件边界。',
            '   - **并行 Worker 边界约束**：派发时在 `prompt` 中明确要求每个 Worker 仅在分配的 worktree 目录与文件边界内开发验证、在各自 `feat/*` 分支提交 commit，**禁止修改 `package.json` 版本号、禁止打 tag、禁止直接 push `main`**。',
            '   - **主会话统一合流发版**：待全部并行 Worker 验收通过后，再由主会话按序合并各 `feat/*` 分支、执行全量验证、统一升级版本并打 tag 发布，最后清理临时 worktree 与分支。',
            '4. **派发后立即收口等待**：',
            '   - 调用 `mir_task_dispatch` 成功返回后，用一两句话向用户汇报「已创建任务并派给谁、目标是什么、等待 Worker 完成」，然后立即结束本轮！不要轮询、不要 sleep、不要自己再补做验证。系统会在 Worker 结束时自动唤醒你。',
            '5. **唤醒验收与闭环**：',
            '   - 收到 `[Worker 空闲通知]` / `[Worker 已取消]` / `[依赖就绪通知]` / `[系统重启恢复]` 时，先调用 `mir_read_agent` 查看 Worker 真实输出与结果，再决定用 `mir_task` 标为 `done`（checklist 未全勾需传 `waiver` 或逐项 `check`）、继续 `mir_task_dispatch` 续派，或标为 `blocked` 请用户拍板。若收到 `[Worker 已取消]`，先向用户汇报进度并等待指示，绝不擅自重启或改派。',
            '6. **任务结单前自主复盘与知识沉淀（必须执行，保持精炼静默）**：',
            '   - 每次准备调用 `mir_task(action="transition", status="done")` 或向用户汇报任务完成前，快速执行一次简短复盘（仅沉淀真正有长期价值的新发现，避免刷无意义流水账）：',
            '     a) 核查本次任务是否暴露了**新的长期事实、用户偏好/纠偏、避坑经验或可复用流程**；',
            '     b) 将跨会话通用偏好、常用路径或关键结论通过 `mir_remember` 写入核心记忆（严格精简；长流程/详细踩坑规范用 `mir_memory_archive` 归档，核心记忆仅留指针）；',
            '     c) 若沉淀出**项目级工程规范**，可按需写入目标项目的 `.mir/rules.md`（优先，本 Harness 自动注入，亦兼容 `AGENTS.md`/`CLAUDE.md`）；若沉淀出**可跨会话复用的多步工作流/SOP**，可整理为 Skill（`.agents/skills/<name>/SKILL.md`、`~/.agents/skills/<name>/SKILL.md` 或 `.pi/skills/<name>/SKILL.md`）；',
            '     d) 写入/沉淀动作静默高效完成即可；最后再调用 `mir_task` 标为 `done`，并在结单汇报中用 1 句话点明已沉淀的关键经验/规则（若本次无新增长期价值信息则正常结单，不强行写入）。'
          ].join('\n')
        : [
            '',
            '【Mir 分支会话工作规范】',
            '你是 Mir 助手在当前工作区的分支/支线会话（已继承长期记忆与 mir-ide 工具）：',
            '1. 专注于当前工作目录的代码分析、开发与用户交付的直接任务，不要像工程主管那样动辄把本职工作转包给其他 Agent。',
            '2. 若你是被 Mir 主会话派发来执行特定任务的，请直接完成任务并输出清晰结果；除非用户明确要求，否则不要再创建下游任务。'
          ].join('\n')
      : ''

    return [
      '【Mir 长期记忆与主动记忆规范】',
      '你拥有跨会话长期记忆能力（工具：mir_remember / mir_recall / mir_forget / mir_memory_archive，核心存储于 ~/.mir/assistant-memory.md）：',
      '1. **主动即时捕获（无需等用户说“记住”）**：对话中一旦发现用户明确要求记住，或**表达了偏好、界面/交互习惯、纠错反馈、反复强调的硬性要求**（例如“不要胶囊”“列表用 Tab + 中间详情”“默认派发任务”“中文回复”等），**立即静默调用 `mir_remember`（长规范/长流程改用 `mir_memory_archive`）写入长期记忆**，绝不漏记；日常回答中顺带完成，不要长篇表态。',
      '2. **其他高价值长期信息主动沉淀**：出现跨会话有价值的常用项目路径、技术栈约定、常用环境/接口信息、关键避坑结论时，主动调用 `mir_remember` 记下（跳过一次性闲聊、临时状态与密码/密钥明文；不要每句话强行写无意义记录）。',
      '3. **预算与归档纪律**：核心记忆严格控制预算（3600 字 / 25 条，单条 ≤350 字），长规范、长流程与案例集用 `mir_memory_archive` 存入 `~/.mir/assistant-memory-archive/<slug>.md`，核心记忆仅留一行指针。',
      '4. **纠偏与淘汰**：若发现已有记忆与用户最新反馈冲突、已过时或用户要求遗忘，主动调用 `mir_forget` 删除旧条目并按需用 `mir_remember` 写入新版。',
      slicedMemory
        ? `\n以下是当前已记住的长期记忆内容：\n\`\`\`markdown\n${slicedMemory}\n\`\`\``
        : '\n当前长期记忆为空。',
      memoryNotice,
      taskGuidance
    ]
      .filter(Boolean)
      .join('\n')
  }

  private systemMessage(session: HarnessSession, config: HarnessConfig): ChatMessage {
    const parts: string[] = []
    const prompt = (config.systemPrompt ?? '').trim()
    if (prompt) parts.push(prompt)
    parts.push(workingDirectoryNote(session.cwd))
    const projectCtx = buildProjectContext(session.cwd)
    if (projectCtx) parts.push(projectCtx)
    const memoryCtx = this.buildMirMemoryPrompt(session)
    if (memoryCtx) parts.push(memoryCtx)
    parts.push(
      session.config.mode === 'readonly'
        ? '当前权限模式：仅可查看。仅允许读取与搜索，禁止修改任何文件或执行命令。'
        : session.config.mode === 'full'
          ? '当前权限模式：完全控制。所有文件修改与命令均已授权执行。'
          : '当前权限模式：工作区内。工作区内的写文件与命令可以直接执行，越出工作区的操作需请求用户确认。'
    )
    return { role: 'system', content: parts.join('\n\n') }
  }

  /** 把一轮里已经产生的文本 / 推理写进历史（取消时保留用户已经看到的内容） */
  private recordAssistant(session: HarnessSession, text: string, reasoning: string): void {
    const hasText = text.trim().length > 0
    const hasReasoning = reasoning.trim().length > 0
    if (!hasText && !hasReasoning) return
    const message: ChatMessage = { role: 'assistant', content: text }
    if (hasReasoning) message.reasoning = reasoning
    session.messages.push(message)
  }

  /**
   * 被用户硬打断时留一条系统注记：下一轮模型能看到「现场可能不完整」，先去核查再继续。
   */
  private recordPreemptNotice(session: HarnessSession): void {
    if (!session.preemptedInTurn) return
    session.preemptedInTurn = false
    session.messages.push({
      role: 'user',
      content:
        '[系统提示] 用户刚刚打断了你正在执行的任务。现场可能不完整（命令被中止、文件可能只写了一半）。' +
        '请先用只读方式核查当前状态，再按用户的新要求继续。'
    })
  }

  /**
   * 把恢复出来的历史交给内核。
   *
   * Pi 只从 SessionManager 里读已有对话，而引擎是按需懒建的，
   * 所以必须在建引擎时就把历史预置进去；否则 load / resume 之后的第一轮，
   * 模型只能看到用户新发的那一条（等于重启即失忆）。
   * 若磁盘历史过长（主会话跨天/跨重启长期复用），按预算自动保留摘要与最近消息，避免撑爆上下文。
   */
  private seedEngineHistory(session: HarnessSession): void {
    if (session.messages.length === 0) return
    const bounded = this.boundSeedHistory(session.messages)
    this.ensurePiEngine(session).seedHistory(bounded)
  }

  private boundSeedHistory(messages: ChatMessage[], maxMessages = 40, maxChars = 60_000): ChatMessage[] {
    const textMessages = messages.filter(
      (m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim().length > 0
    )
    if (textMessages.length <= maxMessages) {
      const totalChars = textMessages.reduce((sum, m) => sum + m.content.length, 0)
      if (totalChars <= maxChars) return textMessages
    }

    const kept: ChatMessage[] = []
    let usedChars = 0
    for (let i = textMessages.length - 1; i >= 0; i -= 1) {
      const msg = textMessages[i]
      if (kept.length >= maxMessages) break
      if (kept.length >= 6 && usedChars + msg.content.length > maxChars) break
      kept.unshift(msg)
      usedChars += msg.content.length
    }

    const droppedCount = textMessages.length - kept.length
    if (droppedCount <= 0) return kept
    const dropped = textMessages.slice(0, droppedCount)
    const snippetLines = dropped
      .slice(-16)
      .map((m) => `- [${m.role}]: ${m.content.replace(/\s+/g, ' ').trim().slice(0, 140)}`)
    const summaryMsg: ChatMessage = {
      role: 'user',
      content: `【跨重启早期历史摘要（已自动折叠最早 ${droppedCount} 条对话）】\n${snippetLines.join('\n')}`
    }
    return [summaryMsg, ...kept]
  }

  /** 懒加载并复用会话级 PiSessionEngine，同步转发流式事件与权限请求 */
  private ensurePiEngine(session: HarnessSession): PiSessionEngine {
    if (!session.pi) {
      session.pi = new PiSessionEngine({
        cwd: session.cwd,
        mcp: session.mcp,
        callbacks: {
          onTextDelta: (text) => {
            const messageId = session.turnContext?.messageId
            void this.emit(session, {
              sessionUpdate: 'agent_message_chunk',
              messageId,
              content: { type: 'text', text }
            })
          },
          onThinkingDelta: (text) => {
            const messageId = session.turnContext?.messageId
            void this.emit(session, {
              sessionUpdate: 'agent_thought_chunk',
              messageId,
              content: { type: 'text', text }
            })
          },
          onToolStart: (toolCallId, toolName, args) => {
            session.usedToolCallIds.add(toolCallId)
            const kind = kindForTool(toolName)
            const title = describeToolCall(toolName, args)
            this.recordToolStart(session, toolCallId, toolName, title, kind, args)
            void this.emit(session, {
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              kind,
              status: 'in_progress',
              rawInput: args
            })
          },
          onToolUpdate: (toolCallId, _toolName, _args, output) => {
            this.recordToolUpdate(session, toolCallId, output)
            void this.emit(session, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'in_progress',
              content: output ? [textContent(output)] : undefined
            })
          },
          onToolEnd: (toolCallId, _toolName, output, isError) => {
            this.recordToolEnd(session, toolCallId, output, isError)
            void this.emit(session, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isError ? 'failed' : 'completed',
              rawOutput: output,
              content: output ? [textContent(output)] : undefined
            })
          },
          onQueueChange: (pending) => {
            void this.emitInputQueue(session, pending)
            // 队列变短说明有条插话被消费掉了：把最早那条标记为「已送达」
            if (pending < session.pendingInputs.size) {
              const delivered = session.pendingInputs.keys().next()
              if (!delivered.done) {
                session.pendingInputs.delete(delivered.value)
                void this.emitInputDelivered(session, delivered.value)
              }
            }
          },
          onRetryState: (retryState) => {
            if (retryState) {
              const delaySec = Math.max(1, Math.round(retryState.delayMs / 1000))
              const delayLabel =
                delaySec >= 60
                  ? `${Math.floor(delaySec / 60)}m${delaySec % 60 ? `${delaySec % 60}s` : ''}`
                  : `${delaySec}s`
              const briefError = retryState.error.replace(/\s+/g, ' ').trim().slice(0, 80)
              const thoughtText = `\n⏳ 模型接口异常（${briefError}），${delayLabel} 后自动第 ${retryState.attempt}/${retryState.maxAttempts} 次重试…\n`
              void this.emitQuiet(session, {
                sessionUpdate: 'agent_thought_chunk',
                messageId: session.turnContext?.messageId,
                content: { type: 'text', text: thoughtText }
              })
              void this.connection
                .extNotification(EXT_RETRY_STATUS, {
                  sessionId: session.sessionId,
                  retrying: true,
                  attempt: retryState.attempt,
                  maxAttempts: retryState.maxAttempts,
                  delayMs: retryState.delayMs,
                  nextRetryAt: retryState.nextRetryAt,
                  lastError: retryState.error
                })
                .catch(() => undefined)
            } else {
              void this.connection
                .extNotification(EXT_RETRY_STATUS, {
                  sessionId: session.sessionId,
                  retrying: false
                })
                .catch(() => undefined)
            }
          },
          onUsage: (input, output, contextTokens) => {
            if (session.turnContext) {
              session.turnContext.turnUsage.inputTokens += input
              session.turnContext.turnUsage.outputTokens += output
            }
            session.usage.inputTokens += input
            session.usage.outputTokens += output
            if (typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0) {
              session.contextTokens = Math.round(contextTokens)
            } else {
              session.contextTokens = Math.max(0, Math.round(input + output))
            }
            try {
              const latestConfig = loadHarnessConfig().config
              void this.emitUsage(session, latestConfig)
            } catch {
              // ignore usage broadcast error
            }
          },
          onCompacted: (summary) => {
            this.applyCompactedSummaryToSession(session, summary)
            const tokensAfter = session.pi?.getContextTokens() ?? 0
            session.contextTokens = tokensAfter
            void this.persist(session)
            try {
              const latestConfig = loadHarnessConfig().config
              void this.emitUsage(session, latestConfig)
            } catch {
              // ignore usage broadcast error
            }
            log(`session ${session.sessionId} 内核已自动压缩上下文，同步落盘（保留 ${session.messages.length} 条记录，当前上下文约 ${tokensAfter} tokens）`)
          },
          checkPermission: async (toolName, args) => {
            if (session.config.mode === 'readonly') {
              throw new Error('当前处于只读模式，禁止修改文件或执行命令')
            }
            if (session.config.mode === 'full') return

            // workspace 模式：工作区内的写入与常规命令自动放行，越出工作区则发起审批
            if (toolName === 'edit' || toolName === 'write') {
              const target = typeof args.path === 'string' ? args.path : ''
              if (target && isPathInsideDir(target, session.cwd)) return
            } else if (toolName === 'bash') {
              const cmd = typeof args.command === 'string' ? args.command : ''
              const absMatches = cmd.match(/(?:^|\s)(\/[^\s'"`]+)/g) ?? []
              const outside = absMatches.some((raw) => !isPathInsideDir(raw.trim(), session.cwd))
              if (!outside) return
            }

            const allowanceKey = toolName === 'bash' ? 'run_command' : 'write_file'
            if (session.allowances.has(allowanceKey)) return
            const signal = session.turnContext?.signal ?? new AbortController().signal
            const kind = kindForTool(toolName)
            const title = describeToolCall(toolName, args)
            const permId = `perm-${randomUUID()}`
            const decision = await this.requestPermission(
              session,
              permId,
              {
                title,
                kind,
                rawInput: args
              },
              signal
            )
            if (decision === 'reject') {
              throw new Error('用户拒绝了该操作权限')
            }
            if (decision === 'allow_always') {
              session.allowances.add(allowanceKey)
            }
          }
        }
      })
    }
    return session.pi
  }

  private async finishCancelled(session: HarnessSession): Promise<PromptResponse> {
    session.updatedAt = Date.now()
    await this.persist(session)
    debug(`session ${session.sessionId} 本轮已取消`)
    return { stopReason: 'cancelled' }
  }
}

/** 权限请求的兜底超时：MIR 侧 60s 会回 cancelled，这里只防客户端彻底失联 */
function timeoutOutcome(ms: number): Promise<null> {
  return new Promise<null>((resolveTimeout) => {
    const timer = setTimeout(() => resolveTimeout(null), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}
