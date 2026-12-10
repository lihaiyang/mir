<template>
  <div
    ref="pageEl"
    class="sp-page"
    :class="[`sp-width-${width}`, { 'sp-compact': compact, 'sp-highlight': isHighlighted }]"
    :data-setting-id="settingId || undefined"
  >
    <header class="sp-header">
      <div class="sp-header-main">
        <nav v-if="breadcrumbs && breadcrumbs.length > 0" class="sp-breadcrumbs" aria-label="Breadcrumb">
          <template v-for="(crumb, idx) in breadcrumbs" :key="idx">
            <span v-if="idx > 0" class="sp-crumb-sep" aria-hidden="true">/</span>
            <button
              v-if="crumb.onClick"
              type="button"
              class="sp-crumb-btn"
              @click="crumb.onClick"
            >{{ crumb.label }}</button>
            <span v-else class="sp-crumb-text">{{ crumb.label }}</span>
          </template>
        </nav>
        <h1 class="sp-title">{{ title }}</h1>
        <p v-if="subtitle" class="sp-subtitle">{{ subtitle }}</p>
      </div>
      <div v-if="$slots.actions" class="sp-actions">
        <slot name="actions" />
      </div>
    </header>

    <div class="sp-body">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { useSettingHighlight } from '../../../composables/useSettingHighlight'

export interface SettingBreadcrumb {
  label: string
  onClick?: () => void
}

const props = withDefaults(
  defineProps<{
    title: string
    subtitle?: string
    breadcrumbs?: SettingBreadcrumb[]
    width?: 'standard' | 'wide'
    compact?: boolean
    /** Registry id — enables scroll-into-view + pulse when jumped to from search. */
    settingId?: string
  }>(),
  {
    width: 'standard',
    compact: false
  }
)

const { el: pageEl, isHighlighted } = useSettingHighlight(() => props.settingId)
</script>

<style scoped>
.sp-page {
  width: 100%;
  margin: 0 auto;
  padding: 26px 32px 64px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.sp-width-standard {
  max-width: 780px;
}

.sp-width-wide {
  max-width: 1120px;
}

.sp-compact {
  padding: 18px 18px 48px;
  gap: 16px;
}

.sp-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.sp-header-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sp-breadcrumbs {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-faint);
  margin-bottom: 2px;
}

.sp-crumb-sep {
  opacity: 0.55;
}

.sp-crumb-btn {
  padding: 0;
  font-size: inherit;
  color: var(--text-faint);
  border-radius: var(--radius-xs);
}

.sp-crumb-btn:hover {
  background: transparent;
  color: var(--text-accent);
}

.sp-crumb-text {
  color: var(--text-faint);
}

.sp-title {
  font-size: var(--text-xl);
  line-height: 1.25;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--text-primary);
}

.sp-subtitle {
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  color: var(--text-secondary);
  margin-top: 2px;
}

.sp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding-top: 2px;
}

.sp-body {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.sp-highlight {
  animation: sp-pulse 2s var(--ease-out);
}

@keyframes sp-pulse {
  0% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  70% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  100% {
    box-shadow: inset 0 0 0 transparent;
    background: transparent;
  }
}
</style>
