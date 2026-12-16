<template>
  <div class="usage-trend">
    <div class="usage-trend-head">
      <span class="usage-trend-title">{{ t('usage.trend.title', '按天趋势') }}</span>
      <span class="usage-trend-meta">
        {{ metricLabel }} · {{ fmtValue(maxValue) }} {{ t('usage.trend.peak', '峰值') }}
      </span>
    </div>

    <div v-if="total === 0" class="usage-trend-empty">
      {{ t('usage.trend.empty', '时间窗内无数据') }}
    </div>

    <template v-else>
      <!-- 手写 SVG 柱状图（不引图表库；与 GitGraphTab.vue 的手写 SVG 范式一致） -->
      <svg
        class="usage-trend-svg"
        :viewBox="`0 0 ${TREND_VIEW_W} ${TREND_VIEW_H}`"
        preserveAspectRatio="none"
        role="img"
        :aria-label="t('usage.trend.title', '按天趋势')"
      >
        <line :x1="0" :y1="TREND_VIEW_H" :x2="TREND_VIEW_W" :y2="TREND_VIEW_H" class="usage-trend-base" />
        <rect
          v-for="(bar, i) in bars"
          :key="i"
          :x="bar.x"
          :y="bar.y"
          :width="bar.w"
          :height="bar.h"
          :class="['usage-trend-bar', { 'is-peak': bar.peak, 'is-empty': bar.h === 0 }]"
        >
          <title>{{ bar.date }} · {{ fmtValue(bar.value) }}</title>
        </rect>
      </svg>
      <div class="usage-trend-axis">
        <span>{{ firstDate }}</span>
        <span>{{ lastDate }}</span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 用量趋势（手写 SVG 柱状图，零依赖）。
 *
 * 刻意不引图表库：数据形态就是「近 N 天 × 一个数值」，用 `<rect>` 逐日画柱即可，
 * 引 d3 / chart.js 只会把渲染包体积抬上去（取舍见 docs/acp-client.md §15.16）。
 * 几何计算在 `utils/usageTrend.ts`（纯函数，自测直接断言）。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatTokenCount } from '@shared/tokenFormat'
import type { UsageDayBucket } from '@shared/usage'
import { TREND_VIEW_H, TREND_VIEW_W, buildBars, trendValueOf, type TrendMetric } from '../utils/usageTrend'
import { formatDuration } from '../utils/duration'

const props = withDefaults(
  defineProps<{
    buckets: UsageDayBucket[]
    metric?: TrendMetric
  }>(),
  { metric: 'tokens' }
)

const { t } = useI18n()

const bars = computed(() => buildBars(props.buckets, props.metric))
const maxValue = computed(() =>
  props.buckets.reduce((m, b) => Math.max(m, trendValueOf(b, props.metric)), 0)
)
const total = computed(() => props.buckets.reduce((sum, b) => sum + trendValueOf(b, props.metric), 0))
const firstDate = computed(() => props.buckets[0]?.date ?? '')
const lastDate = computed(() => props.buckets[props.buckets.length - 1]?.date ?? '')
const metricLabel = computed(() =>
  props.metric === 'durationMs' ? t('usage.trend.duration', '耗时') : t('usage.trend.tokens', 'Token')
)

function fmtValue(n: number): string {
  return props.metric === 'durationMs' ? formatDuration(n || 0) : formatTokenCount(n || 0)
}
</script>

<style scoped>
.usage-trend {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.usage-trend-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.usage-trend-title {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.usage-trend-meta {
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.usage-trend-empty {
  font-size: var(--text-xs);
  color: var(--text-faint);
  padding: 6px 0;
}
.usage-trend-svg {
  display: block;
  width: 100%;
  height: 64px;
}
.usage-trend-base {
  stroke: var(--border-hairline);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.usage-trend-bar {
  fill: var(--accent-strong);
  opacity: 0.55;
}
.usage-trend-bar.is-peak {
  opacity: 1;
}
.usage-trend-bar.is-empty {
  opacity: 0;
}
.usage-trend-axis {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
</style>
