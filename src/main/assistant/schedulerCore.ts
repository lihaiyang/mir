/**
 * Mir 定时任务与 Webhook 核心引擎（纯 Node，无 Electron 依赖，便于自测复用）：
 *
 * 1. 标准 5 段 Cron 表达式解析与下次触发时间计算（分 时 日 月 周）
 * 2. ScheduleStore：原子持久化 schedules.json、cron/interval/once/webhook 调度与 recentRuns（最多 20 条）
 * 3. ScheduleWebhookServer：轻量本地 HTTP 服务（127.0.0.1），支持 /hooks/health 与 POST /hooks/schedule/:id
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync
} from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import type {
  ScheduleCreateInput,
  ScheduleJob,
  ScheduleKind,
  ScheduleRunRecord,
  ScheduleUpdateInput,
  ScheduleWebhookInfo
} from '../../shared/schedules'

export const DEFAULT_WEBHOOK_PORT = 19840
const MAX_PORT_TRIES = 20
const MAX_RECENT_RUNS = 20
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024
const SCHEDULE_KINDS: readonly ScheduleKind[] = ['cron', 'interval', 'once', 'webhook']

function atomicWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const fd = openSync(temp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, file)
}

export function generateWebhookToken(): string {
  return `mir_wh_${randomBytes(18).toString('hex')}`
}

function safeTokenEqual(expected: string, provided: string): boolean {
  if (!expected || !provided) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/* -------------------------------------------------------------------------- */
/* 标准 5 段 Cron 表达式解析与下次触发时间计算                                 */
/* -------------------------------------------------------------------------- */

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
}

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
}

function parseCronTokenValue(raw: string, min: number, max: number, aliases?: Record<string, number>, isDow = false): number {
  const lower = raw.trim().toLowerCase()
  if (aliases && lower in aliases) return aliases[lower]
  if (!/^\d+$/.test(lower)) {
    throw new Error(`无效 cron 字段值：${raw}`)
  }
  let num = Number(lower)
  if (isDow && num === 7) num = 0
  if (num < min || num > max) {
    throw new Error(`cron 数值越界（${min}-${max}）：${raw}`)
  }
  return num
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isDow = false
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim()
  if (!trimmed) throw new Error('cron 字段不能为空')
  const values = new Set<number>()
  let wildcard = false

  for (const part of trimmed.split(',')) {
    const seg = part.trim()
    if (!seg) throw new Error(`无效 cron 片段：${field}`)
    const slashParts = seg.split('/')
    if (slashParts.length > 2) throw new Error(`无效 cron 步长表达式：${seg}`)

    const base = slashParts[0].trim()
    let step = 1
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1].trim())) throw new Error(`无效 cron 步长：${seg}`)
      step = Number(slashParts[1].trim())
      if (step <= 0) throw new Error(`cron 步长必须大于 0：${seg}`)
    }

    if (base === '*') {
      if (slashParts.length === 1 && trimmed === '*') wildcard = true
      for (let v = min; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
      continue
    }

    if (base.includes('-')) {
      const bounds = base.split('-')
      if (bounds.length !== 2) throw new Error(`无效 cron 范围：${seg}`)
      const start = parseCronTokenValue(bounds[0], min, max, aliases, isDow)
      const endRaw = bounds[1].trim().toLowerCase()
      let end = aliases && endRaw in aliases ? aliases[endRaw] : Number(endRaw)
      if (!Number.isFinite(end)) throw new Error(`无效 cron 范围结束值：${seg}`)
      if (isDow && end === 7) end = 7
      if (end < min || end > (isDow ? 7 : max) || start > end) {
        throw new Error(`cron 范围越界：${seg}`)
      }
      for (let v = start; v <= end; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
      continue
    }

    const single = parseCronTokenValue(base, min, max, aliases, isDow)
    if (slashParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
    } else {
      values.add(single)
    }
  }

  if (values.size === 0) throw new Error(`cron 字段无有效取值：${field}`)
  return { values, wildcard }
}

export function parseCronExpression(expr: string): ParsedCron {
  const cleaned = expr.trim().replace(/\s+/g, ' ')
  const presets: Record<string, string> = {
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
    '@monthly': '0 0 1 * *',
    '@weekly': '0 0 * * 0',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@hourly': '0 * * * *'
  }
  const normalized = presets[cleaned.toLowerCase()] ?? cleaned
  const parts = normalized.split(' ')
  if (parts.length !== 5) {
    throw new Error(`cron 表达式必须包含 5 段（分 时 日 月 周），收到：${expr}`)
  }

  const minField = parseCronField(parts[0], 0, 59)
  const hourField = parseCronField(parts[1], 0, 23)
  const domField = parseCronField(parts[2], 1, 31)
  const monthField = parseCronField(parts[3], 1, 12, MONTH_ALIASES)
  const dowField = parseCronField(parts[4], 0, 6, DOW_ALIASES, true)

  return {
    minutes: minField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.wildcard,
    dowWildcard: dowField.wildcard
  }
}

function cronMatchesDay(parsed: ParsedCron, date: Date): boolean {
  const month = date.getMonth() + 1
  if (!parsed.months.has(month)) return false
  const domMatch = parsed.daysOfMonth.has(date.getDate())
  const dowMatch = parsed.daysOfWeek.has(date.getDay())
  if (parsed.domWildcard && parsed.dowWildcard) return true
  if (parsed.domWildcard) return dowMatch
  if (parsed.dowWildcard) return domMatch
  return domMatch || dowMatch
}

export function computeNextCronRun(expr: string, afterMs = Date.now()): number {
  const parsed = parseCronExpression(expr)
  const start = new Date(afterMs)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)

  const maxDays = 366 * 4
  const cursor = new Date(start.getTime())

  for (let day = 0; day <= maxDays; day += 1) {
    if (!cronMatchesDay(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }

    const startHour = day === 0 ? cursor.getHours() : 0
    for (let hour = startHour; hour < 24; hour += 1) {
      if (!parsed.hours.has(hour)) continue
      const startMin = day === 0 && hour === startHour ? cursor.getMinutes() : 0
      for (let minute = startMin; minute < 60; minute += 1) {
        if (parsed.minutes.has(minute)) {
          const hit = new Date(cursor.getTime())
          hit.setHours(hour, minute, 0, 0)
          if (hit.getTime() > afterMs) return hit.getTime()
        }
      }
    }

    cursor.setDate(cursor.getDate() + 1)
    cursor.setHours(0, 0, 0, 0)
  }

  throw new Error(`无法在未来 4 年内找到 cron 表达式的触发时间：${expr}`)
}

/* -------------------------------------------------------------------------- */
/* ScheduleStore                                                              */
/* -------------------------------------------------------------------------- */

export interface ScheduleExecutionResult {
  status: 'ok' | 'error'
  error?: string
}

export type ScheduleRunner = (
  job: ScheduleJob,
  context: {
    runId: string
    trigger: 'schedule' | 'manual' | 'webhook'
    payload?: unknown
    payloadPreview?: string
  }
) => Promise<ScheduleExecutionResult | void>

function previewPayload(payload: unknown): string | undefined {
  if (payload === undefined || payload === null) return undefined
  let text = ''
  if (typeof payload === 'string') {
    text = payload.trim()
  } else {
    try {
      text = JSON.stringify(payload)
    } catch {
      text = String(payload)
    }
  }
  if (!text) return undefined
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

export class ScheduleStore {
  private readonly file: string
  private readonly now: () => number
  private jobs: ScheduleJob[] = []
  private readonly runningJobIds = new Set<string>()

  onChanged?: () => void

  constructor(stateDir: string, now: () => number = Date.now) {
    this.file = join(stateDir, 'schedules.json')
    this.now = now
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readFileSync(this.file, 'utf8')
      if (!raw.trim()) return
      const parsed = JSON.parse(raw) as { jobs?: unknown[] }
      if (!Array.isArray(parsed?.jobs)) return
      const current = this.now()
      this.jobs = parsed.jobs
        .map((item) => this.normalizeLoadedJob(item, current))
        .filter((j): j is ScheduleJob => j !== null)
    } catch {
      // ignore corrupt file
    }
  }

  private normalizeLoadedJob(raw: unknown, current: number): ScheduleJob | null {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : ''
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : ''
    const prompt = typeof obj.prompt === 'string' ? obj.prompt : ''
    if (!id || !name || !prompt) return null

    const kind = SCHEDULE_KINDS.includes(obj.kind as ScheduleKind) ? (obj.kind as ScheduleKind) : 'cron'
    const enabled = obj.enabled !== false
    const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : current
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt
    const recentRuns: ScheduleRunRecord[] = Array.isArray(obj.recentRuns)
      ? obj.recentRuns
          .filter((r): r is ScheduleRunRecord => Boolean(r && typeof r === 'object' && typeof (r as ScheduleRunRecord).runId === 'string'))
          .slice(-MAX_RECENT_RUNS)
          .map((r) => (r.status === 'running' ? { ...r, status: 'error', error: r.error || '应用重启中断', endedAt: current } : r))
      : []

    const job: ScheduleJob = {
      id,
      name,
      enabled,
      kind,
      ...(typeof obj.cronExpr === 'string' && obj.cronExpr.trim() ? { cronExpr: obj.cronExpr.trim() } : {}),
      ...(typeof obj.intervalMs === 'number' && Number.isFinite(obj.intervalMs) ? { intervalMs: obj.intervalMs } : {}),
      ...(typeof obj.runAt === 'number' && Number.isFinite(obj.runAt) ? { runAt: obj.runAt } : {}),
      prompt,
      ...(typeof obj.targetAgentId === 'string' && obj.targetAgentId.trim()
        ? { targetAgentId: obj.targetAgentId.trim() }
        : {}),
      ...(typeof obj.targetCwd === 'string' && obj.targetCwd.trim() ? { targetCwd: obj.targetCwd.trim() } : {}),
      ...(typeof obj.webhookToken === 'string' && obj.webhookToken.trim()
        ? { webhookToken: obj.webhookToken.trim() }
        : {}),
      ...(typeof obj.webhookEnabled === 'boolean' ? { webhookEnabled: obj.webhookEnabled } : {}),
      createdBy: obj.createdBy === 'assistant' ? 'assistant' : 'user',
      createdAt,
      updatedAt,
      ...(typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) ? { lastRunAt: obj.lastRunAt } : {}),
      ...(typeof obj.nextRunAt === 'number' && Number.isFinite(obj.nextRunAt) ? { nextRunAt: obj.nextRunAt } : {}),
      lastStatus: obj.lastStatus === 'running' ? 'error' : (obj.lastStatus as ScheduleJob['lastStatus']),
      ...(obj.lastStatus === 'running' ? { lastError: '应用重启中断' } : typeof obj.lastError === 'string' ? { lastError: obj.lastError } : {}),
      runCount: Number.isSafeInteger(obj.runCount) && Number(obj.runCount) >= 0 ? Number(obj.runCount) : 0,
      recentRuns
    }

    try {
      job.nextRunAt = this.computeNextRun(job, current)
    } catch {
      job.nextRunAt = undefined
    }
    return job
  }

  private save(): void {
    atomicWrite(this.file, JSON.stringify({ version: 1, jobs: this.jobs }, null, 2) + '\n')
    try {
      this.onChanged?.()
    } catch {
      // ignore
    }
  }

  private computeNextRun(
    job: Pick<ScheduleJob, 'enabled' | 'kind' | 'cronExpr' | 'intervalMs' | 'runAt' | 'lastRunAt'>,
    refMs: number
  ): number | undefined {
    if (!job.enabled) return undefined
    if (job.kind === 'webhook') return undefined
    if (job.kind === 'cron') {
      if (!job.cronExpr) throw new Error('cron 类型任务必须提供 cronExpr')
      return computeNextCronRun(job.cronExpr, refMs)
    }
    if (job.kind === 'interval') {
      if (!job.intervalMs || !Number.isFinite(job.intervalMs) || job.intervalMs < 1000) {
        throw new Error('interval 类型任务的 intervalMs 必须 >= 1000ms')
      }
      return refMs + Math.floor(job.intervalMs)
    }
    if (job.kind === 'once') {
      if (!job.runAt || !Number.isFinite(job.runAt)) {
        throw new Error('once 类型任务必须提供有效的 runAt 时间戳')
      }
      return job.runAt
    }
    return undefined
  }

  private validateJobConfig(job: ScheduleJob): void {
    if (!job.name.trim()) throw new Error('任务名称 name 不能为空')
    if (!job.prompt.trim()) throw new Error('任务指令 prompt 不能为空')
    if (!SCHEDULE_KINDS.includes(job.kind)) throw new Error(`不支持的调度类型：${String(job.kind)}`)
    if (job.kind === 'cron') {
      if (!job.cronExpr?.trim()) throw new Error('cron 任务必须填写 cronExpr')
      parseCronExpression(job.cronExpr)
    } else if (job.kind === 'interval') {
      if (typeof job.intervalMs !== 'number' || !Number.isFinite(job.intervalMs) || job.intervalMs < 1000) {
        throw new Error('interval 任务的 intervalMs 必须为 >= 1000 的数字（毫秒）')
      }
    } else if (job.kind === 'once') {
      if (typeof job.runAt !== 'number' || !Number.isFinite(job.runAt)) {
        throw new Error('once 任务必须填写 runAt（毫秒时间戳）')
      }
    }
  }

  list(): ScheduleJob[] {
    return this.jobs
      .map((j) => ({ ...j, recentRuns: j.recentRuns ? j.recentRuns.map((r) => ({ ...r })) : [] }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): ScheduleJob | undefined {
    const job = this.jobs.find((j) => j.id === id)
    if (!job) return undefined
    return { ...job, recentRuns: job.recentRuns ? job.recentRuns.map((r) => ({ ...r })) : [] }
  }

  create(input: ScheduleCreateInput): ScheduleJob {
    const now = this.now()
    const kind = input.kind
    const enabled = input.enabled !== false
    const webhookEnabled =
      input.webhookEnabled !== undefined ? Boolean(input.webhookEnabled) : kind === 'webhook' ? true : false
    const webhookToken =
      input.webhookToken?.trim() || (webhookEnabled || kind === 'webhook' ? generateWebhookToken() : undefined)

    const job: ScheduleJob = {
      id: `sched_${now.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 6)}`,
      name: String(input.name ?? '').trim(),
      enabled,
      kind,
      ...(input.cronExpr?.trim() ? { cronExpr: input.cronExpr.trim() } : {}),
      ...(typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs)
        ? { intervalMs: Math.floor(input.intervalMs) }
        : {}),
      ...(typeof input.runAt === 'number' && Number.isFinite(input.runAt) ? { runAt: Math.floor(input.runAt) } : {}),
      prompt: String(input.prompt ?? '').trim(),
      ...(input.targetAgentId?.trim() ? { targetAgentId: input.targetAgentId.trim() } : {}),
      ...(input.targetCwd?.trim() ? { targetCwd: input.targetCwd.trim() } : {}),
      ...(webhookToken ? { webhookToken } : {}),
      webhookEnabled,
      createdBy: input.createdBy === 'assistant' ? 'assistant' : 'user',
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      recentRuns: []
    }

    this.validateJobConfig(job)
    job.nextRunAt = this.computeNextRun(job, now)
    this.jobs.push(job)
    this.save()
    return this.get(job.id)!
  }

  update(id: string, patch: ScheduleUpdateInput): ScheduleJob {
    const idx = this.jobs.findIndex((j) => j.id === id)
    if (idx < 0) throw new Error(`定时任务不存在：${id}`)
    const current = this.jobs[idx]
    const now = this.now()

    const nextKind = patch.kind ?? current.kind
    const nextWebhookEnabled =
      patch.webhookEnabled !== undefined
        ? Boolean(patch.webhookEnabled)
        : nextKind === 'webhook' && current.webhookEnabled === undefined
          ? true
          : current.webhookEnabled

    let nextWebhookToken = current.webhookToken
    if (patch.webhookToken !== undefined) {
      nextWebhookToken = patch.webhookToken.trim() || generateWebhookToken()
    } else if ((nextWebhookEnabled || nextKind === 'webhook') && !nextWebhookToken) {
      nextWebhookToken = generateWebhookToken()
    }

    const updated: ScheduleJob = {
      ...current,
      ...(patch.name !== undefined ? { name: String(patch.name).trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      kind: nextKind,
      ...(patch.cronExpr !== undefined ? { cronExpr: patch.cronExpr.trim() || undefined } : {}),
      ...(patch.intervalMs !== undefined
        ? { intervalMs: Number.isFinite(patch.intervalMs) ? Math.floor(patch.intervalMs) : undefined }
        : {}),
      ...(patch.runAt !== undefined ? { runAt: Number.isFinite(patch.runAt) ? Math.floor(patch.runAt) : undefined } : {}),
      ...(patch.prompt !== undefined ? { prompt: String(patch.prompt).trim() } : {}),
      ...(patch.targetAgentId !== undefined ? { targetAgentId: patch.targetAgentId.trim() || undefined } : {}),
      ...(patch.targetCwd !== undefined ? { targetCwd: patch.targetCwd.trim() || undefined } : {}),
      ...(nextWebhookToken ? { webhookToken: nextWebhookToken } : {}),
      webhookEnabled: nextWebhookEnabled,
      updatedAt: now
    }

    this.validateJobConfig(updated)
    updated.nextRunAt = this.computeNextRun(updated, now)
    this.jobs[idx] = updated
    this.save()
    return this.get(id)!
  }

  delete(id: string): { ok: boolean } {
    const before = this.jobs.length
    this.jobs = this.jobs.filter((j) => j.id !== id)
    if (this.jobs.length === before) return { ok: false }
    this.save()
    return { ok: true }
  }

  dueJobs(at = this.now()): ScheduleJob[] {
    return this.jobs
      .filter((j) => {
        if (!j.enabled || j.kind === 'webhook') return false
        if (this.runningJobIds.has(j.id)) return false
        if (typeof j.nextRunAt !== 'number') return false
        return j.nextRunAt <= at
      })
      .map((j) => ({ ...j }))
  }

  beginRun(
    id: string,
    trigger: 'schedule' | 'manual' | 'webhook',
    payload?: unknown
  ): { job: ScheduleJob; run: ScheduleRunRecord } {
    const job = this.jobs.find((j) => j.id === id)
    if (!job) throw new Error(`定时任务不存在：${id}`)
    const now = this.now()
    const runId = `run_${now.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const payloadPreview = previewPayload(payload)
    const run: ScheduleRunRecord = {
      runId,
      trigger,
      startedAt: now,
      status: 'running',
      ...(payloadPreview ? { payloadPreview } : {})
    }

    this.runningJobIds.add(id)
    job.lastRunAt = now
    job.lastStatus = 'running'
    job.lastError = undefined
    job.runCount += 1
    job.updatedAt = now
    job.recentRuns = [...(job.recentRuns ?? []), run].slice(-MAX_RECENT_RUNS)

    if (job.kind === 'once' && trigger === 'schedule') {
      job.enabled = false
      job.nextRunAt = undefined
    } else if (job.kind === 'once' && trigger === 'manual' && !job.enabled) {
      job.nextRunAt = undefined
    } else {
      try {
        job.nextRunAt = this.computeNextRun(job, now)
      } catch {
        job.nextRunAt = undefined
      }
    }

    this.save()
    return { job: this.get(id)!, run: { ...run } }
  }

  finishRun(id: string, runId: string, result: ScheduleExecutionResult): ScheduleJob | undefined {
    this.runningJobIds.delete(id)
    const job = this.jobs.find((j) => j.id === id)
    if (!job) return undefined
    const endedAt = this.now()
    job.lastStatus = result.status
    job.lastError = result.status === 'error' ? result.error || '执行失败' : undefined
    job.updatedAt = endedAt

    const runs = job.recentRuns ?? []
    const targetRun = runs.find((r) => r.runId === runId)
    if (targetRun) {
      targetRun.endedAt = endedAt
      targetRun.status = result.status
      if (result.status === 'error') {
        targetRun.error = result.error || '执行失败'
      }
    }

    if (job.kind === 'interval' && job.enabled) {
      try {
        job.nextRunAt = this.computeNextRun(job, endedAt)
      } catch {
        job.nextRunAt = undefined
      }
    }

    this.save()
    return this.get(id)
  }

  async executeTrigger(
    id: string,
    trigger: 'schedule' | 'manual' | 'webhook',
    runner: ScheduleRunner,
    payload?: unknown
  ): Promise<{ ok: boolean; run?: ScheduleRunRecord; error?: string }> {
    const { job, run } = this.beginRun(id, trigger, payload)
    try {
      const outcome = await runner(job, {
        runId: run.runId,
        trigger,
        payload,
        payloadPreview: run.payloadPreview
      })
      const finalStatus = outcome?.status ?? 'ok'
      const finalError = outcome?.error
      this.finishRun(id, run.runId, { status: finalStatus, error: finalError })
      const updated = this.get(id)
      const recorded = updated?.recentRuns?.find((r) => r.runId === run.runId) ?? {
        ...run,
        status: finalStatus,
        endedAt: this.now(),
        ...(finalError ? { error: finalError } : {})
      }
      return { ok: finalStatus === 'ok', run: recorded, ...(finalError ? { error: finalError } : {}) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.finishRun(id, run.runId, { status: 'error', error: msg })
      const updated = this.get(id)
      const recorded = updated?.recentRuns?.find((r) => r.runId === run.runId) ?? {
        ...run,
        status: 'error',
        error: msg,
        endedAt: this.now()
      }
      return { ok: false, run: recorded, error: msg }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 本地 Webhook HTTP 服务                                                     */
/* -------------------------------------------------------------------------- */

function readHttpBody(req: http.IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function extractRequestToken(req: http.IncomingMessage, url: URL): string {
  const auth = String(req.headers.authorization || '').trim()
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  const headerToken = String(req.headers['x-mir-token'] || '').trim()
  if (headerToken) return headerToken
  return String(url.searchParams.get('token') || '').trim()
}

function parseWebhookPayload(rawBody: string, contentType: string): unknown {
  const trimmed = rawBody.trim()
  if (!trimmed) return undefined
  if (contentType.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed
    }
  }
  return trimmed
}

export class ScheduleWebhookServer {
  private server: http.Server | null = null
  private port = 0
  private readonly preferredPort: number
  private readonly store: ScheduleStore
  private readonly onTriggerJob: (
    jobId: string,
    payload?: unknown
  ) => Promise<{ ok: boolean; runId?: string; dropped?: boolean; reason?: string; error?: string }>

  constructor(options: {
    store: ScheduleStore
    preferredPort?: number
    onTriggerJob: (
      jobId: string,
      payload?: unknown
    ) => Promise<{ ok: boolean; runId?: string; dropped?: boolean; reason?: string; error?: string }>
  }) {
    this.store = options.store
    this.preferredPort = options.preferredPort ?? DEFAULT_WEBHOOK_PORT
    this.onTriggerJob = options.onTriggerJob
  }

  info(): ScheduleWebhookInfo {
    const enabled = Boolean(this.server && this.port > 0)
    return {
      enabled,
      port: this.port,
      baseUrl: enabled ? `http://127.0.0.1:${this.port}` : ''
    }
  }

  async start(): Promise<ScheduleWebhookInfo> {
    if (this.server && this.port > 0) return this.info()

    const listenOn = (candidatePort: number): Promise<http.Server> =>
      new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          void this.handleRequest(req, res)
        })
        srv.once('error', (err) => {
          reject(err)
        })
        srv.listen(candidatePort, '127.0.0.1', () => {
          resolve(srv)
        })
      })

    let started: http.Server | null = null
    if (this.preferredPort > 0) {
      for (let offset = 0; offset < MAX_PORT_TRIES; offset += 1) {
        const candidate = this.preferredPort + offset
        try {
          started = await listenOn(candidate)
          break
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== 'EADDRINUSE' && code !== 'EACCES') {
            throw err
          }
        }
      }
    }

    if (!started) {
      started = await listenOn(0)
    }

    const addr = started.address()
    this.server = started
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return this.info()
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
      this.port = 0
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/hooks/health') {
        this.sendJson(res, 200, { ok: true, ...this.info(), timestamp: Date.now() })
        return
      }

      const match = /^\/hooks\/schedule\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'POST' && match) {
        const jobId = decodeURIComponent(match[1])
        const job = this.store.get(jobId)
        if (!job) {
          this.sendJson(res, 404, { ok: false, error: `Schedule job not found: ${jobId}` })
          return
        }
        if (job.webhookEnabled === false) {
          this.sendJson(res, 403, { ok: false, error: 'Webhook is disabled for this schedule job' })
          return
        }
        if (!job.webhookToken) {
          this.sendJson(res, 403, { ok: false, error: 'Webhook token is not configured for this job' })
          return
        }

        const provided = extractRequestToken(req, url)
        if (!safeTokenEqual(job.webhookToken, provided)) {
          this.sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid webhook token' })
          return
        }

        let payload: unknown
        try {
          const rawBody = await readHttpBody(req)
          payload = parseWebhookPayload(rawBody, String(req.headers['content-type'] || ''))
        } catch (err) {
          this.sendJson(res, 413, { ok: false, error: err instanceof Error ? err.message : String(err) })
          return
        }

        const result = await this.onTriggerJob(jobId, payload)
        this.sendJson(res, result.ok ? 200 : 500, {
          ok: result.ok,
          jobId,
          runId: result.runId,
          ...(result.dropped ? { dropped: true, reason: result.reason } : {}),
          ...(result.error ? { error: result.error } : {})
        })
        return
      }

      this.sendJson(res, 404, { ok: false, error: 'Not Found' })
    } catch (err) {
      this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }
}
