<template>
  <section
    ref="sectionEl"
    class="ss-section"
    :class="{ 'ss-plain': plain, 'ss-highlight': isHighlighted }"
    :data-setting-id="settingId || undefined"
  >
    <div v-if="title || subtitle || $slots.actions" class="ss-head">
      <div class="ss-head-text">
        <h2 v-if="title" class="ss-title">{{ title }}</h2>
        <p v-if="subtitle" class="ss-subtitle">{{ subtitle }}</p>
      </div>
      <div v-if="$slots.actions" class="ss-actions">
        <slot name="actions" />
      </div>
    </div>

    <div :class="plain ? 'ss-plain-body' : 'ss-card'">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import { useSettingHighlight } from '../../../composables/useSettingHighlight'

const props = withDefaults(
  defineProps<{
    title?: string
    subtitle?: string
    plain?: boolean
    /** Registry id — enables scroll-into-view + pulse when jumped to from search. */
    settingId?: string
  }>(),
  {
    plain: false
  }
)

const { el: sectionEl, isHighlighted } = useSettingHighlight(() => props.settingId)
</script>

<style scoped>
.ss-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  border-radius: var(--radius-lg);
}

.ss-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px;
}

.ss-head-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ss-title {
  font-size: var(--text-sm);
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--text-primary);
}

.ss-subtitle {
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.ss-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ss-card {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-1);
}

.ss-plain-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ss-highlight {
  animation: ss-pulse 2s var(--ease-out);
}

@keyframes ss-pulse {
  0% {
    box-shadow: 0 0 0 2px var(--accent-soft), 0 0 0 4px var(--accent);
  }
  70% {
    box-shadow: 0 0 0 2px var(--accent-soft), 0 0 0 4px var(--accent);
  }
  100% {
    box-shadow: 0 0 0 0 transparent, 0 0 0 0 transparent;
  }
}
</style>
