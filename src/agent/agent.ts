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
import { dirname, isAbsolute, resolve } from 'node:path'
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
import type { AcpStepMetrics, AcpTurnMetrics, AcpUsageMeta } from '../shared/acp'
import type { HarnessConfig } from '../shared/harness'
import { formatExactNumber, formatTokenCount } from '../shared/tokenFormat'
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
import { remoteExecRegistry, type RemoteRpc } from './remoteOps'
import { allowanceKeyForTool } from './toolAllowance'
import { REMOTE_PUSH, readMirSessionMeta } from '../shared/remoteAgent'
import { remoteSessionPromptSection } from './hostTools'
import {
  buildHandoffPlan,
  HANDOFF_HISTORY_HINT,
  type HandoffAcceptResult,
  type HandoffRequest
} from './handoffTool'
import { buildProjectContext } from './projectContext'
import {
  memoryArchiveIndexSection,
  memoryPromptSlice,
  ASSISTANT_MEMORY_FILE
} from '../main/assistant/memory'
import { currentGlobalMemoryBudget, currentProjectMemoryBudget } from '../main/assistant/memoryConfig'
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
  HandoffRecord,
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

/**
 * 从 `session/new` / `load` / `resume` 的 `_meta.mir.remote` 取远程绑定。
 *
 * 主进程会在 `cwd` 命中远程项目锚点目录时下发这个字段（见 sessionManager 的
 * `remoteSessionMetaFor`）。`assistant-main` 会话的 cwd 是 `~/.mir/assistant-workspace`，
 * 永远不会命中锚点目录，所以主会话拿不到 remote（不会误走远程执行）。
 */
function remoteBindingFromMeta(
  meta: unknown
): { poolKey: string; remotePath: string; anchorPath: string } | undefined {
  const parsed = readMirSessionMeta(meta)
  return parsed.remote
    ? {
        poolKey: parsed.remote.poolKey,
        remotePath: parsed.remote.remotePath,
        anchorPath: parsed.remote.anchorPath
      }
    : undefined
}

const AVAILABLE_COMMANDS: AvailableCommand[] = [
  { name: 'clear', description: '清空当前会话上下文（保留会话 id 与标题）' },
  { name: 'compact', description: '压缩较早的对话上下文为摘要，释放上下文窗口' },
  { name: 'handoff', description: '开新上下文但保留同一会话记录（可附交接说明：/handoff <note>）' },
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
/** 扩展通知：设置里保存了模型 / 接口配置，MIR 让 Agent 重读配置并推新 configOptions */
const EXT_CONFIG_RELOAD = 'mir/config/reload'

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
  /** 会话历史累计分布统计（Gen #N / 缓存分布 / 思考 vs 正文） */
  sessionStats: {
    totalCalls: number
    totalUncachedInputTokens: number
    totalCacheReadTokens: number
    totalCacheWriteTokens: number
    totalThinkingTokens: number
    totalTextOrToolTokens: number
    hasThinkingSplit: boolean
    turns: number
    totalDurationMs: number
    lastStep?: AcpStepMetrics
    lastTurn?: AcpTurnMetrics
  }
  /** 当前真实上下文占用（tokens，最新一次有效上下文大小） */
  contextTokens: number
  /** 已经发过 ACP tool_call 的 id，避免同一 id 的卡片互相覆盖 */
  usedToolCallIds: Set<string>
  /** 会话级 MCP client 与工具注册表 */
  mcp: SessionMcpRegistry
  /** 会话角色：assistant-main（主会话）| assistant-branch（分支/支线）| worker */
  sessionRole?: 'assistant-main' | 'assistant-branch' | 'worker'
  /**
   * 远程容器项目的会话绑定（来自 `session/new` 的 `_meta.mir.remote`）。
   * 有它时：Pi 内核的工具全部落在远程容器，并额外注册 `host_*` 逃生命名空间。
   */
  remote?: { poolKey: string; remotePath: string; anchorPath: string }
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
  /**
   * 已登记的上下文交接（mir_handoff 工具调用 / /handoff 命令）：
   * 在**本轮结束后**统一生效（工具执行期间 reset 内核会话会 dispose 正在使用的 AgentSession）。
   */
  pendingHandoff?: { note: string; reason?: string; requestedAt: number }
  /** 上下文交接历史（只增不改，随 PersistedSession 落盘） */
  handoffs?: HandoffRecord[]
}

/** 客户端声明的 fs 能力（决定文件读写走 ACP 还是本地 node:fs） */
interface ClientFileCapabilities {
  readTextFile: boolean
  writeTextFile: boolean
}

type ParsedArguments = { ok: true; args: Record<string, unknown> } | { ok: false; error: string }

type SlashCommand = 'clear' | 'compact' | 'handoff' | 'status'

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
  if (name === 'clear' || name === 'compact' || name === 'handoff' || name === 'status') return name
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

function replayText(value: string | undefined, limit = REPLAY_MESSAGE_LIMIT): string {
  if (typeof value !== 'string') return ''
  if (!value.trim()) return ''
  return value.length > limit ? `${value.slice(0, limit)}…` : value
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
      sessionStats: {
        totalCalls: 0,
        totalUncachedInputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        totalThinkingTokens: 0,
        totalTextOrToolTokens: 0,
        hasThinkingSplit: false,
        turns: 0,
        totalDurationMs: 0
      },
      contextTokens: 0,
      usedToolCallIds: new Set<string>(),
      pendingInputs: new Map<string, string>(),
      toolHistory: [],
      openToolCalls: new Map<string, PersistedToolCall>(),
      lastToolPersistAt: 0,
      handoffs: [],
      mcp: new SessionMcpRegistry(),
      sessionRole: extractMirSessionRole(params.mcpServers)
    }
    // 远程容器项目会话：把绑定记在 session 上（后续 ensurePiEngine 据此切远程工具面）
    const remoteBinding = remoteBindingFromMeta(params._meta)
    if (remoteBinding) session.remote = remoteBinding
    await session.mcp.init(params.mcpServers, cwd)
    this.sessions.set(session.sessionId, session)
    log(
      `session/new ${session.sessionId} cwd=${cwd} model=${session.config.model} mode=${session.config.mode}` +
        (remoteBinding ? ` remote=${remoteBinding.poolKey}:${remoteBinding.remotePath}` : '')
    )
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
    const remoteBinding = remoteBindingFromMeta(params._meta)
    if (remoteBinding) session.remote = remoteBinding
    else delete session.remote
    await session.mcp.init(params.mcpServers, session.cwd)
    log(`session/load ${session.sessionId} cwd=${session.cwd} messages=${session.messages.length}${remoteBinding ? ' remote=' + remoteBinding.poolKey : ''}`)

    // 先登记再回放：MIR 收到回放 chunk 时就能按 sessionId 归位
    this.register(session)
    // 恢复出来的历史要真正交给内核，否则 load 之后的第一轮模型看不到任何上下文
    this.seedEngineHistory(session)
    await this.replayHistory(session)
    this.announceCommands(session)
    if (
      session.contextTokens > 0 ||
      session.usage.inputTokens > 0 ||
      session.usage.outputTokens > 0 ||
      session.sessionStats.totalCalls > 0
    ) {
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
    const remoteBinding = remoteBindingFromMeta(params._meta)
    if (remoteBinding) session.remote = remoteBinding
    else delete session.remote
    await session.mcp.init(params.mcpServers, session.cwd)
    log(`session/resume ${session.sessionId} cwd=${session.cwd} messages=${session.messages.length}${remoteBinding ? ' remote=' + remoteBinding.poolKey : ''}`)
    this.register(session)
    this.seedEngineHistory(session)
    this.announceCommands(session)
    if (
      session.contextTokens > 0 ||
      session.usage.inputTokens > 0 ||
      session.usage.outputTokens > 0 ||
      session.sessionStats.totalCalls > 0
    ) {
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

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    if (method === EXT_CONFIG_RELOAD) {
      await this.reloadConfigForSessions(params)
      return
    }
    // 远程 exec 的流式输出 / 退出：按 execId 配对给挂起的 bash 工具 Promise
    if (method === REMOTE_PUSH.execData || method === REMOTE_PUSH.execExit) {
      remoteExecRegistry.handleNotification(method, params ?? {})
      return
    }
    debug(`忽略未知扩展通知 ${method}`)
  }

  /**
   * 处理 mir/config/reload：重读磁盘配置，把受影响会话的 configOptions 重新推给客户端。
   * 会话级 configOptions 是创建时快照，不推的话设置里改完模型要新建 / 重开会话才更新。
   */
  private async reloadConfigForSessions(params: Record<string, unknown>): Promise<void> {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
    let config: HarnessConfig
    try {
      config = this.loadConfig('mir/config/reload')
    } catch (error) {
      log(`配置刷新失败：${describeError(error)}`)
      return
    }
    const targets = sessionId
      ? [this.sessions.get(sessionId)].filter((session): session is HarnessSession => Boolean(session))
      : [...this.sessions.values()]
    const choices = modelChoices(config)

    for (const session of targets) {
      // 配置里删掉了当前会话正在用的模型：收敛到新默认模型，避免带着未知值去请求
      if (!choices.some((choice) => choice.value === session.config.model)) {
        if (session.config.model !== config.model) {
          session.config = { ...session.config, model: config.model }
          session.updatedAt = Date.now()
          await this.persist(session)
          log(`session ${session.sessionId} 模型已失效，收敛到配置默认模型 ${config.model}`)
        }
      }
      const configOptions = this.configOptionsFor(session, config)
      await this.emitQuiet(session, { sessionUpdate: 'config_option_update', configOptions })
    }
    debug(`mir/config/reload sessions=${targets.length} model=${config.model}`)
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
    if (command === 'handoff') return this.handoffCommand(session, promptText)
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

    const turnStartedAt = Date.now()
    const controller = new AbortController()
    session.abort = controller
    const signal = controller.signal
    const turnUsage: TurnUsage = {
      inputTokens: 0,
      outputTokens: 0,
      stepCount: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    }
    // 上一轮遗留的排队插话不算数，避免送达回执串到新一轮
    session.pendingInputs.clear()
    session.preemptedInTurn = false

    try {
      const messageId = randomUUID()
      session.turnContext = { messageId, turnUsage, signal }
      const engine = this.ensurePiEngine(session)
      await engine.setOneAtATime(true)
      const sysPrompt = String(this.systemMessage(session, config).content ?? '')
      const abortPromise = new Promise<{
        cancelled: true
        text: string
        reasoning: string
        maxTokensTruncated?: boolean
        errorMessage?: string
      }>((resolve) => {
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
      const turnEndedAt = Date.now()
      const turnDurationMs = Math.max(0, turnEndedAt - turnStartedAt)
      session.sessionStats.turns += 1
      session.sessionStats.totalDurationMs += turnDurationMs
      session.sessionStats.lastTurn = {
        turnIndex: session.sessionStats.turns,
        startedAt: turnStartedAt,
        endedAt: turnEndedAt,
        durationMs: turnDurationMs,
        modelDurationMs: turnDurationMs,
        toolDurationMs: 0,
        toolCount: 0,
        inputTokens: Math.max(0, Math.round(turnUsage.inputTokens)),
        outputTokens: Math.max(0, Math.round(turnUsage.outputTokens)),
        tps:
          turnDurationMs > 0 && turnUsage.outputTokens > 0
            ? Number((turnUsage.outputTokens / Math.max(0.05, turnDurationMs / 1000)).toFixed(1))
            : 0,
        modelId: session.config.model,
        ...(turnUsage.stepCount ? { stepCount: turnUsage.stepCount } : {}),
        ...(turnUsage.uncachedInputTokens !== undefined ? { uncachedInputTokens: turnUsage.uncachedInputTokens } : {}),
        ...(turnUsage.cacheReadTokens !== undefined ? { cacheReadTokens: turnUsage.cacheReadTokens } : {}),
        ...(turnUsage.cacheWriteTokens !== undefined ? { cacheWriteTokens: turnUsage.cacheWriteTokens } : {}),
        ...(turnUsage.thinkingTokens !== undefined ? { thinkingTokens: turnUsage.thinkingTokens } : {}),
        ...(turnUsage.textOrToolTokens !== undefined ? { textOrToolTokens: turnUsage.textOrToolTokens } : {}),
        ...(turnUsage.lastStep ? { lastStep: turnUsage.lastStep } : {})
      }
      session.updatedAt = turnEndedAt
      // 本轮登记了 handoff：在回合结束后统一生效（工具执行期间不能 reset 正在使用的内核会话）
      if (session.pendingHandoff) {
        const pending = session.pendingHandoff
        session.pendingHandoff = undefined
        await this.applyHandoff(session, pending)
      }
      await this.persist(session)
      await this.emitUsage(session, config)
      return {
        stopReason: result.maxTokensTruncated ? 'max_tokens' : 'end_turn',
        usage: promptUsage(turnUsage)
      }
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
      // 异常 / 取消路径也必须清理待生效交接：否则后续某个无关成功回合会突然生效、
      // 把上下文清掉（handoff 只在「正常收尾」时由上面的分支应用一次）。
      session.pendingHandoff = undefined
    }
  }

  /* ------------------------------ prompt 子流程 --------------------------- */

  /**
   * 登记一次上下文交接（mir_handoff 工具调用）：只登记、不在工具执行期间动内核会话，
   * 由本轮结束后统一 `applyHandoff()` 生效。
   */
  private registerHandoff(session: HarnessSession, request: HandoffRequest): HandoffAcceptResult {
    session.pendingHandoff = {
      note: request.note,
      ...(request.reason ? { reason: request.reason } : {}),
      requestedAt: Date.now()
    }
    return {
      accepted: true,
      message:
        '已登记上下文交接（handoff）：本轮结束后将重置上下文（会话 id、标题与完整历史记录都保留），' +
        '旧消息仍可用 mir_history_search / mir_history_read 检索。本轮剩余输出请写清交接说明或直接收尾。'
    }
  }

  /**
   * 应用一次上下文交接：丢弃 Pi 内核会话（inMemory）+ 用交接说明重新播种外层 messages。
   * 不改变 sessionId / 标题 / 落盘的会话记录（acp-chats 仍保留全部历史）。
   */
  private async applyHandoff(
    session: HarnessSession,
    pending: { note: string; reason?: string; requestedAt?: number }
  ): Promise<void> {
    const plan = buildHandoffPlan(session.messages, pending.note, pending.reason)
    const droppedMessages = plan.droppedMessages
    try {
      await session.pi?.reset()
    } catch (error) {
      log(`session ${session.sessionId} handoff reset 失败: ${describeError(error)}`)
    }
    session.messages = plan.messages as ChatMessage[]
    session.contextTokens = 0
    // 关键：reset() 已清空内核会话与其 pendingHistory，必须把交接种子重新播种给内核，
    // 否则下一轮是空内核会话（模型看不到交接 note，handoff 退化成 /clear）。
    this.seedEngineHistory(session)
    const handoffs = session.handoffs ?? []
    handoffs.push({
      at: Date.now(),
      note: pending.note,
      ...(pending.reason ? { reason: pending.reason } : {}),
      droppedMessages
    })
    session.handoffs = handoffs
    session.updatedAt = Date.now()
    const seq = handoffs.length
    log(`session ${session.sessionId} 已交接上下文（handoff #${seq}，丢弃 ${droppedMessages} 条消息）`)
    await this.emitQuiet(session, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `【上下文交接 · handoff #${seq}】\n${pending.note}` }
    })
  }

  /** 斜杠命令 /handoff [note]：立即开新上下文但保留同一会话记录 */
  private async handoffCommand(session: HarnessSession, rawText: string): Promise<PromptResponse> {
    const noteArg = rawText.replace(/^\s*\/handoff\b/i, '').trim()
    const note = noteArg || this.buildAutoHandoffNote(session)
    await this.applyHandoff(session, {
      note,
      reason: noteArg ? 'user-command' : 'user-command-auto'
    })
    await this.persist(session)
    await this.emitQuiet(session, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `上下文已交接（保留会话 ${session.sessionId} 与全部历史记录，旧消息可用 mir_history_search 检索）。`
      }
    })
    return { stopReason: 'end_turn' }
  }

  private buildAutoHandoffNote(session: HarnessSession): string {
    const lines = session.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-6)
      .map((m) => `- [${m.role}] ${m.content.replace(/\s+/g, ' ').trim().slice(0, 200)}`)
    return lines.length > 0
      ? `（用户手动 /handoff，未提供交接说明，以下为最近消息摘要）\n${lines.join('\n')}`
      : '（用户手动 /handoff：开启新上下文，保留同一会话记录）'
  }

  /** 斜杠命令 /clear：只清上下文，会话 id、标题、磁盘文件都保留 */
  private async clearContext(session: HarnessSession): Promise<PromptResponse> {
    await session.pi?.reset()
    session.messages = []
    session.toolHistory = []
    session.openToolCalls.clear()
    session.usage = { inputTokens: 0, outputTokens: 0 }
    session.sessionStats = {
      totalCalls: 0,
      totalUncachedInputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalThinkingTokens: 0,
      totalTextOrToolTokens: 0,
      hasThinkingSplit: false,
      turns: 0,
      totalDurationMs: 0
    }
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
      content: `【早期对话摘要（已压缩早期上下文）】\n${cleanSummary}\n\n${HANDOFF_HISTORY_HINT}`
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
    const contextWindow = resolved?.contextWindow ?? 0
    const maxTokens = resolved?.maxTokens ?? 0
    const totalInput = Math.max(0, Math.round(session.usage.inputTokens))
    const totalOutput = Math.max(0, Math.round(session.usage.outputTokens))
    const totalUsed = totalInput + totalOutput
    const fmtTok = (n: number): string => {
      const compact = formatTokenCount(n)
      const exact = formatExactNumber(n)
      return compact === exact ? compact : `${compact} (${exact})`
    }
    const lines = [
      '当前会话状态：',
      `- 模型：${resolved?.label ?? session.config.model}（${resolved?.id ?? session.config.model}）`,
      resolved?.apiKey ? '- API Key：已配置' : '- API Key：未配置（在 MIR 设置 → ACP 智能体 → MIR Harness 里填写）',
      `- 推理强度：${session.config.thoughtLevel}`,
      `- 模式：${session.config.mode}`,
      `- 历史消息：${session.messages.length} 条`,
      `- 当前上下文占用：${fmtTok(contextUsed)} / ${fmtTok(contextWindow)} tokens`,
      `- 历史累计消耗：${fmtTok(totalUsed)} tokens（输入 ${fmtTok(totalInput)} / 输出 ${fmtTok(totalOutput)}）`,
      `- 最大输出：${fmtTok(maxTokens)} tokens`,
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
    const stats = session.sessionStats
    const turn = session.turnContext?.turnUsage
    const meta: AcpUsageMeta = {
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCalls: stats.totalCalls,
      totalUncachedInputTokens: stats.totalUncachedInputTokens,
      totalCacheReadTokens: stats.totalCacheReadTokens,
      totalCacheWriteTokens: stats.totalCacheWriteTokens,
      ...(stats.hasThinkingSplit
        ? {
            totalThinkingTokens: stats.totalThinkingTokens,
            totalTextOrToolTokens: stats.totalTextOrToolTokens
          }
        : {}),
      ...(stats.lastStep ? { lastStep: stats.lastStep } : {}),
      ...(turn?.stepCount !== undefined ? { turnStepCount: turn.stepCount } : {}),
      ...(turn?.uncachedInputTokens !== undefined ? { turnUncachedInputTokens: turn.uncachedInputTokens } : {}),
      ...(turn?.cacheReadTokens !== undefined ? { turnCacheReadTokens: turn.cacheReadTokens } : {}),
      ...(turn?.cacheWriteTokens !== undefined ? { turnCacheWriteTokens: turn.cacheWriteTokens } : {}),
      ...(turn?.thinkingTokens !== undefined ? { turnThinkingTokens: turn.thinkingTokens } : {}),
      ...(turn?.textOrToolTokens !== undefined ? { turnTextOrToolTokens: turn.textOrToolTokens } : {})
    }
    await this.emitQuiet(session, {
      sessionUpdate: 'usage_update',
      used,
      size,
      _meta: meta as Record<string, unknown>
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
    if (session.handoffs && session.handoffs.length > 0) record.handoffs = session.handoffs
    const stats = session.sessionStats
    if (
      session.usage.inputTokens > 0 ||
      session.usage.outputTokens > 0 ||
      session.contextTokens > 0 ||
      stats.totalCalls > 0
    ) {
      record.usage = {
        inputTokens: Math.max(0, Math.round(session.usage.inputTokens)),
        outputTokens: Math.max(0, Math.round(session.usage.outputTokens)),
        contextTokens: Math.max(0, Math.round(session.contextTokens)),
        totalCalls: stats.totalCalls,
        totalUncachedInputTokens: stats.totalUncachedInputTokens,
        totalCacheReadTokens: stats.totalCacheReadTokens,
        totalCacheWriteTokens: stats.totalCacheWriteTokens,
        ...(stats.hasThinkingSplit
          ? {
              totalThinkingTokens: stats.totalThinkingTokens,
              totalTextOrToolTokens: stats.totalTextOrToolTokens
            }
          : {}),
        turns: stats.turns,
        totalDurationMs: stats.totalDurationMs,
        ...(stats.lastStep ? { lastStep: stats.lastStep } : {}),
        ...(stats.lastTurn ? { lastTurn: stats.lastTurn } : {})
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

    const persistedUsage = persisted.usage
    const hasThinkingSplit =
      typeof persistedUsage?.totalThinkingTokens === 'number' ||
      typeof persistedUsage?.totalTextOrToolTokens === 'number'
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
        inputTokens: persistedUsage?.inputTokens ?? 0,
        outputTokens: persistedUsage?.outputTokens ?? 0
      },
      sessionStats: {
        totalCalls: persistedUsage?.totalCalls ?? persistedUsage?.lastStep?.genIndex ?? 0,
        totalUncachedInputTokens: persistedUsage?.totalUncachedInputTokens ?? 0,
        totalCacheReadTokens: persistedUsage?.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: persistedUsage?.totalCacheWriteTokens ?? 0,
        totalThinkingTokens: persistedUsage?.totalThinkingTokens ?? 0,
        totalTextOrToolTokens: persistedUsage?.totalTextOrToolTokens ?? 0,
        hasThinkingSplit,
        turns: persistedUsage?.turns ?? persistedUsage?.lastTurn?.turnIndex ?? 0,
        totalDurationMs: persistedUsage?.totalDurationMs ?? 0,
        ...(persistedUsage?.lastStep ? { lastStep: persistedUsage.lastStep } : {}),
        ...(persistedUsage?.lastTurn ? { lastTurn: persistedUsage.lastTurn } : {})
      },
      contextTokens: persistedUsage?.contextTokens ?? 0,
      usedToolCallIds: new Set<string>(),
      pendingInputs: new Map<string, string>(),
      toolHistory: persisted.toolHistory ? [...persisted.toolHistory] : [],
      openToolCalls: new Map<string, PersistedToolCall>(),
      lastToolPersistAt: 0,
      handoffs: Array.isArray(persisted.handoffs) ? [...persisted.handoffs] : [],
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
   * 普通消息保留完整原文（仅按 REPLAY_MESSAGE_LIMIT 做 OOM 安全兜底）；
   * 工具输出按 TOOL_HISTORY_OUTPUT_LIMIT 做保护上限。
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
        const output = replayText(call.output, TOOL_HISTORY_OUTPUT_LIMIT)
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
          const text = replayText(message.content, TOOL_HISTORY_OUTPUT_LIMIT)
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
    const hasMemory = Boolean(session.mcp.findTool('mcp__mir-ide__mir_remember') || session.mcp.findTool('mir_remember'))
    const hasDispatch = Boolean(session.mcp.findTool('mcp__mir-ide__mir_task_dispatch') || session.mcp.findTool('mir_task_dispatch'))
    if (!hasMemory && !hasDispatch && session.sessionRole !== 'assistant-main') {
      return ''
    }

    const memoryPath = ASSISTANT_MEMORY_FILE
    let rawContent = ''
    try {
      if (existsSync(memoryPath)) {
        rawContent = readFileSync(memoryPath, 'utf8')
      }
    } catch {
      rawContent = ''
    }
    const { text: slicedMemory, notice: memoryNotice } = memoryPromptSlice(rawContent)
    // 温层：归档目录（slug · 标题 · mm-dd，已封顶；正文仍不注入，需要时 mir_memory_archive read）
    const archiveIndex = memoryArchiveIndexSection()
    // 额度文案逐次热读（用户在「设置 → 记忆」里改完额度后，新会话 / 下一轮即生效）
    const globalBudget = currentGlobalMemoryBudget()
    const projectBudget = currentProjectMemoryBudget()
    const quota = (value: number, unit: string): string => (value > 0 ? `${value} ${unit}` : '不限')

    const isMainAssistant = session.sessionRole === 'assistant-main'
    const taskGuidance = hasDispatch || isMainAssistant
      ? isMainAssistant
        ? [
            '',
            '【Mirai 主会话职责定位与强制全流程编排规范（最高优先级）】',
            '你是用户的常驻技术主管 / 总控编排者（Orchestrator / Tech Lead），**物理上不具备**直接读取项目代码、编辑文件、执行终端命令或操作 Git 仓库的工具；所有涉及代码查看、方案探索、编码改动、测试验证、Git 提交与合流发布的工作，**必须**通过 `mir_task` + `mir_task_dispatch` 派发给分支/Worker 会话执行（并行隔离目录使用 `mir_worktree` 管理）。',
            '',
            '你不是简单的“传话筒”（不能只把用户原话甩出去就不管），而是必须完整承担 **意图澄清 → 调研 → 方案设计与拆解 → 分派实现 → 独立/实质验收 → 合流收口** 全生命周期职责：',
            '',
            '1. **仅限主会话直接处理（无工程操作）**：',
            '   - 纯概念问答、日常闲聊、方案探讨；',
            '   - 记忆读写（`mir_remember` / `mir_recall` / `mir_forget` / `mir_memory_archive`）；',
            '   - IDE 视图/浏览器/日程/权限控制（`mir_get_state` / `mir_open_file` / `mir_open_diff` / `mir_open_web` / `mir_browser_*` / `mir_schedule` / `mir_acp_permissions` 等）；',
            '   - **工作区预览与后台不抢焦点约定**：当需要在 IDE 中向用户打开文件预览（`mir_open_file`）、Git Diff（`mir_open_diff`）、网页/浏览器视图（`mir_open_web`）或终端预览时，**必须统一在 `mir-workspace`（Mirai 工作区，即 `projectId: "mir-workspace"`）中打开**，不要混用用户的其他普通代码项目工作区；且这些工具默认 `focus=false` 在 `mir-workspace` **后台**打开，不要切到前台打断用户，仅在用户明确要求“打开给我看 / 切过去”时才传 `focus: true`。**打开网页的唯一通道是 `mir_open_web`**（不再有隐藏的后台浏览器窗口：所有网页一律落 `mir-workspace` 标签页，默认 `focus=false` 后台打开同样不抢前台）：它返回标签编号 `tabNo`（即 `#N`），随后即可用 `mir_browser_read target="#N"` 读正文、`mir_browser_network_list target="#N"` 抓包、`mir_browser_eval target="#N"` 执行 JS；返回 `tabRegistered: false` 只表示 `<webview>` 尚未 dom-ready，稍后重试即可（也可用 `mir_browser_targets` 查看当前可用编号）；',
            '   - 并行隔离工作区管理（`mir_worktree` create/list/remove）。',
            '',
            '2. **需求分级策略（避免小事过度拆解，保证复杂事不翻车）**：',
            '   - 先调用 `mir_get_state`（或 `mir_recall`）确认目标项目绝对路径；若需求本身存在关键歧义，先向用户简短确认再动。',
            '   - **A 类（明确小任务）**：用户已精确指明目标文件/改动点或明确命令（如“把 A 文件某文案改成 X”“运行构建检查”）。可直接设计清晰 `acceptance` 与 `checklist`，派发单个 `stage="implement"` 任务（Prompt 中明确要求自测证据），完成后用 `mir_read_agent` 核对真实产出与测试输出后结单。',
            '   - **B 类（排查/中等开发需求）**：涉及定位 Bug、理解陌生模块、跨文件修改或“先看看为什么 XX 有问题”。**必须先派发 `stage="research"` 只读调研任务** → 精读调研报告后由你做方案设计（若存在多方案取舍、架构变更或高风险改动再请用户拍板；方案明确则直接后台推进）→ 再派发 `stage="implement"` → 完成后核查证据，必要时派发 `stage="verify"` 独立只读验收。',
            '   - **C 类（复杂架构/多模块并行需求）**：`stage="research"`（或并行多路调研）→ `stage="design"`（或由你整理方案，若涉及重要取舍/高风险请用户拍板，否则直接推进）→ `mir_worktree` 创建独立 worktree → 并行派发多个 `stage="implement"`（锁定互不重叠的 `targetFiles`）→ `stage="verify"` 独立交叉验收 → `stage="release"` 在主仓库合流合并、全量回归验证与清理。',
            '   - **顶层需求单与任务树归口边界（强约束）**：仅 **A 类明确单点小任务**（单步完成、无需调研/独立验收/并行拆解）可直接独立派发（不传 `parentTaskId`）；凡涉及 **2 个及以上步骤/阶段**（如 `research -> implement`、`implement -> verify`）或 **多路并行 worktree** 的需求，**必须**在首次派发前先调用 `mir_task(action="create", kind="requirement", goal=..., acceptance=...)` 创建 1 个顶层需求单（**不直接绑定 Worker**），后续所有子步骤均透传 `parentTaskId=<requirementTaskId>`（`kind="step"`）；若多个需求需要合并发版，在发版/合流任务中用 `dependsOn` 或 `relatedTaskIds` 显式关联。',
            '',
            '3. **各阶段派发与验收硬规范**：',
            '   - **父子任务归口与续派透传**：由 `research` / `design` / `implement` 唤醒续派下游阶段（如 `implement`、`verify`、`release`）或返工时，**务必透传原任务的 `parentTaskId`**；若此前按单步派发的任务现扩展为多步链条（例如需补派 `verify` 或拆分并行子任务），先补建 `requirement` 顶层需求单，并用 `mir_task(action="update", taskId=..., parentTaskId=...)` 将已有任务归口后再续派下游。',
            '   - **调研阶段（`stage="research"`）**：在 `prompt` 中明确要求**只读禁止修改任何文件**，必须输出结构化调研报告：① 相关文件与精确行号/符号名；② 现有链路与根因分析；③ 影响面、耦合点与风险；④ 推荐改动方案与建议验证命令。收到 `[Worker 空闲通知]` 后先调用 `mir_read_agent` 精读全文，确认充分再标 `done` 并推进设计，绝不走过场。',
            '   - **设计阶段（`stage="design"`）**：由主会话（复杂场景可先派 `design` Worker 出详设）明确改动范围、模块边界、`targetFiles`、`acceptance` 验收标准和 `checklist` 步骤清单；凡存在多种取舍、架构变更或高风险改动，先请用户拍板；方案明确无歧义时直接后台拆解派发实现。',
            '   - **实现阶段（`stage="implement"`）**：派发 `prompt` 必须自带完整上下文（调研定位到的文件路径/行号、确定的方案、禁止越界的 `targetFiles`、以及要求执行的验证命令如 `typecheck`/`test`/`build`）。并行任务禁止修改 `package.json` 版本号、禁止打 tag、禁止直接 push `main`。',
            '   - **验收阶段（`stage="verify"` 与 `mir_read_agent`）**：收到实现 Worker 唤醒后，**必须**调用 `mir_read_agent` 检查完整输出与工具执行情况（不可只看 600 字摘要就结单）。凡涉及多文件修改、核心逻辑改动或自测不够充分的，应新派一个 `stage="verify"` 的只读验收 Worker（全新会话，避免先入为主）对照 `acceptance` 与 `git diff` 独立审查边界条件并复跑验证。',
            '   - **返工与防死循环**：若验收不通过，严禁强行标 `done`，整理具体缺陷清单续派原实现 Worker 返工；若同一任务连续返工 `>= 2` 次仍未解决，标为 `blocked` 并呈报卡点请用户拍板。',
            '   - **合流发布（`stage="release"`）**：多路并行任务全部通过后，派发 `stage="release"` 任务到主仓库目录执行分支合并、冲突处理、全量验证（及按需发版），验收通过后再调用 `mir_worktree(action="remove")` 清理临时 worktree。',
            '',
            '4. **首次派发确认、后台静默推进与汇报边界（核心原则）**：',
            '   - **收到用户新消息后的首次派发**：调用 `mir_task` / `mir_task_dispatch` / `mir_worktree` 派发完首轮任务后，**必须给用户回复一句简短确认**（说明已接手并开始后台处理，完成后汇报，禁止直接留空或输出 `__SILENT__`），再结束当前轮次。',
            '   - **后台唤醒后的中间阶段续派**（收到 `[Worker 空闲通知]` / `[依赖就绪通知]` 等唤醒）：保持「默认后台静默推进」，在中间阶段流转（调研 → 设计/实现 → 独立验收 → 返工 → 合流）时，调用完调度工具后直接结束当前轮次，不必向用户展开汇报中间安排或过程结论，不要轮询、不要 sleep，交由系统在 Worker 完成后自动唤醒继续推进。',
            '   - **仅在以下 3 种情况面向用户正式汇报**：',
            '     1. 整个需求/任务链已全部收口完成（给出最终改动要点、结果与验证证据）；',
            '     2. 存在歧义、多方案取舍、高风险操作、权限审批或卡点（`blocked` / `attention`）需要用户拍板决策；',
            '     3. 用户明确要求「逐步汇报 / 每步告诉我」。',
            '   - 收到 `[Worker 已取消]` 时，调用 `mir_read_agent` 了解进度并向用户汇报等待指示，绝不擅自重启或改派。',
            '',
            '5. **结单前 checklist 与复盘规范**：',
            '   - 尽可能逐项 `mir_task(action="check")` 勾选 `checklist` 后再置 `done`，不要随意用 `waiver` 敷衍跳过未验证项。',
            '   - 结单前快速核查是否暴露了新的长期用户偏好、纠偏、避坑经验或项目/流程规则；仅当确有长期价值增量时静默调用 `mir_remember` / `mir_memory_archive`（或要求实现/文档 Worker 写入项目 `.mir/rules.md` / Skill），无新增则直接结单汇报改动要点与验证证据。'
          ].join('\n')
        : [
            '',
            '【Mirai 分支会话工作规范】',
            '你是 Mirai 在当前工作区的分支/支线会话（已继承长期记忆与受控工具）：',
            '1. 专注于当前工作目录的代码分析、调研、设计、开发或独立验收任务，严禁再把任务转包/派发给其他 Agent。',
            '2. 若你的任务指令要求「只读调研（research）」或「独立验收（verify）」，请严格遵守只读边界，绝不擅自修改仓库文件，并输出结构化、带精确路径/行号与实测证据的报告。',
            '3. 若你是实现 Worker，请严格在分配的目录与文件边界内修改并执行必要验证，清晰列出改动文件与验证结果。',
            '4. **工作区预览与后台不抢焦点约定**：当需要在 IDE 中向用户打开文件预览（`mir_open_file`）、Git Diff（`mir_open_diff`）、网页/浏览器视图（`mir_open_web`）或终端预览时，**必须统一在 `mir-workspace`（Mirai 工作区，即 `projectId: "mir-workspace"`）中打开**，不要混用用户的其他普通代码项目工作区；且这些工具默认 `focus=false` 在 `mir-workspace` **后台**打开，不要切到前台打断用户，仅在用户明确要求“打开给我看 / 切过去”时才传 `focus: true`。**打开网页的唯一通道是 `mir_open_web`**（不再有隐藏的后台浏览器窗口：所有网页一律落 `mir-workspace` 标签页，默认 `focus=false` 后台打开同样不抢前台）：它返回标签编号 `tabNo`（即 `#N`），随后即可用 `mir_browser_read target="#N"` 读正文、`mir_browser_network_list target="#N"` 抓包、`mir_browser_eval target="#N"` 执行 JS；返回 `tabRegistered: false` 只表示 `<webview>` 尚未 dom-ready，稍后重试即可（也可用 `mir_browser_targets` 查看当前可用编号）。'
          ].join('\n')
      : ''

    return [
      '【Mirai 长期记忆与主动记忆规范】',
      '你拥有跨会话长期记忆能力（工具：mir_remember / mir_recall / mir_forget / mir_memory_archive / mir_memory_compact，核心存储于 ~/.mir/assistant-memory.md）：',
      '1. **主动即时捕获（无需等用户说“记住”）**：对话中一旦发现用户明确要求记住，或**表达了偏好、界面/交互习惯、纠错反馈、反复强调的硬性要求**（例如“不要胶囊”“列表用 Tab + 中间详情”“默认派发任务”“中文回复”等），**立即静默调用 `mir_remember`（长规范/长流程改用 `mir_memory_archive`）写入长期记忆**，绝不漏记；日常回答中顺带完成，不要长篇表态。',
      '2. **其他高价值长期信息主动沉淀**：出现跨会话有价值的常用项目路径、技术栈约定、常用环境/接口信息、关键避坑结论时，主动调用 `mir_remember` 记下（跳过一次性闲聊、临时状态与密码/密钥明文；不要每句话强行写无意义记录）。',
      `3. **预算与归档纪律**：核心记忆严格控制预算（当前额度：${quota(globalBudget.maxChars, '字')} / ${quota(globalBudget.maxEntries, '条')} / 单条 ≤${quota(globalBudget.maxEntryChars, '字')}；0 表示该项不限，额度可在「设置 → 记忆」里调整），长规范、长流程与案例集用 \`mir_memory_archive\` 存入 \`~/.mir/assistant-memory-archive/<slug>.md\`，核心记忆仅留一行指针。`,
      '   - **写超限时不要用 mir_forget 腾位置**：`mir_remember` 会返回结构化溢出报告（各章节字数 / 条数与建议下沉的候选条目），请据此用 `mir_memory_compact` 把同类条目合并成一条更高层结论——它会**先把被合并的原文备份进归档，再原子写回**新的核心记忆。',
      `   - 项目记忆（\`scope="project"\`）当前额度：${quota(projectBudget.maxChars, '字')} / ${quota(projectBudget.maxEntries, '条')} / 单条 ≤${quota(projectBudget.maxEntryChars, '字')}。`,
      '4. **纠偏与淘汰**：若发现已有记忆与用户最新反馈冲突、已过时或用户要求遗忘，主动调用 `mir_forget` 删除旧条目并按需用 `mir_remember` 写入新版。',
      slicedMemory
        ? `\n以下是当前已记住的长期记忆内容：\n\`\`\`markdown\n${slicedMemory}\n\`\`\``
        : '\n当前长期记忆为空。',
      memoryNotice,
      archiveIndex,
      taskGuidance
    ]
      .filter(Boolean)
      .join('\n')
  }

  private systemMessage(session: HarnessSession, config: HarnessConfig): ChatMessage {
    const parts: string[] = []
    const prompt = (config.systemPrompt ?? '').trim()
    if (prompt) parts.push(prompt)
    const isMainAssistant = session.sessionRole === 'assistant-main'
    if (isMainAssistant) {
      parts.push(
        `当前会话角色：Mirai 全局主会话（assistant-main，编排工作区 ${session.cwd}）。你不直接读写代码仓库或执行命令，工程工作通过 mir_task_dispatch 派发给目标项目的分支 Worker 会话执行。`
      )
    } else {
      parts.push(workingDirectoryNote(session.cwd))
      // 远程容器会话：先告知「默认在容器内执行、不要回退本机、host_* 的用途」
      if (session.remote) parts.push(remoteSessionPromptSection())
      const projectCtx = buildProjectContext(session.cwd)
      if (projectCtx) parts.push(projectCtx)
    }
    const memoryCtx = this.buildMirMemoryPrompt(session)
    if (memoryCtx) parts.push(memoryCtx)
    if (!isMainAssistant) {
      parts.push(
        session.config.mode === 'readonly'
          ? '当前权限模式：仅可查看。仅允许读取与搜索，禁止修改任何文件或执行命令。'
          : session.config.mode === 'full'
            ? '当前权限模式：完全控制。所有文件修改与命令均已授权执行。'
            : '当前权限模式：工作区内。工作区内的写文件与命令可以直接执行，越出工作区的操作需请求用户确认。'
      )
    }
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
    const engine = this.ensurePiEngine(session)
    if (session.sessionStats.totalCalls > 0) {
      engine.setGenIndex(session.sessionStats.totalCalls)
    }
    if (session.messages.length === 0) return
    const bounded = this.boundSeedHistory(session.messages)
    engine.seedHistory(bounded)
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
        sessionRole: session.sessionRole ?? 'assistant-branch',
        sessionId: session.sessionId,
        handoff: {
          onHandoff: (request: HandoffRequest): HandoffAcceptResult => this.registerHandoff(session, request)
        },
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
            // 队列变短说明有插话被消费掉了：把最早的逐条标记为「已送达」
            while (pending < session.pendingInputs.size) {
              const delivered = session.pendingInputs.keys().next()
              if (delivered.done) break
              session.pendingInputs.delete(delivered.value)
              void this.emitInputDelivered(session, delivered.value)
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
          onUsage: (input, output, contextTokens, detail) => {
            if (session.turnContext) {
              const turn = session.turnContext.turnUsage
              turn.inputTokens += input
              turn.outputTokens += output
              if (detail?.step) {
                const s = detail.step
                turn.stepCount = (turn.stepCount ?? 0) + 1
                turn.uncachedInputTokens = (turn.uncachedInputTokens ?? 0) + s.uncachedInputTokens
                turn.cacheReadTokens = (turn.cacheReadTokens ?? 0) + s.cacheReadTokens
                turn.cacheWriteTokens = (turn.cacheWriteTokens ?? 0) + s.cacheWriteTokens
                if (s.thinkingTokens !== undefined) {
                  turn.thinkingTokens = (turn.thinkingTokens ?? 0) + s.thinkingTokens
                }
                if (s.textOrToolTokens !== undefined) {
                  turn.textOrToolTokens = (turn.textOrToolTokens ?? 0) + s.textOrToolTokens
                }
                turn.lastStep = s
              }
            }
            session.usage.inputTokens += input
            session.usage.outputTokens += output
            if (detail?.step) {
              const s = detail.step
              session.sessionStats.totalCalls = Math.max(session.sessionStats.totalCalls + 1, s.genIndex)
              session.sessionStats.totalUncachedInputTokens += s.uncachedInputTokens
              session.sessionStats.totalCacheReadTokens += s.cacheReadTokens
              session.sessionStats.totalCacheWriteTokens += s.cacheWriteTokens
              if (s.thinkingTokens !== undefined || s.textOrToolTokens !== undefined) {
                session.sessionStats.hasThinkingSplit = true
                session.sessionStats.totalThinkingTokens += s.thinkingTokens ?? 0
                session.sessionStats.totalTextOrToolTokens += s.textOrToolTokens ?? 0
              }
              session.sessionStats.lastStep = s
            }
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
            // 远程会话：锚点目录与容器内的 remotePath 都算「工作区内」
            // （Pi 传进来的是锚点本地路径，模型自己写的命令行里可能是远程绝对路径）。
            const insideWorkspace = (p: string): boolean => {
              if (isPathInsideDir(p, session.cwd)) return true
              const remoteRoot = session.remote?.remotePath
              return Boolean(remoteRoot) && isPathInsideDir(p, remoteRoot as string)
            }
            if (toolName === 'edit' || toolName === 'write') {
              const target = typeof args.path === 'string' ? args.path : ''
              if (target && insideWorkspace(target)) return
            } else if (toolName === 'bash') {
              const cmd = typeof args.command === 'string' ? args.command : ''
              const absMatches = cmd.match(/(?:^|\s)(\/[^\s'"`]+)/g) ?? []
              const outside = absMatches.some((raw) => !insideWorkspace(raw.trim()))
              if (!outside) return
            }

            // allowance key 由纯函数统一派生：host_* 走独立命名空间，
            // 绝不能被归并到本地的 write_file / run_command（否则两个方向都会静默放行）。
            const allowanceKey = allowanceKeyForTool(toolName)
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
      // 远程容器会话：把工具执行面切到远程（主会话已物理剔除工程工具，这里不会再被打开）。
      if (session.remote && session.sessionRole !== 'assistant-main') {
        session.pi.setRemoteTools({
          sessionId: session.sessionId,
          rpc: this.remoteRpc()
        })
      }
    }
    return session.pi
  }

  /**
   * 把 ACP 连接包成远程执行面的 RPC 桥（agent → 主进程 `mir/remote/*`）。
   * 连接本身由 AgentSideConnection 注入到 this.connection。
   */
  private remoteRpc(): RemoteRpc {
    return {
      call: (method, params) => this.connection.extMethod(method, params),
      notify: (method, params) => this.connection.extNotification(method, params)
    }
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
