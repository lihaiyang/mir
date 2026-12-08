import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

export type ScheduleKind = 'cron' | 'interval' | 'once' | 'webhook'
export type ScheduleRunStatus = 'ok' | 'error' | 'running'
export type ScheduleTriggerSource = 'cron' | 'interval' | 'once' | 'webhook' | 'manual' | string

export interface ScheduleRunRecord {
  id: string
  jobId?: string
  startedAt: number
  finishedAt?: number
  endedAt?: number
  status: ScheduleRunStatus
  trigger?: ScheduleTriggerSource
  sessionId?: string
  summary?: string
  error?: string
  durationMs?: number
}

export interface ScheduleJob {
  id: string
  name: string
  enabled: boolean
  kind: ScheduleKind
  cronExpr?: string
  intervalMs?: number
  runAt?: number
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
  enabled?: boolean
  kind: ScheduleKind
  cronExpr?: string
  intervalMs?: number
  runAt?: number
  prompt: string
  targetAgentId?: string
  targetCwd?: string
  webhookEnabled?: boolean
  webhookToken?: string
}

export type ScheduleUpdateInput = Partial<ScheduleCreateInput>

export interface ScheduleWebhookInfo {
  enabled: boolean
  port: number
  baseUrl: string
}

export const useSchedulesStore = defineStore('schedules', () => {
  const jobs = ref<ScheduleJob[]>([])
  const webhookInfo = ref<ScheduleWebhookInfo>({
    enabled: false,
    port: 0,
    baseUrl: ''
  })
  const selectedScheduleId = ref<string | null>(null)
  const creatingNew = ref(false)
  const loading = ref(false)
  const error = ref('')

  let initialized = false
  let disposeListener: (() => void) | null = null

  const selectedJob = computed<ScheduleJob | null>(() => {
    if (!selectedScheduleId.value) return null
    return jobs.value.find((j) => j.id === selectedScheduleId.value) ?? null
  })

  const enabledCount = computed(() => jobs.value.filter((j) => j.enabled).length)

  const sortedJobs = computed(() =>
    [...jobs.value].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  )

  const isEditingView = computed(() => creatingNew.value || Boolean(selectedScheduleId.value))

  async function refreshAll(): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const api = window.electronAPI
      const [list, info] = await Promise.all([
        typeof api.scheduleList === 'function' ? api.scheduleList() : Promise.resolve([]),
        typeof api.scheduleWebhookInfo === 'function'
          ? api.scheduleWebhookInfo()
          : Promise.resolve({ enabled: false, port: 0, baseUrl: '' })
      ])
      jobs.value = Array.isArray(list) ? list : []
      if (info && typeof info === 'object') {
        webhookInfo.value = info
      }
      if (
        selectedScheduleId.value &&
        !jobs.value.some((j) => j.id === selectedScheduleId.value)
      ) {
        selectedScheduleId.value = null
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    } finally {
      loading.value = false
    }
  }

  function init(): void {
    if (initialized) return
    initialized = true
    void refreshAll()
    if (typeof window.electronAPI.onSchedulesUpdated === 'function') {
      disposeListener = window.electronAPI.onSchedulesUpdated(() => {
        void refreshAll()
      })
    }
  }

  function dispose(): void {
    disposeListener?.()
    disposeListener = null
    initialized = false
  }

  function selectSchedule(id: string | null): void {
    creatingNew.value = false
    selectedScheduleId.value = id
  }

  function startCreate(): void {
    selectedScheduleId.value = null
    creatingNew.value = true
  }

  function closeEditor(): void {
    creatingNew.value = false
    selectedScheduleId.value = null
  }

  async function createJob(input: ScheduleCreateInput): Promise<ScheduleJob> {
    const created = await window.electronAPI.scheduleCreate(input)
    await refreshAll()
    creatingNew.value = false
    selectedScheduleId.value = created.id
    return created
  }

  async function updateJob(id: string, patch: ScheduleUpdateInput): Promise<ScheduleJob> {
    const updated = await window.electronAPI.scheduleUpdate(id, patch)
    await refreshAll()
    selectedScheduleId.value = updated.id
    return updated
  }

  async function toggleJobEnabled(job: ScheduleJob): Promise<ScheduleJob> {
    return updateJob(job.id, { enabled: !job.enabled })
  }

  async function deleteJob(id: string): Promise<{ ok: boolean }> {
    const res = await window.electronAPI.scheduleDelete(id)
    if (selectedScheduleId.value === id) {
      selectedScheduleId.value = null
    }
    await refreshAll()
    return res
  }

  async function triggerJob(
    id: string,
    payload?: unknown
  ): Promise<{ ok: boolean; run?: ScheduleRunRecord }> {
    const res = await window.electronAPI.scheduleTrigger(id, payload)
    await refreshAll()
    return res
  }

  function buildWebhookUrl(jobId: string): string {
    const base = (webhookInfo.value.baseUrl || '').replace(/\/+$/, '')
    if (base) return `${base}/hooks/schedule/${jobId}`
    const port = webhookInfo.value.port || 0
    if (port > 0) return `http://127.0.0.1:${port}/hooks/schedule/${jobId}`
    return `/hooks/schedule/${jobId}`
  }

  return {
    jobs,
    sortedJobs,
    webhookInfo,
    selectedScheduleId,
    selectedJob,
    creatingNew,
    isEditingView,
    enabledCount,
    loading,
    error,
    init,
    dispose,
    refreshAll,
    selectSchedule,
    startCreate,
    closeEditor,
    createJob,
    updateJob,
    toggleJobEnabled,
    deleteJob,
    triggerJob,
    buildWebhookUrl
  }
})
