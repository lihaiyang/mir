<!--
  [Phase2-C] 单个通道状态卡：通道名 + 状态灯 + 关键指标 + 主操作。
  点击卡片主体 = 选中该通道（下方只显示它的配置）；点击主操作按钮 = 直接启动/停止。
-->
<template>
  <div
    ref="cardEl"
    class="rcc"
    :class="{ 'is-active': active, 'rcc-highlight': isHighlighted }"
    :data-setting-id="settingId"
  >
    <button type="button" class="rcc-main" :aria-pressed="active" @click="emit('select')">
      <span class="rcc-head">
        <span class="rcc-icon"><Icon :name="card.icon" :size="15" /></span>
        <SettingStatusPill :status="card.status" :label="card.statusLabel" size="sm" />
      </span>
      <span class="rcc-name" :title="card.name">{{ card.name }}</span>
      <span class="rcc-metrics">
        <span v-for="metric in card.metrics" :key="metric.label" class="rcc-metric">
          <span class="rcc-metric-label">{{ metric.label }}</span>
          <span class="rcc-metric-value" :title="metric.value">{{ metric.value }}</span>
        </span>
      </span>
    </button>

    <div class="rcc-foot">
      <RemoteActionButton
        :variant="card.action === 'stop' || card.action === 'logout' ? 'danger' : 'primary'"
        compact
        :disabled="card.actionDisabled"
        @click="emit('action')"
      >{{ card.actionLabel }}</RemoteActionButton>
      <span v-if="active" class="rcc-active-tag">{{ t('settingsV2.remote.cardSelected') }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useSettingHighlight } from '../../../composables/useSettingHighlight'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import Icon from '../../ui/Icon.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import type { RemoteChannelCardView } from './useRemoteControl'

const props = defineProps<{
  card: RemoteChannelCardView
  active: boolean
  /** registry id，搜索跳转时滚动定位并脉冲高亮 */
  settingId: string
}>()

const emit = defineEmits<{ select: []; action: [] }>()

const { t } = useI18n()
const { el: cardEl, isHighlighted } = useSettingHighlight(() => props.settingId)
</script>

<style scoped>
.rcc {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 13px 11px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-1);
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease,
    transform var(--transition-fast) ease;
}

.rcc:hover {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
}

.rcc.is-active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent-soft);
}

.rcc-main {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  padding: 0;
  text-align: left;
  background: transparent;
  color: inherit;
}

.rcc-main:not(:disabled):hover,
.rcc-main:not(:disabled):active {
  background: transparent;
  border-radius: 0;
  transform: none;
}

.rcc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rcc-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-accent);
  flex-shrink: 0;
}

.rcc-name {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rcc-metrics {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.rcc-metric {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.rcc-metric-label {
  font-size: var(--text-3xs);
  color: var(--text-faint);
  flex-shrink: 0;
}

.rcc-metric-value {
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rcc-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 22px;
}

.rcc-active-tag {
  font-size: var(--text-3xs);
  color: var(--text-accent);
  white-space: nowrap;
}

.rcc-highlight {
  animation: rcc-pulse 2s var(--ease-out);
}

@keyframes rcc-pulse {
  0% {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-soft), 0 0 0 4px var(--accent);
  }
  70% {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-soft), 0 0 0 4px var(--accent);
  }
  100% {
    border-color: var(--border-color);
    box-shadow: var(--shadow-1);
  }
}
</style>
