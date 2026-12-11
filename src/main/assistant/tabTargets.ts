/**
 * 渲染进程「标签编号 → webContents」映射登记表（Mir 工作区 P0）。
 *
 * 为什么需要它：AI 工具（mir_browser_eval / read / screenshot …）原来只认裸
 * `targetId`（Electron webContentsId）——那是进程内数字，用户和模型都无从得知。
 * 现在每个标签有全局唯一编号 `#N`（见 renderer/stores/tabNumbers.ts），渲染进程在
 * webview `dom-ready` 时登记 `N → webContentsId`，主进程即可把 `"#3"` / `"3"` / `3`
 * 统一解析成 webContentsId。
 *
 * 生命周期：标签创建/重建 webview 时登记（同号覆盖，webview 重载后 wcId 会变），
 * 标签关闭时**按编号**注销。编号本身永不回收，所以注销后 `#N` 只会变成
 * 「未找到编号 #N」，不会指向后来新建的标签。
 */
import { webContents } from 'electron'

export interface TabTargetInput {
  /** 全局标签编号（`#N` 里的 N）。后台浏览器面板等尚未编号的标签可为空。 */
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

/** 编号 → webContentsId */
const noToTarget = new Map<number, number>()
/** webContentsId → 编号（listBrowserTargets 反查用） */
const targetToNo = new Map<number, number>()
/** 编号 → 标签元数据（tabId / projectId），便于后续工具引用标签本体 */
const noToMeta = new Map<number, { tabId?: string; projectId?: string }>()

function normalizeNo(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined
}

/** 登记（或覆盖）一个标签的 webContents 映射。返回是否登记成功。 */
export function registerTabTarget(input: TabTargetInput): { no: number | null; ok: boolean } {
  const wcId = normalizeNo(input?.webContentsId)
  if (!wcId) return { no: null, ok: false }
  const no = normalizeNo(input?.no)
  if (!no) return { no: null, ok: false }

  // 同一个 webContents 之前挂在别的编号下（webview 换了编号的极端情况）：先清旧号
  const prevNo = targetToNo.get(wcId)
  if (prevNo !== undefined && prevNo !== no) noToTarget.delete(prevNo)

  noToTarget.set(no, wcId)
  targetToNo.set(wcId, no)
  noToMeta.set(no, { tabId: input.tabId, projectId: input.projectId })
  return { no, ok: true }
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
 * 解析工具参数里的标签引用。
 *
 * 支持三种写法，全部归一到 webContentsId：
 * - `"#3"` / `"3"` → 查编号登记表；
 * - `3` → 优先当编号；该编号没登记时退回「裸 targetId」语义（向后兼容老参数）。
 * 解析不到时抛明确错误，而不是静默回落到默认标签（否则会操作错页面）。
 */
export function resolveTargetRef(ref: number | string | null | undefined): number | undefined {
  if (ref === undefined || ref === null) return undefined

  if (typeof ref === 'number') {
    if (!Number.isFinite(ref) || ref <= 0) throw new Error(`无效的标签引用：${String(ref)}`)
    return fromNumber(Math.floor(ref))
  }

  const text = String(ref).trim()
  if (!text) return undefined
  const m = /^#?\s*(\d+)$/.exec(text)
  if (!m) throw new Error(`无法识别标签引用「${text}」，请用编号写法，如 "#3"`)
  return fromNumber(Number(m[1]))
}

function fromNumber(n: number): number {
  const mapped = noToTarget.get(n)
  if (mapped !== undefined) {
    const wc = webContents.fromId(mapped)
    if (wc && !wc.isDestroyed()) return mapped
    // webContents 已经没了：清掉映射，按「未找到编号」报错
    unregisterTabTarget(n)
  }
  // 兼容老参数：直接给了 webContentsId
  const direct = webContents.fromId(n)
  if (direct && !direct.isDestroyed()) return n
  throw new Error(`未找到编号 #${n}（该标签可能已关闭；可用 mir_browser_targets 查看当前所有编号）`)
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
