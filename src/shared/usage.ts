/**
 * 成本与用量看板共享契约（主进程 ↔ 渲染进程）。
 *
 * 只放 DTO 与**纯函数**（不引入任何运行时依赖），因此可以被 esbuild 单测直接打包，
 * 主进程侧（usageLedger.ts）与渲染侧（UsageDashboard.vue）共用同一份折叠口径 ——
 * 口径只有一处实现，不会出现「主进程算一套、界面算另一套」的漂移。
 *
 * 数据流：
 *   ACP 事件（prompt-start / session-update / prompt-end）
 *     → usageLedger.recordUsageTurn() 落 append-only JSONL（每轮一行）
 *     → foldUsageRecords() 按 会话 / 任务 / Agent / 模型 / 日 五个维度折叠
 *     → 渲染进程看板
 *
 * 成本口径（重要）：
 *   ACP 协议的 `PromptResponse.usage` 只有 token；`UsageUpdate.cost` 是 `@experimental`，
 *   而 MIR 内置 Harness 把模型价目写死为 0（src/agent/piEngine.ts:714）→ **当前上游恒不报成本**。
 *   本模块保留 `cost` 字段位与 `costAvailable` 开关，但绝不编造估算金额。
 */
import type { AcpSessionOrigin, AcpSessionRole } from './acp'

/** 记录格式版本（字段不兼容变更时递增，读侧丢弃未知版本） */
export const USAGE_RECORD_VERSION = 1
/** 默认看板时间窗（天） */
export const USAGE_DEFAULT_DAYS = 30
/** 看板时间窗上限（天） */
export const USAGE_MAX_DAYS = 365
/** 保留期（天）：早于 `now - 保留期` 的记录在压缩时被裁掉 */
export const USAGE_RETENTION_DAYS = 90
/** 记录条数兜底上限：超出时按 `at` 升序裁掉**最旧**的（绝不裁最新的） */
export const USAGE_MAX_RECORDS = 5000
/** 单维度默认返回行数（Top N） */
export const USAGE_TOP_N = 50
/** 单维度最多返回行数 */
export const USAGE_MAX_TOP_N = 500

const DAY_MS = 24 * 60 * 60 * 1000
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/* -------------------------------------------------------------------------- */
/* 记录                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * token 口径来源：
 * - `response`     ← `prompt-end.usage`（Agent 在 PromptResponse 里直接上报）
 * - `usage_update` ← 本轮 `usage_update._meta` 的 turn* 字段（只报 usage_update 的 Agent 走这条）
 * - `none`         ← 两者都没有（异常/取消/不报 usage 的 Agent）：只有轮次与耗时
 * - `legacy`       ← 从旧 `<userData>/acp-token-stats.json` 回填的历史聚合记录
 */
export type UsageSource = 'response' | 'usage_update' | 'none' | 'legacy'

export interface UsageCost {
  amount: number
  currency: string
}

/**
 * 一轮对话（或一条历史聚合）的用量记录 —— 落盘格式与内存格式一致。
 *
 * **隐私红线**：本结构里绝不允许出现 prompt 正文、工具参数/输出、API Key / token。
 * 读侧 `normalizeUsageRecord()` 是白名单式重建（只挑下面这些键），
 * 任何多出来的字段（哪怕调用方误传 `text` / `apiKey`）都会被丢掉。
 * 会话标题不落盘：它可能由首条 prompt 截断而来，改为查询时用 `label` 现查（见 foldUsageRecords）。
 */
export interface UsageTurnRecord {
  /** 格式版本 */
  v: number
  /** 记录唯一 id（多实例归并用；缺省时由内容确定性派生） */
  id: string
  /** 轮次结束时间戳（ms） */
  at: number
  /** 本地日期 `YYYY-MM-DD`（由 at 推导，永不信任入参里的脏值） */
  date: string
  sessionId: string
  agentId: string
  agentName?: string
  modelId?: string
  taskId?: string
  cwd?: string
  role?: AcpSessionRole
  origin?: AcpSessionOrigin
  /** 轮次数（正常记录恒为 1；legacy 回填是历史聚合值） */
  turns: number
  inputTokens: number
  outputTokens: number
  /** 恒等于 inputTokens + outputTokens（读侧重算，不信任入参） */
  totalTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thinkingTokens?: number
  toolCount?: number
  toolDurationMs?: number
  durationMs: number
  /** 该会话内的轮次序号（1 起；仅内存推导，不保证跨重启连续） */
  turnIndex?: number
  stopReason?: string
  error?: boolean
  usageSource: UsageSource
  /** 预留：成本（当前上游恒不报，恒为 null / 缺省） */
  cost?: UsageCost | null
}

/* -------------------------------------------------------------------------- */
/* 折叠结果                                                                    */
/* -------------------------------------------------------------------------- */

export interface UsageTotals {
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  thinkingTokens: number
  durationMs: number
  toolCount: number
  toolDurationMs: number
}

export interface UsageDayBucket extends UsageTotals {
  date: string
}

export interface UsageDimensionRow extends UsageTotals {
  key: string
  label: string
  /** 该维度下是否出现过**真实上报**的 token（false = 只有轮次/耗时） */
  reportedTokens: boolean
  /** 最近一次记录时间 */
  lastAt: number
  /** 占时间窗总量的 token 比例（0–1） */
  share: number
  agentId?: string
  modelId?: string
  sessionId?: string
  taskId?: string
  role?: AcpSessionRole
  origin?: AcpSessionOrigin
}

export interface UsageLabelResolver {
  /** 会话可读标签（标题；查询时现查，不落盘） */
  session?: (sessionId: string) => string | undefined
  /** 任务可读标签（goal） */
  task?: (taskId: string) => string | undefined
  /** Agent 可读名 */
  agent?: (agentId: string) => string | undefined
}

export type UsageDimension = 'session' | 'task' | 'agent' | 'model'

export interface UsageDashboardQuery {
  /** 时间窗（天），默认 USAGE_DEFAULT_DAYS */
  days?: number
  /** 单维度 Top N，默认 USAGE_TOP_N */
  topN?: number
  /**
   * 聚焦过滤（详情面板用）：**只保留命中该维度 key 的记录**，因此
   * `totals` / `byDay` / `bySession` / `byTask` / `byAgent` / `byModel` **全部**按过滤后的
   * 记录集折叠（排行也跟着变）—— 这是实现语义，别按「只影响 totals/byDay」理解。
   * 需要「完整排行 + 聚焦明细」并存时，调用方应发两次查询：不带 focus 的一次给排行/侧栏，
   * 带 focus 的一次只用于详情面板（渲染侧 `stores/usage.ts` 就是这么做的）。
   */
  focus?: { dimension: UsageDimension; key: string }
}

/** 判断一条记录是否命中某个维度的 key */
export function recordMatchesFocus(
  rec: UsageTurnRecord,
  dimension: UsageDimension,
  key: string
): boolean {
  if (dimension === 'session') return rec.sessionId === key
  if (dimension === 'task') return rec.taskId === key
  if (dimension === 'agent') return rec.agentId === key
  return (rec.modelId || 'unknown') === key
}

export interface UsageDashboardSummary {
  totals: UsageTotals
  /** 时间窗内每一天（升序、零填充，长度 = days） */
  byDay: UsageDayBucket[]
  bySession: UsageDimensionRow[]
  byTask: UsageDimensionRow[]
  byAgent: UsageDimensionRow[]
  byModel: UsageDimensionRow[]
  /** 时间窗内的记录条数 */
  recordCount: number
  days: number
  /** 时间窗起止（本地日期键） */
  from: string
  to: string
  generatedAt: number
  /** 是否至少有一条记录带真实成本（当前恒 false） */
  costAvailable: boolean
  /** 成本合计（只有所有带 cost 的记录币种一致时才给出；当前恒为 null） */
  costTotal: UsageCost | null
  /** 时间窗内是否有任何记录上报过 token */
  hasReportedTokens: boolean
  /** 时间窗内出现过、但从未上报 token 的 Agent id（UI 显式提示用） */
  unreportedAgents: string[]
}

/* -------------------------------------------------------------------------- */
/* 小工具（纯函数）                                                             */
/* -------------------------------------------------------------------------- */

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, n))
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function boundedString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function optionalNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.round(value)
}

/** `YYYY-MM-DD`（本地时区） */
export function dateKeyOf(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 时间戳 → 本地日期键 */
export function localDateKey(ts: number): string {
  return dateKeyOf(new Date(ts))
}

/** 日期键 → 该日 00:00（本地）时间戳；非法键返回 0 */
export function atFromDateKey(date: string): number {
  if (!DATE_KEY_RE.test(date)) return 0
  const [y, m, d] = date.split('-').map((p) => Number(p))
  const ts = new Date(y, m - 1, d).getTime()
  return Number.isFinite(ts) ? ts : 0
}

/**
 * 生成 `days` 个连续本地日期键（升序，含今天）。
 * 用 `new Date(y, m, day - i)` 逐日回退而不是 `now - i * DAY_MS`：
 * 后者在夏令时切换日会重复/漏掉一天。
 */
export function dayKeys(days: number, now: number = Date.now()): string[] {
  const base = new Date(now)
  const out: string[] = []
  for (let i = days - 1; i >= 0; i -= 1) {
    out.push(dateKeyOf(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)))
  }
  return out
}

export function emptyTotals(): UsageTotals {
  return {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    durationMs: 0,
    toolCount: 0,
    toolDurationMs: 0
  }
}

export function totalTokensOf(t: Pick<UsageTotals, 'inputTokens' | 'outputTokens'>): number {
  return t.inputTokens + t.outputTokens
}

function accumulate(target: UsageTotals, rec: UsageTurnRecord): void {
  target.turns += rec.turns
  target.inputTokens += rec.inputTokens
  target.outputTokens += rec.outputTokens
  target.cacheReadTokens += rec.cacheReadTokens ?? 0
  target.cacheWriteTokens += rec.cacheWriteTokens ?? 0
  target.thinkingTokens += rec.thinkingTokens ?? 0
  target.durationMs += rec.durationMs
  target.toolCount += rec.toolCount ?? 0
  target.toolDurationMs += rec.toolDurationMs ?? 0
}

/* -------------------------------------------------------------------------- */
/* 记录归一化（白名单式重建 = 隐私闸）                                            */
/* -------------------------------------------------------------------------- */

function normalizeCost(raw: unknown): UsageCost | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const amount = typeof o.amount === 'number' && Number.isFinite(o.amount) && o.amount >= 0 ? o.amount : null
  const currency = boundedString(o.currency, 8)
  if (amount === null || !currency) return null
  return { amount, currency }
}

/** 内容确定性 id（用于缺 id 的存量/回填记录，重复读入不会重复计数） */
function derivedId(rec: {
  at: number
  sessionId: string
  turns: number
  inputTokens: number
  outputTokens: number
  durationMs: number
}): string {
  return `d-${rec.at}-${rec.sessionId}-${rec.turns}-${rec.inputTokens}-${rec.outputTokens}-${rec.durationMs}`
}

/**
 * 白名单式归一化：**只**挑出本模块声明的字段重建对象。
 * 任何额外字段（`text` / `prompt` / `apiKey` / `rawInput` …）都会被丢弃 —— 这是隐私硬闸。
 * 非法记录（缺 at/sessionId、版本不符）返回 null（读侧直接跳过）。
 */
export function normalizeUsageRecord(raw: unknown): UsageTurnRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>

  const version = optionalNonNegInt(o.v)
  if (version !== undefined && version !== USAGE_RECORD_VERSION) return null

  const atRaw = optionalNonNegInt(o.at)
  const dateRaw = boundedString(o.date, 10)
  let at = atRaw ?? 0
  if (at <= 0 && DATE_KEY_RE.test(dateRaw)) at = atFromDateKey(dateRaw)
  if (at <= 0) return null

  const sessionId = boundedString(o.sessionId, 200)
  if (!sessionId) return null

  const turns = Math.max(1, nonNegInt(o.turns) || 1)
  const inputTokens = nonNegInt(o.inputTokens)
  const outputTokens = nonNegInt(o.outputTokens)
  const durationMs = nonNegInt(o.durationMs)

  const sourceRaw = boundedString(o.usageSource, 16)
  const usageSource: UsageSource =
    sourceRaw === 'response' || sourceRaw === 'usage_update' || sourceRaw === 'none' || sourceRaw === 'legacy'
      ? sourceRaw
      : inputTokens + outputTokens > 0
        ? 'response'
        : 'none'

  const agentId = boundedString(o.agentId, 120) || 'unknown'
  const id = boundedString(o.id, 120) || derivedId({ at, sessionId, turns, inputTokens, outputTokens, durationMs })

  const rec: UsageTurnRecord = {
    v: USAGE_RECORD_VERSION,
    id,
    at,
    date: localDateKey(at),
    sessionId,
    agentId,
    turns,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    durationMs,
    usageSource
  }

  const agentName = boundedString(o.agentName, 200)
  if (agentName) rec.agentName = agentName
  const modelId = boundedString(o.modelId, 200)
  if (modelId) rec.modelId = modelId
  const taskId = boundedString(o.taskId, 120)
  if (taskId) rec.taskId = taskId
  const cwd = boundedString(o.cwd, 500)
  if (cwd) rec.cwd = cwd
  const role = boundedString(o.role, 40)
  if (role === 'assistant-main' || role === 'assistant-branch' || role === 'worker') rec.role = role
  const origin = boundedString(o.origin, 40)
  if (origin === 'user' || origin === 'assistant') rec.origin = origin

  const cacheRead = optionalNonNegInt(o.cacheReadTokens)
  if (cacheRead !== undefined) rec.cacheReadTokens = cacheRead
  const cacheWrite = optionalNonNegInt(o.cacheWriteTokens)
  if (cacheWrite !== undefined) rec.cacheWriteTokens = cacheWrite
  const thinking = optionalNonNegInt(o.thinkingTokens)
  if (thinking !== undefined) rec.thinkingTokens = thinking
  const toolCount = optionalNonNegInt(o.toolCount)
  if (toolCount !== undefined) rec.toolCount = toolCount
  const toolDurationMs = optionalNonNegInt(o.toolDurationMs)
  if (toolDurationMs !== undefined) rec.toolDurationMs = toolDurationMs

  const turnIndex = optionalNonNegInt(o.turnIndex)
  if (turnIndex !== undefined && turnIndex > 0) rec.turnIndex = turnIndex
  const stopReason = boundedString(o.stopReason, 64)
  if (stopReason) rec.stopReason = stopReason
  if (o.error === true) rec.error = true

  const cost = normalizeCost(o.cost)
  rec.cost = cost

  return rec
}

/** 多实例归并：按 `id` 去重，结果按 `at` 升序 */
export function mergeUsageRecords(
  a: readonly UsageTurnRecord[],
  b: readonly UsageTurnRecord[]
): UsageTurnRecord[] {
  const byId = new Map<string, UsageTurnRecord>()
  for (const r of a) byId.set(r.id, r)
  for (const r of b) if (!byId.has(r.id)) byId.set(r.id, r)
  return [...byId.values()].sort((x, y) => x.at - y.at)
}

/**
 * 保留策略（**按天 + 条数兜底，绝不裁掉最新**）：
 * 1. 丢掉 `at < now - retentionDays` 的记录（按天过期）；
 * 2. 剩余仍超过 `maxRecords` 时，按 `at` 升序裁掉**最旧**的（`slice(-maxRecords)`）。
 */
export function pruneUsageRecords(
  records: readonly UsageTurnRecord[],
  now: number = Date.now(),
  options: { retentionDays?: number; maxRecords?: number } = {}
): UsageTurnRecord[] {
  const retentionDays = clampInt(options.retentionDays, 1, 3650, USAGE_RETENTION_DAYS)
  const maxRecords = clampInt(options.maxRecords, 1, 1_000_000, USAGE_MAX_RECORDS)
  const cutoff = now - retentionDays * DAY_MS
  let kept = records.filter((r) => r.at >= cutoff)
  if (kept.length > maxRecords) {
    kept = [...kept].sort((a, b) => a.at - b.at).slice(-maxRecords)
  }
  return kept
}

/* -------------------------------------------------------------------------- */
/* 折叠                                                                        */
/* -------------------------------------------------------------------------- */

function newRow(key: string, label: string, rec: UsageTurnRecord): UsageDimensionRow {
  const row: UsageDimensionRow = {
    ...emptyTotals(),
    key,
    label,
    reportedTokens: false,
    lastAt: rec.at,
    share: 0
  }
  return row
}

function rowHasReportedTokens(rec: UsageTurnRecord): boolean {
  return rec.usageSource !== 'none' && rec.inputTokens + rec.outputTokens > 0
}

function compareRows(a: UsageDimensionRow, b: UsageDimensionRow): number {
  const ta = totalTokensOf(a)
  const tb = totalTokensOf(b)
  if (tb !== ta) return tb - ta
  if (b.turns !== a.turns) return b.turns - a.turns
  if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs
  return a.key.localeCompare(b.key)
}

function shortKey(key: string): string {
  return key.length > 12 ? `${key.slice(0, 8)}…` : key
}

/**
 * 把记录折叠成看板摘要（纯函数，时间窗为 `[now-(days-1), now]` 的本地日期）。
 *
 * 口径（守恒）：
 * - `totals` = 时间窗内所有记录的累加；
 * - `byDay` 覆盖时间窗内**每一天**（零填充），逐日累加之和 **恒等于** `totals`；
 * - `bySession` / `byAgent` / `byModel` 覆盖时间窗内全部记录（模型缺失归到 `unknown`），
 *   行集合未截断时各行之和同样等于 `totals`；
 * - `byTask` 只包含带 `taskId` 的记录（未绑定任务的轮次不进任务维度，故其和不等于 totals）。
 */
export function foldUsageRecords(
  records: readonly UsageTurnRecord[],
  options: {
    days?: number
    topN?: number
    now?: number
    labels?: UsageLabelResolver
    /** 聚焦过滤（看板详情用：只看某个会话 / 任务 / Agent / 模型的记录） */
    filter?: (rec: UsageTurnRecord) => boolean
  } = {}
): UsageDashboardSummary {
  const days = clampInt(options.days, 1, USAGE_MAX_DAYS, USAGE_DEFAULT_DAYS)
  const topN = clampInt(options.topN, 1, USAGE_MAX_TOP_N, USAGE_TOP_N)
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const labels = options.labels ?? {}

  const dates = dayKeys(days, now)
  const from = dates[0]
  const to = dates[dates.length - 1]
  const dayMap = new Map<string, UsageDayBucket>()
  for (const date of dates) dayMap.set(date, { date, ...emptyTotals() })

  const totals = emptyTotals()
  const sessionMap = new Map<string, UsageDimensionRow>()
  const taskMap = new Map<string, UsageDimensionRow>()
  const agentMap = new Map<string, UsageDimensionRow>()
  const modelMap = new Map<string, UsageDimensionRow>()
  const reportedAgents = new Set<string>()
  const seenAgents = new Set<string>()
  let recordCount = 0
  let costAvailable = false
  let costAmount = 0
  let costCurrency: string | null = null
  let costMixedCurrency = false

  for (const rec of records) {
    if (rec.date < from || rec.date > to) continue
    if (options.filter && !options.filter(rec)) continue
    recordCount += 1
    if (rec.cost && rec.cost.amount > 0) {
      costAvailable = true
      if (costCurrency === null) costCurrency = rec.cost.currency
      else if (costCurrency !== rec.cost.currency) costMixedCurrency = true
      costAmount += rec.cost.amount
    }

    accumulate(totals, rec)
    const bucket = dayMap.get(rec.date)
    if (bucket) accumulate(bucket, rec)

    const reported = rowHasReportedTokens(rec)
    seenAgents.add(rec.agentId)
    if (reported) reportedAgents.add(rec.agentId)

    // 会话维度
    const sKey = rec.sessionId
    let sRow = sessionMap.get(sKey)
    if (!sRow) {
      sRow = newRow(sKey, labels.session?.(sKey) || shortKey(sKey), rec)
      sRow.sessionId = sKey
      sRow.agentId = rec.agentId
      sessionMap.set(sKey, sRow)
    }
    accumulate(sRow, rec)
    if (reported) sRow.reportedTokens = true
    if (rec.at > sRow.lastAt) sRow.lastAt = rec.at
    if (rec.modelId) sRow.modelId = rec.modelId
    if (rec.role) sRow.role = rec.role
    if (rec.origin) sRow.origin = rec.origin

    // Agent 维度
    let aRow = agentMap.get(rec.agentId)
    if (!aRow) {
      aRow = newRow(rec.agentId, labels.agent?.(rec.agentId) || rec.agentName || rec.agentId, rec)
      aRow.agentId = rec.agentId
      agentMap.set(rec.agentId, aRow)
    }
    accumulate(aRow, rec)
    if (reported) aRow.reportedTokens = true
    if (rec.at > aRow.lastAt) aRow.lastAt = rec.at
    if (rec.agentName && !labels.agent?.(rec.agentId)) aRow.label = rec.agentName

    // 模型维度（缺失归 unknown，保证行之和守恒）
    const mKey = rec.modelId || 'unknown'
    let mRow = modelMap.get(mKey)
    if (!mRow) {
      mRow = newRow(mKey, mKey === 'unknown' ? 'unknown' : mKey, rec)
      mRow.modelId = mKey
      modelMap.set(mKey, mRow)
    }
    accumulate(mRow, rec)
    if (reported) mRow.reportedTokens = true
    if (rec.at > mRow.lastAt) mRow.lastAt = rec.at

    // 任务维度（只收带 taskId 的记录）
    if (rec.taskId) {
      const tKey = rec.taskId
      let tRow = taskMap.get(tKey)
      if (!tRow) {
        tRow = newRow(tKey, labels.task?.(tKey) || shortKey(tKey), rec)
        tRow.taskId = tKey
        taskMap.set(tKey, tRow)
      }
      accumulate(tRow, rec)
      if (reported) tRow.reportedTokens = true
      if (rec.at > tRow.lastAt) tRow.lastAt = rec.at
      if (rec.agentId) tRow.agentId = rec.agentId
    }
  }

  const grandTotal = totalTokensOf(totals)
  const finish = (map: Map<string, UsageDimensionRow>): UsageDimensionRow[] => {
    const rows = [...map.values()]
    for (const row of rows) {
      row.share = grandTotal > 0 ? totalTokensOf(row) / grandTotal : 0
    }
    return rows.sort(compareRows).slice(0, topN)
  }

  return {
    totals,
    byDay: dates.map((date) => dayMap.get(date) as UsageDayBucket),
    bySession: finish(sessionMap),
    byTask: finish(taskMap),
    byAgent: finish(agentMap),
    byModel: finish(modelMap),
    recordCount,
    days,
    from,
    to,
    generatedAt: now,
    costAvailable,
    costTotal:
      costAvailable && !costMixedCurrency && costCurrency
        ? { amount: costAmount, currency: costCurrency }
        : null,
    hasReportedTokens: reportedAgents.size > 0,
    unreportedAgents: [...seenAgents].filter((id) => !reportedAgents.has(id)).sort()
  }
}
