<template>
  <div class="center-pane-inner" ref="containerRef">
    <!-- PaneGroups for ALL projects (always in DOM to keep Teleport targets alive) -->
    <PaneGroup
      v-for="r in allRegions"
      :key="r.groupId"
      :project-id="r.projectId"
      :group-id="r.groupId"
      :focused="r.projectId === activeProject?.id && tabStore.getFocusedGroupId(r.projectId) === r.groupId"
      :style="regionStyle(r)"
      v-show="r.projectId === activeProject?.id"
    />
    <div
      v-for="s in allSplitters"
      :key="s.nodeId"
      class="splitter"
      :class="[s.direction === 'horizontal' ? 'splitter-h' : 'splitter-v', { dragging: draggingNodeId === s.nodeId }]"
      :style="splitterStyle(s)"
      @mousedown="startResize(s, $event)"
      @dblclick="resetSplit(s.nodeId)"
      v-show="s.projectId === activeProject?.id"
    />

    <!-- KeepAlive: all non-browser tabs across all projects -->
    <KeepAlive>
      <template v-for="tab in allTeleportTabs" :key="tab.id">
        <Teleport :to="`#pane-content-${tabToGroup[tab.id]}`" :disabled="!tabToGroup[tab.id]">
          <component
            :is="getTabType(tab.type)?.component"
            :tab="tab"
            v-show="isTabVisibleInGroup(tab)"
          />
        </Teleport>
      </template>
    </KeepAlive>

    <!-- Standalone browser: one webview per page, hidden ones keep compositor state -->
    <div class="standalone-browser">
      <template v-for="(tab, wpId) in standaloneTabCache" :key="wpId">
        <div
          class="standalone-browser-slot"
          :class="{ 'standalone-hidden': wpId !== selectedWebPage?.id }"
        >
          <BrowserTab :tab="tab" />
        </div>
      </template>
    </div>

    <!-- Browser projects (pinned panel + user-created browser projects).
         Each panel is mounted lazily on first activation and then kept alive
         (hidden via visibility) so its webviews survive switching away and back. -->
    <template v-for="bp in mountedBrowserProjects" :key="bp.id">
      <div
        class="browser-panel-host"
        :class="{ 'browser-panel-hidden': browserStore.activeProjectId !== bp.id }"
      >
        <BrowserPanel :project-id="bp.id" />
      </div>
    </template>

    <!-- Remote session panel (independent left-pane project view) -->
    <div
      v-if="remoteStore.mounted"
      class="browser-panel-host"
      :class="{ 'browser-panel-hidden': !remoteStore.active || !!activeGlobalViewId }"
    >
      <RemotePanel />
    </div>

    <!-- Global plugin views (mounted lazily on first open and kept alive via visibility) -->
    <template v-for="gv in mountedGlobalViews" :key="gv.id">
      <div
        class="browser-panel-host"
        :class="{ 'browser-panel-hidden': activeGlobalViewId !== gv.id }"
      >
        <component :is="gv.component" />
      </div>
    </template>

    <!-- Project view: shown when no web page / browser / remote / global plugin view is selected -->
    <template v-if="!browserStore.active && !selectedWebPage && !remoteStore.active && !activeGlobalViewId">
      <div v-if="!activeProject" class="welcome-screen">
        <div class="welcome-logo"><Icon name="layout" :size="44" /></div>
        <h2 class="welcome-title">{{ $t('centerPane.welcome') }}</h2>
        <p class="welcome-hint">{{ $t('centerPane.welcomeHint') }}</p>
        <div class="welcome-shortcuts">
          <div class="welcome-sc-title">{{ $t('centerPane.shortcuts') }}</div>
          <div class="welcome-sc-grid">
            <div class="welcome-sc-item">
              <Icon name="terminal" :size="14" />
              <span>{{ $t('centerPane.scNewTerminal') }}</span>
              <span class="kbd">⌘T</span>
            </div>
            <div class="welcome-sc-item">
              <Icon name="file" :size="14" />
              <span>{{ $t('centerPane.scQuickOpen') }}</span>
              <span class="kbd">⌘P</span>
            </div>
            <div class="welcome-sc-item">
              <Icon name="columns" :size="14" />
              <span>{{ $t('centerPane.scSplit') }}</span>
              <span class="kbd">⌘\</span>
            </div>
            <div class="welcome-sc-item">
              <Icon name="command" :size="14" />
              <span>{{ $t('centerPane.scCommand') }}</span>
              <span class="kbd">⌘⇧P</span>
            </div>
          </div>
        </div>
        <div class="welcome-actions">
          <button class="btn-primary welcome-btn" @click="openMirAssistant">
            <Icon name="robot" :size="14" />
            <span>Mir 助理</span>
          </button>
          <button class="btn-secondary welcome-btn" @click="openFolder">{{ $t('titlebar.addProject') }}</button>
        </div>
      </div>

      <div v-else-if="!paneTree" class="no-tabs-hint">
        <div class="empty-icon"><Icon name="terminal" :size="28" /></div>
        <p>{{ $t('centerPane.noTabs') }}</p>
        <div class="no-tabs-actions">
          <button class="btn-primary" @click="createTab('terminal')" :aria-label="$t('centerPane.newTab')"><Icon name="plus" :size="13" /> {{ $t('centerPane.newTab') }}</button>
          <button class="btn-secondary" @click="createAgentSession" :aria-label="$t('tab.newAgentSession')"><Icon name="robot" :size="13" /> {{ $t('tab.newAgentSession') }}</button>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useWebPageStore, standaloneNavBus } from '../../stores/webPages'
import { useBrowserStore } from '../../stores/browser'
import { useRemoteStore } from '../../stores/remote'
import { useSettingsStore } from '../../stores/settings'
import { useTabStore, type TabType, type TreeNode } from '../../stores/tabs'
import { useAcpStore } from '../../stores/acp'
import { openSettings } from '../../composables/useGlobalActions'
import { matchesShortcut } from '../../utils'
import { startDragShield, endDragShield } from '../../utils/dragShield'
import { getTabType, getActiveGlobalViewId, getMountedGlobalViews, setActiveGlobalViewId } from '../../plugins/registries'
import PaneGroup from './PaneGroup.vue'
import BrowserTab from './BrowserTab.vue'
import BrowserPanel from './BrowserPanel.vue'
import RemotePanel from './RemotePanel.vue'
import Icon from '../ui/Icon.vue'

const { t } = useI18n()
const projectStore = useProjectStore()
const webPageStore = useWebPageStore()
const browserStore = useBrowserStore()
const remoteStore = useRemoteStore()
const settingsStore = useSettingsStore()
const tabStore = useTabStore()
const acpStore = useAcpStore()

const activeGlobalViewId = computed(() => getActiveGlobalViewId())
const mountedGlobalViews = computed(() => getMountedGlobalViews())

function openMirAssistant(): void {
  setActiveGlobalViewId(null)
  browserStore.deactivate()
  webPageStore.selectWebPage(null)
  projectStore.setActiveProject(null)
  remoteStore.activate()
}

// Pre-mount all browser panels and standalone web pages on startup so their
// <webview> guests load immediately (enabling background notifications / badges
// and instant switching), and keep them alive across switches via visibility.
const mountedBrowserProjects = computed(() => browserStore.projects)

// Collect all non-browser tabs across ALL projects, so KeepAlive never evicts them
// when switching between projects
const allTeleportTabs = computed(() => {
  const tabs: import('../../stores/tabs').Tab[] = []
  for (const p of projectStore.projects) {
    tabs.push(...tabStore.getAllTabs(p.id).filter(t => t.type !== 'browser'))
  }
  return tabs
})

// Map tabId → groupId across all projects
const tabToGroup = computed(() => {
  const map: Record<string, string> = {}
  for (const p of projectStore.projects) {
    const groups = tabStore.tabGroups[p.id]
    if (!groups) continue
    for (const [gid, g] of Object.entries(groups)) {
      for (const t of g.tabs) {
        map[t.id] = gid
      }
    }
  }
  return map
})

function isTabVisibleInGroup(tab: import('../../stores/tabs').Tab): boolean {
  if (!activeProject.value) return false
  // Only show tabs belonging to the active project
  if (tab.projectId !== activeProject.value.id) return false
  const gid = tabToGroup.value[tab.id]
  if (!gid) return false
  return tabStore.getGroupActiveTabId(tab.projectId, gid) === tab.id
}

const activeProject = computed(() => projectStore.activeProject)
const selectedWebPage = computed(() => {
  if (!webPageStore.selectedWebPageId) return null
  return webPageStore.webPages.find(w => w.id === webPageStore.selectedWebPageId) ?? null
})

// Keep a BrowserTab per web page so switching doesn't reload the webview, and
// pre-populate for all configured web pages on startup so they load right away.
const standaloneTabCache = ref<Record<string, {
  id: string; projectId: string; type: 'browser'; title: string; browserUrl: string
}>>({})

watch(() => webPageStore.webPages, (pages) => {
  let changed = false
  const next = { ...standaloneTabCache.value }
  const alive = new Set<string>()
  for (const wp of pages) {
    alive.add(wp.id)
    if (!next[wp.id]) {
      next[wp.id] = {
        id: `standalone-browser-${wp.id}`,
        projectId: '',
        type: 'browser',
        title: wp.title,
        browserUrl: wp.url
      }
      changed = true
    } else if (next[wp.id].browserUrl !== wp.url || next[wp.id].title !== wp.title) {
      next[wp.id] = {
        ...next[wp.id],
        title: wp.title,
        browserUrl: wp.url
      }
      changed = true
    }
  }
  for (const k of Object.keys(next)) {
    if (!alive.has(k)) {
      delete next[k]
      changed = true
    }
  }
  if (changed) standaloneTabCache.value = next
}, { immediate: true, deep: true })

watch(selectedWebPage, (wp) => {
  // Sync navBus when switching to an already-cached page so TitleBar updates
  if (wp) {
    standaloneNavBus.url = wp.url
    standaloneNavBus.isLoading = false
  }
})

const paneTree = computed(() => {
  if (!activeProject.value) return null
  return tabStore.getPaneTree(activeProject.value.id)
})

const containerRef = ref<HTMLElement | null>(null)
const containerW = ref(0)
const containerH = ref(0)
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  if (containerRef.value) {
    resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        containerW.value = entry.contentRect.width
        containerH.value = entry.contentRect.height
      }
    })
    resizeObserver.observe(containerRef.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
})

// --- Flat layout computation (all projects) ---

interface Region {
  groupId: string
  projectId: string
  x: number; y: number; width: number; height: number
}

interface SplitterInfo {
  nodeId: string
  projectId: string
  x: number; y: number; width: number; height: number
  direction: 'horizontal' | 'vertical'
}

const SPLITTER_SIZE = 4

function computeLayout(tree: TreeNode | null, w: number, h: number): { regions: Region[]; splitters: SplitterInfo[] } {
  if (!tree || w <= 0 || h <= 0) return { regions: [], splitters: [] }

  const regions: Region[] = []
  const splitters: SplitterInfo[] = []

  function walk(node: TreeNode, bounds: { x: number; y: number; width: number; height: number }) {
    if (node.type === 'leaf') {
      regions.push({ groupId: node.groupId, projectId: '', ...bounds })
      return
    }

    const [s0, s1] = node.sizes

    if (node.type === 'horizontal') {
      const w0 = Math.max(0, bounds.width * s0 - SPLITTER_SIZE / 2)
      const splitX = bounds.x + bounds.width * s0
      const w1 = Math.max(0, bounds.width * s1 - SPLITTER_SIZE / 2)

      splitters.push({ nodeId: node.id, projectId: '', x: splitX, y: bounds.y, width: SPLITTER_SIZE, height: bounds.height, direction: 'horizontal' })

      walk(node.children[0], { x: bounds.x, y: bounds.y, width: w0, height: bounds.height })
      walk(node.children[1], { x: splitX + SPLITTER_SIZE / 2, y: bounds.y, width: w1, height: bounds.height })
    } else {
      const h0 = Math.max(0, bounds.height * s0 - SPLITTER_SIZE / 2)
      const splitY = bounds.y + bounds.height * s0
      const h1 = Math.max(0, bounds.height * s1 - SPLITTER_SIZE / 2)

      splitters.push({ nodeId: node.id, projectId: '', x: bounds.x, y: splitY, width: bounds.width, height: SPLITTER_SIZE, direction: 'vertical' })

      walk(node.children[0], { x: bounds.x, y: bounds.y, width: bounds.width, height: h0 })
      walk(node.children[1], { x: bounds.x, y: splitY + SPLITTER_SIZE / 2, width: bounds.width, height: h1 })
    }
  }

  walk(tree, { x: 0, y: 0, width: w, height: h })
  return { regions, splitters }
}

// Compute regions for ALL projects — always kept in DOM so Teleport targets survive
// project switches. Only the active project's panes are visible (v-show).
const allRegions = computed(() => {
  const result: Region[] = []
  for (const p of projectStore.projects) {
    const tree = tabStore.getPaneTree(p.id)
    if (!tree) continue
    const { regions } = computeLayout(tree, containerW.value, containerH.value)
    for (const r of regions) {
      result.push({ ...r, projectId: p.id })
    }
  }
  return result
})

const allSplitters = computed(() => {
  const result: SplitterInfo[] = []
  for (const p of projectStore.projects) {
    const tree = tabStore.getPaneTree(p.id)
    if (!tree) continue
    const { splitters } = computeLayout(tree, containerW.value, containerH.value)
    for (const s of splitters) {
      result.push({ ...s, projectId: p.id })
    }
  }
  return result
})

function regionStyle(r: Region) {
  return {
    position: 'absolute' as const,
    left: r.x + 'px',
    top: r.y + 'px',
    width: r.width + 'px',
    height: r.height + 'px'
  }
}

function splitterStyle(s: SplitterInfo) {
  return {
    position: 'absolute' as const,
    left: s.x + 'px',
    top: s.y + 'px',
    width: s.width + 'px',
    height: s.height + 'px'
  }
}

// --- Resize ---

// A pane split can run alongside a browser tab, so the same host-DOM drag
// shield guards the gesture (see utils/dragShield.ts).
let resizing: { nodeId: string; direction: 'horizontal' | 'vertical'; start: number; sizes: [number, number]; totalSize: number } | null = null
const draggingNodeId = ref<string | null>(null)

function startResize(s: SplitterInfo, e: MouseEvent) {
  if (!activeProject.value) return
  const sizes = getSplitSizes(tabStore.getPaneTree(activeProject.value.id), s.nodeId)
  if (!sizes) return

  const rect = containerRef.value?.getBoundingClientRect()
  if (!rect) return

  resizing = {
    nodeId: s.nodeId,
    direction: s.direction,
    start: s.direction === 'horizontal' ? e.clientX : e.clientY,
    sizes: [...sizes],
    totalSize: s.direction === 'horizontal' ? rect.width : rect.height
  }

  draggingNodeId.value = s.nodeId
  window.addEventListener('mousemove', onMouseMove)
  startDragShield({
    cursor: s.direction === 'horizontal' ? 'col-resize' : 'row-resize',
    onEnd: stopResize
  })
}

function getSplitSizes(tree: TreeNode | null, nodeId: string): [number, number] | null {
  if (!tree) return null
  if (tree.type === 'leaf') return null
  if (tree.id === nodeId) return [...tree.sizes]
  return getSplitSizes(tree.children[0], nodeId) || getSplitSizes(tree.children[1], nodeId)
}

function onMouseMove(e: MouseEvent) {
  if (!resizing || !activeProject.value || resizing.totalSize <= 0) return
  const delta = (resizing.direction === 'horizontal' ? e.clientX : e.clientY) - resizing.start
  const deltaPct = delta / resizing.totalSize
  const s0 = Math.max(0.1, Math.min(0.9, resizing.sizes[0] + deltaPct))
  const s1 = Math.max(0.1, Math.min(0.9, 1 - s0))
  tabStore.resizeSplit(activeProject.value.id, resizing.nodeId, [s0, s1])
}

function stopResize() {
  if (!resizing) return
  resizing = null
  draggingNodeId.value = null
  window.removeEventListener('mousemove', onMouseMove)
}

function resetSplit(nodeId: string) {
  if (!activeProject.value) return
  tabStore.resizeSplit(activeProject.value.id, nodeId, [0.5, 0.5])
}

// --- Keyboard ---

function handleKey(e: KeyboardEvent) {
  const s = settingsStore.settings.shortcuts
  const mod = e.ctrlKey || e.metaKey
  if (!activeProject.value) return
  const pid = activeProject.value.id

  if (matchesShortcut(e, s.newTab)) {
    e.preventDefault()
    tabStore.addTab(pid, 'terminal')
    return
  }
  if (matchesShortcut(e, s.closeTab)) {
    e.preventDefault()
    const fgId = tabStore.getFocusedGroupId(pid)
    if (!fgId) return
    const activeTab = tabStore.getGroupActiveTab(pid, fgId)
    if (activeTab) {
      if (activeTab.modified && !confirm(t('editor.unsavedCloseConfirm', { name: activeTab.title }))) return
      tabStore.closeTab(pid, activeTab.id)
    }
    return
  }
  if (mod && e.key === '\\') {
    e.preventDefault()
    doSplit(e.shiftKey ? 'vertical' : 'horizontal')
    return
  }
  if (matchesShortcut(e, s.nextTab)) {
    e.preventDefault()
    cycleTab(pid, 1)
    return
  }
  if (matchesShortcut(e, s.prevTab)) {
    e.preventDefault()
    cycleTab(pid, -1)
    return
  }
}

function cycleTab(pid: string, direction: 1 | -1) {
  const fgId = tabStore.getFocusedGroupId(pid)
  if (!fgId) return
  const tabs = tabStore.getGroupTabs(pid, fgId)
  const activeTabId = tabStore.getGroupActiveTabId(pid, fgId)
  const idx = tabs.findIndex(t => t.id === activeTabId)
  if (idx === -1) return
  const next = (idx + direction + tabs.length) % tabs.length
  if (tabs[next]) tabStore.setActiveTab(pid, tabs[next].id)
}

async function doSplit(direction: 'horizontal' | 'vertical') {
  const pid = activeProject.value!.id
  const fgId = tabStore.getFocusedGroupId(pid)
  if (!fgId) return
  const activeTab = tabStore.getGroupActiveTab(pid, fgId)
  if (activeTab) {
    const template = { ...activeTab }
    tabStore.splitPane(pid, direction, template)
  } else {
    tabStore.splitPane(pid, direction)
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKey)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKey)
  window.removeEventListener('mousemove', onMouseMove)
  endDragShield()
})

async function createTab(type: TabType) {
  if (!activeProject.value) return
  await tabStore.addTab(activeProject.value.id, type)
}

async function createAgentSession() {
  if (!activeProject.value) return
  try {
    const detail = await acpStore.startQuickSession(activeProject.value.path)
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

async function openFolder() {
  const path = await window.electronAPI.openFolder()
  if (path) {
    await projectStore.addProject(path)
    webPageStore.selectWebPage(null)
  }
}
</script>

<style scoped>
.center-pane-inner {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-primary);
  position: relative;
  overflow: hidden;
}

.no-tabs-hint,
.no-project-hint {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding-bottom: calc(var(--titlebar-height, 38px) + 8px);
  color: var(--text-secondary);
  gap: 12px;
}

.welcome-screen {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding-bottom: calc(var(--titlebar-height, 38px) + 8px);
  gap: 10px;
  color: var(--text-secondary);
}
.welcome-logo {
  color: var(--text-accent);
  opacity: 0.85;
  margin-bottom: 4px;
}
.welcome-title {
  font-size: calc(var(--base-font-size) * 1.3333);
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}
.welcome-hint { font-size: var(--text-sm); max-width: 340px; text-align: center; }
.welcome-shortcuts {
  margin-top: 16px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  padding: 14px 18px;
  min-width: 320px;
}
.welcome-sc-title {
  font-size: var(--text-3xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  margin-bottom: 10px;
}
.welcome-sc-grid { display: flex; flex-direction: column; gap: 6px; }
.welcome-sc-item {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: var(--text-sm);
  color: var(--text-primary);
  padding: 4px 0;
}
.welcome-sc-item .mir-icon { color: var(--text-accent); }
.welcome-sc-item span:nth-child(2) { flex: 1; }
.welcome-btn { margin-top: 14px; display: inline-flex; align-items: center; gap: 6px; }

.empty-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  margin-bottom: 4px;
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

.standalone-browser {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  pointer-events: none;
}

/* Browser panel host: visibility-hidden (not display:none) so webviews keep
   their compositor state when the user switches to a project and back. */
.browser-panel-host {
  position: absolute;
  inset: 0;
}
.welcome-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.welcome-actions .welcome-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.browser-panel-host.browser-panel-hidden {
  visibility: hidden;
  pointer-events: none;
}
/* Each web page gets its own absolutely-positioned slot */
.standalone-browser-slot {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  pointer-events: auto;
}
/* visibility:hidden instead of display:none — preserves webview compositor state */
.standalone-hidden {
  visibility: hidden;
  pointer-events: none;
}

.splitter {
  background: transparent;
  z-index: 10;
  transition: background var(--transition-fast) ease;
}
.splitter:hover,
.splitter.dragging {
  background: rgba(76, 194, 255, 0.35);
}
.splitter-h { cursor: col-resize; }
.splitter-v { cursor: row-resize; }
</style>