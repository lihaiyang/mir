<template>
  <button
    ref="cardEl"
    type="button"
    class="ov-card"
    :class="{ 'ov-card-highlight': isHighlighted }"
    :data-setting-id="settingId"
    @click="emit('select')"
  >
    <div class="ov-card-head">
      <span class="ov-card-icon"><Icon :name="icon" :size="16" /></span>
      <SettingStatusPill :status="status" :label="statusLabel" size="sm" />
    </div>
    <div class="ov-card-title">{{ title }}</div>
    <div class="ov-card-value" :title="value">{{ value }}</div>
    <div class="ov-card-meta">{{ meta }}</div>
  </button>
</template>

<script setup lang="ts">
import { useSettingHighlight } from '../../../composables/useSettingHighlight'
import SettingStatusPill, { type StatusPillKind } from '../ui/SettingStatusPill.vue'
import Icon from '../../ui/Icon.vue'

const props = defineProps<{
  /** Registry id so the card can be scrolled to and pulsed from search results. */
  settingId: string
  icon: string
  status: StatusPillKind
  statusLabel: string
  title: string
  value: string
  meta: string
}>()

const emit = defineEmits<{ select: [] }>()

const { el: cardEl, isHighlighted } = useSettingHighlight(() => props.settingId)
</script>

<style scoped>
.ov-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 6px;
  padding: 15px 16px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-1);
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease, transform var(--transition-fast) ease;
}

.ov-card:not(:disabled):hover {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
  border-radius: var(--radius-lg);
  transform: translateY(-1px);
}

.ov-card-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.ov-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-accent);
}

.ov-card-title {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-faint);
}

.ov-card-value {
  width: 100%;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ov-card-meta {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  width: 100%;
}

.ov-card-highlight {
  animation: ov-card-pulse 2s var(--ease-out);
}

@keyframes ov-card-pulse {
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
