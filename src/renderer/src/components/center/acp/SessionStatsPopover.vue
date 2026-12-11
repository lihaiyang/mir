<template>
  <div class="stats-popover" role="dialog" :aria-label="t('acp.stats.title', '会话详细统计')">
    <!-- 1. 顶栏 -->
    <div class="stats-head">
      <div class="stats-head-left">
        <Icon name="activity" :size="13" class-name="stats-head-icon" />
        <span class="stats-head-title">{{ t('acp.stats.latestCall', '本轮最新调用') }}</span>
      </div>
      <span v-if="genBadgeText" class="gen-pill tabular">{{ genBadgeText }}</span>
    </div>

    <!-- 2. 三栏指标卡 -->
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">{{ t('acp.stats.genSpeed', '生成速度') }}</div>
        <div class="kpi-value tabular">{{ genSpeedMain }}</div>
        <div class="kpi-sub tabular">{{ genSpeedSub }}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">{{ t('acp.stats.contextWindow', '上下文窗口') }}</div>
        <div class="kpi-value kpi-value--accent tabular">{{ contextPctMain }}</div>
        <div class="kpi-sub tabular">{{ contextSub }}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">{{ t('acp.stats.cacheHitCumulative', '累计缓存命中') }}</div>
        <div class="kpi-value kpi-value--success tabular">{{ sessionHitMain }}</div>
        <div class="kpi-sub tabular">{{ stepHitSub }}</div>
      </div>
    </div>

    <!-- 3. 当前上下文 -->
    <div class="section-block">
      <div class="section-row">
        <span class="section-title">{{ t('acp.stats.currentContext', '当前上下文') }}</span>
        <span class="section-meta tabular">{{ fmtTok(contextUsed) }} / {{ fmtTok(contextWindow) }}</span>
      </div>
      <div class="stacked-bar" :title="contextBarTitle">
        <span class="bar-seg bar-seg--uncached" :style="{ width: `${stepUncachedBarPct}%` }" />
        <span class="bar-seg bar-seg--cache-read" :style="{ width: `${stepCacheReadBarPct}%` }" />
        <span v-if="stepCacheWriteBarPct > 0" class="bar-seg bar-seg--cache-write" :style="{ width: `${stepCacheWriteBarPct}%` }" />
      </div>
      <div class="legend-row">
        <span class="legend-left tabular">
          <span class="dot dot--uncached" />
          {{ t('acp.stats.newTokens', '新增') }} {{ fmtTok(stepUncached) }}
          <span class="legend-sep">·</span>
          <span class="dot dot--cache" />
          {{ t('acp.stats.cacheTokens', '缓存') }} {{ fmtTok(stepCacheRead) }} ({{ stepCachePctText }})
        </span>
        <span class="legend-right tabular">{{ t('acp.stats.remaining', '余') }} {{ fmtTok(contextRemain) }}</span>
      </div>
    </div>

    <!-- 4. 双列进度条：响应耗时 & 本步输出 -->
    <div class="dual-grid">
      <div class="section-block">
        <div class="section-row">
          <span class="section-title">{{ t('acp.stats.latency', '响应耗时') }}</span>
          <span class="section-meta tabular">{{ fmtSec(stepDurationMs) }}</span>
        </div>
        <div class="stacked-bar">
          <span class="bar-seg bar-seg--ttft" :style="{ width: `${ttftBarPct}%` }" />
          <span class="bar-seg bar-seg--stream" :style="{ width: `${streamBarPct}%` }" />
        </div>
        <div class="legend-row legend-row--compact tabular">
          <span v-if="hasTtftSplit">
            TTFT {{ fmtSec(stepTtftMs) }} + {{ t('acp.stats.streaming', '流式') }} {{ fmtSec(stepStreamMs) }}
          </span>
          <span v-else>{{ t('acp.stats.totalDuration', '总耗时') }} {{ fmtSec(stepDurationMs) }}</span>
        </div>
      </div>

      <div class="section-block">
        <div class="section-row">
          <span class="section-title">{{ t('acp.stats.stepOutput', '本步输出') }}</span>
          <span class="section-meta tabular">{{ fmtTok(stepOutput) }}</span>
        </div>
        <div class="stacked-bar">
          <template v-if="hasStepOutputSplit">
            <span class="bar-seg bar-seg--thinking" :style="{ width: `${stepThinkingBarPct}%` }" />
            <span class="bar-seg bar-seg--text" :style="{ width: `${stepTextBarPct}%` }" />
          </template>
          <span v-else-if="stepOutput > 0" class="bar-seg bar-seg--text" style="width: 100%" />
        </div>
        <div class="legend-row legend-row--compact tabular">
          <span v-if="hasStepOutputSplit">
            <span class="dot dot--thinking" />
            {{ t('acp.stats.thinking', '思考') }} {{ fmtTok(stepThinking) }} +
            <span class="dot dot--text" />
            {{ t('acp.stats.responseText', '正文') }} {{ fmtTok(stepText) }}
          </span>
          <span v-else>{{ t('acp.stats.totalOutput', '输出总计') }} {{ fmtTok(stepOutput) }}</span>
        </div>
      </div>
    </div>

    <!-- 5. 本轮合计 -->
    <div v-if="showTurnBlock" class="section-block section-divider">
      <div class="section-row">
        <span class="section-title tabular">
          {{ t('acp.stats.turnSummary', '本轮合计（{steps}步 · 耗时 {dur}）', {
            named: { steps: turnSteps, dur: fmtSec(turnDurationMs) }
          }) }}
        </span>
        <span class="section-meta tabular">{{ t('acp.stats.outputShort', '输出') }} {{ fmtTok(turnOutput) }}</span>
      </div>
      <div class="stacked-bar">
        <template v-if="hasTurnOutputSplit">
          <span class="bar-seg bar-seg--thinking" :style="{ width: `${turnThinkingBarPct}%` }" />
          <span class="bar-seg bar-seg--text" :style="{ width: `${turnTextBarPct}%` }" />
        </template>
        <span v-else-if="turnOutput > 0" class="bar-seg bar-seg--text" style="width: 100%" />
      </div>
      <div class="legend-row legend-row--compact tabular">
        <span v-if="hasTurnOutputSplit">
          <span class="dot dot--thinking" />
          {{ t('acp.stats.thinking', '思考') }} {{ fmtTok(turnThinking) }}
          <span class="legend-sep">·</span>
          <span class="dot dot--text" />
          {{ t('acp.stats.responseLabel', '响应') }} {{ fmtTok(turnText) }}
        </span>
        <span v-else>{{ t('acp.stats.inputShort', '输入') }} {{ fmtTok(turnInput) }} · {{ t('acp.stats.outputShort', '输出') }} {{ fmtTok(turnOutput) }}</span>
      </div>
    </div>

    <!-- 6. 当前会话累计 -->
    <div class="section-block section-divider">
      <div class="section-row session-head-row">
        <span class="section-title session-title">{{ t('acp.stats.sessionCumulative', '当前会话累计') }}</span>
        <span class="session-pill tabular">
          {{ t('acp.stats.turnsAndCalls', '{turns} 轮提问 / {calls} 次有效调用', {
            named: { turns: sessionTurns, calls: sessionCalls }
          }) }}
        </span>
      </div>

      <div class="sub-block">
        <div class="section-row">
          <span class="section-subtitle">{{ t('acp.stats.cumulativeInput', '累计输入量') }}</span>
          <span class="section-meta tabular">
            {{ t('acp.stats.totalWithHit', '总 {total} · 命中率 {pct}%', {
              named: { total: fmtTok(sessionTotalIn), pct: sessionHitPctText }
            }) }}
          </span>
        </div>
        <div class="stacked-bar">
          <span class="bar-seg bar-seg--uncached" :style="{ width: `${sessionUncachedBarPct}%` }" />
          <span class="bar-seg bar-seg--cache-read" :style="{ width: `${sessionCacheReadBarPct}%` }" />
          <span v-if="sessionCacheWriteBarPct > 0" class="bar-seg bar-seg--cache-write" :style="{ width: `${sessionCacheWriteBarPct}%` }" />
        </div>
        <div class="legend-row legend-row--compact tabular">
          <span>
            <span class="dot dot--uncached" />
            {{ t('acp.stats.newTokens', '新增') }} {{ fmtTok(sessionUncached) }}
            <span class="legend-sep">·</span>
            <span class="dot dot--cache" />
            {{ t('acp.stats.cacheRead', '缓存读取') }} {{ fmtTok(sessionCacheRead) }}
          </span>
        </div>
      </div>

      <div class="sub-block">
        <div class="section-row">
          <span class="section-subtitle">{{ t('acp.stats.cumulativeOutput', '累计输出量') }}</span>
          <span class="section-meta tabular">{{ t('acp.stats.totalColon', '总计') }} {{ fmtTok(sessionTotalOut) }}</span>
        </div>
        <div class="stacked-bar">
          <template v-if="hasSessionOutputSplit">
            <span class="bar-seg bar-seg--thinking" :style="{ width: `${sessionThinkingBarPct}%` }" />
            <span class="bar-seg bar-seg--text" :style="{ width: `${sessionTextBarPct}%` }" />
          </template>
          <span v-else-if="sessionTotalOut > 0" class="bar-seg bar-seg--text" style="width: 100%" />
        </div>
        <div class="legend-row legend-row--compact tabular">
          <span v-if="hasSessionOutputSplit">
            <span class="dot dot--thinking" />
            {{ t('acp.stats.thinkingChain', '思考链') }} {{ fmtTok(sessionThinking) }}
            <span class="legend-sep">·</span>
            <span class="dot dot--text" />
            {{ t('acp.stats.textOrTool', '正文/工具') }} {{ fmtTok(sessionText) }}
          </span>
          <span v-else>{{ t('acp.stats.totalOutput', '输出总计') }} {{ fmtTok(sessionTotalOut) }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import type { AcpSessionMetrics, AcpStepMetrics, AcpUsageState } from '@shared/acp'
import { formatExactNumber, formatTokenCount } from '@shared/tokenFormat'

const props = defineProps<{
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
}>()

const { t } = useI18n()

function fmtTok(n: number | undefined): string {
  return formatTokenCount(n ?? 0)
}

function fmtSec(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms < 100) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2).replace(/\.0+$/, '')}s`
}

function pctOf(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) return 0
  return Math.min(100, (part / total) * 100)
}

const lastStep = computed<AcpStepMetrics | undefined>(
  () => props.usage?.lastStep ?? props.usage?._meta?.lastStep ?? props.metrics?.lastStep ?? props.metrics?.lastTurn?.lastStep
)

const genBadgeText = computed(() => {
  const gen = lastStep.value?.genIndex ?? sessionCalls.value
  return gen > 0 ? `Gen #${gen}` : ''
})

// 2. KPI - 生成速度
const genSpeedMain = computed(() => {
  const step = lastStep.value
  const tps = step?.genTps ?? step?.e2eTps ?? props.metrics?.lastTurn?.tps
  if (!tps || tps <= 0) return '-- t/s'
  return `${tps.toFixed(1)} t/s`
})

const genSpeedSub = computed(() => {
  const step = lastStep.value
  const e2e = step?.e2eTps ?? props.metrics?.lastTurn?.tps
  if (!e2e || e2e <= 0) return `${t('acp.stats.endToEnd', '端到端')} --`
  return `${t('acp.stats.endToEnd', '端到端')} ${e2e.toFixed(1)}`
})

// 2. KPI - 上下文窗口
const contextUsed = computed(() => Math.max(0, Math.round(props.usage?.used ?? lastStep.value?.contextUsed ?? 0)))
const contextWindow = computed(() => Math.max(0, Math.round(props.usage?.size ?? lastStep.value?.contextWindow ?? 0)))
const contextRemain = computed(() => Math.max(0, contextWindow.value - contextUsed.value))
const contextPct = computed(() => {
  if (contextWindow.value <= 0) return 0
  return Math.min(100, (contextUsed.value / contextWindow.value) * 100)
})
const contextPctMain = computed(() => {
  if (contextWindow.value <= 0) return '--'
  return `${contextPct.value.toFixed(1).replace(/\.0$/, '')}%`
})
const contextSub = computed(() => {
  if (contextWindow.value <= 0) return '--'
  return `${t('acp.stats.remaining', '余')} ${fmtTok(contextRemain.value)} / ${fmtTok(contextWindow.value)}`
})

// 3. 当前上下文与本步输入分布
const stepUncached = computed(() => lastStep.value?.uncachedInputTokens ?? 0)
const stepCacheRead = computed(() => lastStep.value?.cacheReadTokens ?? 0)
const stepCacheWrite = computed(() => lastStep.value?.cacheWriteTokens ?? 0)
const stepInputTotal = computed(() => stepUncached.value + stepCacheRead.value + stepCacheWrite.value)

const stepHitPct = computed(() => pctOf(stepCacheRead.value, stepInputTotal.value))
const stepCachePctText = computed(() => `${Math.round(stepHitPct.value)}%`)

const stepUncachedBarPct = computed(() => {
  if (contextWindow.value > 0 && contextUsed.value > 0 && stepInputTotal.value > 0) {
    const scale = Math.min(100, (contextUsed.value / contextWindow.value) * 100)
    return (stepUncached.value / stepInputTotal.value) * scale
  }
  return pctOf(stepUncached.value, stepInputTotal.value)
})
const stepCacheReadBarPct = computed(() => {
  if (contextWindow.value > 0 && contextUsed.value > 0 && stepInputTotal.value > 0) {
    const scale = Math.min(100, (contextUsed.value / contextWindow.value) * 100)
    return (stepCacheRead.value / stepInputTotal.value) * scale
  }
  return pctOf(stepCacheRead.value, stepInputTotal.value)
})
const stepCacheWriteBarPct = computed(() => {
  if (contextWindow.value > 0 && contextUsed.value > 0 && stepInputTotal.value > 0) {
    const scale = Math.min(100, (contextUsed.value / contextWindow.value) * 100)
    return (stepCacheWrite.value / stepInputTotal.value) * scale
  }
  return pctOf(stepCacheWrite.value, stepInputTotal.value)
})

const contextBarTitle = computed(() => {
  return `${formatExactNumber(contextUsed.value)} / ${formatExactNumber(contextWindow.value)} tokens`
})

// 6. 会话累计输入与缓存命中
const sessionTurns = computed(() => Math.max(0, props.metrics?.turns ?? 0))
const sessionCalls = computed(() =>
  Math.max(
    0,
    props.usage?.totalCalls ?? props.usage?._meta?.totalCalls ?? props.metrics?.totalCalls ?? lastStep.value?.genIndex ?? 0
  )
)

const sessionUncached = computed(() =>
  Math.max(
    0,
    props.usage?.totalUncachedInputTokens ??
      props.usage?._meta?.totalUncachedInputTokens ??
      props.metrics?.totalUncachedInputTokens ??
      0
  )
)
const sessionCacheRead = computed(() =>
  Math.max(
    0,
    props.usage?.totalCacheReadTokens ??
      props.usage?._meta?.totalCacheReadTokens ??
      props.metrics?.totalCacheReadTokens ??
      0
  )
)
const sessionCacheWrite = computed(() =>
  Math.max(
    0,
    props.usage?.totalCacheWriteTokens ??
      props.usage?._meta?.totalCacheWriteTokens ??
      props.metrics?.totalCacheWriteTokens ??
      0
  )
)
const sessionTotalIn = computed(() => {
  const fromUsage =
    props.usage?.totalInputTokens ??
    props.usage?._meta?.totalInputTokens ??
    props.metrics?.totalInputTokens ??
    0
  const fromBreakdown = sessionUncached.value + sessionCacheRead.value + sessionCacheWrite.value
  return Math.max(fromUsage, fromBreakdown)
})

const sessionHitPct = computed(() => pctOf(sessionCacheRead.value, sessionTotalIn.value))
const sessionHitPctText = computed(() => `${sessionHitPct.value.toFixed(1).replace(/\.0$/, '')}`)
const sessionHitMain = computed(() => {
  if (sessionTotalIn.value <= 0) return '--'
  return `${sessionHitPctText.value}%`
})
const stepHitSub = computed(() => {
  if (stepInputTotal.value <= 0) return `${t('acp.stats.thisStep', '本步')} --`
  return `${t('acp.stats.thisStep', '本步')} ${Math.round(stepHitPct.value)}%`
})

const sessionUncachedBarPct = computed(() => {
  const base = sessionUncached.value + sessionCacheRead.value + sessionCacheWrite.value
  return pctOf(sessionUncached.value, base > 0 ? base : sessionTotalIn.value)
})
const sessionCacheReadBarPct = computed(() => {
  const base = sessionUncached.value + sessionCacheRead.value + sessionCacheWrite.value
  return pctOf(sessionCacheRead.value, base > 0 ? base : sessionTotalIn.value)
})
const sessionCacheWriteBarPct = computed(() => {
  const base = sessionUncached.value + sessionCacheRead.value + sessionCacheWrite.value
  return pctOf(sessionCacheWrite.value, base > 0 ? base : sessionTotalIn.value)
})

// 4. 响应耗时 & 本步输出
const stepDurationMs = computed(() => lastStep.value?.durationMs ?? props.metrics?.lastTurn?.durationMs ?? 0)
const stepTtftMs = computed(() => lastStep.value?.ttftMs ?? 0)
const stepStreamMs = computed(() => lastStep.value?.streamDurationMs ?? Math.max(0, stepDurationMs.value - stepTtftMs.value))
const hasTtftSplit = computed(() => lastStep.value?.ttftMs !== undefined && stepDurationMs.value > 0)
const ttftBarPct = computed(() => (hasTtftSplit.value ? pctOf(stepTtftMs.value, stepDurationMs.value) : 0))
const streamBarPct = computed(() => {
  if (!stepDurationMs.value) return 0
  return hasTtftSplit.value ? Math.max(0, 100 - ttftBarPct.value) : 100
})

const stepOutput = computed(() => lastStep.value?.outputTokens ?? props.metrics?.lastTurn?.outputTokens ?? 0)
const stepThinking = computed(() => lastStep.value?.thinkingTokens ?? 0)
const stepText = computed(() => lastStep.value?.textOrToolTokens ?? Math.max(0, stepOutput.value - stepThinking.value))
const hasStepOutputSplit = computed(() => lastStep.value?.thinkingTokens !== undefined && stepOutput.value > 0)
const stepThinkingBarPct = computed(() => pctOf(stepThinking.value, stepOutput.value))
const stepTextBarPct = computed(() => (hasStepOutputSplit.value ? Math.max(0, 100 - stepThinkingBarPct.value) : 0))

// 5. 本轮合计
const lastTurn = computed(() => props.metrics?.lastTurn)
const turnSteps = computed(() =>
  lastTurn.value?.stepCount ??
  props.usage?._meta?.turnStepCount ??
  lastStep.value?.turnStepIndex ??
  1
)
const turnDurationMs = computed(() => lastTurn.value?.durationMs ?? stepDurationMs.value)
const turnInput = computed(() => lastTurn.value?.inputTokens ?? stepInputTotal.value)
const turnOutput = computed(() => lastTurn.value?.outputTokens ?? stepOutput.value)
const turnThinking = computed(() =>
  lastTurn.value?.thinkingTokens ??
  props.usage?._meta?.turnThinkingTokens ??
  lastStep.value?.thinkingTokens
)
const turnText = computed(() =>
  lastTurn.value?.textOrToolTokens ??
  props.usage?._meta?.turnTextOrToolTokens ??
  (turnThinking.value !== undefined ? Math.max(0, turnOutput.value - turnThinking.value) : undefined)
)
const hasTurnOutputSplit = computed(() => turnThinking.value !== undefined && turnOutput.value > 0)
const turnThinkingBarPct = computed(() => pctOf(turnThinking.value ?? 0, turnOutput.value))
const turnTextBarPct = computed(() => (hasTurnOutputSplit.value ? Math.max(0, 100 - turnThinkingBarPct.value) : 0))
const showTurnBlock = computed(() => Boolean(lastTurn.value || (props.usage?._meta?.turnStepCount ?? 0) > 0 || lastStep.value))

// 6. 累计输出
const sessionTotalOut = computed(() =>
  Math.max(
    0,
    props.usage?.totalOutputTokens ??
      props.usage?._meta?.totalOutputTokens ??
      props.metrics?.totalOutputTokens ??
      0
  )
)
const rawSessionThinking = computed(() =>
  props.usage?.totalThinkingTokens ??
  props.usage?._meta?.totalThinkingTokens ??
  props.metrics?.totalThinkingTokens
)
const rawSessionText = computed(() =>
  props.usage?.totalTextOrToolTokens ??
  props.usage?._meta?.totalTextOrToolTokens ??
  props.metrics?.totalTextOrToolTokens
)
const hasSessionOutputSplit = computed(
  () => rawSessionThinking.value !== undefined && sessionTotalOut.value > 0
)
const sessionThinking = computed(() => rawSessionThinking.value ?? 0)
const sessionText = computed(
  () => rawSessionText.value ?? Math.max(0, sessionTotalOut.value - sessionThinking.value)
)
const sessionThinkingBarPct = computed(() => pctOf(sessionThinking.value, sessionTotalOut.value))
const sessionTextBarPct = computed(() =>
  hasSessionOutputSplit.value ? Math.max(0, 100 - sessionThinkingBarPct.value) : 0
)
</script>

<style scoped>
.stats-popover {
  position: absolute;
  left: 0;
  top: calc(100% + 6px);
  z-index: 40;
  width: min(440px, calc(100vw - 24px));
  max-height: min(76vh, 620px);
  overflow-y: auto;
  padding: 12px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-2);
  color: var(--text-primary);
  display: flex;
  flex-direction: column;
  gap: 10px;
  user-select: text;
}

.tabular {
  font-variant-numeric: tabular-nums;
}

.stats-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.stats-head-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.stats-head-icon {
  color: var(--text-accent);
}

.stats-head-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.gen-pill {
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.kpi-card {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.kpi-label {
  font-size: 11px;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kpi-value {
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.25;
  color: var(--text-primary);
  white-space: nowrap;
}

.kpi-value--accent {
  color: var(--text-accent);
}

.kpi-value--success {
  color: var(--text-success);
}

.kpi-sub {
  font-size: 10.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.section-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.section-divider {
  padding-top: 9px;
  border-top: 1px solid var(--border-subtle);
}

.dual-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.section-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.section-title {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.session-title {
  font-weight: 600;
  color: var(--text-primary);
}

.section-subtitle {
  font-size: 11px;
  color: var(--text-secondary);
}

.section-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-primary);
  white-space: nowrap;
}

.session-head-row {
  margin-bottom: 2px;
}

.session-pill {
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  font-size: 10.5px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.sub-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sub-block + .sub-block {
  margin-top: 4px;
}

.stacked-bar {
  display: flex;
  align-items: stretch;
  width: 100%;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}

.bar-seg {
  display: block;
  height: 100%;
  transition: width 0.2s ease;
}

.bar-seg--uncached {
  background: var(--text-accent);
}

.bar-seg--cache-read {
  background: var(--text-success);
}

.bar-seg--cache-write {
  background: var(--text-warning);
}

.bar-seg--ttft {
  background: var(--text-warning);
}

.bar-seg--stream {
  background: var(--text-accent);
}

.bar-seg--thinking {
  background: var(--text-violet);
}

.bar-seg--text {
  background: var(--text-accent);
}

.legend-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--text-faint);
}

.legend-row--compact {
  justify-content: flex-start;
}

.legend-left,
.legend-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.legend-sep {
  opacity: 0.65;
  margin: 0 2px;
}

.dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  vertical-align: 1px;
  margin-right: 2px;
}

.dot--uncached { background: var(--text-accent); }
.dot--cache { background: var(--text-success); }
.dot--thinking { background: var(--text-violet); }
.dot--text { background: var(--text-accent); }
</style>
