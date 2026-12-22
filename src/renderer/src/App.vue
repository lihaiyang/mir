<template>
  <div class="app">
    <TitleBar />

    <div class="main-layout">
      <!-- Left pane (collapses completely; toggle lives in TitleBar like Antigravity/Codex) -->
      <div v-show="!layout.leftCollapsed" class="left-pane" :style="{ width: layout.leftWidth + 'px' }">
        <LeftPane />
      </div>

      <!-- Splitter L -->
      <div v-show="!layout.leftCollapsed" class="splitter" :class="{ dragging: draggingSide === 'left' }" @mousedown="startResize('left', $event)" />

      <!-- Center pane -->
      <div class="center-pane" style="flex:1;min-width:0">
        <CenterPane v-if="startupReady" />
      </div>

      <!-- Splitter R -->
      <div v-show="!layout.rightCollapsed" class="splitter" :class="{ dragging: draggingSide === 'right' }" @mousedown="startResize('right', $event)" />

      <!-- Right pane (collapses completely; toggle lives in TitleBar) -->
      <div
        v-show="!layout.rightCollapsed"
        class="right-pane"
        :style="{ width: layout.rightWidth + 'px' }"
      >
        <RightPane />
      </div>
    </div>

    <!-- Global modals -->
     <CommandPalette v-if="showPalette" @close="showPalette = false" />
     <ContextMenuHost />
     <ImageLightbox />
     <!-- 版本更新提示不再弹右下角气泡（用户要求）；更新检查/下载/安装能力保留，
          更新状态在设置-系统/关于 与左栏版本徽标中查看。 -->
     <ToastHost>
       <NotificationToast ref="notificationToast" />
     </ToastHost>
     <QuickOpenModal v-if="showQuickOpen" @close="showQuickOpen = false" @open="openQuickOpenFile" />
     <WorkspaceModal v-if="showWorkspaces" @close="showWorkspaces = false" />
     <SettingsOverlay v-if="uiStore.overlayMode" @close="uiStore.closeOverlay()" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, provide } from 'vue'
import { matchesShortcut } from './utils'
import { startDragShield, endDragShield } from './utils/dragShield'
import { useI18n } from 'vue-i18n'
import { useLayoutStore } from './stores/layout'
import { useProjectStore } from './stores/projects'
import { useSettingsStore } from './stores/settings'
import { useTabStore } from './stores/tabs'
import { useUIStore } from './stores/ui'
import { useWebPageStore } from './stores/webPages'
import { useBrowserStore, browserReloadBus, browserActionBus, PINNED_BROWSER_PROJECT_ID } from './stores/browser'
import { useBrowserDownloadsStore } from './stores/browserDownloads'
import { useBookmarkStore } from './stores/bookmarks'
import { useBrowserHistoryStore } from './stores/browserHistory'
import { useTerminalStore } from './stores/terminal'
import { useWorkspaceStore } from './stores/workspaces'
import { useRecentStore } from './stores/recent'
import { useFileMetaStore } from './stores/fileMeta'
import { useAcpStore } from './stores/acp'
import { useAcpUnreadStore } from './stores/acpUnread'
import { useRemoteStore } from './stores/remote'
import { useRemoteProjectStore } from './stores/remoteProject'

import TitleBar from './components/TitleBar.vue'
import LeftPane from './components/left/LeftPane.vue'
import CenterPane from './components/center/CenterPane.vue'
import RightPane from './components/right/RightPane.vue'
import ContextMenuHost from './components/ContextMenuHost.vue'
import ImageLightbox from './components/ui/ImageLightbox.vue'
import CommandPalette from './components/CommandPalette.vue'
import NotificationToast from './components/NotificationToast.vue'
import ToastHost from './components/ui/ToastHost.vue'
import QuickOpenModal from './components/QuickOpenModal.vue'
import WorkspaceModal from './components/WorkspaceModal.vue'
import SettingsOverlay from './components/SettingsOverlay.vue'
import { registerCommand } from './composables/useCommandPalette'
import {
  openSettings,
  openPluginManager,
  settingsOverlayIsOpen,
  settingsOverlayOwnsKeyboard
} from './composables/useGlobalActions'
import { imageLightboxIsOpen } from './composables/useImageLightbox'
import { initRendererPlugins, reloadRendererPlugin, unloadRendererPlugin } from './plugins/loader'
import { getAllGlobalViews } from './plugins/registries'
import { calcGlobalViewsDockBadge } from './plugins/dockBadge'
import { initAssistantBridge, disposeAssistantBridge } from './utils/assistantBridge'
import { activateView, persistCurrentActiveView, resolveAndApplyStartupView } from './utils/viewNavigation'
import {
  isNoProjectHintSurfaceReady,
  showNoProjectHint
} from './composables/useNoProjectHint'

const { locale, t } = useI18n()
const layout = useLayoutStore()
const projectStore = useProjectStore()
const settingsStore = useSettingsStore()
const tabStore = useTabStore()
const webPageStore = useWebPageStore()
const browserStore = useBrowserStore()
const bookmarkStore = useBookmarkStore()
const browserHistoryStore = useBrowserHistoryStore()
const uiStore = useUIStore()
const terminalStore = useTerminalStore()
const workspaceStore = useWorkspaceStore()
const recentStore = useRecentStore()
const fileMetaStore = useFileMetaStore()
const acpStore = useAcpStore()
const acpUnreadStore = useAcpUnreadStore()
const remoteStore = useRemoteStore()
const remoteProjectStore = useRemoteProjectStore()
const browserDownloadsStore = useBrowserDownloadsStore()

const showPalette = ref(false)
const showQuickOpen = ref(false)
const showWorkspaces = ref(false)
const startupReady = ref(false)

provide('showPalette', showPalette)

const unsubs: Array<() => void> = []

function onBeforeUnload() {
  persistCurrentActiveView()
  layout.doPersist()
  tabStore.doPersist()
  terminalStore.persistNow()
  void browserHistoryStore.persistNow()
}

const totalDockBadge = computed(() => {
  let total = 0
  for (const wp of webPageStore.webPages) {
    total += Math.max(0, wp.unreadCount || 0)
  }
  total += browserStore.totalUnreadCount
  total += calcGlobalViewsDockBadge(getAllGlobalViews())
  // 会话未读（Mirai 主会话 / 分支会话 / 各项目的 mir-harness 会话）同样计入 Dock 角标
  total += acpUnreadStore.total
  return total
})

watch(totalDockBadge, (count) => {
  window.electronAPI.setBadgeCount(count)
}, { immediate: true })

onMounted(async () => {
  let pluginsInitialized = false
  try {
    settingsStore.applyTheme()
    await settingsStore.load()
    settingsStore.applyTheme()
    locale.value = settingsStore.settings.language
    await layout.load()
    await projectStore.load()
    await recentStore.load()
    await fileMetaStore.load()
    await tabStore.load()
    await webPageStore.load()
    await browserStore.load()
    await bookmarkStore.load()
    await browserHistoryStore.load()
    void browserDownloadsStore.init()
    syncBrowserProjectsToOrder()
    await terminalStore.load()
    await workspaceStore.load()
    pruneTerminalSessions()
    await seedDefaults()
    settingsStore.applyTheme()
    window.electronAPI.setAutoUpdate(settingsStore.settings.autoUpdate).catch(() => {})
    // Drop the duplicate signal if the browser-action channel already handled
    // this same key press (see claimReloadIntent).
    unsubs.push(window.electronAPI.onReloadBrowser(() => { if (claimReloadIntent()) browserReloadBus.nonce++ }))
    unsubs.push(window.electronAPI.onBrowserAction(handleBrowserAction))
    unsubs.push(window.electronAPI.onWebviewNewWindow(handleWebviewNewWindow))
    unsubs.push(window.electronAPI.onOpenExternalUrl(handleOpenExternalUrl))
    setupShortcuts()
    registerBuiltinCommands()
    remoteStore.init()
    // 远程项目：先从主进程同步一次连接状态（reload 后连接可能还活着），再订阅
    // 「意外断开」事件（只更新状态；**不自动重连** —— 重连由主进程的退避 supervisor
    // 处理，且只有「已连接过又断开」才会触发）。
    void remoteProjectStore.load().catch(() => {})
    unsubs.push(remoteProjectStore.bindEvents())

    const initPluginsWithThemes = async () => {
      await initRendererPlugins()
      await settingsStore.reconcileThemeAfterPluginsLoaded()
    }

    const res = await resolveAndApplyStartupView({
      initPlugins: initPluginsWithThemes,
      onReady: () => {
        startupReady.value = true
      }
    })
    pluginsInitialized = res.pluginsInitialized
  } catch (err) {
    console.error('[App] startup initialization failed:', err)
  } finally {
    startupReady.value = true
  }

  if (!pluginsInitialized) {
    void initRendererPlugins()
      .then(() => settingsStore.reconcileThemeAfterPluginsLoaded())
      .catch(() => {})
  }

  // ACP agents/sessions: subscribes to main-process events and restores the
  // live state. Runs after the tab store loaded because session title updates
  // are mirrored onto the matching chat tab.
  // 重启后主进程的 sessionManager 是空的，必须靠 restoreTabs() 把历史遗留的
  // acp-chat Tab 重新挂回会话（先秒开本地快照，只对可见 Tab 懒挂载）。
  void acpStore
    .init()
    .then(() => acpStore.restoreTabs())
    .catch((err) => console.error('[acp] restoreTabs failed', err))
  // 左栏会话未读角标：拉一次快照 + 订阅主进程广播（未读表在主进程，多窗口一致）
  // 口径过滤要 join 历史（archived / 存在性）与左栏真实项目列表（cwd 归属），
  // 用 getter 注入：computed 里读到的是 pinia ref，历史 / 项目一变角标会自动重算。
  void acpUnreadStore.init({
    history: () => acpStore.history,
    projectCwds: () => projectStore.projects.filter((p) => !p.virtual).map((p) => p.path)
  })
  initAssistantBridge()

  watch(() => settingsStore.settings.language, (lang) => {
    locale.value = lang
  })

  watch(
    () => [
      settingsStore.settings.theme,
      settingsStore.settings.themePreset,
      settingsStore.settings.accentColor,
      settingsStore.settings.fontSize,
      settingsStore.settings.language
    ],
    () => {
      settingsStore.applyTheme()
    }
  )

  watch(() => settingsStore.settings.shortcuts, () => {
    registerBuiltinCommands()
  }, { deep: true })

  watch(() => projectStore.activeProject, (p) => {
    if (p) {
      recentStore.touchProject(p.id, p.name, p.path)
    }
  })

  window.addEventListener('mir-notification', onMirNotification)
  unsubs.push(
    window.electronAPI.onPluginChanged((payload) => {
      if (!payload?.pluginId) return
      if (payload.action === 'reload') {
        if (payload.rendererAction === 'unload') unloadRendererPlugin(payload.pluginId)
        else void reloadRendererPlugin(payload.pluginId)
      } else if (payload.action === 'install' || payload.action === 'enable' || payload.action === 'switch-version') {
        void reloadRendererPlugin(payload.pluginId)
      } else if (payload.action === 'uninstall' || payload.action === 'disable') {
        unloadRendererPlugin(payload.pluginId)
      }
    })
  )

  // Flush any pending debounced persists when window is closing
  window.addEventListener('beforeunload', onBeforeUnload)

  // Listen for editor asking to open the global command palette
  window.addEventListener('open-command-palette', onOpenCommandPalette)
})

// Splitter drag.
// A gesture that travels towards the centre pane passes over the browser
// panes' <webview> guests, which would otherwise swallow the mousemove stream
// (the splitter then only moved away from the browser, never towards it), so
// the drag runs behind a host-DOM shield — see utils/dragShield.ts.
let resizing: 'left' | 'right' | null = null
let startX = 0
let startVal = 0
const draggingSide = ref<'left' | 'right' | null>(null)

function startResize(side: 'left' | 'right', e: MouseEvent) {
  resizing = side
  draggingSide.value = side
  startX = e.clientX
  startVal = side === 'left' ? layout.leftWidth : layout.rightWidth
  window.addEventListener('mousemove', onMouseMove)
  startDragShield({ cursor: 'col-resize', onEnd: stopResize })
}

function onMouseMove(e: MouseEvent) {
  if (!resizing) return
  const delta = e.clientX - startX
  if (resizing === 'left') {
    layout.leftWidth = Math.max(180, Math.min(460, startVal + delta))
  } else {
    layout.rightWidth = Math.max(300, Math.min(700, startVal - delta))
  }
}

// Runs once per gesture, whether the release lands on the splitter, on pane
// content, on a webview or outside the window entirely.
function stopResize() {
  if (!resizing) return
  resizing = null
  draggingSide.value = null
  window.removeEventListener('mousemove', onMouseMove)
  layout.persist()
}

// Make sure every browser project — including the built-in panel, which is a
// regular sortable left-pane row now — is part of the item order.
function syncBrowserProjectsToOrder() {
  for (const bp of browserStore.projects) {
    const key = 'browser:' + bp.id
    if (!projectStore.itemOrder.includes(key)) {
      projectStore.addToOrder(key)
    }
  }
}

// First-run defaults: a home-directory project + a default browser tab,
// plus the always-present "Mir workspace" virtual project.
async function seedDefaults() {
  // 只统计真实目录项目：左栏常驻的虚拟项目（Mir 工作区）不算「首启已 seed」，
  // 否则老用户升级后的首次启动（虚拟项目先被建出来）会丢掉主目录项目。
  const realProjects = projectStore.projects.filter((p) => !p.virtual)
  if (realProjects.length === 0) {
    const home = await window.electronAPI.getPath('home')
    if (home) {
      const p = await projectStore.addProject(home)
      await projectStore.renameProject(p.id, t('leftPane.homeProject'))
    }
  }
  // 必须在 seed 之后调用：虚拟项目幂等创建，且不能抢走首启主目录项目的槽位。
  await projectStore.ensureMirWorkspace()
  if (browserStore.getTabs(PINNED_BROWSER_PROJECT_ID).length === 0) {
    browserStore.openTab(undefined, PINNED_BROWSER_PROJECT_ID)
  }
}

// Drop terminal sessions whose terminal tab no longer exists (closed tabs).
function pruneTerminalSessions() {
  const ids = new Set<string>()
  for (const p of projectStore.projects) {
    for (const t of tabStore.getAllTabs(p.id)) {
      if (t.type === 'terminal') ids.add(t.id)
    }
  }
  terminalStore.prune(ids)
}

function handleOpenExternalUrl(url: string) {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return
  const targetPid = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
  browserStore.openTab(url, targetPid)
  activateView({ kind: 'browser', id: targetPid }, { userInitiated: true })
}

// A link inside an embedded page requested a new window (target=_blank /
// window.open). Open it as a new tab in the appropriate browser surface.
function handleWebviewNewWindow(url: string) {
  if (!url || url === 'about:blank') return
  if (browserStore.active) {
    browserStore.openTab(url, browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID)
  } else if (webPageStore.selectedWebPageId) {
    // From a standalone web page bookmark → open in the fixed browser panel
    browserStore.openTab(url, PINNED_BROWSER_PROJECT_ID)
    activateView({ kind: 'browser', id: PINNED_BROWSER_PROJECT_ID }, { userInitiated: true })
  } else if (projectStore.activeProject) {
    tabStore.addTab(projectStore.activeProject.id, 'browser', { title: '', browserUrl: url })
  } else {
    browserStore.openTab(url, PINNED_BROWSER_PROJECT_ID)
    activateView({ kind: 'browser', id: PINNED_BROWSER_PROJECT_ID }, { userInitiated: true })
  }
}

function registerBuiltinCommands() {
  const s = settingsStore.settings.shortcuts
  registerCommand({
    id: 'mir.settings',
    label: t('commandPalette.openSettings'),
    group: 'Preferences',
    icon: 'settings',
    keybinding: s.settings,
    run: () => { openSettings() }
  })
  registerCommand({
    id: 'mir.resources',
    label: t('commandPalette.resources'),
    group: 'Preferences',
    icon: 'cpu',
    run: () => { openSettings('system.resources', 'system.resources') }
  })
  registerCommand({
    id: 'mir.plugins',
    label: t('plugins.manage'),
    group: 'Preferences',
    icon: 'plugin',
    run: () => { openPluginManager() }
  })
  registerCommand({
    id: 'editor.toggleWordWrap',
    label: t('commandPalette.toggleWordWrap'),
    group: 'Editor',
    icon: 'file-text',
    run: () => {
      const cur = settingsStore.settings.editorWordWrap
      settingsStore.update({ editorWordWrap: cur === 'off' ? 'on' : 'off' })
    }
  })
  registerCommand({
    id: 'mir.quickOpen',
    label: t('commandPalette.quickOpen'),
    group: 'File',
    icon: 'file',
    keybinding: 'Ctrl+P',
    run: () => { showQuickOpen.value = true }
  })
  registerCommand({
    id: 'mir.search',
    label: t('commandPalette.search'),
    group: 'View',
    icon: 'search',
    keybinding: 'Ctrl+Shift+F',
    run: () => { layout.rightActivePanel = 'search'; layout.rightCollapsed = false; layout.persist() }
  })
  registerCommand({
    id: 'mir.toggleRightPanel',
    label: t('commandPalette.toggleRightPanel'),
    group: 'View',
    icon: 'panel-right',
    keybinding: 'Ctrl+B',
    run: () => { layout.rightCollapsed = !layout.rightCollapsed; layout.persist() }
  })
  registerCommand({
    id: 'mir.reopenClosedTab',
    label: t('commandPalette.reopenClosedTab'),
    group: 'File',
    icon: 'rotate',
    keybinding: 'Ctrl+Shift+T',
    run: () => { reopenLastClosedTab() }
  })
  registerCommand({
    id: 'mir.newTerminal',
    label: t('commandPalette.newTerminal'),
    group: 'Terminal',
    icon: 'terminal',
    keybinding: s.newTab,
    run: () => openNewTerminalTab()
  })
  registerCommand({
    id: 'mir.toggleFiles',
    label: t('commandPalette.toggleFiles'),
    group: 'View',
    icon: 'folder',
    run: () => { layout.rightActivePanel = 'files'; layout.rightCollapsed = false; layout.persist() }
  })
  registerCommand({
    id: 'mir.toggleGit',
    label: t('commandPalette.toggleGit'),
    group: 'View',
    icon: 'git-branch',
    run: () => { layout.rightActivePanel = 'git'; layout.rightCollapsed = false; layout.persist() }
  })
  registerCommand({
    id: 'mir.togglePanelIcons',
    label: t('commandPalette.togglePanelIcons'),
    group: 'View',
    icon: 'columns',
    run: () => {
      settingsStore.update({ showPanelIcons: !settingsStore.settings.showPanelIcons })
    }
  })
  registerCommand({
    id: 'mir.workspaces',
    label: t('workspace.title'),
    group: 'View',
    icon: 'layout',
    run: () => { showWorkspaces.value = true }
  })
}

function onOpenCommandPalette() {
  showPalette.value = true
}

function openQuickOpenFile(filePath: string, line?: number) {
  if (!projectStore.activeProject) return
  const pid = projectStore.activeProject.id
  const fileName = filePath.split('/').pop() || filePath
  const existing = tabStore.getProjectTabs(pid).find(tt => tt.type === 'file' && tt.filePath === filePath)
  if (existing) {
    if (line && line > 0) {
      tabStore.updateTab(pid, existing.id, { fileLine: line, fileCol: 1, fileMatchLength: undefined })
    }
    tabStore.setActiveTab(pid, existing.id)
  } else {
    tabStore.addTab(pid, 'file', {
      title: fileName,
      filePath,
      ...(line && line > 0 ? { fileLine: line, fileCol: 1 } : {})
    })
  }
  recentStore.touchFile(filePath, pid)
}

function setupShortcuts() {
  window.addEventListener('keydown', handleGlobalKey)
}

function dispatchBrowserAction(action: string, index?: number) {
  browserActionBus.action = action
  browserActionBus.index = index
  browserActionBus.nonce++
}

// Cmd/Ctrl+R used to be forwarded on two channels (`shortcut:browser-action` for
// the browser shortcut bus and `shortcut:reload-browser` for the reload bus).
// Current main processes send only the browser-action one, but main and renderer
// bundles can be updated independently (hot update), so an older main may still
// send both for a single key press. The two IPCs are emitted back to back from
// the same handler and arrive <5ms apart (measured), so a 50ms window merges
// exactly that pair. The window must stay far below the ~150ms a fast double tap
// takes: a global 300ms window used to swallow the second press of a 150ms
// double tap (measured: 2 reload requests on the old build, 1 with 300ms).
const RELOAD_INTENT_DEDUPE_MS = 50
let lastReloadIntentAt = 0
function claimReloadIntent(): boolean {
  const now = Date.now()
  if (now - lastReloadIntentAt < RELOAD_INTENT_DEDUPE_MS) return false
  lastReloadIntentAt = now
  return true
}

function handleBrowserAction(payload: { action: string; index?: number }) {
  const { action, index } = payload
  const isBrowserActive = browserStore.active && !!browserStore.activeProjectId

  if (action === 'close-tab') {
    if (isBrowserActive) {
      const bpid = browserStore.activeProjectId!
      const activeTabId = browserStore.getActiveTabId(bpid)
      if (activeTabId) browserStore.closeTab(activeTabId, bpid)
      return
    }
    const pid = projectStore.activeProjectId
    if (!pid) return
    const fgId = tabStore.getFocusedGroupId(pid)
    if (!fgId) return
    const activeTab = tabStore.getGroupActiveTab(pid, fgId)
    if (activeTab) {
      if (activeTab.modified && !confirm(t('editor.unsavedCloseConfirm', { name: activeTab.title }))) return
      tabStore.closeTab(pid, activeTab.id)
    }
    return
  }

  if (action === 'new-tab') {
    if (isBrowserActive) {
      const bpid = browserStore.activeProjectId!
      browserStore.openTab(undefined, bpid)
      dispatchBrowserAction('focus-address')
      return
    }
    openNewTerminalTab()
    return
  }

  if (action === 'reopen-tab') {
    if (isBrowserActive) {
      browserStore.reopenClosedTab(browserStore.activeProjectId!)
    } else {
      reopenLastClosedTab()
    }
    return
  }

  if (action === 'next-tab' || action === 'prev-tab') {
    const dir = action === 'next-tab' ? 1 : -1
    if (isBrowserActive) {
      browserStore.cycleTab(dir, browserStore.activeProjectId!)
      return
    }
    const pid = projectStore.activeProjectId
    if (!pid) return
    const fgId = tabStore.getFocusedGroupId(pid)
    if (!fgId) return
    const tabs = tabStore.getGroupTabs(pid, fgId)
    const activeId = tabStore.getGroupActiveTabId(pid, fgId)
    const idx = tabs.findIndex(tab => tab.id === activeId)
    if (idx !== -1 && tabs.length > 1) {
      const next = (idx + dir + tabs.length) % tabs.length
      // 用户快捷键切换标签 → 视为用户触碰（Mirai 自建网页标签将永久交还手动管理）
      if (tabs[next]) tabStore.setActiveTab(pid, tabs[next].id, { userInitiated: true })
    }
    return
  }

  if (action === 'switch-tab' || action === 'switch-tab-last') {
    if (isBrowserActive) {
      browserStore.switchToTabIndex(action === 'switch-tab-last' ? -1 : (index ?? 0), browserStore.activeProjectId!)
    }
    return
  }

  if (action === 'toggle-bookmarks-bar') {
    void settingsStore.update({ showBookmarksBar: !settingsStore.settings.showBookmarksBar })
    return
  }

  if (action === 'reload' || action === 'hard-reload') {
    // Drop the duplicate signal arriving on the other reload channel.
    if (!claimReloadIntent()) return
    dispatchBrowserAction(action, index)
    return
  }

  dispatchBrowserAction(action, index)
}

/**
 * 新建终端标签页的统一入口（命令面板的 mir.newTerminal 与欢迎页 ⌘T 都走这里）。
 * 之前各入口都是 `if (activeProject) ...` 的静默 no-op：activeProjectId 为 null 时
 * 按了也毫无反应。这里改为「有激活项目就用它 → 否则自动选中第一个项目 → 一个项目
 * 都没有才提示用户去左栏添加」，让失败方式可见。
 */
function openNewTerminalTab() {
  const pid = projectStore.activeProjectId
  if (pid) {
    tabStore.addTab(pid, 'terminal')
    return
  }
  const first = projectStore.projects[0]
  if (first) {
    void projectStore.setActiveProject(first.id)
    tabStore.addTab(first.id, 'terminal')
    return
  }
  // 一个项目都没有：提示必须让用户看到。
  // 首选欢迎页的引导位（CenterPane 直接渲染，不经过 showNotificationToasts 开关）；
  // 只有欢迎页此刻没显示时（浏览器 / 独立网页 / 远程面板占屏）才退化到 force toast。
  // 修前这里只发 mir-notification，而 toast 默认关闭（settings.showNotificationToasts=false），
  // 于是默认配置下 ⌘T 在欢迎页是彻底无反应。
  if (isNoProjectHintSurfaceReady()) {
    showNoProjectHint()
  } else {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'warning', text: t('centerPane.noProjectHint'), force: true }
    }))
  }
}

function handleGlobalKey(e: KeyboardEvent) {
  const s = settingsStore.settings.shortcuts

  // 图片放大遮罩开着时，全局快捷键（含 ESC / +/- 缩放）一律交给 lightbox 自己处理。
  if (imageLightboxIsOpen()) return

  // 设置浮层是模态的：它开着时，App 级全局快捷键（打开设置 / 命令面板 / 浏览器快捷键 /
  // 快速打开 / 布局切换…）一律不处理，交给设置面板自己的键盘处理
  // （SettingsShell 的 ⌘K 搜索与 Esc 关闭、SettingDirtyBar 的 ⌘S 保存）。
  if (settingsOverlayOwnsKeyboard()) return

  if (matchesShortcut(e, s.settings)) { e.preventDefault(); openSettings(); return }
  if (matchesShortcut(e, s.commandPalette)) { e.preventDefault(); showPalette.value = true; return }

  const mod = e.ctrlKey || e.metaKey
  if (browserStore.active && browserStore.activeProjectId) {
    const k = e.key.toLowerCase()
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
      e.preventDefault()
      handleBrowserAction({ action: e.shiftKey ? 'prev-tab' : 'next-tab' })
      return
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault()
      handleBrowserAction({ action: e.key === 'ArrowLeft' ? 'back' : 'forward' })
      return
    }
    if (mod && !e.altKey) {
      if (k === 't') { e.preventDefault(); handleBrowserAction({ action: e.shiftKey ? 'reopen-tab' : 'new-tab' }); return }
      if (k === 'l' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'focus-address' }); return }
      if (k === 'f' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'find' }); return }
      if (k === 'd' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'bookmark' }); return }
      if (k === 'b' && e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'toggle-bookmarks-bar' }); return }
      if (e.key === '[' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'back' }); return }
      if (e.key === ']' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'forward' }); return }
      if (!e.shiftKey && e.key >= '1' && e.key <= '8') { e.preventDefault(); handleBrowserAction({ action: 'switch-tab', index: Number(e.key) - 1 }); return }
      if (!e.shiftKey && e.key === '9') { e.preventDefault(); handleBrowserAction({ action: 'switch-tab-last' }); return }
      if (e.key === '=' || e.key === '+') { e.preventDefault(); handleBrowserAction({ action: 'zoom-in' }); return }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); handleBrowserAction({ action: 'zoom-out' }); return }
      if (e.key === '0' && !e.shiftKey) { e.preventDefault(); handleBrowserAction({ action: 'zoom-reset' }); return }
    }
  }

  // 写盘类快捷键：只要设置浮层开着（含 live preview 侧栏模式）就绝不打到背景编辑器，
  // 否则「保存设置」会顺带把背景文件写盘并弹「Saved xxx」。
  if (matchesShortcut(e, s.find)) {
    if (settingsOverlayIsOpen()) return
    e.preventDefault()
    dispatchEditorAction('editor-find')
    return
  }
  if (matchesShortcut(e, s.save)) {
    if (settingsOverlayIsOpen()) return
    e.preventDefault()
    dispatchEditorAction('editor-save')
    return
  }

  // Hardcoded global shortcuts not yet exposed in settings
  if (mod && e.shiftKey && e.key === 'F') { e.preventDefault(); layout.rightActivePanel = 'search'; layout.rightCollapsed = false; layout.persist(); return }
  if (mod && e.key === 'p') { e.preventDefault(); showQuickOpen.value = true; return }
  if (mod && e.shiftKey && e.key === 'T') { e.preventDefault(); reopenLastClosedTab(); return }
  // ⌘T / Ctrl+T — 欢迎页宣传的「新建终端」。
  // 有激活项目时 CenterPane.handleKey 已经在 window 上处理同一条快捷键（它是独立的
  // 监听器，不会因为这里 return 而停止），这里再处理一次就会重复建两个标签；
  // 所以只补它跳过的那条路径：没有激活项目（欢迎页）时 ⌘T 以前完全无效。
  if (!projectStore.activeProjectId && matchesShortcut(e, s.newTab)) { e.preventDefault(); openNewTerminalTab(); return }
  if (mod && e.key === 'b') { e.preventDefault(); layout.rightCollapsed = !layout.rightCollapsed; layout.persist(); return }
}

function dispatchEditorAction(eventName: string) {
  const pid = projectStore.activeProjectId
  if (!pid) return
  const gid = tabStore.getFocusedGroupId(pid)
  if (!gid) return
  const tid = tabStore.getGroupActiveTabId(pid, gid)
  if (!tid) return
  window.dispatchEvent(new CustomEvent(eventName, { detail: { projectId: pid, groupId: gid, tabId: tid } }))
}

function reopenLastClosedTab() {
  const item = recentStore.popClosedTab()
  if (!item) return
  const pid = item.projectId
  const tab = item.tab
  if (tab.filePath) {
    tabStore.addTab(pid, 'file', { title: tab.title, filePath: tab.filePath })
  } else if (tab.terminalCwd !== undefined) {
    tabStore.addTab(pid, 'terminal', { title: tab.title, terminalCwd: tab.terminalCwd })
  } else if (tab.browserUrl) {
    tabStore.addTab(pid, 'browser', { title: tab.title, browserUrl: tab.browserUrl })
  } else if (tab.type === 'acp-chat' && tab.acpSessionId) {
    // ACP 聊天 Tab：必须带 acpSessionId 重开，否则只能新建一个空会话
    void reopenAcpChatTab(pid, tab.acpSessionId, tab.title)
  }
}

/** 重开被关掉的 ACP 聊天 Tab：先挂回 Tab，再按历史反查 agentId/cwd 恢复会话 */
async function reopenAcpChatTab(projectId: string, sessionId: string, title: string): Promise<void> {
  await tabStore.addTab(projectId, 'acp-chat', {
    acpSessionId: sessionId,
    title: title || 'ACP'
  })
  const meta = acpStore.restoreMetaFor(sessionId, projectId)
  if (meta.agentId) {
    try {
      // projectId 必须透传：否则 openChatTab 只能按 placeholder 的空 cwd 匹配，
      // 会回落到 activeProject，非激活/嵌套项目下会另建一个同 sessionId 的重复 Tab。
      await acpStore.loadSession(meta.agentId, sessionId, meta.cwd, { projectId })
      return
    } catch {
      /* 恢复失败时落回本地快照只读浏览 */
    }
  }
  await acpStore.openLocalHistory({
    sessionId,
    agentId: meta.agentId,
    agentName: meta.agentName,
    title: meta.title || title,
    cwd: meta.cwd,
    lastActiveAt: meta.updatedAt,
    projectId
  })
}

const notificationToast = ref<InstanceType<typeof NotificationToast> | null>(null)

function onMirNotification(e: Event) {
  const detail = (e as CustomEvent).detail
  // `force` 用于「操作失败的唯一反馈」这类必须可见的提示（如没有项目时的 ⌘T 引导）：
  // 它不受 showNotificationToasts 开关约束，否则默认配置（toasts 关闭）下就是静默 no-op。
  if (!detail?.force && !settingsStore.settings.showNotificationToasts) return
  if (detail?.type && detail?.text) {
    notificationToast.value?.show(detail.type, detail.text, detail.duration)
  }
}

onUnmounted(() => {
  for (const off of unsubs) off()
  unsubs.length = 0
  disposeAssistantBridge()
  window.removeEventListener('keydown', handleGlobalKey)
  window.removeEventListener('mousemove', onMouseMove)
  endDragShield()
  window.removeEventListener('open-command-palette', onOpenCommandPalette)
  window.removeEventListener('mir-notification', onMirNotification)
  window.removeEventListener('beforeunload', onBeforeUnload)
})
</script>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--bg-sunken, var(--bg-secondary));
  color: var(--text-primary);
}
.main-layout {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  padding: 0 8px 6px;
}
.left-pane,
.center-pane,
.right-pane {
  border-radius: var(--radius-lg, 12px);
  overflow: hidden;
  background: var(--bg-primary);
  border: 1px solid var(--border-hairline);
  box-shadow: var(--shadow-1);
}
.left-pane {
  flex-shrink: 0;
  background: var(--bg-secondary);
}
.right-pane {
  flex-shrink: 0;
  background: var(--bg-secondary);
}
/* Floating-island gap acts as the resize handle: compact 4px visual gap
   with an expanded 10px invisible hit area via ::before so dragging stays effortless. */
.splitter {
  position: relative;
  width: 4px;
  cursor: col-resize;
  background: transparent;
  flex-shrink: 0;
  z-index: 5;
}
.splitter::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: -3px;
  right: -3px;
}
.splitter::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 2px;
  height: 24px;
  border-radius: 999px;
  background: var(--border-hairline);
  transition: background var(--transition-fast) ease, height var(--transition-fast) ease, width var(--transition-fast) ease;
}
.splitter:hover::after,
.splitter.dragging::after {
  width: 3px;
  background: var(--accent-strong);
  height: 56px;
}
</style>

<style>
/* During host-level drag-and-drop (left-pane item reorder), make every
   <webview> click-through. A webview runs in its own renderer process and,
   when the cursor enters it mid-drag, it steals the drag so the host never
   receives `dragend`. That leaves the Chromium drag session stuck, after
   which NO new drag can start — breaking folder and webpage reordering alike. */
body.mir-dragging webview {
  pointer-events: none !important;
}

/* Splitter drags (left/right panes, title bar, pane splits) run behind a
   transparent shield that lives in the host document above every pane. A
   <webview> guest takes over hit-testing the moment the cursor enters it, so
   without the shield the gesture died whenever it moved towards a browser
   pane. `mir-resizing` keeps the guests click-through on top of that. */
.mir-drag-shield {
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: transparent;
}
body.mir-resizing webview {
  pointer-events: none !important;
}
</style>
