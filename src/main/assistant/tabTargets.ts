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
  /** 全局标签编号（`#N` 里的 N）。未发号的标签（后台浏览器面板）登记不上，直接 ok:false。 */
  no?: number | null
  webContentsId: number
  tabId?: string
  projectId?: string
}

export interface TabTargetRecord {
  no: number
  webContentsId: number
  tabId?: string
  projectId?: string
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
/** 编号 → 标签元数据（tabId / projectId），便于后续工具引用标签本体 */
const noToMeta = new Map<number, { tabId?: string; projectId?: string }>()
/** 已经挂过 destroyed 监听的 wcId，避免重复挂载 */
const watchedWcIds = new Set<number>()

/**
 * 主窗口 renderer 的 webContentsId。登记通道只接受它作为发送方：webview 内页面、
 * 插件授权窗、任何其他 renderer 都不能往登记表里塞条目，否则模型就能把 `#N`
 * 指向一个自己控制的 webContents（M2）。
 */
let mainWindowWebContentsId: number | null = null

/** 由 src/main/index.ts 在创建/重建主窗口时调用（window 'closed' 时传 null）。 */
export function setMainWindowWebContentsId(id: number | null): void {
  mainWindowWebContentsId = typeof id === 'number' && id > 0 ? id : null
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

function normalizeNo(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined
}

/**
 * 登记（或覆盖）一个标签的 webContents 映射。返回是否登记成功。
 *
 * 覆盖时必须清干净三张表（M2）：同一个编号换 wcId（webview 重载 / 标签重建）、
 * 同一个 wcId 换编号，两种方向都要清，否则 `tabNoOfWebContents` /
 * `tabIdOfWebContents` 会把陈旧编号与陈旧 tabId 报出去。
 */
export function registerTabTarget(input: TabTargetInput): { no: number | null; ok: boolean } {
  const wcId = normalizeNo(input?.webContentsId)
  if (!wcId) return { no: null, ok: false }
  const no = normalizeNo(input?.no)
  if (!no) return { no: null, ok: false }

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
  noToMeta.set(no, { tabId: input.tabId, projectId: input.projectId })
  watchWebContentsDestroyed(wcId)
  return { no, ok: true }
}

/**
 * 给已登记的 webContents 挂一次性 `destroyed` 监听：webview 崩溃/被销毁但渲染侧
 * 还没来得及走 closeTab 时，靠它把映射清掉，避免 `#N` 一直指向死 wcId。
 */
function watchWebContentsDestroyed(wcId: number): void {
  if (watchedWcIds.has(wcId)) return
  let wc: WebContents | null = null
  try {
    wc = webContents.fromId(wcId) ?? null
  } catch {
    wc = null
  }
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
    const n = normalizeNo(raw)
    if (!n) throw new Error(`无效的标签编号：${String(raw)}（请用正整数，如 "#3"）`)
    return n
  }
  const text = String(raw).trim()
  if (!text) return undefined
  const m = /^#?\s*(\d+)$/.exec(text)
  if (!m) throw new Error(`无法识别标签引用「${text}」，请用编号写法，如 "#3"`)
  const n = normalizeNo(Number(m[1]))
  if (!n) throw new Error(`无效的标签编号：「${text}」（请用正整数，如 "#3"）`)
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
    out.push({ no, webContentsId: wcId, tabId: meta?.tabId, projectId: meta?.projectId })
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
