<template>
  <div class="titlebar">
    <div
      class="tl-left"
      :class="{ 'is-mac': isMac, collapsed: layout.leftCollapsed }"
      :style="layout.leftCollapsed ? undefined : { width: leftWidthPx }"
    >
      <button
        class="tl-btn tl-sidebar-btn"
        :title="layout.leftCollapsed ? $t('common.expand') : $t('common.collapse')"
        @click="toggleLeftSidebar"
       :aria-label="layout.leftCollapsed ? $t('common.expand') : $t('common.collapse')">
        <Icon name="panel-left" :size="17" />
        <span v-if="layout.leftCollapsed && hasUnreadWebPage" class="tl-unread-dot" />
      </button>
      <div class="tl-left-spacer" />
    </div>

    <!-- ── Standalone web page mode: narrow centered address bar ── -->
    <template v-if="selectedWebPage">
      <div class="tl-center tl-center--browser">
        <!-- drag pad left -->
        <div class="tl-drag-pad" />

        <!-- nav + address bar cluster -->
        <div class="tl-browser-bar" @dblclick.stop>
          <button class="tl-nav-btn" :disabled="!standaloneNavBus.canGoBack"  @click="navCmd('back')" :aria-label="$t('browser.back')"><Icon name="chevron-left" :size="15" /></button>
          <button class="tl-nav-btn" :disabled="!standaloneNavBus.canGoForward" @click="navCmd('forward')" :aria-label="$t('browser.forward')"><Icon name="chevron-right" :size="15" /></button>
          <button class="tl-nav-btn" @click="navCmd('reload')" :aria-label="$t('browser.reload')">
            <Icon :name="standaloneNavBus.isLoading ? 'x' : 'refresh'" :size="15" />
          </button>
          <input
            v-model="addrBar"
            class="tl-url-input"
            :placeholder="$t('browser.placeholder')"
            @keydown.enter="navTo"
            @focus="($event.target as HTMLInputElement).select()"
            @dblclick.stop
            @mousedown.stop
          />
          <button class="tl-nav-btn" @click="openDevTools" :title="$t('browser.devTools')" :aria-label="$t('browser.devTools')"><Icon name="wrench" :size="15" /></button>
        </div>

        <!-- drag pad right -->
        <div class="tl-drag-pad" />
      </div>
    </template>

    <!-- ── Browser panel mode: one tab-bar container per browser project.
         The containers stay in the DOM permanently (v-show, NOT v-if): destroying
         one on a mode switch would also destroy the <Teleport> content mounted into
         it from BrowserPanel, and the Teleport never re-mounts into the rebuilt
         container — the tab bar would then be gone until the app restarts. -->
    <div
      v-for="bp in browserStore.projects"
      :key="bp.id"
      v-show="!selectedWebPage && browserStore.activeProjectId === bp.id"
      :id="`mir-browser-tabs-${bp.id}`"
      class="tl-center tl-center--browser-tabs"
    />

    <!-- ── Normal project mode: first-row TabBars ── -->
    <template v-if="!selectedWebPage && !browserStore.active && !remoteStore.active && !activeGlobalViewId">
      <div class="tl-center">
        <div
          v-for="(pane, i) in firstRowPanes"
          :key="pane.groupId"
          class="tl-tabbar-slot"
          :style="{ flex: pane.widthFraction }"
        >
          <TabBar
            v-if="activeProject"
            :project-id="activeProject.id"
            :group-id="pane.groupId"
          />
          <div
            v-if="i < firstRowPanes.length - 1"
            class="tl-pane-splitter"
            :class="{ dragging: draggingNodeId === firstRowSplitters[i]?.nodeId }"
            @mousedown.stop="startResize(firstRowSplitters[i], $event)"
          />
        </div>
      </div>
    </template>

    <div class="tl-right" :class="{ collapsed: layout.rightCollapsed }" :style="layout.rightCollapsed ? undefined : { width: rightWidthPx }">
      <div class="tl-right-spacer" />
      <button
        class="tl-btn"
        :title="layout.rightCollapsed ? $t('common.expand') : $t('common.collapse')"
        @click="toggleRightSidebar"
       :aria-label="layout.rightCollapsed ? $t('common.expand') : $t('common.collapse')"><Icon name="panel-right" :size="17" /></button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useLayoutStore } from '../stores/layout'
import { useProjectStore } from '../stores/projects'
import { useTabStore, type TreeNode } from '../stores/tabs'
import { useWebPageStore, standaloneNavBus } from '../stores/webPages'
import { useBrowserStore } from '../stores/browser'
import { useAcpUnreadStore } from '../stores/acpUnread'
import { useRemoteStore } from '../stores/remote'
import { getActiveGlobalViewId } from '../plugins/registries'
import { startDragShield } from '../utils/dragShield'
import TabBar from './center/TabBar.vue'
import Icon from './ui/Icon.vue'

const { t } = useI18n()
const layout = useLayoutStore()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const webPageStore = useWebPageStore()
const browserStore = useBrowserStore()
const acpUnreadStore = useAcpUnreadStore()
const remoteStore = useRemoteStore()
const activeGlobalViewId = computed(() => getActiveGlobalViewId())

const activeProject = computed(() => projectStore.activeProject)
const selectedWebPage = computed(() => {
  if (!webPageStore.selectedWebPageId) return null
  return webPageStore.webPages.find(w => w.id === webPageStore.selectedWebPageId) ?? null
})

// Address bar input (mirrors navBus.url, locally editable)
const addrBar = ref('')

watch(() => standaloneNavBus.url, (u) => {
  addrBar.value = u
}, { immediate: true })

watch(selectedWebPage, (wp) => {
  if (wp) addrBar.value = wp.url
})

function navCmd(cmd: 'back' | 'forward' | 'reload') {
  standaloneNavBus.cmd = cmd
}

function navTo() {
  standaloneNavBus.cmdUrl = addrBar.value
  standaloneNavBus.cmd = 'navigate'
}

function openDevTools() {
  standaloneNavBus.cmd = 'devtools'
}

const firstRowPanes = computed(() => {
  if (!activeProject.value) return []
  return tabStore.getFirstRowPanes(activeProject.value.id)
})
const firstRowSplitters = computed(() => {
  if (!activeProject.value) return []
  return tabStore.getFirstRowSplitters(activeProject.value.id)
})

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)

/**
 * 左栏折叠时按钮上的黄点：网页 / 浏览器未读 **或** 会话未读（Mirai 主会话、分支会话、
 * 各项目里的 mir-harness 会话）任一非零就亮，避免折叠态把会话新消息藏掉。
 */
const hasUnreadWebPage = computed(() =>
  webPageStore.webPages.some(w => w.unreadCount > 0 || w.hasNotification) ||
  browserStore.totalUnreadCount > 0 ||
  acpUnreadStore.total > 0
)

function toggleLeftSidebar() {
  layout.leftCollapsed = !layout.leftCollapsed
  layout.persist()
}

function toggleRightSidebar() {
  layout.rightCollapsed = !layout.rightCollapsed
  layout.persist()
}

const leftWidthPx = computed(() => layout.leftWidth + 'px')
const rightWidthPx = computed(() => layout.rightWidth + 'px')

// Splitter drag.
// The gesture crosses the pane below the title bar, so it runs behind the
// host-DOM drag shield — a browser pane's <webview> would otherwise swallow
// the mousemove stream (see utils/dragShield.ts).
let resizeNodeId: string | null = null
let resizeStartX = 0
let resizeStartSizes: [number, number] = [0.5, 0.5]
const draggingNodeId = ref<string | null>(null)

function startResize(splitter: { nodeId: string }, e: MouseEvent) {
  if (!activeProject.value) return
  resizeNodeId = splitter.nodeId
  draggingNodeId.value = splitter.nodeId
  resizeStartX = e.clientX
  const tree = tabStore.getPaneTree(activeProject.value.id)
  const sizes = findSizes(tree, splitter.nodeId)
  if (sizes) resizeStartSizes = sizes
  window.addEventListener('mousemove', onMouseMove)
  startDragShield({ cursor: 'col-resize', onEnd: stopResize })
}

function findSizes(node: TreeNode | null, targetId: string): [number, number] | null {
  if (!node || node.type === 'leaf') return null
  if (node.id === targetId) return [node.sizes[0], node.sizes[1]]
  return findSizes(node.children[0], targetId) || findSizes(node.children[1], targetId)
}

function onMouseMove(e: MouseEvent) {
  if (!resizeNodeId || !activeProject.value) return
  const container = document.querySelector('.tl-center') as HTMLElement | null
  if (!container) return
  const total = container.getBoundingClientRect().width
  if (total <= 0) return
  const delta = (e.clientX - resizeStartX) / total
  const s0 = Math.max(0.1, Math.min(0.9, resizeStartSizes[0] + delta))
  const s1 = Math.max(0.1, Math.min(0.9, 1 - s0))
  tabStore.resizeSplit(activeProject.value.id, resizeNodeId, [s0, s1])
}

function stopResize() {
  if (!resizeNodeId) return
  resizeNodeId = null
  draggingNodeId.value = null
  window.removeEventListener('mousemove', onMouseMove)
}
</script>

<style scoped>
.titlebar {
  display: flex; align-items: center;
  height: 38px;
  background: transparent;
  -webkit-app-region: drag; flex-shrink: 0;
  padding: 0 8px;
}
.tl-left {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  height: 100%;
  flex-shrink: 0;
  padding: 0 6px 0 8px;
}
.tl-left.is-mac {
  padding-left: 78px;
}
.tl-left.collapsed {
  width: auto;
}
.tl-left-spacer {
  flex: 1;
  height: 100%;
  -webkit-app-region: drag;
}
.tl-sidebar-btn {
  position: relative;
  width: 28px;
  height: 28px;
}
.tl-unread-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-warning);
  box-shadow: 0 0 0 1.5px var(--bg-secondary);
}

/* ── Normal tab mode ── */
.tl-center {
  display: flex; align-items: center;
  flex: 1; min-width: 0; height: 100%;
  margin: 0 4px;
}
.tl-tabbar-slot {
  position: relative;
  min-width: 0; height: 100%;
}
.tl-pane-splitter {
  position: absolute;
  right: -4px; top: 0; bottom: 0;
  width: 4px;
  background: transparent;
  cursor: col-resize;
  z-index: 10;
  -webkit-app-region: no-drag;
}
.tl-pane-splitter:hover,
.tl-pane-splitter.dragging { background: var(--accent-strong); }
.tl-center :deep(.tab-bar) {
  height: 100%;
  padding: 0;
  background: transparent;
  border-bottom: none;
  -webkit-app-region: drag;
}

/* ── Browser panel tabs (teleported in from BrowserPanel) ── */
.tl-center--browser-tabs {
  overflow: hidden;
  -webkit-app-region: drag;
}
.tl-center--browser-tabs :deep(.bp-tabbar) {
  width: 100%;
  min-width: 0;
  height: 100%;
  padding: 0;
  background: transparent;
  border-bottom: none;
  -webkit-app-region: drag;
}
.tl-center--browser-tabs :deep(.bp-tab),
.tl-center--browser-tabs :deep(.bp-tab-close),
.tl-center--browser-tabs :deep(.bp-new-tab) {
  -webkit-app-region: no-drag;
}

/* ── Browser / standalone mode ── */
.tl-center--browser {
  justify-content: center;
  gap: 0;
}
/* drag pads on both sides fill remaining space */
.tl-drag-pad {
  flex: 1;
  min-width: 40px;    /* always at least 40px drag zone on each side */
  height: 100%;
  -webkit-app-region: drag;
}
/* the nav+input cluster: fixed width, centered, no-drag */
.tl-browser-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  width: clamp(360px, 42%, 640px);
  flex-shrink: 0;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  padding: 0 8px;
  height: 28px;
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
  -webkit-app-region: no-drag;
}
.tl-browser-bar:focus-within {
  background: var(--bg-primary);
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.tl-nav-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border-radius: var(--radius-xs); flex-shrink: 0;
  font-size: var(--text-xs); color: var(--text-secondary);
  -webkit-app-region: no-drag;
}
.tl-nav-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.tl-nav-btn:disabled { opacity: 0.35; cursor: default; }
.tl-nav-btn:disabled:hover { background: none; }
.tl-url-input {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  padding: 2px 8px;
  background: transparent;
  border: none;
  color: var(--text-primary);
  outline: none;
  -webkit-app-region: no-drag;
}

/* ── Right panel ── */
/* margin-left:auto keeps the right-sidebar toggle pinned to the window's right
   edge even when the centre row (.tl-center) is not rendered — global views
   (e.g. the Mir assistant view) and remote mode render no tab-bar row, which
   previously let this toggle slide over next to the LEFT toggle. */
.tl-right { display: flex; align-items: center; gap: 2px; flex-shrink: 0; height: 100%; padding: 0 2px; margin-left: auto; }
.tl-right.collapsed { width: auto; }
.tl-right-spacer { flex: 1; height: 100%; -webkit-app-region: drag; }
.tl-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: var(--radius-sm); cursor: pointer;
  color: var(--text-secondary); font-size: var(--text-base); flex-shrink: 0;
  -webkit-app-region: no-drag;
}
.tl-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
</style>
