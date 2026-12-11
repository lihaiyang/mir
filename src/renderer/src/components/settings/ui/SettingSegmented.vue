<template>
  <div class="seg-group" role="radiogroup" :aria-label="ariaLabel">
    <button
      v-for="opt in options"
      :key="String(opt.value)"
      type="button"
      role="radio"
      class="seg-item"
      :class="{ active: modelValue === opt.value }"
      :aria-checked="modelValue === opt.value"
      :disabled="disabled || opt.disabled"
      @click="select(opt.value)"
    >
      <Icon v-if="opt.icon" :name="opt.icon" :size="13" />
      <span>{{ opt.label }}</span>
    </button>
  </div>
</template>

<script setup lang="ts" generic="T extends string | number">
import Icon from '../../ui/Icon.vue'

export interface SegmentedOption<V extends string | number = string> {
  value: V
  label: string
  icon?: string
  disabled?: boolean
}

const props = withDefaults(
  defineProps<{
    modelValue: T
    options: Array<SegmentedOption<T>>
    disabled?: boolean
    ariaLabel?: string
  }>(),
  {
    disabled: false
  }
)

const emit = defineEmits<{
  'update:modelValue': [value: T]
  change: [value: T]
}>()

function select(val: T) {
  if (props.disabled || val === props.modelValue) return
  emit('update:modelValue', val)
  emit('change', val)
}
</script>

<style scoped>
.seg-group {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  gap: 2px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  /*
   * 透视实时预览（440px 浮窗）里，3 个长文案选项（例如「智能分级（只读与安全命令自动放行）」）
   * 的 min-content 之和会超过可用宽度，items 又是 nowrap，会整条溢出卡片被裁掉。
   * 允许换行后最坏情况变成两行，绝不会溢出。
   */
  flex-wrap: wrap;
  max-width: 100%;
}

.seg-item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.seg-item:not(:disabled):hover {
  color: var(--text-primary);
  background: var(--bg-hover);
  border-radius: var(--radius-xs);
}

.seg-item.active {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}

.seg-item.active:not(:disabled):hover {
  background: var(--bg-elevated);
}
</style>
