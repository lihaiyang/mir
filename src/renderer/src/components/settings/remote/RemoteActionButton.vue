<!-- [Phase2-C] 远程控制页通用动作按钮（primary / secondary / danger / ghost 四种语义）。 -->
<template>
  <button
    type="button"
    class="rab"
    :class="[`rab-${variant}`, { 'rab-compact': compact }]"
    :disabled="disabled || loading"
    @click="emit('click')"
  >
    <Icon v-if="icon" :name="icon" :size="compact ? 11 : 12" />
    <span class="rab-label"><slot /></span>
  </button>
</template>

<script setup lang="ts">
import Icon from '../../ui/Icon.vue'

withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
    compact?: boolean
    disabled?: boolean
    loading?: boolean
    icon?: string
  }>(),
  {
    variant: 'secondary',
    compact: false,
    disabled: false,
    loading: false
  }
)

const emit = defineEmits<{ click: [] }>()
</script>

<style scoped>
.rab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  border: 1px solid transparent;
  flex-shrink: 0;
}

.rab-compact {
  padding: 4px 10px;
  font-size: var(--text-2xs);
}

.rab:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.rab-primary {
  background: var(--accent);
  color: var(--text-on-accent);
  border-color: var(--accent);
}

.rab-primary:not(:disabled):hover {
  background: var(--accent);
  filter: brightness(1.08);
  border-radius: var(--radius-sm);
}

.rab-secondary {
  background: transparent;
  color: var(--text-primary);
  border-color: var(--border-color);
}

.rab-secondary:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  border-radius: var(--radius-sm);
}

.rab-danger {
  background: var(--danger-soft);
  color: var(--text-danger);
  border-color: color-mix(in srgb, var(--text-danger) 35%, transparent);
}

.rab-danger:not(:disabled):hover {
  background: var(--danger-soft);
  filter: brightness(1.05);
  border-radius: var(--radius-sm);
}

.rab-ghost {
  background: transparent;
  color: var(--text-secondary);
}

.rab-ghost:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.rab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
