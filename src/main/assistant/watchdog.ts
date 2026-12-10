/**
 * 轻量语义 Watchdog（借鉴 Super-agent 外部 Control Loop：Fast Path + Slow Path）。
 *
 * - Fast Path（纯代码低开销巡检，默认每 2 分钟一次）：
 *   仅巡检 TaskStore 中 `status === 'working'` 且已绑定 `executorSessionId` 的任务；
 *   复用只读聊天快照 + sessionManager 内存监控态，绝不唤醒冷会话。
 *   快速筛查三类异常候选：
 *     1. stalled：距上次消息/工具/活跃事件超过 4 分钟，且会话仍在 prompting 或任务停在 working；
 *     2. looping / repeated_failures：最近 12 条工具调用中同类工具连续失败 >= 4 次，或相同工具+相同目标参数重复执行 >= 4 次；
 *     3. long_running：任务持续 working 超过 12 分钟且最近 6 条工具调用未产出有效收口。
 *
 * - Slow Path（深度轨迹诊断 + 可选语义评估钩子 + 冷却防刷屏）：
 *   导出纯函数 `diagnoseWorkerHealth(input)`；支持注入可选的 `semanticEvaluator` 异步钩子；
 *   同一 `(taskId, anomalyKind)` 冷却 8 分钟不重复告警；任务退出 `working` 后自动清理冷却记录；
 *   告警经由 Outbox 以 `kind: 'watchdog_alert'` 投递，自动复用 P0 批合并通道。
 */
import { createHash } from 'node:crypto'
import type { AcpPersistedChatItem, AgentMonitorEntry } from '../../shared/acp'
import type { AssistantTask } from '../../shared/assistantTasks'
import type { AssistantOutbox } from './outbox'
import type { TaskStore } from './taskStore'

export const WATCHDOG_DEFAULT_INTERVAL_MS = 2 * 60 * 1000
export const WATCHDOG_STALLED_THRESHOLD_MS = 4 * 60 * 1000
export const WATCHDOG_LONG_RUNNING_THRESHOLD_MS = 12 * 60 * 1000
export const WATCHDOG_COOLDOWN_MS = 8 * 60 * 1000
export const WATCHDOG_RECENT_TOOLS_WINDOW = 12
export const WATCHDOG_LOOP_REPEAT_THRESHOLD = 4
export const WATCHDOG_FAILURE_STREAK_THRESHOLD = 4
export const WATCHDOG_PROGRESS_TAIL_WINDOW = 6

export type WatchdogAnomalyKind = 'stalled' | 'looping' | 'repeated_failures' | 'long_running'
export type WatchdogSeverity = 'ok' | 'warn' | 'critical'

export interface WatchdogToolEvent {
  at: number
  title: string
  toolName: string
  status?: string
  kind?: string
  rawInput?: unknown
  targetKey: string
  failed: boolean
}

export interface WatchdogWorkerSnapshot {
  taskId: string
  goal: string
  stage?: string
  workerSessionId: string
  now: number
  workingStartedAt: number
  taskUpdatedAt: number
  prompting: boolean
  live: boolean
  monitorEntry?: Pick<AgentMonitorEntry, 'runState' | 'currentTool' | 'lastActivityAt' | 'error'>
  items: readonly AcpPersistedChatItem[]
}

export interface WatchdogHealthDiagnosis {
  healthy: boolean
  severity: WatchdogSeverity
  anomalyKind?: WatchdogAnomalyKind
  confidence: number
  summary: string
  recentTools: string[]
  suggestedActions: string[]
}

export type WatchdogSemanticEvaluator = (
  snapshot: WatchdogWorkerSnapshot,
  initial: WatchdogHealthDiagnosis
) => Promise<Partial<WatchdogHealthDiagnosis> | null | undefined>

export interface WatchdogThresholds {
  stalledMs?: number
  longRunningMs?: number
  recentToolsWindow?: number
  loopRepeatThreshold?: number
  failureStreakThreshold?: number
  progressTailWindow?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function normalizeToolName(title: string | undefined): string {
  const trimmed = (title ?? '').trim()
  if (!trimmed) return 'unknown_tool'
  const head = trimmed.split(/\s+·\s+/)[0]?.trim() || trimmed
  const dunder = head.lastIndexOf('__')
  if (dunder >= 0 && dunder + 2 < head.length) return head.slice(dunder + 2)
  return head
}

function shortDigest(value: unknown): string {
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value)
    return createHash('sha256').update(raw ?? '').digest('hex').slice(0, 12)
  } catch {
    return 'unserializable'
  }
}

function isReadLikeTool(toolName: string, kind?: string): boolean {
  const k = (kind ?? '').toLowerCase()
  if (k === 'read') return true
  const n = toolName.toLowerCase()
  return n === 'read' || n.includes('read_file') || n.endsWith('_read')
}

function isEditOrWriteLikeTool(toolName: string, kind?: string): boolean {
  const k = (kind ?? '').toLowerCase()
  if (k === 'edit') return true
  const n = toolName.toLowerCase()
  return (
    n === 'edit' ||
    n === 'write' ||
    n.includes('edit_file') ||
    n.includes('write_file') ||
    n.includes('patch')
  )
}

function isLongRunningCommandTool(currentTool: string | undefined): boolean {
  if (!currentTool) return false
  const normalized = normalizeToolName(currentTool).toLowerCase()
  return /(bash|execute|exec|run_command|run|shell|terminal|test|build)/.test(normalized)
}

function extractTargetKey(
  toolName: string,
  title: string | undefined,
  rawInput: unknown,
  kind?: string
): string {
  const input = asRecord(rawInput)
  if (input) {
    const candidateKeys = [
      'path',
      'filePath',
      'file',
      'command',
      'cmd',
      'pattern',
      'query',
      'url',
      'target',
      'sessionId',
      'taskId'
    ]
    const parts: string[] = []
    for (const k of candidateKeys) {
      const val = input[k]
      if (typeof val === 'string' && val.trim()) {
        parts.push(`${k}=${val.trim().slice(0, 120)}`)
      }
    }
    // 对 read 类工具纳入分页参数（offset / limit / startLine / endLine），避免分页读同一大文件被误判循环
    if (isReadLikeTool(toolName, kind)) {
      for (const pageKey of ['offset', 'limit', 'startLine', 'endLine']) {
        const val = input[pageKey]
        if (typeof val === 'number' && Number.isFinite(val)) {
          parts.push(`${pageKey}=${val}`)
        } else if (typeof val === 'string' && val.trim()) {
          parts.push(`${pageKey}=${val.trim()}`)
        }
      }
    }
    // 对 edit / write 类工具结合修改内容参数哈希判重，避免对同一文件做多次正常修改被误判循环
    if (isEditOrWriteLikeTool(toolName, kind)) {
      const changePayload: Record<string, unknown> = {}
      let hasChangeField = false
      for (const changeKey of ['edits', 'oldText', 'newText', 'content', 'patch', 'diff', 'changes', 'replacement']) {
        if (input[changeKey] !== undefined) {
          changePayload[changeKey] = input[changeKey]
          hasChangeField = true
        }
      }
      if (hasChangeField) {
        parts.push(`diffHash=${shortDigest(changePayload)}`)
      } else {
        parts.push(`inputHash=${shortDigest(input)}`)
      }
    }
    if (parts.length > 0) return `${toolName}|${parts.join('&')}`
    try {
      const serialized = JSON.stringify(input)
      if (serialized && serialized !== '{}') {
        return `${toolName}|${serialized.slice(0, 140)}`
      }
    } catch {
      // ignore
    }
  }
  const trimmedTitle = (title ?? '').trim()
  if (trimmedTitle) return `${toolName}|${trimmedTitle.slice(0, 120)}`
  return toolName
}

function isToolFailed(status: string | undefined, rawOutput: unknown): boolean {
  const s = (status ?? '').toLowerCase()
  if (s === 'failed' || s === 'error') return true
  if (typeof rawOutput === 'string') {
    if (/\b(error|failed|enoent|eacces|exit code [1-9])\b/i.test(rawOutput.slice(0, 300))) {
      return s !== 'completed'
    }
  }
  return false
}

export function extractToolEvents(items: readonly AcpPersistedChatItem[]): WatchdogToolEvent[] {
  const events: WatchdogToolEvent[] = []
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolCall) continue
    const tc = item.toolCall
    const title = (tc.title || tc.kind || 'tool').trim()
    const toolName = normalizeToolName(title)
    const targetKey = extractTargetKey(toolName, title, tc.rawInput, tc.kind)
    const failed = isToolFailed(tc.status, tc.rawOutput)
    events.push({
      at: item.endedAt ?? item.at,
      title,
      toolName,
      status: tc.status,
      kind: tc.kind,
      rawInput: tc.rawInput,
      targetKey,
      failed
    })
  }
  return events
}

function isProductiveClosureTool(ev: WatchdogToolEvent): boolean {
  if (ev.failed) return false
  const kind = (ev.kind ?? '').toLowerCase()
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return true
  const name = ev.toolName.toLowerCase()
  if (/(write|edit|patch|create|save|commit|test|build|check|verify)/.test(name)) return true
  // execute 类工具若成功运行了测试/构建命令，也视为有效进展
  if (kind === 'execute' || name === 'bash' || name === 'run_command' || name === 'exec') {
    if (/(test|build|typecheck|lint|check|vitest|jest|pytest|selftest)/i.test(ev.targetKey)) {
      return true
    }
  }
  return false
}

function formatRecentTools(tools: readonly WatchdogToolEvent[], limit = 8): string[] {
  return tools.slice(-limit).map((t) => {
    const status = t.failed ? 'failed' : t.status || 'unknown'
    return `${t.title} [${status}]`
  })
}

function computeLastActivityAt(snapshot: WatchdogWorkerSnapshot): number {
  let latest = Math.max(snapshot.workingStartedAt || 0, snapshot.taskUpdatedAt || 0)
  if (snapshot.monitorEntry?.lastActivityAt && snapshot.monitorEntry.lastActivityAt > latest) {
    latest = snapshot.monitorEntry.lastActivityAt
  }
  for (const item of snapshot.items) {
    const ts = item.endedAt ?? item.at ?? 0
    if (ts > latest) latest = ts
  }
  return latest
}

function formatMinutes(ms: number): string {
  const mins = ms / 60_000
  if (mins >= 10) return `${Math.round(mins)} 分钟`
  return `${mins.toFixed(1)} 分钟`
}

/**
 * 深度健康度诊断（纯函数，可直接用于单测与 Slow Path）。
 */
export function diagnoseWorkerHealth(
  snapshot: WatchdogWorkerSnapshot,
  thresholds?: WatchdogThresholds
): WatchdogHealthDiagnosis {
  const stalledMs = thresholds?.stalledMs ?? WATCHDOG_STALLED_THRESHOLD_MS
  const longRunningMs = thresholds?.longRunningMs ?? WATCHDOG_LONG_RUNNING_THRESHOLD_MS
  const recentToolsWindow = thresholds?.recentToolsWindow ?? WATCHDOG_RECENT_TOOLS_WINDOW
  const loopRepeatThreshold = thresholds?.loopRepeatThreshold ?? WATCHDOG_LOOP_REPEAT_THRESHOLD
  const failureStreakThreshold = thresholds?.failureStreakThreshold ?? WATCHDOG_FAILURE_STREAK_THRESHOLD
  const progressTailWindow = thresholds?.progressTailWindow ?? WATCHDOG_PROGRESS_TAIL_WINDOW

  const toolEvents = extractToolEvents(snapshot.items)
  const recentWindow = toolEvents.slice(-recentToolsWindow)
  const recentTools = formatRecentTools(recentWindow)

  // 1. 检查连续同类工具高频失败（repeated_failures）
  if (recentWindow.length >= failureStreakThreshold) {
    let bestFailStreak = 0
    let bestFailTool = ''
    let curStreak = 0
    let curTool = ''
    for (const ev of recentWindow) {
      if (ev.failed) {
        if (ev.toolName === curTool) {
          curStreak += 1
        } else {
          curTool = ev.toolName
          curStreak = 1
        }
        if (curStreak >= bestFailStreak) {
          bestFailStreak = curStreak
          bestFailTool = curTool
        }
      } else {
        curStreak = 0
        curTool = ''
      }
    }
    if (bestFailStreak >= failureStreakThreshold) {
      const severe = bestFailStreak >= failureStreakThreshold + 2
      return {
        healthy: false,
        severity: severe ? 'critical' : 'warn',
        anomalyKind: 'repeated_failures',
        confidence: Math.min(0.98, 0.72 + (bestFailStreak - failureStreakThreshold) * 0.08),
        summary: `工具 ${bestFailTool} 在最近 ${recentWindow.length} 次调用中连续失败 ${bestFailStreak} 次，疑似陷入无效重试。`,
        recentTools,
        suggestedActions: [
          `mir_read_agent(sessionId="${snapshot.workerSessionId}") 查看失败详情`,
          `mir_agent_monitor(action="cancel", sessionId="${snapshot.workerSessionId}") 必要时中止并调整派发策略`
        ]
      }
    }
  }

  // 2. 检查相同工具 + 相同目标参数重复执行（looping）
  if (recentWindow.length >= loopRepeatThreshold) {
    const keyCounts = new Map<string, { count: number; sampleTitle: string }>()
    let maxRepeat = 0
    let maxRepeatTitle = ''
    for (const ev of recentWindow) {
      const entry = keyCounts.get(ev.targetKey) ?? { count: 0, sampleTitle: ev.title }
      entry.count += 1
      keyCounts.set(ev.targetKey, entry)
      if (entry.count > maxRepeat) {
        maxRepeat = entry.count
        maxRepeatTitle = entry.sampleTitle
      }
    }
    if (maxRepeat >= loopRepeatThreshold) {
      const severe = maxRepeat >= loopRepeatThreshold + 2
      return {
        healthy: false,
        severity: severe ? 'critical' : 'warn',
        anomalyKind: 'looping',
        confidence: Math.min(0.96, 0.7 + (maxRepeat - loopRepeatThreshold) * 0.08),
        summary: `最近 ${recentWindow.length} 次工具调用中，重复执行「${maxRepeatTitle}」（相同目标参数）达 ${maxRepeat} 次，疑似陷入循环。`,
        recentTools,
        suggestedActions: [
          `mir_read_agent(sessionId="${snapshot.workerSessionId}") 核查是否死循环`,
          `mir_agent_monitor(action="cancel", sessionId="${snapshot.workerSessionId}") 终止循环并补充上下文续派`
        ]
      }
    }
  }

  // 3. 检查长时间无新事件（stalled）
  // Worker 正在等用户审批权限（waiting_permission）时跳过 stalled，避免误报卡死
  if (snapshot.monitorEntry?.runState !== 'waiting_permission') {
    const currentTool = snapshot.monitorEntry?.currentTool?.trim()
    const effectiveStalledMs = isLongRunningCommandTool(currentTool) ? stalledMs * 2 : stalledMs
    const lastActivityAt = computeLastActivityAt(snapshot)
    const idleMs = Math.max(0, snapshot.now - lastActivityAt)
    if (idleMs >= effectiveStalledMs) {
      const severe = idleMs >= effectiveStalledMs * 2 || !snapshot.live
      const stateDesc = snapshot.prompting
        ? currentTool
          ? `会话仍处于 prompting，当前执行工具：${currentTool}`
          : '会话仍处于 prompting'
        : snapshot.live
          ? '任务仍停留在 working 但会话未推进'
          : '目标会话已非活跃态'
      return {
        healthy: false,
        severity: severe ? 'critical' : 'warn',
        anomalyKind: 'stalled',
        confidence: severe ? 0.92 : 0.8,
        summary: `已超过 ${formatMinutes(idleMs)} 无新消息或工具事件（${stateDesc}），可能发生卡死、网络挂起或漏唤醒。`,
        recentTools,
        suggestedActions: [
          `mir_read_agent(sessionId="${snapshot.workerSessionId}") 检查最后输出`,
          `mir_agent_monitor(action="retry_now", sessionId="${snapshot.workerSessionId}") 或 cancel 后重派`
        ]
      }
    }
  }

  // 4. 检查长时运行且近期无有效收口（long_running）
  const workingDurationMs = Math.max(0, snapshot.now - snapshot.workingStartedAt)
  if (workingDurationMs >= longRunningMs) {
    const tail = toolEvents.slice(-progressTailWindow)
    const hasProductiveClosure = tail.some(isProductiveClosureTool)
    const recentAgentProgress = snapshot.items
      .slice(-4)
      .some((item) => item.kind === 'agent' && (item.text?.trim().length ?? 0) >= 80)

    if (!hasProductiveClosure && !recentAgentProgress) {
      const severe = workingDurationMs >= longRunningMs * 1.5
      return {
        healthy: false,
        severity: severe ? 'critical' : 'warn',
        anomalyKind: 'long_running',
        confidence: severe ? 0.85 : 0.72,
        summary: `任务已持续运行 ${formatMinutes(workingDurationMs)}，且最近 ${tail.length} 条工具调用未产出编辑/测试等有效收口进展。`,
        recentTools,
        suggestedActions: [
          `mir_read_agent(sessionId="${snapshot.workerSessionId}") 评估当前进度`,
          `mir_agent_monitor(action="cancel", sessionId="${snapshot.workerSessionId}") 若偏离目标则及时收敛或拆分任务`
        ]
      }
    }
  }

  return {
    healthy: true,
    severity: 'ok',
    confidence: 0.9,
    summary: 'Worker 运行轨迹正常。',
    recentTools,
    suggestedActions: []
  }
}

export function buildWatchdogAlertText(
  task: Pick<AssistantTask, 'taskId' | 'goal' | 'stage'>,
  workerSessionId: string,
  diagnosis: WatchdogHealthDiagnosis
): string {
  const lines: string[] = [
    `[Watchdog 巡检告警] (${diagnosis.severity.toUpperCase()} / ${diagnosis.anomalyKind ?? 'anomaly'})`,
    `taskId=${task.taskId} | stage=${task.stage ?? 'implement'} | workerSessionId=${workerSessionId}`,
    `任务目标：${task.goal}`,
    `异常诊断（置信度 ${Math.round(diagnosis.confidence * 100)}%）：${diagnosis.summary}`
  ]
  if (diagnosis.recentTools.length > 0) {
    lines.push(`最近工具轨迹：${diagnosis.recentTools.join(' -> ')}`)
  }
  if (diagnosis.suggestedActions.length > 0) {
    lines.push('建议处置动作：')
    for (const act of diagnosis.suggestedActions) {
      lines.push(`- ${act}`)
    }
  }
  lines.push('请调用 mir_read_agent 核查现场，必要时使用 mir_agent_monitor(action="cancel"|"retry_now") 干预并推进任务。')
  return lines.join('\n')
}

export interface AssistantWatchdogDeps {
  getWorkingTasks: () => AssistantTask[]
  readSessionSnapshot: (task: AssistantTask, now: number) => WatchdogWorkerSnapshot | null
  outbox: Pick<AssistantOutbox, 'enqueue'>
  onAlertEnqueued?: () => void
  now?: () => number
  intervalMs?: number
  cooldownMs?: number
  thresholds?: WatchdogThresholds
  semanticEvaluator?: WatchdogSemanticEvaluator
}

export interface WatchdogTickResult {
  checked: number
  anomalies: number
  enqueued: number
  suppressedByCooldown: number
}

function parsePositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]
  if (!raw) return undefined
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined
}

export class AssistantWatchdog {
  private readonly deps: AssistantWatchdogDeps
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly cooldownMs: number
  /** `${taskId}:${anomalyKind}` -> lastAlertAt */
  private readonly cooldowns = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking: Promise<WatchdogTickResult> | null = null
  private disposed = false

  constructor(deps: AssistantWatchdogDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.intervalMs =
      deps.intervalMs ??
      parsePositiveIntEnv('MIR_WATCHDOG_INTERVAL_MS') ??
      WATCHDOG_DEFAULT_INTERVAL_MS
    this.cooldownMs =
      deps.cooldownMs ??
      parsePositiveIntEnv('MIR_WATCHDOG_COOLDOWN_MS') ??
      WATCHDOG_COOLDOWN_MS
  }

  start(): void {
    if (this.disposed || this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.cooldowns.clear()
  }

  clearTaskCooldown(taskId: string): void {
    const prefix = `${taskId}:`
    for (const key of [...this.cooldowns.keys()]) {
      if (key.startsWith(prefix)) this.cooldowns.delete(key)
    }
  }

  getCooldownCount(): number {
    return this.cooldowns.size
  }

  async tick(): Promise<WatchdogTickResult> {
    if (this.disposed) {
      return { checked: 0, anomalies: 0, enqueued: 0, suppressedByCooldown: 0 }
    }
    if (this.ticking) return this.ticking
    const run = this.runTick()
    this.ticking = run.finally(() => {
      this.ticking = null
    })
    return this.ticking
  }

  private async runTick(): Promise<WatchdogTickResult> {
    const now = this.now()
    const workingTasks = this.deps
      .getWorkingTasks()
      .filter((t) => t.status === 'working' && Boolean(t.executorSessionId))

    // 任务退出 working 后自动清理其冷却记录
    const workingIds = new Set(workingTasks.map((t) => t.taskId))
    for (const key of [...this.cooldowns.keys()]) {
      const taskId = key.slice(0, key.indexOf(':'))
      if (!workingIds.has(taskId)) {
        this.cooldowns.delete(key)
      }
    }

    let checked = 0
    let anomalies = 0
    let enqueued = 0
    let suppressedByCooldown = 0

    for (const task of workingTasks) {
      if (this.disposed) break
      const workerSessionId = task.executorSessionId
      if (!workerSessionId) continue

      const snapshot = this.deps.readSessionSnapshot(task, now)
      if (!snapshot) continue
      checked += 1

      // Fast Path + 默认多信号轨迹诊断
      let diagnosis = diagnoseWorkerHealth(snapshot, this.deps.thresholds)

      // Slow Path 可选语义二次确认钩子（仅在 Fast Path 检出候选异常时触发）
      if (!diagnosis.healthy && this.deps.semanticEvaluator) {
        try {
          const refined = await this.deps.semanticEvaluator(snapshot, diagnosis)
          if (refined && typeof refined === 'object') {
            diagnosis = {
              ...diagnosis,
              ...refined,
              recentTools: refined.recentTools ?? diagnosis.recentTools,
              suggestedActions: refined.suggestedActions ?? diagnosis.suggestedActions
            }
          }
        } catch {
          // 语义评估器失败时保留 Fast Path 结论，避免影响主巡检
        }
      }

      if (diagnosis.healthy || diagnosis.severity === 'ok') continue
      anomalies += 1

      const anomalyKind = diagnosis.anomalyKind ?? 'stalled'
      const cooldownKey = `${task.taskId}:${anomalyKind}`
      const lastAlertAt = this.cooldowns.get(cooldownKey)
      if (typeof lastAlertAt === 'number' && now - lastAlertAt < this.cooldownMs) {
        suppressedByCooldown += 1
        continue
      }

      const alertText = buildWatchdogAlertText(task, workerSessionId, diagnosis)
      const bucket = Math.floor(now / Math.max(1000, this.cooldownMs))
      const res = this.deps.outbox.enqueue({
        kind: 'watchdog_alert',
        dedupeKey: `watchdog:${task.taskId}:${anomalyKind}:${bucket}`,
        payload: {
          kind: 'watchdog_alert',
          taskId: task.taskId,
          stage: task.stage ?? 'implement',
          workerSessionId,
          anomalyKind,
          severity: diagnosis.severity,
          confidence: diagnosis.confidence,
          summary: diagnosis.summary,
          recentTools: diagnosis.recentTools,
          suggestedActions: diagnosis.suggestedActions,
          text: alertText
        }
      })
      this.cooldowns.set(cooldownKey, now)
      if (res.created) enqueued += 1
    }

    if (enqueued > 0) {
      this.deps.onAlertEnqueued?.()
    }

    return { checked, anomalies, enqueued, suppressedByCooldown }
  }
}

/**
 * 便捷工厂：从 TaskStore + 只读会话读取函数构建 AssistantWatchdog。
 */
export function createTaskStoreWatchdog(params: {
  store: Pick<TaskStore, 'activeTasks'>
  outbox: Pick<AssistantOutbox, 'enqueue'>
  readSessionSnapshot: (task: AssistantTask, now: number) => WatchdogWorkerSnapshot | null
  onAlertEnqueued?: () => void
  now?: () => number
  intervalMs?: number
  cooldownMs?: number
  thresholds?: WatchdogThresholds
  semanticEvaluator?: WatchdogSemanticEvaluator
}): AssistantWatchdog {
  return new AssistantWatchdog({
    getWorkingTasks: () => params.store.activeTasks().filter((t) => t.status === 'working'),
    readSessionSnapshot: params.readSessionSnapshot,
    outbox: params.outbox,
    onAlertEnqueued: params.onAlertEnqueued,
    now: params.now,
    intervalMs: params.intervalMs,
    cooldownMs: params.cooldownMs,
    thresholds: params.thresholds,
    semanticEvaluator: params.semanticEvaluator
  })
}
