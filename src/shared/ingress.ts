/**
 * Mirai 通用外部 / 插件消息入站通道共享契约。
 *
 * 供主进程（MiraiIngressService / Scheduler / Plugins / Outbox / Remote）与渲染进程共用，
 * 零 Node / Electron 运行时依赖。
 */

export type IngressSourceType = 'plugin' | 'mcp' | 'webhook' | 'schedule' | 'system'

export type IngressPriority = 'urgent' | 'high' | 'normal' | 'low'

export type IngressReplyPolicy = 'auto' | 'silent' | 'notify_all' | 'origin_only'

export type IngressDecision =
  | 'enqueued'
  | 'deduplicated'
  | 'dropped'
  | 'rate_limited'
  | 'loop_blocked'
  | 'invalid'

export interface MiraiIngressEvent {
  /** 事件唯一 ID（缺省时由 normalizeIngressEvent 自动生成） */
  id: string
  /** 事件来源标识，如 `plugin:mir-daxiang`、`mcp:github`、`webhook:ci` */
  source: string
  /** 来源分类 */
  sourceType: IngressSourceType
  /** 事件类型，如 `im.message`、`mail.received`、`ci.failed` */
  eventType: string
  /** 事件标题 / 摘要 */
  title: string
  /** 可选正文文本 */
  body?: string
  /** 可选结构化载荷 */
  payload?: unknown
  /** 优先级，默认 `normal` */
  priority: IngressPriority
  /** 回复策略，默认 `auto` */
  replyPolicy: IngressReplyPolicy
  /** 显式静默标记（可选） */
  silent?: boolean
  /** 幂等去重键（可选） */
  dedupeKey?: string
  /** 关联线索 / 会话 ID（用于短窗口去重与上下文聚合） */
  threadId?: string
  /** 发送者标识（用于黑白名单过滤） */
  sender?: string
  /** 防循环跳数，默认 0；>= 2 时将被拦截 */
  hopCount: number
  /** 事件产生时间戳（毫秒） */
  timestamp: number
  /** 额外元数据 */
  metadata?: Record<string, unknown>
}

export interface MiraiIngressInput {
  id?: string
  source: string
  sourceType?: IngressSourceType
  eventType: string
  title: string
  body?: string
  payload?: unknown
  priority?: IngressPriority
  replyPolicy?: IngressReplyPolicy
  silent?: boolean
  dedupeKey?: string
  threadId?: string
  sender?: string
  hopCount?: number
  timestamp?: number
  metadata?: Record<string, unknown>
}

export interface MiraiIngressResult {
  ok: boolean
  accepted: boolean
  eventId?: string
  outboxId?: string
  decision: IngressDecision
  reason?: string
  error?: string
  statusCode?: number
}

const VALID_SOURCE_TYPES = new Set<IngressSourceType>([
  'plugin',
  'mcp',
  'webhook',
  'schedule',
  'system'
])

const VALID_PRIORITIES = new Set<IngressPriority>(['urgent', 'high', 'normal', 'low'])

const VALID_REPLY_POLICIES = new Set<IngressReplyPolicy>([
  'auto',
  'silent',
  'notify_all',
  'origin_only'
])

function generateIngressId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  return `ing_${rand}`
}

function inferSourceType(source: string): IngressSourceType {
  const lower = source.toLowerCase()
  if (lower.startsWith('plugin:') || lower === 'plugin') return 'plugin'
  if (lower.startsWith('mcp:') || lower === 'mcp') return 'mcp'
  if (lower.startsWith('webhook:') || lower === 'webhook') return 'webhook'
  if (lower.startsWith('schedule:') || lower === 'schedule') return 'schedule'
  return 'system'
}

function trimOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/**
 * 规范化外部入站事件对象（纯函数，不抛异常）。
 */
export function normalizeIngressEvent(raw: unknown): MiraiIngressEvent {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}

  const id = trimOptionalString(obj.id) ?? generateIngressId()
  const source = typeof obj.source === 'string' ? obj.source.trim() : ''
  const sourceType: IngressSourceType = VALID_SOURCE_TYPES.has(obj.sourceType as IngressSourceType)
    ? (obj.sourceType as IngressSourceType)
    : inferSourceType(source)

  const eventType = typeof obj.eventType === 'string' ? obj.eventType.trim() : ''
  const title = typeof obj.title === 'string' ? obj.title.trim() : ''
  const body = trimOptionalString(obj.body)

  const priority: IngressPriority = VALID_PRIORITIES.has(obj.priority as IngressPriority)
    ? (obj.priority as IngressPriority)
    : 'normal'

  const replyPolicy: IngressReplyPolicy = VALID_REPLY_POLICIES.has(
    obj.replyPolicy as IngressReplyPolicy
  )
    ? (obj.replyPolicy as IngressReplyPolicy)
    : obj.silent === true
      ? 'silent'
      : 'auto'

  const silent =
    typeof obj.silent === 'boolean'
      ? obj.silent
      : replyPolicy === 'silent'
        ? true
        : undefined

  const dedupeKey = trimOptionalString(obj.dedupeKey)
  const threadId = trimOptionalString(obj.threadId)
  const sender = trimOptionalString(obj.sender)

  const rawHop = obj.hopCount
  const hopCount =
    typeof rawHop === 'number' && Number.isFinite(rawHop) && rawHop >= 0
      ? Math.floor(rawHop)
      : 0

  const rawTs = obj.timestamp
  const timestamp =
    typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0
      ? Math.floor(rawTs)
      : Date.now()

  const metadata =
    obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>)
      : undefined

  return {
    id,
    source,
    sourceType,
    eventType,
    title,
    ...(body !== undefined ? { body } : {}),
    ...(obj.payload !== undefined ? { payload: obj.payload } : {}),
    priority,
    replyPolicy,
    ...(silent !== undefined ? { silent } : {}),
    ...(dedupeKey !== undefined ? { dedupeKey } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(sender !== undefined ? { sender } : {}),
    hopCount,
    timestamp,
    ...(metadata !== undefined ? { metadata } : {})
  }
}

/**
 * 格式化入站事件 Payload 预览文本（纯函数）。
 */
export function formatIngressPayloadPreview(payload: unknown, maxChars = 1500): string {
  if (payload === undefined || payload === null) return ''
  let text = ''
  if (typeof payload === 'string') {
    text = payload.trim()
  } else {
    try {
      text = JSON.stringify(payload, null, 2)
    } catch {
      text = String(payload)
    }
  }
  if (!text) return ''
  const limit = Math.max(1, Math.floor(maxChars))
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n...(已截断，原文共 ${text.length} 字符)`
}
