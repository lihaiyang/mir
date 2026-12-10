/**
 * Mir 定时任务与外部 Webhook 回调共享契约（主进程 ↔ 渲染进程）。
 */

export type ScheduleKind = 'cron' | 'interval' | 'once' | 'webhook'
export type ScheduleRunStatus = 'ok' | 'error' | 'running'

export interface ScheduleRunRecord {
  runId: string
  trigger: 'schedule' | 'manual' | 'webhook'
  startedAt: number
  endedAt?: number
  status: ScheduleRunStatus
  error?: string
  payloadPreview?: string
}

export interface ScheduleJob {
  id: string
  name: string
  enabled: boolean
  kind: ScheduleKind
  cronExpr?: string
  intervalMs?: number
  runAt?: number
  naturalExpr?: string
  prompt: string
  targetAgentId?: string
  targetCwd?: string
  webhookToken?: string
  webhookEnabled?: boolean
  createdBy: 'user' | 'assistant'
  createdAt: number
  updatedAt: number
  lastRunAt?: number
  nextRunAt?: number
  lastStatus?: ScheduleRunStatus
  lastError?: string
  runCount: number
  recentRuns?: ScheduleRunRecord[]
}

export interface ScheduleCreateInput {
  name: string
  kind: ScheduleKind
  enabled?: boolean
  cronExpr?: string
  intervalMs?: number
  runAt?: number
  naturalExpr?: string
  prompt: string
  targetAgentId?: string
  targetCwd?: string
  webhookEnabled?: boolean
  webhookToken?: string
  createdBy?: 'user' | 'assistant'
}

export interface ScheduleUpdateInput {
  name?: string
  enabled?: boolean
  kind?: ScheduleKind
  cronExpr?: string
  intervalMs?: number
  runAt?: number
  naturalExpr?: string
  prompt?: string
  targetAgentId?: string
  targetCwd?: string
  webhookEnabled?: boolean
  webhookToken?: string
}

export interface ScheduleWebhookInfo {
  enabled: boolean
  port: number
  baseUrl: string
}
