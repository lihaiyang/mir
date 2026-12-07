<template>
  <div class="browser-tab">
    <!-- Toolbar: hidden in standalone mode (toolbar lives in TitleBar instead) -->
    <div v-if="!isStandalone" class="browser-toolbar">
      <button class="icon-btn" :disabled="!canGoBack" @click="goBack" :aria-label="$t('browser.back')"><Icon name="chevron-left" :size="13" /></button>
      <button class="icon-btn" :disabled="!canGoForward" @click="goForward" :aria-label="$t('browser.forward')"><Icon name="chevron-right" :size="13" /></button>
      <button class="icon-btn" @click="reload" :aria-label="$t('browser.reload')"><Icon name="refresh" :size="13" /></button>
      <input
        ref="urlInput"
        v-model="urlBar"
        class="url-input"
        :placeholder="$t('browser.placeholder')"
        @keydown.enter="navigateTo"
        @focus="($event.target as HTMLInputElement).select()"
      />
      <button class="icon-btn" :class="{ bookmarked: isBookmarked }" @click="toggleBookmark" :title="$t('browser.bookmark')" :aria-label="$t('browser.bookmark')">
        <Icon name="star" :size="13" />
      </button>
      <button class="icon-btn" @click="openDevTools" :title="$t('browser.devTools')" :aria-label="$t('browser.devTools')"><Icon name="wrench" :size="13" /></button>
      <button
        v-if="userScriptCommands.length > 0"
        class="icon-btn us-menu-btn"
        :title="t('userscripts.menuTitle')"
        @click="showUserScriptMenu"
      ><Icon name="zap" :size="13" /></button>
    </div>

    <!-- Bookmarks bar -->
    <div v-if="settingsStore.settings.showBookmarksBar && bookmarkStore.bookmarks.length > 0" class="bookmarks-bar">
      <span
        v-for="bm in bookmarkStore.bookmarks"
        :key="bm.id"
        class="bookmark-item"
        @click="openBookmark(bm.url)"
        @contextmenu.prevent="showBmMenu($event, bm)"
      >{{ bm.title }}</span>
    </div>

    <webview
      ref="wv"
      class="browser-webview"
      :src="initialUrl"
      allowpopups
      webpreferences="contextIsolation=yes"
      partition="persist:browser"
      @did-navigate="onNavigated"
      @did-navigate-in-page="onNavigated"
      @did-start-loading="onStartLoading"
      @did-stop-loading="onStopLoading"
      @dom-ready="onDomReady"
      @did-fail-load="onFailLoad"
      @page-title-updated="onTitleUpdate"
      @focus="onWebviewFocus"
      @ipc-message="onIpcMessage"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTabStore } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useWebPageStore, parseUnreadCount, standaloneNavBus } from '../../stores/webPages'
import { browserReloadBus, browserActionBus, useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../../stores/browser'
import { useBookmarkStore, type BookmarkItem } from '../../stores/bookmarks'
import { useSettingsStore } from '../../stores/settings'
import { useContextMenu } from '../../composables/useContextMenu'
import Icon from '../ui/Icon.vue'
import { injectSlimScrollbar } from '../../utils/webviewScrollbar'
import type { Tab } from '../../stores/tabs'
import type { WebviewTag } from 'electron'
import {
  USERSCRIPT_HOST_CHANNEL,
  type UserScriptHostMessage,
  type UserScriptMenuCommand
} from '@shared/userscripts'

const { t } = useI18n()

const props = defineProps<{ tab: Tab }>()

const tabStore = useTabStore()
const projectStore = useProjectStore()
const webPageStore = useWebPageStore()
const settingsStore = useSettingsStore()
const browserStore = useBrowserStore()
const bookmarkStore = useBookmarkStore()
const { show: showMenu } = useContextMenu()

// Standalone = this tab is a left-panel webpage browser (tab IDs start with "standalone-browser-")
const isStandalone = computed(() => props.tab.id.startsWith('standalone-browser-'))
const standaloneWebPageId = computed(() =>
  isStandalone.value ? props.tab.id.slice('standalone-browser-'.length) : null
)

const wv = ref<WebviewTag | null>(null)
const urlInput = ref<HTMLInputElement | null>(null)
const urlBar = ref(props.tab.browserUrl || 'https://www.google.com')
const initialUrl = ref(props.tab.browserUrl || 'https://www.google.com')
const canGoBack = ref(false)
const canGoForward = ref(false)

/** 当前页面里脚本通过 GM_registerMenuCommand 注册的菜单项（由 preload 通过 ipc-message 下发） */
const userScriptCommands = ref<UserScriptMenuCommand[]>([])

const isBookmarked = computed(() => bookmarkStore.isBookmarked(urlBar.value))

onMounted(async () => {
  await bookmarkStore.load()

  // Sync initial state to navBus for standalone mode
  if (isStandalone.value) {
    standaloneNavBus.url = urlBar.value
    standaloneNavBus.canGoBack = false
    standaloneNavBus.canGoForward = false
  }
})

onUnmounted(() => {
  if (isStandalone.value) {
    standaloneNavBus.url = ''
    standaloneNavBus.canGoBack = false
    standaloneNavBus.canGoForward = false
  }
})

// When switching between web pages in sidebar, sync URL and navigate
watch(() => props.tab.browserUrl, (newUrl) => {
  if (newUrl && newUrl !== urlBar.value) {
    urlBar.value = newUrl
    navigate(newUrl)
  }
})

// Watch navBus commands (TitleBar → BrowserTab)
watch(() => standaloneNavBus.cmd, (cmd) => {
  if (!isStandalone.value || !cmd) return
  if (cmd === 'back') { wv.value?.goBack() }
  else if (cmd === 'forward') { wv.value?.goForward() }
  else if (cmd === 'reload') { wv.value?.reload() }
  else if (cmd === 'navigate') { navigate(standaloneNavBus.cmdUrl) }
  else if (cmd === 'devtools') { wv.value?.openDevTools() }
  // Clear command after handling
  standaloneNavBus.cmd = null
})

function isPageVisibleAndFocused(): boolean {
  const hostFocused = document.hasFocus() || document.activeElement?.tagName === 'WEBVIEW'
  return (
    hostFocused &&
    isStandalone.value &&
    webPageStore.selectedWebPageId === standaloneWebPageId.value &&
    !browserStore.active &&
    !projectStore.activeProject
  )
}

function onWebviewFocus() {
  if (!standaloneWebPageId.value) return
  const wp = webPageStore.webPages.find(w => w.id === standaloneWebPageId.value)
  if (wp && wp.hasNotification && parseUnreadCount(wp.lastObservedTitle || '') === null) {
    void webPageStore.markAsRead(wp.id)
  }
}

function onIpcMessage(e: any) {
  if (e?.channel === 'mir:web-notification') {
    if (isPageVisibleAndFocused()) return
    if (standaloneWebPageId.value) {
      void webPageStore.bumpNotification(standaloneWebPageId.value)
    } else {
      const currentUrl = wv.value?.getURL()
      if (currentUrl) {
        for (const wp of webPageStore.webPages) {
          if (wp.url === currentUrl) void webPageStore.bumpNotification(wp.id)
        }
      }
    }
    return
  }
  if (e?.channel !== USERSCRIPT_HOST_CHANNEL) return
  const msg = e.args?.[0] as UserScriptHostMessage | undefined
  if (msg?.type === 'menu') {
    userScriptCommands.value = Array.isArray(msg.commands) ? msg.commands : []
  }
}

/** 菜单回调存在页面主世界的 window.__mirUserScriptMenu 上，直接让 webview 执行即可 */
function runUserScriptCommand(cmd: UserScriptMenuCommand) {
  const key = `${cmd.scriptId}::${cmd.id}`
  const code =
    `(function(){try{var f=window.__mirUserScriptMenu&&window.__mirUserScriptMenu[${JSON.stringify(key)}];` +
    `if(typeof f==='function')f()}catch(err){console.error('[userscript] 菜单命令执行失败',err)}})()`
  void wv.value?.executeJavaScript(code).catch(() => {})
}

function showUserScriptMenu(e: MouseEvent) {
  const items = userScriptCommands.value.map(cmd => ({
    label: `${cmd.scriptName} · ${cmd.title}`,
    action: () => runUserScriptCommand(cmd)
  }))
  if (items.length > 0) showMenu(e, items)
}

function navigate(url: string) {
  let u = url.trim()
  if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('file://')) {
    if (u.includes('.') && !u.includes(' ')) u = 'https://' + u
    else u = settingsStore.settings.defaultSearchEngine + encodeURIComponent(u)
  }
  wv.value?.loadURL(u)
}

function navigateTo() { navigate(urlBar.value) }
function goBack() { wv.value?.goBack() }
function goForward() { wv.value?.goForward() }
function reload() { wv.value?.reload() }
function openDevTools() { wv.value?.openDevTools() }

// Ctrl/Cmd+R / F5 → reload only the active browser tab (signal from main process).
watch(() => browserReloadBus.nonce, () => {
  if (isStandalone.value) {
    if (webPageStore.selectedWebPageId && props.tab.id === `standalone-browser-${webPageStore.selectedWebPageId}`) {
      wv.value?.reload()
    }
  } else {
    const p = projectStore.activeProject
    if (!p || props.tab.projectId !== p.id) return
    const gid = tabStore.getFocusedGroupId(p.id)
    if (gid && tabStore.getGroupActiveTabId(p.id, gid) === props.tab.id) {
      wv.value?.reload()
    }
  }
})

let zoomFactor = 1
function isActiveBrowserTab(): boolean {
  if (isStandalone.value) {
    return !!webPageStore.selectedWebPageId && props.tab.id === `standalone-browser-${webPageStore.selectedWebPageId}`
  }
  const p = projectStore.activeProject
  if (!p || props.tab.projectId !== p.id) return false
  const gid = tabStore.getFocusedGroupId(p.id)
  return !!gid && tabStore.getGroupActiveTabId(p.id, gid) === props.tab.id
}

watch(() => browserActionBus.nonce, () => {
  if (!isActiveBrowserTab()) return
  switch (browserActionBus.action) {
    case 'reload': wv.value?.reload(); break
    case 'hard-reload': wv.value?.reloadIgnoringCache(); break
    case 'focus-address': urlInput.value?.focus(); urlInput.value?.select(); break
    case 'back': wv.value?.goBack(); break
    case 'forward': wv.value?.goForward(); break
    case 'zoom-in':
      zoomFactor = Math.round(Math.min(3.0, zoomFactor + 0.1) * 100) / 100
      wv.value?.setZoomFactor(zoomFactor)
      break
    case 'zoom-out':
      zoomFactor = Math.round(Math.max(0.25, zoomFactor - 0.1) * 100) / 100
      wv.value?.setZoomFactor(zoomFactor)
      break
    case 'zoom-reset':
      zoomFactor = 1
      wv.value?.setZoomFactor(1)
      break
  }
})

const LOG_PREFIX = '[BrowserTab]'

function log(msg: string, ...args: any[]) {
  console.log(`${LOG_PREFIX} ${msg}`, ...args)
}

function onStartLoading() {
  log('start-loading')
  // 新文档开始加载：上一页的脚本菜单作废，等本页脚本重新注册
  userScriptCommands.value = []
  if (isStandalone.value) standaloneNavBus.isLoading = true
}

function onStopLoading() {
  log('stop-loading', wv.value?.getURL())
  if (isStandalone.value) standaloneNavBus.isLoading = false
}

function onDomReady() {
  // Service worker registration is patched via the webview preload
  // (src/preload/webview.ts) which runs before any page script.
  injectSlimScrollbar(wv.value)
}

function onFailLoad(e: any) {
  if (!e.isMainFrame || e.errorCode === -3) return
  log('fail-load', {
    url: wv.value?.getURL(),
    errorCode: e.errorCode,
    errorDescription: e.errorDescription,
    validatedURL: e.validatedURL,
    isMainFrame: e.isMainFrame
  })
}

function onNavigated(e: any) {
  const url = e.url || e.detail?.url
  if (url) {
    urlBar.value = url
    updateTabState(url)
    // Push to navBus so TitleBar address bar stays in sync
    if (isStandalone.value) {
      standaloneNavBus.url = url
    }
  }
  canGoBack.value = wv.value?.canGoBack() ?? false
  canGoForward.value = wv.value?.canGoForward() ?? false
  if (isStandalone.value) {
    standaloneNavBus.canGoBack = canGoBack.value
    standaloneNavBus.canGoForward = canGoForward.value
  }
}

function onTitleUpdate(e: any) {
  const title = e.title || e.detail?.title
  if (!title) return

  if (projectStore.activeProject) {
    tabStore.renameTab(projectStore.activeProject.id, props.tab.id, title)
  }

  if (standaloneWebPageId.value) {
    const isVisibleActive =
      isStandalone.value &&
      webPageStore.selectedWebPageId === standaloneWebPageId.value &&
      !browserStore.active &&
      !projectStore.activeProject
    void webPageStore.noteTitle(standaloneWebPageId.value, title, isVisibleActive)
    return
  }

  const currentUrl = wv.value?.getURL()
  if (currentUrl) {
    // Report every title the page sets: the web page store decides whether it
    // is a new notification and what the unread badge should show.
    for (const wp of webPageStore.webPages) {
      if (wp.url === currentUrl) {
        void webPageStore.noteTitle(wp.id, title, false)
      }
    }
  }
}

function updateTabState(url: string) {
  if (!projectStore.activeProject) return
  tabStore.updateTab(projectStore.activeProject.id, props.tab.id, { browserUrl: url })
}

function openBookmark(url: string) {
  if (!settingsStore.settings.openBookmarksInNewTab) {
    navigate(url)
    return
  }
  if (isStandalone.value) {
    browserStore.openTab(url, PINNED_BROWSER_PROJECT_ID)
    void browserStore.activate()
    projectStore.setActiveProject(null)
    webPageStore.selectWebPage(null)
  } else {
    void tabStore.addTab(props.tab.projectId, 'browser', { title: '', browserUrl: url })
  }
}

async function toggleBookmark() {
  const url = urlBar.value.trim()
  if (!url) return
  if (bookmarkStore.isBookmarked(url)) {
    bookmarkStore.removeByUrl(url)
  } else {
    let title = url
    try { title = new URL(url).hostname || url } catch { /* keep url */ }
    bookmarkStore.addBookmark({ title, url })
  }
}

function showBmMenu(e: MouseEvent, bm: BookmarkItem) {
  showMenu(e, [
    { label: t('common.open'), action: () => navigate(bm.url) },
    { label: t('contextMenu.copyUrl'), action: () => navigator.clipboard.writeText(bm.url) },
    { separator: true },
    { label: t('browser.removeBookmark'), danger: true, action: () => {
      bookmarkStore.removeBookmark(bm.id)
    }}
  ])
}
</script>

<style scoped>
.browser-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
  z-index: 1;
}
.browser-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}
.url-input {
  flex: 1;
  font-size: var(--text-xs);
  padding: 4px 8px;
}
.icon-btn:disabled { opacity: 0.4; cursor: default; }
.bookmarked { color: var(--text-warning); }
.bookmarks-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-color);
  overflow-x: auto;
  flex-shrink: 0;
}
.bookmark-item {
  padding: 2px 8px;
  font-size: var(--text-2xs);
  cursor: pointer;
  border-radius: 3px;
  white-space: nowrap;
  color: var(--text-secondary);
}
.bookmark-item:hover { background: var(--bg-hover); color: var(--text-primary); }
.browser-webview {
  flex: 1;
  min-height: 0;
}
</style>
