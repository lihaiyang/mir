/**
 * 任务链托管回收（keep=true 的 Mirai 网页标签）：
 *
 * 背景：`mir_open_web` 默认「读完即弃」（`mir_browser_read` 成功返回正文后立刻关闭标签）。
 * 传 `keep: true` 的标签不会被读完即弃，它们的回收走**任务链**：
 * 打开时记录 `webOwnerTaskId`（`mir_open_web` 的 `ownerTaskId` 参数，缺省不记），
 * 任务进入终态（done / failed / cancelled）时由主进程请求渲染侧关闭该任务名下的标签。
 *
 * 保守降级（重要）：
 * 主进程 bridge 侧**拿不到「当前正在执行的任务 ID」**——MCP 请求只带 `x-mir-role`，
 * 不带 sessionId / taskId，ACP 的 session 与 task 绑定也只对 Worker 会话成立。
 * 因此拿不到归属时（未传 `ownerTaskId`）**不自动回收**，只依赖 mir-workspace
 * 标签上限的 LRU 淘汰（已读优先、用户触碰过的永久保留）。
 *
 * 之所以做成「注册回调」而不是直接 import bridge：
 * taskCoordinator → bridge 已经存在反向依赖（bridge 引 taskCoordinator），
 * 直接互相 import 会形成模块环，故这里只留一个可注入的钩子。
 */

/** 读完即弃的判定结果（纯函数，便于单测与审计）。 */
export interface WebTabDisposition {
  close: boolean
  /** close=false 时的原因码 */
  reason?: 'keep' | 'no-target' | 'not-assistant-owned' | 'no-tab-no'
  origin?: string
}

/**
 * 判定「mir_browser_read 读完该标签后能不能自动关闭」——**纯函数**。
 *
 * 任一保护条件成立就不关：
 * 1. `keep === true`（调用方要求本次读完后保留）；
 * 2. 拿不到 webContentsId；
 * 3. 归属不是 assistant（用户自建 / 未登记外部 webview）——硬隔离；
 * 4. 拿不到全局编号（无法向渲染侧指定要关哪个标签）。
 */
export function decideWebTabDisposition(input: {
  keep: boolean
  targetId?: number
  origin?: string
  tabNo?: number | null
}): WebTabDisposition {
  if (input.keep) return { close: false, reason: 'keep' }
  const id = input.targetId
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { close: false, reason: 'no-target' }
  }
  if (input.origin !== 'assistant') {
    return { close: false, reason: 'not-assistant-owned', origin: input.origin }
  }
  if (typeof input.tabNo !== 'number' || !Number.isInteger(input.tabNo) || input.tabNo <= 0) {
    return { close: false, reason: 'no-tab-no' }
  }
  return { close: true }
}

type WebTabReclaimer = (taskId: string) => Promise<unknown>

let reclaimer: WebTabReclaimer | null = null
/** 已尝试回收过的任务（避免同一任务反复向渲染进程发请求） */
const reclaimedTaskIds = new Set<string>()

/** 由 bridge 在启动时注入「请渲染侧关闭某任务名下托管的网页标签」的实现。 */
export function setWebTabReclaimer(fn: WebTabReclaimer | null): void {
  reclaimer = fn
}

/**
 * 任务进入终态时调用：关闭该任务名下托管的 Mirai 网页标签。
 *
 * 任何失败（渲染窗口未打开、IPC 超时、渲染侧异常）都只吞掉——
 * 回收是尽力而为，绝不能因为关标签失败影响任务状态流转。
 */
export async function reclaimWebTabsForTask(taskId: string): Promise<void> {
  const id = typeof taskId === 'string' ? taskId.trim() : ''
  if (!id) return
  if (!reclaimer) return
  if (reclaimedTaskIds.has(id)) return
  reclaimedTaskIds.add(id)
  try {
    await reclaimer(id)
  } catch {
    // 回收失败不影响任务终态流转；标签仍会被 mir-workspace 上限按 LRU 淘汰
  }
}

/**
 * 清空「已回收」记录：任务被重开（reopen / retry / resume 回到 open）时调用，
 * 这样它下一次进入终态时还能再回收一轮（例如重开后新开的 keep=true 标签）。
 *
 * 生产调用点：`taskCoordinator.performUiTaskAction` 的 reopen / retry 分支
 * （见 `scripts/web-tab-recycle-selftest.mjs` W2-9）。
 */
export function forgetReclaimedTask(taskId: string): void {
  reclaimedTaskIds.delete(taskId)
}

/** 自测用：重置钩子与记录。 */
export function __resetWebTabReclaimForTest(): void {
  reclaimer = null
  reclaimedTaskIds.clear()
}
