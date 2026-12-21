/**
 * Outbox 唤醒批合并（Batching）纯逻辑与投递编排。
 *
 * 借鉴 Super-agent 的唤醒批合并思想：
 * - 单条到期时保持现有单条 Prompt 与 AcpPromptMeta 格式完全不变；
 * - 多条（>= 2，单批上限 8 条）适合批合并的主会话唤醒到期时，合并为 1 条结构清晰、
 *   按优先级/时间排序的聚合唤醒消息，仅调用 1 次 `sendPrompt`；
 * - 投递成功则整批 `markDeliveredBatch`，主会话繁忙则整批 `deferBatch`，
 *   异常则整批 `markFailedBatch` 保持幂等与指数退避；
 * - 对 `permission_request` 等紧急高优唤醒做优先排序与显式高优标注，不延迟关键告警。
 */
import type { AcpPromptMeta } from '../../shared/acp'
import type { AssistantTask } from '../../shared/assistantTasks'
import type { AssistantOutbox, OutboxEntry } from './outbox'
import type { TaskStore } from './taskStore'

export const OUTBOX_WAKE_BATCH_MAX_SIZE = 8

export interface ResolvedWakeEntry {
  entry: OutboxEntry
  wakeKind: string
  priority: number
  urgent: boolean
  taskId?: string
  stage?: string
  workerSessionId?: string
  ingressSource?: string
  ingressEventType?: string
  ingressTitle?: string
  replyPolicy?: string
  silent?: boolean
  text: string
  wakeMeta: AcpPromptMeta
  readyMark?: { taskId: string; readyAt: number }
}

const URGENT_WAKE_KINDS = new Set([
  'permission_request',
  'watchdog_alert',
  'worker_error',
  'dispatch_failed',
  'dispatch_unconfirmed',
  'queue_blocked',
  'worker_closed'
])

const INGRESS_PRIORITY_MAP: Record<string, number> = {
  urgent: 15,
  high: 35,
  normal: 65,
  low: 85
}

/** 数值越小优先级越高 */
const WAKE_KIND_PRIORITY: Record<string, number> = {
  permission_request: 10,
  watchdog_alert: 20,
  worker_error: 25,
  auto_retry: 26,
  dispatch_failed: 30,
  dispatch_unconfirmed: 35,
  queue_blocked: 40,
  worker_closed: 45,
  worker_cancelled: 50,
  ui_resume: 52,
  startup_recovery: 55,
  system_unblocked: 58,
  worker_idle: 60,
  ingress_event: 65,
  queue_wake: 70
}

export function isBatchableWakeEntry(entry: OutboxEntry): boolean {
  return (
    entry.kind === 'assistant_wake' ||
    entry.kind === 'queue_wake' ||
    entry.kind === 'queue_blocked' ||
    entry.kind === 'watchdog_alert' ||
    entry.kind === 'ingress_event'
  )
}

export function getWakeKind(entry: OutboxEntry): string {
  if (entry.kind === 'watchdog_alert') return 'watchdog_alert'
  if (entry.kind === 'queue_wake') return 'queue_wake'
  if (entry.kind === 'queue_blocked') return 'queue_blocked'
  if (entry.kind === 'ingress_event') return 'ingress_event'
  if (entry.kind === 'assistant_wake') {
    const raw = entry.payload.kind
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'assistant_wake'
  }
  return entry.kind
}

export function getWakePriority(entry: OutboxEntry): number {
  if (entry.kind === 'ingress_event') {
    const score = entry.payload.priorityScore
    if (typeof score === 'number' && Number.isFinite(score)) return score
    const prio = typeof entry.payload.priority === 'string' ? entry.payload.priority : ''
    if (prio in INGRESS_PRIORITY_MAP) return INGRESS_PRIORITY_MAP[prio]
    return INGRESS_PRIORITY_MAP.normal
  }
  const wakeKind = getWakeKind(entry)
  if (wakeKind in WAKE_KIND_PRIORITY) return WAKE_KIND_PRIORITY[wakeKind]
  return 80
}

export function isUrgentWakeKind(wakeKind: string): boolean {
  return URGENT_WAKE_KINDS.has(wakeKind)
}

function wakeKindTitle(wakeKind: string): string {
  const map: Record<string, string> = {
    permission_request: '权限审批请求',
    watchdog_alert: 'Watchdog 巡检告警',
    worker_error: 'Worker 执行异常',
    dispatch_failed: '派发失败',
    dispatch_unconfirmed: '派发确认超时',
    queue_blocked: '前置依赖异常',
    worker_closed: 'Worker 会话已关闭',
    worker_cancelled: 'Worker 已取消',
    ui_resume: '用户恢复任务',
    startup_recovery: '系统重启恢复',
    system_unblocked: '系统环境阻塞已自动解除',
    auto_retry: '连接类失败已自动重试',
    worker_idle: 'Worker 空闲通知',
    ingress_event: '外部入站事件',
    queue_wake: '前置依赖就绪'
  }
  return map[wakeKind] ?? wakeKind
}

/**
 * 将单条唤醒 OutboxEntry 解析为待投递文本与元信息。
 * 返回 `null` 表示该条目已过时/无有效内容，可直接 markDelivered 消费掉。
 */
export function resolveWakeEntry(entry: OutboxEntry, store: Pick<TaskStore, 'getTask' | 'queueTokenFor'>): ResolvedWakeEntry | null {
  const wakeKind = getWakeKind(entry)
  const priority = getWakePriority(entry)
  const urgent = isUrgentWakeKind(wakeKind)

  const rawTaskId = typeof entry.payload.taskId === 'string' ? entry.payload.taskId : undefined
  const task: AssistantTask | undefined = rawTaskId ? store.getTask(rawTaskId) : undefined
  const rawWorkerSessionId =
    typeof entry.payload.workerSessionId === 'string'
      ? entry.payload.workerSessionId
      : task?.executorSessionId ?? undefined
  const rawStage =
    typeof entry.payload.stage === 'string'
      ? entry.payload.stage
      : task?.stage ?? undefined

  if (entry.kind === 'assistant_wake') {
    const text = String(entry.payload.text ?? '').trim()
    if (!text) return null
    const goalSnippet = task?.goal ? `：${task.goal.slice(0, 60)}${task.goal.length > 60 ? '…' : ''}` : ''
    let wakeLabel = '后台任务通知 · 已唤醒主会话'
    if (wakeKind === 'worker_idle') wakeLabel = `子任务已完成${goalSnippet}`
    else if (wakeKind === 'worker_cancelled') wakeLabel = `子任务已取消${goalSnippet}`
    else if (wakeKind === 'worker_closed') wakeLabel = `子任务会话已关闭${goalSnippet}`
    else if (wakeKind === 'dispatch_failed') wakeLabel = `子任务派发失败${goalSnippet}`
    else if (wakeKind === 'dispatch_unconfirmed') wakeLabel = `子任务派发超时${goalSnippet}`
    else if (wakeKind === 'worker_error') wakeLabel = `Worker 执行异常${goalSnippet}`
    else if (wakeKind === 'permission_request') wakeLabel = `权限审批待确认${goalSnippet}`
    else if (wakeKind === 'ui_resume') wakeLabel = `任务已恢复执行${goalSnippet}`
    else if (wakeKind === 'startup_recovery') wakeLabel = '重启恢复 · 待核查未完成任务'
    else if (wakeKind === 'system_unblocked') wakeLabel = `系统阻塞已自动解除${goalSnippet}`
    else if (wakeKind === 'auto_retry') wakeLabel = `已自动重试${goalSnippet}`
    return {
      entry,
      wakeKind,
      priority,
      urgent,
      taskId: rawTaskId,
      stage: rawStage,
      workerSessionId: rawWorkerSessionId,
      text,
      wakeMeta: {
        source: 'assistant-wake',
        wakeKind,
        taskId: rawTaskId,
        wakeLabel
      }
    }
  }

  if (entry.kind === 'watchdog_alert') {
    const text = String(entry.payload.text ?? '').trim()
    if (!text) return null
    const anomalyKind = typeof entry.payload.anomalyKind === 'string' ? entry.payload.anomalyKind : ''
    const goalSnippet = task?.goal ? `：${task.goal.slice(0, 50)}${task.goal.length > 50 ? '…' : ''}` : ''
    return {
      entry,
      wakeKind: 'watchdog_alert',
      priority,
      urgent: true,
      taskId: rawTaskId,
      stage: rawStage,
      workerSessionId: rawWorkerSessionId,
      text,
      wakeMeta: {
        source: 'assistant-wake',
        wakeKind: 'watchdog_alert',
        taskId: rawTaskId,
        wakeLabel: `Watchdog 告警${anomalyKind ? `(${anomalyKind})` : ''}${goalSnippet}`
      }
    }
  }

  if (entry.kind === 'queue_wake') {
    const taskId = String(entry.payload.taskId ?? '')
    if (!task || task.status !== 'open' || task.waitingOn !== 'assistant') return null
    const token = store.queueTokenFor(task)
    if (!token) return null
    const text = [
      '[依赖就绪通知] 以下任务的全部上游依赖已完成，可以开始派发：',
      `- taskId=${task.taskId} | goal=${task.goal} | executor=${task.executorSessionId ?? task.executorAgentId} | queueToken=${token}`,
      '请调用 mir_task_dispatch 派发该任务并传入 queueToken。'
    ].join('\n')
    const readyAt = typeof entry.payload.readyAt === 'number' ? entry.payload.readyAt : undefined
    return {
      entry,
      wakeKind: 'queue_wake',
      priority,
      urgent: false,
      taskId: task.taskId,
      stage: rawStage,
      workerSessionId: rawWorkerSessionId,
      text,
      wakeMeta: {
        source: 'assistant-wake',
        wakeKind: 'queue_wake',
        taskId: task.taskId,
        wakeLabel: `前置依赖就绪：${task.goal.slice(0, 60)}${task.goal.length > 60 ? '…' : ''}`
      },
      readyMark: readyAt !== undefined ? { taskId: task.taskId, readyAt } : undefined
    }
  }

  if (entry.kind === 'queue_blocked') {
    if (!task || task.status !== 'open') return null
    const text = `[依赖阻塞通知] 任务 ${task.taskId}（${task.goal}）的上游依赖失败或取消，请向用户汇报并确认处理方式。`
    return {
      entry,
      wakeKind: 'queue_blocked',
      priority,
      urgent: true,
      taskId: task.taskId,
      stage: rawStage,
      workerSessionId: rawWorkerSessionId,
      text,
      wakeMeta: {
        source: 'assistant-wake',
        wakeKind: 'queue_blocked',
        taskId: task.taskId,
        wakeLabel: `前置依赖异常：${task.goal.slice(0, 60)}${task.goal.length > 60 ? '…' : ''}`
      }
    }
  }

  if (entry.kind === 'ingress_event') {
    const text = String(entry.payload.text ?? '').trim()
    if (!text) return null
    const source = typeof entry.payload.source === 'string' ? entry.payload.source : 'external'
    const eventType = typeof entry.payload.eventType === 'string' ? entry.payload.eventType : 'event'
    const title = typeof entry.payload.title === 'string' ? entry.payload.title : ''
    const ingressPriority = typeof entry.payload.priority === 'string' ? entry.payload.priority : 'normal'
    const replyPolicy =
      typeof entry.payload.replyPolicy === 'string' ? entry.payload.replyPolicy : 'auto'
    const silent =
      typeof entry.payload.silent === 'boolean'
        ? entry.payload.silent
        : replyPolicy === 'auto' || replyPolicy === 'silent'
    const isUrgent = ingressPriority === 'urgent'
    const titleSnippet = title ? `：${title.slice(0, 50)}${title.length > 50 ? '…' : ''}` : ''
    return {
      entry,
      wakeKind: 'ingress_event',
      priority,
      urgent: isUrgent,
      ingressSource: source,
      ingressEventType: eventType,
      ingressTitle: title,
      replyPolicy,
      silent,
      text,
      wakeMeta: {
        source: 'assistant-wake',
        wakeKind: 'ingress_event',
        replyPolicy,
        silent,
        wakeLabel: `外部入站 [${source}]${titleSnippet}`
      }
    }
  }

  return null
}

/**
 * 排序规则：优先级高（数字小）在前；同优先级按 due / createdAt 升序。
 */
export function sortResolvedWakeEntries(entries: readonly ResolvedWakeEntry[]): ResolvedWakeEntry[] {
  return entries.slice().sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.entry.due !== b.entry.due) return a.entry.due - b.entry.due
    return a.entry.createdAt - b.entry.createdAt
  })
}

export interface BatchedWakeInputItem {
  entry: OutboxEntry
  wakeKind?: string
  priority?: number
  urgent?: boolean
  taskId?: string
  stage?: string
  workerSessionId?: string
  text?: string
}

/**
 * 纯函数：将多条到期唤醒条目合并为 1 条结构清晰的聚合唤醒消息。
 * - 若只传入 1 条，直接返回其原始单条文本（保持原格式不变）；
 * - 若传入 >= 2 条，按优先级与时间排序，逐条列出 taskId / stage / workerSessionId / 摘要与系统引导。
 */
export function buildBatchedWakePrompt(
  entries: readonly (ResolvedWakeEntry | OutboxEntry | BatchedWakeInputItem)[]
): string {
  if (!entries.length) return ''

  const normalized: Array<{
    entry: OutboxEntry
    wakeKind: string
    priority: number
    urgent: boolean
    taskId?: string
    stage?: string
    workerSessionId?: string
    text: string
  }> = entries.map((item) => {
    if ('entry' in item && item.entry) {
      const wakeKind = item.wakeKind ?? getWakeKind(item.entry)
      const priority = item.priority ?? getWakePriority(item.entry)
      const urgent = item.urgent ?? isUrgentWakeKind(wakeKind)
      return {
        entry: item.entry,
        wakeKind,
        priority,
        urgent,
        taskId:
          item.taskId ??
          (typeof item.entry.payload.taskId === 'string' ? item.entry.payload.taskId : undefined),
        stage:
          item.stage ??
          (typeof item.entry.payload.stage === 'string' ? item.entry.payload.stage : undefined),
        workerSessionId:
          item.workerSessionId ??
          (typeof item.entry.payload.workerSessionId === 'string'
            ? item.entry.payload.workerSessionId
            : undefined),
        text: (item.text ?? String(item.entry.payload.text ?? '')).trim()
      }
    }
    const raw = item as OutboxEntry
    const wakeKind = getWakeKind(raw)
    return {
      entry: raw,
      wakeKind,
      priority: getWakePriority(raw),
      urgent: isUrgentWakeKind(wakeKind),
      taskId: typeof raw.payload.taskId === 'string' ? raw.payload.taskId : undefined,
      stage: typeof raw.payload.stage === 'string' ? raw.payload.stage : undefined,
      workerSessionId:
        typeof raw.payload.workerSessionId === 'string' ? raw.payload.workerSessionId : undefined,
      text: String(raw.payload.text ?? '').trim()
    }
  })

  if (normalized.length === 1) {
    return normalized[0].text
  }

  const sorted = normalized.slice().sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.entry.due !== b.entry.due) return a.entry.due - b.entry.due
    return a.entry.createdAt - b.entry.createdAt
  })

  const urgentCount = sorted.filter((i) => i.urgent).length
  const lines: string[] = [
    `[批量后台唤醒] 共有 ${sorted.length} 条任务/Worker 事件同时到达${urgentCount > 0 ? `（含 ${urgentCount} 条高优告警，已置顶）` : ''}，请按优先级依次核查处理：`
  ]

  sorted.forEach((item, idx) => {
    const tag = item.urgent ? '高优' : '常规'
    const metaParts: string[] = [
      `type=${item.wakeKind}`,
      ...(item.taskId ? [`taskId=${item.taskId}`] : []),
      ...(item.stage ? [`stage=${item.stage}`] : []),
      ...(item.workerSessionId ? [`workerSessionId=${item.workerSessionId}`] : []),
      ...(typeof item.entry.payload.source === 'string'
        ? [`source=${item.entry.payload.source}`]
        : []),
      ...(typeof item.entry.payload.eventType === 'string'
        ? [`eventType=${item.entry.payload.eventType}`]
        : []),
      ...(typeof item.entry.payload.replyPolicy === 'string'
        ? [`replyPolicy=${item.entry.payload.replyPolicy}`]
        : [])
    ]
    lines.push('')
    lines.push(`### ${idx + 1}. [${tag} · ${wakeKindTitle(item.wakeKind)}] ${metaParts.join(' | ')}`)
    lines.push(item.text || '(无附加正文)')
  })

  lines.push('')
  lines.push(
    '[批量处理引导] 请优先处置高优告警（权限审批 / Watchdog 告警 / 异常阻塞），其余已空闲 Worker 请逐个调用 mir_read_agent 核查产出并推进后续阶段或结单；中间推进默认静默后台派发，仅在整条任务链全部收口或需用户拍板决策时再正式回复用户。'
  )
  return lines.join('\n')
}

export function buildBatchedWakeMeta(sorted: readonly ResolvedWakeEntry[]): AcpPromptMeta {
  if (sorted.length === 1) return sorted[0].wakeMeta
  const hasQueueBlocked = sorted.some((i) => i.wakeKind === 'queue_blocked')
  const hasWatchdog = sorted.some((i) => i.wakeKind === 'watchdog_alert')
  const hasPermission = sorted.some((i) => i.wakeKind === 'permission_request')
  const allIngress = sorted.every((i) => i.wakeKind === 'ingress_event')
  const primaryWakeKind = hasPermission
    ? 'permission_request'
    : hasQueueBlocked
      ? 'queue_blocked'
      : hasWatchdog
        ? 'watchdog_alert'
        : allIngress
          ? 'ingress_event'
          : 'batched_wake'
  const replyPolicy = allIngress
    ? sorted.some((i) => i.replyPolicy === 'notify_all')
      ? 'notify_all'
      : sorted.some((i) => i.replyPolicy === 'origin_only')
        ? 'origin_only'
        : sorted.every((i) => i.replyPolicy === 'silent')
          ? 'silent'
          : 'auto'
    : undefined
  const silent = allIngress ? sorted.every((i) => i.silent !== false) : undefined
  const urgentCount = sorted.filter((i) => i.urgent).length
  const labelSuffix = urgentCount > 0 ? `（含 ${urgentCount} 条告警）` : ''
  return {
    source: 'assistant-wake',
    wakeKind: primaryWakeKind,
    taskId: sorted.find((i) => i.taskId)?.taskId,
    ...(replyPolicy ? { replyPolicy } : {}),
    ...(typeof silent === 'boolean' ? { silent } : {}),
    wakeLabel: allIngress
      ? `批量外部入站 · ${sorted.length} 条事件${labelSuffix}`
      : `批量后台唤醒 · ${sorted.length} 条事件${labelSuffix}`
  }
}

export interface PumpOutboxBatchDeps {
  outbox: AssistantOutbox
  store: Pick<TaskStore, 'getTask' | 'queueTokenFor' | 'markReadyNotified'>
  resolvePrimarySession: () => Promise<string | null>
  isSessionPrompting: (sessionId: string) => boolean
  sendPrompt: (sessionId: string, prompt: Array<{ type: 'text'; text: string }>, meta: AcpPromptMeta) => Promise<void>
  deliverNonWake: (entry: OutboxEntry) => Promise<'ok' | 'defer'>
  maxBatchSize?: number
  deferDelayMs?: number
}

/**
 * 统一的 Outbox 泵送执行器（供 TaskCoordinator 与自动化单测共用）：
 * - 先处理非唤醒条目（desktop_toast / remote_notice）；
 * - 将所有到期的主会话唤醒条目解析并过滤过时项（过时项直接 markDelivered）；
 * - 有效唤醒条目按优先级排序后截取最多 `maxBatchSize`（默认 8）条合并投递：
 *   - 1 条：保持原有单条格式与 wakeMeta；
 *   - >= 2 条：通过 `buildBatchedWakePrompt` 合并为 1 次 `sendPrompt`；
 * - 主会话不可用/繁忙时整批 `deferBatch`；投递成功整批 `markDeliveredBatch` 并回写 `markReadyNotified`；
 *   投递抛错整批 `markFailedBatch`（指数退避，不丢消息也不重复消费）。
 */
export async function pumpOutboxEntries(deps: PumpOutboxBatchDeps): Promise<{
  deliveredCount: number
  deferredCount: number
  failedCount: number
  promptCalls: number
}> {
  const { outbox, store } = deps
  const maxBatchSize = Math.max(1, deps.maxBatchSize ?? OUTBOX_WAKE_BATCH_MAX_SIZE)
  const deferDelayMs = deps.deferDelayMs ?? 3000

  let deliveredCount = 0
  let deferredCount = 0
  let failedCount = 0
  let promptCalls = 0

  const due = outbox.due()
  if (!due.length) {
    outbox.prune()
    return { deliveredCount, deferredCount, failedCount, promptCalls }
  }

  const wakeCandidates: OutboxEntry[] = []
  const nonWakeEntries: OutboxEntry[] = []
  for (const entry of due) {
    if (isBatchableWakeEntry(entry)) wakeCandidates.push(entry)
    else nonWakeEntries.push(entry)
  }

  // 1. 先处理非唤醒条目
  for (const entry of nonWakeEntries) {
    try {
      const outcome = await deps.deliverNonWake(entry)
      if (outcome === 'defer') {
        outbox.defer(entry.id, deferDelayMs)
        deferredCount += 1
      } else {
        outbox.markDelivered(entry.id)
        deliveredCount += 1
      }
    } catch (err) {
      outbox.markFailed(entry.id, err)
      failedCount += 1
    }
  }

  // 2. 处理主会话唤醒条目（支持单条直发 & 多条批合并）
  if (wakeCandidates.length > 0) {
    const resolved: ResolvedWakeEntry[] = []
    const obsoleteIds: string[] = []
    for (const entry of wakeCandidates) {
      const item = resolveWakeEntry(entry, store)
      if (!item) {
        obsoleteIds.push(entry.id)
      } else {
        resolved.push(item)
      }
    }
    if (obsoleteIds.length > 0) {
      outbox.markDeliveredBatch(obsoleteIds)
      deliveredCount += obsoleteIds.length
    }

    if (resolved.length > 0) {
      const sorted = sortResolvedWakeEntries(resolved)
      const batch = sorted.slice(0, maxBatchSize)
      const overflow = sorted.slice(maxBatchSize)
      const batchIds = batch.map((b) => b.entry.id)

      const primarySessionId = await deps.resolvePrimarySession()
      if (!primarySessionId || deps.isSessionPrompting(primarySessionId)) {
        outbox.deferBatch(
          sorted.map((item) => item.entry.id),
          deferDelayMs
        )
        deferredCount += sorted.length
      } else {
        const text = batch.length === 1 ? batch[0].text : buildBatchedWakePrompt(batch)
        const wakeMeta = buildBatchedWakeMeta(batch)
        let sendError: unknown = null
        let sent = false
        try {
          promptCalls += 1
          await deps.sendPrompt(primarySessionId, [{ type: 'text', text }], wakeMeta)
          sent = true
        } catch (err) {
          sendError = err
        }

        if (sent) {
          outbox.markDeliveredBatch(batchIds)
          deliveredCount += batch.length
          for (const item of batch) {
            if (item.readyMark) {
              try {
                store.markReadyNotified(item.readyMark.taskId, item.readyMark.readyAt)
              } catch (err) {
                console.warn(
                  `[outboxBatch] markReadyNotified failed for ${item.readyMark.taskId}:`,
                  err
                )
              }
            }
          }
          // 超过单批上限的剩余条目稍后继续泵送（等主会话结束本轮自动触发）
          if (overflow.length > 0) {
            outbox.deferBatch(
              overflow.map((item) => item.entry.id),
              deferDelayMs
            )
            deferredCount += overflow.length
          }
        } else {
          outbox.markFailedBatch(batchIds, sendError)
          failedCount += batch.length
          if (overflow.length > 0) {
            outbox.deferBatch(
              overflow.map((item) => item.entry.id),
              deferDelayMs
            )
            deferredCount += overflow.length
          }
        }
      }
    }
  }

  outbox.prune()
  return { deliveredCount, deferredCount, failedCount, promptCalls }
}
