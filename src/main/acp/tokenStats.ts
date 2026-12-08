/**
 * ACP Token 用量持久化统计（主进程侧）。
 *
 * 将每次对话轮次（prompt-end）的 inputTokens / outputTokens / durationMs 按
 * 「日期 × 会话 × 模型」聚合保存在 `<userData>/acp-token-stats.json`，
 * 供设置里的 Token 统计看板展示按天、按模型、按 Agent、按会话的消耗明细。
 */
import { app } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AcpTokenStatsRecord, AcpTokenStatsSummary } from '../../shared/acp'

const STATS_FILE = 'acp-token-stats.json'
const MAX_RECORDS = 2000

interface PersistedStatsFile {
  records: AcpTokenStatsRecord[]
}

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

function loadRecords(): AcpTokenStatsRecord[] {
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

function saveRecords(records: AcpTokenStatsRecord[]): void {
  const file = statsFilePath()
  const trimmed = records.slice(-MAX_RECORDS)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify({ records: trimmed }, null, 2), 'utf-8')
  renameSync(tmp, file)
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
  try {
    saveRecords(records)
  } catch (err) {
    console.warn('[acp] 保存 token 统计失败:', err)
  }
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
  try {
    saveRecords([])
  } catch (err) {
    console.warn('[acp] 清空 token 统计失败:', err)
  }
}
