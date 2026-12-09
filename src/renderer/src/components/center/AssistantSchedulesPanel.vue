<template>
  <div class="schedule-panel">
    <!-- 顶部栏 -->
    <header class="sp-header">
      <div class="sp-header-left">
        <button
          type="button"
          class="sp-back-btn"
          :title="t('schedules.backToChat')"
          @click="$emit('close')"
        >
          <Icon name="arrow-left" :size="13" />
          <span>{{ t('schedules.backToChat') }}</span>
        </button>
        <span class="sp-divider" />
        <span class="sp-mode-pill" :class="{ 'is-enabled': form.enabled }">
          <span class="sp-mode-dot" />
          {{ isCreate ? t('schedules.newSchedule') : (form.enabled ? t('schedules.enabled') : t('schedules.paused')) }}
        </span>
        <span v-if="job" class="sp-id td-mono" :title="job.id">{{ job.id }}</span>
        <span v-if="job?.lastStatus" class="sp-status-tag" :class="`is-${job.lastStatus}`">
          {{ statusLabel(job.lastStatus) }}
        </span>
      </div>

      <div class="sp-header-actions">
        <button
          v-if="job"
          type="button"
          class="sp-btn sp-btn--accent"
          :disabled="triggering"
          @click="handleTrigger"
        >
          <Icon name="play" :size="11" />
          <span>{{ triggering ? t('schedules.triggering') : t('schedules.triggerNow') }}</span>
        </button>
        <button
          v-if="job"
          type="button"
          class="sp-btn sp-btn--danger"
          :disabled="deleting"
          @click="handleDelete"
        >
          <Icon name="trash" :size="12" />
          <span>{{ deleting ? t('schedules.deleting') : t('schedules.delete') }}</span>
        </button>
      </div>
    </header>

    <!-- 主体内容 -->
    <div class="sp-body">
      <div v-if="feedbackMsg" class="sp-banner" :class="`sp-banner--${feedbackType}`">
        <span>{{ feedbackMsg }}</span>
        <button type="button" class="sp-banner-close" @click="feedbackMsg = ''">✕</button>
      </div>

      <!-- 基础配置卡片 -->
      <section class="sp-section">
        <div class="sp-section-head">
          <h3 class="sp-section-title">
            {{ isCreate ? t('schedules.createTitle') : t('schedules.editTitle') }}
          </h3>
          <label class="sp-switch">
            <input v-model="form.enabled" type="checkbox" />
            <span class="sp-switch-track" />
            <span class="sp-switch-label">
              {{ form.enabled ? t('schedules.enabled') : t('schedules.paused') }}
            </span>
          </label>
        </div>

        <div class="sp-form-grid">
          <div class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.nameLabel') }}</label>
            <input
              v-model="form.name"
              type="text"
              class="sp-input"
              :placeholder="t('schedules.namePlaceholder')"
            />
          </div>

          <!-- 触发模式 -->
          <div class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.kindLabel') }}</label>
            <div class="sp-kind-group" role="radiogroup">
              <button
                v-for="opt in kindOptions"
                :key="opt.value"
                type="button"
                class="sp-kind-btn"
                :class="{ active: form.kind === opt.value }"
                @click="form.kind = opt.value"
              >
                <span class="sp-kind-name">{{ opt.label }}</span>
                <span class="sp-kind-desc">{{ opt.desc }}</span>
              </button>
            </div>
          </div>

          <!-- Cron 模式 -->
          <div v-if="form.kind === 'cron'" class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.cronLabel') }}</label>
            <input
              v-model="form.cronExpr"
              type="text"
              class="sp-input sp-mono"
              placeholder="0 9 * * *"
            />
            <div class="sp-presets">
              <span class="sp-presets-label">{{ t('schedules.cronPresetsLabel') }}</span>
              <button
                v-for="preset in cronPresets"
                :key="preset.expr"
                type="button"
                class="sp-preset-chip"
                :class="{ active: form.cronExpr.trim() === preset.expr }"
                @click="form.cronExpr = preset.expr"
              >
                <span>{{ preset.label }}</span>
                <code class="sp-mono">{{ preset.expr }}</code>
              </button>
            </div>
            <div class="sp-hint">{{ t('schedules.cronHint') }}</div>
          </div>

          <!-- 固定间隔模式 -->
          <div v-if="form.kind === 'interval'" class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.intervalLabel') }}</label>
            <div class="sp-interval-row">
              <input
                v-model.number="intervalValue"
                type="number"
                min="1"
                step="1"
                class="sp-input sp-input--num"
              />
              <select v-model="intervalUnit" class="sp-select">
                <option value="seconds">{{ t('schedules.unitSeconds') }}</option>
                <option value="minutes">{{ t('schedules.unitMinutes') }}</option>
                <option value="hours">{{ t('schedules.unitHours') }}</option>
              </select>
              <div class="sp-interval-quick">
                <button
                  v-for="q in intervalPresets"
                  :key="q.ms"
                  type="button"
                  class="sp-preset-chip"
                  @click="applyIntervalMs(q.ms)"
                >
                  {{ q.label }}
                </button>
              </div>
            </div>
          </div>

          <!-- 一次性执行时间 -->
          <div v-if="form.kind === 'once'" class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.runAtLabel') }}</label>
            <div class="sp-once-row">
              <input
                v-model="runAtLocal"
                type="datetime-local"
                class="sp-input sp-input--datetime"
              />
              <div class="sp-interval-quick">
                <button
                  v-for="q in oncePresets"
                  :key="q.offsetMs"
                  type="button"
                  class="sp-preset-chip"
                  @click="applyOnceOffset(q.offsetMs)"
                >
                  {{ q.label }}
                </button>
              </div>
            </div>
          </div>

          <!-- 仅外部 Webhook 提示 -->
          <div v-if="form.kind === 'webhook'" class="sp-field sp-field--full">
            <div class="sp-webhook-note">
              <Icon name="info" :size="13" />
              <span>{{ t('schedules.webhookOnlyHint') }}</span>
            </div>
          </div>

          <!-- 执行指令 prompt -->
          <div class="sp-field sp-field--full">
            <label class="sp-label">{{ t('schedules.promptLabel') }}</label>
            <textarea
              v-model="form.prompt"
              rows="5"
              class="sp-textarea"
              :placeholder="t('schedules.promptPlaceholder')"
            />
            <div class="sp-hint">{{ t('schedules.promptHint') }}</div>
          </div>

          <!-- 目标目录 & Agent -->
          <div class="sp-field">
            <label class="sp-label">{{ t('schedules.targetCwdLabel') }}</label>
            <div class="sp-cwd-row">
              <input
                v-model="form.targetCwd"
                type="text"
                class="sp-input sp-mono"
                :placeholder="t('schedules.targetCwdPlaceholder')"
              />
              <button type="button" class="sp-btn" @click="browseCwd">
                {{ t('schedules.browse') }}
              </button>
            </div>
          </div>

          <div class="sp-field">
            <label class="sp-label">{{ t('schedules.targetAgentLabel') }}</label>
            <select v-model="form.targetAgentId" class="sp-select sp-select--full">
              <option value="">{{ t('schedules.agentDefault') }}</option>
              <option v-for="agent in agentOptions" :key="agent.id" :value="agent.id">
                {{ agent.name }} ({{ agent.id }})
              </option>
            </select>
          </div>
        </div>

        <!-- 保存按钮行 -->
        <div class="sp-form-actions">
          <div v-if="job" class="sp-meta-inline">
            <span>{{ t('schedules.runCountLabel', { count: job.runCount }) }}</span>
            <span v-if="job.nextRunAt">· {{ t('schedules.nextRunAt') }}: {{ formatFullTime(job.nextRunAt) }}</span>
            <span v-if="job.lastRunAt">· {{ t('schedules.lastRunAt') }}: {{ formatFullTime(job.lastRunAt) }}</span>
          </div>
          <div class="sp-form-buttons">
            <button type="button" class="sp-btn" @click="$emit('close')">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="sp-btn sp-btn--primary"
              :disabled="saving || !canSubmit"
              @click="handleSave"
            >
              {{ saving ? t('schedules.saving') : (isCreate ? t('schedules.createBtn') : t('schedules.saveBtn')) }}
            </button>
          </div>
        </div>
      </section>

      <!-- 外部回调 (Webhook) 信息区 -->
      <section class="sp-section">
        <div class="sp-section-head">
          <div class="sp-section-title-group">
            <h3 class="sp-section-title">{{ t('schedules.webhookSectionTitle') }}</h3>
            <span
              class="sp-webhook-status"
              :class="{ online: schedulesStore.webhookInfo.enabled }"
            >
              {{
                schedulesStore.webhookInfo.enabled
                  ? t('schedules.webhookListening', { port: schedulesStore.webhookInfo.port })
                  : t('schedules.webhookOffline')
              }}
            </span>
          </div>
          <label class="sp-switch">
            <input v-model="form.webhookEnabled" type="checkbox" />
            <span class="sp-switch-track" />
            <span class="sp-switch-label">{{ t('schedules.webhookAllowLabel') }}</span>
          </label>
        </div>

        <div v-if="isCreate" class="sp-empty-box">
          {{ t('schedules.webhookCreateHint') }}
        </div>

        <template v-else-if="job">
          <div class="sp-webhook-card">
            <div class="sp-kv-block">
              <div class="sp-kv-head">
                <span class="sp-label">{{ t('schedules.webhookUrlLabel') }}</span>
                <button type="button" class="sp-copy-btn" @click="copyText(webhookUrl, 'url')">
                  <Icon :name="copiedKey === 'url' ? 'check' : 'copy'" :size="11" />
                  <span>{{ copiedKey === 'url' ? t('schedules.copied') : t('schedules.copyUrl') }}</span>
                </button>
              </div>
              <code class="sp-code-line sp-mono">{{ webhookUrl }}</code>
            </div>

            <div class="sp-kv-block">
              <div class="sp-kv-head">
                <span class="sp-label">{{ t('schedules.webhookTokenLabel') }}</span>
                <div class="sp-kv-actions">
                  <button
                    v-if="job.webhookToken"
                    type="button"
                    class="sp-copy-btn"
                    @click="showToken = !showToken"
                  >
                    <Icon :name="showToken ? 'eye-off' : 'eye'" :size="11" />
                    <span>{{ showToken ? t('schedules.hide') : t('schedules.show') }}</span>
                  </button>
                  <button
                    v-if="job.webhookToken"
                    type="button"
                    class="sp-copy-btn"
                    @click="copyText(job.webhookToken, 'token')"
                  >
                    <Icon :name="copiedKey === 'token' ? 'check' : 'copy'" :size="11" />
                    <span>{{ copiedKey === 'token' ? t('schedules.copied') : t('schedules.copyToken') }}</span>
                  </button>
                </div>
              </div>
              <code class="sp-code-line sp-mono">
                {{ job.webhookToken ? (showToken ? job.webhookToken : maskedToken) : t('schedules.noToken') }}
              </code>
            </div>

            <div class="sp-kv-block">
              <div class="sp-kv-head">
                <span class="sp-label">{{ t('schedules.webhookCurlLabel') }}</span>
                <button type="button" class="sp-copy-btn" @click="copyText(curlExample, 'curl')">
                  <Icon :name="copiedKey === 'curl' ? 'check' : 'copy'" :size="11" />
                  <span>{{ copiedKey === 'curl' ? t('schedules.copied') : t('schedules.copyCurl') }}</span>
                </button>
              </div>
              <pre class="sp-code-pre sp-mono">{{ curlExample }}</pre>
            </div>
          </div>
        </template>
      </section>

      <!-- 最近执行记录 -->
      <section v-if="job" class="sp-section">
        <div class="sp-section-head">
          <h3 class="sp-section-title">{{ t('schedules.recentRunsTitle') }}</h3>
          <span class="sp-muted-count">
            {{ t('schedules.recentRunsCount', { count: recentRuns.length }) }}
          </span>
        </div>

        <div v-if="job.lastError" class="sp-error-box">
          <strong>{{ t('schedules.lastErrorLabel') }}:</strong> {{ job.lastError }}
        </div>

        <div v-if="recentRuns.length === 0" class="sp-empty-box">
          {{ t('schedules.noRunsYet') }}
        </div>

        <ul v-else class="sp-runs-list">
          <li v-for="run in recentRuns" :key="run.id" class="sp-run-item">
            <div class="sp-run-top">
              <span class="sp-run-status" :class="`is-${run.status}`">
                <span class="sp-run-dot" />
                {{ statusLabel(run.status) }}
              </span>
              <span v-if="run.trigger" class="sp-run-trigger">{{ triggerLabel(run.trigger) }}</span>
              <span v-if="runDurationText(run)" class="sp-run-dur sp-mono">{{ runDurationText(run) }}</span>
              <span class="sp-run-time sp-mono">{{ formatFullTime(run.startedAt) }}</span>
            </div>
            <div v-if="run.summary" class="sp-run-summary">{{ run.summary }}</div>
            <div v-if="run.error" class="sp-run-error">{{ run.error }}</div>
            <div v-if="run.sessionId" class="sp-run-session">
              <button
                type="button"
                class="sp-link-btn sp-mono"
                @click="$emit('open-session', run.sessionId)"
              >
                {{ t('schedules.openSession') }}: {{ run.sessionId }}
                <Icon name="external-link" :size="11" />
              </button>
            </div>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAcpStore } from '../../stores/acp'
import {
  useSchedulesStore,
  type ScheduleCreateInput,
  type ScheduleJob,
  type ScheduleKind,
  type ScheduleRunRecord,
  type ScheduleRunStatus
} from '../../stores/schedules'
import Icon from '../ui/Icon.vue'

const props = defineProps<{
  job: ScheduleJob | null
  isCreate: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-session', sessionId: string): void
}>()

const { t } = useI18n()
const schedulesStore = useSchedulesStore()
const acpStore = useAcpStore()

const form = reactive<{
  name: string
  enabled: boolean
  kind: ScheduleKind
  cronExpr: string
  prompt: string
  targetAgentId: string
  targetCwd: string
  webhookEnabled: boolean
}>({
  name: '',
  enabled: true,
  kind: 'cron',
  cronExpr: '0 9 * * *',
  prompt: '',
  targetAgentId: '',
  targetCwd: '',
  webhookEnabled: true
})

const intervalValue = ref(30)
const intervalUnit = ref<'seconds' | 'minutes' | 'hours'>('minutes')
const runAtLocal = ref('')
const saving = ref(false)
const triggering = ref(false)
const deleting = ref(false)
const showToken = ref(false)
const copiedKey = ref<'url' | 'token' | 'curl' | null>(null)
const feedbackMsg = ref('')
const feedbackType = ref<'success' | 'error'>('success')

let copyTimer: ReturnType<typeof setTimeout> | null = null
let feedbackTimer: ReturnType<typeof setTimeout> | null = null

const kindOptions = computed(() => [
  { value: 'cron' as const, label: t('schedules.kindCron'), desc: t('schedules.kindCronDesc') },
  { value: 'interval' as const, label: t('schedules.kindInterval'), desc: t('schedules.kindIntervalDesc') },
  { value: 'once' as const, label: t('schedules.kindOnce'), desc: t('schedules.kindOnceDesc') },
  { value: 'webhook' as const, label: t('schedules.kindWebhook'), desc: t('schedules.kindWebhookDesc') }
])

const cronPresets = computed(() => [
  { label: t('schedules.presetEveryHour'), expr: '0 * * * *' },
  { label: t('schedules.presetDaily9am'), expr: '0 9 * * *' },
  { label: t('schedules.presetWorkday9am'), expr: '0 9 * * 1-5' },
  { label: t('schedules.presetDailyMidnight'), expr: '0 0 * * *' }
])

const intervalPresets = computed(() => [
  { label: t('schedules.interval5m'), ms: 5 * 60_000 },
  { label: t('schedules.interval30m'), ms: 30 * 60_000 },
  { label: t('schedules.interval1h'), ms: 60 * 60_000 },
  { label: t('schedules.interval6h'), ms: 6 * 60 * 60_000 }
])

const oncePresets = computed(() => [
  { label: t('schedules.once10m'), offsetMs: 10 * 60_000 },
  { label: t('schedules.once1h'), offsetMs: 60 * 60_000 },
  { label: t('schedules.onceTomorrow9am'), offsetMs: -1 }
])

const agentOptions = computed(() =>
  acpStore.config.agents.map((a) => ({ id: a.id, name: a.name || a.id }))
)

function toLocalDatetimeInput(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function applyIntervalMs(ms: number): void {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
    intervalUnit.value = 'hours'
    intervalValue.value = Math.max(1, ms / 3_600_000)
  } else if (ms >= 60_000 && ms % 60_000 === 0) {
    intervalUnit.value = 'minutes'
    intervalValue.value = Math.max(1, ms / 60_000)
  } else {
    intervalUnit.value = 'seconds'
    intervalValue.value = Math.max(1, Math.round(ms / 1000))
  }
}

function computeIntervalMs(): number {
  const val = Math.max(1, Number(intervalValue.value) || 1)
  if (intervalUnit.value === 'hours') return val * 3_600_000
  if (intervalUnit.value === 'minutes') return val * 60_000
  return val * 1000
}

function applyOnceOffset(offsetMs: number): void {
  if (offsetMs === -1) {
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    runAtLocal.value = toLocalDatetimeInput(d.getTime())
  } else {
    runAtLocal.value = toLocalDatetimeInput(Date.now() + offsetMs)
  }
}

function syncFromJob(job: ScheduleJob | null, isCreate: boolean): void {
  feedbackMsg.value = ''
  showToken.value = false
  if (isCreate || !job) {
    form.name = ''
    form.enabled = true
    form.kind = 'cron'
    form.cronExpr = '0 9 * * *'
    form.prompt = ''
    form.targetAgentId = ''
    form.targetCwd = ''
    form.webhookEnabled = true
    applyIntervalMs(30 * 60_000)
    runAtLocal.value = toLocalDatetimeInput(Date.now() + 60 * 60_000)
    return
  }
  form.name = job.name
  form.enabled = job.enabled
  form.kind = job.kind
  form.cronExpr = job.cronExpr || '0 9 * * *'
  form.prompt = job.prompt
  form.targetAgentId = job.targetAgentId || ''
  form.targetCwd = job.targetCwd || ''
  form.webhookEnabled = job.webhookEnabled ?? job.kind === 'webhook'
  applyIntervalMs(job.intervalMs || 30 * 60_000)
  runAtLocal.value = toLocalDatetimeInput(job.runAt || Date.now() + 60 * 60_000)
}

watch(
  () => [props.job?.id, props.job?.updatedAt, props.isCreate] as const,
  () => {
    syncFromJob(props.job, props.isCreate)
  },
  { immediate: true }
)

const canSubmit = computed(() => {
  if (!form.name.trim() || !form.prompt.trim()) return false
  if (form.kind === 'cron' && !form.cronExpr.trim()) return false
  if (form.kind === 'interval' && computeIntervalMs() < 1000) return false
  if (form.kind === 'once' && !runAtLocal.value) return false
  return true
})

const webhookUrl = computed(() => {
  if (!props.job) return ''
  return schedulesStore.buildWebhookUrl(props.job.id)
})

const maskedToken = computed(() => {
  const token = props.job?.webhookToken || ''
  if (!token) return ''
  if (token.length <= 10) return '••••••••'
  return `${token.slice(0, 4)}••••••••${token.slice(-4)}`
})

const curlExample = computed(() => {
  if (!props.job) return ''
  const url = webhookUrl.value
  const token = props.job.webhookToken || '<WEBHOOK_TOKEN>'
  return `curl -X POST "${url}" \\\n  -H "Authorization: Bearer ${token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"source":"external","payload":{"note":"triggered"}}'`
})

const recentRuns = computed<ScheduleRunRecord[]>(() => {
  const list = props.job?.recentRuns ?? []
  return [...list].sort((a, b) => b.startedAt - a.startedAt)
})

function showFeedback(msg: string, type: 'success' | 'error' = 'success'): void {
  feedbackMsg.value = msg
  feedbackType.value = type
  if (feedbackTimer) clearTimeout(feedbackTimer)
  feedbackTimer = setTimeout(() => {
    feedbackMsg.value = ''
  }, 4500)
}

async function browseCwd(): Promise<void> {
  const picked = form.targetCwd.trim()
    ? await window.electronAPI.openFolderAt(form.targetCwd.trim())
    : await window.electronAPI.openFolder()
  if (picked) {
    form.targetCwd = picked
  }
}

function buildPayload(): ScheduleCreateInput {
  const input: ScheduleCreateInput = {
    name: form.name.trim(),
    enabled: form.enabled,
    kind: form.kind,
    prompt: form.prompt.trim(),
    webhookEnabled: form.kind === 'webhook' ? true : form.webhookEnabled
  }
  if (form.kind === 'cron') {
    input.cronExpr = form.cronExpr.trim()
  } else if (form.kind === 'interval') {
    input.intervalMs = computeIntervalMs()
  } else if (form.kind === 'once') {
    const parsed = new Date(runAtLocal.value).getTime()
    if (Number.isFinite(parsed)) input.runAt = parsed
  }
  if (form.targetAgentId.trim()) input.targetAgentId = form.targetAgentId.trim()
  if (form.targetCwd.trim()) input.targetCwd = form.targetCwd.trim()
  return input
}

async function handleSave(): Promise<void> {
  if (!canSubmit.value || saving.value) return
  saving.value = true
  try {
    const payload = buildPayload()
    if (props.isCreate || !props.job) {
      await schedulesStore.createJob(payload)
      showFeedback(t('schedules.createdSuccess'), 'success')
    } else {
      await schedulesStore.updateJob(props.job.id, payload)
      showFeedback(t('schedules.savedSuccess'), 'success')
    }
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), 'error')
  } finally {
    saving.value = false
  }
}

async function handleTrigger(): Promise<void> {
  if (!props.job || triggering.value) return
  triggering.value = true
  try {
    const res = await schedulesStore.triggerJob(props.job.id, { manual: true })
    if (res.ok) {
      showFeedback(t('schedules.triggeredSuccess'), 'success')
    } else {
      showFeedback(t('schedules.triggerFailed'), 'error')
    }
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), 'error')
  } finally {
    triggering.value = false
  }
}

async function handleDelete(): Promise<void> {
  if (!props.job || deleting.value) return
  if (!confirm(t('schedules.confirmDelete', { name: props.job.name }))) return
  deleting.value = true
  try {
    await schedulesStore.deleteJob(props.job.id)
    emit('close')
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), 'error')
  } finally {
    deleting.value = false
  }
}

async function copyText(value: string, key: 'url' | 'token' | 'curl'): Promise<void> {
  if (!value) return
  await navigator.clipboard.writeText(value)
  copiedKey.value = key
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copiedKey.value = null
  }, 1800)
}

function statusLabel(status: ScheduleRunStatus): string {
  if (status === 'ok') return t('schedules.statusOk')
  if (status === 'error') return t('schedules.statusError')
  return t('schedules.statusRunning')
}

function triggerLabel(trigger: string): string {
  if (trigger === 'cron') return t('schedules.kindCron')
  if (trigger === 'interval') return t('schedules.kindInterval')
  if (trigger === 'once') return t('schedules.kindOnce')
  if (trigger === 'webhook') return 'Webhook'
  if (trigger === 'manual') return t('schedules.triggerManual')
  return trigger
}

function runDurationText(run: ScheduleRunRecord): string {
  const end = run.finishedAt ?? run.endedAt
  const ms = run.durationMs ?? (end && run.startedAt ? Math.max(0, end - run.startedAt) : undefined)
  if (ms === undefined) return ''
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatFullTime(ts: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
</script>

<style scoped>
.schedule-panel {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.sp-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  flex-wrap: wrap;
}

.sp-header-left,
.sp-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.sp-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.sp-back-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sp-divider {
  width: 1px;
  height: 14px;
  background: var(--border-subtle);
}

.sp-mode-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.sp-mode-pill.is-enabled {
  color: var(--text-success);
  background: var(--success-soft);
}

.sp-mode-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.sp-id {
  font-size: 11px;
  color: var(--text-faint);
}

.sp-status-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 500;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.sp-status-tag.is-ok {
  color: var(--text-success);
  background: var(--success-soft);
}

.sp-status-tag.is-error {
  color: var(--text-danger);
  background: var(--danger-soft);
}

.sp-status-tag.is-running {
  color: var(--text-accent);
  background: var(--accent-soft);
}

.sp-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  font-size: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
}

.sp-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.sp-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sp-btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--text-on-accent);
}

.sp-btn--primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--accent);
}

.sp-btn--accent {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.sp-btn--accent:hover:not(:disabled) {
  background: var(--accent);
  color: var(--text-on-accent);
}

.sp-btn--danger {
  color: var(--text-danger);
  border-color: color-mix(in srgb, var(--text-danger) 40%, transparent);
}

.sp-btn--danger:hover:not(:disabled) {
  background: var(--danger-soft);
}

.sp-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 22px 32px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  max-width: 880px;
  width: 100%;
  margin: 0 auto;
}

.sp-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: 12px;
}

.sp-banner--success {
  background: var(--success-soft);
  border: 1px solid color-mix(in srgb, var(--text-success) 30%, transparent);
  color: var(--text-success);
}

.sp-banner--error {
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--text-danger) 30%, transparent);
  color: var(--text-danger);
}

.sp-banner-close {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.sp-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.sp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.sp-section-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.sp-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.sp-switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  user-select: none;
}

.sp-switch input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
}

.sp-switch-track {
  position: relative;
  width: 30px;
  height: 17px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  transition: background 0.15s ease, border-color 0.15s ease;
}

.sp-switch-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--text-secondary);
  transition: transform 0.15s ease, background 0.15s ease;
}

.sp-switch input:checked + .sp-switch-track {
  background: var(--accent);
  border-color: var(--accent);
}

.sp-switch input:checked + .sp-switch-track::after {
  transform: translateX(13px);
  background: var(--text-on-accent);
}

.sp-switch-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.sp-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
}

.sp-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.sp-field--full {
  grid-column: 1 / -1;
}

.sp-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.sp-input,
.sp-select,
.sp-textarea {
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.sp-input:focus,
.sp-select:focus,
.sp-textarea:focus {
  border-color: var(--accent);
}

.sp-textarea {
  resize: vertical;
  min-height: 92px;
  line-height: 1.55;
  font-family: inherit;
}

.sp-input--num {
  width: 96px;
}

.sp-input--datetime {
  width: 220px;
}

.sp-select--full {
  width: 100%;
}

.sp-kind-group {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.sp-kind-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
}

.sp-kind-btn:hover {
  border-color: var(--border-color);
  color: var(--text-primary);
}

.sp-kind-btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text-primary);
}

.sp-kind-name {
  font-size: 12px;
  font-weight: 600;
}

.sp-kind-desc {
  font-size: 10px;
  color: var(--text-faint);
}

.sp-kind-btn.active .sp-kind-desc {
  color: var(--text-secondary);
}

.sp-presets {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.sp-presets-label {
  font-size: 11px;
  color: var(--text-faint);
}

.sp-preset-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.sp-preset-chip:hover {
  border-color: var(--border-color);
  color: var(--text-primary);
}

.sp-preset-chip.active {
  border-color: var(--accent);
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.sp-interval-row,
.sp-once-row,
.sp-cwd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.sp-cwd-row .sp-input {
  flex: 1;
  min-width: 0;
}

.sp-interval-quick {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sp-hint {
  font-size: 11px;
  color: var(--text-faint);
}

.sp-webhook-note {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  font-size: 12px;
  color: var(--text-secondary);
}

.sp-form-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.sp-meta-inline {
  font-size: 11px;
  color: var(--text-faint);
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.sp-form-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.sp-webhook-status {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-faint);
}

.sp-webhook-status.online {
  color: var(--text-success);
  background: var(--success-soft);
}

.sp-webhook-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sp-kv-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sp-kv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.sp-kv-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sp-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.sp-copy-btn:hover {
  color: var(--text-primary);
  border-color: var(--border-color);
}

.sp-code-line,
.sp-code-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-sunken, var(--bg-primary));
  color: var(--text-primary);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-x: auto;
  word-break: break-all;
}

.sp-code-pre {
  white-space: pre-wrap;
  word-break: break-word;
}

.sp-mono {
  font-family: var(--font-mono);
}

.sp-muted-count {
  font-size: 11px;
  color: var(--text-faint);
}

.sp-empty-box {
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-subtle);
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}

.sp-error-box {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--text-danger) 30%, transparent);
  color: var(--text-danger);
  font-size: 12px;
}

.sp-runs-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sp-run-item {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.sp-run-top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  flex-wrap: wrap;
}

.sp-run-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
}

.sp-run-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.sp-run-status.is-ok {
  color: var(--text-success);
}

.sp-run-status.is-error {
  color: var(--text-danger);
}

.sp-run-status.is-running {
  color: var(--text-accent);
}

.sp-run-trigger {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.sp-run-dur {
  color: var(--text-faint);
}

.sp-run-time {
  margin-left: auto;
  color: var(--text-faint);
}

.sp-run-summary {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.sp-run-error {
  font-size: 12px;
  color: var(--text-danger);
  white-space: pre-wrap;
  word-break: break-word;
}

.sp-run-session {
  display: flex;
  align-items: center;
}

.sp-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent-strong);
  font-size: 11px;
  cursor: pointer;
}

.sp-link-btn:hover {
  text-decoration: underline;
}

@media (max-width: 720px) {
  .sp-kind-group {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .sp-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
