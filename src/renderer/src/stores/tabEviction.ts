/**
 * Mir 工作区标签 LRU 淘汰纯函数。
 * 抽成独立模块以便渲染进程 tabs store 和单元测试直接导入。
 */

export const MIR_WORKSPACE_PROJECT_ID = 'mir-workspace'

export interface EvictableTab {
  id: string
  modified?: boolean
  pinned?: boolean
  lastAccessedAt?: number
}

export interface EvictableTabGroup {
  id: string
  tabs: EvictableTab[]
  activeTabId: string | null
}

export interface EvictMirWorkspaceTabsParams {
  /** mir-workspace 下的所有分屏组 */
  groups: EvictableTabGroup[]
  /** 最大标签总数（<= 0 表示不限制） */
  maxTabs: number
  /** 运行时活跃（未退出）的终端标签 ID 集合 */
  activeTerminalIds?: ReadonlySet<string>
}

export interface EvictedTabEntry {
  groupId: string
  tab: EvictableTab
}

/**
 * 选出需要按 LRU 淘汰的标签列表（不直接修改入参，由调用方执行关闭与持久化）。
 *
 * 保护白名单（绝不自动关闭）：
 * 1. 各分屏组的当前激活标签（`group.activeTabId === tab.id`）；
 * 2. `tab.pinned === true`；
 * 3. `tab.modified === true`；
 * 4. 在 `activeTerminalIds` 中的运行中终端标签。
 */
export function selectMirWorkspaceTabsToEvict(params: EvictMirWorkspaceTabsParams): EvictedTabEntry[] {
  const maxTabs = Number.isFinite(params.maxTabs) ? Math.floor(params.maxTabs) : 0
  if (maxTabs <= 0) return []

  let totalTabs = 0
  const candidates: Array<{ groupId: string; tab: EvictableTab; lastAccessedAt: number; order: number }> = []
  let order = 0

  for (const group of params.groups) {
    for (const tab of group.tabs) {
      totalTabs++
      const currentOrder = order++
      if (group.activeTabId === tab.id) continue
      if (tab.pinned === true) continue
      if (tab.modified === true) continue
      if (params.activeTerminalIds?.has(tab.id)) continue

      const ts = typeof tab.lastAccessedAt === 'number' && Number.isFinite(tab.lastAccessedAt)
        ? tab.lastAccessedAt
        : 0
      candidates.push({ groupId: group.id, tab, lastAccessedAt: ts, order: currentOrder })
    }
  }

  const excess = totalTabs - maxTabs
  if (excess <= 0 || candidates.length === 0) return []

  candidates.sort((a, b) => {
    if (a.lastAccessedAt !== b.lastAccessedAt) return a.lastAccessedAt - b.lastAccessedAt
    return a.order - b.order
  })

  return candidates.slice(0, excess).map(({ groupId, tab }) => ({ groupId, tab }))
}
