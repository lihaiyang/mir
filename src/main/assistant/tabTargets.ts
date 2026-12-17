/**
 * 渲染进程「标签编号 → webContents」映射登记表（Mir 工作区 P0）。
 *
 * 为什么需要它：AI 工具（mir_browser_eval / read / screenshot …）原来只认裸
 * `targetId`（Electron webContentsId）——那是进程内数字，用户和模型都无从得知。
 * 现在每个标签有全局唯一编号 `#N`（见 renderer/stores/tabNumbers.ts），渲染进程在
 * webview `dom-ready` 时登记 `N → webContentsId`，主进程即可把 `"#3"` / `"3"` / `3`
 * 统一解析成 webContentsId。
 *
 * 生命周期：标签创建/重建 webview 时登记（同号覆盖，webview 重载后 wcId 会变；
 * 覆盖时旧 wcId 的正/反向映射与元数据必须一并清掉），标签关闭时**按编号**注销，
 * webContents 被销毁时按 wcId 兜底注销。编号本身永不回收，所以注销后 `#N` 只会
 * 变成「未找到编号 #N」，不会指向后来新建的标签。
 *
 * ⚠️ 安全边界（B1）：**编号语义下查不到就抛错，绝不回退到 `webContents.fromId(N)`。**
 * 裸 wcId 是进程内实现细节，`#1` 里的 1 与 wcId 1（往往正是 MIR 主窗口 renderer）
 * 毫无关系；一旦回退，模型就能在「以为在操作 #1 标签」时命中任意存活 webContents，
 * 进而在主 UI 上下文里执行 JS（那里 `electronAPI.ptyCreate/ptyWrite` 暴露）——
 * 是一条无提示 RCE 链。裸 wcId 只允许由**旧参数 `targetId`** 显式指定（`kind: 'id'`）。
 */
import { webContents, type WebContents } from 'electron'

export interface TabTargetInput {
  /** 全局标签编号（`#N` 里的 N）。未发号的标签登记不上，直接 ok:false。 */
  no?: number | null
  webContentsId: number
  tabId?: string
  projectId?: string
  /**
   * 标签归属（硬隔离）：
   * - `'assistant'`：只有 Mirai 经 `mir_open_web` 创建的网页标签；
   * - `'user'`：用户自己新建的网页标签。
   * **缺省按 `'user'` 处理**（保守）：拿不到归属时绝不当作 assistant 标签，
   * 从而不会把用户自己的标签列给模型或自动回收。
   */
  origin?: 'assistant' | 'user'
  /**
   * 登记成功后是否**立刻**做一次 CDP 附着（`Network.enable` 在导航前就绪）。
   *
   * 只有「AI 新建的网页标签」会带这个标记（渲染侧挂 about:blank → 登记 + 附着 → 再导航，
   * 见 renderer/utils/firstLoadAttachGate.ts），这样首屏请求也能进抓包缓冲区；
   * 用户自己开的标签不带，避免给每个标签都挂一个调试会话。
   */
  attach?: boolean
}

/** 标签归属：assistant（Mirai 自建）/ user（用户自建）/ foreign（未登记的外部 webview） */
export type TabTargetOrigin = 'assistant' | 'user' | 'foreign'

export interface TabTargetRecord {
  no: number
  webContentsId: number
  tabId?: string
  projectId?: string
  origin: TabTargetOrigin
}

/** 登记被拒的原因（明确报错，绝不静默 ok）。 */
export type TabTargetRegisterError =
  | 'invalid-no'
  | 'invalid-webcontents-id'
  | 'webcontents-unavailable'
  | 'not-webview'

export interface TabTargetRegisterResult {
  no: number | null
  ok: boolean
  /** 失败原因码（ok:true 时不出现） */
  error?: TabTargetRegisterError
  /** 给人/日志看的说明（ok:true 时不出现） */
  message?: string
  /** `attach: true` 时：CDP 是否已附着并就绪（不带 attach 标记时不出现） */
  attached?: boolean
  /** `attach: true` 但附着失败时的原因（附着失败不影响登记本身） */
  attachError?: string
}

/**
 * 工具参数解析出来的「标签引用」，**带来源语义**（H1）：
 * - `{ kind: 'no', no: 3 }`：用户/模型写的是编号（`target: "#3"` / `"3"` / `3`），
 *   只查编号登记表，查不到就报错；
 * - `{ kind: 'id', id: 3 }`：旧参数 `targetId: 3`，明确是裸 webContentsId，
 *   绝不当编号解析。
 *
 * 两者分开是必须的：同一个数字 3 在两种写法下指向完全不同的目标，混在一起
 * 会让「旧脚本传 targetId: 3」静默打到「#3 标签」上（外测已实测复现）。
 */
export type TabTargetSpec = { kind: 'no'; no: number } | { kind: 'id'; id: number }

/** 编号 → webContentsId */
const noToTarget = new Map<number, number>()
/** webContentsId → 编号（listBrowserTargets 反查用） */
const targetToNo = new Map<number, number>()
/** 编号 → 标签元数据（tabId / projectId / origin），便于后续工具引用标签本体 */
const noToMeta = new Map<number, { tabId?: string; projectId?: string; origin: 'assistant' | 'user' }>()
/** 已经挂过 destroyed 监听的 wcId，避免重复挂载 */
const watchedWcIds = new Set<number>()

/**
 * 主窗口 renderer 的 webContentsId。登记通道只接受它作为发送方：webview 内页面、
 * 插件授权窗、任何其他 renderer 都不能往登记表里塞条目，否则模型就能把 `#N`
 * 指向一个自己控制的 webContents（M2）。
 */
let mainWindowWebContentsId: number | null = null

/** 由 src/main/index.ts 在创建/重建主窗口时调用。清空请走 `clearMainWindowWebContentsIdIfCurrent`。 */
export function setMainWindowWebContentsId(id: number | null): void {
  mainWindowWebContentsId = typeof id === 'number' && id > 0 ? id : null
}

/** 当前记录的主窗口 renderer webContentsId（自测 / 顺序窗口期用例用）。 */
export function getMainWindowWebContentsId(): number | null {
  return mainWindowWebContentsId
}

/**
 * 主窗口 `closed` 时清空登记的可信 sender —— **只在「要关的就是当前记录的那个」时清空**。
 *
 * 为什么不能无条件置 null（顺序窗口期）：`createWindow()` 新建窗口时会先把新 id 写进来，
 * 而旧窗口的 `closed` 事件有可能在这之后才派发；无条件 `setMainWindowWebContentsId(null)`
 * 会把刚写入的新 id 抹成 null，于是新窗口里的编号登记永久静默失败（渲染侧 `.catch()` 吞掉
 * 错误），直到下次建窗才恢复。这里比对 id，关的不是当前那个就什么都不做。
 */
export function clearMainWindowWebContentsIdIfCurrent(id: number | null | undefined): void {
  if (mainWindowWebContentsId === null) return
  if (typeof id !== 'number' || !Number.isInteger(id)) return
  if (id !== mainWindowWebContentsId) return
  mainWindowWebContentsId = null
}

/**
 * 登记 / 注销通道的 sender 校验：必须是主窗口 renderer（顶层 `window`）。
 * 未登记主窗口（如启动早期）时一律拒绝（默认拒绝）。
 */
export function isTrustedTabRegisterSender(sender: unknown): boolean {
  if (mainWindowWebContentsId === null) return false
  const wc = sender as { id?: unknown; getType?: () => string } | null | undefined
  if (!wc || typeof wc.id !== 'number' || wc.id !== mainWindowWebContentsId) return false
  return typeof wc.getType === 'function' ? wc.getType() === 'window' : false
}

/**
 * 正整数归一：**非整数直接判非法**（不再 `Math.floor` 静默取整）。
 * `parseTabNo(3.9)` 曾经静默变成 `#3`，等于把「模型随手写的数」改道到另一个标签上。
 */
function normalizeNo(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/**
 * 登记（或覆盖）一个标签的 webContents 映射。返回是否登记成功。
 *
 * 覆盖时必须清干净三张表（M2）：同一个编号换 wcId（webview 重载 / 标签重建）、
 * 同一个 wcId 换编号，两种方向都要清，否则 `tabNoOfWebContents` /
 * `tabIdOfWebContents` 会把陈旧编号与陈旧 tabId 报出去。
 */
export function registerTabTarget(input: TabTargetInput): TabTargetRegisterResult {
  const wcId = normalizeNo(input?.webContentsId)
  if (!wcId) {
    return {
      no: null,
      ok: false,
      error: 'invalid-webcontents-id',
      message: '登记失败：webContentsId 必须是正整数（webview.getWebContentsId() 的返回值）'
    }
  }
  const no = normalizeNo(input?.no)
  if (!no) {
    return {
      no: null,
      ok: false,
      error: 'invalid-no',
      message: '登记失败：标签编号必须是正整数（未发号的标签不能登记）'
    }
  }

  // 纵深防御（D2）：登记表是「哪些 webContents 允许按 #N 被按需附着」的唯一依据，
  // 所以入表这一关必须自己验明正身 —— 只有真正的 `<webview>` 能进表。
  // 否则一旦哪天 browserInspector 的类型闸被放宽/改错（那层闸在 resolveTarget），
  // 一个被攻陷的渲染进程就能把主窗口 renderer 的 wcId 登记成 `#1`，直接换来主 UI 的 eval。
  const wc = safeFromId(wcId)
  if (!wc || wc.isDestroyed()) {
    return {
      no: null,
      ok: false,
      error: 'webcontents-unavailable',
      message: '登记失败：目标 webContents 不存在或已销毁（请等 webview dom-ready 后重新登记）'
    }
  }
  const type = typeof wc.getType === 'function' ? wc.getType() : ''
  if (type !== 'webview') {
    return {
      no: null,
      ok: false,
      error: 'not-webview',
      message: `登记失败：编号 #${no} 的目标是 ${type || '未知类型的'} webContents，只有 <webview> 才能登记为标签`
    }
  }

  // 1) 同一个编号被另一个 webContents 顶替：先把旧 wc 的反向映射清掉，
  //    否则 tabNoOfWebContents(旧 wc) 仍会返回这个编号（陈旧 tabId 的来源）。
  const prevWcForNo = noToTarget.get(no)
  if (prevWcForNo !== undefined && prevWcForNo !== wcId) {
    if (targetToNo.get(prevWcForNo) === no) targetToNo.delete(prevWcForNo)
  }

  // 2) 同一个 webContents 换了编号：清掉旧编号的正向映射与元数据（陈旧 tabId 的另一来源）
  const prevNoForWc = targetToNo.get(wcId)
  if (prevNoForWc !== undefined && prevNoForWc !== no) {
    if (noToTarget.get(prevNoForWc) === wcId) noToTarget.delete(prevNoForWc)
    noToMeta.delete(prevNoForWc)
  }

  noToTarget.set(no, wcId)
  targetToNo.set(wcId, no)
  // origin 缺省按 'user'（保守）：只有渲染侧明确上报 'assistant' 的才是 Mirai 自建标签
  noToMeta.set(no, {
    tabId: input.tabId,
    projectId: input.projectId,
    origin: input.origin === 'assistant' ? 'assistant' : 'user'
  })
  watchWebContentsDestroyed(wcId)
  return { no, ok: true }
}

/**
 * 给已登记的 webContents 挂一次性 `destroyed` 监听：webview 崩溃/被销毁但渲染侧
 * 还没来得及走 closeTab 时，靠它把映射清掉，避免 `#N` 一直指向死 wcId。
 */
function safeFromId(wcId: number): WebContents | null {
  try {
    return webContents.fromId(wcId) ?? null
  } catch {
    return null
  }
}

function watchWebContentsDestroyed(wcId: number): void {
  if (watchedWcIds.has(wcId)) return
  const wc = safeFromId(wcId)
  if (!wc) return
  watchedWcIds.add(wcId)
  wc.once('destroyed', () => {
    watchedWcIds.delete(wcId)
    unregisterByWebContentsId(wcId)
  })
}

/** 按编号注销（标签关闭）。编号不回收，只解除映射。 */
export function unregisterTabTarget(no: number | null | undefined): { ok: boolean } {
  const n = normalizeNo(no)
  if (!n) return { ok: false }
  const wcId = noToTarget.get(n)
  noToTarget.delete(n)
  noToMeta.delete(n)
  if (wcId !== undefined && targetToNo.get(wcId) === n) targetToNo.delete(wcId)
  return { ok: true }
}

/** 按 webContentsId 注销（webview 被销毁但标签还没走 closeTab 时兜底）。 */
export function unregisterByWebContentsId(webContentsId: number): { ok: boolean } {
  const wcId = normalizeNo(webContentsId)
  if (!wcId) return { ok: false }
  const no = targetToNo.get(wcId)
  targetToNo.delete(wcId)
  if (no !== undefined && noToTarget.get(no) === wcId) {
    noToTarget.delete(no)
    noToMeta.delete(no)
  }
  return { ok: true }
}

export function tabNoOfWebContents(webContentsId: number): number | null {
  return targetToNo.get(webContentsId) ?? null
}

export function tabIdOfWebContents(webContentsId: number): string | undefined {
  const no = targetToNo.get(webContentsId)
  return no === undefined ? undefined : noToMeta.get(no)?.tabId
}

/**
 * 某个 webContents 的归属：
 * - `'assistant'`：渲染侧登记过且标记为 Mirai 自建标签；
 * - `'user'`：渲染侧登记过但属于用户自己的标签（含旧数据缺 origin 的保守默认）；
 * - `'foreign'`：根本没登记的 webview（浏览器面板 / 独立网页 / 预览抽屉等）。
 */
export function tabOriginOfWebContents(webContentsId: number): TabTargetOrigin {
  const no = targetToNo.get(webContentsId)
  if (no === undefined) return 'foreign'
  return noToMeta.get(no)?.origin ?? 'user'
}

/** 按编号取归属（未登记也返回 `'foreign'`）。 */
export function tabOriginOfNo(no: number | null | undefined): TabTargetOrigin {
  const n = normalizeNo(no)
  if (!n) return 'foreign'
  return noToMeta.get(n)?.origin ?? 'foreign'
}

/** 该 wcId 是否在登记表里（= 渲染侧声明过「这是我工作区里的标签」）。 */
export function isRegisteredWebContents(webContentsId: number): boolean {
  return targetToNo.has(webContentsId)
}

/**
 * 把 `"#3"` / `"3"` / `3` 解析成正整数编号。空值返回 undefined，非法写法抛错。
 * 只做文本 → 编号的语法归一，不查表（查表在 resolveTabTargetSpec）。
 */
export function parseTabNo(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') {
    // 非整数（3.9 / NaN / Infinity / 0 / 负数）一律拒绝：静默取整等于把请求改道到别的标签
    const n = normalizeNo(raw)
    if (!n) {
      throw new Error(`无效的标签编号：${String(raw)}，期望的写法是 "#3" / "3" / 3（纯整数编号）`)
    }
    return n
  }
  const text = String(raw).trim()
  if (!text) return undefined
  const m = /^#?\s*(\d+)$/.exec(text)
  if (!m) {
    throw new Error(`无法识别标签引用「${text}」，期望的写法是 "#3" / "3" / 3（纯整数编号）`)
  }
  const n = normalizeNo(Number(m[1]))
  if (!n) throw new Error(`无效的标签编号：「${text}」，期望的写法是 "#3" / "3" / 3（纯整数编号）`)
  return n
}

/**
 * 解析工具参数里的标签引用，归一成 webContentsId 或抛出明确的错误。
 *
 * - `kind: 'no'`：**只查编号登记表**。查不到 / 曾登记但 webContents 已销毁 → 抛错，
 *   绝不 `webContents.fromId(no)` 回退（B1）。
 * - `kind: 'id'`：显式裸 webContentsId（旧 `targetId` 参数），直接校验存活。
 *
 * 错误信息里**不带内部 webContentsId**：那是进程内实现细节，模型/用户无从核对，
 * 泄露只会误导（旧实现正是靠它把 `#N` 静默打到别的 webContents 上）。
 */
export function resolveTabTargetSpec(spec: TabTargetSpec): number {
  if (!spec || typeof spec !== 'object') throw new Error('无效的标签引用')
  if (spec.kind === 'id') return resolveByWebContentsId(spec.id)
  return resolveByNo(spec.no)
}

function resolveByNo(no: number): number {
  const n = normalizeNo(no)
  if (!n) throw new Error('无效的标签编号（请用正整数，如 "#3"）')
  const wcId = noToTarget.get(n)
  if (wcId === undefined) throw notFoundNo(n)
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) {
    // 曾登记但 webContents 已销毁：清掉映射，按「未找到」报错
    unregisterTabTarget(n)
    throw notFoundNo(n)
  }
  return wcId
}

function resolveByWebContentsId(id: number): number {
  const wcId = normalizeNo(id)
  if (!wcId) throw new Error('无效的 targetId（请用正整数，或改用 target="#N" 按编号引用标签）')
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) {
    throw new Error('目标浏览器标签页已关闭或不存在（可用 mir_browser_targets 查看当前可用编号）')
  }
  return wcId
}

function notFoundNo(no: number): Error {
  return new Error(`未找到编号 #${no}（该标签可能已关闭；可用 mir_browser_targets 查看当前可用编号）`)
}

/** 当前登记表快照（调试 / 自测用）。 */
export function listTabTargets(): TabTargetRecord[] {
  const out: TabTargetRecord[] = []
  for (const [no, wcId] of noToTarget) {
    const meta = noToMeta.get(no)
    out.push({
      no,
      webContentsId: wcId,
      tabId: meta?.tabId,
      projectId: meta?.projectId,
      origin: meta?.origin ?? 'user'
    })
  }
  return out.sort((a, b) => a.no - b.no)
}

/** 清空全部登记（自测用；生产代码无调用点）。 */
export function __clearTabTargetsForTest(): void {
  noToTarget.clear()
  targetToNo.clear()
  noToMeta.clear()
  watchedWcIds.clear()
  mainWindowWebContentsId = null
}
