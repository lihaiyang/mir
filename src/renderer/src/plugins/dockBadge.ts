import type { GlobalViewRegistration } from './registries'

export type GlobalViewDockBadgeSource = Pick<
  GlobalViewRegistration,
  'badge' | 'badgeType' | 'dockBadge'
>

/**
 * 解析 GlobalView 徽标文本/数字为非负整数（用于 Dock 未读数汇总）。
 * 支持如 '4' -> 4、'99+' -> 99；空串、非数字、负数、0 等均返回 0。
 */
export function parseGlobalViewBadgeCount(raw: string | number | undefined | null): number {
  if (raw === undefined || raw === null) return 0
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0
    return Math.floor(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return 0
    const match = /^(\d+)\+?$/.exec(trimmed)
    if (!match) return 0
    const parsed = Number.parseInt(match[1], 10)
    if (!Number.isFinite(parsed) || parsed <= 0) return 0
    return parsed
  }
  return 0
}

/**
 * 计算所有 GlobalView 插件对 Dock 未读消息角标的贡献总和。
 * - 若显式提供 `dockBadge`，优先使用其值（向下取整，<= 0 或 NaN 记 0），不再回退解析 `badge`；
 * - 否则仅当 `badgeType === 'danger'` 时解析 `badge`，避免将 'default' / 'accent' 状态计数误算为未读消息。
 */
export function calcGlobalViewsDockBadge(views: Iterable<GlobalViewDockBadgeSource>): number {
  let total = 0
  for (const view of views) {
    if (view.dockBadge !== undefined) {
      const rawDock = typeof view.dockBadge === 'function' ? view.dockBadge() : view.dockBadge
      if (typeof rawDock === 'number' && Number.isFinite(rawDock) && rawDock > 0) {
        total += Math.floor(rawDock)
      }
      continue
    }

    const badgeType = typeof view.badgeType === 'function' ? view.badgeType() : view.badgeType
    if (badgeType === 'danger') {
      const rawBadge = typeof view.badge === 'function' ? view.badge() : view.badge
      total += parseGlobalViewBadgeCount(rawBadge)
    }
  }
  return total
}
