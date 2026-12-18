/**
 * Mir 助手持久化任务账本与状态机（参考 dsh-ria/lib/tickets.mjs & RiaStore）。
 *
 * 特点：
 * - 6 状态机 + 严格转移表 + 不变量校验
 * - DAG 依赖（最多 8 个上游，三色 DFS 检环，readyAt + queueToken 防重派发）
 * - Checklist 关闭门禁（未勾完必须传 waiver 才可置 done/cancelled）
 * - 热存 JSON + 终态 JSONL 自动归档（原子写）
 */
import { randomUUID } from 'node:crypto'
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
import type {
  AssistantAttention,
  AssistantChecklistItem,
  AssistantDependencyAlert,
  AssistantTask,
  AssistantTaskFailure,
  AssistantTaskKind,
  AssistantTaskRefs,
  AssistantTaskResolution,
  AssistantTaskRollup,
  AssistantTaskRollupSession,
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantTaskTurnSummary,
  AssistantTaskView,
  AssistantWaitingOn
} from '../../shared/assistantTasks'

import { sortTaskSteps } from '../../shared/assistantTasks'
export const TASK_STATUSES: readonly AssistantTaskStatus[] = [
  'open',
  'working',
  'blocked',
  'paused',
  'done',
  'failed',
  'cancelled'
]
export const TASK_STAGES: readonly AssistantTaskStage[] = ['research', 'design', 'implement', 'verify', 'release']
export const TASK_KINDS: readonly AssistantTaskKind[] = ['requirement', 'step']
export const TERMINAL_STATUSES: readonly AssistantTaskStatus[] = ['done', 'failed', 'cancelled']
export const ACTIVE_STATUSES: readonly AssistantTaskStatus[] = ['open', 'working', 'blocked', 'paused']

export const MAX_DEPENDENCIES = 8
export const CHECKLIST_MAX_ITEMS = 50
export const CHECKLIST_TEXT_LIMIT = 200
// 恢复次数上限单一来源在 recovery.ts（分类器与重启恢复共用同一常量）
export { RECOVERY_MAX_ATTEMPTS as MAX_RECOVERY_ATTEMPTS } from './recovery'

const TASK_ARCHIVE_WINDOW_MS = 24 * 60 * 60 * 1000
const TASK_ARCHIVE_KEEP = 50

export const TASK_TRANSITIONS: Record<AssistantTaskStatus, readonly AssistantTaskStatus[]> = {
  open: ['open', 'working', 'blocked', 'paused', 'cancelled', 'done', 'failed'],
  working: ['open', 'working', 'done', 'failed', 'blocked', 'paused', 'cancelled'],
  blocked: ['open', 'paused', 'cancelled', 'done', 'failed'],
  paused: ['open', 'working', 'paused', 'cancelled', 'done', 'failed'],
  done: ['open'],
  failed: ['open'],
  cancelled: ['open']
}

export const WAITING_ON_BY_STATUS: Record<AssistantTaskStatus, AssistantWaitingOn> = {
  open: 'assistant',
  working: 'worker',
  blocked: 'user',
  paused: 'user',
  done: 'none',
  failed: 'none',
  cancelled: 'none'
}

export class TaskStoreError extends Error {
  readonly code: string
  readonly extra: Record<string, unknown>

  constructor(code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'TaskStoreError'
    this.code = code
    this.extra = extra
  }
}

export function isTerminalStatus(status: AssistantTaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

export function canTransitionTask(from: AssistantTaskStatus, to: AssistantTaskStatus): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function clipText(v: string, max: number): string {
  const chars = [...v]
  return chars.length > max ? chars.slice(0, max).join('') : v
}

function extractWorktreePath(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.trim()
  if (!trimmed) return null
  const normalized = trimmed.replace(/\\/g, '/')
  if (/^\/tmp\/mir-wt-/.test(normalized) || /\/\.git\/worktrees\//.test(normalized)) {
    return trimmed
  }
  return null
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

function appendJsonl(file: string, records: unknown[]): void {
  if (records.length === 0) return
  mkdirSync(dirname(file), { recursive: true })
  const fd = openSync(file, 'a', 0o600)
  try {
    writeSync(fd, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/* -------------------------------------------------------------------------- */
/* Checklist                                                                  */
/* -------------------------------------------------------------------------- */

export function normalizeChecklist(raw: unknown): AssistantChecklistItem[] {
  const items: AssistantChecklistItem[] = []
  const seen = new Set<string>()
  for (const entry of Array.isArray(raw) ? raw : []) {
    let text = ''
    let done = false
    if (typeof entry === 'string') {
      text = asString(entry)
    } else if (entry && typeof entry === 'object') {
      text = asString((entry as { text?: unknown }).text)
      done = (entry as { done?: unknown }).done === true
    }
    if (!text || [...text].length > CHECKLIST_TEXT_LIMIT || seen.has(text)) continue
    seen.add(text)
    items.push({ text, done })
    if (items.length >= CHECKLIST_MAX_ITEMS) break
  }
  return items
}

export function parseChecklistInput(raw: unknown): Array<AssistantChecklistItem & { explicitDone: boolean }> {
  if (!Array.isArray(raw)) throw new TaskStoreError('checklist_invalid', 'checklist 必须是数组')
  if (raw.length > CHECKLIST_MAX_ITEMS) {
    throw new TaskStoreError('checklist_invalid', `checklist 最多支持 ${CHECKLIST_MAX_ITEMS} 项`)
  }
  const items: Array<AssistantChecklistItem & { explicitDone: boolean }> = []
  const seen = new Set<string>()
  for (const entry of raw) {
    let text = ''
    let done = false
    let explicitDone = false
    if (typeof entry === 'string') {
      text = asString(entry)
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as { text?: unknown; done?: unknown }
      text = asString(obj.text)
      if (obj.done !== undefined && typeof obj.done !== 'boolean') {
        throw new TaskStoreError('checklist_invalid', 'checklist 条目的 done 必须是布尔值')
      }
      done = obj.done === true
      explicitDone = typeof obj.done === 'boolean'
    } else {
      throw new TaskStoreError('checklist_invalid', 'checklist 条目必须是字符串或 { text, done }')
    }
    if (!text) throw new TaskStoreError('checklist_invalid', 'checklist 条目文本不能为空')
    if ([...text].length > CHECKLIST_TEXT_LIMIT) {
      throw new TaskStoreError('checklist_invalid', `checklist 单条不能超过 ${CHECKLIST_TEXT_LIMIT} 字符`)
    }
    if (seen.has(text)) throw new TaskStoreError('checklist_invalid', `checklist 条目重复：${text}`)
    seen.add(text)
    items.push({ text, done, explicitDone })
  }
  return items
}

export function applyChecklistUpdate(
  current: AssistantChecklistItem[],
  incoming: unknown,
  options: { replaceAll?: boolean; drop?: number[] } = {}
): AssistantChecklistItem[] {
  const existing = normalizeChecklist(current)
  const nextItems = incoming !== undefined ? parseChecklistInput(incoming) : []
  if (options.replaceAll && options.drop !== undefined) {
    throw new TaskStoreError('checklist_invalid', 'replaceAll 与 drop 不能同时使用')
  }
  if (options.replaceAll) {
    if (incoming === undefined) throw new TaskStoreError('checklist_invalid', 'replaceAll 需要同时传 checklist')
    return nextItems.map((item) => {
      const old = existing.find((e) => e.text === item.text)
      return { text: item.text, done: item.explicitDone ? item.done : Boolean(old?.done) }
    })
  }
  const dropped = new Set<number>()
  if (options.drop !== undefined) {
    if (!Array.isArray(options.drop)) throw new TaskStoreError('checklist_invalid', 'drop 必须是索引数组')
    for (const idx of options.drop) {
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= existing.length) {
        throw new TaskStoreError('checklist_index', `checklist 索引越界：${String(idx)}`)
      }
      dropped.add(idx)
    }
  }
  const next = existing.filter((_, i) => !dropped.has(i)).map((i) => ({ ...i }))
  for (const item of nextItems) {
    const old = next.find((e) => e.text === item.text)
    if (old) {
      if (item.explicitDone) old.done = item.done
    } else {
      next.push({ text: item.text, done: item.done })
    }
  }
  if (next.length > CHECKLIST_MAX_ITEMS) {
    throw new TaskStoreError('checklist_invalid', `checklist 最多支持 ${CHECKLIST_MAX_ITEMS} 项`)
  }
  return next
}

export function checklistProgressText(checklist: AssistantChecklistItem[]): string {
  const items = normalizeChecklist(checklist)
  if (!items.length) return ''
  const done = items.filter((i) => i.done).length
  return `${done}/${items.length}`
}

export function checklistPendingSummary(checklist: AssistantChecklistItem[], limit = 5) {
  const items = normalizeChecklist(checklist)
  const pending = items.filter((i) => !i.done)
  return {
    total: items.length,
    done: items.length - pending.length,
    pendingCount: pending.length,
    pending: pending.slice(0, limit).map((i) => i.text)
  }
}

export function checklistCloseCheck(
  task: Pick<AssistantTask, 'taskId' | 'checklist'>,
  to: AssistantTaskStatus,
  waiver?: string
): { ok: true; waiver?: string; checklistPending?: { total: number; done: number; pending: string[] } } {
  if (to !== 'done' && to !== 'cancelled') return { ok: true }
  const summary = checklistPendingSummary(task.checklist)
  if (summary.pendingCount === 0) return { ok: true }
  const cleanWaiver = asString(waiver)
  if (!cleanWaiver) {
    throw new TaskStoreError(
      'checklist_pending',
      `任务 ${task.taskId} 还有 ${summary.pendingCount}/${summary.total} 项 checklist 未完成：${summary.pending.join('、')}${
        summary.pendingCount > summary.pending.length ? '…' : ''
      }。请先勾选完成，或传 waiver 参数说明豁免原因。`,
      { checklistPending: summary }
    )
  }
  return {
    ok: true,
    waiver: cleanWaiver,
    checklistPending: {
      total: summary.total,
      done: summary.done,
      pending: summary.pending
    }
  }
}

/* -------------------------------------------------------------------------- */
/* TaskStore                                                                  */
/* -------------------------------------------------------------------------- */

function normalizeStage(raw: unknown): AssistantTaskStage {
  return typeof raw === 'string' && TASK_STAGES.includes(raw as AssistantTaskStage)
    ? (raw as AssistantTaskStage)
    : 'implement'
}

function normalizeKind(raw: unknown): AssistantTaskKind | undefined {
  return typeof raw === 'string' && TASK_KINDS.includes(raw as AssistantTaskKind)
    ? (raw as AssistantTaskKind)
    : undefined
}

function normalizeRelatedTaskIds(raw: unknown, selfTaskId?: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const val = asString(item)
    if (!val || val === selfTaskId || seen.has(val)) continue
    seen.add(val)
    out.push(clipText(val, 120))
    if (out.length >= 32) break
  }
  return out
}

function normalizeTargetFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const val = asString(item)
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(clipText(val, 240))
    if (out.length >= 60) break
  }
  return out
}

export interface CreateTaskInput {
  goal: string
  acceptance?: string
  kind?: AssistantTaskKind
  stage?: AssistantTaskStage
  parentTaskId?: string | null
  relatedTaskIds?: string[]
  targetFiles?: string[]
  executorAgentId?: string
  executorSessionId?: string | null
  executorCwd?: string | null
  dependsOn?: string[]
  checklist?: unknown
}

export interface TransitionTaskOptions {
  actor?: 'assistant' | 'system' | 'user'
  reason?: string
  waitingOn?: AssistantWaitingOn
  blockedReason?: string
  attention?: AssistantAttention | null
  executorAgentId?: string
  executorSessionId?: string | null
  executorCwd?: string | null
  attempt?: Partial<AssistantTask['attempt']>
  lastTurn?: AssistantTaskTurnSummary | null
  resolution?: AssistantTaskResolution | null
  failure?: AssistantTaskFailure | null
  waiver?: string
  checklist?: AssistantChecklistItem[]
  expectedRevision?: number
}

export interface QueueEvent {
  kind: 'ready' | 'blocked' | 'invalidate'
  taskId: string
  readyAt?: number | null
  alerts?: AssistantDependencyAlert[]
}

export class TaskStore {
  private readonly stateDir: string
  private readonly file: string
  private readonly logFile: string
  private tasks: AssistantTask[] = []
  private archivedCache: AssistantTask[] | null = null

  onCommitted?: () => void
  onQueueEvent?: (event: QueueEvent) => void
  /** 任务进入终态（done / failed / cancelled）时的回调（用于任务链托管回收网页标签） */
  onTaskTerminal?: (taskId: string) => void

  constructor(stateDir: string) {
    this.stateDir = stateDir
    this.file = join(stateDir, 'tasks.json')
    this.logFile = join(stateDir, 'tasks.log.jsonl')
    this.load()
  }

  private load(): void {
    mkdirSync(this.stateDir, { recursive: true })
    if (!existsSync(this.file)) return
    try {
      const raw = readFileSync(this.file, 'utf8')
      if (!raw.trim()) return
      const parsed = JSON.parse(raw) as { tasks?: unknown[] }
      if (Array.isArray(parsed?.tasks)) {
        this.tasks = parsed.tasks
          .map((t) => this.normalizeTask(t))
          .filter((t): t is AssistantTask => t !== null)
      }
    } catch {
      // 保留损坏文件供排查，不阻塞应用启动
    }
  }

  private normalizeTask(raw: unknown): AssistantTask | null {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    const taskId = asString(obj.taskId)
    if (!taskId) return null
    const status = TASK_STATUSES.includes(obj.status as AssistantTaskStatus)
      ? (obj.status as AssistantTaskStatus)
      : 'open'
    const now = Date.now()
    const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : now
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt
    const kind = normalizeKind(obj.kind)
    const relatedTaskIds = normalizeRelatedTaskIds(obj.relatedTaskIds, taskId)
    return {
      taskId,
      goal: asString(obj.goal) || '(未填写目标)',
      acceptance: typeof obj.acceptance === 'string' ? obj.acceptance : '',
      ...(kind ? { kind } : {}),
      stage: normalizeStage(obj.stage),
      parentTaskId: typeof obj.parentTaskId === 'string' && obj.parentTaskId.trim() ? obj.parentTaskId.trim() : null,
      ...(relatedTaskIds && relatedTaskIds.length > 0 ? { relatedTaskIds } : {}),
      targetFiles: normalizeTargetFiles(obj.targetFiles),
      status,
      waitingOn: (obj.waitingOn as AssistantWaitingOn) || WAITING_ON_BY_STATUS[status],
      executorAgentId: asString(obj.executorAgentId) || 'mir-harness',
      executorSessionId: typeof obj.executorSessionId === 'string' && obj.executorSessionId ? obj.executorSessionId : null,
      executorCwd: typeof obj.executorCwd === 'string' && obj.executorCwd ? obj.executorCwd : null,
      dependsOn: Array.isArray(obj.dependsOn)
        ? [...new Set(obj.dependsOn.map(asString).filter(Boolean))]
        : [],
      dependencyAlerts: Array.isArray(obj.dependencyAlerts)
        ? (obj.dependencyAlerts as AssistantDependencyAlert[])
        : [],
      readyAt: typeof obj.readyAt === 'number' && Number.isFinite(obj.readyAt) ? obj.readyAt : null,
      readyNotifiedAt:
        typeof obj.readyNotifiedAt === 'number' && Number.isFinite(obj.readyNotifiedAt)
          ? obj.readyNotifiedAt
          : null,
      checklist: normalizeChecklist(obj.checklist),
      blockedReason: typeof obj.blockedReason === 'string' ? obj.blockedReason : '',
      attention: obj.attention && typeof obj.attention === 'object' ? (obj.attention as AssistantAttention) : null,
      attempt:
        obj.attempt && typeof obj.attempt === 'object'
          ? {
              count: Number((obj.attempt as AssistantTask['attempt']).count) || 0,
              lastRequestId: (obj.attempt as AssistantTask['attempt']).lastRequestId ?? null,
              startedAt: (obj.attempt as AssistantTask['attempt']).startedAt ?? null,
              confirmedAt: (obj.attempt as AssistantTask['attempt']).confirmedAt ?? null
            }
          : { count: 0, lastRequestId: null, startedAt: null, confirmedAt: null },
      lastTurn: obj.lastTurn && typeof obj.lastTurn === 'object' ? (obj.lastTurn as AssistantTaskTurnSummary) : null,
      resolution:
        obj.resolution && typeof obj.resolution === 'object' ? (obj.resolution as AssistantTaskResolution) : null,
      failure: obj.failure && typeof obj.failure === 'object' ? (obj.failure as AssistantTaskFailure) : null,
      recoveryCount: Number.isSafeInteger(obj.recoveryCount) ? Number(obj.recoveryCount) : 0,
      revision: Number.isSafeInteger(obj.revision) && Number(obj.revision) > 0 ? Number(obj.revision) : 1,
      history: Array.isArray(obj.history) ? (obj.history as AssistantTask['history']) : [],
      createdAt,
      updatedAt,
      closedAt:
        typeof obj.closedAt === 'number' && Number.isFinite(obj.closedAt)
          ? obj.closedAt
          : isTerminalStatus(status)
            ? updatedAt
            : null
    }
  }

  private save(): void {
    atomicWrite(this.file, JSON.stringify({ version: 1, tasks: this.tasks }, null, 2) + '\n')
    try {
      this.onCommitted?.()
    } catch {
      // ignore listener errors
    }
  }

  allTasks(): AssistantTask[] {
    return this.tasks.map((t) => ({ ...t }))
  }

  activeTasks(): AssistantTask[] {
    return this.tasks.filter((t) => ACTIVE_STATUSES.includes(t.status))
  }

  getTask(taskId: string): AssistantTask | undefined {
    return this.tasks.find((t) => t.taskId === taskId)
  }

  findKnownTask(taskId: string): (AssistantTask & { archived?: boolean }) | undefined {
    const hot = this.getTask(taskId)
    if (hot) return hot
    const archived = this.archivedTasks().find((t) => t.taskId === taskId)
    return archived ? { ...archived, archived: true } : undefined
  }

  archivedTasks(limit?: number): AssistantTask[] {
    if (!this.archivedCache) {
      if (!existsSync(this.logFile)) {
        this.archivedCache = []
      } else {
        const list: AssistantTask[] = []
        const seen = new Set<string>()
        try {
          const lines = readFileSync(this.logFile, 'utf8').split('\n')
          for (const line of lines) {
            if (!line.trim()) continue
            try {
              const parsed = this.normalizeTask(JSON.parse(line))
              if (parsed && !seen.has(parsed.taskId)) {
                seen.add(parsed.taskId)
                list.push(parsed)
              }
            } catch {
              // skip corrupt line
            }
          }
        } catch {
          // ignore
        }
        this.archivedCache = list.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
      }
    }
    const hotIds = new Set(this.tasks.map((t) => t.taskId))
    const filtered = this.archivedCache.filter((t) => !hotIds.has(t.taskId))
    return typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
      ? filtered.slice(0, limit)
      : filtered
  }

  archivedCount(): number {
    return this.archivedTasks().length
  }

  /* ---------------------------------------------------------------------- */
  /* DAG 依赖评估与校验                                                      */
  /* ---------------------------------------------------------------------- */

  validateDependencies(taskId: string | null, raw: unknown): string[] {
    if (!Array.isArray(raw)) throw new TaskStoreError('dependency_invalid', 'dependsOn 必须是 taskId 数组')
    const list = raw.map(asString)
    if (list.some((id) => !id)) throw new TaskStoreError('dependency_invalid', 'dependsOn 不能包含空 ID')
    if (new Set(list).size !== list.length) throw new TaskStoreError('dependency_duplicate', 'dependsOn 存在重复项')
    if (list.length > MAX_DEPENDENCIES) {
      throw new TaskStoreError('dependency_limit', `最多依赖 ${MAX_DEPENDENCIES} 个上游任务`)
    }
    if (taskId && list.includes(taskId)) {
      throw new TaskStoreError('dependency_self', '任务不能依赖自己')
    }
    for (const id of list) {
      if (!this.findKnownTask(id)) {
        throw new TaskStoreError('dependency_missing', `上游依赖任务不存在：${id}`)
      }
    }

    // 三色 DFS 检环
    const visiting = new Set<string>()
    const done = new Set<string>()
    const walk = (id: string): void => {
      if (taskId && id === taskId) {
        throw new TaskStoreError('dependency_cycle', `依赖关系在 ${taskId} 处形成环`)
      }
      if (done.has(id)) return
      if (visiting.has(id)) throw new TaskStoreError('dependency_cycle', `依赖关系在 ${id} 处形成环`)
      visiting.add(id)
      const target = this.findKnownTask(id)
      for (const next of target?.dependsOn ?? []) walk(next)
      visiting.delete(id)
      done.add(id)
    }
    for (const id of list) walk(id)
    return list
  }

  assessDependencies(task: AssistantTask) {
    const items = task.dependsOn.map((id) => {
      const target = this.findKnownTask(id)
      return target
        ? { taskId: id, goal: target.goal, status: target.status }
        : { taskId: id, goal: '', status: 'missing' as const }
    })
    const alerts: AssistantDependencyAlert[] = items
      .filter((i) => i.status === 'failed' || i.status === 'cancelled')
      .map((i) => ({
        ticketId: i.taskId,
        status: i.status as 'failed' | 'cancelled',
        code: `dependency_${i.status}`,
        at: Date.now()
      }))
    return {
      items,
      alerts,
      ready: items.length > 0 && items.every((i) => i.status === 'done')
    }
  }

  private applyDependencyGate(task: AssistantTask, at = Date.now()): boolean {
    if (task.status !== 'open') {
      task.dependencyAlerts = []
      return false
    }
    const before = JSON.stringify([task.waitingOn, task.readyAt, task.dependencyAlerts])
    if (task.dependsOn.length === 0) {
      task.waitingOn = 'assistant'
      task.dependencyAlerts = []
      task.readyAt = null
      task.readyNotifiedAt = null
    } else {
      const assessment = this.assessDependencies(task)
      if (assessment.ready) {
        task.waitingOn = 'assistant'
        task.dependencyAlerts = []
        if (!Number.isFinite(task.readyAt)) task.readyAt = at
      } else {
        task.waitingOn = 'dependency'
        task.readyAt = null
        task.readyNotifiedAt = null
        task.dependencyAlerts = assessment.alerts
      }
    }
    return before !== JSON.stringify([task.waitingOn, task.readyAt, task.dependencyAlerts])
  }

  queueTokenFor(task: AssistantTask): string | null {
    if (!task.dependsOn.length) return null
    if (task.status !== 'open' || task.waitingOn !== 'assistant' || !Number.isFinite(task.readyAt)) return null
    return `${task.taskId}:${task.readyAt}:${task.revision}`
  }

  queueInfo(task: AssistantTask): Pick<AssistantTaskView, 'queueState' | 'queueText' | 'queueToken'> {
    if (task.status === 'working') {
      return { queueState: 'dispatched', queueText: '已派发，等待 Worker 执行', queueToken: null }
    }
    if (task.status === 'blocked') {
      return {
        queueState: 'blocked',
        queueText: `已阻塞：${task.blockedReason || '等待处理'}`,
        queueToken: null
      }
    }
    if (task.status !== 'open') {
      return { queueState: 'none', queueText: '', queueToken: null }
    }
    if (task.dependencyAlerts.length > 0) {
      const names = task.dependencyAlerts.map((a) => `${a.ticketId}(${a.status})`).join('、')
      return {
        queueState: 'dependency_alert',
        queueText: `上游依赖异常：${names}`,
        queueToken: null
      }
    }
    if (task.waitingOn === 'dependency') {
      const pending = task.dependsOn
        .map((id) => this.findKnownTask(id))
        .filter((t) => !t || t.status !== 'done')
        .map((t) => t?.goal || t?.taskId || '上游任务')
      return {
        queueState: 'waiting_dependency',
        queueText: `排队中：等待 ${pending.join('、')}`,
        queueToken: null
      }
    }
    return {
      queueState: 'ready',
      queueText: task.dependsOn.length ? '依赖已就绪，可派发' : '可派发',
      queueToken: this.queueTokenFor(task)
    }
  }

  private allKnownTasksIndex(): AssistantTask[] {
    const map = new Map<string, AssistantTask>()
    for (const t of this.tasks) map.set(t.taskId, t)
    for (const t of this.archivedTasks()) {
      if (!map.has(t.taskId)) map.set(t.taskId, t)
    }
    return [...map.values()]
  }

  private touchParentUpdatedAt(parentTaskId: string | null | undefined, at: number): void {
    if (!parentTaskId) return
    const parent = this.getTask(parentTaskId)
    if (!parent) return
    if (at > parent.updatedAt) {
      parent.updatedAt = at
    }
  }

  reconcileParentRequirement(parentTaskId: string | null | undefined, at = Date.now()): void {
    if (!parentTaskId) return
    const parent = this.getTask(parentTaskId)
    if (!parent || isTerminalStatus(parent.status)) return

    // 统计所有 parentTaskId === parent.taskId 的子任务（优先热存，若热存无则检查全部已知含冷存）
    const activeChildren = this.tasks.filter((t) => t.parentTaskId === parent.taskId)
    const children =
      activeChildren.length > 0
        ? activeChildren
        : this.allKnownTasksIndex().filter((t) => t.parentTaskId === parent.taskId)

    const isOrchestratorParent =
      parent.kind === 'requirement' || (!parent.executorSessionId && children.length > 0)
    if (!isOrchestratorParent || children.length === 0) return

    const workingChildren = children.filter((c) => c.status === 'working')
    const blockedChildren = children.filter((c) => c.status === 'blocked')
    const pausedChildren = children.filter((c) => c.status === 'paused')
    const allTerminal = children.every((c) => isTerminalStatus(c.status))

    let targetStatus: AssistantTaskStatus | null = null
    let targetWaitingOn: AssistantWaitingOn | null = null
    let targetReason = ''
    let targetBlockedReason = ''

    if (workingChildren.length > 0) {
      targetStatus = 'working'
      targetWaitingOn = 'worker'
      targetReason = '子步骤已派发执行'
    } else if (blockedChildren.length > 0) {
      targetStatus = 'blocked'
      targetWaitingOn = blockedChildren[0].waitingOn || 'user'
      targetBlockedReason = '存在阻塞中的子步骤'
      targetReason = targetBlockedReason
    } else if (pausedChildren.length > 0) {
      targetStatus = 'paused'
      targetWaitingOn = 'user'
      targetReason = '存在已暂停的子步骤'
    } else if (allTerminal) {
      targetStatus = 'open'
      targetWaitingOn = 'assistant'
      targetReason = '子步骤已收口，等待验收与汇总'
    }

    if (!targetStatus || !targetWaitingOn) return
    // 幂等防刷屏：仅当目标 status 或 waitingOn 与当前值不同时才流转
    if (parent.status === targetStatus && parent.waitingOn === targetWaitingOn) return

    if (targetStatus === 'working') {
      if (parent.status === 'blocked' || parent.status === 'paused') {
        this.transitionTask(parent.taskId, 'open', {
          actor: 'system',
          waitingOn: 'assistant',
          reason: parent.status === 'paused' ? '子步骤已恢复执行' : '子步骤阻塞已解除，恢复推进'
        })
      }
      if (this.getTask(parent.taskId)?.status === 'open') {
        this.transitionTask(parent.taskId, 'working', {
          actor: 'system',
          waitingOn: 'worker',
          reason: targetReason
        })
      } else {
        const cur = this.getTask(parent.taskId)
        if (cur && cur.status === 'working' && cur.waitingOn !== 'worker') {
          cur.waitingOn = 'worker'
          cur.revision += 1
          cur.updatedAt = at
          this.save()
        }
      }
      return
    }

    if (targetStatus === 'blocked') {
      if (parent.status === 'blocked') {
        parent.waitingOn = targetWaitingOn
        parent.blockedReason = targetBlockedReason
        parent.revision += 1
        parent.updatedAt = at
        this.save()
      } else {
        this.transitionTask(parent.taskId, 'blocked', {
          actor: 'system',
          waitingOn: targetWaitingOn,
          blockedReason: targetBlockedReason,
          reason: targetReason
        })
      }
      return
    }

    if (targetStatus === 'paused') {
      if (parent.status === 'paused') {
        if (parent.waitingOn !== 'user') {
          parent.waitingOn = 'user'
          parent.revision += 1
          parent.updatedAt = at
          this.save()
        }
      } else {
        this.transitionTask(parent.taskId, 'paused', {
          actor: 'system',
          waitingOn: 'user',
          reason: targetReason
        })
      }
      return
    }

    // targetStatus === 'open' (allTerminal)
    if (parent.status === 'working' || parent.status === 'blocked' || parent.status === 'paused') {
      this.transitionTask(parent.taskId, 'open', {
        actor: 'system',
        waitingOn: 'assistant',
        reason: targetReason
      })
    } else if (parent.status === 'open' && parent.waitingOn !== 'assistant') {
      parent.waitingOn = 'assistant'
      parent.revision += 1
      parent.updatedAt = at
      this.save()
    }
  }

  buildRefs(task: AssistantTask, knownTasks?: readonly AssistantTask[]): AssistantTaskRefs {
    const pool = knownTasks ?? this.tasks
    const childTaskIds: string[] = []
    const dependents: string[] = []
    for (const item of pool) {
      if (item.parentTaskId === task.taskId) {
        childTaskIds.push(item.taskId)
      }
      if (item.dependsOn.includes(task.taskId)) {
        dependents.push(item.taskId)
      }
    }
    const blockedBy = task.dependsOn.filter((depId) => {
      const target = this.findKnownTask(depId)
      return !target || target.status !== 'done'
    })
    return {
      parentTaskId: task.parentTaskId ?? null,
      childTaskIds,
      dependsOn: [...task.dependsOn],
      blockedBy,
      dependents,
      executorSessionId: task.executorSessionId ?? null,
      worktreePath: extractWorktreePath(task.executorCwd)
    }
  }

  buildRollup(task: AssistantTask, knownTasks?: readonly AssistantTask[]): AssistantTaskRollup | undefined {
    const pool = knownTasks ?? this.allKnownTasksIndex()
    const children = pool.filter((item) => item.parentTaskId === task.taskId)
    if (children.length === 0 && task.kind !== 'requirement') {
      return undefined
    }

    let openCount = 0
    let workingCount = 0
    let blockedCount = 0
    let pausedCount = 0
    let doneCount = 0
    let failedCount = 0
    let cancelledCount = 0

    const stageBuckets = new Map<
      AssistantTaskStage,
      { stage: AssistantTaskStage; total: number; working: number; blocked: number; done: number }
    >()
    for (const st of TASK_STAGES) {
      stageBuckets.set(st, { stage: st, total: 0, working: 0, blocked: 0, done: 0 })
    }

    const activeSessionChildren: AssistantTask[] = []
    for (const child of children) {
      switch (child.status) {
        case 'open':
          openCount += 1
          break
        case 'working':
          workingCount += 1
          break
        case 'blocked':
          blockedCount += 1
          break
        case 'paused':
          pausedCount += 1
          break
        case 'done':
          doneCount += 1
          break
        case 'failed':
          failedCount += 1
          break
        case 'cancelled':
          cancelledCount += 1
          break
      }

      const stage = normalizeStage(child.stage)
      const bucket = stageBuckets.get(stage)!
      bucket.total += 1
      if (child.status === 'working') bucket.working += 1
      else if (child.status === 'blocked') bucket.blocked += 1
      else if (child.status === 'done') bucket.done += 1

      if (child.executorSessionId || child.kind === 'step' || Boolean(child.parentTaskId)) {
        activeSessionChildren.push(child)
      }
    }

    // 排序口径唯一实现见 shared/assistantTasks.ts 的 compareTaskSteps：
    // 阶段固定序（research → design → implement → verify → release，未知沉底）
    // → 同阶段内状态权重（working > blocked > open > paused > done > failed > cancelled）
    // → 同状态内 createdAt 正序。已取消的步骤因此永远沉底，不会因为 updatedAt 最新而冒到顶部。
    const activeSessions: AssistantTaskRollupSession[] = sortTaskSteps(activeSessionChildren).map((child) => ({
      taskId: child.taskId,
      goal: child.goal,
      stage: normalizeStage(child.stage),
      status: child.status,
      sessionId: child.executorSessionId ?? null,
      cwd: child.executorCwd ?? null,
      worktreePath: extractWorktreePath(child.executorCwd),
      updatedAt: child.updatedAt,
      blockedReason: child.blockedReason || ''
    }))

    return {
      totalSteps: children.length,
      openCount,
      workingCount,
      blockedCount,
      pausedCount,
      doneCount,
      failedCount,
      cancelledCount,
      activeSessions,
      stages: TASK_STAGES.map((st) => stageBuckets.get(st)!)
    }
  }

  toView(task: AssistantTask, archived = false, knownTasks?: readonly AssistantTask[]): AssistantTaskView {
    const pool = knownTasks ?? this.allKnownTasksIndex()
    const rollup = this.buildRollup(task, pool)
    return {
      ...task,
      checklistProgress: checklistProgressText(task.checklist),
      ...this.queueInfo(task),
      refs: this.buildRefs(task, pool),
      ...(rollup ? { rollup } : {}),
      ...(archived ? { archived: true } : {})
    }
  }

  /* ---------------------------------------------------------------------- */
  /* CRUD & 状态机转移                                                       */
  /* ---------------------------------------------------------------------- */

  createTask(input: CreateTaskInput): AssistantTask {
    const goal = asString(input.goal)
    if (!goal) throw new TaskStoreError('invalid_goal', '任务目标 goal 不能为空')
    const at = Date.now()
    const taskId = `task_${at.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const dependsOn = input.dependsOn !== undefined ? this.validateDependencies(taskId, input.dependsOn) : []
    const parentTaskId = asString(input.parentTaskId) || null
    if (parentTaskId && !this.findKnownTask(parentTaskId)) {
      throw new TaskStoreError('parent_missing', `父任务不存在：${parentTaskId}`)
    }
    const checklist =
      input.checklist !== undefined
        ? parseChecklistInput(input.checklist).map((i) => ({ text: i.text, done: i.done }))
        : []
    const kind = normalizeKind(input.kind)
    const relatedTaskIds = normalizeRelatedTaskIds(input.relatedTaskIds, taskId)

    const task: AssistantTask = {
      taskId,
      goal: clipText(goal, 1000),
      acceptance: typeof input.acceptance === 'string' ? input.acceptance.trim() : '',
      ...(kind ? { kind } : {}),
      stage: normalizeStage(input.stage),
      parentTaskId,
      ...(relatedTaskIds && relatedTaskIds.length > 0 ? { relatedTaskIds } : {}),
      targetFiles: normalizeTargetFiles(input.targetFiles),
      status: 'open',
      waitingOn: 'assistant',
      executorAgentId: asString(input.executorAgentId) || 'mir-harness',
      executorSessionId: asString(input.executorSessionId) || null,
      executorCwd: asString(input.executorCwd) || null,
      dependsOn,
      dependencyAlerts: [],
      readyAt: null,
      readyNotifiedAt: null,
      checklist,
      blockedReason: '',
      attention: null,
      attempt: { count: 0, lastRequestId: null, startedAt: null, confirmedAt: null },
      lastTurn: null,
      resolution: null,
      failure: null,
      recoveryCount: 0,
      revision: 1,
      history: [{ at, from: 'open', to: 'open', actor: 'assistant', reason: 'created' }],
      createdAt: at,
      updatedAt: at,
      closedAt: null
    }
    this.applyDependencyGate(task, at)
    this.tasks.push(task)
    this.touchParentUpdatedAt(parentTaskId, at)
    this.save()
    if (parentTaskId) {
      this.reconcileParentRequirement(parentTaskId, at)
    }
    return { ...task }
  }

  updateTask(
    taskId: string,
    patch: {
      goal?: string
      acceptance?: string
      kind?: AssistantTaskKind
      stage?: AssistantTaskStage
      parentTaskId?: string | null
      relatedTaskIds?: string[]
      targetFiles?: string[]
      executorAgentId?: string
      executorSessionId?: string | null
      executorCwd?: string | null
      dependsOn?: string[]
      checklist?: unknown
      replaceAll?: boolean
      drop?: number[]
      check?: { index: number; done: boolean }
      blockedReason?: string
      attention?: AssistantAttention | null
    }
  ): AssistantTask {
    const task = this.getTask(taskId)
    if (!task) throw new TaskStoreError('task_missing', `任务不存在：${taskId}`)

    if (patch.check !== undefined) {
      if (isTerminalStatus(task.status)) {
        throw new TaskStoreError('checklist_invalid', `任务 ${taskId} 已处于终态 ${task.status}，不可修改 checklist`)
      }
      const list = normalizeChecklist(task.checklist)
      const { index, done } = patch.check
      if (!Number.isSafeInteger(index) || index < 0 || index >= list.length) {
        throw new TaskStoreError('checklist_index', `checklist 索引越界：${String(index)}`)
      }
      list[index] = { text: list[index].text, done: Boolean(done) }
      task.checklist = list
    } else if (patch.checklist !== undefined || patch.replaceAll !== undefined || patch.drop !== undefined) {
      if (isTerminalStatus(task.status)) {
        throw new TaskStoreError('checklist_invalid', `任务 ${taskId} 已处于终态 ${task.status}，不可修改 checklist`)
      }
      task.checklist = applyChecklistUpdate(task.checklist, patch.checklist, {
        replaceAll: patch.replaceAll === true,
        drop: patch.drop
      })
    }

    if (patch.goal !== undefined) {
      const goal = asString(patch.goal)
      if (!goal) throw new TaskStoreError('invalid_goal', 'goal 不能为空')
      task.goal = clipText(goal, 1000)
    }
    if (patch.acceptance !== undefined) task.acceptance = String(patch.acceptance).trim()
    if (patch.kind !== undefined) {
      const normalizedKind = normalizeKind(patch.kind)
      if (normalizedKind) task.kind = normalizedKind
    }
    if (patch.stage !== undefined) task.stage = normalizeStage(patch.stage)
    const prevParentTaskId = task.parentTaskId ?? null
    if (patch.parentTaskId !== undefined) {
      const nextParent = patch.parentTaskId ? asString(patch.parentTaskId) : null
      if (nextParent === taskId) {
        throw new TaskStoreError('parent_self', '任务的 parentTaskId 不能指向自身')
      }
      if (nextParent && !this.findKnownTask(nextParent)) {
        throw new TaskStoreError('parent_missing', `父任务不存在：${nextParent}`)
      }
      task.parentTaskId = nextParent
    }
    if (patch.relatedTaskIds !== undefined) {
      const normalizedRelated = normalizeRelatedTaskIds(patch.relatedTaskIds, taskId) ?? []
      if (normalizedRelated.length > 0) {
        task.relatedTaskIds = normalizedRelated
      } else {
        delete task.relatedTaskIds
      }
    }
    if (patch.targetFiles !== undefined) task.targetFiles = normalizeTargetFiles(patch.targetFiles)
    if (patch.executorAgentId !== undefined) task.executorAgentId = asString(patch.executorAgentId) || task.executorAgentId
    if (patch.executorSessionId !== undefined) task.executorSessionId = patch.executorSessionId ? asString(patch.executorSessionId) : null
    if (patch.executorCwd !== undefined) task.executorCwd = patch.executorCwd ? asString(patch.executorCwd) : null
    if (patch.blockedReason !== undefined && task.status === 'blocked') task.blockedReason = patch.blockedReason
    if (patch.attention !== undefined && task.status === 'blocked') task.attention = patch.attention

    const at = Date.now()
    if (patch.dependsOn !== undefined) {
      task.dependsOn = this.validateDependencies(taskId, patch.dependsOn)
      this.applyDependencyGate(task, at)
    }
    // 注意：updateTask 只改元信息，不再清零 recoveryCount。
    // 早期实现无条件清零会让「自动恢复计数」被任何一次元信息更新（例如自动重试前清理失效
    // executorSessionId）抹掉，MAX_RECOVERY_ATTEMPTS 上限随之失效（死代码）。
    task.revision += 1
    task.updatedAt = at
    this.touchParentUpdatedAt(task.parentTaskId, at)
    this.save()
    if (patch.parentTaskId !== undefined) {
      if (prevParentTaskId && prevParentTaskId !== task.parentTaskId) {
        this.reconcileParentRequirement(prevParentTaskId, at)
      }
      if (task.parentTaskId) {
        this.reconcileParentRequirement(task.parentTaskId, at)
      }
    }
    return { ...task }
  }

  transitionTask(taskId: string, to: AssistantTaskStatus, options: TransitionTaskOptions = {}): AssistantTask {
    // 允许重开已归档的任务（全量查找，避免仅扫前 200 条）
    if (to === 'open' && !this.getTask(taskId)) {
      const archived = this.findKnownTask(taskId)
      if (archived) {
        const { archived: _ignored, ...rest } = archived
        this.tasks.push(rest)
        this.archivedCache = null
      }
    }

    const task = this.getTask(taskId)
    if (!task) throw new TaskStoreError('task_missing', `任务不存在：${taskId}`)

    if (options.expectedRevision !== undefined && options.expectedRevision !== task.revision) {
      throw new TaskStoreError('stale_revision', `任务 ${taskId} 已被并发修改`)
    }
    if (!TASK_STATUSES.includes(to)) {
      throw new TaskStoreError('invalid_status', `非法状态：${String(to)}`)
    }
    if (!canTransitionTask(task.status, to)) {
      throw new TaskStoreError('invalid_transition', `任务 ${taskId} 不能从 ${task.status} 转换到 ${to}`)
    }

    const at = Date.now()
    const nextChecklist = options.checklist ?? task.checklist
    const closeCheck = checklistCloseCheck({ taskId: task.taskId, checklist: nextChecklist }, to, options.waiver)

    const from = task.status
    const prevReadyAt = task.readyAt

    task.status = to
    task.waitingOn = options.waitingOn ?? WAITING_ON_BY_STATUS[to]
    task.checklist = nextChecklist

    if (options.executorAgentId !== undefined) task.executorAgentId = options.executorAgentId
    if (options.executorSessionId !== undefined) task.executorSessionId = options.executorSessionId
    if (options.executorCwd !== undefined) task.executorCwd = options.executorCwd
    if (options.attempt !== undefined) task.attempt = { ...task.attempt, ...options.attempt }
    if (options.lastTurn !== undefined) task.lastTurn = options.lastTurn

    if (to === 'blocked') {
      const reason = asString(options.blockedReason) || options.attention?.question || '等待确认'
      task.blockedReason = reason
      task.attention = options.attention ?? task.attention
      // 注意：历史上 `options.failure` 只在 to === 'failed' 分支落账，导致所有
      // `blocked(waitingOn='environment', failure.code='dispatch_failed' | 'dispatch_unconfirmed' |
      // 'recovery_exhausted')` 的失败码被默默丢弃（自动恢复分类器因此读不到码）。
      // 这里补上：blocked 携带 failure 则落账，不携带则清掉上一次的陈旧失败码
      // （否则旧码会误导分类器把新阻塞当成可重试）。
      task.failure = options.failure ?? null
    } else {
      task.blockedReason = ''
      task.attention = null
    }

    if (isTerminalStatus(to)) {
      task.closedAt = at
      if (to === 'done') {
        const base = options.resolution ?? { kind: 'done', summary: task.goal }
        task.resolution = closeCheck.waiver
          ? {
              ...base,
              waiver: closeCheck.waiver,
              checklistPending: closeCheck.checklistPending,
              waivedAt: at
            }
          : base
      } else if (to === 'cancelled') {
        const base = options.resolution ?? { kind: 'cancelled', reason: options.reason || '已取消' }
        task.resolution = closeCheck.waiver
          ? {
              ...base,
              waiver: closeCheck.waiver,
              checklistPending: closeCheck.checklistPending,
              waivedAt: at
            }
          : base
      } else if (to === 'failed') {
        task.failure = options.failure ?? { code: 'task_failed', message: options.reason || '执行失败', at }
      }
    } else if (isTerminalStatus(from) && to === 'open') {
      task.closedAt = null
      task.resolution = null
      task.failure = null
      task.readyAt = null
      task.readyNotifiedAt = null
    }

    // 离开 blocked 的失败态（open / paused / done / cancelled）时清掉上一次的失败信息：
    // 否则 UI 的 `v-if="task.failure"` 红色「失败」卡片会一直挂到自动重试成功、甚至已完成的任务上。
    // 仅 `to === 'failed'` 保留/重写 failure（上面已由 failed 分支落账）。
    if (from === 'blocked' && to !== 'failed') {
      task.failure = null
    }

    if (to !== 'open') {
      task.readyAt = null
      task.readyNotifiedAt = null
      task.dependencyAlerts = []
    } else {
      this.applyDependencyGate(task, at)
    }

    // recoveryCount 语义：自上次「终态」或「用户显式操作」以来累计的自动恢复次数。
    // 只有终态迁移或用户显式操作才清零；系统/助手触发的 open↔blocked 流转一律保留计数，
    // 否则 startupReconcile 的 bumpRecovery 后紧跟 transitionTask('open') 会把刚 +1 的计数
    // 立刻抹回 0，MAX_RECOVERY_ATTEMPTS 上限永远触发不了（历史死代码缺陷）。
    if (isTerminalStatus(to) || options.actor === 'user') {
      task.recoveryCount = 0
    }
    task.revision += 1
    task.updatedAt = at
    task.history.push({
      at,
      from,
      to,
      actor: options.actor ?? 'assistant',
      ...(options.reason ? { reason: options.reason } : {})
    })

    this.touchParentUpdatedAt(task.parentTaskId, at)
    this.save()

    if (task.parentTaskId) {
      this.reconcileParentRequirement(task.parentTaskId, at)
    }
    if (to !== 'open' && prevReadyAt !== null) {
      this.onQueueEvent?.({ kind: 'invalidate', taskId: task.taskId, readyAt: prevReadyAt })
    }
    this.syncDependents(task.taskId, at)
    if (isTerminalStatus(to)) {
      try {
        this.onTaskTerminal?.(task.taskId)
      } catch {
        // 回收钩子不得影响任务状态流转
      }
    }
    return { ...task }
  }

  confirmDispatchTurnStart(sessionId: string, at = Date.now()): number {
    let confirmed = 0
    for (const task of this.tasks) {
      if (task.status === 'working' && task.executorSessionId === sessionId && !task.attempt.confirmedAt) {
        task.attempt.confirmedAt = at
        task.revision += 1
        task.updatedAt = at
        confirmed += 1
      }
    }
    if (confirmed > 0) this.save()
    return confirmed
  }

  markReadyNotified(taskId: string, readyAt: number): void {
    const task = this.getTask(taskId)
    if (!task || task.readyAt !== readyAt) return
    task.readyNotifiedAt = Date.now()
    this.save()
  }

  bumpRecovery(taskId: string): AssistantTask | undefined {
    const task = this.getTask(taskId)
    if (!task) return undefined
    task.recoveryCount += 1
    task.revision += 1
    task.updatedAt = Date.now()
    this.save()
    return { ...task }
  }

  syncDependents(sourceTaskId: string, at = Date.now()): void {
    const affected = this.tasks.filter((t) => t.status === 'open' && t.dependsOn.includes(sourceTaskId))
    let changedAny = false
    for (const dep of affected) {
      const beforeReady = dep.readyAt
      const beforeAlerts = JSON.stringify(dep.dependencyAlerts)
      const changed = this.applyDependencyGate(dep, at)
      if (changed) {
        dep.revision += 1
        dep.updatedAt = at
        changedAny = true
      }
      if (dep.waitingOn === 'assistant' && dep.readyAt !== null && beforeReady === null) {
        this.onQueueEvent?.({ kind: 'ready', taskId: dep.taskId, readyAt: dep.readyAt })
      } else if (
        dep.waitingOn === 'dependency' &&
        dep.dependencyAlerts.length > 0 &&
        JSON.stringify(dep.dependencyAlerts) !== beforeAlerts
      ) {
        this.onQueueEvent?.({ kind: 'blocked', taskId: dep.taskId, alerts: dep.dependencyAlerts })
      }
    }
    if (changedAny) this.save()
  }

  cascadeCancel(taskId: string, reason = '用户取消', waiver?: string): { cancelled: string[]; deferred: string[] } {
    const cancelled: string[] = []
    const deferred: string[] = []
    const seen = new Set<string>()

    this.transitionTask(taskId, 'cancelled', { actor: 'user', reason, waiver })
    cancelled.push(taskId)
    seen.add(taskId)

    const visit = (id: string, upstreamId: string): void => {
      if (seen.has(id)) return
      seen.add(id)
      const t = this.getTask(id)
      if (!t) return
      if (t.status === 'open' || t.status === 'blocked' || t.status === 'paused') {
        this.transitionTask(id, 'cancelled', {
          actor: 'system',
          reason: `上游 ${upstreamId} 已取消`,
          resolution: { kind: 'cascade_cancel', upstreamTaskId: upstreamId, reason: `上游 ${upstreamId} 已取消` },
          waiver: waiver || `级联取消：上游 ${upstreamId} 已取消`
        })
        cancelled.push(id)
      } else if (t.status === 'working') {
        deferred.push(id)
      }
      for (const child of this.tasks.filter((item) => item.dependsOn.includes(id))) {
        visit(child.taskId, id)
      }
    }

    for (const child of this.tasks.filter((item) => item.dependsOn.includes(taskId))) {
      visit(child.taskId, taskId)
    }
    return { cancelled, deferred }
  }

  archiveClosedTasks(now = Date.now()): number {
    const cutoff = now - TASK_ARCHIVE_WINDOW_MS
    const terminal = this.tasks
      .filter((t) => isTerminalStatus(t.status))
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    const overflow = terminal.filter((t, idx) => {
      const recent = typeof t.closedAt === 'number' && t.closedAt >= cutoff
      return !recent && idx >= TASK_ARCHIVE_KEEP
    })
    if (overflow.length === 0) return 0
    appendJsonl(this.logFile, overflow)
    const movedIds = new Set(overflow.map((t) => t.taskId))
    this.tasks = this.tasks.filter((t) => !movedIds.has(t.taskId))
    this.archivedCache = null
    this.save()
    return overflow.length
  }
}
