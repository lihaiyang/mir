<template>
  <div
    ref="rowEl"
    class="sr-row"
    :class="{
      'sr-vertical': vertical,
      'sr-highlight': isHighlighted,
      'sr-modified': modified,
      'sr-disabled': disabled
    }"
    :data-setting-id="settingId || undefined"
  >
    <div class="sr-info">
      <div class="sr-label-line">
        <span v-if="modified" class="sr-modified-dot" :title="t('settingsV2.common.modified')" />
        <span class="sr-label">{{ label }}</span>
        <span v-if="badge" class="sr-badge">{{ badge }}</span>
        <button
          v-if="modified && resettable"
          type="button"
          class="sr-reset-btn"
          :title="t('settingsV2.common.resetItem')"
          :aria-label="t('settingsV2.common.resetItem')"
          @click="emit('reset')"
        >
          <Icon name="rotate" :size="11" />
        </button>
      </div>
      <div v-if="description || $slots.description" class="sr-desc">
        <slot name="description">{{ description }}</slot>
      </div>
    </div>

    <div class="sr-control">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingHighlight } from '../../../composables/useSettingHighlight'
import Icon from '../../ui/Icon.vue'

const props = withDefaults(
  defineProps<{
    label: string
    description?: string
    badge?: string
    settingId?: string
    vertical?: boolean
    highlight?: boolean
    modified?: boolean
    resettable?: boolean
    disabled?: boolean
  }>(),
  {
    vertical: false,
    highlight: false,
    modified: false,
    resettable: false,
    disabled: false
  }
)

const emit = defineEmits<{ reset: [] }>()

const { t } = useI18n()

const { el: rowEl, isHighlighted: storeHighlight } = useSettingHighlight(() => props.settingId)

const isHighlighted = computed(() => props.highlight || storeHighlight.value)
</script>

<style scoped>
.sr-row {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background var(--transition-fast) ease;
}

.sr-row:last-child {
  border-bottom: none;
}

.sr-vertical {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
}

.sr-disabled {
  opacity: 0.55;
  pointer-events: none;
}

.sr-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.sr-label-line {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex-wrap: wrap;
}

.sr-modified-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--accent-strong);
  flex-shrink: 0;
}

.sr-label {
  font-size: var(--text-md);
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-primary);
}

.sr-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  font-size: var(--text-2xs);
  font-weight: 500;
  color: var(--text-accent);
  background: var(--accent-soft);
  line-height: 1.5;
}

.sr-reset-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
  opacity: 0;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.sr-row:hover .sr-reset-btn,
.sr-reset-btn:focus-visible {
  opacity: 1;
}

.sr-reset-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sr-desc {
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.sr-control {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.sr-vertical .sr-control {
  width: 100%;
  flex-direction: column;
  align-items: stretch;
}

.sr-highlight {
  animation: sr-pulse 2s var(--ease-out);
}

@keyframes sr-pulse {
  0% {
    background: var(--accent-soft);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  70% {
    background: var(--accent-soft);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  100% {
    background: transparent;
    box-shadow: inset 0 0 0 transparent;
  }
}
</style>
