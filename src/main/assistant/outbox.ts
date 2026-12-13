/**
 * 持久化副作用投递队列（Outbox，参考 dsh-ria/lib/outbox.mjs）。
 *
 * 用于承载“任务状态已落盘，但需要异步/可靠送达”的副作用：
 * - assistant_wake（Worker 空闲/中断、依赖就绪、启动恢复唤醒 Mir 助手）
 * - remote_notice（向 QQ / Web 控制台同步派发/结果卡片）
 * - desktop_toast（桌面端右下角通知）
 */
import { createHash, randomUUID } from 'node:crypto'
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
import { dirname, join } from 'node:path'
import type { AssistantOutboxSummary } from '../../shared/assistantTasks'

export const OUTBOX_MAX_ATTEMPTS = 6
export const OUTBOX_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000, 900_000]
export const OUTBOX_RETENTION_MS = 24 * 60 * 60 * 1000
export const OUTBOX_MAX_ENTRIES = 500
export const OUTBOX_TICK_MS = 30_000

export type OutboxEntryStatus = 'pending' | 'failed' | 'delivered'

export type OutboxKind =
  | 'assistant_wake'
  | 'queue_wake'
  | 'queue_blocked'
  | 'watchdog_alert'
  | 'ingress_event'
  | 'remote_notice'
  | 'desktop_toast'

export interface OutboxEntry {
  id: string
  key: string
  kind: OutboxKind
  payload: Record<string, unknown>
  status: OutboxEntryStatus
  attempts: number
  due: number
  createdAt: number
  updatedAt: number
  deliveredAt?: number
  lastError?: string
}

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

function stableDigest(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (!v || typeof v !== 'object') return v
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const item = (v as Record<string, unknown>)[k]
      if (item !== undefined) out[k] = sort(item)
    }
    return out
  }
  const text = typeof value === 'string' ? value : JSON.stringify(sort(value))
  return createHash('sha256').update(text).digest('hex').slice(0, 20)
}

export class AssistantOutbox {
  private readonly file: string
  private readonly now: () => number
  private entries: OutboxEntry[] = []

  constructor(stateDir: string, now: () => number = Date.now) {
    this.file = join(stateDir, 'outbox.json')
    this.now = now
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readFileSync(this.file, 'utf8')
      if (!raw.trim()) return
      const parsed = JSON.parse(raw) as { entries?: unknown[] }
      if (Array.isArray(parsed?.entries)) {
        this.entries = parsed.entries.filter(
          (e): e is OutboxEntry =>
            Boolean(e && typeof e === 'object' && typeof (e as OutboxEntry).id === 'string')
        )
      }
    } catch {
      // ignore corrupt file
    }
  }

  private save(): void {
    atomicWrite(this.file, JSON.stringify({ version: 1, entries: this.entries }, null, 2) + '\n')
  }

  all(): OutboxEntry[] {
    return this.entries.slice()
  }

  enqueue(input: {
    kind: OutboxKind
    dedupeKey?: unknown
    payload: Record<string, unknown>
    dueAt?: number
  }): { entry: OutboxEntry; created: boolean } {
    const key = `${input.kind}:${stableDigest(input.dedupeKey === undefined ? input.payload : input.dedupeKey)}`
    const existing = this.entries.find((e) => e.key === key && e.status !== 'failed')
    if (existing) return { entry: existing, created: false }

    const at = this.now()
    const entry: OutboxEntry = {
      id: `out_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      key,
      kind: input.kind,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      due: typeof input.dueAt === 'number' && Number.isFinite(input.dueAt) ? input.dueAt : at,
      createdAt: at,
      updatedAt: at
    }
    this.entries.push(entry)
    this.prune(at, false)
    this.save()
    return { entry, created: true }
  }

  due(at = this.now()): OutboxEntry[] {
    return this.entries
      .filter((e) => e.status === 'pending' && e.due <= at)
      .sort((a, b) => a.due - b.due || a.createdAt - b.createdAt)
  }

  removeWhere(predicate: (entry: OutboxEntry) => boolean): number {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => !predicate(e))
    const removed = before - this.entries.length
    if (removed > 0) this.save()
    return removed
  }

  markDelivered(id: string, at = this.now()): void {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return
    entry.status = 'delivered'
    entry.deliveredAt = at
    entry.updatedAt = at
    delete entry.lastError
    this.save()
  }

  markDeliveredBatch(ids: readonly string[], at = this.now()): void {
    if (!ids.length) return
    const idSet = new Set(ids)
    let changed = false
    for (const entry of this.entries) {
      if (!idSet.has(entry.id)) continue
      entry.status = 'delivered'
      entry.deliveredAt = at
      entry.updatedAt = at
      delete entry.lastError
      changed = true
    }
    if (changed) this.save()
  }

  defer(id: string, delayMs = 2000, at = this.now()): void {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry || entry.status !== 'pending') return
    entry.due = at + Math.max(500, delayMs)
    entry.updatedAt = at
    this.save()
  }

  deferBatch(ids: readonly string[], delayMs = 2000, at = this.now()): void {
    if (!ids.length) return
    const idSet = new Set(ids)
    const nextDue = at + Math.max(500, delayMs)
    let changed = false
    for (const entry of this.entries) {
      if (!idSet.has(entry.id) || entry.status !== 'pending') continue
      entry.due = nextDue
      entry.updatedAt = at
      changed = true
    }
    if (changed) this.save()
  }

  markFailed(id: string, error: unknown, at = this.now()): void {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return
    this.applyFailure(entry, error, at)
    this.save()
  }

  markFailedBatch(ids: readonly string[], error: unknown, at = this.now()): void {
    if (!ids.length) return
    const idSet = new Set(ids)
    let changed = false
    for (const entry of this.entries) {
      if (!idSet.has(entry.id)) continue
      this.applyFailure(entry, error, at)
      changed = true
    }
    if (changed) this.save()
  }

  private applyFailure(entry: OutboxEntry, error: unknown, at: number): void {
    const msg = error instanceof Error ? error.message : String(error)
    entry.attempts += 1
    entry.lastError = msg.slice(0, 400)
    entry.updatedAt = at
    if (entry.attempts >= OUTBOX_MAX_ATTEMPTS) {
      entry.status = 'failed'
      entry.due = at
    } else {
      const delay = OUTBOX_RETRY_DELAYS_MS[Math.min(entry.attempts - 1, OUTBOX_RETRY_DELAYS_MS.length - 1)]
      entry.status = 'pending'
      entry.due = at + delay
    }
  }

  prune(at = this.now(), saveAfter = true): void {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => {
      if (e.status !== 'delivered') return true
      return at - (e.deliveredAt ?? e.updatedAt) <= OUTBOX_RETENTION_MS
    })
    if (this.entries.length > OUTBOX_MAX_ENTRIES) {
      const removable = this.entries
        .filter((e) => e.status === 'delivered')
        .sort((a, b) => (a.deliveredAt ?? a.updatedAt) - (b.deliveredAt ?? b.updatedAt))
      while (this.entries.length > OUTBOX_MAX_ENTRIES && removable.length) {
        const victim = removable.shift()!
        const idx = this.entries.indexOf(victim)
        if (idx >= 0) this.entries.splice(idx, 1)
      }
    }
    if (saveAfter && this.entries.length !== before) this.save()
  }

  summary(): AssistantOutboxSummary {
    let pending = 0
    let failed = 0
    let delivered = 0
    for (const e of this.entries) {
      if (e.status === 'pending') pending += 1
      else if (e.status === 'failed') failed += 1
      else if (e.status === 'delivered') delivered += 1
    }
    return { pending, failed, delivered, total: this.entries.length }
  }
}
