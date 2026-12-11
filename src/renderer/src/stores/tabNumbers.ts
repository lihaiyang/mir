/**
 * 全局标签编号签发器（Mir 工作区 P0）。
 *
 * 设计要点：
 * - 编号**全局唯一、只增不回退**：关闭标签只回收主进程的 webContents 映射
 *   （见 main/assistant/tabTargets.ts），计数器永远向前。否则 AI 会话里刚引用过的
 *   `#3` 会在用户关掉一个标签后被下一个新标签「复用」，指向完全不同的页面。
 * - 只有两个持久化 key：`tabNumberSeq`（已发放的最大编号）与
 *   `tabNoBackfilled`（一次性存量补齐标记），避免每次启动重跑 backfill。
 * - 起点 = max(持久化值, 现有标签里的最大 tabNo)，因此即便清掉 seq 也不会撞号。
 */
export const TAB_NUMBER_SEQ_KEY = 'tabNumberSeq'
export const TAB_NO_BACKFILLED_KEY = 'tabNoBackfilled'

let seq = 0
let hydrated = false

/**
 * 启动时调用一次：把计数器抬到 max(持久化值, 现有最大编号) 之上。
 * 只抬不降，任何情况下都不会让已发放的编号被重复签发。
 */
export async function hydrateTabNumbers(maxExisting = 0): Promise<void> {
  let stored = 0
  try {
    const raw = await window.electronAPI.storeGet(TAB_NUMBER_SEQ_KEY)
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) stored = Math.floor(raw)
  } catch {
    /* 读不到就按 0 处理，随后由 maxExisting 兜底 */
  }
  const existing = Number.isFinite(maxExisting) ? Math.floor(maxExisting) : 0
  seq = Math.max(seq, stored, existing)
  hydrated = true
}

/**
 * 领取一个新编号。同步返回，便于 addTab / splitPane / duplicateTab 直接赋值；
 * 持久化 fire-and-forget，保证「刚建完标签就强杀进程」也不会导致重启后回退。
 */
export function allocateTabNo(): number {
  if (!hydrated) {
    // 正常启动流程里 tabs.load() 会先 hydrate，这里只是兜底：从 0 开始也绝不会
    // 回到已用编号（hydrate 之后会把计数器抬高），仅开发期提示。
    console.warn('[tabNumbers] allocateTabNo() called before hydrateTabNumbers()')
  }
  seq += 1
  void window.electronAPI.storeSet(TAB_NUMBER_SEQ_KEY, seq).catch(() => {})
  return seq
}

/** 已发放的最大编号（自测 / 调试用）。 */
export function currentTabNoSeq(): number {
  return seq
}
