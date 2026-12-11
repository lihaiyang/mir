/**
 * 后台静默浏览器控制与网络抓包引擎（基于 Electron CDP `webContents.debugger`）：
 *
 * - 默认新建隐藏的后台 BrowserWindow（`show: false`, `partition: 'persist:browser'`），
 *   与 MIR 内置浏览器共享 Cookie/登录态，且绝不抢占桌面焦点或切换当前视图。
 * - 支持按需附着到任意已打开的 `<webview>` 标签页进行抓包与逆向分析，同样不抢焦点。
 * - 为每个受控 `webContentsId` 维护环形网络请求缓冲区（最近 500 条）与 WebSocket 帧缓存，
 *   支持按条件过滤查询、按需拉取 `Network.getResponseBody` 与 JS 调用栈（initiator）。
 */
import { BrowserWindow, webContents, type WebContents } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isRegisteredWebContents, resolveTabTargetSpec, tabIdOfWebContents, tabNoOfWebContents, type TabTargetSpec } from './tabTargets'
import { getStore } from '../store'
import {
  selectBgBrowserWindowsToEvictForLimit,
  selectIdleBgBrowserWindows,
  type BgBrowserEvictCandidate,
  type BgBrowserLimitConfig
} from './browserPool'

/**
 * 标签引用：`{ kind: 'no', no }`（按编号，`target: "#3"`）或 `{ kind: 'id', id }`
 * （裸 webContentsId，旧参数 `targetId`）。来源区分在 bridge 层完成，见
 * tabTargets.ts 的 TabTargetSpec 注释 —— 两种写法绝不互相回退。
 */
export type TargetRef = TabTargetSpec | null | undefined

const MAX_NETWORK_ENTRIES = 500
const MAX_WS_FRAMES = 200
const SCREENSHOT_DIR = join(homedir(), '.mir', 'screenshots')
const DEFAULT_BG_BROWSER_MAX_WINDOWS = 5
const DEFAULT_BG_BROWSER_IDLE_MINUTES = 30
const IDLE_SWEEP_INTERVAL_MS = 60_000

export interface NetworkEntry {
  requestId: string
  url: string
  method: string
  resourceType?: string
  requestHeaders?: Record<string, unknown>
  postData?: string
  initiator?: unknown
  timestamp: number
  status?: number
  statusText?: string
  mimeType?: string
  responseHeaders?: Record<string, unknown>
  encodedDataLength?: number
  finished?: boolean
  failed?: boolean
  errorText?: string
}

export interface WsFrameEntry {
  requestId: string
  direction: 'sent' | 'received'
  payloadData: string
  timestamp: number
}

interface TargetState {
  id: number
  kind: 'background' | 'webview'
  win?: BrowserWindow
  destroying?: boolean
  creating?: boolean
  createdAt: number
  lastActiveAt: number
  attached: boolean
  requests: NetworkEntry[]
  requestMap: Map<string, NetworkEntry>
  wsFrames: WsFrameEntry[]
}

const targets = new Map<number, TargetState>()
let defaultTargetId: number | null = null
let idleSweepTimer: ReturnType<typeof setInterval> | null = null

function clampPoolNumber(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return fallback
  const rounded = Math.round(n)
  if (rounded <= 0) return 0
  if (rounded > max) return max
  return rounded
}

function readBgBrowserLimits(): BgBrowserLimitConfig {
  try {
    const rawSettings = getStore().get('settings') as Record<string, unknown> | undefined
    return {
      maxWindows: clampPoolNumber(
        rawSettings?.mirBgBrowserMaxWindows,
        20,
        DEFAULT_BG_BROWSER_MAX_WINDOWS
      ),
      idleMinutes: clampPoolNumber(
        rawSettings?.mirBgBrowserIdleMinutes,
        240,
        DEFAULT_BG_BROWSER_IDLE_MINUTES
      )
    }
  } catch {
    return {
      maxWindows: DEFAULT_BG_BROWSER_MAX_WINDOWS,
      idleMinutes: DEFAULT_BG_BROWSER_IDLE_MINUTES
    }
  }
}

function toEvictCandidates(): BgBrowserEvictCandidate[] {
  const result: BgBrowserEvictCandidate[] = []
  for (const state of targets.values()) {
    if (state.destroying) continue
    const visible =
      state.kind === 'background'
        ? Boolean(state.win && !state.win.isDestroyed() && state.win.isVisible())
        : true
    result.push({
      id: state.id,
      kind: state.kind,
      lastActiveAt: state.lastActiveAt,
      visible,
      creating: state.creating
    })
  }
  return result
}

function destroyBackgroundTargetById(id: number): void {
  const state = targets.get(id)
  if (!state || state.kind !== 'background') return
  const wc = webContents.fromId(id)
  if (wc && !wc.isDestroyed()) {
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      // ignore
    }
  }
  targets.delete(id)
  if (defaultTargetId === id) defaultTargetId = null
  if (state.win && !state.win.isDestroyed()) {
    try {
      state.destroying = true
      state.win.destroy()
    } catch {
      // ignore
    }
  }
}

function enforceBgBrowserLimit(reserveSlots = 0): void {
  const { maxWindows } = readBgBrowserLimits()
  if (maxWindows <= 0) return
  const toClose = selectBgBrowserWindowsToEvictForLimit(toEvictCandidates(), maxWindows, reserveSlots)
  for (const id of toClose) {
    destroyBackgroundTargetById(id)
  }
}

function sweepIdleBgBrowsers(): void {
  const { idleMinutes } = readBgBrowserLimits()
  if (idleMinutes <= 0) return
  const toClose = selectIdleBgBrowserWindows(toEvictCandidates(), idleMinutes, Date.now())
  for (const id of toClose) {
    destroyBackgroundTargetById(id)
  }
}

function ensureIdleSweepTimer(): void {
  if (idleSweepTimer) return
  idleSweepTimer = setInterval(() => {
    sweepIdleBgBrowsers()
  }, IDLE_SWEEP_INTERVAL_MS)
  if (typeof (idleSweepTimer as { unref?: () => void }).unref === 'function') {
    ;(idleSweepTimer as { unref: () => void }).unref()
  }
}

export function onBrowserInspectorSettingsUpdated(): void {
  enforceBgBrowserLimit(0)
  sweepIdleBgBrowsers()
}

function ensureAttached(wc: WebContents, state: TargetState): void {
  if (state.attached) return
  if (!wc.debugger.isAttached()) {
    wc.debugger.attach('1.3')
  }
  state.attached = true

  wc.debugger.on('message', (_event, method, params: Record<string, unknown>) => {
    if (method === 'Network.requestWillBeSent') {
      const requestId = String(params.requestId || '')
      const req = (params.request as Record<string, unknown>) || {}
      if (!requestId) return
      const entry: NetworkEntry = {
        requestId,
        url: String(req.url || ''),
        method: String(req.method || 'GET'),
        resourceType: typeof params.type === 'string' ? params.type : undefined,
        requestHeaders: req.headers as Record<string, unknown> | undefined,
        postData: typeof req.postData === 'string' ? req.postData : undefined,
        initiator: params.initiator,
        timestamp: Date.now()
      }
      state.requests.push(entry)
      state.requestMap.set(requestId, entry)
      if (state.requests.length > MAX_NETWORK_ENTRIES) {
        const dropped = state.requests.shift()
        if (dropped) state.requestMap.delete(dropped.requestId)
      }
      return
    }

    if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId || '')
      const res = (params.response as Record<string, unknown>) || {}
      const entry = state.requestMap.get(requestId)
      if (entry) {
        entry.status = typeof res.status === 'number' ? res.status : undefined
        entry.statusText = typeof res.statusText === 'string' ? res.statusText : undefined
        entry.mimeType = typeof res.mimeType === 'string' ? res.mimeType : undefined
        entry.responseHeaders = res.headers as Record<string, unknown> | undefined
      }
      return
    }

    if (method === 'Network.loadingFinished') {
      const requestId = String(params.requestId || '')
      const entry = state.requestMap.get(requestId)
      if (entry) {
        entry.finished = true
        entry.encodedDataLength = typeof params.encodedDataLength === 'number' ? params.encodedDataLength : undefined
      }
      return
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId || '')
      const entry = state.requestMap.get(requestId)
      if (entry) {
        entry.failed = true
        entry.errorText = typeof params.errorText === 'string' ? params.errorText : undefined
      }
      return
    }

    if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      const requestId = String(params.requestId || '')
      const resp = (params.response as Record<string, unknown>) || {}
      state.wsFrames.push({
        requestId,
        direction: method === 'Network.webSocketFrameSent' ? 'sent' : 'received',
        payloadData: String(resp.payloadData || '').slice(0, 4000),
        timestamp: Date.now()
      })
      if (state.wsFrames.length > MAX_WS_FRAMES) {
        state.wsFrames.shift()
      }
    }
  })

  wc.debugger.on('detach', () => {
    state.attached = false
  })

  void wc.debugger.sendCommand('Network.enable', { maxPostDataSize: 65536 }).catch(() => {})
  void wc.debugger.sendCommand('Runtime.enable').catch(() => {})
}

/**
 * 把目标归一成 `{ wc, state }`。
 *
 * 安全边界（H2）：只有以下两种目标可以被**附着**（= 允许 `debugger` 注入与 eval）：
 * 1. 已经在 `targets` 里受控的目标（后台 BrowserWindow 标签 / 之前显式 attach 过的 webview）；
 * 2. 渲染侧**登记过的 `<webview>`**（`wc.getType() === 'webview'` 且出现在
 *    tabTargets 登记表里）——这就是「按 `#N` 引用工作区标签」需要的那一类。
 *
 * 其余一律报错并提示先 attach：主窗口 renderer（`getType() === 'window'`）、插件授权窗、
 * 独立网页、以及任何未登记的裸 wcId 都不能被静默附着 —— 否则模型只需传一个数字就能在
 * 主 UI 上下文里跑 JS。`kind` 由 wc 类型推导，不再硬编码 `'webview'`。
 */
function resolveTarget(targetId?: number, ref?: TargetRef): { wc: WebContents; state: TargetState } {
  // `ref` 优先，且语义由 spec.kind 决定：编号查不到会在这里抛「未找到编号 #N」，不回退裸 wcId。
  let id: number | undefined
  if (ref) id = resolveTabTargetSpec(ref)
  if (id === undefined) id = targetId ?? defaultTargetId ?? undefined
  if (!id) {
    throw new Error(
      '尚未打开或附着任何受控浏览器标签页：请先调用 mir_browser_open，或用 target="#N" 引用工作区里已登记的标签'
    )
  }
  const wc = webContents.fromId(id)
  if (!wc || wc.isDestroyed()) {
    targets.delete(id)
    if (defaultTargetId === id) defaultTargetId = null
    throw new Error('目标浏览器标签页已关闭或不存在（可用 mir_browser_targets 查看当前可用编号）')
  }

  const existing = targets.get(id)
  if (existing) {
    existing.lastActiveAt = Date.now()
    ensureAttached(wc, existing)
    return { wc, state: existing }
  }

  const type = wc.getType()
  if (type !== 'webview' || !isRegisteredWebContents(id)) {
    throw new Error(
      '该目标未附着且不允许按需附着：只能按编号引用工作区里已登记过的标签，或先调用 mir_browser_attach 显式附着'
    )
  }

  const now = Date.now()
  const state: TargetState = {
    id,
    kind: type === 'webview' ? 'webview' : 'background',
    createdAt: now,
    lastActiveAt: now,
    attached: false,
    requests: [],
    requestMap: new Map(),
    wsFrames: []
  }
  targets.set(id, state)
  wc.once('destroyed', () => {
    targets.delete(id)
    if (defaultTargetId === id) defaultTargetId = null
  })
  ensureAttached(wc, state)
  return { wc, state }
}

export interface BrowserTargetInfo {
  targetId: number
  /** 全局标签编号 `#N`（未登记的 webview / 后台窗口为 null）。 */
  no: number | null
  /** 编号对应的标签 id（渲染进程 tabs.ts 的 Tab.id）。 */
  tabId?: string
  kind: 'background' | 'webview'
  attached: boolean
  active: boolean
  visible: boolean
  url: string
  title: string
  capturedRequests: number
}

export function listBrowserTargets(): BrowserTargetInfo[] {
  const result: BrowserTargetInfo[] = []

  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue
    const tracked = targets.get(wc.id)
    const isWebview = wc.getType() === 'webview'
    if (!tracked && !isWebview) continue
    const no = tabNoOfWebContents(wc.id)
    const tabId = tabIdOfWebContents(wc.id)
    result.push({
      targetId: wc.id,
      no,
      ...(tabId ? { tabId } : {}),
      kind: tracked?.kind ?? (isWebview ? 'webview' : 'background'),
      attached: Boolean(tracked?.attached),
      active: wc.id === defaultTargetId,
      visible: tracked?.kind === 'background' ? Boolean(tracked.win && !tracked.win.isDestroyed() && tracked.win.isVisible()) : true,
      url: wc.getURL(),
      title: wc.getTitle(),
      capturedRequests: tracked?.requests.length ?? 0
    })
  }
  return result
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('URL 不能为空')
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

async function navigateWithTimeout(wc: WebContents, rawUrl: string, timeoutMs = 12_000): Promise<void> {
  const url = normalizeUrl(rawUrl)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let domTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(maxTimer)
      if (domTimer) clearTimeout(domTimer)
      wc.removeListener('did-finish-load', onFinish)
      wc.removeListener('dom-ready', onDomReady)
      wc.removeListener('did-fail-load', onFail)
      if (err) reject(err)
      else resolve()
    }

    const onFinish = (): void => finish()
    const onDomReady = (): void => {
      // dom-ready 后最多再等 1.5s 让首屏接口发出，避免被慢广告/长轮询拖死
      domTimer = setTimeout(() => finish(), 1500)
    }
    const onFail = (_e: unknown, errorCode: number, errorDescription: string, _validatedUrl: string, isMainFrame: boolean): void => {
      if (!isMainFrame || errorCode === -3) return
      finish(new Error(`页面加载失败 (${errorCode}): ${errorDescription}`))
    }

    const maxTimer = setTimeout(() => finish(), timeoutMs)

    wc.on('did-finish-load', onFinish)
    wc.on('dom-ready', onDomReady)
    wc.on('did-fail-load', onFail)

    wc.loadURL(url).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/ERR_ABORTED|-3/.test(msg)) {
        finish(err instanceof Error ? err : new Error(msg))
      }
    })
  })
}

export async function openBackgroundTab(url: string, targetId?: number, ref?: TargetRef): Promise<{
  targetId: number
  url: string
  title: string
  loading: boolean
}> {
  if (targetId !== undefined || Boolean(ref)) {
    const { wc, state } = resolveTarget(targetId, ref)
    state.lastActiveAt = Date.now()
    await navigateWithTimeout(wc, url)
    defaultTargetId = wc.id
    return { targetId: wc.id, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading() }
  }

  // 新建前按上限预留 1 个槽位，淘汰最久未用的隐藏后台窗口
  enforceBgBrowserLimit(1)
  ensureIdleSweepTimer()

  const win = new BrowserWindow({
    show: false,
    paintWhenInitiallyHidden: true,
    width: 1280,
    height: 800,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: 'persist:browser',
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })

  const wc = win.webContents
  wc.setUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  )

  const now = Date.now()
  const state: TargetState = {
    id: wc.id,
    kind: 'background',
    win,
    creating: true,
    createdAt: now,
    lastActiveAt: now,
    attached: false,
    requests: [],
    requestMap: new Map(),
    wsFrames: []
  }
  targets.set(wc.id, state)
  defaultTargetId = wc.id

  win.on('close', (e) => {
    if (!state.destroying) {
      e.preventDefault()
      win.hide()
    }
  })

  wc.once('destroyed', () => {
    targets.delete(wc.id)
    if (defaultTargetId === wc.id) defaultTargetId = null
  })

  try {
    ensureAttached(wc, state)
    await navigateWithTimeout(wc, url)
    state.lastActiveAt = Date.now()
    return { targetId: wc.id, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading() }
  } finally {
    state.creating = false
  }
}

export function attachExistingTarget(targetId?: number, ref?: TargetRef): {
  targetId: number
  url: string
  title: string
} {
  // 允许只给 `#N`：按 spec 语义解析（编号查不到会抛「未找到编号 #N」，绝不回退裸 wcId）
  const resolved = ref ? resolveTabTargetSpec(ref) : targetId
  if (resolved === undefined) {
    throw new Error('缺少 target（#N 标签编号）或 targetId')
  }
  const wc = webContents.fromId(resolved)
  if (!wc || wc.isDestroyed()) {
    throw new Error('未找到目标浏览器标签页（可用 mir_browser_targets 查看当前可用编号）')
  }
  // 显式 attach 也只能针对 <webview> 或已受控的后台窗口，不能把主窗口 renderer 拖进来（H2）
  const type = wc.getType()
  if (!targets.has(resolved) && type !== 'webview') {
    throw new Error('只能附着到 <webview> 标签页或已受控的后台浏览器窗口')
  }
  let state = targets.get(resolved)
  const now = Date.now()
  if (!state) {
    state = {
      id: resolved,
      kind: type === 'webview' ? 'webview' : 'background',
      createdAt: now,
      lastActiveAt: now,
      attached: false,
      requests: [],
      requestMap: new Map(),
      wsFrames: []
    }
    targets.set(resolved, state)
    wc.once('destroyed', () => {
      targets.delete(resolved)
      if (defaultTargetId === resolved) defaultTargetId = null
    })
  } else {
    state.lastActiveAt = now
  }
  ensureAttached(wc, state)
  defaultTargetId = resolved
  return { targetId: resolved, url: wc.getURL(), title: wc.getTitle() }
}

export async function readTargetPage(targetId?: number, ref?: TargetRef): Promise<Record<string, unknown>> {
  const { wc } = resolveTarget(targetId, ref)
  const res = (await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => ({
      url: location.href,
      title: document.title,
      text: document.body ? document.body.innerText.slice(0, 8000) : '',
      linksCount: document.links ? document.links.length : 0
    }))()`,
    returnByValue: true,
    awaitPromise: false
  })) as { result?: { value?: unknown } }
  return { targetId: wc.id, ...(res.result?.value as Record<string, unknown>) }
}

export async function evalTargetJs(code: string, targetId?: number, ref?: TargetRef): Promise<unknown> {
  const { wc } = resolveTarget(targetId, ref)
  const res = (await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: code,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  })) as { result?: { value?: unknown; description?: string }; exceptionDetails?: { text?: string } }
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'JS 执行异常')
  }
  return { targetId: wc.id, result: res.result?.value ?? res.result?.description ?? null }
}

export function queryTargetNetwork(params: {
  targetId?: number
  ref?: TargetRef
  urlFilter?: string
  method?: string
  status?: number
  resourceType?: string
  limit?: number
}): NetworkEntry[] {
  const { state } = resolveTarget(params.targetId, params.ref)
  const q = params.urlFilter?.toLowerCase()
  const method = params.method?.toUpperCase()
  const limit = Math.max(1, Math.min(200, params.limit ?? 50))

  const filtered = state.requests.filter((r) => {
    if (q && !r.url.toLowerCase().includes(q)) return false
    if (method && r.method.toUpperCase() !== method) return false
    if (params.status !== undefined && r.status !== params.status) return false
    if (params.resourceType && r.resourceType !== params.resourceType) return false
    return true
  })

  return filtered.slice(-limit).map((r) => ({
    requestId: r.requestId,
    url: r.url,
    method: r.method,
    resourceType: r.resourceType,
    status: r.status,
    mimeType: r.mimeType,
    encodedDataLength: r.encodedDataLength,
    finished: r.finished,
    failed: r.failed,
    errorText: r.errorText,
    timestamp: r.timestamp
  }))
}

export async function getTargetNetworkDetail(requestId: string, targetId?: number, ref?: TargetRef): Promise<Record<string, unknown>> {
  const { wc, state } = resolveTarget(targetId, ref)
  const entry = state.requestMap.get(requestId)
  if (!entry) throw new Error(`未找到请求 ${requestId}`)

  let body: string | undefined
  let base64Encoded = false
  try {
    const res = (await wc.debugger.sendCommand('Network.getResponseBody', { requestId })) as {
      body?: string
      base64Encoded?: boolean
    }
    body = res.body
    base64Encoded = Boolean(res.base64Encoded)
    if (body && body.length > 24000) {
      body = `${body.slice(0, 24000)}\n\n... [响应体已截断，总长 ${body.length} 字符]`
    }
  } catch (err) {
    body = `(无法获取响应体：${err instanceof Error ? err.message : String(err)})`
  }

  return {
    ...entry,
    base64Encoded,
    responseBody: body
  }
}

export function queryTargetWsFrames(params: {
  targetId?: number
  ref?: TargetRef
  limit?: number
}): WsFrameEntry[] {
  const { state } = resolveTarget(params.targetId, params.ref)
  const limit = Math.max(1, Math.min(200, params.limit ?? 50))
  return state.wsFrames.slice(-limit)
}

export async function getTargetCookies(targetId?: number, urls?: string[], ref?: TargetRef): Promise<unknown> {
  const { wc } = resolveTarget(targetId, ref)
  const res = (await wc.debugger.sendCommand(
    'Network.getCookies',
    urls && urls.length > 0 ? { urls } : {}
  )) as { cookies?: unknown[] }
  return res.cookies ?? []
}

export async function setTargetHeaders(headers: Record<string, string>, targetId?: number, ref?: TargetRef): Promise<void> {
  const { wc } = resolveTarget(targetId, ref)
  await wc.debugger.sendCommand('Network.setExtraHTTPHeaders', { headers })
}

export function clearTargetNetwork(targetId?: number, ref?: TargetRef): void {
  const { state } = resolveTarget(targetId, ref)
  state.requests = []
  state.requestMap.clear()
  state.wsFrames = []
}

export async function captureTargetScreenshot(targetId?: number, ref?: TargetRef): Promise<{
  targetId: number
  path: string
  width: number
  height: number
}> {
  const { wc } = resolveTarget(targetId, ref)
  const image = await wc.capturePage()
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const filePath = join(SCREENSHOT_DIR, `browser-${Date.now()}.png`)
  writeFileSync(filePath, image.toPNG())
  const size = image.getSize()
  return { targetId: wc.id, path: filePath, width: size.width, height: size.height }
}

export function showBrowserTarget(targetId?: number, visible = true, ref?: TargetRef): { targetId: number; visible: boolean } {
  const { wc, state } = resolveTarget(targetId, ref)
  if (state.kind !== 'background' || !state.win || state.win.isDestroyed()) {
    return { targetId: wc.id, visible: true }
  }
  if (visible) {
    state.win.setTitle(wc.getTitle() || wc.getURL() || 'Mir Browser')
    state.win.show()
    state.win.focus()
    wc.invalidate()
    const [w, h] = state.win.getSize()
    state.win.setSize(w, h + 1)
    state.win.setSize(w, h)
  } else {
    state.win.hide()
  }
  return { targetId: wc.id, visible: state.win.isVisible() }
}

export function closeBrowserTarget(targetId?: number, ref?: TargetRef): { closed: number } {
  const { wc, state } = resolveTarget(targetId, ref)
  const id = wc.id
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch {
    // ignore
  }
  targets.delete(id)
  if (defaultTargetId === id) defaultTargetId = null
  if (state.kind === 'background' && state.win && !state.win.isDestroyed()) {
    state.destroying = true
    state.win.destroy()
  }
  return { closed: id }
}

export function shutdownBrowserInspector(): void {
  if (idleSweepTimer) {
    clearInterval(idleSweepTimer)
    idleSweepTimer = null
  }
  for (const [, state] of targets) {
    if (state.kind === 'background' && state.win && !state.win.isDestroyed()) {
      try {
        state.destroying = true
        state.win.destroy()
      } catch {
        // ignore
      }
    }
  }
  targets.clear()
  defaultTargetId = null
}
