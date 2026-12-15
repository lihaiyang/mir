/**
 * 渲染进程侧的「`#N` 已登记」记录表。
 *
 * 为什么要它：`mir_open_web` / `mir_browser_open` 会在 mir-workspace 新建网页标签页并立刻
 * 把 `#N` 返回给模型，而 `#N → webContentsId` 的映射要等 `<webview>` 触发 `dom-ready`
 * 之后（BrowserTab.vue 的 `registerTabNo()`）才真正写进主进程登记表
 * （见 src/main/assistant/tabTargets.ts）。模型拿到 `#N` 后往往会**立刻**调用
 * `mir_browser_read target="#N"`，这中间的时间差会让它撞上「未找到编号 #N」。
 *
 * 所以渲染侧在登记成功时打点，`open_web` 在返回前按短超时轮询这里，把「登记完成」
 * 变成可等待的条件；超时则照常返回（兜底：模型下一次读时标签通常已经 dom-ready）。
 */

/** 已成功登记的主进程编号 */
const registeredNos = new Set<number>()

export function markTabNoRegistered(no: number | null | undefined): void {
  if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return
  registeredNos.add(no)
}

export function clearTabNoRegistered(no: number | null | undefined): void {
  if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return
  registeredNos.delete(no)
}

export function isTabNoRegistered(no: number | null | undefined): boolean {
  if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return false
  return registeredNos.has(no)
}

/**
 * 等待某个编号在主进程登记完成。返回 `true` 表示已登记，`false` 表示等待超时
 * （调用方据此决定是否在返回值里提示 `tabRegistered: false`）。
 *
 * - 已登记 → 立刻返回 `true`；
 * - 编号非法 / 当前 preload 没有登记通道（老版本或自测 stub）→ 立刻返回 `false`，绝不干等；
 * - 否则按 `intervalMs` 轮询直到 `timeoutMs`。
 */
export async function waitForTabNoRegistered(
  no: number | null | undefined,
  timeoutMs = 3000,
  intervalMs = 50
): Promise<boolean> {
  if (typeof no !== 'number' || !Number.isInteger(no) || no <= 0) return false
  if (registeredNos.has(no)) return true
  const api = (window as unknown as { electronAPI?: { assistantTabRegister?: unknown } }).electronAPI
  if (!api || typeof api.assistantTabRegister !== 'function') return false

  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
    if (registeredNos.has(no)) return true
  }
  return registeredNos.has(no)
}

/** 清空记录（自测用）。 */
export function __resetTabNoRegistryForTest(): void {
  registeredNos.clear()
}
