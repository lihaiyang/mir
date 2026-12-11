<template>
  <div
    ref="rowEl"
    class="sr-row"
    :class="{
      'sr-vertical': vertical,
      'sr-hug': hug && !vertical,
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

    <div class="sr-control" :class="{ 'sr-control-capped': capped }" :style="controlStyle">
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
    /**
     * 短控件行用：控件紧跟文案（`justify-content: flex-start`），不再被
     * `space-between` 甩到行尾，避免在宽行里留出几百 px 的纯背景空档。
     * 长内容控件（textarea / 密钥输入）不要开。
     */
    hug?: boolean
    /**
     * 控件区最大宽度（px 数字或任意 CSS 长度），收敛行内死空档。
     *
     * 除了把 `.sr-control` 的 `max-width` 收住，还会取消竖向行交叉轴的
     * `stretch`：否则 `inline-flex` 的分段控件（如「授权方式」）会被拉到整个
     * 限制宽度，行尾依旧留一截纯背景。`width: 100%` 的输入框不受影响，
     * 只是上限变成这个值。
     */
    maxControlWidth?: number | string
  }>(),
  {
    vertical: false,
    highlight: false,
    modified: false,
    resettable: false,
    disabled: false,
    hug: false,
    maxControlWidth: undefined
  }
)

const emit = defineEmits<{ reset: [] }>()

const { t } = useI18n()

const { el: rowEl, isHighlighted: storeHighlight } = useSettingHighlight(() => props.settingId)

const isHighlighted = computed(() => props.highlight || storeHighlight.value)

const capped = computed(() => {
  const width = props.maxControlWidth
  return width !== undefined && width !== null && width !== ''
})

const controlStyle = computed(() => {
  const width = props.maxControlWidth
  if (!capped.value) return undefined
  return { maxWidth: typeof width === 'number' ? `${width}px` : width }
})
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

/* 短控件行：控件紧跟文案，行尾不再被 space-between 撑出大片空档 */
.sr-hug {
  justify-content: flex-start;
}

.sr-hug .sr-info {
  flex: 0 1 auto;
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

/*
 * 设了 maxControlWidth 的行：竖向控件的交叉轴不再 stretch。
 * 否则 `inline-flex` 的分段控件 / 按钮会被拉伸到整个 max-width，
 * 行内依旧留一截纯背景空档（例如「授权方式」三个选项被拉到 678px）。
 * 而 `width: 100%` 的输入框仍然是 100%，只是上限收到 maxControlWidth。
 */
.sr-vertical .sr-control.sr-control-capped {
  align-items: flex-start;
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
