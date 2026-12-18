<template>
  <div class="center-pane-inner" ref="containerRef">
    <!-- PaneGroups for ALL projects (always in DOM to keep Teleport targets alive;
         hidden via visibility/z-index instead of display:none so project <webview>s keep compositor state) -->
    <PaneGroup
      v-for="r in allRegions"
      :key="r.groupId"
      :project-id="r.projectId"
      :group-id="r.groupId"
      :focused="isProjectPaneVisible(r.projectId) && tabStore.getFocusedGroupId(r.projectId) === r.groupId"
      :class="['project-pane-layer', isProjectPaneVisible(r.projectId) ? 'project-pane-active' : 'project-pane-hidden']"
      :style="regionStyle(r)"
    />
    <div
      v-for="s in allSplitters"
      :key="s.nodeId"
      class="splitter"
      :class="[s.direction === 'horizontal' ? 'splitter-h' : 'splitter-v', { dragging: draggingNodeId === s.nodeId }]"
      :style="splitterStyle(s)"
      @mousedown="startResize(s, $event)"
      @dblclick="resetSplit(s.nodeId)"
      v-show="isProjectPaneVisible(s.projectId)"
    />

    <!-- Non-browser tabs across all projects.
         Only mount a Teleport once its target PaneGroup (#pane-content-<groupId>)
         is rendered in allRegions; `defer` provides an additional safety net so
         Teleport resolves targets after the current render flush. -->
    <template v-for="tab in readyTeleportTabs" :key="tab.id">
      <Teleport :to="`#pane-content-${tabToGroup[tab.id]}`" defer>
        <component
          :is="getTabType(tab.type)?.component"
          :tab="tab"
          v-show="isTabVisibleInGroup(tab)"
        />
      </Teleport>
    </template>

    <!-- Standalone browser: one webview per mounted page, hidden ones keep compositor state -->
    <div class="standalone-browser">
      <template v-for="(tab, wpId) in mountedStandaloneTabs" :key="wpId">
        <div
          class="standalone-browser-slot"
          :class="{ 'standalone-hidden': !isStandaloneWebPageVisible(wpId) }"
        >
          <BrowserTab :tab="tab" />
        </div>
      </template>
    </div>

    <!-- Browser projects (pinned panel + user-created browser projects).
         Each panel is mounted lazily on first activation and then kept alive
         (hidden via visibility) so its webviews survive switching away and back.
         A standalone web page also hides the panel, but only while the panel is
         not itself the active surface (`!browserStore.active`): hiding it in
         that state too would leave the center pane with no visible surface at
         all (empty background). -->
    <template v-for="bp in mountedBrowserProjects" :key="bp.id">
      <div
        class="browser-panel-host"
        :class="{ 'browser-panel-hidden': !isBrowserPanelVisible(bp.id) }"
      >
        <BrowserPanel :project-id="bp.id" />
      </div>
    </template>

    <!-- Remote session panel (independent left-pane project view) -->
    <div
      v-if="remoteStore.mounted"
      v-show="isRemoteVisible"
      class="browser-panel-host"
      :class="{ 'browser-panel-hidden': !isRemoteVisible }"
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
        <!-- 「请先从左栏添加项目」的引导位：直接渲染，不经过 toast 开关。
             详见 composables/useNoProjectHint.ts。 -->
        <div
          v-if="noProjectHintVisible"
          class="welcome-guidance"
          role="status"
          aria-live="polite"
          data-testid="no-project-hint"
        >
          <Icon name="info" :size="14" />
          <span class="welcome-guidance-text">{{ $t('centerPane.noProjectHint') }}</span>
          <button class="welcome-guidance-close" type="button" @click="dismissNoProjectHint">
            <Icon name="x" :size="12" />
          </button>
        </div>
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
            <span>Mirai</span>
          </button>
          <button class="btn-secondary welcome-btn" @click="openFolder">{{ $t('titlebar.addProject') }}</button>
        </div>
      </div>

      <EmptyPaneHint
        v-else-if="!paneTree"
        :project-id="activeProject.id"
        offset-titlebar
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, provide } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useWebPageStore, standaloneNavBus } from '../../stores/webPages'
import { useBrowserStore } from '../../stores/browser'
import { useRemoteStore } from '../../stores/remote'
import { useSettingsStore } from '../../stores/settings'
import { useTabStore, type TreeNode } from '../../stores/tabs'
import { matchesShortcut } from '../../utils'
import { startDragShield, endDragShield } from '../../utils/dragShield'
import {
  getTabType,
  getActiveGlobalViewId,
  getMountedGlobalViews,
  getAllGlobalViews,
  prewarmGlobalView,
  isGlobalViewMounted,
  setActiveGlobalViewId
} from '../../plugins/registries'
import { activateView } from '../../utils/viewNavigation'
import { WEBVIEW_VISIBILITY_EPOCH } from '../../utils/webviewThrottle'
import { setNoProjectHintSurface, useNoProjectHint } from '../../composables/useNoProjectHint'
import PaneGroup from './PaneGroup.vue'
import EmptyPaneHint from './EmptyPaneHint.vue'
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

const activeGlobalViewId = computed(() => getActiveGlobalViewId())
const mountedGlobalViews = computed(() => getMountedGlobalViews())

// 「请先从左栏添加一个项目」的引导：CenterPane 只负责渲染，是否显示由 App 决定。
const { noProjectHintVisible, dismissNoProjectHint } = useNoProjectHint()

function openMirAssistant(): void {
  activateView({ kind: 'mir' }, { userInitiated: true })
}

// Pre-mount all browser panels and standalone web pages on startup so their
// <webview> guests load immediately (enabling background notifications / badges
// and instant switching), and keep them alive across switches via visibility.
const mountedBrowserProjects = computed(() => browserStore.projects)

// Collect all non-browser tabs across ALL projects so they stay mounted
// (hidden via v-show) when switching between projects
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
const isRemoteVisible = computed(
  () => remoteStore.active && !activeGlobalViewId.value && !browserStore.active && !selectedWebPage.value && !activeProject.value
)

// 欢迎页是这条引导唯一的内联落点；它是否在场直接决定 App 走内联提示还是兜底 toast。
// 必须与模板里 welcome-screen 的 v-if / v-else-if 条件保持一致。
const welcomeScreenVisible = computed(
  () =>
    !browserStore.active &&
    !selectedWebPage.value &&
    !remoteStore.active &&
    !activeGlobalViewId.value &&
    !activeProject.value
)

watch(
  welcomeScreenVisible,
  (visible) => setNoProjectHintSurface(visible),
  { immediate: true }
)

function isProjectPaneVisible(projectId: string): boolean {
  return (
    projectId === activeProject.value?.id &&
    !browserStore.active &&
    !selectedWebPage.value &&
    !remoteStore.active &&
    !activeGlobalViewId.value
  )
}

/** 浏览器面板（含内置面板与用户自建的浏览器项目）当前是否显示在中心区 */
function isBrowserPanelVisible(projectId: string): boolean {
  return (
    browserStore.activeProjectId === projectId &&
    !(selectedWebPage.value && !browserStore.active) &&
    !activeGlobalViewId.value &&
    !remoteStore.active
  )
}

function isStandaloneWebPageVisible(wpId: string): boolean {
  return (
    wpId === selectedWebPage.value?.id &&
    !browserStore.active &&
    !remoteStore.active &&
    !activeGlobalViewId.value
  )
}

// Keep a BrowserTab per web page so switching doesn't reload the webview.
// Active web page mounts immediately; background web pages are staggered via a
// lightweight prewarm scheduler to avoid startup guest-process storms.
const STANDALONE_PREWARM_INITIAL_DELAY_MS = 1200
const STANDALONE_PREWARM_INTERVAL_MS = 400
const STANDALONE_PREWARM_MAX = 8

const standaloneTabCache = ref<Record<string, {
  id: string; projectId: string; type: 'browser'; title: string; browserUrl: string
}>>({})
const mountedStandaloneIds = ref<Set<string>>(new Set())

function mountStandalonePage(wpId: string) {
  if (!standaloneTabCache.value[wpId]) return
  if (mountedStandaloneIds.value.has(wpId)) return
  const next = new Set(mountedStandaloneIds.value)
  next.add(wpId)
  mountedStandaloneIds.value = next
}

const mountedStandaloneTabs = computed(() => {
  const result: Record<string, {
    id: string; projectId: string; type: 'browser'; title: string; browserUrl: string
  }> = {}
  for (const wpId of mountedStandaloneIds.value) {
    const tab = standaloneTabCache.value[wpId]
    if (tab) result[wpId] = tab
  }
  return result
})

/**
 * 中心区可见性签名（webview 节流上报的重算触发器）。
 *
 * 模板里每个 host 容器是否可见（`:class` 上的 browser-panel-hidden / standalone-hidden /
 * project-pane-hidden、分屏组里的 browser-pane-hidden）全部由本文件决定，所以本文件也是
 * 唯一能回答「哪些状态可能改变 webview 的 DOM 可见性」的地方：把它们汇成一个签名，
 * 通过 provide 下发给各 webview 宿主组件（它们只负责用 checkVisibility() 重新量一遍 DOM，
 * 不再重算一遍这些条件）。新增／改动中心区可见性条件时，必须同步改这里。
 */
const webviewVisibilityEpoch = computed(() => {
  const parts: string[] = []
  for (const bp of browserStore.projects) {
    parts.push(`b:${bp.id}:${bp.activeTabId ?? ''}:${isBrowserPanelVisible(bp.id) ? 1 : 0}`)
  }
  for (const wpId of mountedStandaloneIds.value) {
    parts.push(`s:${wpId}:${isStandaloneWebPageVisible(wpId) ? 1 : 0}`)
  }
  for (const p of projectStore.projects) {
    parts.push(`p:${p.id}:${isProjectPaneVisible(p.id) ? 1 : 0}`)
  }
  for (const [pid, groups] of Object.entries(tabStore.tabGroups)) {
    if (!groups) continue
    for (const g of Object.values(groups)) {
      parts.push(`g:${pid}:${g.id}:${g.activeTabId ?? ''}`)
    }
  }
  return parts.join('|')
})
provide(WEBVIEW_VISIBILITY_EPOCH, webviewVisibilityEpoch)

let standalonePrewarmTimer: ReturnType<typeof setTimeout> | null = null
let standalonePrewarmStarted = false

function clearStandalonePrewarmTimer() {
  if (standalonePrewarmTimer) {
    clearTimeout(standalonePrewarmTimer)
    standalonePrewarmTimer = null
  }
}

function scheduleStandalonePrewarm(delayMs: number) {
  if (standalonePrewarmTimer) return
  standalonePrewarmTimer = setTimeout(() => {
    standalonePrewarmTimer = null
    standalonePrewarmStarted = true
    const candidates = webPageStore.webPages.slice(0, STANDALONE_PREWARM_MAX)
    const nextWp = candidates.find(wp => !mountedStandaloneIds.value.has(wp.id))
    if (!nextWp) return
    mountStandalonePage(nextWp.id)
    const hasMore = candidates.some(wp => !mountedStandaloneIds.value.has(wp.id))
    if (hasMore) {
      scheduleStandalonePrewarm(STANDALONE_PREWARM_INTERVAL_MS)
    }
  }, delayMs)
}

/**
 * 独立网页列表的浅层特征串（id + url + title）。
 * 原先对该数组做 `deep: true` 监听：任何网页对象的任意字段变化（lastObservedTitle /
 * unreadCount / hasNotification 等高频字段）都会触发整段回调。此处只监听回调真正读到的三个
 * 字段，触发语义等价，避免无意义的深层遍历与重复回调。
 */
const webPagesSignature = computed(() =>
  JSON.stringify(webPageStore.webPages.map(wp => [wp.id, wp.url, wp.title]))
)

watch(webPagesSignature, () => {
  const pages = webPageStore.webPages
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

  // Prune removed web pages from mountedStandaloneIds
  let pruned = false
  const nextMounted = new Set<string>()
  for (const id of mountedStandaloneIds.value) {
    if (alive.has(id)) nextMounted.add(id)
    else pruned = true
  }
  if (pruned) mountedStandaloneIds.value = nextMounted

  // Ensure currently selected web page is mounted immediately
  if (selectedWebPage.value && alive.has(selectedWebPage.value.id)) {
    mountStandalonePage(selectedWebPage.value.id)
  }

  // Trigger staggered prewarm for remaining pages (up to cap)
  const candidates = pages.slice(0, STANDALONE_PREWARM_MAX)
  if (candidates.some(wp => !mountedStandaloneIds.value.has(wp.id))) {
    scheduleStandalonePrewarm(
      standalonePrewarmStarted ? STANDALONE_PREWARM_INTERVAL_MS : STANDALONE_PREWARM_INITIAL_DELAY_MS
    )
  }
}, { immediate: true })

watch(selectedWebPage, (wp) => {
  if (wp) {
    // Immediate cut-in mount when user clicks an un-prewarmed web page
    mountStandalonePage(wp.id)
    // Only seed url for TitleBar before BrowserTab syncs its live state;
    // do NOT clobber standaloneNavBus.isLoading here (BrowserTab owns it).
    if (!standaloneNavBus.url) {
      standaloneNavBus.url = wp.url
    }
  }
}, { immediate: true })

// Staggered background prewarm for global plugin views (e.g. mir-mail, mir-cloud-dev)
const GLOBAL_VIEW_PREWARM_INITIAL_DELAY_MS = 1500
const GLOBAL_VIEW_PREWARM_INTERVAL_MS = 500
let globalViewPrewarmTimer: ReturnType<typeof setTimeout> | null = null
let globalViewPrewarmStarted = false

function clearGlobalViewPrewarmTimer() {
  if (globalViewPrewarmTimer) {
    clearTimeout(globalViewPrewarmTimer)
    globalViewPrewarmTimer = null
  }
}

function scheduleGlobalViewPrewarm(delayMs: number) {
  if (globalViewPrewarmTimer) return
  globalViewPrewarmTimer = setTimeout(() => {
    globalViewPrewarmTimer = null
    globalViewPrewarmStarted = true
    const candidates = getAllGlobalViews().filter(v => v.prewarm !== false)
    const nextView = candidates.find(v => !isGlobalViewMounted(v.id))
    if (!nextView) return
    prewarmGlobalView(nextView.id)
    const hasMore = candidates.some(v => !isGlobalViewMounted(v.id))
    if (hasMore) {
      scheduleGlobalViewPrewarm(GLOBAL_VIEW_PREWARM_INTERVAL_MS)
    }
  }, delayMs)
}

watch(
  () => getAllGlobalViews().map(v => `${v.id}:${v.prewarm !== false ? 1 : 0}`).join(','),
  () => {
    const candidates = getAllGlobalViews().filter(v => v.prewarm !== false)
    if (candidates.some(v => !isGlobalViewMounted(v.id))) {
      scheduleGlobalViewPrewarm(
        globalViewPrewarmStarted ? GLOBAL_VIEW_PREWARM_INTERVAL_MS : GLOBAL_VIEW_PREWARM_INITIAL_DELAY_MS
      )
    }
  },
  { immediate: true }
)

const paneTree = computed(() => {
  if (!activeProject.value) return null
  return tabStore.getPaneTree(activeProject.value.id)
})

const containerRef = ref<HTMLElement | null>(null)
const containerW = ref(0)
const containerH = ref(0)
let resizeObserver: ResizeObserver | null = null

function updateContainerSize(width: number, height: number) {
  // Ignore degenerate 0×0 dimensions (e.g. minimized/hidden window) so existing
  // PaneGroup targets and teleported tabs are never torn down.
  if (width <= 0 || height <= 0) return
  containerW.value = width
  containerH.value = height
}

onMounted(() => {
  if (containerRef.value) {
    const rect = containerRef.value.getBoundingClientRect()
    updateContainerSize(rect.width, rect.height)
    resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        updateContainerSize(entry.contentRect.width, entry.contentRect.height)
      }
    })
    resizeObserver.observe(containerRef.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  setNoProjectHintSurface(false)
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

const renderedGroupIds = computed(() => new Set(allRegions.value.map(r => r.groupId)))

const readyTeleportTabs = computed(() =>
  allTeleportTabs.value.filter(tab => {
    const gid = tabToGroup.value[tab.id]
    return Boolean(gid && renderedGroupIds.value.has(gid))
  })
)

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
  // 用户快捷键切换标签 → 视为用户触碰（Mirai 自建网页标签将永久交还手动管理）
  if (tabs[next]) tabStore.setActiveTab(pid, tabs[next].id, { userInitiated: true })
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
  clearStandalonePrewarmTimer()
  clearGlobalViewPrewarmTimer()
})

async function openFolder() {
  const path = await window.electronAPI.openFolder()
  if (path) {
    const proj = await projectStore.addProject(path)
    activateView({ kind: 'project', id: proj.id }, { userInitiated: true })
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

.welcome-screen {
  position: absolute;
  inset: 0;
  z-index: 1;
  background: var(--bg-primary);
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
  box-shadow: var(--shadow-1);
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
.welcome-guidance {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 420px;
  margin-top: 4px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--warning-border, var(--border-color));
  background: var(--warning-bg, var(--bg-secondary));
  color: var(--warning-text, var(--text-primary));
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  text-align: left;
}
.welcome-guidance-text { flex: 1; min-width: 0; }
.welcome-guidance-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
}
.welcome-guidance-close:hover { opacity: 1; background: var(--bg-tertiary); }

/* Project PaneGroup stacking: visibility-hidden (not display:none) so project
   <webview> tabs keep compositor frames and non-zero bounds across switches. */
.project-pane-layer.project-pane-active {
  visibility: visible;
  pointer-events: auto;
  z-index: 3;
}
.project-pane-layer.project-pane-hidden {
  visibility: hidden;
  pointer-events: none;
  z-index: 0;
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
  visibility: visible;
  pointer-events: auto;
  z-index: 3;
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
  z-index: 0;
}
/* Each web page gets its own absolutely-positioned slot */
.standalone-browser-slot {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  visibility: visible;
  pointer-events: auto;
  z-index: 3;
  /* Opaque backstop: while a guest navigates (refresh/new document) Electron's
     guest surface is briefly empty, and the slot used to have no background, so
     whatever composited underneath (the hidden browser panel's guest) showed
     through as a "wrong page" flash. Nothing that could change webview layout
     is added here — only paint properties. `isolation` keeps this a private
     stacking context so the backstop can never escape over the app chrome. */
  background: var(--bg-primary);
  isolation: isolate;
}
/* visibility:hidden instead of display:none — preserves webview compositor state */
.standalone-hidden {
  visibility: hidden;
  pointer-events: none;
  z-index: 0;
}

.splitter {
  background: transparent;
  z-index: 10;
  transition: background var(--transition-fast) ease;
}
.splitter:hover,
.splitter.dragging {
  background: color-mix(in srgb, var(--accent) 32%, transparent);
}
.splitter-h { cursor: col-resize; }
.splitter-v { cursor: row-resize; }
</style>