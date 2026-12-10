/**
 * 统一外部事件两级过滤路由器（TriggerRouter）：
 *
 * 借鉴 Super-agent 的「Trigger → 两级过滤（Fast Path 确定性程序过滤 + Slow Path 语义/策略分流）→ 静默投机执行」机制，
 * 适用于外部 Webhook、邮件监听（MIR Mail）、IM 群消息、定时触发及自定义外部事件源。
 *
 * - **Fast Path（确定性程序过滤，零 LLM 成本）**：
 *   1. 黑名单发送者 / 忽略关键词匹配 → `drop`
 *   2. 短窗口去重（`source + threadId + contentHash`，默认 TTL 60s）→ `drop`
 *   3. 滑动窗口限流（按 `source` 限流，防止风暴打爆主会话）→ `drop`
 *   4. 白名单发送者 / 必须前缀（如 `[MIR]` / `@mir` / 高优告警关键词）快速放行 → `notify_main`
 * - **Slow Path（策略/语义分流）**：
 *   - 支持注入可选异步语义评估器 `semanticClassifier?: (event) => Promise<TriggerRouteDecision>`
 *   - 默认内置轻量启发式分流：区分显式指令/高优告警（`notify_main`）、
 *     低紧迫度协作线索如普通邮件/群讨论反馈（`speculative` + 附带静默投机执行提示词模板），
 *     以及明显噪音信息（`drop`）。
 *
 * 纯 Node 实现（零 Electron 依赖），便于独立单测与在 Scheduler / Mail / IM 监听中直接复用。
 */
import { createHash } from 'node:crypto'

export type ExternalTriggerSource = 'webhook' | 'mail' | 'im_group' | 'schedule' | 'custom'

export interface ExternalTriggerEvent {
  id: string
  source: ExternalTriggerSource
  threadId?: string
  sender?: string
  subject?: string
  content: string
  receivedAt: number
  metadata?: Record<string, unknown>
}

export type TriggerRouteAction = 'drop' | 'notify_main' | 'speculative'

export interface TriggerRouteDecision {
  action: TriggerRouteAction
  stage: 'fast_path' | 'slow_path'
  reason: string
  /** 当 action === 'speculative' 时，附带的静默投机调研/起草提示词模板 */
  speculativePrompt?: string
  /** 可选优先级提示（如 high / normal / low） */
  priority?: 'high' | 'normal' | 'low'
}

export interface TriggerRateLimitRule {
  /** 滑动窗口时长（毫秒），默认 60_000 */
  windowMs: number
  /** 单个 source 在窗口内允许通过的最大事件数，默认 30 */
  maxEvents: number
}

export interface TriggerFilterRule {
  /** 适用的事件源列表；留空/不传表示对所有 source 生效 */
  sources?: ExternalTriggerSource[]
  /** 黑名单发送者（大小写不敏感，支持完整匹配或子串包含） */
  blockedSenders?: string[]
  /** 忽略关键词（命中 subject 或 content 即 drop，大小写不敏感） */
  ignoreKeywords?: string[]
  /** 白名单发送者（通过去重与限流后直接快速放行 notify_main） */
  whitelistedSenders?: string[]
  /** 必须前缀/高优放行关键词（如 `[MIR]`、`@mir`、`P0`、`告警` 等，命中后快速放行） */
  whitelistPrefixesOrKeywords?: string[]
  /** 短窗口去重 TTL（毫秒），默认 60_000；设为 0 表示关闭去重 */
  dedupeTtlMs?: number
  /** 按 source 的滑动窗口限流配置 */
  rateLimit?: Partial<TriggerRateLimitRule>
  /**
   * 针对某些已显式配置的强信任来源（如已鉴权的 webhook 任务），
   * 在通过黑名单/去重/限流后直接放行 `notify_main`，不进入 Slow Path 噪音降级。
   * 默认 `['webhook', 'schedule']`。
   */
  directNotifySources?: ExternalTriggerSource[]
}

export type TriggerSemanticClassifier = (
  event: ExternalTriggerEvent
) => Promise<TriggerRouteDecision>

export interface TriggerRouterOptions {
  rules?: TriggerFilterRule
  semanticClassifier?: TriggerSemanticClassifier
  /** 便于单测注入自定义时钟 */
  now?: () => number
}

export interface TriggerRouterStats {
  total: number
  droppedFastPath: number
  passedFastPath: number
  droppedSlowPath: number
  speculative: number
  notified: number
}

const DEFAULT_DEDUPE_TTL_MS = 60_000
const DEFAULT_RATE_LIMIT: TriggerRateLimitRule = {
  windowMs: 60_000,
  maxEvents: 30
}
const DEFAULT_WHITELIST_PATTERNS = ['[mir]', '[mir-task]', '[mir-reply]', '@mir']
const DEFAULT_HIGH_PRIORITY_KEYWORDS = [
  'p0',
  'p1',
  'sev0',
  'sev1',
  'urgent',
  'critical',
  'fatal',
  'outage',
  '紧急',
  '严重告警',
  '高优告警',
  '线上故障',
  '崩溃'
]
const DEFAULT_EXPLICIT_COMMAND_PATTERNS = [
  /^\/[a-z]/i,
  /\bplease\s+(fix|check|run|deploy|investigate|review)\b/i,
  /请(帮我|帮忙|立刻|马上|尽快|排查|修复|处理|查看|检查|执行|部署|总结|回复)/
]
const DEFAULT_NOISE_PATTERNS = [
  /^(ok|okay|好的|收到|谢谢|thanks|thx|👍|👌|哈哈+|嗯+|1|＋1|\+1)[!！。.？?]*$/i,
  /\b(unsubscribe|no-?reply|out of office|auto-?reply|automatic reply)\b/i,
  /(自动回复|退订通知|营销推广|广告推送|系统心跳|heartbeat)/i
]

function normalizeLower(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function hashContent(subject: string | undefined, content: string): string {
  return createHash('sha256')
    .update(`${(subject ?? '').trim()}\n${content.trim()}`)
    .digest('hex')
    .slice(0, 24)
}

function clipText(text: string, maxLen = 600): string {
  const clean = text.trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen)}...(已截断)`
}

export function buildSpeculativePromptTemplate(event: ExternalTriggerEvent): string {
  const sourceLabel =
    event.source === 'mail'
      ? '外部邮件'
      : event.source === 'im_group'
        ? 'IM 群聊讨论'
        : event.source === 'webhook'
          ? '外部 Webhook'
          : event.source === 'schedule'
            ? '定时事件'
            : '外部事件'

  const lines = [
    `[静默投机调研建议] 来源：${sourceLabel}（eventId=${event.id}）`,
    event.sender ? `发送方：${event.sender}` : null,
    event.subject ? `主题：${event.subject}` : null,
    event.threadId ? `线索 ID：${event.threadId}` : null,
    `内容摘要：\n${clipText(event.content, 800)}`,
    '执行约束：请先在后台静默进行只读调研或起草建议方案，不要直接对外发送消息或打扰用户；仅当你确认存在明确行动项、风险或高价值结论时，再整理精炼摘要向主会话汇报，否则静默结束即可。'
  ].filter((line): line is string => Boolean(line))

  return lines.join('\n')
}

export class TriggerRouter {
  private rules: TriggerFilterRule
  private semanticClassifier?: TriggerSemanticClassifier
  private readonly now: () => number

  /** 去重表：dedupeKey -> expireAt */
  private readonly dedupeCache = new Map<string, number>()
  /** 滑动窗口限流表：source -> timestamps[] */
  private readonly rateBuckets = new Map<ExternalTriggerSource, number[]>()

  private stats: TriggerRouterStats = {
    total: 0,
    droppedFastPath: 0,
    passedFastPath: 0,
    droppedSlowPath: 0,
    speculative: 0,
    notified: 0
  }

  constructor(options: TriggerRouterOptions = {}) {
    this.rules = { ...(options.rules ?? {}) }
    this.semanticClassifier = options.semanticClassifier
    this.now = options.now ?? (() => Date.now())
  }

  /** 动态更新过滤规则（合并更新） */
  updateRules(patch: Partial<TriggerFilterRule>): void {
    this.rules = {
      ...this.rules,
      ...patch,
      ...(patch.rateLimit
        ? {
            rateLimit: {
              ...(this.rules.rateLimit ?? {}),
              ...patch.rateLimit
            }
          }
        : {})
    }
  }

  /** 动态替换或清空 Slow Path 语义评估器 */
  setSemanticClassifier(classifier?: TriggerSemanticClassifier): void {
    this.semanticClassifier = classifier
  }

  /** 返回当前过滤规则快照 */
  getRules(): TriggerFilterRule {
    return {
      ...this.rules,
      ...(this.rules.rateLimit ? { rateLimit: { ...this.rules.rateLimit } } : {})
    }
  }

  /** 返回统计计数快照 */
  getStats(): TriggerRouterStats {
    return { ...this.stats }
  }

  /** 清空统计、去重缓存与限流窗口（主要用于测试或重置） */
  reset(): void {
    this.dedupeCache.clear()
    this.rateBuckets.clear()
    this.stats = {
      total: 0,
      droppedFastPath: 0,
      passedFastPath: 0,
      droppedSlowPath: 0,
      speculative: 0,
      notified: 0
    }
  }

  /**
   * 仅执行 Fast Path（同步、确定性、零 LLM 成本）：
   * 返回 `null` 表示通过 Fast Path，需要继续交由 Slow Path 判断；
   * 返回 `TriggerRouteDecision` 表示在 Fast Path 已做出最终裁决（drop 或快速放行 notify_main）。
   */
  evaluateFastPath(event: ExternalTriggerEvent): TriggerRouteDecision | null {
    const now = this.now()
    const senderLower = normalizeLower(event.sender)
    const subjectLower = normalizeLower(event.subject)
    const contentLower = normalizeLower(event.content)
    const combinedLower = `${subjectLower}\n${contentLower}`

    const rulesApply =
      !this.rules.sources ||
      this.rules.sources.length === 0 ||
      this.rules.sources.includes(event.source)

    // 1. 黑名单发送者检查
    if (rulesApply && this.rules.blockedSenders && this.rules.blockedSenders.length > 0 && senderLower) {
      for (const blocked of this.rules.blockedSenders) {
        const needle = normalizeLower(blocked)
        if (needle && (senderLower === needle || senderLower.includes(needle))) {
          return {
            action: 'drop',
            stage: 'fast_path',
            reason: `blocked_sender:${blocked}`
          }
        }
      }
    }

    // 2. 忽略关键词检查
    if (rulesApply && this.rules.ignoreKeywords && this.rules.ignoreKeywords.length > 0) {
      for (const kw of this.rules.ignoreKeywords) {
        const needle = normalizeLower(kw)
        if (needle && combinedLower.includes(needle)) {
          return {
            action: 'drop',
            stage: 'fast_path',
            reason: `ignored_keyword:${kw}`
          }
        }
      }
    }

    // 3. 短窗口去重（source + threadId + contentHash）
    const dedupeTtlMs =
      typeof this.rules.dedupeTtlMs === 'number' ? this.rules.dedupeTtlMs : DEFAULT_DEDUPE_TTL_MS
    if (dedupeTtlMs > 0) {
      this.pruneDedupeCache(now)
      const dedupeKey = `${event.source}::${event.threadId ?? ''}::${hashContent(event.subject, event.content)}`
      const expireAt = this.dedupeCache.get(dedupeKey)
      if (expireAt !== undefined && expireAt > now) {
        return {
          action: 'drop',
          stage: 'fast_path',
          reason: `duplicate_within_${dedupeTtlMs}ms`
        }
      }
      this.dedupeCache.set(dedupeKey, now + dedupeTtlMs)
    }

    // 4. 按 source 的滑动窗口限流
    const windowMs =
      typeof this.rules.rateLimit?.windowMs === 'number' && this.rules.rateLimit.windowMs > 0
        ? this.rules.rateLimit.windowMs
        : DEFAULT_RATE_LIMIT.windowMs
    const maxEvents =
      typeof this.rules.rateLimit?.maxEvents === 'number' && this.rules.rateLimit.maxEvents > 0
        ? this.rules.rateLimit.maxEvents
        : DEFAULT_RATE_LIMIT.maxEvents

    const bucket = this.rateBuckets.get(event.source) ?? []
    const cutoff = now - windowMs
    const activeTimestamps = bucket.filter((ts) => ts > cutoff)
    if (activeTimestamps.length >= maxEvents) {
      this.rateBuckets.set(event.source, activeTimestamps)
      return {
        action: 'drop',
        stage: 'fast_path',
        reason: `rate_limited:${event.source}(${maxEvents}/${windowMs}ms)`
      }
    }
    activeTimestamps.push(now)
    this.rateBuckets.set(event.source, activeTimestamps)

    // 5. 白名单发送者快速放行
    if (rulesApply && this.rules.whitelistedSenders && this.rules.whitelistedSenders.length > 0 && senderLower) {
      for (const allowed of this.rules.whitelistedSenders) {
        const needle = normalizeLower(allowed)
        if (needle && (senderLower === needle || senderLower.includes(needle))) {
          return {
            action: 'notify_main',
            stage: 'fast_path',
            priority: 'high',
            reason: `whitelisted_sender:${allowed}`
          }
        }
      }
    }

    // 6. 白名单前缀 / 高优关键词快速放行
    const whitelistPatterns = [
      ...DEFAULT_WHITELIST_PATTERNS,
      ...DEFAULT_HIGH_PRIORITY_KEYWORDS,
      ...(rulesApply && this.rules.whitelistPrefixesOrKeywords ? this.rules.whitelistPrefixesOrKeywords : [])
    ]
    for (const pattern of whitelistPatterns) {
      const needle = normalizeLower(pattern)
      if (needle && (subjectLower.includes(needle) || contentLower.includes(needle))) {
        return {
          action: 'notify_main',
          stage: 'fast_path',
          priority: 'high',
          reason: `whitelist_match:${pattern}`
        }
      }
    }

    // 7. 显式信任来源（默认已鉴权的 webhook / schedule）通过 Fast Path 防风暴校验后直接放行
    const directSources = this.rules.directNotifySources ?? ['webhook', 'schedule']
    if (directSources.includes(event.source)) {
      return {
        action: 'notify_main',
        stage: 'fast_path',
        priority: 'normal',
        reason: `trusted_source:${event.source}`
      }
    }

    return null
  }

  /**
   * 完整两级路由入口：先走 Fast Path，未直接决断则走 Slow Path。
   */
  async route(event: ExternalTriggerEvent): Promise<TriggerRouteDecision> {
    this.stats.total += 1

    const fastDecision = this.evaluateFastPath(event)
    if (fastDecision) {
      if (fastDecision.action === 'drop') {
        this.stats.droppedFastPath += 1
      } else {
        this.stats.passedFastPath += 1
        this.recordNonDropOutcome(fastDecision.action)
      }
      return fastDecision
    }

    this.stats.passedFastPath += 1

    const slowDecision = this.semanticClassifier
      ? await this.runCustomClassifier(event)
      : this.evaluateDefaultSlowPath(event)

    if (slowDecision.action === 'drop') {
      this.stats.droppedSlowPath += 1
    } else {
      this.recordNonDropOutcome(slowDecision.action)
    }

    return slowDecision
  }

  private async runCustomClassifier(event: ExternalTriggerEvent): Promise<TriggerRouteDecision> {
    const decision = await this.semanticClassifier!(event)
    const normalized: TriggerRouteDecision = {
      ...decision,
      stage: 'slow_path'
    }
    if (normalized.action === 'speculative' && !normalized.speculativePrompt) {
      normalized.speculativePrompt = buildSpeculativePromptTemplate(event)
    }
    return normalized
  }

  private evaluateDefaultSlowPath(event: ExternalTriggerEvent): TriggerRouteDecision {
    const content = event.content.trim()
    const subject = (event.subject ?? '').trim()
    const combined = `${subject}\n${content}`.trim()

    // 1. 空消息或明显噪音（纯寒暄、自动回复、退订、心跳）→ drop
    if (!combined || DEFAULT_NOISE_PATTERNS.some((re) => re.test(content) || (subject && re.test(subject)))) {
      return {
        action: 'drop',
        stage: 'slow_path',
        priority: 'low',
        reason: 'heuristic_noise'
      }
    }

    // 2. 显式指令 / 明确请求 → notify_main
    if (DEFAULT_EXPLICIT_COMMAND_PATTERNS.some((re) => re.test(content) || re.test(subject))) {
      return {
        action: 'notify_main',
        stage: 'slow_path',
        priority: 'normal',
        reason: 'heuristic_explicit_request'
      }
    }

    // 3. 普通邮件 / IM 群讨论线索等低紧迫度协作上下文 → speculative（静默后台调研/起草）
    if (event.source === 'mail' || event.source === 'im_group' || event.source === 'custom') {
      return {
        action: 'speculative',
        stage: 'slow_path',
        priority: 'low',
        reason: `heuristic_collaborative_signal:${event.source}`,
        speculativePrompt: buildSpeculativePromptTemplate(event)
      }
    }

    // 4. 兜底放行
    return {
      action: 'notify_main',
      stage: 'slow_path',
      priority: 'normal',
      reason: 'heuristic_default_notify'
    }
  }

  private recordNonDropOutcome(action: TriggerRouteAction): void {
    if (action === 'notify_main') {
      this.stats.notified += 1
    } else if (action === 'speculative') {
      this.stats.speculative += 1
    }
  }

  private pruneDedupeCache(now: number): void {
    for (const [key, expireAt] of this.dedupeCache.entries()) {
      if (expireAt <= now) {
        this.dedupeCache.delete(key)
      }
    }
  }
}

let sharedTriggerRouter: TriggerRouter | null = null

/**
 * 获取进程内共享的 TriggerRouter 单例，供 Scheduler Webhook、MIR Mail、IM 群监听等统一复用。
 */
export function getTriggerRouter(): TriggerRouter {
  if (!sharedTriggerRouter) {
    sharedTriggerRouter = new TriggerRouter()
  }
  return sharedTriggerRouter
}
