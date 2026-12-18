/**
 * 受控网页标签页（`<webview>`）的 CDP 控制与网络抓包引擎（基于 Electron CDP
 * `webContents.debugger`）：
 *
 * - 只作用于 MIR 工作区里已登记的 `<webview>` 标签页（`#N` → webContentsId，见
 *   tabTargets.ts）。**不再新建隐藏后台 BrowserWindow**：Mirai 打开网页统一走
 *   `mir_open_web` 落在 mir-workspace 标签页（默认后台打开不抢前台），再由
 *   `mir_browser_*` 按 `#N` 抓包/读正文。
 * - 附着有两条路：① **登记即附着**（`attachRegisteredTarget`）——AI 新建的标签在
 *   首屏导航前就 `Network.enable`，所以首屏请求也进缓冲区（旧 `openBackgroundTab` 的能力）；
 *   ② **按需附着**（`resolveTarget`）——其余情况等第一次 `mir_browser_*` 才 attach。
 * - 支持按需附着到任意已登记的 `<webview>` 标签页进行抓包与逆向分析，不抢焦点。
 * - 为每个受控 `webContentsId` 维护环形网络请求缓冲区（最近 500 条）与 WebSocket 帧缓存，
 *   支持按条件过滤查询、按需拉取 `Network.getResponseBody` 与 JS 调用栈（initiator）。
 */
import { webContents, type WebContents } from 'electron'
import { markWebviewCdpAttached } from '../webviewThrottle'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isRegisteredWebContents, resolveTabTargetSpec, tabIdOfWebContents, tabNoOfWebContents, tabOriginOfWebContents, type TabTargetOrigin, type TabTargetSpec } from './tabTargets'

/**
 * 标签引用：`{ kind: 'no', no }`（按编号，`target: "#3"`）或 `{ kind: 'id', id }`
 * （裸 webContentsId，旧参数 `targetId`）。来源区分在 bridge 层完成，见
 * tabTargets.ts 的 TabTargetSpec 注释 —— 两种写法绝不互相回退。
 */
export type TargetRef = TabTargetSpec | null | undefined

/**
 * 浏览器工具的目标访问策略。
 *
 * 硬隔离：默认只能操作**归属 assistant 的标签**（Mirai 经 `mir_open_web` 自己开的）。
 * 用户自己的标签（工作区里用户手动新建的浏览器标签 `origin: 'user'`、默认浏览器 / 浏览器项目 /
 * 独立网页 / 预览 webview 等未登记 webview `origin: 'foreign'`）默认**既不可见也不可操作**；
 * 只有用户明确要求时，调用方才传 `includeForeign: true` 把范围放开。
 */
export interface TargetAccessOptions {
  includeForeign?: boolean
}

const MAX_NETWORK_ENTRIES = 500
const MAX_WS_FRAMES = 200
const SCREENSHOT_DIR = join(homedir(), '.mir', 'screenshots')
/** 等 `Network.enable` / `Runtime.enable` 回执的上限：附着绝不能把登记 IPC 拖死（真机上通常毫秒级） */
const CDP_ENABLE_TIMEOUT_MS = 800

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
  kind: 'webview'
  createdAt: number
  lastActiveAt: number
  attached: boolean
  requests: NetworkEntry[]
  requestMap: Map<string, NetworkEntry>
  wsFrames: WsFrameEntry[]
  /** `Network.enable` / `Runtime.enable` 的就绪 Promise（重复调用拿同一个，导航前可 await） */
  enableReady?: Promise<void>
}

const targets = new Map<number, TargetState>()

function createTargetState(id: number): TargetState {
  const now = Date.now()
  return {
    id,
    kind: 'webview',
    createdAt: now,
    lastActiveAt: now,
    attached: false,
    requests: [],
    requestMap: new Map(),
    wsFrames: []
  }
}

/** 建（或取回）某个 webContents 的受控状态，并挂上它的 destroyed 清理。 */
function ensureTargetState(wc: WebContents): TargetState {
  const existing = targets.get(wc.id)
  if (existing) return existing
  const state = createTargetState(wc.id)
  targets.set(wc.id, state)
  wc.once('destroyed', () => {
    targets.delete(wc.id)
  })
  return state
}

/**
 * 等一组 CDP 命令回执，带短超时（只用于「附着是否已就绪」的判定，不阻塞太久）。
 */
function waitForCdpCommands(cmds: Promise<unknown>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CDP_ENABLE_TIMEOUT_MS)
    // 自测 / CLI 场景下不要把这个定时器变成「进程不肯退出」的理由
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
  return Promise.race([Promise.all(cmds).then(() => undefined), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 附着到 `wc` 并把 `Network.enable` 发出去。返回的 Promise 在一条 CDP 回执就绪
 * （或短超时）后 settle —— 「登记即附着」的调用方要 await 它，才能保证
 * `Network.enable` 真的先于首屏导航生效。已附着则直接 resolve。
 */
function ensureAttached(wc: WebContents, state: TargetState): Promise<void> {
  if (state.enableReady) return state.enableReady
  if (!wc.debugger.isAttached()) {
    wc.debugger.attach('1.3')
  }
  // 立刻通知 webview 休眠控制器「这个 guest 被 CDP 附着了」→ 让它马上转 run。
  // Electron 的 Debugger 没有 'attach' 事件（只有 'detach'/'message'），所以只能在这里补一刀：
  // 否则已休眠的 guest 上 `Runtime.evaluate({awaitPromise:true})` 遇到依赖定时器的表达式会挂死。
  markWebviewCdpAttached(wc.id, true)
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
    state.enableReady = undefined
  })

  state.enableReady = waitForCdpCommands([
    wc.debugger.sendCommand('Network.enable', { maxPostDataSize: 65536 }).catch(() => {}),
    wc.debugger.sendCommand('Runtime.enable').catch(() => {})
  ])
  return state.enableReady
}

/**
 * 把目标归一成 `{ wc, state }`。
 *
 * 安全边界（H2）：只有以下两种目标可以被**附着**（= 允许 `debugger` 注入与 eval）：
 * 1. 已经在 `targets` 里受控的目标（之前显式 attach 过的 `<webview>`）；
 * 2. 渲染侧**登记过的 `<webview>`**（`wc.getType() === 'webview'` 且出现在
 *    tabTargets 登记表里）——这就是「按 `#N` 引用工作区标签」需要的那一类。
 *
 * 其余一律报错并提示先 attach：主窗口 renderer（`getType() === 'window'`）、插件授权窗、
 * 独立网页、以及任何未登记的裸 wcId 都不能被静默附着 —— 否则模型只需传一个数字就能在
 * 主 UI 上下文里跑 JS。`kind` 由 wc 类型推导，不再硬编码 `'webview'`。
 *
 * 缺 `target` 时**不再回退到任何「默认/后台」窗口**：必须先 `mir_open_web` 拿到 `#N`。
 */
function resolveTarget(
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): { wc: WebContents; state: TargetState } {
  // `ref` 优先，且语义由 spec.kind 决定：编号查不到会在这里抛「未找到编号 #N」，不回退裸 wcId。
  let id: number | undefined
  if (ref) id = resolveTabTargetSpec(ref)
  if (id === undefined) id = targetId
  if (!id) {
    throw new Error(
      '未指定目标标签页：请先调用 mir_open_web 在 mir-workspace 打开网页标签页拿到 #N，或用 mir_browser_targets 查看当前可用编号，再传 target="#N"'
    )
  }
  const wc = webContents.fromId(id)
  if (!wc || wc.isDestroyed()) {
    targets.delete(id)
    throw new Error('目标浏览器标签页已关闭或不存在（可用 mir_browser_targets 查看当前可用编号）')
  }

  // 归属隔离闸（默认拒绝）：不是 Mirai 自己打开的标签就不允许被操作。
  // 用户自己的标签（origin 'user'）与未登记的外部 webview（origin 'foreign'）都在这里被拦下。
  // 注意：已受控目标先过归属闸（它们早就过了类型闸）；未受控目标先走「未附着 / 非 webview」闸，
  // 两道闸都必预通过，任一道不过都拒绝（两道闸各自保持可被单测命中）。
  const origin = tabOriginOfWebContents(id)
  const originAllowed = origin === 'assistant' || opts?.includeForeign === true

  const existing = targets.get(id)
  if (existing) {
    if (!originAllowed) throw new Error(foreignTargetDeniedMessage(id, origin))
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
  if (!originAllowed) throw new Error(foreignTargetDeniedMessage(id, origin))

  const state = ensureTargetState(wc)
  state.lastActiveAt = Date.now()
  ensureAttached(wc, state)
  return { wc, state }
}

/** 非 assistant 归属目标的拒绝说明（把「为什么被拒」与「怎么才放行」说清楚）。 */
function foreignTargetDeniedMessage(id: number, origin: TabTargetOrigin): string {
  const no = tabNoOfWebContents(id)
  const label = no === null ? '未登记的 <webview>（用户自己的浏览器面板 / 独立网页 / 预览页）' : `#${no}`
  return (
    `拒绝操作 ${label}：该标签不属于 Mirai（origin=${origin}），默认既不可见也不可操作。` +
    'Mirai 只能操作自己经 mir_open_web 打开的标签；' +
    '若用户明确要求操作默认浏览器 / 用户浏览器项目里的标签，请让用户确认后再传 includeForeign: true' +
    '（mir_browser_targets 也要带 includeForeign: true 才能看到这些目标）。'
  )
}

/**
 * 「登记即附着」：标签编号一登记成功，主进程就主动给这个 `<webview>` 挂上 CDP 抓包
 * （`assistant:tab-register` 且渲染侧带了 `attach` 标记时调用）。
 *
 * 为什么需要它：旧 `openBackgroundTab` 在导航前就 `ensureAttached`（`Network.enable` 已就位），
 * 首屏请求也进缓冲区；统一到「先开标签 → 首次 `mir_browser_*` 才按需附着」后，
 * 等模型第一次调用工具时首屏请求已经发完了。所以 AI 新建的标签改成
 * 「先挂 about:blank → 登记 + 本次附着 → 再导航」（渲染侧闸见
 * renderer/src/utils/firstLoadAttachGate.ts），并在本函数里 await
 * `Network.enable` 回执，保证它真的先于首屏导航生效。
 *
 * 限定条件：只允许已登记的 `<webview>`（与按需附着同一道闸，不多给任何权限），
 * 且不抛错 —— 附着失败只作为一个可上报的结果返回，绝不影响登记本身。
 */
export async function attachRegisteredTarget(
  webContentsId: number
): Promise<{ attached: boolean; reason?: string }> {
  const wc = webContents.fromId(webContentsId)
  if (!wc || wc.isDestroyed()) return { attached: false, reason: 'webcontents-unavailable' }
  const type = wc.getType()
  if (type !== 'webview' || !isRegisteredWebContents(webContentsId)) {
    return { attached: false, reason: `not-registered-webview:${type || 'unknown'}` }
  }
  const state = ensureTargetState(wc)
  state.lastActiveAt = Date.now()
  try {
    await ensureAttached(wc, state)
  } catch (err) {
    return { attached: false, reason: err instanceof Error ? err.message : String(err) }
  }
  return state.attached ? { attached: true } : { attached: false, reason: 'attach-failed' }
}

export interface BrowserTargetInfo {
  targetId: number
  /** 全局标签编号 `#N`（未登记的 webview 为 null）。 */
  no: number | null
  /** 编号对应的标签 id（渲染进程 tabs.ts 的 Tab.id）。 */
  tabId?: string
  kind: 'webview'
  attached: boolean
  url: string
  title: string
  capturedRequests: number
  /** 归属：assistant（Mirai 自建）/ user（用户自己新建）/ foreign（未登记的外部 webview） */
  origin: TabTargetOrigin
  /** 是否属于 Mirai 自己打开的标签（= origin === 'assistant'） */
  assistantOwned: boolean
}

export interface ListBrowserTargetsOptions {
  /** true 时才把非 assistant 归属的目标（用户自己的浏览器标签 / 未登记 webview）一并列出 */
  includeForeign?: boolean
}

/**
 * 列出可操作的 `<webview>` 目标。
 *
 * 默认**只列 Mirai 自己打开的标签**（已登记且 `origin === 'assistant'`）——
 * 用户自己的浏览器标签、默认浏览器 / 浏览器项目、独立网页与预览抽屉里的 webview
 * 一律不列、不计数、不参与任何自动回收。只有调用方明确传 `includeForeign: true`
 * （= 用户明确要求）时才把其余目标一并返回，并在 `origin` 上标明来源。
 */
export function listBrowserTargets(opts?: ListBrowserTargetsOptions): BrowserTargetInfo[] {
  const includeForeign = opts?.includeForeign === true
  const result: BrowserTargetInfo[] = []

  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue
    if (!targets.has(wc.id) && wc.getType() !== 'webview') continue
    const origin = tabOriginOfWebContents(wc.id)
    if (!includeForeign && origin !== 'assistant') continue
    const no = tabNoOfWebContents(wc.id)
    const tabId = tabIdOfWebContents(wc.id)
    const tracked = targets.get(wc.id)
    result.push({
      targetId: wc.id,
      no,
      ...(tabId ? { tabId } : {}),
      kind: 'webview',
      attached: Boolean(tracked?.attached),
      url: wc.getURL(),
      title: wc.getTitle(),
      capturedRequests: tracked?.requests.length ?? 0,
      origin,
      assistantOwned: origin === 'assistant'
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

/**
 * 让已登记的 `<webview>` 标签页导航到新 URL（`mir_browser_open` 带 `target="#N"` 时使用）。
 *
 * 新开网页不走这里：新网页一律由 `mir_open_web` 在 mir-workspace 里新建标签页。
 */
export async function navigateTargetTab(
  url: string,
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<{
  targetId: number
  no: number | null
  url: string
  title: string
  loading: boolean
}> {
  const { wc, state } = resolveTarget(targetId, ref, opts)
  state.lastActiveAt = Date.now()
  // 先等 `Network.enable` 就绪再导航，「让这个已登记标签导航到新 URL」的首屏请求也抓得到
  await ensureAttached(wc, state).catch(() => {})
  await navigateWithTimeout(wc, url)
  return {
    targetId: wc.id,
    no: tabNoOfWebContents(wc.id),
    url: wc.getURL(),
    title: wc.getTitle(),
    loading: wc.isLoading()
  }
}

export function attachExistingTarget(
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): {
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
  // 归属隔离闸：显式 attach 也不得把用户自己的标签 / 外部 webview 拖进来
  const origin = tabOriginOfWebContents(resolved)
  if (origin !== 'assistant' && opts?.includeForeign !== true) {
    throw new Error(foreignTargetDeniedMessage(resolved, origin))
  }
  // 显式 attach 也只能针对 <webview>，不能把主窗口 renderer 拖进来（H2）
  const type = wc.getType()
  if (!targets.has(resolved) && type !== 'webview') {
    throw new Error('只能附着到 <webview> 标签页（请用 mir_open_web 在 mir-workspace 打开网页后按 #N 引用）')
  }
  let state = targets.get(resolved)
  if (!state) {
    state = ensureTargetState(wc)
  }
  state.lastActiveAt = Date.now()
  ensureAttached(wc, state)
  return { targetId: resolved, url: wc.getURL(), title: wc.getTitle() }
}

export async function readTargetPage(
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<Record<string, unknown>> {
  const { wc } = resolveTarget(targetId, ref, opts)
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

export async function evalTargetJs(
  code: string,
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<unknown> {
  const { wc } = resolveTarget(targetId, ref, opts)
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
  includeForeign?: boolean
}): NetworkEntry[] {
  const { state } = resolveTarget(params.targetId, params.ref, { includeForeign: params.includeForeign })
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

export async function getTargetNetworkDetail(
  requestId: string,
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<Record<string, unknown>> {
  const { wc, state } = resolveTarget(targetId, ref, opts)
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
  includeForeign?: boolean
}): WsFrameEntry[] {
  const { state } = resolveTarget(params.targetId, params.ref, { includeForeign: params.includeForeign })
  const limit = Math.max(1, Math.min(200, params.limit ?? 50))
  return state.wsFrames.slice(-limit)
}

export async function getTargetCookies(
  targetId?: number,
  urls?: string[],
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<unknown> {
  const { wc } = resolveTarget(targetId, ref, opts)
  const res = (await wc.debugger.sendCommand(
    'Network.getCookies',
    urls && urls.length > 0 ? { urls } : {}
  )) as { cookies?: unknown[] }
  return res.cookies ?? []
}

export async function setTargetHeaders(
  headers: Record<string, string>,
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<void> {
  const { wc } = resolveTarget(targetId, ref, opts)
  await wc.debugger.sendCommand('Network.setExtraHTTPHeaders', { headers })
}

export function clearTargetNetwork(targetId?: number, ref?: TargetRef, opts?: TargetAccessOptions): void {
  const { state } = resolveTarget(targetId, ref, opts)
  state.requests = []
  state.requestMap.clear()
  state.wsFrames = []
}

export async function captureTargetScreenshot(
  targetId?: number,
  ref?: TargetRef,
  opts?: TargetAccessOptions
): Promise<{
  targetId: number
  path: string
  width: number
  height: number
}> {
  const { wc } = resolveTarget(targetId, ref, opts)
  const image = await wc.capturePage()
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const filePath = join(SCREENSHOT_DIR, `browser-${Date.now()}.png`)
  writeFileSync(filePath, image.toPNG())
  const size = image.getSize()
  return { targetId: wc.id, path: filePath, width: size.width, height: size.height }
}

/** 断开对 `<webview>` 标签页的 CDP 调试附着（标签页本身留在 mir-workspace 里）。 */
export function closeBrowserTarget(targetId?: number, ref?: TargetRef, opts?: TargetAccessOptions): { closed: number } {
  const { wc } = resolveTarget(targetId, ref, opts)
  const id = wc.id
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch {
    // ignore
  }
  targets.delete(id)
  return { closed: id }
}

export function shutdownBrowserInspector(): void {
  for (const [id, state] of targets) {
    const wc = webContents.fromId(id)
    if (wc && !wc.isDestroyed()) {
      try {
        if (wc.debugger.isAttached()) wc.debugger.detach()
      } catch {
        // ignore
      }
    }
    state.attached = false
  }
  targets.clear()
}
