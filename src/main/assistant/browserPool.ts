/**
 * 后台静默浏览器窗口池上限（LRU）与空闲超时回收纯函数。
 * 抽成独立模块以便 browserInspector.ts 与单元测试共同使用。
 */

export interface BgBrowserEvictCandidate {
  id: number
  kind: 'background' | 'webview'
  lastActiveAt: number
  visible: boolean
  creating?: boolean
}

export interface BgBrowserLimitConfig {
  maxWindows: number
  idleMinutes: number
}

/**
 * 选出因超出 `maxWindows` 而需要按 LRU 关闭的后台窗口 ID 列表。
 *
 * 规则：
 * - 仅管控 `kind === 'background'`；绝不关闭 `kind === 'webview'`。
 * - 跳过 `visible === true` 或 `creating === true` 的窗口。
 * - 当 `maxWindows <= 0` 时不限制。
 * - `reserveSlots` 为即将新建窗口预留槽位（例如新建前传 `1`）。
 */
export function selectBgBrowserWindowsToEvictForLimit(
  candidates: BgBrowserEvictCandidate[],
  maxWindows: number,
  reserveSlots = 0
): number[] {
  const limit = Number.isFinite(maxWindows) ? Math.floor(maxWindows) : 0
  if (limit <= 0) return []

  const bgTargets = candidates.filter((c) => c.kind === 'background')
  const excess = bgTargets.length + Math.max(0, reserveSlots) - limit
  if (excess <= 0) return []

  const evictable = bgTargets
    .filter((c) => !c.visible && !c.creating)
    .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

  return evictable.slice(0, excess).map((c) => c.id)
}

/**
 * 选出因空闲超时需要回收的后台窗口 ID 列表。
 *
 * 规则：
 * - 仅管控 `kind === 'background'`；绝不关闭 `kind === 'webview'`。
 * - 跳过 `visible === true` 或 `creating === true` 的窗口。
 * - 当 `idleMinutes <= 0` 时不自动回收。
 */
export function selectIdleBgBrowserWindows(
  candidates: BgBrowserEvictCandidate[],
  idleMinutes: number,
  now = Date.now()
): number[] {
  const mins = Number.isFinite(idleMinutes) ? Math.floor(idleMinutes) : 0
  if (mins <= 0) return []

  const idleMs = mins * 60_000
  return candidates
    .filter(
      (c) =>
        c.kind === 'background' &&
        !c.visible &&
        !c.creating &&
        now - c.lastActiveAt >= idleMs
    )
    .map((c) => c.id)
}
