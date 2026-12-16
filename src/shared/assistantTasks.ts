/**
 * Mir 助手任务编排与持久化契约（主进程 ↔ 渲染进程共享）。
 *
 * 借鉴 dsh-ria 的工单状态机、Checklist 门禁、DAG 依赖与结构化卡点模型，
 * 针对 MIR 的 Electron + ACP 多 Agent 架构进行了轻量化适配。
 */

export type AssistantTaskStatus = 'open' | 'working' | 'blocked' | 'paused' | 'done' | 'failed' | 'cancelled'

export type AssistantTaskStage = 'research' | 'design' | 'implement' | 'verify' | 'release'

export type AssistantTaskKind = 'requirement' | 'step'

export type AssistantWaitingOn =
  | 'assistant'
  | 'worker'
  | 'user'
  | 'approval'
  | 'environment'
  | 'dependency'
  | 'none'

export type AssistantAttentionKind = 'question' | 'approval' | 'decision'

export interface AssistantChecklistItem {
  text: string
  done: boolean
}

export interface AssistantAttention {
  kind: AssistantAttentionKind
  question: string
  options?: string[]
  askedAt: number
  askedBy?: string
  ref?: string
}

export interface AssistantDependencyAlert {
  ticketId: string
  status: 'failed' | 'cancelled'
  code: string
  at: number
}

export interface AssistantTaskAttempt {
  count: number
  lastRequestId: string | null
  startedAt: number | null
  confirmedAt: number | null
}

export interface AssistantTaskTurnSummary {
  at: number
  stopReason?: string
  error?: string
  summary?: string
}

export interface AssistantTaskResolution {
  kind: 'done' | 'cancelled' | 'merged' | 'control' | 'cascade_cancel' | 'dispatch_rollback'
  summary?: string
  reason?: string
  waiver?: string
  /**
   * 被等价新步骤取代时的收敛标记（仅在 `kind === 'cancelled'` 时附加）：
   * 值为取代它的新 taskId。沿用 `cancelled` 而不是新增 kind，是为了不改动
   * 渲染层 i18n 枚举（`remote.taskResolutionKinds.*`）。
   */
  supersededBy?: string
  checklistPending?: {
    total: number
    done: number
    pending: string[]
  }
  waivedAt?: number
  upstreamTaskId?: string
}

export interface AssistantTaskFailure {
  code: string
  message: string
  at: number
}

export interface AssistantTaskHistoryEntry {
  at: number
  from: AssistantTaskStatus
  to: AssistantTaskStatus
  actor: 'assistant' | 'system' | 'user'
  reason?: string
}

export interface AssistantTask {
  taskId: string
  goal: string
  acceptance: string
  kind?: AssistantTaskKind
  stage?: AssistantTaskStage
  parentTaskId?: string | null
  relatedTaskIds?: string[]
  targetFiles?: string[]
  status: AssistantTaskStatus
  waitingOn: AssistantWaitingOn
  executorAgentId: string
  executorSessionId: string | null
  executorCwd: string | null
  /** 派发该任务的源会话 ID（默认为主会话，唤醒汇报优先归口到此会话） */
  originSessionId?: string | null
  dependsOn: string[]
  dependencyAlerts: AssistantDependencyAlert[]
  readyAt: number | null
  readyNotifiedAt: number | null
  checklist: AssistantChecklistItem[]
  blockedReason: string
  attention: AssistantAttention | null
  attempt: AssistantTaskAttempt
  lastTurn: AssistantTaskTurnSummary | null
  resolution: AssistantTaskResolution | null
  failure: AssistantTaskFailure | null
  recoveryCount: number
  revision: number
  history: AssistantTaskHistoryEntry[]
  createdAt: number
  updatedAt: number
  closedAt: number | null
}

/**
 * 调度队列态。抽成具名别名（而非内联字面量）是为了让
 * `shared/statusColors.ts` 的 `QUEUE_STATE_TONE` 能用
 * `Record<AssistantQueueState, ...>` 引用同一份定义——增删值时编译器会报
 * TS2741/TS2353，避免 UI 侧静默漏配。
 */
export type AssistantQueueState =
  | 'waiting_dependency'
  | 'ready'
  | 'dependency_alert'
  | 'dispatched'
  | 'blocked'
  | 'none'

export interface AssistantTaskRefs {
  parentTaskId: string | null
  childTaskIds: string[]
  dependsOn: string[]
  blockedBy: string[]
  dependents: string[]
  executorSessionId: string | null
  worktreePath: string | null
}

export interface AssistantTaskRollupSession {
  taskId: string
  goal: string
  stage: AssistantTaskStage
  status: AssistantTaskStatus
  sessionId: string | null
  cwd: string | null
  worktreePath: string | null
  updatedAt: number
  blockedReason: string
}

export interface AssistantTaskRollup {
  totalSteps: number
  openCount: number
  workingCount: number
  blockedCount: number
  pausedCount: number
  doneCount: number
  failedCount: number
  cancelledCount: number
  activeSessions: AssistantTaskRollupSession[]
  stages: Array<{
    stage: AssistantTaskStage
    total: number
    working: number
    blocked: number
    done: number
  }>
}

export interface AssistantTaskView extends AssistantTask {
  checklistProgress: string
  queueState: AssistantQueueState
  queueText: string
  queueToken: string | null
  refs: AssistantTaskRefs
  rollup?: AssistantTaskRollup
  archived?: boolean
}

export interface AssistantOutboxSummary {
  pending: number
  failed: number
  delivered: number
  total: number
}

export type AssistantTaskUiAction =
  | 'cancel'
  | 'reopen'
  | 'done'
  | 'stop_worker'
  | 'answer_attention'
  | 'retry'
  | 'pause'
  | 'resume'

export interface AssistantTaskUiActionOptions {
  answer?: string
  waiver?: string
  reason?: string
}

export interface AssistantTasksSnapshot {
  tasks: AssistantTaskView[]
  archivedCount: number
  /** 所有已知任务关联过的 executorSessionId（含已归档任务），用于识别主会话派发的 Worker/分支会话 */
  knownSessionIds?: string[]
  outbox: AssistantOutboxSummary
  updatedAt: number
}
