import { app, BrowserWindow, session, nativeImage, Menu, MenuItemConstructorOptions, clipboard, protocol, shell } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { getActiveOutRoot, getHotRuntimeInfo, getMirVersion, markHotBootOk } from './hotRuntime'
import { buildAboutPanelOptions } from './aboutPanel'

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
import { shutdownAcp } from './acp'
import { warmupShellPath } from '../shared/commandPath'
import { initScheduler, shutdownAssistantBridge, stopScheduler } from './assistant'
import { shutdownRemote } from './remote'
import { initUpdater, checkForUpdateNow, setUpdaterStateListener, performPendingUpdate, hasPendingUpdate, applyUpdate, openReleasesPage, UpdaterEvent } from './updater'
import { registerPluginProtocol, initMainPlugins, PLUGIN_SCHEME } from './plugins'
import { registerDocPreviewProtocol, clearDocRootTokens, DOC_PREVIEW_SCHEME } from './docPreview'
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

// Dock / window icon. Packaged builds carry their channel's .icns inside the
// bundle (build/icon.icns for stable, build/icon-dev.icns for dev), so this
// path only affects the unpackaged `npm run dev` app: an unpackaged run is a
// dev instance, so it uses the dev channel's icon (build/icon-dev.png).
const ICON_PATH = (() => {
  const devIcon = join(__dirname, '../../build/icon-dev.png')
  return !app.isPackaged && existsSync(devIcon) ? devIcon : join(__dirname, '../../build/icon.png')
})()


// Linux: Chrome sandbox requires user namespaces; disable for broader compatibility
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox')
}

// Prevent Chromium from throttling or suspending backgrounded/occluded/hidden
// renderers and embedded <webview> guests (e.g. IM, mail, dashboards) when the
// main window is minimized/occluded or a tab slot is hidden via CSS visibility.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')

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

// Updater menu state — tracked in variables so buildAppMenu always uses
// the latest label. We rebuild the menu on each state change (reliable for
// closed menus) AND try to mutate the item in place (for open menus).
  let updaterLabel = `检查更新… (v${getMirVersion()}) ✓`
  let updaterEnabled = true
  let appMenu: Electron.Menu | null = null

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

// View submenu WITHOUT the default reload / forceReload accelerators.
function buildViewSubmenu(): MenuItemConstructorOptions {
  return {
    label: '视图',
    submenu: [
      { role: 'toggleDevTools', label: '开发者工具' },
      { type: 'separator' },
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '全屏' }
    ]
  }
}

// Windows/Linux: no app-name submenu, but still need an explicit menu so the
// Electron default (which includes Ctrl+R reload) is not used.
function buildDefaultMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { label: '文件', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
    buildViewSubmenu()
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function buildAppMenu(): void {
  if (process.platform !== 'darwin') return
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          id: 'updater',
          label: updaterLabel,
          enabled: updaterEnabled,
          click: () => { checkForUpdateNow(true).catch(() => {}) }
        },
        { label: '打开下载页面…', click: () => { openReleasesPage() } },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        {
          id: 'restart-app',
          label: '重启',
          click: () => {
            if (hasPendingUpdate()) {
              applyUpdate()
            } else {
              app.relaunch()
              app.quit()
            }
          }
        },
        { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    buildViewSubmenu(),
    {
      label: '窗口',
      role: 'window',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' }
      ]
    }
  ]
  appMenu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(appMenu)
}

function configureAboutPanel(): void {
  const hotInfo = getHotRuntimeInfo()
  app.setAboutPanelOptions(
    buildAboutPanelOptions({
      applicationName: app.name,
      version: hotInfo.version,
      shellVersion: hotInfo.shellVersion,
      isHotUpdated: hotInfo.isHotUpdated
    })
  )
}

function setupMenu(): void {
  configureAboutPanel()
  if (process.platform === 'darwin') buildAppMenu()
  else buildDefaultMenu()
}

function updateMenuForState(e: UpdaterEvent): void {
  if (process.platform !== 'darwin') return
  let label = `检查更新… (v${getMirVersion()}) ✓`
  let enabled = true
  if (e.status === 'checking') {
    label = '正在检查更新…'
    enabled = false
  } else if (e.status === 'available' || e.status === 'downloading') {
    label = `正在下载 v${e.version ?? ''}… ${e.progress ?? 0}%`
    enabled = false
  } else if (e.status === 'extracting') {
    label = `正在解压 v${e.version ?? ''}…`
    enabled = false
  } else if (e.status === 'ready') {
    label = `更新已就绪 (v${e.version ?? ''}) — 点击重启`
    enabled = true
  }
  if (label === updaterLabel && enabled === updaterEnabled) return
  updaterLabel = label
  updaterEnabled = enabled
  // Rebuild the whole menu — reliably updates when menu is closed.
  buildAppMenu()
  // Also try in-place mutation for when the menu is currently open.
  const item = appMenu?.getMenuItemById('updater')
  if (item) {
    item.label = label
    item.enabled = enabled
  }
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
  const win = new BrowserWindow({
    width: restored.width ?? DEFAULT_WINDOW_WIDTH,
    height: restored.height ?? DEFAULT_WINDOW_HEIGHT,
    ...(restored.x !== undefined && restored.y !== undefined ? { x: restored.x, y: restored.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    titleBarStyle: 'hiddenInset',
    ...(existsSync(ICON_PATH) ? { icon: ICON_PATH } : {}),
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
  // is patched before any page script in the embedded browser runs, and disable
  // backgroundThrottling so hidden/background webview tabs (e.g. IM/mail/music)
  // keep running timers, WebSockets, and title updates without sleeping.
  win.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.preload = join(getActiveOutRoot(), 'preload/webview.js')
    webPreferences.backgroundThrottling = false
  })

  // Belt-and-suspenders: also ensure backgroundThrottling is disabled right
  // after the guest WebContents is attached to the embedder.
  win.webContents.on('did-attach-webview', (_event, wc) => {
    if (!wc.isDestroyed()) {
      wc.setBackgroundThrottling(false)
    }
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
    webContents.setBackgroundThrottling(false)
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
    // Re-assert backgroundThrottling=false after navigations/crashes in case a
    // renderer swap resets WebContents throttling state.
    webContents.on('did-finish-load', () => {
      if (!webContents.isDestroyed()) webContents.setBackgroundThrottling(false)
    })
  }
})

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && existsSync(ICON_PATH)) {
    // Optional chaining: since Electron 44 `app.dock` is typed `Dock | undefined`
    // (it only exists on macOS, which the platform check above already covers).
    app.dock?.setIcon(nativeImage.createFromPath(ICON_PATH))
  }

  setupBrowserSession()
  setupMenu()
  setupIpcHandlers()
  void warmupShellPath()
  void initScheduler().catch((err) => {
    console.warn('[scheduler] initScheduler failed:', err)
  })
  registerPluginProtocol()
  registerDocPreviewProtocol()
  await initMainPlugins()
  createWindow()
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
  // Persist the window geometry so the next launch restores it. Done before the
  // preventDefault() branch below because that path re-enters before-quit.
  flushWindowState()
  // Kill every PTY child process so no shells outlive the app.
  killAllPtyProcesses()
  stopScheduler()
  shutdownAssistantBridge()
  shutdownRemote()
  shutdownAcp()
  if (isApplyingUpdate) return
  if (process.platform !== 'darwin') return
  if (!hasPendingUpdate()) return
  event.preventDefault()
  isApplyingUpdate = true
  performPendingUpdate(false)
  app.quit()
})
