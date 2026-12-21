/**
 * 任务自动恢复（auto-recovery）纯逻辑：可重试失败分类 + 退避 / 上限判定。
 *
 * 设计约束（重要）：
 * 1. **零 electron 依赖、无进程内状态**：所有判定只读任务账本（`tasks.json` 落盘字段），
 *    因此应用重启后依然成立（内存态的会话 / prompt 句柄一律不参与判定）。
 * 2. 只做「该不该重试、什么时候重试、第几次」这类纯决策，不碰 store / outbox / ACP；
 *    真正的状态流转与派发在 `taskCoordinator.sweepRecoverableBlocked` 里执行。
 *
 * 判定表（与 docs/assistant-task-auto-recovery.md 保持一致）：
 * - retryable：`waitingOn === 'environment'` 且命中连接 / 超时 / 进程退出类特征
 *   （`ACP connection closed`、agent 进程异常退出 code/signal、`session_removed`、
 *   `dispatch_unconfirmed`、`ECONNRESET` / `EPIPE`、`agent did not respond to initialize`）。
 * - needs_human：`waitingOn === 'approval'`、`stopReason === 'cancelled'`（用户中止）、
 *   `waitingOn === 'user'`，以及未命中任何特征的环境阻塞（保守转人工，绝不无限重试）。
 * - fatal：`session_missing`、`workspace_missing`、`task_blocked`、`invalid_transition` 等。
 */
import type { AssistantTask, AssistantWaitingOn } from '../../shared/assistantTasks'

/** 自动恢复（含自动重试与重启回退）次数上限。 */
export const RECOVERY_MAX_ATTEMPTS = 3

/** 第 1/2/3 次自动重试前的退避：30s → 2min → 8min。 */
export const RECOVERY_BACKOFF_MS = [30_000, 120_000, 480_000] as const

export type FailureClass = 'retryable' | 'needs_human' | 'fatal'

/** 参与判定的任务账本字段子集（`AssistantTask` 天然可赋值给它）。 */
export interface DispatchFailureInput {
  status?: string
  waitingOn?: AssistantWaitingOn | string
  failure?: { code?: string; message?: string; at?: number } | null
  lastTurn?: { stopReason?: string; error?: string } | null
  attempt?: { count?: number } | null
  recoveryCount?: number
  blockedReason?: string
  updatedAt?: number
}

export interface DispatchFailureClassification {
  cls: FailureClass
  reason: string
  /** 允许的自动重试次数；非 retryable 恒为 0。 */
  maxAttempts: number
  /** 按 `recoveryCount` 取出的下一次退避毫秒数；非 retryable 恒为 0。 */
  backoffMs: number
}

/** 失败码本身就是「连接类可重试」的信号。 */
const RETRYABLE_CODES = new Set([
  'dispatch_unconfirmed',
  'session_removed',
  'agent_disconnected',
  'acp_connection_closed',
  'worker_process_exit'
])

/** 连接 / 超时 / 进程退出类特征（对 failure.message + lastTurn.error + blockedReason 小写匹配）。 */
const RETRYABLE_MESSAGE_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /acp connection closed/, label: 'ACP 连接已关闭' },
  { re: /connection closed|connection is closed/, label: '连接已关闭' },
  { re: /agent did not respond to initialize/, label: 'agent 初始化无响应' },
  { re: /(agent|worker|child)[\w\s-]*process[\w\s-]*(exited|terminated|killed|died)/, label: 'agent 进程异常退出' },
  { re: /(exited|terminated|killed) (with|by) (code|signal)/, label: 'agent 进程异常退出' },
  { re: /exit code \d+|signal (sig)?(kill|term|abrt|segv)/, label: 'agent 进程异常退出' },
  { re: /econnreset|epipe|socket hang up|connection reset/, label: '连接被重置' },
  { re: /request timed out|timed out waiting|prompt timed out/, label: '请求超时' }
]

/** 结构性不可恢复失败（重试只会重复失败，必须人工/上层介入）。 */
const FATAL_CODES = new Set([
  'session_missing',
  'workspace_missing',
  'task_blocked',
  'task_closed',
  'task_paused',
  'task_missing',
  'invalid_transition',
  'invalid_status',
  'recovery_exhausted',
  'checklist_pending',
  'checklist_invalid',
  'prompt_empty',
  'cannot_dispatch_self',
  'parent_missing',
  'parent_self',
  'dependency_invalid',
  'dependency_cycle',
  'dependency_missing',
  'dependency_duplicate',
  'dependency_limit',
  'dependency_self',
  'task_not_ready',
  'queue_token_mismatch',
  'worker_busy'
])

export function retryBackoffMs(recoveryCount: number): number {
  const idx = Math.max(
    0,
    Math.min(RECOVERY_BACKOFF_MS.length - 1, Math.floor(Number.isFinite(recoveryCount) ? recoveryCount : 0))
  )
  return RECOVERY_BACKOFF_MS[idx]
}

function normalizeText(...parts: Array<string | undefined | null>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' | ')
    .toLowerCase()
}

/**
 * 纯函数：按任务账本字段判定失败类别。
 * 注意 `waitingOn === 'environment'` 只是 retryable 的必要条件，还必须命中连接/超时特征；
 * 未命中的环境阻塞一律保守判为 needs_human（避免对未知错误做无意义的重试循环）。
 */
export function classifyDispatchFailure(input: DispatchFailureInput): DispatchFailureClassification {
  const code = (input.failure?.code ?? '').trim().toLowerCase()
  const waitingOn = typeof input.waitingOn === 'string' ? input.waitingOn : ''
  const stopReason = (input.lastTurn?.stopReason ?? '').trim().toLowerCase()
  const text = normalizeText(input.failure?.message, input.lastTurn?.error, input.blockedReason)
  const attemptNote = input.attempt?.count ? `（已派发 ${input.attempt.count} 次）` : ''

  if (code && FATAL_CODES.has(code)) {
    return {
      cls: 'fatal',
      reason: `结构性失败 ${code}，重试不会自愈${attemptNote}`,
      maxAttempts: 0,
      backoffMs: 0
    }
  }

  if (waitingOn === 'approval') {
    return { cls: 'needs_human', reason: '等待权限审批', maxAttempts: 0, backoffMs: 0 }
  }

  if (stopReason === 'cancelled') {
    return { cls: 'needs_human', reason: '用户手动中止（stopReason=cancelled），禁止静默重跑', maxAttempts: 0, backoffMs: 0 }
  }

  if (waitingOn === 'user') {
    return { cls: 'needs_human', reason: '等待用户确认/输入', maxAttempts: 0, backoffMs: 0 }
  }

  if (waitingOn === 'environment') {
    if (code && RETRYABLE_CODES.has(code)) {
      return {
        cls: 'retryable',
        reason: `连接类失败 ${code}`,
        maxAttempts: RECOVERY_MAX_ATTEMPTS,
        backoffMs: retryBackoffMs(input.recoveryCount ?? 0)
      }
    }
    for (const { re, label } of RETRYABLE_MESSAGE_PATTERNS) {
      if (re.test(text)) {
        return {
          cls: 'retryable',
          reason: `连接类失败：${label}${code ? `（${code}）` : ''}`,
          maxAttempts: RECOVERY_MAX_ATTEMPTS,
          backoffMs: retryBackoffMs(input.recoveryCount ?? 0)
        }
      }
    }
    return {
      cls: 'needs_human',
      reason: `未识别的环境阻塞${code ? `（${code}）` : ''}，转人工确认`,
      maxAttempts: 0,
      backoffMs: 0
    }
  }

  return {
    cls: 'needs_human',
    reason: `未命中自动恢复特征（waitingOn=${waitingOn || 'unknown'}）`,
    maxAttempts: 0,
    backoffMs: 0
  }
}

export interface BlockedRecoveryDecision {
  action: 'skip' | 'retry' | 'escalate'
  cls: FailureClass
  reason: string
  /** 本次若重试，将是第几次（1-based）。 */
  attempt: number
  maxAttempts: number
  backoffMs: number
  /** 下一次可重试的时间点；无退避语义时为 null。 */
  nextRetryAt: number | null
}

/**
 * 纯函数：判定某个 blocked 任务在当前时刻应「跳过 / 重试 / 升级」。
 * 退避参考时间取 `failure.at`（最近一次阻塞时刻），退避时长按 `recoveryCount` 取。
 */
export function decideBlockedRecovery(input: DispatchFailureInput, now: number): BlockedRecoveryDecision {
  const cls = classifyDispatchFailure(input)
  const recoveryCount = Math.max(0, Math.floor(Number(input.recoveryCount) || 0))
  const base: BlockedRecoveryDecision = {
    action: 'skip',
    cls: cls.cls,
    reason: cls.reason,
    attempt: recoveryCount + 1,
    maxAttempts: cls.maxAttempts,
    backoffMs: cls.backoffMs,
    nextRetryAt: null
  }

  if (input.status !== undefined && input.status !== 'blocked') return base
  if (cls.cls !== 'retryable') return base
  if (recoveryCount >= cls.maxAttempts) {
    return { ...base, action: 'escalate', nextRetryAt: null }
  }

  const refAt = input.failure?.at ?? input.updatedAt ?? 0
  const nextRetryAt = refAt + cls.backoffMs
  if (now < nextRetryAt) {
    return { ...base, nextRetryAt }
  }
  return { ...base, action: 'retry', nextRetryAt }
}

/** 便捷包装：直接喂整条任务记录。 */
export function decideTaskRecovery(task: AssistantTask, now: number): BlockedRecoveryDecision {
  return decideBlockedRecovery(task, now)
}

/**
 * 可被「等价新步骤」自动取代（superseded）的 blocked 兄弟步骤失败码。
 * 仅限连接类 / 派发类失败：这些步骤从未真正跑起来，被新步骤取代后不会丢失产出。
 */
export const SUPERSEDABLE_FAILURE_CODES: readonly string[] = [
  'dispatch_failed',
  'dispatch_unconfirmed',
  'session_removed'
]

export function isSupersedableBlockedTask(
  task: Pick<AssistantTask, 'status' | 'failure' | 'executorSessionId'>,
  isSessionLive: (sessionId: string) => boolean
): boolean {
  if (task.status !== 'blocked') return false
  const code = task.failure?.code ?? ''
  if (!SUPERSEDABLE_FAILURE_CODES.includes(code)) return false
  const sid = task.executorSessionId
  if (!sid) return true
  return !isSessionLive(sid)
}

/* -------------------------------------------------------------------------- */
/* 系统自动环境阻塞的识别（供「Worker 恢复执行时自动解除阻塞」使用）            */
/* -------------------------------------------------------------------------- */

/**
 * **系统自动写入**的环境阻塞失败码白名单（唯一由 `taskCoordinator` 的系统路径落账的码）。
 *
 * 为什么用白名单而不是黑名单：`failure.code` 是「这条阻塞是谁写的」最可靠的单一判据——
 * 系统 4 处阻塞（`handleDispatchFailure` / `reconcileDispatchConfirmations` /
 * `handleWorkerSessionRemoved` / 重派失败回写）都会带码；而人工 / 助手阻塞
 * （`mir_task transition(status='blocked')` 不传 `failure`）落账为 `failure === null`。
 *
 * 注意：`recovery_exhausted` **绝不在白名单内**——它本就是「自动重试已耗尽、等待用户拍板」，
 * 不能被自动恢复（其 `waitingOn` 也已是 `user`，两道判据都拦住）。
 */
export const SYSTEM_ENV_BLOCK_CODES: readonly string[] = [
  'dispatch_failed',
  'dispatch_unconfirmed',
  'session_removed',
  'agent_disconnected',
  'acp_connection_closed',
  'worker_process_exit'
]

/** `isSystemAutoBlockedTask` 需要的最小字段集（`AssistantTask` / `AssistantTaskView` 均可赋值）。 */
export type SystemAutoBlockedTaskInput = Pick<
  AssistantTask,
  'status' | 'waitingOn' | 'attention' | 'failure' | 'history' | 'dependsOn' | 'readyAt'
>

/**
 * 纯函数：这条 `blocked` 任务是不是「系统自动写入的环境阻塞」（可以随 Worker 恢复执行自动解除）。
 *
 * 必须**同时**满足 6 条，任一条不满足都视为人工 / 待拍板阻塞，绝不自动改状态：
 * 1. `status === 'blocked'`；
 * 2. `waitingOn === 'environment'` —— 系统自动阻塞唯一使用的 waitingOn 取值
 *    （人工阻塞缺省落 `user`，权限审批落 `approval`）；
 * 3. `attention === null` —— 带卡点提问 / 审批 / 决策的任务在等用户拍板，绝不能替用户放行；
 * 4. `failure.code ∈ SYSTEM_ENV_BLOCK_CODES` —— 只有系统路径会写这些码（人工阻塞 `failure === null`）；
 * 5. `history` 末条 `to === 'blocked' && actor === 'system'` —— 双保险，防止有人手改账本
 *    或未来新增的助手侧路径把 `waitingOn` 写成 `environment`（`history` 不裁剪，可放心当判据）；
 * 6. 没有未就绪的前置依赖：`dependsOn` 为空。
 *    理由：`transitionTask(to='blocked')` 会把 `readyAt` 清空（`taskStore.ts` 里 `to !== 'open'` 分支），
 *    因此从本任务字段**无法**区分「依赖已就绪」与「依赖未就绪」；而恢复的第一步 `blocked → open`
 *    会重新跑 `applyDependencyGate`，依赖未就绪时任务会被压回 `waitingOn='dependency'`，
 *    紧接着的 `open → working` 会写出一个语义自相矛盾的 working 状态。
 *    带依赖的任务保守留给主会话 / 用户处理（不自动恢复）。
 */
export function isSystemAutoBlockedTask(task: SystemAutoBlockedTaskInput): boolean {
  if (task.status !== 'blocked') return false
  if (task.waitingOn !== 'environment') return false
  if (task.attention !== null && task.attention !== undefined) return false
  const code = task.failure?.code ?? ''
  if (!SYSTEM_ENV_BLOCK_CODES.includes(code)) return false
  const history = Array.isArray(task.history) ? task.history : []
  const last = history.length > 0 ? history[history.length - 1] : null
  if (!last || last.to !== 'blocked' || last.actor !== 'system') return false
  if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) return false
  return true
}
