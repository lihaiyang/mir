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
      <EmptyPaneHint
        v-if="tabs.length === 0"
        :project-id="projectId"
        :group-id="groupId"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useTabStore, type Tab } from '../../stores/tabs'
import TabBar from './TabBar.vue'
import BrowserTab from './BrowserTab.vue'
import EmptyPaneHint from './EmptyPaneHint.vue'

const props = defineProps<{
  projectId: string
  groupId: string
  focused: boolean
}>()

const tabStore = useTabStore()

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
</style>