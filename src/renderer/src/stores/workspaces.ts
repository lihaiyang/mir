import { defineStore } from 'pinia'
import { ref } from 'vue'
import { toPlainObject } from '../utils'
import { useProjectStore } from './projects'
import { useTabStore } from './tabs'
import { useWebPageStore } from './webPages'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID, BROWSER_PANEL_ORDER_KEY, type BrowserTabState } from './browser'
import { useLayoutStore } from './layout'

// A workspace is a named snapshot of the full app state: projects, pane layout,
// open tabs, web pages, browser panel and sidebar/layout sizes.
export interface WorkspaceSnapshot {
  projects: ReturnType<typeof useProjectStore>['projects']
  activeProjectId: string | null
  itemOrder: string[]
  // Optional because snapshots saved before pinning existed don't have it.
  pinnedOrder?: string[]
  paneTrees: ReturnType<typeof useTabStore>['paneTrees']
  tabGroups: ReturnType<typeof useTabStore>['tabGroups']
  focusedGroupId: ReturnType<typeof useTabStore>['focusedGroupId']
  webPages: ReturnType<typeof useWebPageStore>['webPages']
  selectedWebPageId: string | null
  browserProjects: ReturnType<typeof useBrowserStore>['projects']
  browserActiveProjectId: string | null
  browserPanelActive: boolean
  layout: {
    leftWidth: number
    rightWidth: number
    leftCollapsed: boolean
    rightCollapsed: boolean
    rightActivePanel: string
    rightFileTreeExpanded: Record<string, Record<string, boolean>>
  }
}

export interface Workspace {
  name: string
  snapshot: WorkspaceSnapshot
  updatedAt: number
}

export const useWorkspaceStore = defineStore('workspaces', () => {
  const workspaces = ref<Record<string, Workspace>>({})
  const activeName = ref<string | null>(null)

  async function load() {
    const stored = await window.electronAPI.storeGet('workspaces')
    if (stored && typeof stored === 'object') {
      workspaces.value = stored as Record<string, Workspace>
    }
    const an = await window.electronAPI.storeGet('activeWorkspaceName')
    if (typeof an === 'string') activeName.value = an
  }

  async function persist() {
    await window.electronAPI.storeSet('workspaces', toPlainObject(workspaces.value))
    await window.electronAPI.storeSet('activeWorkspaceName', activeName.value)
  }

  function capture(): WorkspaceSnapshot {
    const projectStore = useProjectStore()
    const tabStore = useTabStore()
    const webPageStore = useWebPageStore()
    const browserStore = useBrowserStore()
    const layout = useLayoutStore()
    return {
      projects: toPlainObject(projectStore.projects),
      activeProjectId: projectStore.activeProjectId,
      itemOrder: toPlainObject(projectStore.itemOrder),
      pinnedOrder: toPlainObject(projectStore.pinnedOrder),
      paneTrees: toPlainObject(tabStore.paneTrees),
      tabGroups: toPlainObject(tabStore.tabGroups),
      focusedGroupId: toPlainObject(tabStore.focusedGroupId),
      webPages: toPlainObject(webPageStore.webPages),
      selectedWebPageId: webPageStore.selectedWebPageId,
      browserProjects: toPlainObject(browserStore.projects),
      browserActiveProjectId: browserStore.activeProjectId,
      browserPanelActive: browserStore.active,
      layout: {
        leftWidth: layout.leftWidth,
        rightWidth: layout.rightWidth,
        leftCollapsed: layout.leftCollapsed,
        rightCollapsed: layout.rightCollapsed,
        rightActivePanel: layout.rightActivePanel,
        rightFileTreeExpanded: toPlainObject(layout.rightFileTreeExpanded)
      }
    }
  }

  async function apply(s: WorkspaceSnapshot) {
    const projectStore = useProjectStore()
    const tabStore = useTabStore()
    const webPageStore = useWebPageStore()
    const browserStore = useBrowserStore()
    const layout = useLayoutStore()

    projectStore.projects = s.projects
    projectStore.activeProjectId = s.activeProjectId
    projectStore.itemOrder = s.itemOrder
    projectStore.pinnedOrder = Array.isArray(s.pinnedOrder) ? [...s.pinnedOrder] : []
    // pinnedPlugins 是统一顺序（pinnedOrder）的插件切片，恢复快照后必须同步回写
    projectStore.syncPinnedPluginsFromOrder()
    // The browser panel is a sortable row but must always keep an order slot.
    // Snapshots taken before it became sortable have no pin state for it, so
    // fall back to the old behavior: pinned at the top.
    if (!projectStore.itemOrder.includes(BROWSER_PANEL_ORDER_KEY)) {
      projectStore.itemOrder.unshift(BROWSER_PANEL_ORDER_KEY)
    }
    if (!Array.isArray(s.pinnedOrder) && !projectStore.pinnedOrder.includes(BROWSER_PANEL_ORDER_KEY)) {
      projectStore.pinnedOrder.unshift(BROWSER_PANEL_ORDER_KEY)
    }
    await projectStore.persist()
    await projectStore.persistOrder()
    await projectStore.persistPinned()
    await projectStore.persistPinnedPlugins()

    tabStore.paneTrees = s.paneTrees
    tabStore.tabGroups = s.tabGroups
    tabStore.focusedGroupId = s.focusedGroupId
    await tabStore.doPersist()
    // 老存档里的标签可能根本没有 tabNo（或 flag 已失效）：每次恢复都跑一遍
    // 幂等 backfill，保证恢复出来的标签一定拿到编号（M1）。
    await tabStore.backfillTabNumbers()

    webPageStore.webPages = s.webPages
    webPageStore.selectedWebPageId = s.selectedWebPageId
    await webPageStore.persist()

    // Browser projects (new format). Fall back to the legacy single-panel
    // snapshot so old workspaces still apply correctly.
    const legacyBrowserTabs = (s as unknown as Record<string, unknown>).browserTabs
    if (Array.isArray(s.browserProjects) && s.browserProjects.length > 0) {
      browserStore.projects = s.browserProjects
      browserStore.ensurePinned()
    } else {
      browserStore.projects = []
      const pinned = browserStore.ensurePinned()
      if (Array.isArray(legacyBrowserTabs)) {
        pinned.tabs = legacyBrowserTabs as BrowserTabState[]
        const legacyActiveTabId = (s as unknown as Record<string, unknown>).browserActiveTabId
        pinned.activeTabId = typeof legacyActiveTabId === 'string'
          ? legacyActiveTabId
          : pinned.tabs[0]?.id ?? null
      }
    }
    browserStore.activeProjectId = typeof s.browserActiveProjectId === 'string'
      ? s.browserActiveProjectId
      : (s.browserPanelActive ? PINNED_BROWSER_PROJECT_ID : null)
    browserStore.active = browserStore.activeProjectId !== null
    await browserStore.persist()

    layout.leftWidth = s.layout.leftWidth
    layout.rightWidth = s.layout.rightWidth
    layout.leftCollapsed = s.layout.leftCollapsed
    layout.rightCollapsed = s.layout.rightCollapsed
    layout.rightActivePanel = s.layout.rightActivePanel
    layout.rightFileTreeExpanded = s.layout.rightFileTreeExpanded
    await layout.doPersist()
  }

  async function saveAs(name: string) {
    workspaces.value[name] = { name, snapshot: capture(), updatedAt: Date.now() }
    activeName.value = name
    await persist()
  }

  async function switchTo(name: string) {
    const target = workspaces.value[name]
    if (!target) return
    // Switching to the already-active workspace just saves current state into it.
    if (name === activeName.value) {
      await updateActive()
      return
    }
    // Save the current state back into the workspace we're leaving (if any).
    if (activeName.value && workspaces.value[activeName.value]) {
      workspaces.value[activeName.value] = {
        ...workspaces.value[activeName.value],
        snapshot: capture(),
        updatedAt: Date.now()
      }
    }
    await apply(target.snapshot)
    activeName.value = name
    await persist()
  }

  // Persist the current state into the active workspace without switching.
  async function updateActive() {
    if (activeName.value && workspaces.value[activeName.value]) {
      workspaces.value[activeName.value] = {
        ...workspaces.value[activeName.value],
        snapshot: capture(),
        updatedAt: Date.now()
      }
      await persist()
    }
  }

  async function remove(name: string) {
    delete workspaces.value[name]
    if (activeName.value === name) activeName.value = null
    await persist()
  }

  async function rename(oldName: string, newName: string) {
    const n = newName.trim()
    if (!n || n === oldName || !workspaces.value[oldName] || workspaces.value[n]) return
    workspaces.value[n] = { ...workspaces.value[oldName], name: n }
    delete workspaces.value[oldName]
    if (activeName.value === oldName) activeName.value = n
    await persist()
  }

  return {
    workspaces, activeName,
    load, persist, capture, apply, saveAs, switchTo, updateActive, remove, rename
  }
})
