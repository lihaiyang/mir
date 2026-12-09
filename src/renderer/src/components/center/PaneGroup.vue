<template>
  <div
    class="pane-group"
    :class="{ focused }"
    @mousedown.capture="onPaneFocus"
  >
    <!-- TabBar: shown for panes NOT in the first row (first row TabBars are in titlebar) -->
    <TabBar v-if="!isFirstRow" :project-id="projectId" :group-id="groupId" />

    <!-- Content: browser tabs stay local, others rendered via Teleport from CenterPane -->
    <div class="tab-content">
      <div :id="`pane-content-${groupId}`" class="pane-teleport-target" />
      <div
        v-for="tab in browserTabs"
        :key="tab.id"
        class="browser-pane-wrapper"
        :class="{ 'browser-pane-hidden': tab.id !== activeTabId }"
      >
        <BrowserTab :tab="tab" />
      </div>
      <div v-if="tabs.length === 0" class="no-tabs-hint">
        <div class="empty-icon"><Icon name="terminal" :size="22" /></div>
        <p>{{ $t('tab.noTabs') }}</p>
        <div class="no-tabs-actions">
          <button class="btn-secondary" type="button" @click="createTab('terminal')">
            <Icon name="terminal" :size="13" />
            <span>{{ $t('tab.terminal') }}</span>
          </button>
          <button class="btn-primary" type="button" @click="createAgentSession">
            <Icon name="robot" :size="13" />
            <span>{{ $t('tab.newAgentSession') }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTabStore, type Tab, type TabType } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useAcpStore } from '../../stores/acp'
import { openSettings } from '../../composables/useGlobalActions'
import { resolveTabTitle } from '../../plugins/registries'
import TabBar from './TabBar.vue'
import BrowserTab from './BrowserTab.vue'
import Icon from '../ui/Icon.vue'

const props = defineProps<{
  projectId: string
  groupId: string
  focused: boolean
}>()

const { t } = useI18n()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const acpStore = useAcpStore()

const tabs = computed(() => tabStore.getGroupTabs(props.projectId, props.groupId))
const activeTabId = computed(() => tabStore.getGroupActiveTabId(props.projectId, props.groupId))

// Keep <BrowserTab>/<webview> DOM order append-only so tab reordering never
// detaches and destroys the underlying WebContents.
const browserTabOrder = ref<string[]>([])
watch(() => tabs.value.filter(t => t.type === 'browser').map(t => t.id), (ids) => {
  const present = new Set(ids)
  const next = browserTabOrder.value.filter(id => present.has(id))
  for (const id of ids) {
    if (!next.includes(id)) next.push(id)
  }
  browserTabOrder.value = next
}, { immediate: true })

const browserTabs = computed(() => {
  const byId = new Map(tabs.value.filter(t => t.type === 'browser').map(t => [t.id, t]))
  return browserTabOrder.value
    .map(id => byId.get(id))
    .filter((t): t is Tab => Boolean(t))
})
const isFirstRow = computed(() => tabStore.getFirstRowPaneIds(props.projectId).includes(props.groupId))

function onPaneFocus() {
  if (!props.focused) {
    tabStore.focusPane(props.projectId, props.groupId)
  }
}

async function createTab(type: TabType) {
  const extra: Record<string, unknown> = {}
  if (type === 'terminal') extra.terminalCwd = projectStore.activeProject?.path
  if (type === 'browser') extra.browserUrl = 'https://www.google.com'
  extra.title = resolveTabTitle(type)
  tabStore.focusPane(props.projectId, props.groupId)
  await tabStore.addTab(props.projectId, type, extra as any)
}

async function createAgentSession() {
  const project = projectStore.projects.find((p) => p.id === props.projectId) ?? projectStore.activeProject
  try {
    const detail = await acpStore.startQuickSession(project?.path, props.groupId)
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
.pane-group {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-primary);
  position: relative;
}

.tab-content {
  flex: 1;
  min-height: 0;
  position: relative;
}

/* Active browser tab wrapper: fill the tab-content container */
.browser-pane-wrapper {
  height: 100%;
}

/* Move hidden browser tabs off-screen so webview keeps its compositor state,
   while the active tab fills the container normally without blocking anything */
.browser-pane-hidden {
  position: fixed;
  top: -9999px;
  left: -9999px;
  width: 100vw;
  height: 100vh;
  visibility: hidden;
  pointer-events: none;
}

.pane-teleport-target {
  position: absolute;
  inset: 0;
}

.no-tabs-hint {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--text-secondary);
  gap: 10px;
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