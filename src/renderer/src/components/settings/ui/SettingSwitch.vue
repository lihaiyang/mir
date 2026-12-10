<template>
  <button
    type="button"
    role="switch"
    class="sw-switch"
    :class="{ 'is-checked': modelValue, 'is-loading': loading }"
    :aria-checked="modelValue"
    :aria-label="ariaLabel"
    :disabled="disabled || loading"
    @click="toggle"
  >
    <span class="sw-thumb">
      <span v-if="loading" class="sw-spinner" aria-hidden="true" />
    </span>
  </button>
</template>

<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    modelValue: boolean
    disabled?: boolean
    loading?: boolean
    ariaLabel?: string
  }>(),
  {
    disabled: false,
    loading: false
  }
)

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  change: [value: boolean]
}>()

function toggle() {
  if (props.disabled || props.loading) return
  const next = !props.modelValue
  emit('update:modelValue', next)
  emit('change', next)
}
</script>

<style scoped>
.sw-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 38px;
  height: 22px;
  padding: 2px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.sw-switch:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  border-radius: var(--radius-pill);
}

.sw-switch.is-checked {
  background: var(--accent);
  border-color: var(--accent);
}

.sw-switch.is-checked:not(:disabled):hover {
  background: var(--accent);
  border-color: var(--accent);
  filter: brightness(1.06);
}

.sw-switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sw-thumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transform: translateX(0);
  transition: transform var(--transition-fast) var(--ease-out), background var(--transition-fast) ease;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}

.sw-switch.is-checked .sw-thumb {
  transform: translateX(16px);
  background: var(--text-on-accent);
}

.sw-spinner {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  animation: sw-spin 0.7s linear infinite;
}

@keyframes sw-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
