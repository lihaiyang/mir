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
        class="icon-btn bd-trigger-btn"
        :class="{ active: browserDownloadsStore.popoverOpen, pulse: browserDownloadsStore.recentlyStarted }"
        data-download-trigger
        :title="$t('browser.downloads')"
        :aria-label="$t('browser.downloads')"
        @click="browserDownloadsStore.togglePopover()"
      >
        <Icon name="download" :size="13" />
        <span v-if="browserDownloadsStore.activeCount > 0" class="bd-trigger-badge">
          {{ browserDownloadsStore.activeCount > 99 ? '99+' : browserDownloadsStore.activeCount }}
        </span>
      </button>
      <button
        v-if="userScriptCommands.length > 0"
        class="icon-btn us-menu-btn"
        :title="t('userscripts.menuTitle')"
        @click="showUserScriptMenu"
      ><Icon name="zap" :size="13" /></button>
    </div>

    <BrowserDownloadPopover v-if="!isStandalone" />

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
      :src="initialSrc"
      allowpopups
      webpreferences="contextIsolation=yes"
      partition="persist:browser"
      @will-navigate="onWillNavigate"
      @did-redirect-navigation="onRedirectNavigation"
      @did-navigate="onNavigated"
      @did-navigate-in-page="onNavigatedInPage"
      @did-start-loading="onStartLoading"
      @did-stop-loading="onStopLoading"
      @dom-ready="onDomReady"
      @did-fail-load="onFailLoad"
      @render-process-gone="onRenderProcessGone"
      @crashed="onRenderProcessGone"
      @page-title-updated="onTitleUpdate"
      @page-favicon-updated="onFaviconUpdated"
      @ipc-message="onIpcMessage"
    />

    <!-- Load failure overlay (replaces silent blank page) -->
    <div v-if="loadError" class="browser-error-overlay">
      <div class="browser-error-card">
        <div class="browser-error-icon"><Icon name="alert-triangle" :size="24" /></div>
        <div class="browser-error-title">{{ $t('browser.loadFailedTitle') }}</div>
        <div class="browser-error-desc">
          {{ loadError.description || $t('browser.loadFailedFallback') }}
          <span v-if="loadError.code" class="browser-error-code">({{ loadError.code }})</span>
        </div>
        <div v-if="loadError.url" class="browser-error-url">{{ loadError.url }}</div>
        <div class="browser-error-actions">
          <button class="btn-primary browser-error-retry" @click="retryLoad">
            <Icon name="refresh" :size="13" />
            <span>{{ $t('browser.retryLoad') }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, watchEffect, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTabStore } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useWebPageStore, standaloneNavBus } from '../../stores/webPages'
import { browserReloadBus, browserActionBus, useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../../stores/browser'
import { useRemoteStore } from '../../stores/remote'
import { useBookmarkStore, type BookmarkItem } from '../../stores/bookmarks'
import { activateView } from '../../utils/viewNavigation'
import { isPersistableFavicon } from '../../utils/siteIcon'
import { useBrowserHistoryStore } from '../../stores/browserHistory'
import { useSettingsStore } from '../../stores/settings'
import { useBrowserDownloadsStore } from '../../stores/browserDownloads'
import BrowserDownloadPopover from './BrowserDownloadPopover.vue'
import { useContextMenu } from '../../composables/useContextMenu'
import { openPluginManager } from '../../composables/useGlobalActions'
import { getActiveGlobalViewId } from '../../plugins/registries'
import Icon from '../ui/Icon.vue'
import { injectSlimScrollbar } from '../../utils/webviewScrollbar'
import {
  createWebviewThrottleScope,
  isWebviewElementVisible,
  useWebviewVisibilityEpoch,
  webviewGuestWebContentsId
} from '../../utils/webviewThrottle'
import { hostOfUrl } from '@shared/webviewThrottle'
import { clearTabNoRegistered, markTabNoRegistered } from '../../utils/tabNoRegistry'
import { consumeFirstLoadAttachGate } from '../../utils/firstLoadAttachGate'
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
const browserDownloadsStore = useBrowserDownloadsStore()
const browserStore = useBrowserStore()
const remoteStore = useRemoteStore()
const bookmarkStore = useBookmarkStore()
const browserHistoryStore = useBrowserHistoryStore()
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
/**
 * 首屏抓包闸：AI 用 mir_open_web / mir_browser_open 新建的标签先挂 about:blank，
 * 等主进程在登记时把 CDP 附着（`Network.enable`）做完再放行首屏导航，
 * 这样首屏请求也进抓包缓冲区（见 utils/firstLoadAttachGate.ts）。
 * 用户自己开的标签拿不到闸（闸只由 assistantBridge 的 open_web 打），行为不变。
 */
const firstLoadGatePending = ref(consumeFirstLoadAttachGate(props.tab.browserUrl))
/** 真正交给 `<webview src>` 的首屏地址：闸未放开时用 about:blank 占位，不提前发请求 */
const initialSrc = firstLoadGatePending.value ? 'about:blank' : initialUrl.value
/** 兜底：登记/附着奇久不回也不把页面掐死（宁可不抓首屏，也要把页面给用户打开） */
const FIRST_LOAD_GATE_TIMEOUT_MS = 2500
let firstLoadGateTimer: ReturnType<typeof setTimeout> | null = null
/** 首屏闸放开后的第一次真实导航完成后，清掉 about:blank 占位项（否则「后退」会退回空白页） */
let clearPlaceholderHistoryOnce = false
const canGoBack = ref(false)
const canGoForward = ref(false)
const domReadyOnce = ref(false)
const didStartLoadingOnce = ref(false)
const isLoading = ref(false)
const redirecting = ref(false)
const loadError = ref<{ code: number; description: string; url: string } | null>(null)
const crashed = ref(false)
const crashRecoveryCount = ref(0)
const networkRetryCount = ref(0)
const mountedAt = Date.now()

const MAX_CRASH_RECOVERIES = 2
const CRASH_FOREGROUND_RELOAD_DELAY_MS = 300
const NETWORK_RETRY_DELAYS_MS = [3000, 10000]
const STUCK_MOUNT_TIMEOUT_MS = 8000

let crashReloadTimer: ReturnType<typeof setTimeout> | null = null
let networkRetryTimer: ReturnType<typeof setTimeout> | null = null

function clearCrashReloadTimer() {
  if (crashReloadTimer) {
    clearTimeout(crashReloadTimer)
    crashReloadTimer = null
  }
}

function clearNetworkRetryTimer() {
  if (networkRetryTimer) {
    clearTimeout(networkRetryTimer)
    networkRetryTimer = null
  }
}

function handleWindowOnline() {
  if (loadError.value || crashed.value) {
    networkRetryCount.value = 0
    clearNetworkRetryTimer()
    retryLoad()
  }
}

/** 当前页面里脚本通过 GM_registerMenuCommand 注册的菜单项（由 preload 通过 ipc-message 下发） */
const userScriptCommands = ref<UserScriptMenuCommand[]>([])

const isBookmarked = computed(() => bookmarkStore.isBookmarked(urlBar.value))

// ── webview 休眠上报（可见性 × 标签「不休眠」）────────────────────────────────
// 只上报事实，绝不卸载 webview；休眠/唤醒由主进程下发给 guest 的计时器垫片。
const throttleScope = createWebviewThrottleScope()
const visibilityEpoch = useWebviewVisibilityEpoch()
/** 独立网页的「不休眠」存在 webPageStore（唯一真相）；项目内 browser 标签存在标签对象上 */
const keepAwake = computed(() => {
  if (isStandalone.value) {
    const id = standaloneWebPageId.value
    return id ? webPageStore.webPages.find(w => w.id === id)?.keepAwake === true : false
  }
  return props.tab.keepAwake === true
})

function syncWebviewThrottle(): void {
  throttleScope.sync([
    {
      webContentsId: webviewGuestWebContentsId(wv.value),
      source: isStandalone.value ? 'standalone' : 'panel',
      tabId: props.tab.id,
      host: hostOfUrl(props.tab.browserUrl),
      visible: isWebviewElementVisible(wv.value),
      keepAwake: keepAwake.value
    }
  ])
}

// flush: 'post' —— 等 Vue 把 standalone-hidden / browser-pane-hidden 等 class 落到 DOM 之后再量
watchEffect(() => {
  void props.tab.id
  void props.tab.browserUrl
  void wv.value
  void domReadyOnce.value
  void keepAwake.value
  void visibilityEpoch.value
  syncWebviewThrottle()
}, { flush: 'post' })

onMounted(async () => {
  // 首屏抓包闸的兜底超时：dom-ready / 登记 IPC 长时间不回也要放行（绝不把页面永久卡在空白页）
  if (firstLoadGatePending.value) {
    firstLoadGateTimer = setTimeout(releaseFirstLoadGate, FIRST_LOAD_GATE_TIMEOUT_MS)
  }
  window.addEventListener('online', handleWindowOnline)
  await bookmarkStore.load()
  await browserHistoryStore.load()

  // Sync initial state to navBus for standalone mode only when active
  if (isStandalone.value && isActiveBrowserTab()) {
    syncStandaloneNavBus()
  }
})

onUnmounted(() => {
  window.removeEventListener('online', handleWindowOnline)
  clearCrashReloadTimer()
  clearNetworkRetryTimer()
  if (firstLoadGateTimer) {
    clearTimeout(firstLoadGateTimer)
    firstLoadGateTimer = null
  }
  // 标签消失 → 回收主进程的 `#N → webContents` 映射（编号本身不回收）
  unregisterTabNo()
  throttleScope.dispose()
  if (isStandalone.value && isActiveBrowserTab()) {
    standaloneNavBus.url = ''
    standaloneNavBus.canGoBack = false
    standaloneNavBus.canGoForward = false
    standaloneNavBus.isLoading = false
  }
})

// Navigate only when the configured browserUrl prop itself actually changes
// (avoid reloading on outer object rebuild after background redirects).
let lastConfiguredUrl = props.tab.browserUrl || ''
watch(() => props.tab.browserUrl, (newUrl, oldUrl) => {
  const next = newUrl || ''
  if (!next || next === oldUrl || next === lastConfiguredUrl) return
  lastConfiguredUrl = next
  if (next !== urlBar.value) {
    urlBar.value = next
    navigate(next)
  }
})

function safeGetWebviewUrl(): string {
  if (!wv.value || !domReadyOnce.value) return ''
  try {
    return wv.value.getURL() || ''
  } catch {
    return ''
  }
}

function syncStandaloneNavBus() {
  if (!isStandalone.value || !isActiveBrowserTab()) return
  const currentUrl = safeGetWebviewUrl()
  standaloneNavBus.url = currentUrl && currentUrl !== 'about:blank' ? currentUrl : urlBar.value
  standaloneNavBus.canGoBack = canGoBack.value
  standaloneNavBus.canGoForward = canGoForward.value
  standaloneNavBus.isLoading = isLoading.value
}

function ensureLoadedOnActivate() {
  const targetUrl = props.tab.browserUrl || urlBar.value || initialUrl.value
  if (!targetUrl || !wv.value) return

  if (crashed.value) {
    clearCrashReloadTimer()
    crashed.value = false
    loadError.value = null
    if (crashRecoveryCount.value < MAX_CRASH_RECOVERIES) {
      crashRecoveryCount.value += 1
    }
    navigate(targetUrl)
    return
  }

  if (loadError.value) {
    clearNetworkRetryTimer()
    loadError.value = null
    navigate(targetUrl)
    return
  }

  const currentUrl = safeGetWebviewUrl()
  const isBlankOrEmpty = !currentUrl || currentUrl === 'about:blank'
  // 首屏抓包闸未放开时不得抢跑导航（否则首屏请求在 Network.enable 之前就发出去了）
  if (domReadyOnce.value && isBlankOrEmpty && !isLoading.value && !firstLoadGatePending.value) {
    navigate(targetUrl)
    return
  }

  // Only fall back to loadURL if mounted for > 8s without ever starting or reaching dom-ready.
  // Never interrupt a freshly mounted webview that is still attaching.
  if (
    !domReadyOnce.value &&
    !didStartLoadingOnce.value &&
    !isLoading.value &&
    Date.now() - mountedAt > STUCK_MOUNT_TIMEOUT_MS
  ) {
    try {
      const liveUrl = wv.value.getURL?.() || ''
      if (!liveUrl || liveUrl === 'about:blank') {
        void wv.value.loadURL?.(normalizeUrl(targetUrl))?.catch(() => {})
      }
    } catch {
      // Guest not attached yet; onDomReady will verify.
    }
  }
}

// Watch activation of this standalone web page (or browser tab inside a project)
watch(
  () => isActiveBrowserTab(),
  (active) => {
    if (!active) return
    ensureLoadedOnActivate()
    syncStandaloneNavBus()
  },
  { flush: 'post' }
)

// Watch navBus commands (TitleBar → BrowserTab) — only handle when this standalone tab is active!
watch(() => standaloneNavBus.cmd, (cmd) => {
  if (!isStandalone.value || !cmd) return
  if (webPageStore.selectedWebPageId !== standaloneWebPageId.value) return
  if (cmd === 'back') { wv.value?.goBack() }
  else if (cmd === 'forward') { wv.value?.goForward() }
  else if (cmd === 'reload') {
    if (isLoading.value) {
      wv.value?.stop()
    } else {
      retryLoad()
    }
  }
  else if (cmd === 'navigate') { navigate(standaloneNavBus.cmdUrl) }
  else if (cmd === 'devtools') { wv.value?.openDevTools() }
  // Clear command after handling
  standaloneNavBus.cmd = null
})

function onIpcMessage(e: any) {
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
  const items = [
    ...userScriptCommands.value.map(cmd => ({
      label: `${cmd.scriptName} · ${cmd.title}`,
      action: () => runUserScriptCommand(cmd)
    })),
    {
      label: t('userscripts.manageMenuItem'),
      action: () => openPluginManager('userscripts')
    }
  ]
  showMenu(e, items)
}

function normalizeUrl(url: string): string {
  let u = url.trim()
  if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('file://')) {
    if (u.includes('.') && !u.includes(' ')) u = 'https://' + u
    else u = settingsStore.settings.defaultSearchEngine + encodeURIComponent(u)
  }
  return u
}

function navigate(url: string) {
  const u = normalizeUrl(url)
  clearCrashReloadTimer()
  clearNetworkRetryTimer()
  crashed.value = false
  loadError.value = null
  urlBar.value = u
  if (!wv.value) return
  void wv.value.loadURL(u).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    // ERR_ABORTED (-3) is normal when superseded by a redirect or another navigation.
    if (/ERR_ABORTED|-3/.test(msg)) return
    log('loadURL rejected', msg)
  })
}

/**
 * 放开首屏抓包闸（幂等）：主进程 attach 完成（或兜底超时）后再加载真实 URL。
 * 不直接改 `:src`（:src 变了又要 loadURL 会重复导航），统一走 navigate()。
 */
function releaseFirstLoadGate() {
  if (!firstLoadGatePending.value) return
  firstLoadGatePending.value = false
  if (firstLoadGateTimer) {
    clearTimeout(firstLoadGateTimer)
    firstLoadGateTimer = null
  }
  const target = props.tab.browserUrl || initialUrl.value
  if (target && target !== 'about:blank') {
    clearPlaceholderHistoryOnce = true
    navigate(target)
  }
}

function retryLoad() {
  clearCrashReloadTimer()
  clearNetworkRetryTimer()
  crashed.value = false
  loadError.value = null
  const currentUrl = safeGetWebviewUrl()
  const targetUrl = (!currentUrl || currentUrl === 'about:blank')
    ? (props.tab.browserUrl || urlBar.value || initialUrl.value)
    : currentUrl
  // Deliberately a full navigation (loadURL), not reload(), even when the target
  // equals the loaded document. Using reload() here was tried and measured to
  // gain nothing: the visible refresh gap is the *new* document's transparent
  // first frame (890ms with loadURL vs 907ms with reload()), not the old document
  // being torn down early; the opaque backstop in .browser-tab is what hides it.
  // reload() is also reused by the render-process-gone / did-fail-load recovery
  // paths below, where rebuilding a dead guest via reload() is unproven, so the
  // navigation path stays the single implementation for refresh and recovery.
  if (targetUrl) {
    navigate(targetUrl)
  } else {
    wv.value?.reload()
  }
}

function navigateTo() {
  const raw = urlBar.value.trim()
  if (!raw) return
  const resolved = normalizeUrl(raw)
  browserHistoryStore.recordPicked(resolved)
  navigate(resolved)
}
function goBack() { wv.value?.goBack() }
function goForward() { wv.value?.goForward() }
function reload() { retryLoad() }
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
    return (
      !!webPageStore.selectedWebPageId &&
      props.tab.id === `standalone-browser-${webPageStore.selectedWebPageId}` &&
      !browserStore.active &&
      !projectStore.activeProject &&
      !getActiveGlobalViewId() &&
      !remoteStore.active
    )
  }
  if (browserStore.active || webPageStore.selectedWebPageId || getActiveGlobalViewId() || remoteStore.active) {
    return false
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
  didStartLoadingOnce.value = true
  isLoading.value = true
  // 新文档开始加载：上一页的脚本菜单作废，等本页脚本重新注册
  userScriptCommands.value = []
  if (isStandalone.value && isActiveBrowserTab()) standaloneNavBus.isLoading = true
}

function onStopLoading() {
  const currentUrl = safeGetWebviewUrl()
  log('stop-loading', currentUrl)
  isLoading.value = false
  if (isStandalone.value && isActiveBrowserTab()) standaloneNavBus.isLoading = false
}

/** 标签编号注册：`#N` → webContentsId，供 AI 工具按编号解析（见 main/assistant/tabTargets.ts） */
function registerTabNo(opts?: { attach?: boolean; onSettled?: () => void }): void {
  const no = props.tab.tabNo
  const done = opts?.onSettled
  if (typeof no !== 'number') return done?.()
  try {
    const wcId = wv.value?.getWebContentsId?.()
    if (typeof wcId !== 'number') return done?.()
    void window.electronAPI
      .assistantTabRegister({
        no,
        webContentsId: wcId,
        tabId: props.tab.id,
        projectId: props.tab.projectId,
        // 归属上报（硬隔离）：只有 Mirai 经 mir_open_web 建的标签才是 'assistant'，
        // 其余（含旧数据缺字段）一律 'user'——主进程默认只列/只操作 assistant 标签
        origin: props.tab.webOrigin === 'assistant' ? 'assistant' : 'user',
        // attach：请求主进程登记成功后立即 CDP 附着（首屏抓包，IPC 返回即 Network.enable 就绪）
        ...(opts?.attach ? { attach: true } : {})
      })
      .then((res) => {
        // 登记失败（非 <webview> / 已销毁 / sender 不被信任）绝不能静默：编号登记没了，
        // AI 那边就只剩「未找到编号 #N」，而用户根本不知道发生过什么。
        if (res && res.ok === false) {
          console.warn('[tab-no] 标签编号登记失败', { no, error: res.error, message: res.message })
        } else if (res && res.ok) {
          // 告知渲染侧登记表：mir_open_web 会短等一下这个信号再返回 #N
          markTabNoRegistered(no)
          if (opts?.attach && res.attached === false) {
            console.warn('[tab-no] 首屏抓包附着失败，首屏请求可能抓不到', { no, error: res.attachError })
          }
        }
        done?.()
      })
      .catch((err) => {
        console.warn('[tab-no] 标签编号登记调用异常', no, err)
        done?.()
      })
  } catch {
    // guest 未 attach / 已销毁：忽略，下一次 dom-ready 会重新登记
    done?.()
  }
}

function unregisterTabNo() {
  const no = props.tab.tabNo
  if (typeof no !== 'number') return
  clearTabNoRegistered(no)
  try {
    void window.electronAPI.assistantTabUnregister(no).catch(() => {})
  } catch {
    /* ignore */
  }
}

function onDomReady() {
  domReadyOnce.value = true
  crashed.value = false
  crashRecoveryCount.value = 0
  networkRetryCount.value = 0
  clearCrashReloadTimer()
  clearNetworkRetryTimer()
  // 只有在 dom-ready 之后 guest 才真的存在，编号与 webContentsId 在此绑定。
  // 首屏抓包闸（AI 新建的标签）：登记时顺带请求主进程立刻 CDP 附着，
  // 并在 IPC 返回（= Network.enable 就绪）之后才放开闸去加载真实 URL。
  if (firstLoadGatePending.value) {
    registerTabNo({ attach: true, onSettled: releaseFirstLoadGate })
  } else {
    registerTabNo()
  }
  // Service worker registration is patched via the webview preload
  // (src/preload/webview.ts) which runs before any page script.
  injectSlimScrollbar(wv.value)

  // If the guest landed on about:blank (e.g. a startup race or cancelled
  // navigation before attach) and we have a real target URL, recover now.
  // 首屏抓包闸未放开时不在这里抢跑（等 attach 完成后由 releaseFirstLoadGate 导航）。
  const currentUrl = safeGetWebviewUrl()
  const targetUrl = props.tab.browserUrl || initialUrl.value
  if (
    (!currentUrl || currentUrl === 'about:blank') &&
    targetUrl &&
    targetUrl !== 'about:blank' &&
    !loadError.value &&
    !firstLoadGatePending.value
  ) {
    navigate(targetUrl)
  }
}

function onRenderProcessGone(e?: any) {
  const reason = e?.details?.reason || e?.reason || 'crashed'
  if (reason === 'clean-exit') return
  if (crashed.value) return
  log('render-process-gone', reason)
  isLoading.value = false
  crashed.value = true
  if (isStandalone.value && isActiveBrowserTab()) standaloneNavBus.isLoading = false

  if (crashRecoveryCount.value >= MAX_CRASH_RECOVERIES) {
    loadError.value = {
      code: -1,
      description: `Renderer process ${reason}`,
      url: props.tab.browserUrl || urlBar.value || initialUrl.value || ''
    }
    return
  }

  if (isActiveBrowserTab()) {
    crashRecoveryCount.value += 1
    clearCrashReloadTimer()
    crashReloadTimer = setTimeout(() => {
      crashReloadTimer = null
      if (!crashed.value) return
      crashed.value = false
      retryLoad()
    }, CRASH_FOREGROUND_RELOAD_DELAY_MS)
  }
  // If in background, keep crashed=true so ensureLoadedOnActivate() reloads seamlessly on switch-back.
}

function onFailLoad(e: any) {
  if (!e.isMainFrame || e.errorCode === -3) return
  log('fail-load', {
    url: safeGetWebviewUrl(),
    errorCode: e.errorCode,
    errorDescription: e.errorDescription,
    validatedURL: e.validatedURL,
    isMainFrame: e.isMainFrame
  })
  loadError.value = {
    code: Number(e.errorCode) || 0,
    description: String(e.errorDescription || ''),
    url: String(e.validatedURL || props.tab.browserUrl || urlBar.value || '')
  }
  isLoading.value = false
  if (isStandalone.value && isActiveBrowserTab()) standaloneNavBus.isLoading = false

  // Exponential backoff auto-retry for transient network failures in background
  if (!isActiveBrowserTab() && networkRetryCount.value < NETWORK_RETRY_DELAYS_MS.length) {
    const delay = NETWORK_RETRY_DELAYS_MS[networkRetryCount.value]
    networkRetryCount.value += 1
    clearNetworkRetryTimer()
    networkRetryTimer = setTimeout(() => {
      networkRetryTimer = null
      if (!loadError.value) return
      retryLoad()
    }, delay)
  }
}

function onWillNavigate(e: any) {
  const url = e?.url || e?.detail?.url
  if (url && url !== 'about:blank') {
    loadError.value = null
    urlBar.value = url
    if (isStandalone.value && isActiveBrowserTab()) {
      standaloneNavBus.url = url
    }
  }
}

function onRedirectNavigation(e: any) {
  if (e?.isMainFrame) {
    redirecting.value = true
    loadError.value = null
  }
}

function onNavigated(e: any) {
  const url = e?.url || e?.detail?.url
  if (url && url !== 'about:blank') {
    if (clearPlaceholderHistoryOnce) {
      clearPlaceholderHistoryOnce = false
      // 首屏抓包闸的 about:blank 占位会留在会话历史里，清掉后「后退」不会退回空白页
      try {
        wv.value?.clearHistory?.()
      } catch {
        /* ignore */
      }
    }
    crashed.value = false
    crashRecoveryCount.value = 0
    networkRetryCount.value = 0
    clearCrashReloadTimer()
    clearNetworkRetryTimer()
    loadError.value = null
    if (redirecting.value) {
      redirecting.value = false
      // Keep urlBar / tab.browserUrl at the intended URL during server redirects,
      // while still syncing navBus for the address bar if needed.
      if (isStandalone.value && isActiveBrowserTab()) {
        standaloneNavBus.url = url
      }
      browserHistoryStore.recordVisit(props.tab.browserUrl || url, { tabId: props.tab.id })
    } else {
      urlBar.value = url
      updateTabState(url)
      if (isStandalone.value && isActiveBrowserTab()) {
        standaloneNavBus.url = url
      }
      browserHistoryStore.recordVisit(url, { tabId: props.tab.id })
    }
  }
  canGoBack.value = wv.value?.canGoBack() ?? false
  canGoForward.value = wv.value?.canGoForward() ?? false
  if (isStandalone.value && isActiveBrowserTab()) {
    standaloneNavBus.canGoBack = canGoBack.value
    standaloneNavBus.canGoForward = canGoForward.value
  }
}

function onNavigatedInPage(e: any) {
  if (e && e.isMainFrame === false) return
  const url = e?.url || e?.detail?.url
  if (url && url !== 'about:blank') {
    loadError.value = null
    urlBar.value = url
    updateTabState(url)
    if (isStandalone.value && isActiveBrowserTab()) {
      standaloneNavBus.url = url
    }
    browserHistoryStore.recordVisit(url, { tabId: props.tab.id })
  }
  canGoBack.value = wv.value?.canGoBack() ?? false
  canGoForward.value = wv.value?.canGoForward() ?? false
  if (isStandalone.value && isActiveBrowserTab()) {
    standaloneNavBus.canGoBack = canGoBack.value
    standaloneNavBus.canGoForward = canGoForward.value
  }
}

function onTitleUpdate(e: any) {
  const title = e.title || e.detail?.title
  if (!title) return

  const activeUrl = safeGetWebviewUrl() || urlBar.value
  if (activeUrl) {
    browserHistoryStore.updateMetadata(activeUrl, { title })
  }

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

/**
 * 页面自报 favicon（与 BrowserPanel 的 onFaviconUpdated 同一套写法）。
 * - 只落盘 `http(s)://` 形态（isPersistableFavicon）；`data:` 内联图标直接丢掉，
 *   否则 config.json 会随浏览历史线性膨胀；
 * - 独立网页 → webPageStore；项目内 browser 标签 → tabStore；
 * - 两边都同步写 browserHistory 元数据（已有的 updateMetadata 动作）。
 */
function onFaviconUpdated(e: any) {
  const raw = e?.favicons?.[0] ?? e?.detail?.favicons?.[0]
  if (!isPersistableFavicon(raw)) return
  const favicon = String(raw).trim()

  if (standaloneWebPageId.value) {
    void webPageStore.setFavicon(standaloneWebPageId.value, favicon)
  } else if (props.tab.type === 'browser' && props.tab.favicon !== favicon) {
    // 带上原 lastAccessedAt，避免后台标签因 favicon 上报被当成「刚访问过」
    tabStore.updateTab(props.tab.projectId, props.tab.id, {
      favicon,
      lastAccessedAt: props.tab.lastAccessedAt ?? Date.now()
    })
  }

  const activeUrl = safeGetWebviewUrl() || urlBar.value || props.tab.browserUrl || ''
  if (activeUrl && activeUrl !== 'about:blank') {
    browserHistoryStore.updateMetadata(activeUrl, { favicon })
  }
}

function openBookmark(url: string) {
  browserHistoryStore.recordPicked(url)
  if (!settingsStore.settings.openBookmarksInNewTab) {
    navigate(url)
    return
  }
  if (isStandalone.value) {
    browserStore.openTab(url, PINNED_BROWSER_PROJECT_ID)
    activateView({ kind: 'browser', id: PINNED_BROWSER_PROJECT_ID }, { userInitiated: true })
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
  /* Opaque backstop for the guest-surface gap during navigation. Standalone web
     pages render without the toolbar, so without this the whole tab was
     transparent and a refreshing guest flashed whatever was composited below. */
  background: var(--bg-primary);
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
.browser-error-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg-primary);
  z-index: 5;
}
.browser-error-card {
  max-width: 420px;
  width: 100%;
  padding: 24px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}
.browser-error-icon {
  color: var(--text-warning);
  display: flex;
  align-items: center;
  justify-content: center;
}
.browser-error-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
}
.browser-error-desc {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  word-break: break-word;
}
.browser-error-code {
  color: var(--text-faint);
  margin-left: 4px;
}
.browser-error-url {
  max-width: 100%;
  font-size: var(--text-xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.browser-error-actions {
  margin-top: 6px;
}
.browser-error-retry {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.bd-trigger-btn {
  position: relative;
}
.bd-trigger-btn.pulse {
  color: var(--accent-strong, var(--accent-color));
}
.bd-trigger-badge {
  position: absolute;
  top: -2px;
  right: -3px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--accent-strong, var(--accent-color));
  color: #fff;
  font-size: 9px;
  font-weight: 600;
  line-height: 14px;
  text-align: center;
  pointer-events: none;
}
</style>
