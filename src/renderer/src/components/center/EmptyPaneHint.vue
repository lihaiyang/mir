<template>
  <div class="empty-pane-hint" :class="{ 'with-titlebar-offset': offsetTitlebar }">
    <div class="empty-pane-shell">
      <div class="empty-pane-icon"><Icon :name="icon" :size="24" /></div>
      <div class="empty-pane-title">{{ resolvedTitle }}</div>
      <p v-if="resolvedSubtitle" class="empty-pane-subtitle">{{ resolvedSubtitle }}</p>

      <div v-if="$slots.meta" class="empty-pane-meta">
        <slot name="meta" />
      </div>

      <div class="empty-pane-actions" :class="{ 'is-default-grid': !$slots.actions }">
        <slot name="actions">
          <div class="launcher-grid">
            <!-- 1. New File / Quick Open File -->
            <div
              class="launcher-card"
              role="button"
              tabindex="0"
              @click="createEditorDraft"
              @keydown.enter.prevent="createEditorDraft"
              @keydown.space.prevent="createEditorDraft"
            >
              <span class="launcher-card-icon">
                <Icon name="file-plus" :size="16" />
              </span>
              <span class="launcher-card-body">
                <span class="launcher-card-title">{{ $t('tab.newFile') }}</span>
                <span class="launcher-card-desc">{{ $t('tab.newFileDesc') }}</span>
              </span>
              <button
                class="launcher-card-aux"
                type="button"
                :title="$t('tab.openFileTitle')"
                :aria-label="$t('tab.openFileTitle')"
                @click.stop="triggerQuickOpen"
              >
                <Icon name="search" :size="12" />
                <span>{{ $t('tab.openFile') }}</span>
              </button>
            </div>

            <!-- 2. New Terminal -->
            <button
              class="launcher-card"
              type="button"
              @click="createTerminal"
            >
              <span class="launcher-card-icon">
                <Icon name="terminal" :size="16" />
              </span>
              <span class="launcher-card-body">
                <span class="launcher-card-title">{{ $t('tab.newTerminal') }}</span>
                <span class="launcher-card-desc">{{ $t('tab.newTerminalDesc') }}</span>
              </span>
            </button>

            <!-- 3. New Browser -->
            <button
              class="launcher-card"
              type="button"
              @click="createBrowserTab"
            >
              <span class="launcher-card-icon">
                <Icon name="globe" :size="16" />
              </span>
              <span class="launcher-card-body">
                <span class="launcher-card-title">{{ $t('tab.newBrowser') }}</span>
                <span class="launcher-card-desc">{{ $t('tab.newBrowserDesc') }}</span>
              </span>
            </button>

            <!-- 4. MIR Harness / Agent Session -->
            <div
              class="launcher-card is-accent"
              :class="{ 'is-busy': creatingAgent }"
              role="button"
              tabindex="0"
              :aria-disabled="creatingAgent || undefined"
              @click="createAgentSession"
              @keydown.enter.prevent="createAgentSession"
              @keydown.space.prevent="createAgentSession"
            >
              <span class="launcher-card-icon is-accent">
                <Icon :name="creatingAgent ? 'rotate' : 'robot'" :size="16" :class-name="creatingAgent ? 'spin' : ''" />
              </span>
              <span class="launcher-card-body">
                <span class="launcher-card-title">{{ $t('tab.newAgentSession') }}</span>
                <span class="launcher-card-desc">
                  {{ selectedAgentName || (availableAgents.length ? $t('tab.newAgentDesc') : $t('tab.configureAgent')) }}
                </span>
              </span>
              <div v-if="availableAgents.length > 1" class="launcher-agent-picker" @click.stop>
                <select
                  v-model="selectedAgentId"
                  class="launcher-agent-select"
                  :aria-label="$t('tab.selectAgent')"
                  :title="selectedAgentName"
                >
                  <option v-for="agent in availableAgents" :key="agent.id" :value="agent.id">
                    {{ agent.name }}
                  </option>
                </select>
                <Icon name="chevron-down" :size="12" class-name="launcher-agent-chevron" />
              </div>
              <button
                v-else-if="!availableAgents.length"
                class="launcher-card-aux"
                type="button"
                :title="$t('acp.openSettings')"
                @click.stop="openAcpSettings"
              >
                <Icon name="settings" :size="12" />
              </button>
            </div>
          </div>
        </slot>
      </div>

      <div v-if="$slots.footer" class="empty-pane-footer">
        <slot name="footer" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTabStore, type Tab } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useAcpStore } from '../../stores/acp'
import { openSettings } from '../../composables/useGlobalActions'
import { getRegistry } from '../../composables/useCommandPalette'
import { resolveTabTitle } from '../../plugins/registries'
import { getSelectableAgents } from '@shared/acp'
import type { AcpAgentConfig } from '@shared/acp'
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

const selectedAgentId = ref('')
const creatingAgent = ref(false)

const resolvedTitle = computed(() => props.title ?? t('tab.noTabs'))
const resolvedSubtitle = computed(() => (props.subtitle === undefined ? t('tab.noTabsHint') : props.subtitle))

const availableAgents = computed<AcpAgentConfig[]>(() =>
  getSelectableAgents(acpStore.config?.agents ?? [])
)

const selectedAgentName = computed(() => {
  const found = availableAgents.value.find((a) => a.id === selectedAgentId.value)
  return found?.name ?? ''
})

watch(
  availableAgents,
  (agents) => {
    if (selectedAgentId.value && agents.some((a) => a.id === selectedAgentId.value)) return
    const preferred =
      agents.find((a) => a.id === 'mir-harness') ??
      agents[0]
    selectedAgentId.value = preferred?.id ?? ''
  },
  { immediate: true }
)

onMounted(() => {
  if (!acpStore.initialized) {
    void acpStore.init().catch(() => undefined)
  }
})

function targetProject() {
  if (props.projectId) {
    return projectStore.projects.find((p) => p.id === props.projectId) ?? projectStore.activeProject
  }
  return projectStore.activeProject
}

function focusTargetPane(projectId: string) {
  if (props.groupId) {
    tabStore.focusPane(projectId, props.groupId)
  }
}

async function createEditorDraft() {
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  focusTargetPane(projectId)
  await tabStore.addTab(projectId, 'editor', {
    title: resolveTabTitle('editor')
  })
}

function triggerQuickOpen() {
  const cmd = getRegistry().find((c) => c.id === 'mir.quickOpen')
  if (cmd) {
    cmd.run()
    return
  }
  window.dispatchEvent(new CustomEvent('mir:quick-open'))
}

async function createTerminal() {
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  const extra: Partial<Tab> = {
    title: resolveTabTitle('terminal')
  }
  if (project?.path) extra.terminalCwd = project.path
  focusTargetPane(projectId)
  await tabStore.addTab(projectId, 'terminal', extra)
}

async function createBrowserTab() {
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  focusTargetPane(projectId)
  await tabStore.addTab(projectId, 'browser', {
    title: resolveTabTitle('browser'),
    browserUrl: 'https://www.google.com'
  })
}

function openAcpSettings() {
  openSettings()
  // The ui store registers the `mir-settings-section` listener at app boot,
  // so this can be dispatched synchronously — no setTimeout race.
  window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
}

async function createAgentSession() {
  if (creatingAgent.value) return
  const project = targetProject()
  const projectId = props.projectId ?? project?.id
  if (!projectId) return
  if (!availableAgents.value.length) {
    openAcpSettings()
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'info', text: t('acp.noAgentConfigured') }
    }))
    return
  }
  creatingAgent.value = true
  try {
    const agentId = selectedAgentId.value || availableAgents.value[0]?.id
    const detail = agentId
      ? await acpStore.createSession(agentId, project?.path, props.groupId, projectId)
      : await acpStore.startQuickSession(project?.path, props.groupId, projectId)
    if (!detail) {
      openAcpSettings()
      window.dispatchEvent(new CustomEvent('mir-notification', {
        detail: { type: 'info', text: t('acp.noAgentConfigured') }
      }))
    }
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: err instanceof Error ? err.message : String(err) }
    }))
  } finally {
    creatingAgent.value = false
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
  container-type: inline-size;
}

.empty-pane-hint.with-titlebar-offset {
  padding-bottom: calc(var(--titlebar-height, 42px) + var(--space-4));
}

.empty-pane-shell {
  width: 100%;
  max-width: 480px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.empty-pane-icon {
  width: 46px;
  height: 46px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
  color: var(--text-faint);
}

.empty-pane-title {
  margin-top: var(--space-3);
  font-size: var(--text-base);
  line-height: var(--leading-base);
  font-weight: 600;
  color: var(--text-primary);
  text-wrap: balance;
}

.empty-pane-subtitle {
  margin-top: var(--space-1);
  max-width: 400px;
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  color: var(--text-secondary);
  text-wrap: pretty;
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
  width: 100%;
}

.empty-pane-actions :deep(button) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

/* ── Unified slot controls exported for AcpChatTab and other EmptyPaneHint consumers ── */
.empty-pane-actions :deep(.empty-pane-select) {
  height: 36px;
  max-width: 220px;
  padding: 0 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-sm);
  line-height: 1;
  box-shadow: var(--shadow-1);
  cursor: pointer;
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    box-shadow var(--transition-fast) ease;
}

.empty-pane-actions :deep(.empty-pane-select:hover) {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
}

.empty-pane-actions :deep(.empty-pane-select:focus-visible) {
  border-color: var(--accent);
  box-shadow: var(--focus-ring);
}

.empty-pane-actions :deep(.empty-pane-btn-primary),
.empty-pane-actions :deep(.empty-pane-btn-secondary) {
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-shadow: var(--shadow-1);
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    transform var(--transition-fast) ease,
    box-shadow var(--transition-fast) ease;
}

.empty-pane-actions :deep(.empty-pane-btn-primary) {
  background: var(--text-primary);
  color: var(--bg-primary);
  border: 1px solid transparent;
  font-weight: 600;
}

.empty-pane-actions :deep(.empty-pane-btn-primary:not(:disabled):hover) {
  background: color-mix(in srgb, var(--text-primary) 88%, var(--bg-primary));
}

.empty-pane-actions :deep(.empty-pane-btn-secondary) {
  background: var(--bg-secondary);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
  font-weight: 500;
}

.empty-pane-actions :deep(.empty-pane-btn-secondary:not(:disabled):hover) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.empty-pane-actions :deep(.empty-pane-btn-primary:not(:disabled):active),
.empty-pane-actions :deep(.empty-pane-btn-secondary:not(:disabled):active) {
  transform: scale(0.98);
}

/* ── 2x2 Launcher Grid ── */
.launcher-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  width: 100%;
}

.launcher-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 58px;
  padding: 10px 12px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
  user-select: none;
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    box-shadow var(--transition-fast) ease,
    transform var(--transition-fast) ease;
}

.launcher-card:hover {
  background: var(--bg-elevated);
  border-color: var(--border-color);
}

.launcher-card:active {
  transform: scale(0.985);
}

.launcher-card:focus-visible {
  box-shadow: var(--focus-ring);
}

.launcher-card.is-accent {
  border-color: color-mix(in srgb, var(--accent) 26%, var(--border-subtle));
  background: color-mix(in srgb, var(--accent-soft) 36%, var(--bg-secondary));
}

.launcher-card.is-accent:hover {
  border-color: color-mix(in srgb, var(--accent) 44%, var(--border-color));
  background: color-mix(in srgb, var(--accent-soft) 52%, var(--bg-elevated));
}

.launcher-card.is-busy {
  opacity: 0.72;
  pointer-events: none;
}

.launcher-card-icon {
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  transition: color var(--transition-fast) ease, background var(--transition-fast) ease;
}

.launcher-card:hover .launcher-card-icon {
  color: var(--text-primary);
}

.launcher-card-icon.is-accent {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 24%, transparent);
  color: var(--text-accent);
}

.launcher-card-body {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.launcher-card-title {
  font-size: var(--text-sm);
  line-height: 1.3;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-card-desc {
  font-size: var(--text-xs);
  line-height: 1.3;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-card-aux {
  flex-shrink: 0;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    color var(--transition-fast) ease,
    transform var(--transition-fast) ease;
}

.launcher-card-aux:hover {
  background: var(--bg-hover);
  border-color: var(--border-color);
  color: var(--text-primary);
}

.launcher-card-aux:active {
  transform: scale(0.96);
}

.launcher-agent-picker {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
}

.launcher-agent-select {
  appearance: none;
  height: 26px;
  max-width: 96px;
  padding: 0 22px 0 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  line-height: 1;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    color var(--transition-fast) ease;
}

.launcher-agent-select:hover {
  background: var(--bg-hover);
  border-color: var(--border-color);
  color: var(--text-primary);
}

.launcher-agent-chevron {
  position: absolute;
  right: 6px;
  pointer-events: none;
  color: var(--text-faint);
}

.empty-pane-footer {
  margin-top: var(--space-3);
  max-width: 440px;
}

.spin {
  animation: empty-pane-spin 1.1s linear infinite;
}

@keyframes empty-pane-spin {
  to { transform: rotate(360deg); }
}

@container (max-width: 420px) {
  .launcher-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 520px) {
  .launcher-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
