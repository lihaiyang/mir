import { app, BrowserWindow, session, Menu, MenuItemConstructorOptions, clipboard, protocol, shell } from 'electron'
import { join } from 'path'
import { getActiveOutRoot, markHotBootOk } from './hotRuntime'
import { setupMenu, updateMenuForState } from './appMenu'

// Dev builds must use a separate userData directory so they do NOT share the
// same mir-state.json as an installed (release) instance running at the same
// time. electron-store (ipc.ts / updater.ts) persists to app.getPath('userData'),
// so redirecting it here — before any Store is instantiated — fully isolates
// the two instances. Without this, the release instance overwrites itemOrder
// (and all other state) with its stale in-memory copy, making drag-reorder
// appear to have no effect after a restart.
//
// NOTE: installed apps derive userData from the package.json "name" field
// (app.getName()), which is "mir" for BOTH the stable build (MIR.app) and the
// dev-channel build (MIR Dev.app) — so without this redirect the two installed
// versions would share ~/Library/Application Support/mir, including the
// webview partition storage (Service Workers, cookies, IndexedDB). Concurrent
// or alternating use corrupts the shared partition (e.g. SW registration
// fails with "The document is in an invalid state" and pages won't open).
// Redirect every dev-channel build (version contains "-dev") to mir-dev.
if (process.env.ELECTRON_RENDERER_URL || app.getVersion().includes('-dev')) {
  app.setPath('userData', join(app.getPath('appData'), 'mir-dev'))
}

import { setupIpcHandlers } from './ipc'
import { clearMainWindowWebContentsIdIfCurrent, setMainWindowWebContentsId } from './assistant/tabTargets'
import { killAllPtyProcesses } from './pty'
import { stopResourceMonitor } from './resources/monitor'
import { shutdownAcp, startChatStoreMigration } from './acp'
import { warmupShellPath } from '../shared/commandPath'
import { initScheduler, shutdownAssistantBridge, stopScheduler } from './assistant'
import { isShuttingDown, markShuttingDown, recordShutdownReason, type ShutdownReason } from './assistant/shutdownState'
import { shutdownRemote } from './remote'
import { shutdownRemoteProjects } from './remote/projectIpc'
import { migrateAnchorProjects } from './remote/anchorMigration'
import { getStore } from './store'
import { initUpdater, setUpdaterStateListener, performPendingUpdate, hasPendingUpdate } from './updater'
import { registerPluginProtocol, initMainPlugins, PLUGIN_SCHEME } from './plugins'
import { registerDocPreviewProtocol, clearDocRootTokens, DOC_PREVIEW_SCHEME } from './docPreview'
import { initBrowserDownloads, type PopupTracker } from './browserDownloads'
import { forgetWebviewThrottle, initWebviewThrottle, markWebviewCdpAttached, reapplyWebviewThrottle } from './webviewThrottle'
import { applyGlobalProxy } from './proxy'
import { applyAppIconSetting, getCurrentAppIconImage } from './appIcon'
import {
  getRestoredWindowBounds,
  applyWindowState,
  trackWindowState,
  DEFAULT_WINDOW_WIDTH,
  DEFAULT_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  flushWindowState
} from './windowState'

// Prevent "Error: write EIO/EPIPE" uncaught exceptions: when the app is launched
// from a terminal that later closes (or its stdout/stderr pipe breaks), any
// console.* write in the main process would otherwise crash the whole app.
// Swallowing stream errors is safe — a failed log write is never worth crashing.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {})
}

// 应用图标（Dock / 窗口）见 src/main/appIcon.ts：取值即 11 个色彩变体之一，默认 black，
// 一律解析为 out/icons/logo-<c>.png；发布通道图标文件（build/icon*）本身永不改写。

// Linux: Chrome sandbox requires user namespaces; disable for broader compatibility
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox')
}

// Prevent Chromium from backgrounding occluded windows / renderers. These two are
// about renderer *process priority* (not timer throttling) and are kept as-is.
//
// 已删除 `disable-background-timer-throttling`（重要）：它是 Chromium **渲染进程级**开关，
// Blink 调度器在进程初始化时读取它并**整进程关闭 timer 节流**，没有任何 per-WebContents API
// 能覆盖它。删掉后的影响评估：
//   - 主窗口 renderer：自己的 webPreferences 里已显式 `backgroundThrottling: false`（不受影响）；
//   - OAuth / about:blank 弹窗：overrideBrowserWindowOptions 同样显式关掉（不受影响）；
//   - 终端：主进程里的 node-pty，根本不是渲染进程；
//   - ACP 会话：child_process.spawn 的子进程，流式输出走主进程 → IPC → 主窗口 renderer（不靠节流）；
//   - `<webview>` guest：本来就要恢复后台降耗，见 src/main/webviewThrottle.ts。
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')

// Register all custom schemes in a single registerSchemesAsPrivileged() call
// before app ready (Electron replaces rather than merges across multiple calls).
// DOC_PREVIEW_SCHEME is a dedicated `mir-doc:` scheme WITHOUT `corsEnabled`, so
// a sandboxed HTML preview frame cannot `fetch()` preview resources from its
// opaque origin; sub-resource loads (relative css/img) are same-origin and
// unaffected.
protocol.registerSchemesAsPrivileged([
  PLUGIN_SCHEME,
  DOC_PREVIEW_SCHEME
])

function setupBrowserSession(): void {
  // Pre-create the partition session to ensure service worker storage works
  session.fromPartition('persist:browser', { cache: true })
}

// Track popup BrowserWindows opened from <webview> so we can close blank
// download-only popups once `will-download` fires from them.
const popupTracker: PopupTracker = new Map()

type BrowserShortcutAction =
  | 'reload'
  | 'hard-reload'
  | 'close-tab'
  | 'new-tab'
  | 'reopen-tab'
  | 'focus-address'
  | 'find'
  | 'bookmark'
  | 'toggle-bookmarks-bar'
  | 'back'
  | 'forward'
  | 'next-tab'
  | 'prev-tab'
  | 'switch-tab'
  | 'switch-tab-last'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'

interface BrowserShortcutPayload {
  action: BrowserShortcutAction
  index?: number
}

// Match standard browser shortcuts inside embedded webviews (and host-level
// reload / close-tab) so Cmd/Ctrl+W, Cmd/Ctrl+T, Cmd/Ctrl+L, Cmd/Ctrl+F,
// history back/forward, tab switching, and zoom behave like a real browser.
function matchBrowserShortcut(input: Electron.Input): BrowserShortcutPayload | null {
  if (input.type !== 'keyDown') return null
  const key = input.key.toLowerCase()
  const isMac = process.platform === 'darwin'
  const mod = isMac ? input.meta : input.control

  if (input.key === 'F5') {
    return { action: input.shift ? 'hard-reload' : 'reload' }
  }
  if (input.alt && !input.meta && !input.control) {
    if (input.key === 'ArrowLeft') return { action: 'back' }
    if (input.key === 'ArrowRight') return { action: 'forward' }
  }
  // Ctrl+Tab / Ctrl+Shift+Tab switches tabs on every platform (including macOS).
  if (input.control && !input.meta && !input.alt && input.key === 'Tab') {
    return { action: input.shift ? 'prev-tab' : 'next-tab' }
  }
  if (isMac && input.meta && input.alt && !input.control) {
    if (input.key === 'ArrowLeft') return { action: 'prev-tab' }
    if (input.key === 'ArrowRight') return { action: 'next-tab' }
  }
  if (!mod || input.alt) return null

  if (key === 'r') return { action: input.shift ? 'hard-reload' : 'reload' }
  if (key === 'w' && !input.shift) return { action: 'close-tab' }
  if (key === 't') return { action: input.shift ? 'reopen-tab' : 'new-tab' }
  if (key === 'l' && !input.shift) return { action: 'focus-address' }
  if (key === 'f' && !input.shift) return { action: 'find' }
  if (key === 'd' && !input.shift) return { action: 'bookmark' }
  if (key === 'b' && input.shift) return { action: 'toggle-bookmarks-bar' }
  if (input.key === '[' && !input.shift) return { action: 'back' }
  if (input.key === ']' && !input.shift) return { action: 'forward' }
  if (input.key === 'Tab') return { action: input.shift ? 'prev-tab' : 'next-tab' }
  if (!input.shift && input.key >= '1' && input.key <= '8') {
    return { action: 'switch-tab', index: Number(input.key) - 1 }
  }
  if (!input.shift && input.key === '9') return { action: 'switch-tab-last' }
  if (input.key === '=' || input.key === '+') return { action: 'zoom-in' }
  if (input.key === '-' || input.key === '_') return { action: 'zoom-out' }
  if (input.key === '0' && !input.shift) return { action: 'zoom-reset' }
  return null
}

function buildWebviewContextMenu(
  webContents: Electron.WebContents,
  params: Electron.ContextMenuParams
): Menu {
  const template: MenuItemConstructorOptions[] = []
  const host = webContents.hostWebContents

  if (params.linkURL) {
    template.push(
      {
        label: '在新标签页中打开链接',
        click: () => { if (host && !host.isDestroyed()) host.send('webview:new-window', params.linkURL) }
      },
      {
        label: '复制链接地址',
        click: () => { clipboard.writeText(params.linkURL) }
      },
      { type: 'separator' }
    )
  }

  if (params.mediaType === 'image' && params.srcURL) {
    template.push(
      {
        label: '在新标签页中打开图片',
        click: () => { if (host && !host.isDestroyed()) host.send('webview:new-window', params.srcURL) }
      },
      {
        label: '复制图片',
        click: () => { webContents.copyImageAt(params.x, params.y) }
      },
      {
        label: '复制图片地址',
        click: () => { clipboard.writeText(params.srcURL) }
      },
      { type: 'separator' }
    )
  }

  if (params.isEditable) {
    template.push(
      { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
      { role: 'copy', label: '复制', enabled: params.editFlags.canCopy },
      { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll },
      { type: 'separator' }
    )
  } else if (params.selectionText) {
    template.push(
      { role: 'copy', label: '复制' },
      { type: 'separator' }
    )
  }

  template.push(
    {
      label: '后退',
      enabled: webContents.navigationHistory.canGoBack(),
      click: () => { webContents.navigationHistory.goBack() }
    },
    {
      label: '前进',
      enabled: webContents.navigationHistory.canGoForward(),
      click: () => { webContents.navigationHistory.goForward() }
    },
    {
      label: '重新加载',
      click: () => { webContents.reload() }
    },
    { type: 'separator' },
    {
      label: '检查元素',
      click: () => { webContents.inspectElement(params.x, params.y) }
    }
  )

  return Menu.buildFromTemplate(template)
}

let mainWindow: BrowserWindow | null = null

function configureWebviewSession(webContents: Electron.WebContents): void {
  const ses = webContents.session

  // Allow all permission requests (Service Worker, notifications, etc.)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(true)
  })

  // Remove headers that can interfere with Service Worker registration
  ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
    const headers: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(details.responseHeaders ?? {})) {
      const lower = k.toLowerCase()
      if (lower !== 'x-frame-options') {
        headers[k] = v
      }
    }
    callback({ responseHeaders: headers })
  })
}

function createWindow(): void {
  // Restore the geometry the user left the app in (position, size, maximized,
  // full screen). Falls back to the defaults when nothing was saved or the
  // saved rectangle is no longer on a connected display.
  const restored = getRestoredWindowBounds()
  // 当前设置对应的色彩变体图标（out/icons/logo-<c>.png）；资产缺失时拿到 null 则不传，交给 Electron 默认行为。
  const windowIcon = getCurrentAppIconImage()
  const win = new BrowserWindow({
    width: restored.width ?? DEFAULT_WINDOW_WIDTH,
    height: restored.height ?? DEFAULT_WINDOW_HEIGHT,
    ...(restored.x !== undefined && restored.y !== undefined ? { x: restored.x, y: restored.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    titleBarStyle: 'hiddenInset',
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: join(getActiveOutRoot(), 'preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      backgroundThrottling: false
    }
  })
  mainWindow = win
  // 标签编号登记表只接受主窗口 renderer（见 assistant/tabTargets.ts isTrustedTabRegisterSender）
  const winWebContentsId = win.webContents.id
  setMainWindowWebContentsId(winWebContentsId)
  // Preview-root capability tokens are per-window state: drop them when the
  // window goes away so the map cannot grow without bound across re-creation.
  win.on('closed', () => {
    // 只在「关的就是当前记录的那个窗口」时清空可信 sender：新窗口可能已经 createWindow()
    // 写入新 id，而旧窗口的 closed 晚一步派发，无条件置 null 会把新 id 抹掉（顺序窗口期）。
    // 这里用建窗时抓到的 id（closed 后访问 win.webContents 会抛已销毁）。
    clearMainWindowWebContentsIdIfCurrent(winWebContentsId)
    clearDocRootTokens()
  })

  // Re-apply maximized / full screen and persist every later geometry change,
  // so the next launch restores exactly the state from the last shutdown.
  applyWindowState(win)
  trackWindowState(win)

  // Intercept reload shortcuts (Cmd/Ctrl+R, F5) and close-tab (Cmd/Ctrl+W) on
  // the host so they never reload or close the entire window — instead forward
  // a targeted signal to the renderer.
  win.webContents.on('before-input-event', (event, input) => {
    const matched = matchBrowserShortcut(input)
    if (matched && (matched.action === 'reload' || matched.action === 'hard-reload' || matched.action === 'close-tab')) {
      event.preventDefault()
      // Single IPC for every browser action: the renderer routes reload / hard
      // reload to whichever browser surface is active (standalone web page or
      // the browser panel tab), so it also covers presses made while focus is
      // inside a webview (see the webview handler below). Do not also send the
      // legacy `shortcut:reload-browser` channel: that asked the renderer for a
      // second reload of the same webview and, whenever the two signals are not
      // coalesced by the guest, cost a second navigation (measured: two
      // navigations when the duplicate arrives ~100ms later).
      win.webContents.send('shortcut:browser-action', matched)
    }
  })

  // Forward renderer console to terminal for debugging plugin loading.
  // Electron 35 deprecated the positional (level, message, line, sourceId)
  // arguments in favour of the Event<WebContentsConsoleMessageEventParams>
  // object passed as the first argument; they are slated for removal, so read
  // the details object. `level` is now a string, not the old 0-3 index.
  win.webContents.on('console-message', (details) => {
    const tag = details.level === 'error' ? 'ERROR'
      : details.level === 'warning' ? 'WARN'
      : 'LOG'
    console.log(`[renderer:${tag}] ${details.message}`)
  })

  // Inject the webview-specific preload so navigator.serviceWorker.register
  // is patched before any page script in the embedded browser runs（同时注入
  // 「计时器休眠垫片」，见 src/preload/webview.ts）。
  //
  // backgroundThrottling 不再在这里写死：实测把 webview 钉在 backgroundThrottling=false
  // 会让隐藏标签页的 rAF 永久跑在 120Hz（CPU 2.0% → 7.5%），而且**不可逆**。
  // 现在一次都不调 setBackgroundThrottling，隐藏标签页的降耗靠
  // src/main/webviewThrottle.ts 下发的页面内计时器休眠。
  win.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.preload = join(getActiveOutRoot(), 'preload/webview.js')
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(getActiveOutRoot(), 'renderer/index.html'))
  }

  // Never allow external pages to replace the main IDE window or spawn unmanaged
  // BrowserWindows from renderer clicks (e.g. unintercepted links).
  const isAllowedAppUrl = (targetUrl: string): boolean => {
    try {
      const parsed = new URL(targetUrl)
      if (process.env.ELECTRON_RENDERER_URL) {
        const devOrigin = new URL(process.env.ELECTRON_RENDERER_URL).origin
        if (parsed.origin === devOrigin) return true
      }
      if (parsed.protocol === 'file:') {
        const rendererEntry = join(getActiveOutRoot(), 'renderer/index.html')
        const decodedPath = decodeURIComponent(parsed.pathname)
        if (decodedPath === rendererEntry || decodedPath.endsWith('/renderer/index.html')) {
          return true
        }
      }
    } catch {
      return false
    }
    return false
  }

  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedAppUrl(url)) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url)
    }
  })

  win.webContents.setWindowOpenHandler((details) => {
    if (isAllowedAppUrl(details.url)) {
      return { action: 'allow' }
    }
    if (details.url.startsWith('http://') || details.url.startsWith('https://')) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  win.webContents.once('did-finish-load', () => {
    markHotBootOk()
    flushPendingExternalUrls()
  })
}

const pendingExternalUrls: string[] = []
function openExternalUrlInMir(rawUrl: string): void {
  if (!rawUrl || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) return
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('app:open-url', rawUrl)
  } else {
    pendingExternalUrls.push(rawUrl)
    if (app.isReady() && (!mainWindow || mainWindow.isDestroyed())) {
      createWindow()
    }
  }
}

function flushPendingExternalUrls(): void {
  if (!mainWindow || mainWindow.isDestroyed() || pendingExternalUrls.length === 0) return
  while (pendingExternalUrls.length > 0) {
    const url = pendingExternalUrls.shift()!
    mainWindow.webContents.send('app:open-url', url)
  }
}

app.on('open-url', (event, url) => {
  event.preventDefault()
  openExternalUrlInMir(url)
})

app.on('second-instance', (_event, argv) => {
  const url = argv.find(a => a.startsWith('http://') || a.startsWith('https://'))
  if (url) openExternalUrlInMir(url)
})

function isAuthPopupUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase()
    const path = u.pathname
    if (host === 'accounts.google.com') {
      return (
        path.startsWith('/o/oauth2') ||
        path.startsWith('/gsi/') ||
        path.startsWith('/signin/oauth') ||
        path.startsWith('/ServiceLogin') ||
        path.startsWith('/AccountChooser')
      )
    }
    if (host === 'appleid.apple.com' && path.startsWith('/auth/')) return true
    if (host === 'login.microsoftonline.com') return true
    if (host === 'github.com' && path.startsWith('/login/oauth/')) return true
    if ((host === 'x.com' || host === 'twitter.com') && path.startsWith('/i/oauth')) return true
    if (host === 'www.facebook.com' && (path.startsWith('/dialog/oauth') || /^\/v\d+\.\d+\/dialog\/oauth/.test(path))) {
      return true
    }
  } catch {
    // Ignore malformed URLs
  }
  return false
}

function shouldOpenAsPopupWindow(details: Electron.HandlerDetails): boolean {
  // Real popups (e.g. OAuth / Google Sign-In) rely on window.opener and
  // window.close() to pass credentials back to the opener page. Denying them
  // and opening a disconnected <webview> tab breaks the return redirect/callback.
  // Note: some SSO flows pass `about:blank` as the initial URL with features or
  // disposition=new-window and then navigate the returned window via JS.
  if (details.disposition === 'new-window') return true
  if (details.features && details.features.trim().length > 0) return true
  if (!details.url || details.url === 'about:blank') return true
  return isAuthPopupUrl(details.url)
}

function configurePopupWindow(childWindow: BrowserWindow, hostWebContents: Electron.WebContents | null): void {
  const wcId = childWindow.webContents.id
  const meta = {
    window: childWindow,
    createdAt: Date.now(),
    hasCommittedNavigation: false
  }
  popupTracker.set(wcId, meta)
  childWindow.webContents.on('did-navigate', (_e, url) => {
    if (url && url !== 'about:blank') {
      meta.hasCommittedNavigation = true
    }
  })
  childWindow.webContents.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame && url && url !== 'about:blank') {
      meta.hasCommittedNavigation = true
    }
  })
  childWindow.on('closed', () => {
    popupTracker.delete(wcId)
  })

  childWindow.setMenuBarVisibility(false)
  childWindow.webContents.setBackgroundThrottling(false)
  childWindow.webContents.on('context-menu', (_e, params) => {
    buildWebviewContextMenu(childWindow.webContents, params).popup()
  })
  childWindow.webContents.setWindowOpenHandler((details) => {
    if (shouldOpenAsPopupWindow(details)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false
          }
        }
      }
    }
    if (hostWebContents && !hostWebContents.isDestroyed()) {
      hostWebContents.send('webview:new-window', details.url)
    }
    return { action: 'deny' }
  })
  childWindow.webContents.on('did-create-window', (nestedChild) => {
    configurePopupWindow(nestedChild, hostWebContents)
  })
}

// Configure webview sessions when they are created
app.on('web-contents-created', (_event, webContents) => {
  if (webContents.getType() === 'webview') {
    // 节流/休眠由 webviewThrottle.ts 按每个 guest 的「可见性 × 不休眠」决定，
    // 这里不写死 backgroundThrottling。
    configureWebviewSession(webContents)
    // Intercept browser shortcuts inside embedded webview pages and forward to
    // the host renderer so Cmd/Ctrl+W, Cmd/Ctrl+T, Cmd/Ctrl+L, Cmd/Ctrl+F, etc.
    // work even when focus is inside the web page.
    webContents.on('before-input-event', (event, input) => {
      const matched = matchBrowserShortcut(input)
      if (matched) {
        event.preventDefault()
        const host = webContents.hostWebContents
        if (host && !host.isDestroyed()) {
          // One IPC covers both focus contexts (see the host before-input-event
          // handler above); the renderer decides which surface reloads.
          host.send('shortcut:browser-action', matched)
        }
      }
    })
    webContents.on('context-menu', (_e, params) => {
      buildWebviewContextMenu(webContents, params).popup()
    })
    // Allow real popups (OAuth, window.open with features, about:blank) so
    // window.opener / postMessage / window.close() keep working; redirect
    // regular target=_blank links into a new browser tab.
    webContents.setWindowOpenHandler((details) => {
      if (shouldOpenAsPopupWindow(details)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              backgroundThrottling: false
            }
          }
        }
      }
      // If a page uses target=_blank / window.open without features to navigate
      // to an empty/about:blank URL or invalid scheme, don't leave a blank tab.
      if (!details.url || details.url === 'about:blank') {
        return { action: 'deny' }
      }
      const host = webContents.hostWebContents
      if (host && !host.isDestroyed()) host.send('webview:new-window', details.url)
      return { action: 'deny' }
    })
    webContents.on('did-create-window', (childWindow) => {
      configurePopupWindow(childWindow, webContents.hostWebContents)
    })
    // 重新下发当前休眠模式：页面每次导航/重建都会换成新的主世界，
    // 预加载里的计时器垫片也会重新安装，这里保证它一上来就是该有的休眠状态。
    const guestId = webContents.id
    webContents.on('did-finish-load', () => {
      if (!webContents.isDestroyed()) reapplyWebviewThrottle(guestId)
    })
    // CDP 附着/脱离 → 立刻重算休眠模式：已休眠的 guest 被附着后必须马上转 run，
    // 否则等定时器的表达式会让 mir_browser_eval 挂死。只记状态 + 重算，不在这里 attach/detach。
    //
    // 注意：Electron 的 `webContents.debugger` **没有 'attach' 事件**（只有 'detach' / 'message'，
    // 探针实测 attach() 后不发事件），所以「被附着」这一侧只能分两路覆盖：
    //   - DevTools：devtools-opened / devtools-closed；
    //   - assistant 的 JS-API 附着：browserInspector.ensureAttached() 里直接调 markWebviewCdpAttached。
    webContents.debugger.on('detach', () => markWebviewCdpAttached(guestId, false))
    webContents.on('devtools-opened', () => markWebviewCdpAttached(guestId, true))
    webContents.on('devtools-closed', () => markWebviewCdpAttached(guestId, false))
    // guest 真的被销毁了（关标签/崩溃后回收）→ 清掉映射，避免 webContentsId 复用串状态
    webContents.on('destroyed', () => forgetWebviewThrottle(guestId))
  }
})

app.whenReady().then(async () => {
  // 应用图标：默认 black（纯黑字形，见 shared/appIcon.ts）。
  // 存档尚未落盘 / 老存档存着已下线的 'classic' 时读到脏值 → 归一成默认值。
  let startupAppIcon: unknown
  try {
    startupAppIcon = (getStore().get('settings') as { appIcon?: unknown } | undefined)?.appIcon
  } catch {
    startupAppIcon = undefined
  }
  applyAppIconSetting(startupAppIcon)

  setupBrowserSession()
  void applyGlobalProxy()
  initBrowserDownloads(() => mainWindow, popupTracker)
  setupMenu()
  setupIpcHandlers()
  void warmupShellPath()
  void initScheduler().catch((err) => {
    console.warn('[scheduler] initScheduler failed:', err)
  })
  registerPluginProtocol()
  registerDocPreviewProtocol()
  // 旧锚点项目迁移（幂等，只补 `remote` 字段）：必须在建窗口前跑完，
  // 否则渲染层第一帧拿到的项目列表里这些项目还是「本地空目录」。
  try {
    const store = getStore()
    const migration = migrateAnchorProjects(undefined, {
      read: () => store.get('projects'),
      write: (projects) => store.set('projects', projects)
    })
    if (migration.migrated.length || migration.skipped.length) {
      console.log(
        '[remote-project] 锚点迁移：已恢复 ' + migration.migrated.length + ' 个，跳过 ' + migration.skipped.length + ' 个'
      )
    }
  } catch (error) {
    console.warn('[remote-project] 锚点迁移失败（不阻断启动）：' + String((error as Error)?.message ?? error))
  }
  await initMainPlugins()
  createWindow()
  // webview 节流动态裁决（默认可节流 + 每标签「不休眠」开关）
  initWebviewThrottle(() => mainWindow)
  // 存量 acp-chats 旧格式（.json → .jsonl）后台迁移：延迟 20s 启动 + 单飞 + 节流，
  // 避开首屏恢复（重迁移在后台把旧格式文件换成 JSONL，不阻塞窗口就绪）
  startChatStoreMigration()
  // 无窗口/慢渲染兜底：若主进程稳定存活 5 秒仍未收到 did-finish-load，也标记热更启动成功
  const bootOkFallbackTimer = setTimeout(() => {
    markHotBootOk()
  }, 5000)
  bootOkFallbackTimer.unref?.()
  initUpdater(() => mainWindow)
  setUpdaterStateListener(updateMenuForState)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// On macOS, silently apply a pending update when the user quits the app.
// before-quit fires for Cmd+Q, window close (on macOS the app stays alive),
// and explicit app.quit(). We ONLY intercept when there is a pending update
// ready to apply — otherwise every quit would be delayed by a preventDefault
// round-trip, and system logout/shutdown could think the app refused to quit.
// The isApplying flag lets the second app.quit() (after scheduling the swap)
// proceed. The actual replacement runs in a detached script after exit, so a
// force-kill during shutdown cannot leave /Applications/MIR.app missing.
let isApplyingUpdate = false
app.on('before-quit', (event) => {
  // 必须在 shutdownAcp() 之前置位：shutdownAcp() 会 kill 掉全部 agent 子进程，挂起中的
  // prompt 会以 `ACP connection closed` reject。任务编排靠这个标记区分「计划内退出」与
  // 「真实派发失败」，前者保持 working 交由下次启动的 startupReconcile 恢复，不得写成 blocked。
  // 幂等：更新重启路径会重入 before-quit（第二次已无 pending update，不能把 apply-update 冲成 user-quit）
  if (!isShuttingDown()) {
    const shutdownReason: ShutdownReason = hasPendingUpdate() ? 'apply-update' : 'user-quit'
    markShuttingDown(shutdownReason)
    recordShutdownReason(join(app.getPath('userData'), 'assistant-tasks'), shutdownReason)
  }
  // Persist the window geometry so the next launch restores it. Done before the
  // preventDefault() branch below because that path re-enters before-quit.
  flushWindowState()
  // Kill every PTY child process so no shells outlive the app.
  killAllPtyProcesses()
  // 停掉进程采样定时器（有人在看「进程与存储」时才会存在）
  stopResourceMonitor()
  stopScheduler()
  shutdownAssistantBridge()
  shutdownRemote()
  shutdownRemoteProjects()
  shutdownAcp()
  if (isApplyingUpdate) return
  if (process.platform !== 'darwin') return
  if (!hasPendingUpdate()) return
  event.preventDefault()
  isApplyingUpdate = true
  performPendingUpdate(false)
  app.quit()
})
