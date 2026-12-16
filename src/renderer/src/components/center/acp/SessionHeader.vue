<template>
  <header class="session-header">
    <div class="header-main">
      <span
        class="status-dot"
        :class="[`status-dot--${statusTone}`, { 'status-dot--full': runtimeStatus === 'idle' }]"
        :style="statusDotStyle"
        :title="statusLabel"
      />
      <span class="agent-name" :title="agentName">{{ agentName }}</span>
      <span v-if="cwdName" class="cwd" :title="session.cwd">{{ cwdName }}</span>
      <div
        v-if="metricsChips.length || usagePercent !== null || totalUsageText"
        ref="metricsWrapRef"
        class="metrics-wrap"
      >
        <button
          v-if="canShowStatsPopover"
          type="button"
          class="header-metrics header-metrics--interactive"
          :class="{ 'is-open': statsOpen }"
          :aria-expanded="statsOpen"
          :title="t('acp.stats.openHint', '点击查看详细统计面板')"
          @click="toggleStatsPopover"
        >
          <Icon name="activity" :size="12" class-name="metrics-trigger-icon" />
          <div v-if="usageText" class="context-pill" :title="usageTitle">
            <span class="context-label">{{ t('acp.header.context', 'Context') }}</span>
            <span v-if="usagePercent !== null" class="context-bar">
              <span
                class="context-bar-fill"
                :class="{ 'is-warn': usagePercent >= 55, 'is-high': usagePercent >= 65 }"
                :style="{ width: `${Math.min(100, usagePercent)}%` }"
              />
            </span>
            <span class="metric-mono">{{ usageText }}<template v-if="usagePercent !== null"> ({{ usagePercent }}%)</template></span>
          </div>

          <span v-if="totalUsageText" class="metric-chip" :title="totalUsageTitle">
            <span class="metric-label">{{ t('acp.header.cumulative', 'Total') }}</span>
            <span class="metric-mono">{{ totalUsageText }}</span>
          </span>

          <span
            v-for="chip in metricsChips"
            :key="chip.key"
            class="metric-chip"
            :title="chip.title"
          >
            <span class="metric-label">{{ chip.label }}</span>
            <span class="metric-mono">{{ chip.value }}</span>
          </span>
        </button>

        <div v-else class="header-metrics">
          <div v-if="usageText" class="context-pill" :title="usageTitle">
            <span class="context-label">{{ t('acp.header.context', 'Context') }}</span>
            <span v-if="usagePercent !== null" class="context-bar">
              <span
                class="context-bar-fill"
                :class="{ 'is-warn': usagePercent >= 55, 'is-high': usagePercent >= 65 }"
                :style="{ width: `${Math.min(100, usagePercent)}%` }"
              />
            </span>
            <span class="metric-mono">{{ usageText }}<template v-if="usagePercent !== null"> ({{ usagePercent }}%)</template></span>
          </div>

          <span v-if="totalUsageText" class="metric-chip" :title="totalUsageTitle">
            <span class="metric-label">{{ t('acp.header.cumulative', 'Total') }}</span>
            <span class="metric-mono">{{ totalUsageText }}</span>
          </span>

          <span
            v-for="chip in metricsChips"
            :key="chip.key"
            class="metric-chip"
            :title="chip.title"
          >
            <span class="metric-label">{{ chip.label }}</span>
            <span class="metric-mono">{{ chip.value }}</span>
          </span>
        </div>

        <SessionStatsPopover
          v-if="statsOpen && canShowStatsPopover"
          :usage="session.usage"
          :metrics="metrics"
        />
      </div>

      <span class="spacer" />

      <button
        v-if="busy"
        class="icon-btn"
        type="button"
        :title="t('acp.header.stop', 'Stop')"
        @click="emit('cancel')"
       :aria-label="t('acp.header.stop', 'Stop')">
        <Icon name="x" :size="14" />
      </button>
      <template v-if="!hideActions">
        <button
          class="icon-btn"
          type="button"
          :title="t('acp.header.fork', 'Fork session')"
          @click="fork"
         :aria-label="t('acp.header.fork', 'Fork session')">
          <Icon name="git-branch" :size="14" />
        </button>
        <button
          class="icon-btn"
          type="button"
          :title="t('acp.header.newSession', 'New session')"
          @click="newSession"
         :aria-label="t('acp.header.newSession', 'New session')">
          <Icon name="plus" :size="14" />
        </button>
        <button
          class="icon-btn"
          type="button"
          :title="t('acp.openSettings', 'ACP settings')"
          @click="openAcpSettings"
         :aria-label="t('acp.openSettings', 'ACP settings')">
          <Icon name="settings" :size="14" />
        </button>
        <button
          class="icon-btn"
          type="button"
          :title="t('acp.header.disconnect', 'Disconnect agent')"
          @click="disconnect"
         :aria-label="t('acp.header.disconnect', 'Disconnect agent')">
          <Icon name="x-circle" :size="14" />
        </button>
      </template>
    </div>

    <div v-if="sessionTitle" class="header-title-row">
      <span class="header-session-title" :title="sessionTitle">{{ sessionTitle }}</span>
    </div>

    <div v-if="hasControls" class="header-controls">
      <label v-if="modeChoices.length" class="control">
        <span class="control-label">{{ t('acp.header.mode', 'Mode') }}</span>
        <select class="control-select" :value="currentModeId" @change="onModeChange">
          <option v-for="mode in modeChoices" :key="mode.id" :value="mode.id">
            {{ mode.name }}
          </option>
        </select>
      </label>

      <label v-if="modelOption" class="control">
        <span class="control-label">{{ t('acp.header.model', 'Model') }}</span>
        <select
          class="control-select control-select--model"
          :value="modelOption.currentValue"
          :title="modelTitle"
          @change="onConfigSelect(modelOption.id, $event)"
        >
          <option v-for="choice in modelChoices" :key="choice.value" :value="choice.value">
            {{ choice.name }}
          </option>
        </select>
      </label>

      <label v-for="option in thoughtOptions" :key="option.id" class="control">
        <span class="control-label">{{ option.name }}</span>
        <select class="control-select" :value="option.currentValue" @change="onConfigSelect(option.id, $event)">
          <option v-for="choice in choicesOf(option)" :key="choice.value" :value="choice.value">
            {{ choice.name }}
          </option>
        </select>
      </label>

      <div v-if="otherControls.length" class="more-wrap">
        <button
          class="icon-btn"
          type="button"
          :title="t('acp.header.more', 'More options')"
          @click="moreOpen = !moreOpen"
         :aria-label="t('acp.header.more', 'More options')">
          <Icon name="more" :size="14" />
        </button>
        <div v-if="moreOpen" class="more-popover">
          <div v-for="option in otherControls" :key="option.id" class="more-row">
            <span class="more-label" :title="option.description ?? undefined">{{ option.name }}</span>
            <select
              v-if="option.type === 'select'"
              class="more-select"
              :value="option.currentValue"
              @change="onConfigSelect(option.id, $event)"
            >
              <option v-for="choice in option.choices" :key="choice.value" :value="choice.value">
                {{ choice.name }}
              </option>
            </select>
            <input
              v-else
              class="more-checkbox"
              type="checkbox"
              :checked="option.currentValue"
              @change="onConfigBoolean(option.id, $event)"
            />
          </div>
        </div>
      </div>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import SessionStatsPopover from './SessionStatsPopover.vue'
import { useAcpStore } from '../../../stores/acp'
import { openSettings } from '../../../composables/useGlobalActions'
import type { AcpSessionDetail, AcpSessionMetrics, SessionConfigOption } from '@shared/acp'
import { ACP_AGENT_STATUS_TONE, toneColor } from '@shared/statusColors'
import { formatExactNumber, formatTokenCount } from '@shared/tokenFormat'

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>
type SelectChoice = { value: string; name: string; group?: string }

/** Flattened select/boolean config options for the "⋯" popover. */
type OtherControl =
  | { id: string; name: string; description: string | null; type: 'select'; currentValue: string; choices: SelectChoice[] }
  | { id: string; name: string; description: string | null; type: 'boolean'; currentValue: boolean }

const props = defineProps<{
  session: AcpSessionDetail
  agentName: string
  busy: boolean
  metrics?: AcpSessionMetrics
  hideActions?: boolean
  /** 所属项目 ID：新建会话时显式透传，避免 store 按 cwd 猜错项目 */
  projectId?: string
}>()

const emit = defineEmits<{ cancel: [] }>()

const { t } = useI18n()
const acpStore = useAcpStore()

const moreOpen = ref(false)
const statsOpen = ref(false)
const metricsWrapRef = ref<HTMLElement | null>(null)

const canShowStatsPopover = computed(() => {
  if (props.session.agentId === 'mir-harness') return true
  const u = props.session.usage
  if (u?.lastStep || u?._meta?.lastStep) return true
  if (props.metrics?.lastStep || props.metrics?.lastTurn?.lastStep) return true
  return false
})

function toggleStatsPopover(): void {
  if (!canShowStatsPopover.value) return
  statsOpen.value = !statsOpen.value
}

function onGlobalPointerDown(event: PointerEvent): void {
  if (!statsOpen.value) return
  const target = event.target as Node | null
  if (metricsWrapRef.value && target && !metricsWrapRef.value.contains(target)) {
    statsOpen.value = false
  }
}

function onGlobalKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && statsOpen.value) {
    statsOpen.value = false
  }
}

watch(statsOpen, (open) => {
  if (open) {
    window.addEventListener('pointerdown', onGlobalPointerDown, true)
    window.addEventListener('keydown', onGlobalKeyDown, true)
  } else {
    window.removeEventListener('pointerdown', onGlobalPointerDown, true)
    window.removeEventListener('keydown', onGlobalKeyDown, true)
  }
})

watch(
  () => props.session.sessionId,
  () => {
    statsOpen.value = false
    moreOpen.value = false
  }
)

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onGlobalPointerDown, true)
  window.removeEventListener('keydown', onGlobalKeyDown, true)
})

const agentName = computed(() => props.agentName || t('acp.header.unknownAgent', 'Agent'))

const sessionTitle = computed(() => {
  if (props.session.role === 'assistant-main') return ''
  return (props.session.title || '').trim()
})

const runtimeStatus = computed(() => {
  if (props.session.status === 'closed') return 'closed'
  return acpStore.runtimeFor(props.session.agentId)?.status ?? 'idle'
})

const statusTone = computed(() => ACP_AGENT_STATUS_TONE[runtimeStatus.value] ?? 'inactive')

const statusDotStyle = computed(() => ({
  '--status-color': toneColor(statusTone.value)!
}))

const statusLabel = computed(() => {
  switch (runtimeStatus.value) {
    case 'ready':
      return t('acp.header.status.ready', 'Connected')
    case 'starting':
      return t('acp.header.status.starting', 'Starting')
    case 'error':
      return t('acp.header.status.error', 'Error')
    case 'closed':
      return t('acp.header.status.closed', 'Disconnected')
    default:
      return t('acp.header.status.idle', 'Idle')
  }
})

const cwdName = computed(() => basename(props.session.cwd))

const usageText = computed(() => {
  const usage = props.session.usage
  if (!usage || (!usage.used && !usage.size)) return ''
  return `${formatTokenCount(usage.used)}/${formatTokenCount(usage.size)}`
})

const usagePercent = computed<number | null>(() => {
  const usage = props.session.usage
  if (!usage || !usage.size || usage.size <= 0) return null
  return Math.min(100, Math.round((usage.used / usage.size) * 100))
})

const usageTitle = computed(() => {
  const usage = props.session.usage
  if (!usage) return ''
  const base = t('acp.header.usageTitle', 'Context: {used} / {size} tokens (auto-compact at 65%)', {
    named: { used: formatExactNumber(usage.used), size: formatExactNumber(usage.size) }
  })
  if (!usage.cost) return base
  return `${base} · ${usage.cost.amount.toFixed(2)} ${usage.cost.currency}`
})

const totalUsageStats = computed(() => {
  const usage = props.session.usage
  const meta = usage?._meta
  const metaInput = typeof meta?.totalInputTokens === 'number' ? meta.totalInputTokens : undefined
  const metaOutput = typeof meta?.totalOutputTokens === 'number' ? meta.totalOutputTokens : undefined
  const metaTotal = typeof meta?.totalTokens === 'number' ? meta.totalTokens : undefined

  const input = usage?.totalInputTokens ?? metaInput ?? props.metrics?.totalInputTokens ?? 0
  const output = usage?.totalOutputTokens ?? metaOutput ?? props.metrics?.totalOutputTokens ?? 0
  const total = usage?.totalTokens ?? metaTotal ?? (input + output)
  return {
    input: Math.max(0, Math.round(input)),
    output: Math.max(0, Math.round(output)),
    total: Math.max(0, Math.round(total))
  }
})

const totalUsageText = computed(() => {
  const { total } = totalUsageStats.value
  if (total <= 0) return ''
  return formatTokenCount(total)
})

const totalUsageTitle = computed(() => {
  const { input, output, total } = totalUsageStats.value
  if (total <= 0) return ''
  return t('acp.header.cumulativeTitle', 'Cumulative: {total} tokens (In {in} · Out {out})', {
    named: {
      total: formatExactNumber(total),
      in: formatExactNumber(input),
      out: formatExactNumber(output)
    }
  })
})

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

const metricsChips = computed(() => {
  const m = props.metrics
  if (!m || m.turns <= 0) return []
  const last = m.lastTurn
  const chips: Array<{ key: string; label: string; value: string; title: string }> = [
    {
      key: 'turns',
      label: t('acp.header.turns', '轮次'),
      value: String(m.turns),
      title: `累计 ${m.turns} 轮，总耗时 ${formatMs(m.totalDurationMs)}`
    }
  ]
  if (last && last.tps > 0) {
    chips.push({
      key: 'tps',
      label: 'TPS',
      value: `${last.tps}/s`,
      title: `最近一轮输出 ${formatExactNumber(last.outputTokens)} tokens · ${last.tps} tok/s`
    })
  }
  if (last && last.modelDurationMs > 0) {
    chips.push({
      key: 'model',
      label: t('acp.header.modelTime', '模型'),
      value: formatMs(last.modelDurationMs),
      title: `最近一轮模型耗时 ${formatMs(last.modelDurationMs)} · 累计 ${formatMs(m.totalModelDurationMs)}`
    })
  }
  if (m.totalToolCount > 0) {
    chips.push({
      key: 'tool',
      label: t('acp.header.toolTime', '工具'),
      value: `${m.totalToolCount}次/${formatMs(m.totalToolDurationMs)}`,
      title: `累计工具调用 ${m.totalToolCount} 次，耗时 ${formatMs(m.totalToolDurationMs)}`
    })
  }
  return chips
})

const modeChoices = computed(() => props.session.modes?.availableModes ?? [])
const currentModeId = computed(() => props.session.modes?.currentModeId ?? '')

const configOptions = computed<SessionConfigOption[]>(() => props.session.configOptions ?? [])

const selectOptions = computed<SelectOption[]>(() =>
  configOptions.value.filter((option) => option.type === 'select')
)

const modelOption = computed<SelectOption | undefined>(() =>
  selectOptions.value.find((option) => option.category === 'model')
)
const modelChoices = computed<SelectChoice[]>(() => (modelOption.value ? choicesOf(modelOption.value) : []))
/** 完整模型名（含 id / 提供商）——下拉宽度有限，悬停时用 title 显示全称 */
const modelTitle = computed(() => {
  const current = modelOption.value?.currentValue
  return modelChoices.value.find((choice) => choice.value === current)?.name ?? current ?? ''
})

const thoughtOptions = computed<SelectOption[]>(() =>
  selectOptions.value.filter((option) => option.category === 'thought_level')
)

const otherControls = computed<OtherControl[]>(() =>
  configOptions.value
    .filter((option) => option.category !== 'model' && option.category !== 'thought_level')
    .map((option): OtherControl => {
      if (option.type === 'select') {
        return {
          id: option.id,
          name: option.name,
          description: option.description ?? null,
          type: 'select',
          currentValue: option.currentValue,
          choices: choicesOf(option)
        }
      }
      return {
        id: option.id,
        name: option.name,
        description: option.description ?? null,
        type: 'boolean',
        currentValue: option.currentValue
      }
    })
)

const hasControls = computed(
  () => modeChoices.value.length > 0 || configOptions.value.length > 0
)

/**
 * 自愈：会话已连上但控件数据还没到（占位快照 / 事件乱序 / tab 恢复）时，
 * 主动回主进程取一次最新详情，而不是让 header 一直空着。
 */
const resynced = new Set<string>()
watch(
  () => [props.session.sessionId, props.session.status, hasControls.value] as const,
  ([sessionId, status, has]) => {
    // 只对已连上的会话重试；每次会话最多试一轮，避免无意义拉取
    if (has || status === 'closed' || resynced.has(sessionId)) return
    resynced.add(sessionId)
    void acpStore.refreshSession(sessionId)
  },
  { immediate: true }
)

/**
 * 切换失败时把下拉恢复成实际生效的值（否则会一直显示用户刚选的、但没生效的那个）。
 */
function revertSelect(event: Event, value: string | boolean | undefined): void {
  const target = event.target as HTMLSelectElement | HTMLInputElement
  if (target instanceof HTMLSelectElement) target.value = typeof value === 'string' ? value : ''
  else target.checked = Boolean(value)
}

function basename(path: string | null | undefined): string {
  if (!path) return ''
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function choicesOf(option: SelectOption): SelectChoice[] {
  const choices: SelectChoice[] = []
  for (const entry of option.options) {
    if ('group' in entry) {
      for (const item of entry.options) {
        choices.push({ value: item.value, name: item.name, group: entry.group })
      }
    } else {
      choices.push({ value: entry.value, name: entry.name })
    }
  }
  return choices
}

function onModeChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  if (!value || value === currentModeId.value) return
  acpStore
    .setMode(props.session.sessionId, value)
    .catch(() => revertSelect(event, currentModeId.value))
}

function onConfigSelect(configId: string, event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  const current = selectOptions.value.find((option) => option.id === configId)?.currentValue
  if (value === current) return
  acpStore
    .setConfigOption(props.session.sessionId, configId, value)
    .catch(() => revertSelect(event, current))
}

function onConfigBoolean(configId: string, event: Event): void {
  const value = (event.target as HTMLInputElement).checked
  const current = configOptions.value.find((option) => option.id === configId)?.currentValue
  acpStore
    .setConfigOption(props.session.sessionId, configId, value)
    .catch(() => revertSelect(event, current))
}

function fork(): void {
  acpStore.forkSession(props.session.sessionId).catch(() => undefined)
}

function disconnect(): void {
  acpStore.disconnectAgent(props.session.agentId).catch(() => undefined)
}

function newSession(): void {
  acpStore.createSession(props.session.agentId, props.session.cwd, undefined, props.projectId).catch(() => undefined)
}

function openAcpSettings(): void {
  openSettings()
  // The ui store registers the `mir-settings-section` listener at app boot,
  // so this can be dispatched synchronously — no setTimeout race.
  window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
}
</script>

<style scoped>
.session-header {
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-primary);
  user-select: none;
}

.header-main {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 32px;
  padding: 0 var(--space-3);
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  /* 颜色来自 :style="statusToneColorVars(...)" 的统一映射 */
  background: var(--status-color, var(--text-faint));
}
.status-dot--inactive { opacity: 0.6; }
/* HEAD 刻意区分：`.status-dot--closed` 为 0.6，而 idle（default 分支）不透明。
   两者语义色同为 inactive 灰，靠 --full 补回 idle 的层次。 */
.status-dot--full { opacity: 1; }
.status-dot--active { animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse {
  50% { opacity: 0.35; }
}

.agent-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.cwd {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-faint);
  padding: 1px 6px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-pill);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}

.spacer { flex: 1; }

.metrics-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.header-metrics {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}

.header-metrics--interactive {
  padding: 2px 5px;
  margin: -2px 0;
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  background: transparent;
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.header-metrics--interactive:hover,
.header-metrics--interactive.is-open {
  background: var(--bg-hover);
  border-color: var(--border-subtle);
}

.metrics-trigger-icon {
  color: var(--text-accent);
  opacity: 0.85;
  flex-shrink: 0;
}

.context-pill,
.metric-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  white-space: nowrap;
}
.context-label,
.metric-label {
  opacity: 0.85;
}
.metric-mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}
.context-bar {
  width: 36px;
  height: 4px;
  border-radius: 2px;
  background: var(--bg-tertiary);
  overflow: hidden;
}
.context-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent-strong);
  transition: width 0.2s ease;
}
.context-bar-fill.is-warn { background: var(--text-warning); }
.context-bar-fill.is-high { background: var(--text-danger); }

.header-title-row {
  padding: 0 var(--space-3) var(--space-2);
  min-width: 0;
}

.header-session-title {
  display: block;
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-secondary);
  white-space: normal;
  word-break: break-word;
  user-select: text;
}

.header-controls {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-3) var(--space-2);
  flex-wrap: wrap;
}

.control {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.control-label {
  font-size: var(--text-xs);
  color: var(--text-faint);
  white-space: nowrap;
}
.control-select {
  height: 24px;
  max-width: 190px;
  padding: 0 6px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  transition: border-color var(--transition-fast) ease;
}
.control-select--model {
  max-width: 340px;
}

.control-select:hover { border-color: var(--border-strong); }

.more-wrap { position: relative; }
.more-popover {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 30;
  min-width: 240px;
  max-height: 320px;
  overflow-y: auto;
  padding: var(--space-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-2);
}
.more-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 3px 0;
}
.more-row + .more-row { border-top: 1px solid var(--border-color); padding-top: 5px; }
.more-label {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.more-select {
  height: 22px;
  max-width: 140px;
  padding: 0 6px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.more-checkbox { accent-color: var(--text-accent); }
</style>
