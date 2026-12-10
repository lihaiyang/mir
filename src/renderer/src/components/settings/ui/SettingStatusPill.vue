<template>
  <span class="sp-pill" :class="[`sp-pill-${status}`, { 'sp-pill-sm': size === 'sm' }]">
    <span class="sp-pill-dot" :class="{ 'is-pulse': pulse || status === 'connecting' || status === 'online' }" aria-hidden="true" />
    <span class="sp-pill-label"><slot>{{ label }}</slot></span>
  </span>
</template>

<script setup lang="ts">
export type StatusPillKind = 'online' | 'connecting' | 'warning' | 'error' | 'idle'

withDefaults(
  defineProps<{
    status: StatusPillKind
    label?: string
    pulse?: boolean
    size?: 'sm' | 'md'
  }>(),
  {
    pulse: false,
    size: 'md'
  }
)
</script>

<style scoped>
.sp-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  border: 1px solid transparent;
}

.sp-pill-sm {
  padding: 2px 8px;
  font-size: var(--text-2xs);
  gap: 5px;
}

.sp-pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: currentColor;
}

.sp-pill-sm .sp-pill-dot {
  width: 6px;
  height: 6px;
}

.sp-pill-online {
  color: var(--text-success);
  background: var(--success-soft);
  border-color: color-mix(in srgb, var(--text-success) 25%, transparent);
}

.sp-pill-connecting {
  color: var(--text-accent);
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--text-accent) 25%, transparent);
}

.sp-pill-warning {
  color: var(--text-warning);
  background: var(--warning-soft);
  border-color: color-mix(in srgb, var(--text-warning) 25%, transparent);
}

.sp-pill-error {
  color: var(--text-danger);
  background: var(--danger-soft);
  border-color: color-mix(in srgb, var(--text-danger) 25%, transparent);
}

.sp-pill-idle {
  color: var(--text-secondary);
  background: var(--bg-tertiary);
  border-color: var(--border-subtle);
}

.sp-pill-dot.is-pulse {
  animation: sp-breathe 2s ease-in-out infinite;
}

@keyframes sp-breathe {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
</style>
