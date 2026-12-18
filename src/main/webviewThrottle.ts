/**
 * webview 节流控制器（主进程）。
 *
 * 渲染层上报每个 `<webview>` guest 的两件事实：DOM 是否可见、标签是否勾了「不休眠」；
 * 主进程再叠加「主窗口是否处于前台」这一层，用纯函数 allowBackgroundThrottle()
 * 算出该 guest 要不要全速，然后调 `webContents.setBackgroundThrottling()`。
 *
 * 为什么集中在主进程裁决：
 *   - 主窗口的 minimize / blur 只有主进程拿得到（主窗口 renderer 自己 `backgroundThrottling:false`，
 *     它的 `document.visibilityState` 永远是 visible，渲染层判断不了失焦/最小化）；
 *   - `webContents.fromId()` 在主进程才拿得到 guest，且 setBackgroundThrottling 是主进程 API；
 *   - 窗口失焦时只需要一次遍历重算，不必让渲染层每个标签各自重发。
 *
 * 注意：本模块只管 `<webview>` guest。主窗口 renderer、终端 pty、ACP 会话等
 * 其它 webContents 的 backgroundThrottling 一律不动（ACP 流式输出 / 后台任务不能被降频）。
 */
import { app, BrowserWindow, ipcMain, webContents } from 'electron'
import {
  allowBackgroundThrottle,
  formatThrottleLogLine,
  normalizeThrottleReport,
  type WebviewThrottleReport,
  type WebviewThrottleSource
} from '@shared/webviewThrottle'

interface GuestEntry {
  source: WebviewThrottleSource
  tabId: string
  host: string
  /** 渲染层上报的 DOM 可见性（元素自身 + 祖先未隐藏） */
  domVisible: boolean
  /** 标签「不休眠」开关 */
  keepAwake: boolean
  /** 最近一次真正写进 webContents 的取值（undefined = 还没写过） */
  applied?: boolean
}

const guests = new Map<number, GuestEntry>()

let getWindowRef: () => BrowserWindow | null = () => null
let windowActive = true
let initialized = false

/** 主窗口是否「活跃」：未最小化 / 未隐藏，且 MIR 自己仍持有系统焦点 */
function computeWindowActive(): boolean {
  const win = getWindowRef()
  if (!win || win.isDestroyed()) return false
  if (win.isMinimized() || !win.isVisible()) return false
  // 失焦 → 视作隐藏（用户拍板的真值表）；但焦点在 MIR 自己的子窗口（OAuth 弹窗 / 设置窗）上时
  // 仍算活跃，否则开个登录弹窗就会把整个浏览器的后台节奏掐掉。
  return win.isFocused() || BrowserWindow.getFocusedWindow() !== null
}

function log(entry: { source: string; tabId: string; host: string }, id: number, event: 'mount' | 'unmount' | 'throttle-on' | 'throttle-off'): void {
  console.log(
    formatThrottleLogLine(event, {
      source: entry.source,
      tabId: entry.tabId,
      host: entry.host,
      webContentsId: id
    })
  )
}

/** 应用（幂等）一个 guest 的节流状态；状态没变就什么都不做、也不打日志 */
function applyEntry(id: number, entry: GuestEntry, force = false): void {
  const wc = webContents.fromId(id)
  if (!wc || wc.isDestroyed()) {
    guests.delete(id)
    return
  }
  const allow = allowBackgroundThrottle(entry.domVisible && windowActive, entry.keepAwake)
  if (!force && entry.applied === allow) return
  entry.applied = allow
  wc.setBackgroundThrottling(allow)
  log(entry, id, allow ? 'throttle-on' : 'throttle-off')
}

/** guest 重建 / 导航后重新落地当前决策（renderer swap 可能把节流状态重置回默认） */
export function reapplyWebviewThrottle(webContentsId: number): void {
  const entry = guests.get(webContentsId)
  if (!entry) return
  applyEntry(webContentsId, entry, true)
}

/** guest 已销毁 → 清掉映射（避免 webContentsId 复用后串状态 / 映射无界增长） */
export function forgetWebviewThrottle(webContentsId: number): void {
  const entry = guests.get(webContentsId)
  if (!entry) return
  guests.delete(webContentsId)
  log(entry, webContentsId, 'unmount')
}

function onReport(report: WebviewThrottleReport): void {
  const id = report.webContentsId
  if (report.kind === 'unmount') {
    // 渲染层说它已经把 <webview> 摘了；guest 可能还没销毁，先按「默认允许节流」收尾。
    const entry = guests.get(id)
    guests.delete(id)
    if (entry) log(entry, id, 'unmount')
    const wc = webContents.fromId(id)
    if (wc && !wc.isDestroyed()) wc.setBackgroundThrottling(true)
    return
  }
  const prev = guests.get(id)
  const entry: GuestEntry = {
    source: report.source,
    tabId: report.tabId,
    host: report.host,
    domVisible: report.visible === true,
    keepAwake: report.keepAwake === true,
    applied: prev?.applied
  }
  guests.set(id, entry)
  if (!prev || report.kind === 'mount') log(entry, id, 'mount')
  applyEntry(id, entry)
}

function refreshAllForWindowState(): void {
  for (const [id, entry] of [...guests]) applyEntry(id, entry)
}

/**
 * 初始化：注册 IPC + 跟踪主窗口活跃状态。
 * 必须在 `app.whenReady()` 之后、窗口创建之后调用一次。
 */
export function initWebviewThrottle(getWindow: () => BrowserWindow | null): void {
  getWindowRef = getWindow
  if (initialized) return
  initialized = true

  ipcMain.on('webview:throttle', (_e, raw: unknown) => {
    const report = normalizeThrottleReport(raw)
    if (report) onReport(report)
  })

  const sync = (): void => {
    const next = computeWindowActive()
    if (next === windowActive) return
    windowActive = next
    refreshAllForWindowState()
  }

  // 事件顺序不保证（blur 可能晚于新窗口 focus），统一推迟到下一个 tick 重新裁决，
  // 此时 isFocused()/isMinimized() 已经是新值。
  app.on('browser-window-focus', () => setImmediate(sync))
  app.on('browser-window-blur', () => setImmediate(sync))
  // macOS 关闭窗口后再 activate 会重建窗口，所以按窗口逐个挂载而不是只挂当前这个。
  const hooked = new WeakSet<BrowserWindow>()
  const hookWindow = (win: BrowserWindow | null): void => {
    if (!win || win.isDestroyed() || hooked.has(win)) return
    hooked.add(win)
    for (const ev of ['focus', 'blur', 'minimize', 'restore', 'show', 'hide', 'closed'] as const) {
      win.on(ev as 'focus', () => setImmediate(sync))
    }
  }
  app.on('browser-window-created', (_e, win) => {
    hookWindow(win)
    setImmediate(sync)
  })
  hookWindow(getWindow())
  windowActive = computeWindowActive()
}

/** 仅供自测 / 排障：当前跟踪中的 guest 数量 */
export function trackedGuestCount(): number {
  return guests.size
}
