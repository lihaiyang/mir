<template>
  <div class="token-stats">
    <div class="ts-toolbar">
      <div class="ts-summary-note">
        {{ t('acp.tokenStats.subtitle', '统计所有 ACP 会话累计消耗的 Token 与耗时（按本地对话轮次记录）') }}
      </div>
      <div class="ts-actions">
        <button type="button" class="ts-btn" :disabled="loading" @click="refresh">
          <Icon name="refresh" :size="12" />
          <span>{{ t('common.refresh', 'Refresh') }}</span>
        </button>
        <button
          type="button"
          class="ts-btn ts-btn--danger"
          :disabled="loading || summary.totalTurns === 0"
          @click="clearAll"
        >
          <Icon name="trash" :size="12" />
          <span>{{ t('acp.tokenStats.clear', '清空统计') }}</span>
        </button>
      </div>
    </div>

    <!-- KPI 卡片 -->
    <div class="ts-kpis">
      <div class="ts-kpi">
        <div class="ts-kpi-label">{{ t('acp.tokenStats.totalTokens', '总 Token') }}</div>
        <div class="ts-kpi-val" :title="fmtExactTokens(summary.totalInputTokens + summary.totalOutputTokens)">
          {{ fmtTokens(summary.totalInputTokens + summary.totalOutputTokens) }}
        </div>
        <div
          class="ts-kpi-sub"
          :title="`${t('acp.tokenStats.input', '输入')} ${fmtExactTokens(summary.totalInputTokens)} · ${t('acp.tokenStats.output', '输出')} ${fmtExactTokens(summary.totalOutputTokens)}`"
        >
          {{ t('acp.tokenStats.inOut', '输入 {in} · 输出 {out}', {
            named: { in: fmtTokens(summary.totalInputTokens), out: fmtTokens(summary.totalOutputTokens) }
          }) }}
        </div>
      </div>
      <div class="ts-kpi">
        <div class="ts-kpi-label">{{ t('acp.tokenStats.totalTurns', '总轮次') }}</div>
        <div class="ts-kpi-val">{{ formatExactNumber(summary.totalTurns) }}</div>
        <div class="ts-kpi-sub">{{ t('acp.tokenStats.sessionsCount', '记录条目 {count}', { named: { count: summary.records.length } }) }}</div>
      </div>
      <div class="ts-kpi">
        <div class="ts-kpi-label">{{ t('acp.tokenStats.avgTps', '平均输出速度') }}</div>
        <div class="ts-kpi-val">{{ avgTps }} <span class="ts-unit">tok/s</span></div>
        <div class="ts-kpi-sub">{{ t('acp.tokenStats.totalDuration', '累计耗时 {dur}', { named: { dur: fmtDur(summary.totalDurationMs) } }) }}</div>
      </div>
    </div>

    <div v-if="summary.totalTurns === 0" class="ts-empty">
      {{ t('acp.tokenStats.empty', '暂无 Token 统计数据，开始与 Agent 对话后会自动记录。') }}
    </div>

    <template v-else>
      <!-- 按天趋势 -->
      <div class="ts-card">
        <div class="ts-card-title">{{ t('acp.tokenStats.byDay', '按天统计（近 30 天）') }}</div>
        <div class="ts-day-list">
          <div v-for="d in recentDays" :key="d.date" class="ts-day-row">
            <span class="ts-day-date">{{ d.date }}</span>
            <div class="ts-day-bar-wrap">
              <div
                class="ts-day-bar"
                :style="{ width: `${Math.max(2, Math.round(((d.inputTokens + d.outputTokens) / maxDayTokens) * 100))}%` }"
              />
            </div>
            <span class="ts-day-val" :title="fmtExactTokens(d.inputTokens + d.outputTokens)">
              {{ fmtTokens(d.inputTokens + d.outputTokens) }}
            </span>
            <span class="ts-day-turns">{{ d.turns }} 轮</span>
          </div>
        </div>
      </div>

      <!-- 按模型分布 -->
      <div class="ts-card">
        <div class="ts-card-title">{{ t('acp.tokenStats.byModel', '按模型统计') }}</div>
        <table class="ts-table">
          <thead>
            <tr>
              <th>{{ t('acp.tokenStats.model', '模型') }}</th>
              <th class="num">{{ t('acp.tokenStats.turns', '轮次') }}</th>
              <th class="num">{{ t('acp.tokenStats.input', '输入') }}</th>
              <th class="num">{{ t('acp.tokenStats.output', '输出') }}</th>
              <th class="num">{{ t('acp.tokenStats.total', '合计') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in summary.byModel" :key="m.modelId">
              <td class="mono">{{ m.modelId }}</td>
              <td class="num">{{ formatExactNumber(m.turns) }}</td>
              <td class="num" :title="fmtExactTokens(m.inputTokens)">{{ fmtTokens(m.inputTokens) }}</td>
              <td class="num" :title="fmtExactTokens(m.outputTokens)">{{ fmtTokens(m.outputTokens) }}</td>
              <td class="num strong" :title="fmtExactTokens(m.inputTokens + m.outputTokens)">{{ fmtTokens(m.inputTokens + m.outputTokens) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 按 Agent 分布 -->
      <div class="ts-card">
        <div class="ts-card-title">{{ t('acp.tokenStats.byAgent', '按 Agent 统计') }}</div>
        <table class="ts-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th class="num">{{ t('acp.tokenStats.turns', '轮次') }}</th>
              <th class="num">{{ t('acp.tokenStats.input', '输入') }}</th>
              <th class="num">{{ t('acp.tokenStats.output', '输出') }}</th>
              <th class="num">{{ t('acp.tokenStats.total', '合计') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in summary.byAgent" :key="a.agentId">
              <td>{{ a.agentName || a.agentId }}</td>
              <td class="num">{{ formatExactNumber(a.turns) }}</td>
              <td class="num" :title="fmtExactTokens(a.inputTokens)">{{ fmtTokens(a.inputTokens) }}</td>
              <td class="num" :title="fmtExactTokens(a.outputTokens)">{{ fmtTokens(a.outputTokens) }}</td>
              <td class="num strong" :title="fmtExactTokens(a.inputTokens + a.outputTokens)">{{ fmtTokens(a.inputTokens + a.outputTokens) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AcpTokenStatsSummary } from '@shared/acp'
import { formatExactNumber, formatTokenCount } from '@shared/tokenFormat'
import Icon from './ui/Icon.vue'

const { t } = useI18n()
const loading = ref(false)
const summary = ref<AcpTokenStatsSummary>({
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalTurns: 0,
  totalDurationMs: 0,
  byDay: [],
  byModel: [],
  byAgent: [],
  records: []
})

function fmtTokens(n: number): string {
  return formatTokenCount(n || 0)
}

function fmtExactTokens(n: number): string {
  return `${formatExactNumber(n || 0)} tokens`
}

function fmtDur(ms: number): string {
  if (!ms || ms < 1000) return `${Math.round(ms || 0)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const min = Math.floor(ms / 60_000)
  const sec = Math.round((ms % 60_000) / 1000)
  return `${min}m${sec}s`
}

const avgTps = computed(() => {
  if (summary.value.totalDurationMs <= 0 || summary.value.totalOutputTokens <= 0) return '0'
  return (summary.value.totalOutputTokens / (summary.value.totalDurationMs / 1000)).toFixed(1)
})

const recentDays = computed(() => [...summary.value.byDay].reverse())
const maxDayTokens = computed(() => {
  let max = 1
  for (const d of summary.value.byDay) {
    const tot = d.inputTokens + d.outputTokens
    if (tot > max) max = tot
  }
  return max
})

async function refresh(): Promise<void> {
  loading.value = true
  try {
    summary.value = await window.electronAPI.acpGetTokenStats()
  } catch (e) {
    console.warn('[token-stats] load failed', e)
  } finally {
    loading.value = false
  }
}

async function clearAll(): Promise<void> {
  loading.value = true
  try {
    await window.electronAPI.acpClearTokenStats()
    await refresh()
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void refresh()
})
</script>

<style scoped>
.token-stats {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ts-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.ts-summary-note {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.ts-actions {
  display: flex;
  gap: 8px;
}
.ts-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.ts-btn:hover:not(:disabled) {
  color: var(--text-primary);
  border-color: var(--border-strong);
}
.ts-btn--danger:hover:not(:disabled) {
  color: var(--text-danger);
  border-color: var(--text-danger);
}
.ts-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.ts-kpis {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.ts-kpi {
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
}
.ts-kpi-label {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.ts-kpi-val {
  margin-top: 4px;
  font-family: var(--font-mono);
  font-size: 20px;
  font-weight: 700;
  color: var(--text-primary);
}
.ts-unit {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-faint);
}
.ts-kpi-sub {
  margin-top: 3px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.ts-empty {
  padding: 28px;
  text-align: center;
  border-radius: var(--radius-lg);
  border: 1px dashed var(--border-color);
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.ts-card {
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
}
.ts-card-title {
  margin-bottom: 10px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.ts-day-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ts-day-row {
  display: grid;
  grid-template-columns: 88px 1fr 90px 54px;
  align-items: center;
  gap: 10px;
  font-size: var(--text-xs);
}
.ts-day-date {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}
.ts-day-bar-wrap {
  height: 7px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  overflow: hidden;
}
.ts-day-bar {
  height: 100%;
  border-radius: 4px;
  background: var(--accent-strong);
}
.ts-day-val {
  text-align: right;
  font-family: var(--font-mono);
  color: var(--text-primary);
}
.ts-day-turns {
  text-align: right;
  color: var(--text-faint);
}

.ts-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-xs);
}
.ts-table th,
.ts-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-hairline);
  text-align: left;
}
.ts-table th {
  color: var(--text-faint);
  font-weight: 600;
}
.ts-table td.num,
.ts-table th.num {
  text-align: right;
  font-family: var(--font-mono);
}
.ts-table td.mono {
  font-family: var(--font-mono);
  color: var(--text-secondary);
}
.ts-table td.strong {
  color: var(--text-primary);
  font-weight: 600;
}
</style>
