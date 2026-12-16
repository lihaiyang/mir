/**
 * ACP 用量账本（主进程侧，成本与用量看板的唯一数据源）。
 *
 * ── 为什么要有它（与既有 tokenStats.ts 的分工）────────────────────────────
 * `tokenStats.ts` 只消费 `sessionManager.startRun()` 里 `response.usage` 那一次写入，
 * 且要求 input/output 非零；更关键的是它的 `metrics` 落盘依赖**渲染进程**的
 * `performSaveChat()`（stores/acp.ts:952）→ **后台会话（渲染进程没打开过）统计不到**。
 * 本模块改为挂 `addAcpEventListener()`（acp/events.ts:18），在主进程侧独立采集，
 * 覆盖后台会话 / Worker 会话 / 远程通道触发的轮次。
 *
 * ── 采集点（三个事件，全部是主进程侧低频事件）──────────────────────────────
 * - `prompt-start`：记下本轮起始时间戳与来源（source/taskId），用于算 durationMs；
 * - `session-update` 的 `tool_call` / `tool_call_update`：**只**累计本轮工具调用数与
 *   工具耗时（每个 chunk 的 `agent_message_chunk` 一律直接 return，不做任何解析）；
 * - `session-update` 的 `usage_update`：累计本轮 `_meta.turn*` 字段（只报 usage_update
 *   的 Agent 走这条；注意 `usage_update` 每次 LLM step 都会发，所以**只累加内存态，
 *   绝不在此处写盘**）；
 * - `prompt-end`：组装记录 → 内存追加 → 去抖落盘。
 *
 * ── 持久化 ────────────────────────────────────────────────────────────────
 * 文件：`<userData>/acp-usage-ledger.json`（**新文件，不动 acp-token-stats.json**）
 * 格式：`{ v, records: UsageTurnRecord[] }` 紧凑 JSON，tmp + rename 原子替换。
 *   - 记录数受 `USAGE_MAX_RECORDS`（5000）与 `USAGE_RETENTION_DAYS`（90 天）双重约束，
 *     **裁掉的是最旧的记录**（`pruneUsageRecords` 按 at 升序取尾部），
 *     与旧实现 `tokenStats.ts` 的 `slice(-MAX_RECORDS)` 语义一致但上限更高、且带按天过期；
 *   - 落盘前 stat 指纹比对：文件被另一个实例改过就先读盘按 `id` 归并（append-only 语义下
 *     同 id 记录内容一致，取并集即可，不会重复计数）；
 *   - 去抖 `SAVE_DEBOUNCE_MS = 1500`（比 tokenStats 的 1s 更保守：这里每轮都要写）；
 *   - 退出前 `flushUsageLedger()` 同步刷盘（挂在 `shutdownAcp()`）。
 *
 * ── 隐私红线 ──────────────────────────────────────────────────────────────
 * 落盘前一律经 `normalizeUsageRecord()` 白名单重建：**只**保留 shared/usage.ts 里声明的
 * 数值/标识字段。prompt 正文、工具参数、API Key / token 一律不入库
 * （`prompt-end.desktopPromptPreview` / `wakeDetail` 等字段连读都不读）。
 *
 * ── 成本 ──────────────────────────────────────────────────────────────────
 * ACP 的 `UsageUpdate.cost` 是 `@experimental`，MIR 内置 Harness 把模型价目写死为 0
 * （src/agent/piEngine.ts:714）→ 当前上游恒不报成本。本模块保留 `cost` 字段位并原样透传
 * （有就记），**绝不估算金额**；看板据此显示「成本暂不可用（Agent 未上报）」。
 */
import { app } from 'electron'
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AcpEvent, AcpSessionOrigin, AcpSessionRole } from '../../shared/acp'
import {
  USAGE_DEFAULT_DAYS,
  USAGE_RECORD_VERSION,
  USAGE_RETENTION_DAYS,
  USAGE_TOP_N,
  foldUsageRecords,
  mergeUsageRecords,
  normalizeUsageRecord,
  pruneUsageRecords,
  recordMatchesFocus,
  type UsageCost,
  type UsageDashboardQuery,
  type UsageLabelResolver,
  type UsageDashboardSummary,
  type UsageSource,
  type UsageTurnRecord
} from '../../shared/usage'
import { addAcpEventListener } from './events'

const LEDGER_FILE = 'acp-usage-ledger.json'
const LEGACY_STATS_FILE = 'acp-token-stats.json'
/** 落盘去抖窗口：每轮 prompt-end 都会记一条，1.5s 合并多次连续轮次 */
const SAVE_DEBOUNCE_MS = 1500

interface PersistedLedger {
  v: number
  records: UsageTurnRecord[]
  /**
   * legacy 回填标记（ms）：一旦落盘，重启后不再回填旧 `acp-token-stats.json`。
   *
   * 为什么必须落盘：进程内的 `legacyBackfilled` 只活一个进程 —— 用户点「清空」后账本被清成
   * 0 条，但旧 `acp-token-stats.json` 还在；重启后再跑 `backfillLegacyTokenStats()` 就会把
   * 历史记录又灌回来（清空形同虚设）。清空时同步写这个标记即可永久关闭回填。
   */
  legacyBackfilledAt?: number
}

/** 会话元信息（用于给记录补 cwd / role / origin；由 acp/index.ts 注入，避免直接 import sessionManager） */
export interface UsageSessionMeta {
  agentId?: string
  agentName?: string
  modelId?: string
  cwd?: string
  role?: AcpSessionRole
  origin?: AcpSessionOrigin
}
type SessionMetaResolver = (sessionId: string) => UsageSessionMeta | undefined

/** 任务反查（prompt-end 不带 taskId 时用任务账本 executorSessionId 兜底） */
export interface UsageTaskMeta {
  taskId: string
  goal?: string
}
type TaskResolver = (sessionId: string) => UsageTaskMeta | undefined
type TaskLabelResolver = (taskId: string) => string | undefined
type SessionLabelResolver = (sessionId: string) => string | undefined

interface TurnScratch {
  startedAt: number
  toolCount: number
  toolDurationMs: number
  /** 本轮 usage_update._meta 的 turn* 累计（只报 usage_update 的 Agent 走这条） */
  usageInputTokens: number
  usageOutputTokens: number
  usageCacheReadTokens?: number
  usageCacheWriteTokens?: number
  usageThinkingTokens?: number
  usageSeen: boolean
  taskId?: string
  /** 正在进行的工具调用：toolCallId → 开始时间戳 */
  openTools: Map<string, number>
}

/* --------------------------------- 状态 ---------------------------------- */

let recordsCache: UsageTurnRecord[] | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let lastSyncedStamp: { mtimeMs: number; size: number } | null = null
let disposeListener: (() => void) | null = null
let sessionMetaResolver: SessionMetaResolver | null = null
let taskResolver: TaskResolver | null = null
let taskLabelResolver: TaskLabelResolver | null = null
let sessionLabelResolver: SessionLabelResolver | null = null
/** 每个会话当前轮次的暂存态（prompt-start 建立，prompt-end 消费） */
const turns = new Map<string, TurnScratch>()
/** 每会话轮次序号（1 起，仅内存） */
const sessionTurnIndex = new Map<string, number>()
/** 当前进程内是否已做过 legacy 回填（一次性；跨进程由文件里的 legacyBackfilledAt 兜底） */
let legacyBackfilled = false
/** 落盘的 legacy 回填标记（null = 未落盘 / 从未回填过）；随记录一起读写 */
let legacyBackfilledAt: number | null = null

function ledgerPath(): string {
  return join(app.getPath('userData'), LEDGER_FILE)
}

function legacyStatsPath(): string {
  return join(app.getPath('userData'), LEGACY_STATS_FILE)
}

function fileStamp(file: string): { mtimeMs: number; size: number } | null {
  try {
    const info = statSync(file)
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return null
  }
}

function sameStamp(
  a: { mtimeMs: number; size: number } | null,
  b: { mtimeMs: number; size: number } | null
): boolean {
  if (!a || !b) return a === b
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** 读盘：记录 + legacy 回填标记（坏文件当空，下次落盘会用内存态覆盖重建） */
function readLedgerFromDisk(): { records: UsageTurnRecord[]; legacyBackfilledAt: number | null } {
  const file = ledgerPath()
  if (!existsSync(file)) return { records: [], legacyBackfilledAt: null }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as PersistedLedger
    if (!parsed || !Array.isArray(parsed.records)) return { records: [], legacyBackfilledAt: null }
    const out: UsageTurnRecord[] = []
    for (const raw of parsed.records) {
      const rec = normalizeUsageRecord(raw)
      if (rec) out.push(rec)
    }
    const marker =
      typeof parsed.legacyBackfilledAt === 'number' && Number.isFinite(parsed.legacyBackfilledAt)
        ? parsed.legacyBackfilledAt
        : null
    return { records: out, legacyBackfilledAt: marker }
  } catch {
    return { records: [], legacyBackfilledAt: null }
  }
}

function readRecordsFromDisk(): UsageTurnRecord[] {
  return readLedgerFromDisk().records
}

function loadRecords(): UsageTurnRecord[] {
  if (!recordsCache) {
    const disk = readLedgerFromDisk()
    recordsCache = disk.records
    legacyBackfilledAt = disk.legacyBackfilledAt
    lastSyncedStamp = fileStamp(ledgerPath())
  }
  return recordsCache
}

/** 立即落盘（紧凑 JSON + tmp/rename 原子替换）；落盘前按指纹归并外部写入 */
function writeRecordsNow(options: { mergeExternal?: boolean } = {}): void {
  const mergeExternal = options.mergeExternal !== false
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const file = ledgerPath()
  const currentStamp = fileStamp(file)
  if (mergeExternal && !sameStamp(currentStamp, lastSyncedStamp)) {
    const remote = readLedgerFromDisk()
    if (remote.records.length > 0) recordsCache = mergeUsageRecords(loadRecords(), remote.records)
    // 另一个实例已经打过 legacy 标记（或清空过）→ 采用它，避免本实例把历史又灌回来
    if (remote.legacyBackfilledAt !== null) {
      legacyBackfilledAt = Math.max(legacyBackfilledAt ?? 0, remote.legacyBackfilledAt)
    }
  }
  const pruned = pruneUsageRecords(loadRecords(), Date.now(), {
    retentionDays: USAGE_RETENTION_DAYS
  })
  const payload: PersistedLedger = {
    v: USAGE_RECORD_VERSION,
    records: pruned,
    ...(legacyBackfilledAt !== null ? { legacyBackfilledAt } : {})
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(payload), 'utf-8')
  renameSync(tmp, file)
  recordsCache = pruned
  dirty = false
  lastSyncedStamp = fileStamp(file)
}

function scheduleSave(): void {
  dirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      writeRecordsNow()
    } catch (err) {
      // 落盘失败：保持 dirty + 内存态，下次写入或退出时再试（不丢内存里的数据）
      console.warn('[usage] 保存用量账本失败:', err)
    }
  }, SAVE_DEBOUNCE_MS)
  // 不要因为一个待落盘的统计定时器而拖住进程退出
  saveTimer.unref?.()
}

/* ------------------------------- 采集：事件 ------------------------------- */

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.round(value)
}

function ensureTurn(sessionId: string, at: number): TurnScratch {
  let scratch = turns.get(sessionId)
  if (!scratch) {
    scratch = {
      startedAt: at,
      toolCount: 0,
      toolDurationMs: 0,
      usageInputTokens: 0,
      usageOutputTokens: 0,
      usageSeen: false,
      openTools: new Map()
    }
    turns.set(sessionId, scratch)
  }
  return scratch
}

/** `session-update` 的工具调用累计（只看 tool_call / tool_call_update 两种，其余立刻返回） */
function trackToolUpdate(sessionId: string, update: unknown, at: number): void {
  if (!update || typeof update !== 'object') return
  const u = update as { sessionUpdate?: unknown; toolCallId?: unknown; status?: unknown }
  const kind = u.sessionUpdate
  if (kind !== 'tool_call' && kind !== 'tool_call_update') return
  const scratch = ensureTurn(sessionId, at)
  const toolId = typeof u.toolCallId === 'string' ? u.toolCallId : ''
  if (kind === 'tool_call') {
    scratch.toolCount += 1
    if (toolId) scratch.openTools.set(toolId, at)
    return
  }
  const startedAt = toolId ? scratch.openTools.get(toolId) : undefined
  if (startedAt !== undefined && (u.status === 'completed' || u.status === 'failed')) {
    scratch.toolDurationMs += Math.max(0, at - startedAt)
    if (toolId) scratch.openTools.delete(toolId)
  }
}

/** `session-update` 的 usage_update 累计（`_meta.turn*` 只报这一种的 Agent 兜底） */
function trackUsageUpdate(sessionId: string, update: unknown, at: number): void {
  if (!update || typeof update !== 'object') return
  const u = update as { sessionUpdate?: unknown; _meta?: unknown }
  if (u.sessionUpdate !== 'usage_update') return
  const meta = (u._meta ?? null) as Record<string, unknown> | null
  if (!meta) return
  const scratch = ensureTurn(sessionId, at)
  const stepCount = nonNegInt(meta.turnStepCount)
  const uncached = nonNegInt(meta.turnUncachedInputTokens)
  const cacheRead = nonNegInt(meta.turnCacheReadTokens)
  const cacheWrite = nonNegInt(meta.turnCacheWriteTokens)
  const thinking = nonNegInt(meta.turnThinkingTokens)
  const totalOutput = nonNegInt(meta.totalOutputTokens)
  if (
    stepCount === undefined &&
    uncached === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    thinking === undefined &&
    totalOutput === undefined
  ) {
    return
  }
  // turn* 字段是**本轮累计值**（不是增量）：直接覆盖而不是累加。
  // input 侧：uncached + cacheRead + cacheWrite（与 computeStepMetrics 的 totalInput 同口径，
  // 见 src/agent/piEngine.ts:176-180）；output 侧：textOrTool + thinking。
  //
  // output 兜底：只发 `turnUncachedInputTokens + totalOutputTokens`（不带 turnTextOrToolTokens）
  // 的 Agent，此前会把 output 记成 0。缺 turnTextOrToolTokens 时回落
  // `totalOutputTokens - thinkingTokens`（负数归零）—— thinking 已包含在 totalOutput 里，
  // 相减即得 text/tool 部分，再加回 thinking 就是总 output。
  const textOrTool = nonNegInt(meta.turnTextOrToolTokens)
  const fallbackTextOrTool =
    textOrTool === undefined && totalOutput !== undefined
      ? Math.max(0, totalOutput - (thinking ?? 0))
      : undefined
  const resolvedTextOrTool = textOrTool ?? fallbackTextOrTool
  scratch.usageSeen = true
  scratch.usageInputTokens = (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  scratch.usageOutputTokens = (resolvedTextOrTool ?? 0) + (thinking ?? 0)
  if (cacheRead !== undefined) scratch.usageCacheReadTokens = cacheRead
  if (cacheWrite !== undefined) scratch.usageCacheWriteTokens = cacheWrite
  if (thinking !== undefined) scratch.usageThinkingTokens = thinking
}

/**
 * 处理一条 ACP 事件（**导出以便自测直接调用**，不依赖真实事件总线）。
 *
 * 注意：`prompt-end` 是唯一会触发记录与落盘的事件；其余分支都只更新内存暂存态。
 */
export function handleUsageEvent(event: AcpEvent, now: number = Date.now()): void {
  if (event.type === 'prompt-start') {
    const scratch = ensureTurn(event.sessionId, now)
    scratch.startedAt = now
    scratch.toolCount = 0
    scratch.toolDurationMs = 0
    scratch.usageInputTokens = 0
    scratch.usageOutputTokens = 0
    scratch.usageCacheReadTokens = undefined
    scratch.usageCacheWriteTokens = undefined
    scratch.usageThinkingTokens = undefined
    scratch.usageSeen = false
    scratch.openTools.clear()
    scratch.taskId = event.taskId
    return
  }

  if (event.type === 'session-update') {
    trackToolUpdate(event.sessionId, event.update, now)
    trackUsageUpdate(event.sessionId, event.update, now)
    return
  }

  if (event.type === 'session-removed') {
    // 会话没了：轮次暂存态与轮次序号一起清（两者都是 per-session map，只清一个会泄漏）
    turns.delete(event.sessionId)
    sessionTurnIndex.delete(event.sessionId)
    return
  }

  if (event.type !== 'prompt-end') return

  const sessionId = event.sessionId
  const scratch = turns.get(sessionId) ?? ensureTurn(sessionId, now)
  turns.delete(sessionId)

  const durationMs = Math.max(0, Math.round(event.durationMs ?? Math.max(0, now - scratch.startedAt)))
  const responseUsage = event.usage
  const respInput = nonNegInt(responseUsage?.inputTokens)
  const respOutput = nonNegInt(responseUsage?.outputTokens)
  const respTotal = nonNegInt(responseUsage?.totalTokens)

  let inputTokens = 0
  let outputTokens = 0
  let usageSource: UsageSource = 'none'
  if (respInput !== undefined || respOutput !== undefined || respTotal !== undefined) {
    inputTokens = respInput ?? 0
    outputTokens = respOutput ?? 0
    // 只报了 totalTokens（没拆 input/output）时：全额记到 output，保证总量不丢
    if (inputTokens === 0 && outputTokens === 0 && respTotal !== undefined) {
      outputTokens = respTotal
    }
    usageSource = 'response'
  } else if (scratch.usageSeen) {
    inputTokens = scratch.usageInputTokens
    outputTokens = scratch.usageOutputTokens
    usageSource = 'usage_update'
  }

  const meta = sessionMetaResolver?.(sessionId)
  // taskId 优先级：事件自带 → 任务账本按 executorSessionId 反查
  const taskId = event.taskId || scratch.taskId || taskResolver?.(sessionId)?.taskId
  const turnIndex = (sessionTurnIndex.get(sessionId) ?? 0) + 1
  sessionTurnIndex.set(sessionId, turnIndex)

  const raw: Record<string, unknown> = {
    v: USAGE_RECORD_VERSION,
    id: `t-${now}-${sessionId}-${turnIndex}`,
    at: now,
    sessionId,
    agentId: meta?.agentId || 'unknown',
    agentName: meta?.agentName,
    modelId: meta?.modelId,
    taskId,
    cwd: meta?.cwd,
    role: meta?.role,
    origin: meta?.origin,
    turns: 1,
    inputTokens,
    outputTokens,
    cacheReadTokens: scratch.usageCacheReadTokens,
    cacheWriteTokens: scratch.usageCacheWriteTokens,
    thinkingTokens: scratch.usageThinkingTokens,
    toolCount: scratch.toolCount,
    toolDurationMs: scratch.toolDurationMs,
    durationMs,
    turnIndex,
    stopReason: event.stopReason,
    error: event.error ? true : undefined,
    usageSource
  }

  const rec = normalizeUsageRecord(raw)
  if (!rec) return
  const list = loadRecords()
  // 同 id 覆盖（重放/重试同一轮时不重复计数）
  const idx = list.findIndex((r) => r.id === rec.id)
  if (idx >= 0) list[idx] = rec
  else list.push(rec)
  scheduleSave()
}

/** 由 acp/index.ts 注入：会话元信息解析器（agentId / modelId / cwd / role / origin） */
export function setUsageSessionMetaResolver(resolver: SessionMetaResolver | null): void {
  sessionMetaResolver = resolver
}

/** 由 acp/index.ts 注入：任务反查（executorSessionId → taskId） */
export function setUsageTaskResolver(resolver: TaskResolver | null): void {
  taskResolver = resolver
}

/** 由 acp/index.ts 注入：可读标签解析器（会话标题 / 任务 goal） */
export function setUsageLabelResolvers(resolvers: {
  session?: SessionLabelResolver | null
  task?: TaskLabelResolver | null
}): void {
  sessionLabelResolver = resolvers.session ?? null
  taskLabelResolver = resolvers.task ?? null
}

/* ------------------------------ legacy 回填 ------------------------------ */

interface LegacyStatsRecord {
  date?: unknown
  agentId?: unknown
  agentName?: unknown
  modelId?: unknown
  sessionId?: unknown
  turns?: unknown
  inputTokens?: unknown
  outputTokens?: unknown
  durationMs?: unknown
  updatedAt?: unknown
}

/**
 * 一次性回填旧 `<userData>/acp-token-stats.json` 的聚合记录（`usageSource: 'legacy'`）。
 *
 * 幂等：回填后的记录 id 由内容确定性派生（`legacy-<date>-<agent>-<model>-<session>`），
 * 已存在同 id 就跳过 —— 反复调用不会重复计数。
 */
export function backfillLegacyTokenStats(): number {
  if (legacyBackfilled) return 0
  legacyBackfilled = true
  // 先把磁盘上的标记读上来：清空 / 上次回填都会落盘 → 重启后直接跳过（清空不再回流）
  loadRecords()
  if (legacyBackfilledAt !== null) return 0
  const file = legacyStatsPath()
  if (!existsSync(file)) return 0
  let parsed: { records?: LegacyStatsRecord[] }
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8')) as { records?: LegacyStatsRecord[] }
  } catch {
    return 0
  }
  const legacyRecords = Array.isArray(parsed?.records) ? parsed.records : []
  if (legacyRecords.length === 0) return 0

  const list = loadRecords()
  const existing = new Set(list.map((r) => r.id))
  let added = 0
  for (const raw of legacyRecords) {
    if (!raw || typeof raw !== 'object') continue
    const date = typeof raw.date === 'string' ? raw.date : ''
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
    const agentId = typeof raw.agentId === 'string' ? raw.agentId : ''
    if (!date || !sessionId || !agentId) continue
    const modelId = typeof raw.modelId === 'string' ? raw.modelId : ''
    const id = `legacy-${date}-${agentId}-${modelId}-${sessionId}`
    if (existing.has(id)) continue
    const rec = normalizeUsageRecord({
      v: USAGE_RECORD_VERSION,
      id,
      // legacy 记录只有「日」粒度：用 date 当天正午（避免时区把 date 推到前一天）
      at: legacyTimestamp(date),
      sessionId,
      agentId,
      agentName: typeof raw.agentName === 'string' ? raw.agentName : undefined,
      modelId,
      turns: typeof raw.turns === 'number' ? raw.turns : 1,
      inputTokens: typeof raw.inputTokens === 'number' ? raw.inputTokens : 0,
      outputTokens: typeof raw.outputTokens === 'number' ? raw.outputTokens : 0,
      durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0,
      usageSource: 'legacy'
    })
    if (!rec) continue
    list.push(rec)
    existing.add(id)
    added += 1
  }
  // 只要旧文件存在且解析成功就打标（含「记录已全部存在、added=0」的幂等重跑场景），
  // 让下一次启动直接跳过回填。
  legacyBackfilledAt = Date.now()
  scheduleSave()
  return added
}

/** `YYYY-MM-DD` → 该日本地正午时间戳（legacy 聚合记录只有日粒度，取正午最稳） */
function legacyTimestamp(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return 0
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0).getTime()
}

/* -------------------------------- 对外 API -------------------------------- */

/** 注册事件监听（幂等）。由 `registerAcpIpc()` 调用。 */
export function initUsageLedger(): void {
  if (disposeListener) return
  disposeListener = addAcpEventListener((event) => {
    try {
      handleUsageEvent(event)
    } catch (err) {
      // 统计失败绝不能影响会话链路
      console.warn('[usage] 采集用量事件失败:', err)
    }
  })
  backfillLegacyTokenStats()
}

export function disposeUsageLedger(): void {
  disposeListener?.()
  disposeListener = null
}

/** 退出前刷盘（同步）。由 `shutdownAcp()` 在 app 的 `before-quit` 里调用。 */
export function flushUsageLedger(): void {
  if (!recordsCache || !dirty) {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    return
  }
  try {
    writeRecordsNow()
  } catch (err) {
    console.warn('[usage] 退出前刷写用量账本失败:', err)
  }
}

/** 直接追加一条记录（自测 / 回填 / 外部采集点用；走同一套归一化与去抖） */
export function recordUsageTurn(entry: Record<string, unknown>): UsageTurnRecord | null {
  const rec = normalizeUsageRecord(entry)
  if (!rec) return null
  const list = loadRecords()
  const idx = list.findIndex((r) => r.id === rec.id)
  if (idx >= 0) list[idx] = rec
  else list.push(rec)
  scheduleSave()
  return rec
}

/** 看板聚合（纯函数 foldUsageRecords + 现查的可读标签） */
export function getUsageDashboard(
  query?: UsageDashboardQuery,
  labelsOverride?: UsageLabelResolver
): UsageDashboardSummary {
  const records = loadRecords()
  const days = query?.days ?? USAGE_DEFAULT_DAYS
  const topN = query?.topN ?? USAGE_TOP_N
  const focus = query?.focus
  return foldUsageRecords(records, {
    days,
    topN,
    labels: labelsOverride ?? {
      session: (id) => sessionLabelResolver?.(id),
      task: (id) => taskLabelResolver?.(id),
      agent: (id) => sessionMetaResolver?.(id)?.agentName
    },
    ...(focus ? { filter: (rec) => recordMatchesFocus(rec, focus.dimension, focus.key) } : {})
  })
}

/** 清空账本（用户主动操作：立即落盘，不做外部归并） */
export function clearUsageLedger(): void {
  recordsCache = []
  // 清空同时永久关闭 legacy 回填（否则重启后 backfill 会把旧 acp-token-stats.json 又灌回来）
  legacyBackfilled = true
  legacyBackfilledAt = Date.now()
  dirty = true
  try {
    writeRecordsNow({ mergeExternal: false })
  } catch (err) {
    console.warn('[usage] 清空用量账本失败:', err)
  }
}

/** 自测用：重置内存态（不删磁盘文件） */
export function resetUsageLedgerCacheForTest(): void {
  recordsCache = null
  dirty = false
  lastSyncedStamp = null
  legacyBackfilled = false
  legacyBackfilledAt = null
  turns.clear()
  sessionTurnIndex.clear()
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
}

/** 自测用：直接读盘（不经过内存缓存） */
export function readUsageLedgerFromDiskForTest(): UsageTurnRecord[] {
  return readRecordsFromDisk()
}
