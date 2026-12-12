<template>
  <div class="empty-pane-hint" :class="{ 'with-titlebar-offset': offsetTitlebar }">
    <div class="empty-pane-icon"><Icon :name="icon" :size="26" /></div>
    <div class="empty-pane-title">{{ resolvedTitle }}</div>
    <p v-if="resolvedSubtitle" class="empty-pane-subtitle">{{ resolvedSubtitle }}</p>
    <div v-if="$slots.meta" class="empty-pane-meta">
      <slot name="meta" />
    </div>
    <div class="empty-pane-actions">
      <slot name="actions">
        <button class="btn-secondary" type="button" @click="createTerminal">
          <Icon name="terminal" :size="13" />
          <span>{{ $t('tab.terminal') }}</span>
        </button>
        <button class="btn-primary" type="button" @click="createAgentSession">
          <Icon name="robot" :size="13" />
          <span>{{ $t('tab.newAgentSession') }}</span>
        </button>
      </slot>
    </div>
    <div v-if="$slots.footer" class="empty-pane-footer">
      <slot name="footer" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTabStore, type Tab } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useAcpStore } from '../../stores/acp'
import { openSettings } from '../../composables/useGlobalActions'
import { resolveTabTitle } from '../../plugins/registries'
import Icon from '../ui/Icon.vue'

const props = withDefaults(defineProps<{
  projectId?: string
  groupId?: string
  offsetTitlebar?: boolean
  icon?: string
  title?: string
  subtitle?: string
}>(), {
  icon: 'terminal'
})

const { t } = useI18n()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const acpStore = useAcpStore()

const resolvedTitle = computed(() => props.title ?? t('tab.noTabs'))
const resolvedSubtitle = computed(() => (props.subtitle === undefined ? t('tab.noTabsHint') : props.subtitle))

function targetProject() {
  if (props.projectId) {
    return projectStore.projects.find((p) => p.id === props.projectId) ?? projectStore.activeProject
  }
  return projectStore.activeProject
}

async function createTerminal() {
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  const extra: Partial<Tab> = {
    title: resolveTabTitle('terminal')
  }
  if (project?.path) extra.terminalCwd = project.path
  if (props.groupId) {
    tabStore.focusPane(projectId, props.groupId)
  }
  await tabStore.addTab(projectId, 'terminal', extra)
}

async function createAgentSession() {
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  try {
    const detail = await acpStore.startQuickSession(project?.path, props.groupId, projectId)
    if (!detail) {
      openSettings()
      // The ui store registers the `mir-settings-section` listener at app boot,
      // so this can be dispatched synchronously — no setTimeout race.
      window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
      window.dispatchEvent(new CustomEvent('mir-notification', {
        detail: { type: 'info', text: t('acp.noAgentConfigured') }
      }))
    }
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: err instanceof Error ? err.message : String(err) }
    }))
  }
}
</script>

<style scoped>
.empty-pane-hint {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  text-align: center;
  color: var(--text-secondary);
}

.empty-pane-hint.with-titlebar-offset {
  padding-bottom: calc(var(--titlebar-height, 42px) + var(--space-4));
}

.empty-pane-icon {
  width: 48px;
  height: 48px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  color: var(--text-faint);
  opacity: 0.78;
}

.empty-pane-title {
  margin-top: var(--space-3);
  font-size: var(--text-base);
  line-height: var(--leading-base);
  font-weight: 600;
  color: var(--text-primary);
}

.empty-pane-subtitle {
  margin-top: var(--space-1);
  max-width: 420px;
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  color: var(--text-secondary);
}

.empty-pane-meta {
  margin-top: var(--space-2);
  max-width: 420px;
}

.empty-pane-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
}

.empty-pane-actions :deep(button) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.empty-pane-footer {
  margin-top: var(--space-3);
  max-width: 420px;
}
</style>
