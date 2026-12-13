/**
 * Mir 定时任务引擎与外部 Webhook 回调主进程集成层（Scheduler）：
 *
 * - 持久化存储于 join(app.getPath('userData'), 'assistant-schedules', 'schedules.json')
 * - 定时轮询到期任务，触发时派发/唤醒 Mirai 主会话或指定 Worker 会话，并向所有窗口推送 `schedules:updated`
 * - 启动本地 HTTP Webhook 服务（默认 127.0.0.1:19840，占用自动顺延）
 */
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  ScheduleCreateInput,
  ScheduleJob,
  ScheduleRunRecord,
  ScheduleUpdateInput,
  ScheduleWebhookInfo
} from '../../shared/schedules'
import { getState as getAcpState, sendPrompt as sendAcpPrompt } from '../acp/sessionManager'
import { ensurePrimaryAssistantSession, getActiveAssistantSessionId, sendRemoteNotice } from '../remote/gateway'
import {
  computeNextCronRun,
  DEFAULT_INGRESS_DISCOVERY_FILE,
  DEFAULT_WEBHOOK_PORT,
  loadOrCreateIngressToken,
  parseCronExpression,
  ScheduleStore,
  ScheduleWebhookServer,
  writeIngressDiscoveryFile,
  type ScheduleExecutionResult
} from './schedulerCore'
import { dispatchAssistantTask, ingestExternalEvent } from './taskCoordinator'
import { getTriggerRouter, type ExternalTriggerEvent, type TriggerRouter } from './triggerRouter'

export {
  computeNextCronRun,
  getTriggerRouter,
  parseCronExpression,
  ScheduleStore,
  ScheduleWebhookServer
}
export type { ExternalTriggerEvent, TriggerRouter }

const TICK_INTERVAL_MS = 10_000

let globalStore: ScheduleStore | null = null
let globalWebhook: ScheduleWebhookServer | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let initialized = false
let ticking = false

function schedulesDir(): string {
  return join(app.getPath('userData'), 'assistant-schedules')
}

function broadcastSchedulesUpdated(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.webContents.send('schedules:updated')
  }
}

export function ensureSchedulerStore(): ScheduleStore {
  if (!globalStore) {
    globalStore = new ScheduleStore(schedulesDir())
    globalStore.onChanged = () => broadcastSchedulesUpdated()
  }
  return globalStore
}

function buildTriggeredPromptText(
  job: ScheduleJob,
  trigger: 'schedule' | 'manual' | 'webhook',
  payload?: unknown
): string {
  const scheduleDetail = job.naturalExpr?.trim()
    ? job.kind === 'cron' && job.cronExpr
      ? `定时任务（${job.naturalExpr.trim()} · cron: ${job.cronExpr}）`
      : `定时任务（${job.naturalExpr.trim()}）`
    : job.kind === 'cron'
      ? `定时任务（cron: ${job.cronExpr}）`
      : job.kind === 'interval'
        ? `定时任务（间隔 ${job.intervalMs}ms）`
        : '一次性定时任务'

  const triggerLabel =
    trigger === 'webhook'
      ? '外部 Webhook 回调'
      : trigger === 'manual'
        ? '手动立即执行'
        : scheduleDetail

  const lines = [
    `[定时/触发任务通知] ${triggerLabel}`,
    `任务名称：${job.name}（id=${job.id}）`,
    `执行指令：${job.prompt}`
  ]

  if (payload !== undefined && payload !== null) {
    let payloadStr = ''
    try {
      payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    } catch {
      payloadStr = String(payload)
    }
    const trimmed = payloadStr.trim()
    if (trimmed) {
      const clipped = trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}\n...(已截断)` : trimmed
      lines.push(`外部 Payload 摘要：\n${clipped}`)
    }
  }

  lines.push('请按上述任务指令开始执行，并在完成后通过当前会话汇报结果。')
  return lines.join('\n\n')
}

async function runScheduledJob(
  job: ScheduleJob,
  context: {
    runId: string
    trigger: 'schedule' | 'manual' | 'webhook'
    payload?: unknown
  }
): Promise<ScheduleExecutionResult> {
  const promptText = buildTriggeredPromptText(job, context.trigger, context.payload)

  const hasExplicitWorker = Boolean(job.targetCwd && job.targetCwd.trim())
  if (hasExplicitWorker) {
    const res = await dispatchAssistantTask({
      goal: `[定时任务] ${job.name}`,
      agentId: job.targetAgentId || 'mir-harness',
      cwd: job.targetCwd,
      prompt: promptText,
      note: `定时任务「${job.name}」已派发执行`
    })
    if (!res.ok) {
      return { status: 'error', error: res.message }
    }
    return { status: 'ok' }
  }

  let sessionId = getActiveAssistantSessionId()
  const acpState = getAcpState()
  let live = sessionId
    ? acpState.sessions.find((s) => s.sessionId === sessionId && s.status === 'active')
    : undefined

  if (!live) {
    sessionId = await ensurePrimaryAssistantSession()
    live = getAcpState().sessions.find((s) => s.sessionId === sessionId && s.status === 'active')
  }
  if (!live || !sessionId) {
    return { status: 'error', error: '无法启动或获取 Mirai 主会话' }
  }

  const wakeLabel =
    context.trigger === 'webhook'
      ? `Webhook 触发：${job.name}`
      : context.trigger === 'manual'
        ? `手动触发定时任务：${job.name}`
        : `定时执行：${job.name}`

  const wakeKind = context.trigger === 'webhook' ? 'schedule_webhook' : 'schedule_trigger'

  // 若主会话当前空闲，直接投递并保持既有定时任务/Webhook 语义；否则复用入站通道入队缓冲
  try {
    await sendAcpPrompt(sessionId, [{ type: 'text', text: promptText }], {
      source: 'assistant-wake',
      wakeKind,
      wakeLabel
    })
  } catch (err) {
    // 若直接唤醒失败，降级尝试通过入站服务排队重试
    const fallback = await ingestExternalEvent({
      source: context.trigger === 'webhook' ? `webhook:${job.id}` : `schedule:${job.id}`,
      sourceType: context.trigger === 'webhook' ? 'webhook' : 'schedule',
      eventType: wakeKind,
      title: wakeLabel,
      body: promptText,
      payload: context.payload,
      priority: 'high',
      replyPolicy: 'notify_all',
      silent: false,
      dedupeKey: `schedule:${job.id}:${context.runId}`
    })
    if (!fallback.ok) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) }
    }
  }

  sendRemoteNotice(`⏰ ${wakeLabel}`)
  return { status: 'ok' }
}

function triggerJobAsync(
  jobId: string,
  trigger: 'schedule' | 'manual' | 'webhook',
  payload?: unknown
): { ok: boolean; run?: ScheduleRunRecord; error?: string } {
  const store = ensureSchedulerStore()
  const existing = store.get(jobId)
  if (!existing) {
    return { ok: false, error: `定时任务不存在：${jobId}` }
  }

  const { job, run } = store.beginRun(jobId, trigger, payload)
  void runScheduledJob(job, { runId: run.runId, trigger, payload })
    .then((outcome) => {
      store.finishRun(jobId, run.runId, outcome)
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      store.finishRun(jobId, run.runId, { status: 'error', error: msg })
    })

  return { ok: true, run }
}

async function tickScheduler(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const store = ensureSchedulerStore()
    const due = store.dueJobs(Date.now())
    for (const job of due) {
      triggerJobAsync(job.id, 'schedule')
    }
  } finally {
    ticking = false
  }
}

function serializeWebhookPayloadForRouting(payload: unknown): string {
  if (payload === undefined || payload === null) return ''
  if (typeof payload === 'string') return payload
  try {
    return JSON.stringify(payload)
  } catch {
    return String(payload)
  }
}

export async function handleWebhook(
  jobId: string,
  payload?: unknown,
  options?: { router?: TriggerRouter }
): Promise<{
  ok: boolean
  runId?: string
  dropped?: boolean
  reason?: string
  error?: string
}> {
  const store = ensureSchedulerStore()
  const existing = store.get(jobId)
  if (!existing) {
    return { ok: false, error: `定时任务不存在：${jobId}` }
  }

  const payloadObj =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined
  const sender =
    typeof payloadObj?.sender === 'string'
      ? payloadObj.sender
      : typeof payloadObj?.from === 'string'
        ? payloadObj.from
        : undefined
  const subject =
    typeof payloadObj?.subject === 'string' ? payloadObj.subject : existing.name

  const router = options?.router ?? getTriggerRouter()
  const event: ExternalTriggerEvent = {
    id: `wh_${randomUUID().slice(0, 12)}`,
    source: 'webhook',
    threadId: `schedule:${jobId}`,
    sender,
    subject,
    content: serializeWebhookPayloadForRouting(payload),
    receivedAt: Date.now(),
    metadata: {
      jobId,
      jobName: existing.name
    }
  }

  const decision = await router.route(event)
  if (decision.action === 'drop') {
    console.warn(`[scheduler] webhook dropped by TriggerRouter (jobId=${jobId}, reason=${decision.reason})`)
    return {
      ok: true,
      dropped: true,
      reason: decision.reason
    }
  }

  const res = triggerJobAsync(jobId, 'webhook', payload)
  return { ok: res.ok, runId: res.run?.runId, error: res.error }
}

export async function initScheduler(): Promise<ScheduleWebhookInfo> {
  const store = ensureSchedulerStore()
  const tokenFile = join(schedulesDir(), 'ingress.token')
  const ingressToken = loadOrCreateIngressToken(tokenFile)
  if (!globalWebhook) {
    globalWebhook = new ScheduleWebhookServer({
      store,
      preferredPort: DEFAULT_WEBHOOK_PORT,
      ingressToken,
      onTriggerJob: async (jobId, payload) => {
        return handleWebhook(jobId, payload)
      },
      onIngress: async (payload) => {
        return ingestExternalEvent(payload)
      }
    })
  }
  const webhookInfo = await globalWebhook.start()
  if (webhookInfo.enabled && webhookInfo.baseUrl) {
    try {
      writeIngressDiscoveryFile(DEFAULT_INGRESS_DISCOVERY_FILE, {
        url: `${webhookInfo.baseUrl}/hooks/ingress`,
        token: ingressToken,
        pid: process.pid,
        updatedAt: Date.now()
      })
    } catch (err) {
      console.warn('[scheduler] write ingress discovery file failed:', err)
    }
  }

  if (!initialized) {
    initialized = true
    tickTimer = setInterval(() => {
      void tickScheduler()
    }, TICK_INTERVAL_MS)
    tickTimer.unref?.()
    setTimeout(() => {
      void tickScheduler()
    }, 2000).unref?.()
  }
  return webhookInfo
}

export function stopScheduler(): void {
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  if (globalWebhook) {
    globalWebhook.stop()
    globalWebhook = null
  }
  initialized = false
}

export function listSchedules(): ScheduleJob[] {
  return ensureSchedulerStore().list()
}

export function getSchedule(id: string): ScheduleJob | undefined {
  return ensureSchedulerStore().get(id)
}

export function createSchedule(input: ScheduleCreateInput): ScheduleJob {
  return ensureSchedulerStore().create(input)
}

export function updateSchedule(id: string, patch: ScheduleUpdateInput): ScheduleJob {
  return ensureSchedulerStore().update(id, patch)
}

export function deleteSchedule(id: string): { ok: boolean } {
  return ensureSchedulerStore().delete(id)
}

export function triggerSchedule(
  id: string,
  payload?: unknown
): { ok: boolean; run?: ScheduleRunRecord } {
  const res = triggerJobAsync(id, 'manual', payload)
  if (!res.ok) {
    throw new Error(res.error || `触发任务失败：${id}`)
  }
  return { ok: true, run: res.run }
}

export function getScheduleWebhookInfo(): ScheduleWebhookInfo {
  return globalWebhook ? globalWebhook.info() : { enabled: false, port: 0, baseUrl: '' }
}
