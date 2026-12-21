/**
 * Mirai 任务协调器（TaskCoordinator）：
 *
 * 借鉴 dsh-ria 的核心调度与跟进思想：
 * 1. 异步派发：不阻塞 Mirai 当前轮次，立即回执并把控制权交还给用户；
 * 2. 事件驱动唤醒：监听 ACP 事件（prompt-start / prompt-end / permission-request / permission-resolved / session-removed）；
 *    - Worker 完成轮次或出错/取消时，通过 Outbox 排队唤醒 Mirai（若助手正在回答用户则延后至 prompt-end）；
 *    - 用户主动取消（stopReason === 'cancelled'）自动将任务置为 blocked，禁止静默重跑；
 *    - Worker 发起权限审批时自动关联任务为 blocked(waitingOn='approval')，审批完成后自动恢复 working；
 * 3. 60 秒首帧确认 + 30 秒 Outbox 定时器 + 启动恢复协调。
 */
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AcpEvent, AgentMonitorEntry } from '../../shared/acp'
import type {
  AssistantAttention,
  AssistantTask,
  AssistantTaskKind,
  AssistantTasksSnapshot,
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantTaskUiAction,
  AssistantTaskUiActionOptions,
  AssistantTaskView
} from '../../shared/assistantTasks'
import { addAcpEventListener } from '../acp/events'
import { loadChatItems } from '../acp/chatStore'
import { getPendingPermissions } from '../acp/handlers/permission'
import {
  addAgentMonitorListener,
  archiveSession,
  cancelPrompt,
  createSession as createAcpSession,
  getAgentMonitorSnapshot,
  getHistory as getAcpHistory,
  getSessionDetail,
  getState as getAcpState,
  isSessionPrompting,
  sendPrompt as sendAcpPrompt,
  setSessionTaskTitle
} from '../acp/sessionManager'
import { sanitizePromptForTitle } from '../acp/titleGenerator'
import {
  ensurePrimaryAssistantSession,
  getActiveAssistantSessionId,
  getCurrentViewingSessionId
} from '../remote/gateway'
import { AssistantOutbox, OUTBOX_TICK_MS, type OutboxEntry } from './outbox'
import { pumpOutboxEntries } from './outboxBatch'
import { MiraiIngressService } from './ingress'
import {
  decideBlockedRecovery,
  classifyDispatchFailure,
  isSupersedableBlockedTask,
  isSystemAutoBlockedTask,
  type BlockedRecoveryDecision
} from './recovery'
import { getShutdownReason, isShuttingDown, readShutdownRecord } from './shutdownState'
import { isTerminalStatus, MAX_RECOVERY_ATTEMPTS, TaskStore, TaskStoreError } from './taskStore'
import { forgetReclaimedTask, reclaimWebTabsForTask } from './webTabReclaim'
import {
  AssistantWatchdog,
  createTaskStoreWatchdog,
  type WatchdogWorkerSnapshot
} from './watchdog'

export { buildBatchedWakePrompt } from './outboxBatch'
// 供自测 / 其他主进程模块直接引用退出标记（同一模块实例）
export {
  getShutdownReason,
  isShuttingDown,
  markShuttingDown,
  resetShutdownState
} from './shutdownState'

const WORKER_IDLE_THROTTLE_MS = 15_000
const DISPATCH_CONFIRM_TIMEOUT_MS = 60_000
/** 自动重试巡检的全局冷却（单飞之外的降频保护；逐任务退避由 recovery.ts 负责） */
const RECOVERY_SWEEP_COOLDOWN_MS = 10_000
export const BRANCH_AUTO_ARCHIVE_GRACE_MS = 2 * 60 * 60 * 1000
export const BRANCH_KEEP_RECENT = 5
const BRANCH_ARCHIVE_SWEEP_INTERVAL_MS = 60_000

let store: TaskStore | null = null
let outbox: AssistantOutbox | null = null
let ingressService: MiraiIngressService | null = null
let watchdog: AssistantWatchdog | null = null
let disposeAcp: (() => void) | null = null
let disposeMonitor: (() => void) | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let lastArchiveSweepAt = 0
let pumping: Promise<void> | null = null
let pumpAgain = false
let initialized = false
/** 自动重试巡检单飞句柄 + 上次巡检时间（冷却） */
let recoverySweepInFlight: Promise<RecoverySweepResult> | null = null
let lastRecoverySweepAt = 0

/** 记录每个 Worker 会话本轮正在累积的文本，用于 prompt-end 生成摘要 */
const workerReplyBuffer = new Map<string, string>()
/** 节流记录：sessionId|taskId -> lastWakeAt */
const lastWakeAt = new Map<string, number>()
/** 上一次观测到的会话监控状态，用于识别进入 error 状态的跳变 */
const prevMonitorRunState = new Map<string, string>()

function stateDir(): string {
  return join(app.getPath('userData'), 'assistant-tasks')
}

export function ensureTaskCoordinator(): { store: TaskStore; outbox: AssistantOutbox } {
  if (!store || !outbox) {
    const dir = stateDir()
    store = new TaskStore(dir)
    outbox = new AssistantOutbox(dir)
    store.onCommitted = () => broadcastTasksSnapshot()
    store.onQueueEvent = (event) => handleQueueEvent(event)
    // 任务链托管回收：任务进入终态时关闭该任务名下托管的 Mirai 网页标签（keep=true）
    store.onTaskTerminal = (taskId) => {
      void reclaimWebTabsForTask(taskId)
    }
  }
  return { store, outbox }
}

export function getTasksSnapshot(): AssistantTasksSnapshot {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  const all = s.allTasks()
  const archived = s.archivedTasks()
  const knownTasksMap = new Map<string, AssistantTask>()
  for (const t of all) knownTasksMap.set(t.taskId, t)
  for (const t of archived) {
    if (!knownTasksMap.has(t.taskId)) knownTasksMap.set(t.taskId, t)
  }
  const knownTasks = [...knownTasksMap.values()]
  const active = all.map((t) => s.toView(t, false, knownTasks))
  const knownSessionIdSet = new Set<string>()
  for (const t of all) {
    if (t.executorSessionId) knownSessionIdSet.add(t.executorSessionId)
  }
  for (const t of archived) {
    if (t.executorSessionId) knownSessionIdSet.add(t.executorSessionId)
  }
  return {
    tasks: active.sort((a, b) => b.updatedAt - a.updatedAt),
    archivedCount: archived.length,
    knownSessionIds: [...knownSessionIdSet],
    outbox: o.summary(),
    updatedAt: Date.now()
  }
}

export interface AutoArchiveSweepDeps {
  tasks: Array<{
    status: AssistantTaskStatus
    executorSessionId: string | null
    executorAgentId: string
    closedAt: number | null
    updatedAt: number
  }>
  history: Array<{
    agentId: string
    sessionId: string
    role?: string
    lastActiveAt: number
    archived?: boolean
  }>
  now?: number
  activeAssistantSessionId?: string | null
  currentViewingSessionId?: string | null
  pendingPermissionSessionIds?: Set<string>
  isPrompting?: (sessionId: string) => boolean
  getSessionRole?: (sessionId: string) => string | undefined
  getSessionAgentId?: (sessionId: string) => string | undefined
  archiveSession?: (agentId: string, sessionId: string, archived: boolean) => unknown
}

/**
 * 巡检并静默归档满足全部宽限与保护条件的终态任务分支会话：
 * 1. 关联任务已终态（done / cancelled）且 (closedAt ?? updatedAt) 距今超过 2h；
 * 2. 非 assistant-main 主会话；
 * 3. 不在 prompting 且无挂起权限请求；
 * 4. 不是当前用户正在查看的会话；
 * 5. 在所有未归档的任务分支会话中按 lastActiveAt 降序排在 BRANCH_KEEP_RECENT（第 5 条）之后。
 */
export function runBranchAutoArchiveSweep(deps: AutoArchiveSweepDeps): string[] {
  const now = deps.now ?? Date.now()
  const assistantId = deps.activeAssistantSessionId ?? null
  const viewingId = deps.currentViewingSessionId ?? null
  const pendingPerms = deps.pendingPermissionSessionIds ?? new Set<string>()
  const isPrompting = deps.isPrompting ?? (() => false)
  const getRole = deps.getSessionRole ?? (() => undefined)
  const getAgentId = deps.getSessionAgentId ?? (() => undefined)
  const doArchive = deps.archiveSession ?? (() => undefined)

  const histById = new Map(deps.history.map((h) => [h.sessionId, h]))

  // 统计每个分支会话关联任务中的最新状态（优先取未终态或最近更新时间，防止同一分支被后续新任务复用时误归档）
  const latestTaskBySession = new Map<string, AutoArchiveSweepDeps['tasks'][number]>()
  for (const t of deps.tasks) {
    if (!t.executorSessionId) continue
    const prev = latestTaskBySession.get(t.executorSessionId)
    if (!prev) {
      latestTaskBySession.set(t.executorSessionId, t)
      continue
    }
    const prevTerminal = prev.status === 'done' || prev.status === 'cancelled'
    const currTerminal = t.status === 'done' || t.status === 'cancelled'
    if (prevTerminal && !currTerminal) {
      latestTaskBySession.set(t.executorSessionId, t)
    } else if (prevTerminal === currTerminal && t.updatedAt > prev.updatedAt) {
      latestTaskBySession.set(t.executorSessionId, t)
    }
  }

  // 按 lastActiveAt 降序排列所有仍未归档的任务分支会话（排除主会话）
  const unarchivedTaskBranches: Array<{
    sessionId: string
    agentId: string
    lastActiveAt: number
    task: AutoArchiveSweepDeps['tasks'][number]
  }> = []

  for (const [sessionId, task] of latestTaskBySession.entries()) {
    if (assistantId && sessionId === assistantId) continue
    const role = getRole(sessionId)
    const histEntry = histById.get(sessionId)
    if (role === 'assistant-main' || histEntry?.role === 'assistant-main') continue
    if (histEntry?.archived) continue
    if (!histEntry) continue

    unarchivedTaskBranches.push({
      sessionId,
      agentId: getAgentId(sessionId) || histEntry.agentId || task.executorAgentId || 'mir-harness',
      lastActiveAt: histEntry.lastActiveAt,
      task
    })
  }

  unarchivedTaskBranches.sort((a, b) => b.lastActiveAt - a.lastActiveAt)

  const archivedIds: string[] = []
  for (let idx = 0; idx < unarchivedTaskBranches.length; idx += 1) {
    // 最近 BRANCH_KEEP_RECENT 条未归档分支会话保底保留
    if (idx < BRANCH_KEEP_RECENT) continue
    const item = unarchivedTaskBranches[idx]
    const { task, sessionId, agentId } = item
    if (task.status !== 'done' && task.status !== 'cancelled') continue

    const finishedAt = task.closedAt ?? task.updatedAt
    if (now - finishedAt <= BRANCH_AUTO_ARCHIVE_GRACE_MS) continue
    // 若用户最近手动取消归档或打开查看过导致 lastActiveAt 更新，同样享有 2 小时宽限保护
    if (now - item.lastActiveAt <= BRANCH_AUTO_ARCHIVE_GRACE_MS) continue
    if (viewingId && sessionId === viewingId) continue
    if (isPrompting(sessionId)) continue
    if (pendingPerms.has(sessionId)) continue

    doArchive(agentId, sessionId, true)
    archivedIds.push(sessionId)
  }

  return archivedIds
}

export function sweepAutoArchiveTaskSessions(now = Date.now()): string[] {
  try {
    const { store: s } = ensureTaskCoordinator()
    const tasks = [...s.allTasks(), ...s.archivedTasks(200)]
    const pendingPermissionSessionIds = new Set(getPendingPermissions().map((p) => p.sessionId))
    return runBranchAutoArchiveSweep({
      tasks,
      history: getAcpHistory(),
      now,
      activeAssistantSessionId: getActiveAssistantSessionId(),
      currentViewingSessionId: getCurrentViewingSessionId(),
      pendingPermissionSessionIds,
      isPrompting: (sid) => isSessionPrompting(sid),
      getSessionRole: (sid) => getSessionDetail(sid)?.role,
      getSessionAgentId: (sid) => getSessionDetail(sid)?.agentId,
      archiveSession
    })
  } catch {
    return []
  }
}

function broadcastTasksSnapshot(): void {
  const snap = getTasksSnapshot()
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.webContents.send('assistant:tasks-updated', snap)
  }
}

function handleQueueEvent(event: {
  kind: 'ready' | 'blocked' | 'invalidate'
  taskId: string
  readyAt?: number | null
  alerts?: Array<{ ticketId: string; status: string }>
}): void {
  const { outbox: o } = ensureTaskCoordinator()
  if (event.kind === 'ready' && typeof event.readyAt === 'number') {
    o.enqueue({
      kind: 'queue_wake',
      dedupeKey: `queue_wake:${event.taskId}:${event.readyAt}`,
      payload: { taskId: event.taskId, readyAt: event.readyAt }
    })
    void pumpOutbox('queue-ready')
  } else if (event.kind === 'blocked' && event.alerts?.length) {
    const sig = event.alerts.map((a) => `${a.ticketId}:${a.status}`).join(',')
    o.enqueue({
      kind: 'queue_blocked',
      dedupeKey: `queue_blocked:${event.taskId}:${sig}`,
      payload: { taskId: event.taskId, alerts: event.alerts }
    })
    void pumpOutbox('queue-blocked')
  } else if (event.kind === 'invalidate') {
    o.removeWhere(
      (e) =>
        (e.kind === 'queue_wake' || e.kind === 'queue_blocked') &&
        e.payload.taskId === event.taskId
    )
  }
}

function readWatchdogWorkerSnapshot(task: AssistantTask, now: number): WatchdogWorkerSnapshot | null {
  const workerSessionId = task.executorSessionId
  if (!workerSessionId) return null
  const detail = getSessionDetail(workerSessionId)
  const persisted = loadChatItems(workerSessionId)
  const monitorEntry = getAgentMonitorSnapshot().find((m) => m.sessionId === workerSessionId)
  const workingStartedAt = task.attempt.startedAt ?? task.updatedAt
  return {
    taskId: task.taskId,
    goal: task.goal,
    stage: task.stage,
    workerSessionId,
    now,
    workingStartedAt,
    taskUpdatedAt: task.updatedAt,
    prompting: isSessionPrompting(workerSessionId),
    live: Boolean(detail && detail.status === 'active'),
    monitorEntry: monitorEntry
      ? {
          runState: monitorEntry.runState,
          currentTool: monitorEntry.currentTool,
          lastActivityAt: monitorEntry.lastActivityAt,
          error: monitorEntry.error
        }
      : undefined,
    items: persisted?.items ?? []
  }
}

export function initTaskCoordinator(): void {
  if (initialized) return
  initialized = true
  const { store: s, outbox: o } = ensureTaskCoordinator()

  disposeAcp = addAcpEventListener((event: AcpEvent) => {
    void onAcpEvent(event)
  })

  disposeMonitor = addAgentMonitorListener((entries) => {
    onAgentMonitorUpdate(entries)
  })

  if (!tickTimer) {
    tickTimer = setInterval(() => {
      void pumpOutbox('tick')
      // 连接类 blocked 任务的自动重试巡检（单飞 + 冷却；逐任务退避/上限判定在 recovery.ts）
      void sweepRecoverableBlocked()
      const now = Date.now()
      if (now - lastArchiveSweepAt >= BRANCH_ARCHIVE_SWEEP_INTERVAL_MS) {
        lastArchiveSweepAt = now
        sweepAutoArchiveTaskSessions(now)
      }
    }, OUTBOX_TICK_MS)
    tickTimer.unref?.()
  }

  if (!watchdog) {
    watchdog = createTaskStoreWatchdog({
      store: s,
      outbox: o,
      readSessionSnapshot: readWatchdogWorkerSnapshot,
      onAlertEnqueued: () => {
        void pumpOutbox('watchdog-alert')
      }
    })
    watchdog.start()
  }

  // 启动恢复协调（延迟 1.5s，等 ACP/Remote 状态稳定）
  setTimeout(() => {
    startupReconcile()
    void pumpOutbox('startup')
  }, 1500).unref?.()
}

export function shutdownTaskCoordinator(): void {
  disposeAcp?.()
  disposeAcp = null
  disposeMonitor?.()
  disposeMonitor = null
  prevMonitorRunState.clear()
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  if (watchdog) {
    watchdog.dispose()
    watchdog = null
  }
  initialized = false
}

function onAgentMonitorUpdate(entries: AgentMonitorEntry[]): void {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  const assistantId = getActiveAssistantSessionId()
  const liveIds = new Set(entries.map((e) => e.sessionId))
  for (const existingId of [...prevMonitorRunState.keys()]) {
    if (!liveIds.has(existingId)) prevMonitorRunState.delete(existingId)
  }

  let hasAlert = false
  for (const entry of entries) {
    const prev = prevMonitorRunState.get(entry.sessionId)
    prevMonitorRunState.set(entry.sessionId, entry.runState)
    const isWorker = entry.role === 'assistant-branch' || entry.role === 'worker'
    if (!isWorker || entry.sessionId === assistantId) continue
    if (entry.runState !== 'error' || prev === 'error') continue

    const errText = (entry.error || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 240)
    const linkedTask =
      (entry.taskId ? s.getTask(entry.taskId) : undefined) ??
      s.activeTasks().find((t) => t.executorSessionId === entry.sessionId)

    o.enqueue({
      kind: 'desktop_toast',
      dedupeKey: `worker_err_toast:${entry.sessionId}:${Math.floor(entry.lastActivityAt / 1000)}`,
      payload: {
        level: 'error',
        text: `Worker「${entry.title || entry.agentName}」执行异常：${errText}`
      }
    })

    // 若没有绑定到活跃 working 任务（由 prompt-end 负责唤醒），也通过 outbox 告警让 Mir 本体感知
    if (!linkedTask || linkedTask.status !== 'working') {
      o.enqueue({
        kind: 'assistant_wake',
        dedupeKey: `worker_error:${entry.sessionId}:${Math.floor(entry.lastActivityAt / 1000)}`,
        payload: {
          kind: 'worker_error',
          ...(linkedTask ? { taskId: linkedTask.taskId } : {}),
          workerSessionId: entry.sessionId,
          text: [
            '[Worker 异常告警]',
            `workerSessionId=${entry.sessionId} | agent=${entry.agentId} | cwd=${entry.cwd}`,
            ...(linkedTask ? [`taskId=${linkedTask.taskId} | 目标=${linkedTask.goal}`] : []),
            `错误详情：${errText}`,
            '请调用 mir_agent_monitor 或 mir_read_agent 核查现场，决定是否触发重试（retry_now）或向用户汇报。'
          ].join('\n')
        }
      })
    }
    hasAlert = true
  }
  if (hasAlert) {
    void pumpOutbox('worker-error-monitor')
  }
}

export interface StartupRecoveryOutcome {
  recoverLines: string[]
  orchestratorParentIds: string[]
  /** 已达自动恢复上限、被置为 blocked(waitingOn='user') 的任务 */
  exhausted: string[]
}

/**
 * 启动恢复的「working 任务」处理（导出供自测直接验证上限语义）：
 * 原 Worker 子进程已随重启销毁，`working` 任务不可能仍在执行，因此：
 * - `recoveryCount >= MAX_RECOVERY_ATTEMPTS` → 置 `blocked(waitingOn='user')` + `recovery_exhausted`；
 * - 否则 `bumpRecovery` 后回退 `open`（**必须**保留计数，依赖 taskStore 的 recoveryCount 语义）。
 */
export function reconcileWorkingTasksOnStartup(s: TaskStore, now = Date.now()): StartupRecoveryOutcome {
  const workingOrOpen = s
    .allTasks()
    .filter((t) => t.status === 'working' || (t.status === 'open' && t.waitingOn !== 'dependency'))

  const recoverLines: string[] = []
  const orchestratorParentIds: string[] = []
  const exhausted: string[] = []

  for (const task of workingOrOpen) {
    if (task.status !== 'working') continue
    if (task.kind === 'requirement' && !task.executorSessionId) {
      orchestratorParentIds.push(task.taskId)
      continue
    }
    if (task.recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
      try {
        s.transitionTask(task.taskId, 'blocked', {
          actor: 'system',
          waitingOn: 'user',
          blockedReason: `自动恢复已达上限（${MAX_RECOVERY_ATTEMPTS}/${MAX_RECOVERY_ATTEMPTS}），需用户确认是否重派`,
          failure: { code: 'recovery_exhausted', message: 'automatic recovery limit reached', at: now }
        })
        exhausted.push(task.taskId)
      } catch {
        // ignore
      }
      continue
    }
    s.bumpRecovery(task.taskId)
    try {
      s.transitionTask(task.taskId, 'open', {
        actor: 'system',
        reason: '应用重启：原 Worker 会话进程已退出，待核查后决定是否继续'
      })
    } catch {
      // ignore
    }
    recoverLines.push(
      `- ${task.taskId} | 原状态=working | 目标=${task.goal} | 原会话=${task.executorSessionId ?? '无'}`
    )
  }

  return { recoverLines, orchestratorParentIds, exhausted }
}

export interface StartupExhaustedWakeDeps {
  store?: TaskStore
  outbox?: AssistantOutbox
  /** `reconcileWorkingTasksOnStartup` 返回的 exhausted 任务 ID 列表 */
  exhausted: readonly string[]
  now?: number
}

/**
 * 重启恢复达到上限（第 4 次重启）时的主会话唤醒：
 * 沿用 sweep 升级路径的 `dispatch_failed` 通道与文案风格，避免任务被置为
 * `blocked(waitingOn='user')` 后无人知晓（无唤醒 = 静默沉底）。
 * 返回实际入队的条目数。
 */
export function enqueueStartupExhaustedWake(deps: StartupExhaustedWakeDeps): number {
  const ids = deps.exhausted.filter((id) => typeof id === 'string' && id.trim())
  if (ids.length === 0) return 0
  const s = deps.store ?? ensureTaskCoordinator().store
  const ob = deps.outbox ?? ensureTaskCoordinator().outbox
  const now = deps.now ?? Date.now()
  const lines = ids.map((id) => {
    const t = s.getTask(id)
    if (!t) return `- ${id} | 任务记录不存在`
    return `- ${t.taskId} | 目标=${t.goal} | 原会话=${t.executorSessionId ?? '无'} | 原因=${t.blockedReason || '已达自动恢复上限'}`
  })
  const res = ob.enqueue({
    kind: 'assistant_wake',
    dedupeKey: `startup_recovery_exhausted:${Math.floor(now / 1000)}`,
    payload: {
      kind: 'dispatch_failed',
      ...(ids.length === 1 ? { taskId: ids[0] } : {}),
      text: [
        `[自动恢复失败] MIR 重启后以下任务已达自动恢复上限（${MAX_RECOVERY_ATTEMPTS}/${MAX_RECOVERY_ATTEMPTS}），已转为等待用户确认（waitingOn=user），不再自动恢复：`,
        ...lines,
        '请向用户汇报并等待指示（或由用户在看板手动重试 / 取消）。'
      ].join('\n')
    }
  })
  return res.created ? 1 : 0
}

function startupReconcile(): void {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  s.archiveClosedTasks()

  // 1. 审批请求仅存于内存，重启后将卡在 waitingOn='approval' 的任务回退为 open/working 待核查
  const livePerms = new Set(getPendingPermissions().map((p) => p.requestId))
  for (const t of s.allTasks()) {
    if (t.status === 'blocked' && t.waitingOn === 'approval') {
      const ref = t.attention?.ref
      if (ref && livePerms.has(ref)) continue
      try {
        s.transitionTask(t.taskId, 'open', {
          actor: 'system',
          reason: '应用重启后审批队列已清空，恢复待核查'
        })
      } catch {
        // ignore
      }
    }
  }

  // 2. 重启时原工作子进程已销毁，未完成的 working 任务不可能仍在执行：统计 recoveryCount，超过上限阻塞，否则生成恢复提示
  const { recoverLines, orchestratorParentIds, exhausted } = reconcileWorkingTasksOnStartup(s)

  for (const parentId of orchestratorParentIds) {
    try {
      s.reconcileParentRequirement(parentId)
    } catch {
      // ignore
    }
  }

  // 2b. 达到恢复上限的任务必须唤醒主会话（与 sweep 升级路径一致，不得静默沉底）
  if (exhausted.length > 0) {
    enqueueStartupExhaustedWake({ store: s, outbox: o, exhausted })
  }

  // 3. 补齐尚未发出就绪通知的依赖任务
  for (const task of s.allTasks()) {
    if (task.status === 'open' && task.dependsOn.length > 0) {
      s.syncDependents(task.taskId)
      if (task.waitingOn === 'assistant' && task.readyAt && !task.readyNotifiedAt) {
        o.enqueue({
          kind: 'queue_wake',
          dedupeKey: `queue_wake:${task.taskId}:${task.readyAt}`,
          payload: { taskId: task.taskId, readyAt: task.readyAt }
        })
      }
    }
  }

  if (recoverLines.length > 0) {
    const lastShutdown = readShutdownRecord(stateDir())
    const shutdownNote = lastShutdown
      ? `（上次退出原因：${lastShutdown.reason}）`
      : ''
    o.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `startup_recovery:${Date.now()}`,
      payload: {
        kind: 'startup_recovery',
        text: [
          `[系统重启恢复] MIR 刚刚重启${shutdownNote}，以下原先处于执行中的任务已回退为 open，请用 mir_read_agent 检查对应会话和工作区状态后再决定继续派发或关单：`,
          ...recoverLines
        ].join('\n')
      }
    })
  }
}

/* -------------------------------------------------------------------------- */
/* 系统环境阻塞的自动解除（Worker 恢复执行时）                                 */
/* -------------------------------------------------------------------------- */

/** 自动解除系统环境阻塞时写入 history 的统一 reason（同时用作幂等识别标记）。 */
export const SYSTEM_UNBLOCK_REASON = 'Worker 已恢复执行，自动解除系统环境阻塞'

export interface SystemBlockedRestoreOutcome {
  taskId: string
  /** 账本最终是否已处于恢复后的 working（本次完成恢复，或刚被同源的 prompt-start 恢复过） */
  restored: boolean
  /** 调用结束时的任务状态（未命中 / 未恢复时为原状态） */
  status: AssistantTaskStatus
  reason: string
}

export interface RestoreSystemBlockedDeps {
  store?: TaskStore
  outbox?: AssistantOutbox
  /** Outbox 泵送入口（自测可注入空实现） */
  pump?: (reason: string) => void
}

/**
 * 该任务是否「刚刚」被本函数自动解除过系统环境阻塞。
 *
 * 为什么需要：`prompt-start`（方案 B）与 `mir_agent_monitor(retry_now)`（方案 A）两个入口
 * 会先后命中同一个任务——`retrySessionNow` 里的 `startRun` 是 `void` 发起，可能在 bridge 拿到
 * 返回值之前就已经发出 `prompt-start` 并把任务恢复完了。靠这个判据让第二个入口如实回报
 * 「账本已是 working」，而不是谎报「没恢复」。
 */
function wasJustAutoUnblocked(task: AssistantTask): boolean {
  if (task.status !== 'working') return false
  const h = task.history
  if (h.length < 2) return false
  const last = h[h.length - 1]
  const prev = h[h.length - 2]
  return (
    prev.from === 'blocked' &&
    prev.to === 'open' &&
    prev.actor === 'system' &&
    prev.reason === SYSTEM_UNBLOCK_REASON &&
    last.from === 'open' &&
    last.to === 'working' &&
    last.actor === 'system' &&
    last.reason === SYSTEM_UNBLOCK_REASON
  )
}

/**
 * Worker 恢复执行时自动解除「系统自动写入的环境阻塞」。
 *
 * 背景：派发失败（如模型 API 402）会由 `handleDispatchFailure` 把任务写成
 * `blocked(waitingOn='environment', failure.code='dispatch_failed')`，而后续用户/助手
 * 用 `mir_agent_monitor(retry_now)` 重启会话、或直接在 Worker 会话里续话让它重新跑起来后，
 * 账本仍停在 blocked，面板一直挂「已阻塞」，且 `prompt-end` 只扫 `working` 任务导致
 * `worker_idle` 唤醒与 `lastTurn` 也丢了。本函数在 Worker 轮次真正开始（`prompt-start`）
 * 或 `retry_now` 重启成功时把这条过期的系统阻塞解除。
 *
 * 硬约束：
 * - 只动 `isSystemAutoBlockedTask` 认定的系统环境阻塞；人工 blocked / 待用户拍板（attention）/
 *   等待审批 / recovery_exhausted 一律不改状态；
 * - **不改状态机**：`TASK_TRANSITIONS.blocked` 里没有 `working`（既定约定，见 `retryBlockedTask` 注释），
 *   必须走两步 `blocked → open → working`；`failure` / `blockedReason` / `attention` 的清零由
 *   `taskStore.transitionTask` 自己完成（离开 blocked 清 failure、非 blocked 清 reason/attention）。
 * - 幂等：同一条任务重复调用不会重复流转（第二次命中 `wasJustAutoUnblocked`）。
 */
export function restoreSystemBlockedTaskOnTurnStart(
  sessionId: string,
  taskIdHint?: string,
  deps: RestoreSystemBlockedDeps = {}
): SystemBlockedRestoreOutcome | null {
  const s = deps.store ?? ensureTaskCoordinator().store
  const o = deps.outbox ?? ensureTaskCoordinator().outbox
  const pump = deps.pump ?? ((reason: string) => void pumpOutbox(reason))
  const sid = sessionId?.trim() || ''
  if (!sid) return null

  const hint = taskIdHint?.trim() || ''
  const hinted = hint ? s.getTask(hint) : undefined
  const task =
    hinted && hinted.executorSessionId === sid
      ? hinted
      : s.activeTasks().find((t) => t.executorSessionId === sid)
  if (!task) return null

  if (isSystemAutoBlockedTask(task)) {
    const taskId = task.taskId
    // 注意：getTask 返回的是 store 内部对象，transitionTask 会就地改它（blockedReason 会被清空），
    // 所以入队文案需要的旧原因必须先快照。
    const prevBlockedReason = task.blockedReason || task.failure?.message || '派发执行异常'
    try {
      // 状态机没有 blocked → working 这条边：必须先回 open（同时清掉 failure / blockedReason）
      s.transitionTask(taskId, 'open', { actor: 'system', reason: SYSTEM_UNBLOCK_REASON })
      s.transitionTask(taskId, 'working', {
        actor: 'system',
        waitingOn: 'worker',
        reason: SYSTEM_UNBLOCK_REASON
      })
    } catch {
      const after = s.getTask(taskId)
      return {
        taskId,
        restored: false,
        status: after?.status ?? task.status,
        reason: '自动解除系统阻塞失败（并发修改或状态机拒绝）'
      }
    }
    const after = s.getTask(taskId) ?? task
    o.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `system_unblocked:${taskId}:${after.revision}`,
      payload: {
        kind: 'system_unblocked',
        taskId,
        workerSessionId: sid,
        text: [
          '[系统环境阻塞已自动解除]',
          `任务 ${taskId}（${after.goal}）此前因派发/环境异常被系统标为 blocked（原因：${prevBlockedReason}），`,
          `现已随 Worker 会话 ${sid} 恢复执行自动从 blocked 回到 working。`,
          '请继续按原计划跟进该任务的产出（无需再手动改状态）。'
        ].join('')
      }
    })
    void pump('system-unblocked')
    return { taskId, restored: true, status: after.status, reason: '已自动解除系统环境阻塞，任务回到 working' }
  }

  if (wasJustAutoUnblocked(task)) {
    return { taskId: task.taskId, restored: true, status: task.status, reason: '已由本轮 prompt-start 自动恢复' }
  }

  return {
    taskId: task.taskId,
    restored: false,
    status: task.status,
    reason: '非系统自动阻塞（人工阻塞 / 待用户拍板 / 等待审批 / 带未就绪依赖），不改状态'
  }
}

/* -------------------------------------------------------------------------- */
/* ACP 事件响应                                                               */
/* -------------------------------------------------------------------------- */

async function onAcpEvent(event: AcpEvent): Promise<void> {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  const assistantId = getActiveAssistantSessionId()

  if (event.type === 'session-update') {
    const u = event.update
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      const prev = workerReplyBuffer.get(event.sessionId) ?? ''
      if (prev.length < 4000) {
        workerReplyBuffer.set(event.sessionId, prev + u.content.text)
      }
    }
    return
  }

  if (event.type === 'prompt-start') {
    if (event.sessionId !== assistantId) {
      workerReplyBuffer.set(event.sessionId, '')
      s.confirmDispatchTurnStart(event.sessionId)
      // Worker 轮次真正开始（首次派发 / retry_now 重启 / 用户在 Worker 会话里续话）：
      // 若该任务此前被**系统**写成 blocked(environment)，此时它的阻塞原因已经过期，自动解除。
      // 顺序很重要：先恢复成 working，后面 prompt-end 的 workingTasks 过滤才会命中，
      // worker_idle 唤醒与 lastTurn 才写得进去。
      restoreSystemBlockedTaskOnTurnStart(event.sessionId, event.taskId)
    }
    return
  }

  if (event.type === 'prompt-end') {
    // 若是 Mirai 自己结束轮次，立刻 pump 积压在 Outbox 里的唤醒队列
    if (event.sessionId === assistantId) {
      void pumpOutbox('assistant-turn-end')
      return
    }

    const rawReply = (workerReplyBuffer.get(event.sessionId) ?? '').trim()
    const replySnippet =
      rawReply.length > 600
        ? `${rawReply.slice(0, 600)}…（已截断，完整内容请调用 mir_read_agent 查看）`
        : rawReply
    workerReplyBuffer.delete(event.sessionId)

    const workingTasks = s
      .activeTasks()
      .filter((t) => t.status === 'working' && t.executorSessionId === event.sessionId)
    if (!workingTasks.length) return

    const cancelled = event.stopReason === 'cancelled'
    const now = Date.now()

    for (const task of workingTasks) {
      const lastTurn = {
        at: now,
        stopReason: event.stopReason,
        ...(event.error ? { error: event.error } : {}),
        ...(replySnippet ? { summary: replySnippet } : {})
      }

      if (cancelled) {
        try {
          s.transitionTask(task.taskId, 'blocked', {
            actor: 'user',
            waitingOn: 'user',
            blockedReason: '用户手动中止了 Worker 本轮执行（cancelled），等待指示下一步',
            lastTurn
          })
        } catch {
          // ignore
        }
      } else {
        // 保留 working 状态并记下 lastTurn，等待 Mirai 审阅后决定 done/blocked/继续派发
        try {
          s.transitionTask(task.taskId, 'working', {
            actor: 'system',
            reason: `worker turn ended (${event.error ? 'error' : event.stopReason ?? 'end_turn'})`,
            lastTurn
          })
        } catch {
          // ignore
        }
      }

      const throttleKey = `${event.sessionId}|${task.taskId}`
      const prevAt = lastWakeAt.get(throttleKey) ?? 0
      if (!cancelled && now - prevAt < WORKER_IDLE_THROTTLE_MS) continue
      lastWakeAt.set(throttleKey, now)

      const wakeText = buildWorkerIdleText(
        task,
        event.sessionId,
        event.stopReason,
        event.error,
        replySnippet
      )
      o.enqueue({
        kind: 'assistant_wake',
        dedupeKey: `worker_idle:${task.taskId}:${event.sessionId}:${Math.floor(now / 1000)}`,
        payload: {
          kind: cancelled ? 'worker_cancelled' : 'worker_idle',
          taskId: task.taskId,
          workerSessionId: event.sessionId,
          text: wakeText
        }
      })
    }
    void pumpOutbox('worker-prompt-end')
    return
  }

  if (event.type === 'session-removed') {
    // 计划内退出（应用更新 / 用户退出）时 ACP 正在整体销毁，会话消失属于预期：
    // 保持任务 working，让下次启动的 startupReconcile 走既有恢复路径，不要写成 blocked。
    if (isShuttingDown()) return
    const closed = handleWorkerSessionRemoved({ sessionId: event.sessionId, shuttingDown: false })
    if (closed.length) void pumpOutbox('session-removed')
    return
  }

  if (event.type === 'permission-request') {
    const req = event.request
    const task = s.activeTasks().find((t) => t.status === 'working' && t.executorSessionId === req.sessionId)
    if (!task) return
    const title = req.toolCall.title || '工具调用'
    const attention: AssistantAttention = {
      kind: 'approval',
      question: `Worker「${req.sessionId}」请求操作权限：${title}`,
      askedAt: Date.now(),
      askedBy: 'worker',
      ref: req.requestId
    }
    try {
      s.transitionTask(task.taskId, 'blocked', {
        actor: 'system',
        waitingOn: 'approval',
        blockedReason: attention.question,
        attention
      })
    } catch {
      // ignore
    }
    return
  }

  if (event.type === 'permission-resolved') {
    const waiting = s
      .activeTasks()
      .filter(
        (t) =>
          t.status === 'blocked' &&
          t.waitingOn === 'approval' &&
          t.attention?.ref === event.requestId
      )
    for (const task of waiting) {
      try {
        s.transitionTask(task.taskId, 'open', {
          actor: 'system',
          reason: `权限请求 ${event.requestId} 已处理`
        })
        s.transitionTask(task.taskId, 'working', {
          actor: 'system',
          waitingOn: 'worker',
          reason: '恢复执行'
        })
      } catch {
        // ignore
      }
    }
  }
}

export function buildWorkerIdleText(
  task: Pick<AssistantTaskView, 'taskId' | 'goal' | 'acceptance' | 'stage' | 'parentTaskId' | 'targetFiles'>,
  sessionId: string,
  stopReason: string | undefined,
  error: string | undefined,
  replySnippet: string
): string {
  const stage = task.stage ?? 'implement'
  const lines = [
    stopReason === 'cancelled' ? '[Worker 已取消]' : '[Worker 空闲通知]',
    `taskId=${task.taskId} | stage=${stage} | workerSessionId=${sessionId}`,
    `任务目标：${task.goal}`,
    ...(task.acceptance ? [`验收标准：${task.acceptance}`] : []),
    ...(task.parentTaskId ? [`父任务：${task.parentTaskId}`] : []),
    ...(task.targetFiles?.length ? [`文件边界：${task.targetFiles.join(', ')}`] : []),
    `结束原因：${error ? `error (${error})` : stopReason ?? 'end_turn'}`
  ]
  if (replySnippet) {
    lines.push(`输出摘要：${replySnippet}`)
  }
  if (stopReason === 'cancelled') {
    lines.push('用户手动中止了该 Worker 的执行。请先用 mir_read_agent 查看进度，向用户说明现状并等待指示，不要擅自重启或改派。')
    return lines.join('\n')
  }

  lines.push('请先调用 mir_read_agent 查看该 Worker 完整输出与过程记录，切勿只凭摘要做判断：')
  if (stage === 'research') {
    lines.push(
      '- 【调研阶段（research）收口引导】：核实调研报告是否给出精确文件路径、行号/符号、根因与影响面。若信息仍不足则静默续派补充；调研充分则先将本调研任务标为 done（勾选 checklist）。若后续方案明确无歧义，直接静默后台派发下一步（design 或 implement）并结束本轮，不必向用户汇报过程结论；仅当存在多方案取舍/高风险需用户拍板、调研本身即全部目标且已收口、或用户明确要求逐步汇报时，再面向用户正式汇报。'
    )
  } else if (stage === 'design') {
    lines.push(
      '- 【设计阶段（design）收口引导】：审阅设计方案是否可执行、文件边界是否清晰、风险是否评估到位。方案完备则先将本设计任务标为 done；若存在关键取舍或高风险再向用户汇报请示拍板，否则直接静默后台拆解派发 implement 任务并结束本轮，不必向用户汇报中间安排。'
    )
  } else if (stage === 'verify') {
    lines.push(
      '- 【独立验收阶段（verify）收口引导】：核对验收 Worker 的逐项检查结果与实际测试/构建输出。若全部通过，将对应 implement 任务与本 verify 任务逐项勾选 checklist 并标为 done：若后续还需合流发布则静默派发 release 任务，若整个需求已全部收口则面向用户正式汇报最终改动要点与验证证据；若发现缺陷/未通过项，保持或回退对应实现任务并整理问题清单静默续派修复，不要强行关单。'
    )
  } else if (stage === 'release') {
    lines.push(
      '- 【合流发布阶段（release）收口引导】：核对分支合并结果、全量构建/测试输出与工作区状态。确认无误后将本任务标为 done，并调用 mir_worktree(action="remove") 清理临时 worktree；确认整条任务链全部收口后，面向用户正式汇报最终结果与验证证据。'
    )
  } else {
    lines.push(
      '- 【实现阶段（implement）收口引导】：对照 acceptance 与 targetFiles 核查 Worker 真实产出与自测证据。若改动涉及多文件/核心逻辑/未充分自测，建议直接静默新派一个只读独立验收任务（stage="verify"）做交叉审查与回归测试；若有遗漏或失败，直接静默续派当前 Worker 返工（连续返工 >= 2 次仍卡住时标为 blocked 并向用户呈报拍板）；若属明确小改动且自测证据充分且整个需求已收口，逐项 check 后标为 done 再面向用户正式汇报最终结果与验证证据（若还有并行/下游任务未完成则保持静默推进）。'
    )
  }
  if (task.parentTaskId) {
    lines.push(`- 【父子任务归口】：续派下游阶段请继续传 parentTaskId=${task.parentTaskId}，保持任务树归口。`)
  } else if (stage === 'research' || stage === 'design') {
    lines.push(
      `- 【父子任务归口】：当前 ${stage} 任务尚未挂载 parentTaskId；若后续需要拆解下游实现/验收阶段，请先用 mir_task(action="create", kind="requirement") 补建顶层需求单，再用 mir_task(action="update", taskId="${task.taskId}", parentTaskId=...) 归口后继续派发。`
    )
  }
  lines.push(
    '注意：中间阶段继续派发下一步或返工时默认静默后台推进，不必向用户展开汇报过程结论；仅全部收口完成、需要用户拍板决策或用户明示逐步汇报时再面向用户正式回复。准备将任务标为 done 前，仅当确实暴露了新的长期偏好、用户纠偏、避坑经验或可复用规范时，才顺手静默写入记忆/规则，无新增则直接结单。'
  )
  return lines.join('\n')
}

/* -------------------------------------------------------------------------- */
/* Outbox 泵送与超时检查                                                       */
/* -------------------------------------------------------------------------- */

function reconcileDispatchConfirmations(): void {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  const now = Date.now()
  for (const task of s.allTasks()) {
    if (task.status !== 'working') continue
    if (task.kind === 'requirement' || !task.executorSessionId) continue
    if (!task.attempt.lastRequestId || task.attempt.confirmedAt) continue
    const startedAt = task.attempt.startedAt ?? task.updatedAt
    if (now - startedAt < DISPATCH_CONFIRM_TIMEOUT_MS) continue
    const msg = `派发给 ${task.executorSessionId ?? task.executorAgentId} 后 60 秒内未收到执行确认`
    try {
      s.transitionTask(task.taskId, 'blocked', {
        actor: 'system',
        waitingOn: 'environment',
        blockedReason: msg,
        failure: { code: 'dispatch_unconfirmed', message: msg, at: now }
      })
      o.enqueue({
        kind: 'assistant_wake',
        dedupeKey: `dispatch_unconfirmed:${task.taskId}:${task.attempt.lastRequestId}`,
        payload: {
          kind: 'dispatch_unconfirmed',
          taskId: task.taskId,
          text: `[派发超时告警] ${msg}（taskId=${task.taskId}，目标=${task.goal}），已标为 blocked，请检查 Worker 会话状态。`
        }
      })
    } catch {
      // ignore
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 连接类 blocked 任务的自动重试（单飞 + 冷却 + 逐任务退避）                     */
/* -------------------------------------------------------------------------- */

export interface RecoverySweepDeps {
  /** 假时间注入（自测用），缺省 Date.now() */
  now?: number
  /** 跳过一次全局冷却（自测 / 启动时强制巡检用） */
  force?: boolean
  store?: TaskStore
  outbox?: AssistantOutbox
  /** 会话是否仍然可用；缺省读 ACP 内存态 */
  isSessionLive?: (sessionId: string) => boolean
  /** 重派入口；缺省真实的 dispatchAssistantTask（自测可注入替身） */
  dispatch?: (params: DispatchTaskParams) => Promise<DispatchTaskResult>
  /** Outbox 泵送入口；缺省真实 pumpOutbox（自测可注入空实现） */
  pump?: (reason: string) => void
}

export interface RecoverySweepResult {
  retried: string[]
  escalated: string[]
  skipped: number
}

function defaultSessionLive(sessionId: string): boolean {
  const detail = getSessionDetail(sessionId)
  return Boolean(detail && detail.status !== 'closed')
}

function shortFailureMessage(task: AssistantTask): string {
  const raw = task.failure?.message || task.blockedReason || '未知原因'
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200)
}

function buildAutoRetryPrompt(
  task: AssistantTask,
  decision: BlockedRecoveryDecision,
  oldSessionId: string | null
): string {
  const lines = [
    `[自动重试 ${decision.attempt}/${decision.maxAttempts}] 上一轮因连接类失败被阻塞（${decision.reason}：${shortFailureMessage(task)}），系统已自动重新派发本任务，无需向用户重复汇报。`,
    `任务目标：${task.goal}`
  ]
  if (task.acceptance) lines.push(`验收标准：${task.acceptance}`)
  if (task.parentTaskId) lines.push(`父任务：${task.parentTaskId}`)
  if (task.targetFiles?.length) lines.push(`文件边界：${task.targetFiles.join(', ')}`)
  if (task.checklist.length > 0) {
    lines.push(
      `Checklist 进度：${task.checklist.filter((c) => c.done).length}/${task.checklist.length}（未完成：${task.checklist
        .filter((c) => !c.done)
        .slice(0, 5)
        .map((c) => c.text)
        .join('、') || '无'}）`
    )
  }
  if (oldSessionId) {
    lines.push(
      `上一轮会话记录仍可在本地读回：mir_read_agent(sessionId="${oldSessionId}")（若需接着原有进度干活）。`
    )
  }
  lines.push('请先确认工作区当前状态再继续，避免重复已完成的工作。')
  return lines.join('\n')
}

/**
 * 自动重试巡检（由 30s tickTimer 驱动，单飞 + 全局冷却）：
 * 1. 候选：`status==='blocked' && waitingOn==='environment'` 且分类器判为 retryable；
 * 2. 退避未到 → 跳过（退避时长按 `recoveryCount` 取：30s → 2min → 8min）；
 * 3. `recoveryCount >= maxAttempts` → 升级为 `blocked(waitingOn='user')` 并唤醒主会话；
 * 4. 否则：清理已失效会话 → `blocked → open` → bumpRecovery → 重新派发 → 入队 auto_retry 唤醒。
 *
 * 注意：绝不调用 `retrySessionNow`（重启后会话已不存在，必然抛错）。
 */
export async function sweepRecoverableBlocked(deps: RecoverySweepDeps = {}): Promise<RecoverySweepResult> {
  if (recoverySweepInFlight) return recoverySweepInFlight
  const run = (async (): Promise<RecoverySweepResult> => {
    // 顶层 try/catch：本函数由 30s tickTimer 以 `void sweepRecoverableBlocked()` 调用，
    // 仓库无全局 unhandledRejection 处理，任何抛错都会变成未处理 rejection（参照 pumpOutbox 模式）。
    try {
      const now = deps.now ?? Date.now()
      const empty: RecoverySweepResult = { retried: [], escalated: [], skipped: 0 }
      // 计划内退出中不做任何重派（重启后由 startupReconcile 接管）
      if (isShuttingDown()) return empty
      if (!deps.force && now - lastRecoverySweepAt < RECOVERY_SWEEP_COOLDOWN_MS) return empty
      lastRecoverySweepAt = now

      const s = deps.store ?? ensureTaskCoordinator().store
      const ob = deps.outbox ?? ensureTaskCoordinator().outbox
      const isSessionLive = deps.isSessionLive ?? defaultSessionLive
      const dispatch = deps.dispatch ?? dispatchAssistantTask
      const pump = deps.pump ?? ((reason: string) => void pumpOutbox(reason))
      const result: RecoverySweepResult = { retried: [], escalated: [], skipped: 0 }

      for (const task of s.allTasks()) {
        if (task.status !== 'blocked') continue
        const decision = decideBlockedRecovery(task, now)
        if (decision.action === 'skip') {
          result.skipped += 1
          continue
        }

        if (decision.action === 'escalate') {
          if (escalateBlockedTask(s, ob, task, decision, now)) result.escalated.push(task.taskId)
          else result.skipped += 1
          continue
        }

        const outcome = await retryBlockedTask(s, ob, task, decision, now, isSessionLive, dispatch, pump)
        if (outcome === 'retried') result.retried.push(task.taskId)
        else if (outcome === 'escalated') result.escalated.push(task.taskId)
        else result.skipped += 1
      }

      if (result.escalated.length > 0) pump('recovery-escalated')
      return result
    } catch (err) {
      console.warn('[taskCoordinator] sweepRecoverableBlocked failed:', err)
      return { retried: [], escalated: [], skipped: 0 }
    }
  })()
  recoverySweepInFlight = run.finally(() => {
    recoverySweepInFlight = null
  })
  return recoverySweepInFlight
}

/** 重试次数耗尽（或结构性缺失无法重派）：升为 blocked(waitingOn='user') 并唤醒主会话。 */
function escalateBlockedTask(
  s: TaskStore,
  ob: AssistantOutbox,
  task: AssistantTask,
  decision: BlockedRecoveryDecision,
  now: number,
  overrideReason?: string
): boolean {
  const lastMsg = shortFailureMessage(task)
  const blockedReason =
    overrideReason ??
    `自动重试 ${decision.maxAttempts} 次仍失败（最后一次：${lastMsg}）`
  try {
    // 状态机里 blocked 没有自环，先回 open 再进 blocked(waitingOn='user') 以保留完整 history
    s.transitionTask(task.taskId, 'open', {
      actor: 'system',
      reason: '自动重试已耗尽，转人工确认'
    })
    s.transitionTask(task.taskId, 'blocked', {
      actor: 'system',
      waitingOn: 'user',
      blockedReason,
      failure: { code: 'recovery_exhausted', message: lastMsg, at: now }
    })
  } catch {
    return false
  }
  ob.enqueue({
    kind: 'assistant_wake',
    dedupeKey: `recovery_exhausted:${task.taskId}:${decision.maxAttempts}:${Math.floor(now / 1000)}`,
    payload: {
      kind: 'dispatch_failed',
      taskId: task.taskId,
      ...(task.executorSessionId ? { workerSessionId: task.executorSessionId } : {}),
      text: `[自动恢复失败] 任务 ${task.taskId}（${task.goal}）已自动重试 ${decision.maxAttempts} 次仍失败，已转为等待用户确认（waitingOn=user），不再自动重试。最后一次失败：${lastMsg}。请向用户汇报并等待指示（或由用户手动重试/取消）。`
    }
  })
  return true
}

async function retryBlockedTask(
  s: TaskStore,
  ob: AssistantOutbox,
  task: AssistantTask,
  decision: BlockedRecoveryDecision,
  now: number,
  isSessionLive: (sessionId: string) => boolean,
  dispatch: (params: DispatchTaskParams) => Promise<DispatchTaskResult>,
  pump: (reason: string) => void
): Promise<'retried' | 'escalated' | 'skipped'> {
  // 无工作目录时无法新建会话（会命中 workspace_missing）→ 直接转人工，不浪费重试次数
  if (!task.executorCwd) {
    const done = escalateBlockedTask(
      s,
      ob,
      task,
      decision,
      now,
      '自动重试中止：任务缺少工作目录（executorCwd），需人工重新派发'
    )
    if (done) pump('recovery-escalated')
    return done ? 'escalated' : 'skipped'
  }

  const oldSessionId = task.executorSessionId
  // 已失效的会话必须先摘掉，否则 dispatchAssistantTask 会命中 session_missing 直接早退
  if (oldSessionId && !isSessionLive(oldSessionId)) {
    try {
      s.updateTask(task.taskId, { executorSessionId: null })
    } catch {
      // ignore
    }
  }

  // 状态机不允许 blocked 直接 working，必须先 blocked → open
  try {
    s.transitionTask(task.taskId, 'open', {
      actor: 'system',
      reason: `自动重试（连接类失败）第 ${decision.attempt}/${decision.maxAttempts} 次：${decision.reason}`
    })
  } catch {
    return 'skipped'
  }
  s.bumpRecovery(task.taskId)

  const opened = s.getTask(task.taskId)
  const queueToken = opened ? s.queueTokenFor(opened) : null
  const prompt = buildAutoRetryPrompt(task, decision, oldSessionId)

  let res: DispatchTaskResult
  try {
    res = await dispatch({
      taskId: task.taskId,
      prompt,
      cwd: task.executorCwd,
      agentId: task.executorAgentId,
      ...(queueToken ? { queueToken } : {})
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res = { ok: false, code: 'dispatch_failed', message: msg }
  }

  if (!res.ok) {
    // 重派失败：写回 blocked（保留 recoveryCount，等下一次退避再试或最终升级）
    try {
      s.transitionTask(task.taskId, 'blocked', {
        actor: 'system',
        waitingOn: 'environment',
        blockedReason: `自动重试派发失败：${res.message}`,
        failure: { code: res.code || 'dispatch_failed', message: res.message, at: now }
      })
    } catch {
      // ignore
    }
    // 若这次的新失败已经不可重试（fatal / needs_human），直接转人工并唤醒，避免静默沉底
    const blockedAgain = s.getTask(task.taskId)
    const reclass = blockedAgain ? classifyDispatchFailure(blockedAgain) : null
    if (reclass && reclass.cls !== 'retryable') {
      const escalated = escalateBlockedTask(
        s,
        ob,
        task,
        decision,
        now,
        `自动重试派发失败且不可重试：${res.message}`
      )
      if (escalated) pump('recovery-escalated')
      return escalated ? 'escalated' : 'skipped'
    }
    return 'skipped'
  }

  ob.enqueue({
    kind: 'assistant_wake',
    dedupeKey: `auto_retry:${task.taskId}:${decision.attempt}:${Math.floor(now / 1000)}`,
    payload: {
      kind: 'auto_retry',
      taskId: task.taskId,
      ...(res.sessionId ? { workerSessionId: res.sessionId } : {}),
      text: `[自动重试已恢复] 任务 ${task.taskId}（${task.goal}）因连接类失败（${decision.reason}）被阻塞，系统已自动重新派发（第 ${decision.attempt}/${decision.maxAttempts} 次）。${oldSessionId ? `旧会话：${oldSessionId}（可用 mir_read_agent 读回进度）；` : ''}新会话：${res.sessionId ?? '未知'}。无需向用户汇报过程，继续按正常流程跟进即可。`
    }
  })
  void pump('auto-retry')
  return 'retried'
}

/* -------------------------------------------------------------------------- */
/* 被取代的 blocked 兄弟步骤自动收敛                                             */
/* -------------------------------------------------------------------------- */

export interface SupersedeSiblingsDeps {
  store?: TaskStore
  newTaskId: string
  parentTaskId: string | null | undefined
  isSessionLive?: (sessionId: string) => boolean
}

/**
 * 同一 `parentTaskId` 下被「等价新步骤」取代的 blocked 兄弟步骤自动收敛为 cancelled：
 * 只收敛「连接类/派发类失败」且原会话已失效的步骤（这些步骤从未真正跑起来，收敛不丢产出），
 * 避免旧 blocked 步骤永久计入父任务 rollup 的 blockedCount。
 */
export function supersedeBlockedSiblings(deps: SupersedeSiblingsDeps): string[] {
  const parentTaskId = deps.parentTaskId?.trim()
  if (!parentTaskId) return []
  const s = deps.store ?? ensureTaskCoordinator().store
  const isSessionLive = deps.isSessionLive ?? defaultSessionLive
  const superseded: string[] = []
  for (const sibling of s.allTasks()) {
    if (sibling.taskId === deps.newTaskId) continue
    if (sibling.parentTaskId !== parentTaskId) continue
    if (!isSupersedableBlockedTask(sibling, isSessionLive)) continue
    const reason = `被等价新步骤 ${deps.newTaskId} 取代`
    try {
      s.transitionTask(sibling.taskId, 'cancelled', {
        actor: 'system',
        reason,
        resolution: { kind: 'cancelled', reason, supersededBy: deps.newTaskId },
        waiver: `被等价新步骤 ${deps.newTaskId} 取代，自动收敛（无需完成 checklist）`
      })
      superseded.push(sibling.taskId)
    } catch {
      // 单个兄弟收敛失败不影响新步骤派发
    }
  }
  return superseded
}

export function pumpOutbox(reason = 'manual'): Promise<void> {
  if (pumping) {
    pumpAgain = true
    return pumping
  }
  const run = (async () => {
    try {
      do {
        pumpAgain = false
        await doPumpOutbox()
      } while (pumpAgain)
    } catch (err) {
      console.warn(`[taskCoordinator] pumpOutbox(${reason}) failed:`, err)
    }
  })()
  pumping = run.finally(() => {
    pumping = null
    if (pumpAgain) {
      pumpAgain = false
      void pumpOutbox('follow-up')
    }
  })
  return pumping
}

async function resolveLivePrimaryAssistantSession(): Promise<string | null> {
  let assistantSessionId = getActiveAssistantSessionId()
  if (!assistantSessionId) {
    try {
      assistantSessionId = await ensurePrimaryAssistantSession()
    } catch {
      return null
    }
  }
  if (!assistantSessionId) return null
  const acpState = getAcpState()
  let live = acpState.sessions.find((ses) => ses.sessionId === assistantSessionId && ses.status === 'active')
  if (!live) {
    try {
      assistantSessionId = await ensurePrimaryAssistantSession()
      live = getAcpState().sessions.find((ses) => ses.sessionId === assistantSessionId && ses.status === 'active')
    } catch {
      return null
    }
  }
  return live ? assistantSessionId : null
}

async function deliverNonWakeEntry(entry: OutboxEntry): Promise<'ok' | 'defer'> {
  if (entry.kind === 'remote_notice') {
    // 兼容历史遗留 outbox 记录：不再向远程通道广播内部任务通知，直接消费掉
    return 'ok'
  }

  if (entry.kind === 'desktop_toast') {
    const text = String(entry.payload.text ?? '')
    const level = String(entry.payload.level ?? 'info')
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      win.webContents.send('assistant:toast', { text, level })
    }
    return 'ok'
  }

  return 'ok'
}

async function doPumpOutbox(): Promise<void> {
  reconcileDispatchConfirmations()
  const { store: s, outbox: o } = ensureTaskCoordinator()
  await pumpOutboxEntries({
    outbox: o,
    store: s,
    resolvePrimarySession: resolveLivePrimaryAssistantSession,
    isSessionPrompting,
    sendPrompt: async (sessionId, prompt, meta) => {
      await sendAcpPrompt(sessionId, prompt, {
        ...meta,
        ...(meta.wakeKind === 'ingress_event'
          ? {
              wakeKind: 'ingress_event',
              ...(meta.replyPolicy ? { replyPolicy: meta.replyPolicy } : {}),
              ...(typeof meta.silent === 'boolean' ? { silent: meta.silent } : {})
            }
          : {})
      })
    },
    deliverNonWake: deliverNonWakeEntry
  })
}

/* -------------------------------------------------------------------------- */
/* 派发预检与异步执行（供 mir_task_dispatch & UI 调用）                         */
/* -------------------------------------------------------------------------- */

export function verifyDirectory(cwd: string): string | null {
  if (!cwd) return '未指定工作目录 cwd'
  if (!isAbsolute(cwd)) return `工作目录必须是绝对路径：${cwd}`
  if (!existsSync(cwd)) return `目录不存在：${cwd}`
  try {
    const st = statSync(cwd)
    if (!st.isDirectory()) return `路径不是目录：${cwd}`
    accessSync(cwd, fsConstants.R_OK | fsConstants.X_OK)
    return null
  } catch {
    return `目录不可访问：${cwd}`
  }
}

/**
 * 派发失败时回滚「本次新建」的任务记录。
 *
 * 不变量：
 * 1. 只能用于本次刚 createTask 出来的任务（调用方一律用 isNewTask 守卫，绝不能对 user/其他流程
 *    传入的既有 taskId 调用，否则会误取消存量任务并污染其 history）；
 * 2. 只回滚「还没真正派发过」的任务：status 仍为 open（一旦进入 working 就不再回滚）且 attempt 未落账。
 *    注意这里故意不用 `executorSessionId` 做门槛：createTask 会把调用方传入的 sessionId（尚未校验存在性）
 *    直接写进 executorSessionId，若拿它做门槛，就会让「sessionId 不存在 → session_missing」这类
 *    失败路径回滚不了；真正代表「已绑定会话并派发过」的信号是 status 离开 open / attempt 落账。
 * 3. 必须传 waiver —— checklistCloseCheck 对未勾选 checklist 的 cancelled 会抛 checklist_pending；
 * 4. 用 transitionTask（自带 history / 父需求联动 / 依赖同步）而非 cascadeCancel（会级联取消下游）。
 */
function rollbackNewTask(taskId: string, reason: string): void {
  try {
    const { store: s } = ensureTaskCoordinator()
    const task = s.getTask(taskId)
    if (!task || task.status !== 'open') return
    if (task.attempt.count > 0 || task.attempt.lastRequestId) return
    s.transitionTask(taskId, 'cancelled', {
      actor: 'system',
      reason: `派发失败自动回滚：${reason}`,
      resolution: { kind: 'dispatch_rollback', reason },
      waiver: '派发未成功，自动回滚取消（无需完成 checklist）'
    })
  } catch (err) {
    // 回滚本身失败不应掩盖原始派发错误（仅 debug 级记录）
    console.debug('[taskCoordinator] rollbackNewTask failed:', taskId, err)
  }
}

export interface DispatchFailureHandling {
  store?: TaskStore
  outbox?: AssistantOutbox
  taskId: string
  requestId: string
  sessionId: string
  message: string
  now?: number
  /** 缺省取进程级 isShuttingDown()；自测可显式传入 */
  shuttingDown?: boolean
  shutdownReason?: string
  /** Outbox 泵送入口（自测可注入空实现） */
  pump?: (reason: string) => void
}

/**
 * 派发异步执行失败（`sendAcpPrompt` reject）的统一处理：
 *
 * - **计划内退出（`shuttingDown=true`）**：`shutdownAcp()` 会 kill 掉 agent 子进程，挂起中的 prompt
 *   必然以 `ACP connection closed` reject。此时绝不能写成 `blocked`：重启后的 `startupReconcile`
 *   只扫 `working` / `open`，写成 blocked 会让任务永久沉底（既无 startup_recovery 唤醒，
 *   也不在 watchdog 巡检候选集）。因此保持 `working`，仅记 `lastTurn.stopReason='process_exit'`，
 *   交给下次启动的 `working → open + startup_recovery` 路径。
 * - **真实派发失败**：写 `blocked(waitingOn='environment')` + `failure.code='dispatch_failed'`
 *   并唤醒主会话（后续可由 sweepRecoverableBlocked 自动重试）。
 */
export function handleDispatchFailure(input: DispatchFailureHandling): 'kept_working' | 'blocked' | 'ignored' {
  const store = input.store ?? ensureTaskCoordinator().store
  const ob = input.outbox ?? ensureTaskCoordinator().outbox
  const pump = input.pump ?? ((reason: string) => void pumpOutbox(reason))
  const now = input.now ?? Date.now()
  const current = store.getTask(input.taskId)
  if (!current || current.status !== 'working' || current.attempt.lastRequestId !== input.requestId) {
    return 'ignored'
  }

  const shuttingDown = input.shuttingDown ?? isShuttingDown()
  if (shuttingDown) {
    try {
      store.transitionTask(input.taskId, 'working', {
        actor: 'system',
        reason: `进程退出中（${input.shutdownReason ?? getShutdownReason()}），保持 working 交由重启恢复`,
        lastTurn: { at: now, stopReason: 'process_exit', error: input.message }
      })
      return 'kept_working'
    } catch {
      return 'ignored'
    }
  }

  try {
    store.transitionTask(input.taskId, 'blocked', {
      actor: 'system',
      waitingOn: 'environment',
      blockedReason: `派发执行异常：${input.message}`,
      failure: { code: 'dispatch_failed', message: input.message, at: now }
    })
    ob.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `dispatch_err:${input.taskId}:${input.requestId}`,
      payload: {
        kind: 'dispatch_failed',
        taskId: input.taskId,
        text: `[派发失败] 任务 ${input.taskId}（${current.goal}）向 ${input.sessionId} 发送失败：${input.message}`
      }
    })
    pump('dispatch-error')
    return 'blocked'
  } catch {
    return 'ignored'
  }
}

export interface WorkerSessionRemovedInput {
  store?: TaskStore
  outbox?: AssistantOutbox
  sessionId: string
  shuttingDown?: boolean
}

/**
 * Worker 会话被关闭/断开时的任务回写。计划内退出时直接跳过（会话消失是预期行为，
 * 保持 working 交给下次启动的 startupReconcile）。返回实际被置为 blocked 的 taskId。
 */
export function handleWorkerSessionRemoved(input: WorkerSessionRemovedInput): string[] {
  if (input.shuttingDown ?? isShuttingDown()) return []
  const store = input.store ?? ensureTaskCoordinator().store
  const ob = input.outbox ?? ensureTaskCoordinator().outbox
  const workingTasks = store
    .activeTasks()
    .filter((t) => t.status === 'working' && t.executorSessionId === input.sessionId)
  const blockedIds: string[] = []
  for (const task of workingTasks) {
    try {
      store.transitionTask(task.taskId, 'blocked', {
        actor: 'system',
        waitingOn: 'environment',
        blockedReason: `Worker 会话（${input.sessionId}）已关闭或断开`,
        failure: {
          code: 'session_removed',
          message: `worker session ${input.sessionId} closed`,
          at: Date.now()
        }
      })
      blockedIds.push(task.taskId)
    } catch {
      // ignore
    }
    ob.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `worker_closed:${task.taskId}:${input.sessionId}`,
      payload: {
        kind: 'worker_closed',
        taskId: task.taskId,
        text: `[Worker 已关闭] 会话 ${input.sessionId} 已关闭，任务 ${task.taskId}（${task.goal}）已标为 blocked，请确认是否已产出结果或需重新指派。`
      }
    })
  }
  return blockedIds
}

/**
 * 任务状态门禁（task_missing / task_closed / task_blocked / task_paused）。
 *
 * 错误码优先级：对既有 taskId 必须先跑本门禁，再做 cwd 预检，否则
 * paused / blocked / 终态的任务在不传 cwd 时会被误报为 workspace_missing（诊断误导）。
 */
function taskStatusGate(task: AssistantTask | undefined, taskId: string): { code: string; message: string } | null {
  if (!task) {
    return { code: 'task_missing', message: `任务不存在：${taskId}` }
  }
  if (isTerminalStatus(task.status)) {
    return { code: 'task_closed', message: `任务 ${taskId} 已处于终态（${task.status}），请先重开或新建任务` }
  }
  if (task.status === 'blocked') {
    return { code: 'task_blocked', message: `任务 ${taskId} 处于阻塞态（${task.blockedReason}），请先解除阻塞再派发` }
  }
  if (task.status === 'paused') {
    return { code: 'task_paused', message: `任务 ${taskId} 已暂停（paused），请先恢复任务后再派发` }
  }
  return null
}

export interface DispatchTaskParams {
  taskId?: string
  goal?: string
  acceptance?: string
  kind?: AssistantTaskKind
  stage?: AssistantTaskStage
  parentTaskId?: string
  relatedTaskIds?: string[]
  targetFiles?: string[]
  checklist?: unknown
  dependsOn?: string[]
  agentId?: string
  sessionId?: string
  cwd?: string
  prompt: string
  note?: string
  queueToken?: string
}

export interface DispatchParentHintInput {
  isNewTask: boolean
  taskId: string
  kind?: AssistantTaskKind
  parentTaskId?: string | null
  activeTasks: ReadonlyArray<Pick<AssistantTask, 'taskId' | 'goal' | 'kind' | 'status' | 'parentTaskId' | 'updatedAt'>>
}

export function buildDispatchParentHint(input: DispatchParentHintInput): string | undefined {
  if (!input.isNewTask) return undefined
  if (input.parentTaskId?.trim()) return undefined
  if (input.kind === 'requirement') return undefined

  const activeReqs = input.activeTasks
    .filter((t) => !isTerminalStatus(t.status) && t.kind === 'requirement' && t.taskId !== input.taskId)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const orphanPeers = input.activeTasks.filter(
    (t) => !isTerminalStatus(t.status) && t.kind !== 'requirement' && !t.parentTaskId
  )
  const hasCurrentInOrphans = orphanPeers.some((t) => t.taskId === input.taskId)
  const orphanCount = hasCurrentInOrphans ? orphanPeers.length : orphanPeers.length + 1

  const hints: string[] = []
  if (activeReqs.length > 0) {
    const reqSummary = activeReqs
      .slice(0, 2)
      .map((r) => `${r.taskId}（${r.goal.slice(0, 36)}${r.goal.length > 36 ? '…' : ''}）`)
      .join('、')
    hints.push(`当前存在未终态顶层需求单：${reqSummary}`)
  }
  if (orphanCount >= 2) {
    hints.push(`当前热存共有 ${orphanCount} 个未终态且无 parentTaskId 的平级活跃任务`)
  }
  if (hints.length === 0) return undefined

  return `【父子归口提示】${hints.join('；')}。若本次任务属于某个多阶段需求或并行拆解的一环，请调用 mir_task(action="update", taskId="${input.taskId}", parentTaskId="<requirementTaskId>") 归口（若尚未建需求单可先 mir_task(action="create", kind="requirement")；确属独立单点小任务可忽略）。`
}

export interface DispatchTaskResult {
  ok: boolean
  dispatched?: boolean
  code?: string
  message: string
  parentHint?: string
  task?: AssistantTaskView
  sessionId?: string
  requestId?: string
}

export async function dispatchAssistantTask(params: DispatchTaskParams): Promise<DispatchTaskResult> {
  const { store: s } = ensureTaskCoordinator()
  const assistantId = getActiveAssistantSessionId()

  const promptText = params.prompt.trim()
  if (!promptText) {
    return { ok: false, code: 'prompt_empty', message: '派发指令 prompt 不能为空' }
  }

  // 0. 既有任务先过状态门禁（错误码优先级最高：paused/blocked/终态不得被 workspace_missing 掩盖）。
  //    task_missing（传了不存在的 taskId）同样在这里先行返回，不前移也不后置。
  const requestedTaskId = params.taskId?.trim() || ''
  const existingTask = requestedTaskId ? s.getTask(requestedTaskId) : undefined
  if (requestedTaskId) {
    const gate = taskStatusGate(existingTask, requestedTaskId)
    if (gate) return { ok: false, ...gate }
  }

  // 0b. cwd 预检：对新建任务必须发生在 createTask 之前——createTask 内部 save() 会立即落盘，
  //     若校验失败发生在其后，就会在任务库里永久留下一条无人认领的 open 孤儿记录（详情页挂在「待派发」）；
  //     对既有任务，此时已过状态门禁，错误码优先级与原有实现一致。
  // 与下文「3. 确定并预检目标 Worker 会话」的分支条件保持一致：
  // 显式传 sessionId 或任务已绑定 executorSessionId 时复用既有会话，不需要 cwd。
  const reusesSession = Boolean(params.sessionId?.trim() || existingTask?.executorSessionId)
  const effectiveCwd = params.cwd?.trim() || existingTask?.executorCwd || ''
  if (!reusesSession) {
    const cwdProblem = verifyDirectory(effectiveCwd)
    if (cwdProblem) {
      return {
        ok: false,
        code: 'workspace_missing',
        message: `创建 Worker 会话失败：${cwdProblem}。请传 cwd=目标项目（或 worktree）的绝对路径，或传 sessionId 复用已有 Worker 会话。`
      }
    }
  }

  // 1. 获取或新建任务；createTask 之后的任何早退/异常都必须回滚本次新建的记录
  const isNewTask = !requestedTaskId
  let taskId = requestedTaskId
  let targetSessionId = ''
  let targetAgentId = ''
  let targetCwd = ''
  let attemptCount = 0

  const bail = (code: string, message: string): DispatchTaskResult => {
    if (isNewTask) rollbackNewTask(taskId, `${code}：${message}`)
    return { ok: false, code, message }
  }

  try {
    if (isNewTask) {
      const goal = params.goal?.trim() || promptText.slice(0, 140)
      const parentTaskId = params.parentTaskId?.trim() || null
      const created = s.createTask({
        goal,
        acceptance: params.acceptance,
        kind: params.kind ?? (parentTaskId ? 'step' : undefined),
        stage: params.stage,
        parentTaskId,
        relatedTaskIds: params.relatedTaskIds,
        targetFiles: params.targetFiles,
        checklist: params.checklist,
        dependsOn: params.dependsOn,
        executorAgentId: params.agentId?.trim() || 'mir-harness',
        executorSessionId: params.sessionId?.trim() || null,
        executorCwd: params.cwd?.trim() || null
      })
      taskId = created.taskId
    }

    const task = s.getTask(taskId)
    if (!task) {
      return bail('task_missing', `任务不存在：${taskId}`)
    }
    // 既有任务的状态门禁已在步骤 0 完成（中间无 await，状态不会变）；
    // 新建任务刚 createTask 出来必为 open，此处保留门禁作二道防线。
    const statusGate = taskStatusGate(task, taskId)
    if (statusGate) {
      return bail(statusGate.code, statusGate.message)
    }

    // 2. 依赖门禁与 queueToken 校验
    if (task.dependsOn.length > 0) {
      const qInfo = s.queueInfo(task)
      if (task.waitingOn === 'dependency') {
        return bail('task_not_ready', `任务 ${taskId} 尚未就绪：${qInfo.queueText}`)
      }
      const expectedToken = s.queueTokenFor(task)
      if (task.status === 'open' && expectedToken && params.queueToken?.trim() !== expectedToken) {
        return bail(
          'queue_token_mismatch',
          `任务 ${taskId} 有前置依赖，派发必须提供最新 queueToken（当前期望：${expectedToken}）`
        )
      }
    }

    // 3. 确定并预检目标 Worker 会话
    targetSessionId = params.sessionId?.trim() || task.executorSessionId || ''
    targetAgentId = params.agentId?.trim() || task.executorAgentId || 'mir-harness'
    targetCwd = params.cwd?.trim() || task.executorCwd || ''
    attemptCount = task.attempt.count
    const taskTitle = sanitizePromptForTitle(task.goal) || undefined

    if (targetSessionId) {
      if (assistantId && targetSessionId === assistantId) {
        return bail('cannot_dispatch_self', '不能把任务派发给 Mirai 主会话自身')
      }
      const detail = getSessionDetail(targetSessionId)
      if (!detail || detail.status === 'closed') {
        return bail('session_missing', `目标 ACP 会话未打开或已关闭：${targetSessionId}`)
      }
      if (detail.role === 'assistant-main') {
        return bail('cannot_dispatch_self', '不能把任务派发给 Mirai 主会话')
      }
      if (isSessionPrompting(targetSessionId)) {
        return bail(
          'worker_busy',
          `目标 Worker 会话 ${targetSessionId} 正在执行任务中（prompting）。请改用 dependsOn 建立后续依赖，或等待其完成后再派发。`
        )
      }
      if (taskTitle) {
        setSessionTaskTitle(targetSessionId, taskTitle)
      }
      targetAgentId = detail.agentId
      targetCwd = detail.cwd
    } else {
      // 二道防线：cwd 预检已前置，这里保留兜底校验
      const cwdProblem = verifyDirectory(targetCwd)
      if (cwdProblem) {
        return bail('workspace_missing', `创建 Worker 会话失败：${cwdProblem}`)
      }
      const role = targetAgentId === 'mir-harness' ? 'assistant-branch' : 'worker'
      const createdSession = await createAcpSession(targetAgentId, targetCwd, {
        role,
        origin: 'assistant',
        ...(taskTitle ? { title: taskTitle } : {}),
        skipAutoTitle: true
      })
      targetSessionId = createdSession.sessionId
      targetAgentId = createdSession.agentId
      targetCwd = createdSession.cwd
    }

    // 4. 先落盘状态为 working，再异步启动 sendAcpPrompt
    //    （本段也必须在 try 内：transitionTask / toView 抛错同样会留下 open 残留任务）
    const requestId = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const startedAt = Date.now()
    const updated = s.transitionTask(taskId, 'working', {
      actor: 'assistant',
      reason: 'dispatched to worker',
      waitingOn: 'worker',
      executorAgentId: targetAgentId,
      executorSessionId: targetSessionId,
      executorCwd: targetCwd,
      attempt: {
        count: attemptCount + 1,
        lastRequestId: requestId,
        startedAt,
        confirmedAt: null
      }
    })

    // 异步执行，不 await prompt 结果；失败由 ACP 事件和 catch 兜底回写状态
    void sendAcpPrompt(targetSessionId, [{ type: 'text', text: promptText }], {
      source: 'worker-dispatch',
      taskId,
      wakeLabel: `已派发任务：${updated.goal.slice(0, 60)}${updated.goal.length > 60 ? '…' : ''}`
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      handleDispatchFailure({
        taskId,
        requestId,
        sessionId: targetSessionId,
        message: msg,
        shuttingDown: isShuttingDown(),
        shutdownReason: getShutdownReason()
      })
    })

    // 5. 普通派发保持静默，不再弹出桌面 Toast 或广播远程通道（仅异常/告警才提醒用户）
    // 5b. 新步骤派发成功（此时不会再回滚）后，把同父任务下已被取代的 blocked 兄弟步骤收敛为 cancelled
    if (updated.parentTaskId) {
      try {
        supersedeBlockedSiblings({ newTaskId: updated.taskId, parentTaskId: updated.parentTaskId })
      } catch {
        // 收敛失败不影响本次派发
      }
    }
    const parentHint = buildDispatchParentHint({
      isNewTask,
      taskId,
      kind: updated.kind,
      parentTaskId: updated.parentTaskId,
      activeTasks: s.allTasks()
    })
    const baseMessage = `已异步派发任务 ${taskId}（stage=${updated.stage ?? 'implement'}）至 ${targetAgentId}（会话 ${targetSessionId}）。若本轮是收到用户新消息后的首次派发，请简短回复用户已开始后台处理后再结束轮次；若本轮是后台 Worker 唤醒后的中间阶段续派且无需用户决策，请保持静默直接结束当前轮次等待系统唤醒。`
    return {
      ok: true,
      dispatched: true,
      task: s.toView(updated),
      sessionId: targetSessionId,
      requestId,
      ...(parentHint ? { parentHint } : {}),
      message: parentHint ? `${baseMessage}\n${parentHint}` : baseMessage
    }
  } catch (err) {
    // 会话创建 / working 落盘 / 视图构建等任何前置步骤抛错：
    // 回滚本次新建的（仍为 open 的）任务后再向上抛，避免孤儿记录（原错误不得被吞掉）
    if (isNewTask) rollbackNewTask(taskId, err instanceof Error ? err.message : String(err))
    throw err
  }
}

const READ_AGENT_DEFAULT_MAX_CHARS = 8000
const READ_AGENT_MIN_MAX_CHARS = 200
const READ_AGENT_MAX_MAX_CHARS = 50000

export function readAgentConversation(sessionId: string, limit = 20, maxChars = READ_AGENT_DEFAULT_MAX_CHARS) {
  const effectiveMaxChars = Math.max(
    READ_AGENT_MIN_MAX_CHARS,
    Math.min(READ_AGENT_MAX_MAX_CHARS, Math.floor(Number.isFinite(maxChars) ? maxChars : READ_AGENT_DEFAULT_MAX_CHARS))
  )
  const detail = getSessionDetail(sessionId)
  const persisted = loadChatItems(sessionId)
  const rawItems = persisted?.items ?? []
  const messages = rawItems
    .filter((item) => item.kind === 'user' || item.kind === 'agent' || item.kind === 'tool')
    .slice(-Math.max(1, Math.min(80, limit)))
    .map((item) => {
      const textFields = item.text
        ? item.text.length > effectiveMaxChars
          ? {
              text: item.text.slice(0, effectiveMaxChars),
              truncated: true as const,
              totalChars: item.text.length
            }
          : { text: item.text }
        : {}
      return {
        kind: item.kind,
        at: item.at,
        ...textFields,
        ...(item.toolCall ? { toolTitle: item.toolCall.title, toolStatus: item.toolCall.status } : {})
      }
    })

  const pendingPermissions = getPendingPermissions()
    .filter((p) => p.sessionId === sessionId)
    .map((p) => ({ requestId: p.requestId, title: p.toolCall.title, kind: p.toolCall.kind }))

  return {
    sessionId,
    live: Boolean(detail && detail.status === 'active'),
    status: detail?.status ?? (persisted ? 'persisted_only' : 'unknown'),
    prompting: isSessionPrompting(sessionId),
    agentId: detail?.agentId ?? persisted?.agentId,
    cwd: detail?.cwd ?? persisted?.cwd,
    pendingPermissions,
    messageCount: rawItems.length,
    messages
  }
}

export async function performUiTaskAction(
  taskId: string,
  action: AssistantTaskUiAction,
  opts?: AssistantTaskUiActionOptions
): Promise<AssistantTasksSnapshot> {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  const task = s.getTask(taskId)
  if (!task && action !== 'reopen' && action !== 'retry') {
    throw new TaskStoreError('task_missing', `任务不存在：${taskId}`)
  }
  if (action === 'stop_worker' && task?.executorSessionId) {
    await cancelPrompt(task.executorSessionId)
  } else if (action === 'cancel' && task) {
    const waiver = opts?.waiver?.trim() || '用户在看板手动取消任务'
    s.transitionTask(taskId, 'cancelled', {
      actor: 'user',
      reason: opts?.reason?.trim() || '用户在看板手动取消',
      waiver
    })
  } else if (action === 'done' && task) {
    const hasPendingChecklist = task.checklist.some((c) => !c.done)
    const explicitWaiver = opts?.waiver?.trim()
    const waiver = explicitWaiver || (hasPendingChecklist ? '用户在看板手动确认完成（豁免未完成项）' : undefined)
    s.transitionTask(taskId, 'done', {
      actor: 'user',
      reason: opts?.reason?.trim() || '用户在看板手动标记完成',
      ...(waiver ? { waiver } : {})
    })
  } else if (action === 'pause' && task) {
    const reason = opts?.reason?.trim() || '用户在看板暂停任务'
    const children = s.allTasks().filter((t) => t.parentTaskId === taskId)
    const isOrchestratorParent =
      task.kind === 'requirement' || (!task.executorSessionId && children.length > 0)

    if (isOrchestratorParent && children.length > 0) {
      const sessionsToCancel = new Set<string>()
      for (const child of children) {
        if (child.status === 'open' || child.status === 'working' || child.status === 'blocked') {
          if (child.executorSessionId && isSessionPrompting(child.executorSessionId)) {
            sessionsToCancel.add(child.executorSessionId)
          }
          s.transitionTask(child.taskId, 'paused', {
            actor: 'user',
            waitingOn: 'user',
            reason
          })
        }
      }
      if (task.executorSessionId && isSessionPrompting(task.executorSessionId)) {
        sessionsToCancel.add(task.executorSessionId)
      }
      const currentParent = s.getTask(taskId)
      if (currentParent && currentParent.status !== 'paused' && !isTerminalStatus(currentParent.status)) {
        s.transitionTask(taskId, 'paused', {
          actor: 'user',
          waitingOn: 'user',
          reason
        })
      }
      for (const sid of sessionsToCancel) {
        await cancelPrompt(sid)
      }
    } else {
      const sid = task.executorSessionId
      const shouldCancelPrompt = Boolean(sid && isSessionPrompting(sid))
      if (task.status !== 'paused' && !isTerminalStatus(task.status)) {
        s.transitionTask(taskId, 'paused', {
          actor: 'user',
          waitingOn: 'user',
          reason
        })
      }
      if (sid && shouldCancelPrompt) {
        await cancelPrompt(sid)
      }
    }
  } else if (action === 'resume' && task) {
    const reason = opts?.reason?.trim() || '用户在看板恢复执行任务'
    const children = s.allTasks().filter((t) => t.parentTaskId === taskId)
    const isOrchestratorParent =
      task.kind === 'requirement' || (!task.executorSessionId && children.length > 0)

    if (isOrchestratorParent && children.length > 0) {
      const resumedChildIds: string[] = []
      for (const child of children) {
        if (child.status === 'paused') {
          s.transitionTask(child.taskId, 'open', {
            actor: 'user',
            waitingOn: 'assistant',
            reason
          })
          resumedChildIds.push(child.taskId)
        }
      }
      const currentParent = s.getTask(taskId)
      let latestRev = currentParent?.revision ?? task.revision
      if (currentParent && currentParent.status === 'paused') {
        const updatedParent = s.transitionTask(taskId, 'open', {
          actor: 'user',
          waitingOn: 'assistant',
          reason
        })
        latestRev = updatedParent.revision
      }
      const childSummary = resumedChildIds.length > 0
        ? `已恢复的子任务：${resumedChildIds.join(', ')}`
        : '无处于 paused 的子任务'
      o.enqueue({
        kind: 'assistant_wake',
        dedupeKey: `ui_resume:${taskId}:${latestRev}`,
        payload: {
          kind: 'ui_resume',
          taskId,
          text: `[用户恢复执行任务] 父任务 taskId=${taskId}（目标=${task.goal}）已由用户恢复为 open。\n- ${childSummary}\n请检查子任务状态与原 Worker 会话后继续推进或续派。`
        }
      })
      void pumpOutbox('ui-resume')
    } else {
      const updated = task.status === 'paused'
        ? s.transitionTask(taskId, 'open', {
            actor: 'user',
            waitingOn: 'assistant',
            reason
          })
        : task
      o.enqueue({
        kind: 'assistant_wake',
        dedupeKey: `ui_resume:${taskId}:${updated.revision}`,
        payload: {
          kind: 'ui_resume',
          taskId,
          ...(updated.executorSessionId ? { workerSessionId: updated.executorSessionId } : {}),
          text: [
            `[用户恢复执行任务] taskId=${taskId}（目标=${updated.goal}）已由用户从 paused 恢复为 open。`,
            ...(updated.executorSessionId
              ? [`- 原 Worker 会话：${updated.executorSessionId}（请用 mir_read_agent 检查进度后决定续派该会话或新开/收口）`]
              : ['- 尚未分配 Worker 会话，请决定是否通过 mir_task_dispatch 派发执行。']),
            ...(updated.executorCwd ? [`- 工作目录：${updated.executorCwd}`] : [])
          ].join('\n')
        }
      })
      void pumpOutbox('ui-resume')
    }
  } else if (action === 'reopen') {
    s.transitionTask(taskId, 'open', {
      actor: 'user',
      reason: opts?.reason?.trim() || '用户在看板重开任务'
    })
    // 任务被重开：清掉「已回收」记录，让它下一次进入终态时还能再回收一轮
    // （webTabReclaim 的幂等去重是按任务一次性生效的，不清会静默跳过第二次回收）
    forgetReclaimedTask(taskId)
  } else if (action === 'retry') {
    const known = task ?? s.findKnownTask(taskId)
    if (!known) {
      throw new TaskStoreError('task_missing', `任务不存在：${taskId}`)
    }
    const reopened = s.transitionTask(taskId, 'open', {
      actor: 'user',
      waitingOn: 'assistant',
      reason: opts?.reason?.trim() || '用户在看板手动重试任务'
    })
    forgetReclaimedTask(taskId)
    o.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `ui_retry:${taskId}:${reopened.revision}`,
      payload: {
        kind: 'ui_retry',
        taskId,
        text: `[用户手动重试任务] taskId=${taskId}（目标=${reopened.goal}）已由用户在看板重新打开为 open（原状态=${known.status}）。请检查上下文与失败原因后继续推进或重新派发。`
      }
    })
    void pumpOutbox('ui-retry')
  } else if (action === 'answer_attention' && task) {
    const answer = opts?.answer?.trim()
    if (!answer) {
      throw new TaskStoreError('invalid_answer', '回复内容不能为空')
    }
    const prevQuestion = task.attention?.question || task.blockedReason || ''
    const nextStatus = task.executorSessionId ? 'working' : 'open'
    const nextWaitingOn = task.executorSessionId ? 'worker' : 'assistant'
    const updated = s.transitionTask(taskId, nextStatus, {
      actor: 'user',
      waitingOn: nextWaitingOn,
      reason: `用户回复卡点：${answer}`
    })
    o.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `ui_attention_answer:${taskId}:${updated.revision}`,
      payload: {
        kind: 'ui_attention_answer',
        taskId,
        answer,
        text: `[用户已回复任务卡点] taskId=${taskId}（目标=${updated.goal}）\n- 原卡点问题：${prevQuestion || '（无）'}\n- 用户回复：${answer}\n请根据用户指示继续推进该任务（如需转告 Worker 请使用 mir_task_dispatch 继续派发）。`
      }
    })
    void pumpOutbox('ui-answer-attention')
  }
  return getTasksSnapshot()
}

export function getIngressService(): MiraiIngressService {
  if (!ingressService) {
    ingressService = new MiraiIngressService({
      getOutbox: () => ensureTaskCoordinator().outbox,
      pumpOutbox: (reason?: string) => pumpOutbox(reason)
    })
  }
  return ingressService
}

export async function ingestExternalEvent(
  event: import('../../shared/ingress').MiraiIngressInput | unknown
): Promise<import('../../shared/ingress').MiraiIngressResult> {
  ensureTaskCoordinator()
  return getIngressService().ingest(event)
}

export function getTaskRelatedIdForSession(sessionId: string): string | undefined {
  const { store: s } = ensureTaskCoordinator()
  return s.activeTasks().find((t) => t.executorSessionId === sessionId)?.taskId
}

/**
 * 用量看板：按 executorSessionId 反查任务（先活跃、后归档）。
 *
 * 用于 `prompt-end` 不带 `taskId` 的兜底（例如主会话被唤醒后继续处理某任务、
 * 或历史版本派发的会话）——没有它，这部分轮次会掉进「未绑定任务」。
 */
export function resolveUsageTaskBySession(sessionId: string): { taskId: string; goal?: string } | undefined {
  const { store: s } = ensureTaskCoordinator()
  const hit =
    s.activeTasks().find((t) => t.executorSessionId === sessionId) ??
    s.archivedTasks().find((t) => t.executorSessionId === sessionId)
  return hit ? { taskId: hit.taskId, goal: hit.goal } : undefined
}

/** 用量看板：任务 goal（排行里显示人类可读名，不落盘） */
export function getTaskGoalLabel(taskId: string): string | undefined {
  const { store: s } = ensureTaskCoordinator()
  return s.findKnownTask(taskId)?.goal
}

export interface ListTasksForMcpOptions {
  query?: string
  limit?: number
  offset?: number
}

export function listTasksForMcp(
  scope: 'active' | 'all' | 'history' = 'active',
  taskId?: string,
  opts?: ListTasksForMcpOptions
) {
  const { store: s, outbox: o } = ensureTaskCoordinator()
  if (taskId) {
    const found = s.findKnownTask(taskId)
    return {
      scope: 'single',
      task: found ? s.toView(found, Boolean((found as { archived?: boolean }).archived)) : null,
      outbox: o.summary()
    }
  }
  if (scope === 'history') {
    const q = typeof opts?.query === 'string' ? opts.query.trim().toLowerCase() : ''
    const limit = Math.min(100, Math.max(1, Math.floor(typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 30)))
    const offset = Math.max(0, Math.floor(typeof opts?.offset === 'number' && Number.isFinite(opts.offset) ? opts.offset : 0))
    const allArchived = s.archivedTasks()
    const filtered = q
      ? allArchived.filter((t) => {
          const summary =
            t.resolution && typeof t.resolution === 'object' && 'summary' in t.resolution
              ? String((t.resolution as { summary?: string }).summary || '')
              : ''
          return (
            t.goal.toLowerCase().includes(q) ||
            t.taskId.toLowerCase().includes(q) ||
            summary.toLowerCase().includes(q) ||
            (t.executorSessionId || '').toLowerCase().includes(q)
          )
        })
      : allArchived
    const sliced = filtered.slice(offset, offset + limit)
    return {
      scope: 'history',
      total: filtered.length,
      offset,
      limit,
      hasMore: offset + sliced.length < filtered.length,
      tasks: sliced.map((t) => s.toView(t, true)),
      outbox: o.summary()
    }
  }
  const list = scope === 'active' ? s.activeTasks() : s.allTasks()
  return {
    scope,
    tasks: list.map((t) => s.toView(t, false)).sort((a, b) => b.updatedAt - a.updatedAt),
    outbox: o.summary()
  }
}

export function formatTaskStatusLabel(status: AssistantTaskStatus): string {
  const map: Record<AssistantTaskStatus, string> = {
    open: '待派发',
    working: '进行中',
    blocked: '已阻塞',
    paused: '已暂停',
    done: '已完成',
    failed: '失败',
    cancelled: '已取消'
  }
  return map[status]
}
