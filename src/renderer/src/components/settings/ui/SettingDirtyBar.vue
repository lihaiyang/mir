<template>
  <Transition name="sdb-slide">
    <div v-if="visible" class="sdb-bar" role="status" aria-live="polite">
      <div class="sdb-info">
        <span class="sdb-dot" aria-hidden="true" />
        <span class="sdb-text">
          {{ message || t('settingsV2.dirtyBar.unsavedChanges', { count: changeCount }) }}
        </span>
      </div>
      <div class="sdb-actions">
        <button
          type="button"
          class="sdb-btn sdb-btn-ghost"
          :disabled="saving"
          @click="emit('discard')"
        >
          {{ t('settingsV2.dirtyBar.discard') }}
        </button>
        <button
          type="button"
          class="sdb-btn sdb-btn-primary"
          :disabled="saving"
          @click="emit('save')"
        >
          <span>{{ saving ? t('settingsV2.dirtyBar.saving') : t('common.save') }}</span>
          <kbd class="sdb-kbd">{{ isMac ? '⌘S' : 'Ctrl+S' }}</kbd>
        </button>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'

const props = withDefaults(
  defineProps<{
    visible: boolean
    changeCount?: number
    saving?: boolean
    message?: string
  }>(),
  {
    changeCount: 1,
    saving: false
  }
)

const emit = defineEmits<{
  save: []
  discard: []
}>()

const { t } = useI18n()
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

function onKeydown(e: KeyboardEvent) {
  if (!props.visible || props.saving) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    e.stopPropagation()
    emit('save')
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.sdb-bar {
  position: sticky;
  bottom: 16px;
  margin: 0 auto;
  max-width: 680px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 14px 10px 16px;
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-2);
  z-index: 30;
}

.sdb-info {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.sdb-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent-strong);
  flex-shrink: 0;
}

.sdb-text {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
}

.sdb-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.sdb-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: 600;
}

.sdb-btn-ghost {
  color: var(--text-secondary);
  border: 1px solid var(--border-color);
}

.sdb-btn-ghost:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sdb-btn-primary {
  background: var(--accent);
  color: var(--text-on-accent);
}

.sdb-btn-primary:hover:not(:disabled) {
  background: var(--accent);
  filter: brightness(1.08);
}

.sdb-kbd {
  padding: 1px 5px;
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  border-radius: var(--radius-xs);
  background: var(--on-accent-soft);
  color: var(--text-on-accent);
}

.sdb-slide-enter-active,
.sdb-slide-leave-active {
  transition: opacity var(--transition-base) var(--ease-out), transform var(--transition-base) var(--ease-out);
}

.sdb-slide-enter-from,
.sdb-slide-leave-to {
  opacity: 0;
  transform: translateY(12px);
}
</style>
