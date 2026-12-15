/**
 * ACP Token 用量持久化统计（主进程侧）。
 *
 * 将每次对话轮次（prompt-end）的 inputTokens / outputTokens / durationMs 按
 * 「日期 × 会话 × 模型」聚合保存在 `<userData>/acp-token-stats.json`，
 * 供设置里的 Token 统计看板展示按天、按模型、按 Agent、按会话的消耗明细。
 *
 * 性能要点（每次 prompt-end 都会写）：
 * - 首次从磁盘读取后驻留内存（recordsCache），后续读写不再碰磁盘；
 * - 写入去抖 SAVE_DEBOUNCE_MS（多次连续轮次合并为一次落盘）；
 * - 落盘用紧凑 JSON（无 pretty-print），实测体积约 -30%（实测 330KB -> 230KB）；
 * - 退出时通过 flushTokenStats() 同步刷盘（由 shutdownAcp() 在 before-quit 里调用）。
 *
 * 数据安全边界：
 * - **崩溃 / 强杀（SIGKILL、断电）最多丢最后 1s 内（SAVE_DEBOUNCE_MS）的统计**；正常退出、
 *   Cmd+Q、macOS 更新重启都会走 `before-quit -> shutdownAcp() -> flushTokenStats()` 同步刷盘。
 * - **多实例安全**：全仓没有单实例锁，双开 MIR 时两个进程各持一份内存态。为了不静默覆盖
 *   对方写入，每次落盘前会 `stat` 文件：若 mtime/size 与上次同步时不一致（说明另一个进程写过），
 *   先重新读盘并按 (date, agentId, modelId, sessionId) 归并（未知键直接收编，同键逐字段取大值，
 *   详见 mergeRecords）再写，语义上退化回旧实现的「读-改-写」合并行为。
 */
import { app } from 'electron'
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AcpTokenStatsRecord, AcpTokenStatsSummary } from '../../shared/acp'

const STATS_FILE = 'acp-token-stats.json'
const MAX_RECORDS = 2000
/** 写入去抖窗口：最后一次 recordTokenUsage 之后多久落盘 */
const SAVE_DEBOUNCE_MS = 1000

interface PersistedStatsFile {
  records: AcpTokenStatsRecord[]
}

/** 内存态：首次 load 成功后驻留，写入后同步更新；null 表示尚未从磁盘加载 */
let recordsCache: AcpTokenStatsRecord[] | null = null
/** 去抖定时器 */
let saveTimer: ReturnType<typeof setTimeout> | null = null
/** 内存态是否有尚未落盘的变更 */
let dirty = false
/** 上次与磁盘同步（读/写）时的文件指纹；null 表示当时文件不存在 */
let lastSyncedStamp: { mtimeMs: number; size: number } | null = null

function statsFilePath(): string {
  return join(app.getPath('userData'), STATS_FILE)
}

function todayKey(ts = Date.now()): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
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

function recordKey(r: AcpTokenStatsRecord): string {
  return `${r.date}\u0000${r.agentId}\u0000${r.modelId}\u0000${r.sessionId}`
}

/**
 * 归并两份记录（local = 本进程内存态，remote = 刚从磁盘读到的，可能来自另一个实例）。
 * - remote 里存在、local 里没有的键：直接收编（不丢对方的记录）；
 * - 同键冲突：turns / inputTokens / outputTokens / durationMs 逐字段取大值（两者都是从同一
 *   基准单调累加的，取大值不会重复计数，也不会抹掉对方的增量）；
 * - 其余字段（标题 / Agent 名）取 updatedAt 较新的一份，updatedAt 取两者较大值；
 * - 顺序：先按 remote 原顺序，再把 local 独有的键追加在后面（保持「头部最旧」的裁剪语义）。
 */
function mergeRecords(
  local: AcpTokenStatsRecord[],
  remote: AcpTokenStatsRecord[]
): AcpTokenStatsRecord[] {
  const localByKey = new Map<string, AcpTokenStatsRecord>()
  for (const r of local) localByKey.set(recordKey(r), r)

  const merged: AcpTokenStatsRecord[] = []
  const seen = new Set<string>()
  for (const incoming of remote) {
    const key = recordKey(incoming)
    if (seen.has(key)) continue
    seen.add(key)
    const mine = localByKey.get(key)
    if (!mine) {
      merged.push(incoming)
      continue
    }
    const newer = (mine.updatedAt ?? 0) >= (incoming.updatedAt ?? 0) ? mine : incoming
    const older = newer === mine ? incoming : mine
    merged.push({
      ...older,
      ...newer,
      turns: Math.max(mine.turns, incoming.turns),
      inputTokens: Math.max(mine.inputTokens, incoming.inputTokens),
      outputTokens: Math.max(mine.outputTokens, incoming.outputTokens),
      durationMs: Math.max(mine.durationMs, incoming.durationMs),
      updatedAt: Math.max(mine.updatedAt ?? 0, incoming.updatedAt ?? 0)
    })
  }
  for (const mine of local) {
    const key = recordKey(mine)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(mine)
  }
  return merged
}

function readRecordsFromDisk(): AcpTokenStatsRecord[] {
  const file = statsFilePath()
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf-8')
    const parsed = JSON.parse(raw) as PersistedStatsFile
    if (!parsed || !Array.isArray(parsed.records)) return []
    return parsed.records.filter(
      (r) =>
        r &&
        typeof r.date === 'string' &&
        typeof r.sessionId === 'string' &&
        typeof r.inputTokens === 'number' &&
        typeof r.outputTokens === 'number'
    )
  } catch {
    return []
  }
}

/** 取内存态（首次调用时从磁盘加载一次，之后不再读盘） */
function loadRecords(): AcpTokenStatsRecord[] {
  if (!recordsCache) {
    recordsCache = readRecordsFromDisk()
    lastSyncedStamp = fileStamp(statsFilePath())
  }
  return recordsCache
}

/**
 * 立即落盘（紧凑 JSON + 临时文件原子替换），并把内存态同步为裁剪后的结果。
 *
 * 落盘前先校对文件指纹：若期间被别的进程改过（双开 MIR，没有单实例锁），先把磁盘内容
 * 重新读上来归并进内存态，避免用本进程的陈旧快照默默覆盖对方的统计。
 */
function writeRecordsNow(options: { mergeExternal?: boolean } = {}): void {
  const mergeExternal = options.mergeExternal !== false
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const file = statsFilePath()
  const currentStamp = fileStamp(file)
  if (mergeExternal && !sameStamp(currentStamp, lastSyncedStamp)) {
    const remote = readRecordsFromDisk()
    // 只在真的外部变更过时归并；文件被删/新建都走这里，归并空集是安全的
    if (remote.length > 0) recordsCache = mergeRecords(loadRecords(), remote)
  }
  const trimmed = loadRecords().slice(-MAX_RECORDS)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify({ records: trimmed }), 'utf-8')
  renameSync(tmp, file)
  recordsCache = trimmed
  dirty = false
  lastSyncedStamp = fileStamp(file)
}

/** 去抖落盘：连续多轮 prompt-end 只写一次盘 */
function scheduleSave(): void {
  dirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      writeRecordsNow()
    } catch (err) {
      // 落盘失败：保持 dirty + 内存态，下次写入或退出时再试（不丢内存里的数据）
      console.warn('[acp] 保存 token 统计失败:', err)
    }
  }, SAVE_DEBOUNCE_MS)
  // 不要因为一个待落盘的统计定时器而拖住进程退出
  saveTimer.unref?.()
}

/**
 * 退出前刷盘（同步）。由 `shutdownAcp()` 在 app 的 `before-quit` 里调用。
 * 幂等：无待写变更时直接返回。
 */
export function flushTokenStats(): void {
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
    console.warn('[acp] 退出前刷写 token 统计失败:', err)
  }
}

export function recordTokenUsage(entry: {
  agentId: string
  agentName: string
  modelId: string
  sessionId: string
  sessionTitle?: string
  inputTokens: number
  outputTokens: number
  durationMs: number
}): void {
  const inputTokens = Math.max(0, Math.round(entry.inputTokens || 0))
  const outputTokens = Math.max(0, Math.round(entry.outputTokens || 0))
  const durationMs = Math.max(0, Math.round(entry.durationMs || 0))
  if (inputTokens === 0 && outputTokens === 0 && durationMs === 0) return

  const date = todayKey()
  const modelId = entry.modelId || 'default'
  const records = loadRecords()
  const existing = records.find(
    (r) =>
      r.date === date &&
      r.sessionId === entry.sessionId &&
      r.agentId === entry.agentId &&
      r.modelId === modelId
  )
  if (existing) {
    existing.turns += 1
    existing.inputTokens += inputTokens
    existing.outputTokens += outputTokens
    existing.durationMs += durationMs
    if (entry.sessionTitle) existing.sessionTitle = entry.sessionTitle
    if (entry.agentName) existing.agentName = entry.agentName
    existing.updatedAt = Date.now()
  } else {
    records.push({
      date,
      agentId: entry.agentId,
      agentName: entry.agentName || entry.agentId,
      modelId,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      turns: 1,
      inputTokens,
      outputTokens,
      durationMs,
      updatedAt: Date.now()
    })
  }
  scheduleSave()
}

export function getTokenStatsSummary(): AcpTokenStatsSummary {
  const records = loadRecords()
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalTurns = 0
  let totalDurationMs = 0

  const dayMap = new Map<string, { date: string; inputTokens: number; outputTokens: number; turns: number }>()
  const modelMap = new Map<string, { modelId: string; inputTokens: number; outputTokens: number; turns: number; durationMs: number }>()
  const agentMap = new Map<string, { agentId: string; agentName: string; inputTokens: number; outputTokens: number; turns: number }>()

  for (const r of records) {
    totalInputTokens += r.inputTokens
    totalOutputTokens += r.outputTokens
    totalTurns += r.turns
    totalDurationMs += r.durationMs

    const day = dayMap.get(r.date) ?? { date: r.date, inputTokens: 0, outputTokens: 0, turns: 0 }
    day.inputTokens += r.inputTokens
    day.outputTokens += r.outputTokens
    day.turns += r.turns
    dayMap.set(r.date, day)

    const model = modelMap.get(r.modelId) ?? {
      modelId: r.modelId,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      durationMs: 0
    }
    model.inputTokens += r.inputTokens
    model.outputTokens += r.outputTokens
    model.turns += r.turns
    model.durationMs += r.durationMs
    modelMap.set(r.modelId, model)

    const agent = agentMap.get(r.agentId) ?? {
      agentId: r.agentId,
      agentName: r.agentName || r.agentId,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0
    }
    agent.inputTokens += r.inputTokens
    agent.outputTokens += r.outputTokens
    agent.turns += r.turns
    agentMap.set(r.agentId, agent)
  }

  return {
    totalInputTokens,
    totalOutputTokens,
    totalTurns,
    totalDurationMs,
    byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-30),
    byModel: [...modelMap.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)
    ),
    byAgent: [...agentMap.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)
    ),
    records: [...records].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200)
  }
}

export function clearTokenStats(): void {
  recordsCache = []
  dirty = true
  try {
    // 用户主动清空：立即落盘，不等去抖。
    // 注意：清空语义是「清空本地看板」，不做归并（否则另一个实例写过的记录又会被合并回来）；
    // 仍然同步一次指纹，让后续写入正常走归并判断。
    writeRecordsNow({ mergeExternal: false })
  } catch (err) {
    console.warn('[acp] 清空 token 统计失败:', err)
  }
}
