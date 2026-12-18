<template>
  <div class="usage-dash">
    <!-- 顶栏：说明 + 纯文字动作 -->
    <div class="ud-bar">
      <span class="ud-note">{{ t('usage.subtitle', '按会话 / 任务 / Agent / 模型统计 token 消耗与耗时') }}</span>
      <span class="ud-actions">
        <button type="button" class="ud-text-btn" :disabled="usage.loading" @click="usage.refresh()">
          {{ t('usage.refresh', '刷新') }}
        </button>
        <button
          type="button"
          class="ud-text-btn ud-text-btn--danger"
          :disabled="usage.loading || summary.recordCount === 0"
          @click="clearAll"
        >
          {{ t('usage.clear', '清空') }}
        </button>
      </span>
    </div>

    <!-- 总量行（纯文字，一行读完） -->
    <div class="ud-totals">
      <span class="ud-totals-main">{{ totalsLine }}</span>
      <span class="ud-totals-sub">
        {{ t('usage.records', '{n} 条记录', { named: { n: formatExactNumber(summary.recordCount) } }) }} ·
        {{ t('usage.window', '近 {days} 天', { named: { days: summary.days } }) }}
      </span>
    </div>

    <!-- 成本：上游恒不报 → 明确说明，不编造数字 -->
    <div class="ud-cost">
      <template v-if="summary.costTotal">
        {{ t('usage.costValue', '{amount} {currency}', { named: { amount: summary.costTotal.amount.toFixed(4), currency: summary.costTotal.currency } }) }}
      </template>
      <template v-else>{{ t('usage.costUnavailable', '成本暂不可用（Agent 未上报 cost）') }}</template>
    </div>

    <!-- 未上报 token 的 Agent：显式提示 -->
    <div v-if="summary.unreportedAgents.length > 0" class="ud-warn">
      {{ t('usage.unreported', '以下 Agent 未上报 token：{agents}', { named: { agents: summary.unreportedAgents.join('、') } }) }}
      <span class="ud-warn-hint">{{ t('usage.unreportedHint', '只统计轮次与耗时') }}</span>
    </div>

    <div v-if="summary.recordCount === 0 && !usage.loading" class="ud-empty">
      {{ t('usage.empty', '暂无用量记录：与 Agent 对话一轮后会自动出现。') }}
    </div>

    <template v-else>
      <!-- 趋势（手写 SVG） -->
      <section class="ud-section">
        <div class="ud-section-head">
          <UsageTrend :buckets="summary.byDay" :metric="trendMetric" />
          <span class="ud-metric-tabs">
            <button
              type="button"
              class="ud-tab"
              :class="{ active: trendMetric === 'tokens' }"
              @click="trendMetric = 'tokens'"
            >
              {{ t('usage.trend.tokens', 'Token') }}
            </button>
            <button
              type="button"
              class="ud-tab"
              :class="{ active: trendMetric === 'durationMs' }"
              @click="trendMetric = 'durationMs'"
            >
              {{ t('usage.trend.duration', '耗时') }}
            </button>
          </span>
        </div>
      </section>

      <!-- 维度 tab + 时间窗 tab（纯文字，无胶囊/无边框） -->
      <div class="ud-tabs">
        <span class="ud-tab-group" role="tablist">
          <button
            v-for="d in DIMENSIONS"
            :key="d.value"
            type="button"
            role="tab"
            class="ud-tab"
            :class="{ active: usage.dimension === d.value }"
            :aria-selected="usage.dimension === d.value"
            @click="usage.setDimension(d.value)"
          >
            {{ t(d.labelKey, d.fallback) }}
          </button>
        </span>
        <span class="ud-tab-group">
          <button
            v-for="w in USAGE_WINDOW_OPTIONS"
            :key="w"
            type="button"
            class="ud-tab ud-tab--window"
            :class="{ active: usage.days === w }"
            @click="usage.setDays(w)"
          >
            {{ t('usage.window', '近 {days} 天', { named: { days: w } }) }}
          </button>
        </span>
      </div>

      <!-- 聚焦详情（侧栏点行 → 中间详情：这里给该行明细 + 其趋势）
           数据来自 focusSummary（带 focus 过滤的第二次查询），排行/总趋势仍用未过滤的 summary，
           所以点一行不会让排行塌成 1 行。 -->
      <div v-if="usage.focus" class="ud-focus">
        <div class="ud-focus-head">
          <span class="ud-focus-title">
            {{ t('usage.focusTitle', '{name} 明细', { named: { name: focusName } }) }}
          </span>
          <button type="button" class="ud-text-btn" @click="usage.clearFocus()">
            {{ t('usage.focusBack', '返回全部') }}
          </button>
        </div>
        <div v-if="!usage.focusSummary || usage.focusSummary.recordCount === 0" class="ud-empty ud-empty--inline">
          {{ t('usage.focusEmpty', '该范围内暂无记录') }}
        </div>
        <template v-else>
          <div class="ud-totals-main">{{ focusTotalsLine }}</div>
          <UsageTrend :buckets="usage.focusSummary.byDay" :metric="trendMetric" />
        </template>
      </div>

      <!-- 排行（紧凑行 + 纯文字数值） -->
      <section class="ud-section">
        <div class="ud-list-head">
          <span class="ud-col ud-col--name">{{ t('usage.col.name', '名称') }}</span>
          <span class="ud-col ud-col--num">{{ t('usage.col.turns', '轮次') }}</span>
          <span class="ud-col ud-col--num">{{ t('usage.col.input', '输入') }}</span>
          <span class="ud-col ud-col--num">{{ t('usage.col.output', '输出') }}</span>
          <span class="ud-col ud-col--num">{{ t('usage.col.total', '合计') }}</span>
          <span class="ud-col ud-col--num">{{ t('usage.col.duration', '耗时') }}</span>
        </div>
        <div v-if="usage.rows.length === 0" class="ud-empty ud-empty--inline">
          {{ t('usage.focusEmpty', '该范围内暂无记录') }}
        </div>
        <button
          v-for="row in usage.rows"
          :key="row.key"
          type="button"
          class="ud-row"
          :class="{ 'is-active': isFocused(row), 'is-dim': !row.reportedTokens }"
          :title="row.key"
          @click="usage.focusRow(usage.dimension, row.key)"
        >
          <span class="ud-col ud-col--name">
            <span class="ud-row-name">{{ rowName(row) }}</span>
            <span v-if="!row.reportedTokens" class="ud-row-tag">{{ t('usage.uncounted', '无 token') }}</span>
          </span>
          <span class="ud-col ud-col--num">{{ formatExactNumber(row.turns) }}</span>
          <span class="ud-col ud-col--num">{{ fmtTokens(row.inputTokens) }}</span>
          <span class="ud-col ud-col--num">{{ fmtTokens(row.outputTokens) }}</span>
          <span class="ud-col ud-col--num ud-col--strong">{{ fmtTokens(row.inputTokens + row.outputTokens) }}</span>
          <span class="ud-col ud-col--num">{{ fmtDur(row.durationMs) }}</span>
        </button>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 成本与用量看板（设置页 `ai.usage` 的唯一渲染点；Mirai 侧栏的「成本与用量」Tab 已移除）。
 *
 * 设计约束（用户偏好，硬要求）：
 * - 纯文字轻量风格：**不**用胶囊 / 圆角徽章堆叠 / 重边框 / 阴影；分隔只用 1px hairline；
 * - 列表紧凑、少留白（行高 ~22px，行内无上下 margin）；
 * - 维度与时间窗切换都是纯文字 tab（下划线表示选中），不做 segmented 胶囊；
 * - 趋势手写 SVG（`UsageTrend.vue`），不引图表库；
 * - 成本缺失时明确写「暂不可用」，不编造估算金额。
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { UsageDimensionRow } from '@shared/usage'
import { USAGE_WINDOW_OPTIONS, useUsageStore } from '../stores/usage'
import { formatExactNumber, formatTokenCount } from '@shared/tokenFormat'
import { formatDuration } from '../utils/duration'
import UsageTrend from './UsageTrend.vue'

const { t } = useI18n()
const usage = useUsageStore()

const trendMetric = ref<'tokens' | 'durationMs'>('tokens')

const DIMENSIONS: Array<{ value: 'session' | 'task' | 'agent' | 'model'; labelKey: string; fallback: string }> = [
  { value: 'session', labelKey: 'usage.dim.session', fallback: '会话' },
  { value: 'task', labelKey: 'usage.dim.task', fallback: '任务' },
  { value: 'agent', labelKey: 'usage.dim.agent', fallback: 'Agent' },
  { value: 'model', labelKey: 'usage.dim.model', fallback: '模型' }
]

const summary = computed(() => usage.summary)

const totalsLine = computed(() =>
  t('usage.totalsLine', '{turns} 轮 · 输入 {input} · 输出 {output} · 总耗时 {duration}', {
    named: {
      turns: formatExactNumber(summary.value.totals.turns),
      input: fmtTokens(summary.value.totals.inputTokens),
      output: fmtTokens(summary.value.totals.outputTokens),
      duration: fmtDur(summary.value.totals.durationMs)
    }
  })
)

const focusTotalsLine = computed(() => {
  const t0 = usage.focusSummary?.totals
  if (!t0) return ''
  return t('usage.totalsLine', '{turns} 轮 · 输入 {input} · 输出 {output} · 总耗时 {duration}', {
    named: {
      turns: formatExactNumber(t0.turns),
      input: fmtTokens(t0.inputTokens),
      output: fmtTokens(t0.outputTokens),
      duration: fmtDur(t0.durationMs)
    }
  })
})

const focusName = computed(() => usage.focusedRow?.label ?? usage.focus?.key ?? '')

function fmtTokens(n: number): string {
  return formatTokenCount(n || 0)
}

function fmtDur(ms: number): string {
  return formatDuration(ms || 0)
}

function rowName(row: UsageDimensionRow): string {
  if (usage.dimension === 'task' && !row.label) return t('usage.noTask', '未绑定任务')
  return row.label || row.key
}

function isFocused(row: UsageDimensionRow): boolean {
  return usage.focus?.key === row.key && usage.focus?.dimension === usage.dimension
}

async function clearAll(): Promise<void> {
  if (!window.confirm(t('usage.clearConfirm', '清空后无法恢复，确定清空本地用量账本？'))) return
  await usage.clearAll()
}

onMounted(() => {
  void usage.refresh()
})
</script>

<style scoped>
.usage-dash {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ud-bar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.ud-note {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.ud-actions {
  display: inline-flex;
  gap: 10px;
  flex-shrink: 0;
}
/* 纯文字按钮：无边框、无背景、无圆角 */
.ud-text-btn {
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
}
.ud-text-btn:hover:not(:disabled) {
  color: var(--text-primary);
  text-decoration: underline;
}
.ud-text-btn--danger:hover:not(:disabled) {
  color: var(--text-danger);
}
.ud-text-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.ud-totals {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border-hairline);
}
.ud-totals-main {
  font-size: var(--text-sm);
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.ud-totals-sub {
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.ud-cost {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.ud-warn {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.ud-warn-hint {
  margin-left: 6px;
  color: var(--text-faint);
}

.ud-empty {
  padding: 18px 0;
  font-size: var(--text-sm);
  color: var(--text-faint);
}
.ud-empty--inline {
  padding: 8px 0;
  font-size: var(--text-xs);
}

.ud-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ud-section-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.ud-section-head > :first-child {
  flex: 1;
  min-width: 0;
}
.ud-metric-tabs {
  display: inline-flex;
  gap: 8px;
  flex-shrink: 0;
  padding-top: 1px;
}

/* 纯文字 tab：选中态靠下划线 + 主色文字，无胶囊/无边框/无背景 */
.ud-tabs {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border-hairline);
}
.ud-tab-group {
  display: inline-flex;
  gap: 12px;
}
.ud-tab {
  padding: 2px 0 4px;
  border: 0;
  border-bottom: 1px solid transparent;
  background: none;
  color: var(--text-faint);
  font-size: var(--text-xs);
  cursor: pointer;
}
.ud-tab:hover {
  color: var(--text-secondary);
}
.ud-tab.active {
  color: var(--text-primary);
  border-bottom-color: var(--accent-strong);
}
.ud-tab--window {
  font-variant-numeric: tabular-nums;
}

.ud-focus {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border-hairline);
}
.ud-focus-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.ud-focus-title {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

/* 紧凑排行：网格列 + 1px hairline 分隔，行内零 margin */
.ud-list-head,
.ud-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 48px 68px 68px 72px 68px;
  align-items: baseline;
  gap: 8px;
}
.ud-list-head {
  padding: 2px 0 4px;
  border-bottom: 1px solid var(--border-hairline);
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.ud-row {
  width: 100%;
  padding: 2px 0;
  border: 0;
  border-bottom: 1px solid var(--border-hairline);
  background: none;
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  cursor: pointer;
}
.ud-row:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.ud-row.is-active {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.ud-row.is-dim .ud-row-name {
  color: var(--text-faint);
}
.ud-col {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ud-col--name {
  display: flex;
  align-items: baseline;
  gap: 6px;
  text-align: left;
}
.ud-col--num {
  text-align: right;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.ud-col--strong {
  color: var(--text-primary);
}
.ud-row-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ud-row-tag {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-faint);
}
</style>
