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

/* -------------------------------------------------------------------------- */
/* 子步骤排序 / 阶段标签口径（唯一实现：主进程 rollup 与渲染层列表共用）        */
/* -------------------------------------------------------------------------- */

/**
 * 阶段固定顺序：research → design → implement → verify → release。
 * 未知阶段（脏数据 / 未来新增阶段）统一排在最后，见 {@link taskStageRank}。
 */
export const ASSISTANT_TASK_STAGE_ORDER: readonly AssistantTaskStage[] = [
  'research',
  'design',
  'implement',
  'verify',
  'release'
]

/**
 * 同阶段内的状态权重（数值越小越靠前）：
 * `working(0) > blocked(1) > open(2) > paused(3) > done(4) > failed(5) > cancelled(6)`。
 * 正在跑的永远在最上面；`cancelled` 沉底，因此不会因为 updatedAt 最新又冒到顶部。
 *
 * 用途：**子步骤列表**（主进程 `rollup.activeSessions`、AssistantTaskDetail 阶段分组）
 * —— 关注的是流程推进到哪一步，所以 working 优先。
 * 顶层需求单列表用的是另一套语义（见 {@link ASSISTANT_TASK_ATTENTION_WEIGHT}）。
 * 两张表都是具名导出的唯一实现，不要在渲染层再内联一份优先级表
 * （本仓库已知踩坑点：同一语义状态只能有一处实现）。
 */
export const ASSISTANT_TASK_STATUS_WEIGHT: Record<AssistantTaskStatus, number> = {
  working: 0,
  blocked: 1,
  open: 2,
  paused: 3,
  done: 4,
  failed: 5,
  cancelled: 6
}

/**
 * 顶层任务（需求单）列表的状态权重（数值越小越靠前）：
 * `blocked(0) > working(1) > open(2) > paused(3) > done(4) > failed(5) > cancelled(6)`。
 *
 * 用途：**顶层任务列表**（RemotePanel 的「任务」看板）。这里的排序目标是「需用户干预
 * 程度」：blocked 意味着任务卡住、在等用户拍板，必须置顶才能被看见；而步骤列表是按
 * 流程推进排序（见 {@link ASSISTANT_TASK_STATUS_WEIGHT}），两套语义不同、不得互相覆盖。
 */
export const ASSISTANT_TASK_ATTENTION_WEIGHT: Record<AssistantTaskStatus, number> = {
  blocked: 0,
  working: 1,
  open: 2,
  paused: 3,
  done: 4,
  failed: 5,
  cancelled: 6
}

/** 未知阶段（不在 {@link ASSISTANT_TASK_STAGE_ORDER} 内的字符串）的排序位次 */
export const UNKNOWN_TASK_STAGE_RANK = ASSISTANT_TASK_STAGE_ORDER.length

/** 未知状态的排序权重（排在所有已知状态之后） */
export const UNKNOWN_TASK_STATUS_WEIGHT = Object.keys(ASSISTANT_TASK_STATUS_WEIGHT).length

/** 阶段排序位次：已知阶段按固定序取 0..4，未知/缺失排最后 */
export function taskStageRank(stage: string | null | undefined): number {
  const idx = ASSISTANT_TASK_STAGE_ORDER.indexOf(stage as AssistantTaskStage)
  return idx === -1 ? UNKNOWN_TASK_STAGE_RANK : idx
}

/** 状态排序权重：已知状态取 {@link ASSISTANT_TASK_STATUS_WEIGHT}，未知/缺失排最后 */
export function taskStatusWeight(status: string | null | undefined): number {
  const weight = ASSISTANT_TASK_STATUS_WEIGHT[status as AssistantTaskStatus]
  return typeof weight === 'number' ? weight : UNKNOWN_TASK_STATUS_WEIGHT
}

/**
 * 顶层任务列表用的状态权重：已知状态取 {@link ASSISTANT_TASK_ATTENTION_WEIGHT}
 * （blocked 置顶），未知/缺失排最后。
 */
export function taskAttentionWeight(status: string | null | undefined): number {
  const weight = ASSISTANT_TASK_ATTENTION_WEIGHT[status as AssistantTaskStatus]
  return typeof weight === 'number' ? weight : UNKNOWN_TASK_STATUS_WEIGHT
}

/** 参与排序的最小字段集（AssistantTask / AssistantTaskRollupSession 都满足） */
export interface AssistantTaskSortableStep {
  taskId?: string
  stage?: string | null
  status?: string | null
  createdAt?: number | null
}

/**
 * 子步骤排序比较器（纯函数）：
 * 1. 阶段固定序：research → design → implement → verify → release，未知阶段排最后；
 * 2. 同阶段内按状态权重：working > blocked > open > paused > done > failed > cancelled；
 * 3. 同阶段同状态内按 `createdAt` **正序**（先创建的在前）。
 *    选正序而不是 updatedAt 倒序：同阶段的几个步骤通常是按计划依次派发的，正序即计划顺序；
 *    而 `updatedAt` 会随每次流转/心跳抖动，用它排序会让列表行在鼠标下频繁跳动。
 * 4. `createdAt` 相同（或缺失）时按 `taskId` 字典序兜底，保证结果确定可断言。
 */
export function compareTaskSteps(a: AssistantTaskSortableStep, b: AssistantTaskSortableStep): number {
  const stageDiff = taskStageRank(a.stage) - taskStageRank(b.stage)
  if (stageDiff !== 0) return stageDiff
  const statusDiff = taskStatusWeight(a.status) - taskStatusWeight(b.status)
  if (statusDiff !== 0) return statusDiff
  const ac = typeof a.createdAt === 'number' ? a.createdAt : 0
  const bc = typeof b.createdAt === 'number' ? b.createdAt : 0
  if (ac !== bc) return ac - bc
  const aid = a.taskId ?? ''
  const bid = b.taskId ?? ''
  if (aid === bid) return 0
  return aid < bid ? -1 : 1
}

/** 按 {@link compareTaskSteps} 排序，返回新数组（不改动入参） */
export function sortTaskSteps<T extends AssistantTaskSortableStep>(steps: readonly T[]): T[] {
  return [...steps].sort(compareTaskSteps)
}

/**
 * 该行是否「step」（只有 step 才拥有有语义的 stage）。
 * 需求单的 stage 字段是创建时随手带的、没有业务语义（实测需求单被存成 implement），
 * 所以判据不直接信 stage：`kind === 'requirement'` 或没有任何父任务的顶层任务都算需求单。
 */
export function isStepTaskRow(task: {
  kind?: AssistantTaskKind
  parentTaskId?: string | null
}): boolean {
  if (task.kind === 'requirement') return false
  if (task.kind === 'step') return true
  return Boolean(task.parentTaskId)
}

/** 行内阶段标签应展示的阶段：需求单行返回 null（不展示任何 stage 标签） */
export function taskStageTagOf(task: {
  kind?: AssistantTaskKind
  parentTaskId?: string | null
  stage?: AssistantTaskStage | null
}): AssistantTaskStage | null {
  if (!isStepTaskRow(task)) return null
  return task.stage ?? null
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
