<template>
  <div class="no-tabs-hint" :class="{ 'with-titlebar-offset': offsetTitlebar }">
    <div class="empty-icon"><Icon name="terminal" :size="26" /></div>
    <p>{{ $t('tab.noTabs') }}</p>
    <div class="no-tabs-actions">
      <button class="btn-secondary" type="button" @click="createTerminal">
        <Icon name="terminal" :size="13" />
        <span>{{ $t('tab.terminal') }}</span>
      </button>
      <button class="btn-primary" type="button" @click="createAgentSession">
        <Icon name="robot" :size="13" />
        <span>{{ $t('tab.newAgentSession') }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useTabStore, type Tab } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useAcpStore } from '../../stores/acp'
import { openSettings } from '../../composables/useGlobalActions'
import { resolveTabTitle } from '../../plugins/registries'
import Icon from '../ui/Icon.vue'

const props = defineProps<{
  projectId: string
  groupId?: string
  offsetTitlebar?: boolean
}>()

const { t } = useI18n()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const acpStore = useAcpStore()

function targetProject() {
  return projectStore.projects.find((p) => p.id === props.projectId) ?? projectStore.activeProject
}

async function createTerminal() {
  const project = targetProject()
  const extra: Partial<Tab> = {
    title: resolveTabTitle('terminal')
  }
  if (project?.path) extra.terminalCwd = project.path
  if (props.groupId) {
    tabStore.focusPane(props.projectId, props.groupId)
  }
  await tabStore.addTab(props.projectId, 'terminal', extra)
}

async function createAgentSession() {
  const project = targetProject()
  try {
    const detail = await acpStore.startQuickSession(project?.path, props.groupId, props.projectId)
    if (!detail) {
      openSettings()
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
      }, 30)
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
.no-tabs-hint {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  gap: 12px;
}

.no-tabs-hint.with-titlebar-offset {
  padding-bottom: calc(var(--titlebar-height, 38px) + 8px);
}

.empty-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
}

.no-tabs-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.no-tabs-actions button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
</style>
