/**
 * webview 休眠控制器（主进程）。
 *
 * 渲染层上报每个 `<webview>` guest 的两件事实：DOM 是否可见、标签是否勾了「不休眠」；
 * 主进程再叠加「主窗口是否处于前台」，用纯函数 decideActivityMode() 算出该 guest 是
 * `run`（全速）还是 `sleep`（页面定时器挂起），然后**通过 guest IPC 通知 preload 的计时器垫片**。
 *
 * 为什么集中在主进程裁决：
 *   - 主窗口的 minimize / blur 只有主进程拿得到（主窗口 renderer 自己 `backgroundThrottling:false`，
 *     它的 `document.visibilityState` 永远是 visible，渲染层判断不了失焦/最小化）；
 *   - 窗口失焦时只需要一次遍历重算，不必让渲染层每个标签各自重发。
 *
 * 为什么是「页面内计时器休眠」而不是 setBackgroundThrottling / CDP 冻结（实测结论，见
 * src/shared/webviewThrottle.ts 顶部注释与结单数据表）：
 *   - `setBackgroundThrottling(true)` 对 guest 无效（Electron 接管 guest 的 Page Visibility，
 *     CSS 隐藏不改变 guest 的 visibilityState），`setBackgroundThrottling(false)` 还不可逆，
 *     会把 guest 永久钉在 120Hz rAF 上——**所以这里一次都不调它**；
 *   - CDP `Page.setWebLifecycleState('frozen')` 对内部可见的页面返回 ok 但无效果，
 *     而且会和 assistant 的 CDP 附着（browserInspector）/ DevTools 抢会话；
 *   - 计时器垫片不抢 CDP、不重载、不销毁 guest：休眠时取消原生定时器（CPU→0、wakeups→0），
 *     唤醒时按原周期重新挂上。
 *
 * 红线：本模块**绝不**卸载/销毁 webview、不关闭用户标签（切回必须不重载）。
 */
import { app, BrowserWindow, ipcMain, webContents, type WebContents } from 'electron'
import {
  decideActivityMode,
  formatThrottleLogLine,
  hostOfUrl,
  normalizeThrottleReport,
  WEBVIEW_SLEEP_CHANNEL,
  WEBVIEW_SLEEP_STATE_CHANNEL,
  type WebviewActivityMode,
  type WebviewLogEvent,
  type WebviewThrottleReport,
  type WebviewThrottleSource
} from '@shared/webviewThrottle'

interface GuestEntry {
  source: WebviewThrottleSource
  tabId: string
  /** 渲染层上报的兜底 host（主进程优先用 guest 自己的 URL） */
  reportedHost: string
  /** 渲染层上报的 DOM 可见性（元素自身 + 祖先未隐藏） */
  domVisible: boolean
  /** 标签「不休眠」开关 */
  keepAwake: boolean
  /** 最近一次真正下发给 guest 的模式（undefined = 还没下发过） */
  applied?: WebviewActivityMode
}

const guests = new Map<number, GuestEntry>()
/** 被 CDP 附着过的 guest（attach/detach 事件里维护，见 markWebviewCdpAttached） */
const cdpAttachedIds = new Set<number>()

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

/**
 * 日志里的 host 用「guest 自己的 URL」作为唯一来源（N4 统一口径），
 * 取不到（还在 about:blank / 非 http）时退回渲染层上报的 tab URL host，都没有就留空。
 */
function entryHost(entry: GuestEntry, wc: WebContents | null | undefined): string {
  const fromGuest = wc && !wc.isDestroyed() ? hostOfUrl(wc.getURL()) : ''
  return fromGuest || entry.reportedHost || ''
}

function log(entry: GuestEntry, id: number, event: WebviewLogEvent, host: string): void {
  console.log(
    formatThrottleLogLine(event, {
      source: entry.source,
      tabId: entry.tabId,
      host,
      webContentsId: id
    })
  )
}

/** 把模式下发给 guest 侧的计时器垫片（preload 在主世界挂的 setTimeout/setInterval 包装） */
function sendMode(wc: WebContents, mode: WebviewActivityMode): void {
  try {
    wc.send(WEBVIEW_SLEEP_CHANNEL, mode === 'sleep')
  } catch {
    /* guest 正在销毁 / 还没挂 preload：等 did-finish-load 重算时再补 */
  }
}

/**
 * 有 CDP 附着（assistant 的 browserInspector / DevTools）的 guest 不休眠：
 * 虽然休眠垫片不影响 `Runtime.evaluate` 本身（它只挂定时器，不冻结渲染进程），
 * 但被调试的页面代码很可能在等定时器（`awaitPromise:true` 会挂死），且它们本来就少而短命
 * ——保险起见让它保持清醒。
 *
 * 两个信号都要看：
 *   - `cdpAttachedIds`：attach/detach 事件里显式记的（事件回调里 `isAttached()` 的时机不保证）；
 *   - `wc.debugger.isAttached()`：只读查询（绝不 attach/detach，不抢会话）。
 */
function isCdpAttached(wc: WebContents | null | undefined): boolean {
  try {
    if (!wc || wc.isDestroyed()) return false
    if (cdpAttachedIds.has(wc.id)) return true
    return wc.debugger?.isAttached?.() === true
  } catch {
    return false
  }
}

/**
 * 标记某个 guest 被 CDP 附着 / 脱离，并**立刻重算**它的运行模式。
 * 由 index.ts 的 webview 分支挂在 `webContents.debugger` 的 attach / detach 事件上，
 * 保证任何附着方（browserInspector、DevTools）都能让已休眠的 guest 立即醒来
 * （否则 `mir_browser_eval` 遇到依赖定时器的表达式会挂死）。
 * 注意：这里只记状态 + 重算，**不**做 attach/detach。
 */
export function markWebviewCdpAttached(webContentsId: number, attached: boolean): void {
  if (attached) cdpAttachedIds.add(webContentsId)
  else cdpAttachedIds.delete(webContentsId)
  reapplyWebviewThrottle(webContentsId)
}

/** 单个 guest 的模式裁决（可见性 × 不休眠，再叠上 CDP 附着保护） */
function decideEntryMode(entry: GuestEntry, wc: WebContents | null | undefined): WebviewActivityMode {
  if (isCdpAttached(wc)) return 'run'
  return decideActivityMode(entry.domVisible && windowActive, entry.keepAwake)
}

/** 应用（幂等）一个 guest 的运行模式；模式没变就什么都不做、也不打日志 */
function applyEntry(id: number, entry: GuestEntry, force = false): void {
  const wc = webContents.fromId(id)
  // N1：只允许操作真正的 webview guest（伪造/串号的 webContentsId 不得越权去动主窗口或远程内容）
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') {
    guests.delete(id)
    return
  }
  const mode = decideEntryMode(entry, wc)
  if (!force && entry.applied === mode) return
  const prev = entry.applied
  entry.applied = mode
  sendMode(wc, mode)
  // 只有「模式真的变了」才打日志（首次 mount 只打 mount；导航后 force 重下发不变就不打）
  if (prev !== undefined && prev !== mode) {
    log(entry, id, mode === 'sleep' ? 'sleep' : 'wake', entryHost(entry, wc))
  }
}

/** guest 重建 / 导航后重新落地当前决策（页面重新加载后主世界的垫片需要重新休眠一次） */
export function reapplyWebviewThrottle(webContentsId: number): void {
  const entry = guests.get(webContentsId)
  if (!entry) return
  applyEntry(webContentsId, entry, true)
}

/** guest 已销毁 → 清掉映射（避免 webContentsId 复用后串状态 / 映射无界增长） */
export function forgetWebviewThrottle(webContentsId: number): void {
  cdpAttachedIds.delete(webContentsId)
  const entry = guests.get(webContentsId)
  if (!entry) return
  guests.delete(webContentsId)
  log(entry, webContentsId, 'unmount', entryHost(entry, webContents.fromId(webContentsId) ?? null))
}

function onReport(report: WebviewThrottleReport): void {
  const id = report.webContentsId
  const wc = webContents.fromId(id)
  // N1：越权目标（主窗口 renderer / 远程内容 / 非 webview）直接丢弃，绝不入表也不打日志
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return

  if (report.kind === 'unmount') {
    const entry = guests.get(id)
    guests.delete(id)
    if (entry) log(entry, id, 'unmount', entryHost(entry, wc))
    // guest 还在但图标已摘（组件卸载）：让它回到清醒状态，别再带着休眠垫片跑
    sendMode(wc, 'run')
    return
  }
  const prev = guests.get(id)
  const entry: GuestEntry = {
    source: report.source,
    tabId: report.tabId,
    reportedHost: report.host,
    domVisible: report.visible === true,
    keepAwake: report.keepAwake === true,
    applied: prev?.applied
  }
  guests.set(id, entry)
  if (!prev || report.kind === 'mount') log(entry, id, 'mount', entryHost(entry, wc))
  applyEntry(id, entry)
}

function refreshAllForWindowState(): void {
  for (const [id, entry] of [...guests]) applyEntry(id, entry)
}

/** 该 guest 当前是否处于休眠（guest preload 启动时同步查询，页面脚本跑起来之前就要生效） */
function isAsleep(webContentsId: number): boolean {
  const entry = guests.get(webContentsId)
  if (!entry) return false
  const wc = webContents.fromId(webContentsId)
  if (entry.applied) return entry.applied === 'sleep' && !isCdpAttached(wc)
  return decideEntryMode(entry, wc) === 'sleep'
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

  // guest preload 的同步查询：只回一个布尔，无副作用
  ipcMain.on(WEBVIEW_SLEEP_STATE_CHANNEL, (event) => {
    try {
      event.returnValue = isAsleep(event.sender.id)
    } catch {
      event.returnValue = false
    }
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

/** 仅供自测 / 排障：某个 guest 当前下发的模式 */
export function trackedGuestMode(webContentsId: number): WebviewActivityMode | undefined {
  return guests.get(webContentsId)?.applied
}
