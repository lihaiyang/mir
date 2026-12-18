import { defineStore } from 'pinia'
import { ref, nextTick } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import { toPlainObject } from '../utils'
import { resolveTabTitle } from '../plugins/registries'
import { useRecentStore } from './recent'
import { useTerminalStore } from './terminal'
import { useSettingsStore } from './settings'
import {
  allocateTabNo,
  hydrateTabNumbers
} from './tabNumbers'
import { MIR_WORKSPACE_PROJECT_ID, selectMirWorkspaceTabsToEvict } from './tabEviction'
import { normalizeKeepAwake } from '@shared/webviewThrottle'

export type BuiltinTabType =
  | 'terminal'
  | 'editor'
  | 'browser'
  | 'file'
  | 'diff'
  | 'git-graph'
  | 'settings'
  | 'acp-chat'
  | 'workflow'
export type TabType = BuiltinTabType | (string & {})

export interface Tab {
  id: string
  projectId: string
  type: TabType
  title: string
  /**
   * 全局唯一下发编号（Mir 工作区 `#N`）。只增不复用：关闭标签不回收编号，
   * 新标签永远拿更大的号，这样 AI 引用的 `#3` 不会指向后来新建的标签。
   */
  tabNo?: number
  modified?: boolean
  terminalCwd?: string
  browserUrl?: string
  /**
   * 网页标签的 favicon（只存 `http(s)://` 形态，见 utils/siteIcon.ts 的
   * isPersistableFavicon；`data:` 内联图标不落盘，避免 config.json 膨胀）。
   */
  favicon?: string
  editorOpenFiles?: string[]
  editorActiveFile?: string
  filePath?: string
  fileLine?: number
  fileCol?: number
  fileMatchLength?: number
  diffFilePath?: string
  diffStaged?: boolean
  diffMode?: 'working' | 'staged' | 'commit'
  diffBaseRef?: string
  diffTargetRef?: string
  languageOverride?: string
  encoding?: string
  lineEnding?: 'lf' | 'crlf'
  /** ACP chat tab: the session this tab renders. */
  acpSessionId?: string
  /** 最近一次访问/操作时间戳（用于 Mir 工作区 LRU 标签淘汰）。 */
  lastAccessedAt?: number
  /** 是否固定（固定标签不参与自动淘汰）。 */
  pinned?: boolean
  /**
   * 网页标签归属（硬隔离）：
   * - `'assistant'`：只有 Mirai 经 `mir_open_web` 创建的浏览器标签；
   * - `'user'`：用户自己新建的浏览器标签（默认）。
   * 旧数据没有该字段时按「非 assistant」处理（保守，绝不误回收用户标签）。
   */
  webOrigin?: 'assistant' | 'user'
  /** Mirai 打开网页时传 `keep: true`（读完不自动关闭，改由任务链/上限回收）。 */
  webKeep?: boolean
  /** 已被 Mirai 读完（待回收/已回收），上限淘汰时优先淘汰。 */
  webConsumed?: boolean
  /** 用户自己点开过该标签 → 永久交还用户手动管理，绝不参与任何自动回收。 */
  webTouchedByUser?: boolean
  /** 托管回收归属任务（`keep: true` 且提供了 ownerTaskId 时记录）。 */
  webOwnerTaskId?: string
  /**
   * 「不休眠」开关（仅对 `type === 'browser'` 标签生效，持久化在标签对象上）。
   * true = 该标签的 webview 永远全速；缺省/false = 隐藏/失焦时挂起页面定时器（休眠）。
   * 真值表见 src/shared/webviewThrottle.ts。
   */
  keepAwake?: boolean
}

// --- Split pane tree types ---

export interface PaneNode {
  id: string
  type: 'leaf'
  groupId: string
}

export interface SplitNode {
  id: string
  type: 'horizontal' | 'vertical'
  children: [TreeNode, TreeNode]
  sizes: [number, number]
}

export type TreeNode = PaneNode | SplitNode

/** A pane in the first row of the pane tree, with its width share of that row. */
export interface FirstRowPane {
  groupId: string
  widthFraction: number
}

/** The horizontal split node separating two adjacent first-row panes. */
export interface FirstRowSplitter {
  nodeId: string       // id of the SplitNode to resize
  index: number        // gap index between first-row panes (0 = between pane 0 and 1)
}

export interface TabGroup {
  id: string
  tabs: Tab[]
  activeTabId: string | null
}

// --- Tree helpers ---

function collectGroupIds(node: TreeNode): string[] {
  if (node.type === 'leaf') return [node.groupId]
  return [...collectGroupIds(node.children[0]), ...collectGroupIds(node.children[1])]
}

function collectLeaves(node: TreeNode): PaneNode[] {
  if (node.type === 'leaf') return [node]
  return [...collectLeaves(node.children[0]), ...collectLeaves(node.children[1])]
}

function findLeaf(node: TreeNode, groupId: string): PaneNode | null {
  if (node.type === 'leaf') return node.groupId === groupId ? node : null
  return findLeaf(node.children[0], groupId) || findLeaf(node.children[1], groupId)
}

function findParentSplit(
  node: TreeNode,
  childId: string
): { parent: SplitNode; index: 0 | 1 } | null {
  if (node.type === 'leaf') return null
  if (node.children[0].id === childId) return { parent: node, index: 0 }
  if (node.children[1].id === childId) return { parent: node, index: 1 }
  return (
    findParentSplit(node.children[0], childId) ||
    findParentSplit(node.children[1], childId)
  )
}

function replaceNode(tree: TreeNode, targetId: string, replacement: TreeNode): TreeNode {
  if (tree.id === targetId) return replacement
  if (tree.type === 'leaf') return tree
  return {
    ...tree,
    children: [
      replaceNode(tree.children[0], targetId, replacement),
      replaceNode(tree.children[1], targetId, replacement)
    ] as [TreeNode, TreeNode]
  }
}

function updateSplitSizes(tree: TreeNode, nodeId: string, sizes: [number, number]): TreeNode {
  if (tree.type === 'leaf') return tree
  if (tree.id === nodeId) return { ...tree, sizes }
  return {
    ...tree,
    children: [
      updateSplitSizes(tree.children[0], nodeId, sizes),
      updateSplitSizes(tree.children[1], nodeId, sizes)
    ] as [TreeNode, TreeNode]
  }
}

function firstLeaf(node: TreeNode): PaneNode {
  if (node.type === 'leaf') return node
  return firstLeaf(node.children[0])
}

function createDefaultTree(groupId: string): TreeNode {
  return { id: uuidv4(), type: 'leaf', groupId }
}

// --- Store ---

export const useTabStore = defineStore('tabs', () => {
  const paneTrees = ref<Record<string, TreeNode>>({})
  const tabGroups = ref<Record<string, Record<string, TabGroup>>>({})
  const focusedGroupId = ref<Record<string, string | null>>({})
  /** 运行时活跃（未退出）的终端标签 ID 集合，用于保护运行中的终端不被 LRU 自动关闭 */
  const activeTerminalIds = ref<Set<string>>(new Set())

  function markTerminalActive(tabId: string) {
    activeTerminalIds.value.add(tabId)
  }

  function markTerminalInactive(tabId: string) {
    activeTerminalIds.value.delete(tabId)
  }

  // --- Basic accessors ---

  function getPaneTree(projectId: string): TreeNode | null {
    return paneTrees.value[projectId] ?? null
  }

  function getGroup(projectId: string, groupId: string): TabGroup | null {
    return tabGroups.value[projectId]?.[groupId] ?? null
  }

  function getGroupTabs(projectId: string, groupId: string): Tab[] {
    return getGroup(projectId, groupId)?.tabs ?? []
  }

  function getGroupActiveTabId(projectId: string, groupId: string): string | null {
    return getGroup(projectId, groupId)?.activeTabId ?? null
  }

  function getGroupActiveTab(projectId: string, groupId: string): Tab | null {
    const group = getGroup(projectId, groupId)
    if (!group?.activeTabId) return null
    return group.tabs.find(t => t.id === group.activeTabId) ?? null
  }

  function getFocusedGroupId(projectId: string): string | null {
    return focusedGroupId.value[projectId] ?? null
  }

  // Returns first-row panes with their width fractions (sum = 1.0).
  // Horizontal splits → both children in row, sizes from split; vertical → only top child.
  function getFirstRowPaneIds(projectId: string): string[] {
    return getFirstRowPanes(projectId).map(p => p.groupId)
  }

  function getFirstRowPanes(projectId: string): FirstRowPane[] {
    const tree = paneTrees.value[projectId]
    if (!tree) return []
    function walk(node: TreeNode, fraction: number): FirstRowPane[] {
      if (node.type === 'leaf') return [{ groupId: node.groupId, widthFraction: fraction }]
      if (node.type === 'horizontal') {
        const [s0, s1] = node.sizes
        return [...walk(node.children[0], fraction * s0), ...walk(node.children[1], fraction * s1)]
      }
      return walk(node.children[0], fraction)
    }
    return walk(tree, 1)
  }

  // For each adjacent pair of first-row panes, returns the horizontal split node that separates them.
  // This allows the titlebar to render draggable splitters that control the correct pane split.
  function getFirstRowSplitters(projectId: string): FirstRowSplitter[] {
    const tree = paneTrees.value[projectId]
    if (!tree) return []
    const result: FirstRowSplitter[] = []
    let nextIndex = 0

    function walk(node: TreeNode): string[] {
      if (node.type === 'leaf') { nextIndex++; return [node.groupId] }
      if (node.type === 'horizontal') {
        const left = walk(node.children[0])
        result.push({ nodeId: node.id, index: nextIndex })
        const right = walk(node.children[1])
        return [...left, ...right]
      }
      return walk(node.children[0])
    }
    walk(tree)
    return result
  }

  function getAllTabs(projectId: string): Tab[] {
    const tree = paneTrees.value[projectId]
    if (!tree) return []
    return collectGroupIds(tree).flatMap(gid => getGroupTabs(projectId, gid))
  }

  // Compatibility wrappers for components that haven't migrated
  function getProjectTabs(projectId: string): Tab[] {
    return getAllTabs(projectId)
  }

  function getActiveTabId(projectId: string): string | null {
    const fgId = focusedGroupId.value[projectId]
    if (!fgId) return null
    return getGroupActiveTabId(projectId, fgId)
  }

  function getActiveTab(projectId: string): Tab | null {
    const fgId = focusedGroupId.value[projectId]
    if (!fgId) return null
    return getGroupActiveTab(projectId, fgId)
  }

  // --- Persistence ---

  async function load() {
    const storedTrees = await window.electronAPI.storeGet('paneTrees')
    if (storedTrees && typeof storedTrees === 'object') {
      paneTrees.value = storedTrees as Record<string, TreeNode>
    }
    const storedGroups = await window.electronAPI.storeGet('tabGroups')
    if (storedGroups && typeof storedGroups === 'object') {
      tabGroups.value = storedGroups as Record<string, Record<string, TabGroup>>
    }
    const storedFocus = await window.electronAPI.storeGet('focusedGroupId')
    if (storedFocus && typeof storedFocus === 'object') {
      focusedGroupId.value = storedFocus as Record<string, string | null>
    }

    if (Object.keys(paneTrees.value).length === 0) {
      await migrateFromLegacy()
    }

    // 为缺少 lastAccessedAt 的存量标签按顺序补齐递增时间戳，避免 LRU 淘汰乱序
    const baseTs = Date.now()
    let offset = 0
    for (const groups of Object.values(tabGroups.value)) {
      for (const group of Object.values(groups)) {
        for (const tab of group.tabs) {
          if (typeof tab.lastAccessedAt !== 'number' || !Number.isFinite(tab.lastAccessedAt)) {
            tab.lastAccessedAt = baseTs + offset
            offset++
          }
          // 「不休眠」字段归一（N2）：只有严格 true 才算勾选，脏值（'true' / 1 / '1'）直接清掉，
          // 不把脏数据继续留在存档 JSON 里。
          if (tab.keepAwake !== undefined && !normalizeKeepAwake(tab.keepAwake)) {
            delete tab.keepAwake
          }
        }
      }
    }

    // 编号签发器：backfill 内部会先把计数器抬到 max(持久化 seq, 现有最大 tabNo)，
    // 再给缺失编号的存量标签逐个发号 —— 幂等，每次启动都跑。
    await backfillTabNumbers()
  }

  /** 现有标签里最大的 tabNo（没有则 0）。 */
  function maxExistingTabNo(): number {
    let max = 0
    for (const groups of Object.values(tabGroups.value)) {
      for (const group of Object.values(groups)) {
        for (const tab of group.tabs) {
          if (typeof tab.tabNo === 'number' && Number.isFinite(tab.tabNo) && tab.tabNo > max) {
            max = Math.floor(tab.tabNo)
          }
        }
      }
    }
    return max
  }

  /**
   * 补齐存量标签的 `tabNo` —— **幂等**，每次启动、每次工作区恢复都跑一遍（M1）。
   *
   * 为什么不再用一次性 flag：存档恢复（workspaces.ts apply）会把 tabGroups 整体
   * 替换成存档里的内容，那里面可能全是没编号的老标签；flag 早已是 true，于是
   * 这些标签永远拿不到编号。现在改成「扫一遍，缺就补」，没有 flag 可失效。
   *
   * 分配顺序：项目顺序（与左栏一致）→ paneTree leaf 顺序 → group 内 tabs 数组顺序，
   * 保证编号与用户看到的标签顺序一致且可复现。
   * 项目顺序直接读持久化里的 projects，避免 tabs↔projects 两个 store 互相 import。
   *
   * 开头先 hydrate：把签发器抬到 max(持久化 seq, 现有最大 tabNo) 之上，避免存档里
   * 带来的大编号与新签发的号撞车。
   */
  async function backfillTabNumbers() {
    await hydrateTabNumbers(maxExistingTabNo())

    const order: string[] = []
    try {
      const storedProjects = await window.electronAPI.storeGet('projects')
      if (Array.isArray(storedProjects)) {
        for (const p of storedProjects as Array<{ id?: unknown }>) {
          if (p && typeof p.id === 'string') order.push(p.id)
        }
      }
    } catch {
      /* ignore */
    }
    // 兜底：没有对应项目的 paneTree（项目已删除等）追加在后面，也要补齐编号
    for (const pid of Object.keys(paneTrees.value)) {
      if (!order.includes(pid)) order.push(pid)
    }

    let changed = false
    for (const pid of order) {
      const tree = paneTrees.value[pid]
      if (!tree) continue
      for (const gid of collectGroupIds(tree)) {
        const group = tabGroups.value[pid]?.[gid]
        if (!group) continue
        for (const tab of group.tabs) {
          if (typeof tab.tabNo === 'number' && tab.tabNo > 0) continue
          tab.tabNo = allocateTabNo()
          changed = true
        }
      }
    }

    if (changed) {
      await doPersist()
    }
  }

  async function migrateFromLegacy() {
    const oldTabs = await window.electronAPI.storeGet('tabs')
    const oldActive = await window.electronAPI.storeGet('activeTabId')

    if (oldTabs && typeof oldTabs === 'object') {
      const tabsRecord = oldTabs as Record<string, Tab[]>
      const activeRecord =
        oldActive && typeof oldActive === 'object'
          ? (oldActive as Record<string, string | null>)
          : {}

      for (const projectId of Object.keys(tabsRecord)) {
        const groupId = uuidv4()
        const tabs = tabsRecord[projectId] || []
        if (!tabGroups.value[projectId]) tabGroups.value[projectId] = {}
        tabGroups.value[projectId][groupId] = {
          id: groupId,
          tabs,
          activeTabId: activeRecord[projectId] ?? tabs[0]?.id ?? null
        }
        paneTrees.value[projectId] = createDefaultTree(groupId)
        focusedGroupId.value[projectId] = groupId
      }
      await doPersist()
    }
  }

  async function doPersist() {
    await window.electronAPI.storeSet('paneTrees', toPlainObject(paneTrees.value))
    await window.electronAPI.storeSet('tabGroups', toPlainObject(tabGroups.value))
    await window.electronAPI.storeSet('focusedGroupId', toPlainObject(focusedGroupId.value))
  }

  function removeTerminalSessions(tabs: Tab[]) {
    const terminalStore = useTerminalStore()
    for (const t of tabs) {
      if (t.type === 'terminal') terminalStore.removeSession(t.id)
    }
    releaseTabTargets(tabs)
  }

  /**
   * 回收标签在**主进程**的 `#N → webContentsId` 映射（标签已消失）。
   * 注意：这里绝不改动编号签发计数器 —— 关闭标签不释放编号，只是让 `#N` 变成
   * 「未找到」，避免旧编号被下一个新标签复用。
   */
  function releaseTabTargets(tabs: Tab[]) {
    for (const t of tabs) {
      if (typeof t.tabNo !== 'number') continue
      try {
        void window.electronAPI.assistantTabUnregister(t.tabNo).catch(() => {})
      } catch {
        /* preload 未就绪时忽略 */
      }
    }
  }

  // Drop ALL state for a project (pane tree, tab groups, focus). Called when a
  // project is removed — otherwise its tabs/groups stay in memory (and in the
  // persisted store) forever.
  async function purgeProject(projectId: string) {
    if (!tabGroups.value[projectId] && !paneTrees.value[projectId]) return
    const allTabs = Object.values(tabGroups.value[projectId] ?? {}).flatMap(g => g.tabs)
    removeTerminalSessions(allTabs)
    delete tabGroups.value[projectId]
    delete paneTrees.value[projectId]
    delete focusedGroupId.value[projectId]
    await doPersist()
  }

  // --- Group helpers ---

  function ensureProject(projectId: string): string {
    if (!tabGroups.value[projectId]) tabGroups.value[projectId] = {}

    if (!paneTrees.value[projectId]) {
      const groupId = uuidv4()
      tabGroups.value[projectId][groupId] = { id: groupId, tabs: [], activeTabId: null }
      paneTrees.value[projectId] = createDefaultTree(groupId)
      focusedGroupId.value[projectId] = groupId
      return groupId
    }

    if (!focusedGroupId.value[projectId]) {
      const leaves = collectLeaves(paneTrees.value[projectId])
      const gid = leaves[0]?.groupId
      if (gid) {
        focusedGroupId.value[projectId] = gid
        return gid
      }
      // fallback: create a new group
      const groupId = uuidv4()
      tabGroups.value[projectId][groupId] = { id: groupId, tabs: [], activeTabId: null }
      paneTrees.value[projectId] = createDefaultTree(groupId)
      focusedGroupId.value[projectId] = groupId
      return groupId
    }

    // Verify the focused group still exists, otherwise fix
    if (!tabGroups.value[projectId][focusedGroupId.value[projectId]!]) {
      const leaves = collectLeaves(paneTrees.value[projectId])
      const gid = leaves[0]?.groupId
      if (gid) {
        focusedGroupId.value[projectId] = gid
        return gid
      }
    }

    return focusedGroupId.value[projectId]!
  }

  function findTabGroup(
    projectId: string,
    tabId: string
  ): { groupId: string; group: TabGroup } | null {
    const groups = tabGroups.value[projectId]
    if (!groups) return null
    for (const [gid, g] of Object.entries(groups)) {
      if (g.tabs.some(t => t.id === tabId)) {
        return { groupId: gid, group: g }
      }
    }
    return null
  }

  // --- Pane operations ---

  function splitPane(projectId: string, direction: 'horizontal' | 'vertical', templateTab?: Tab) {
    const fgId = focusedGroupId.value[projectId]
    if (!fgId) return

    const tree = paneTrees.value[projectId]
    if (!tree) return

    const leaf = findLeaf(tree, fgId)
    if (!leaf) return

    const newGroupId = uuidv4()
    if (!tabGroups.value[projectId]) tabGroups.value[projectId] = {}

    let newTabs: Tab[] = []
    if (templateTab) {
      // Clone the template tab but with new ID. tabNo MUST be re-issued: the
      // spread would otherwise copy the template's number and create a
      // duplicate global id.
      newTabs = [{ ...templateTab, id: uuidv4(), tabNo: allocateTabNo() }]
    }
    tabGroups.value[projectId][newGroupId] = {
      id: newGroupId,
      tabs: newTabs,
      activeTabId: newTabs[0]?.id ?? null
    }

    const newLeaf: PaneNode = { id: uuidv4(), type: 'leaf', groupId: newGroupId }

    const split: SplitNode = {
      id: uuidv4(),
      type: direction,
      children: [leaf, newLeaf],
      sizes: [0.5, 0.5]
    }

    paneTrees.value[projectId] = replaceNode(tree, leaf.id, split)
    focusedGroupId.value[projectId] = newGroupId
    doPersist()
  }

  function closePane(projectId: string, groupId: string) {
    const tree = paneTrees.value[projectId]
    if (!tree) return

    const leaves = collectLeaves(tree)
    if (leaves.length <= 1) return

    const leaf = findLeaf(tree, groupId)
    if (!leaf) return

    let newTree = tree
    let newFocusId: string | null = null

    const parentInfo = findParentSplit(tree, leaf.id)
    if (parentInfo) {
      const sibling = parentInfo.parent.children[parentInfo.index === 0 ? 1 : 0]
      newTree = replaceNode(tree, parentInfo.parent.id, sibling)
      newFocusId = firstLeaf(sibling).groupId
    }

    paneTrees.value[projectId] = newTree

    if (tabGroups.value[projectId]) {
      removeTerminalSessions(tabGroups.value[projectId][groupId]?.tabs ?? [])
      delete tabGroups.value[projectId][groupId]
    }

    focusedGroupId.value[projectId] = newFocusId
    doPersist()
  }

  function focusPane(projectId: string, groupId: string) {
    focusedGroupId.value[projectId] = groupId
    doPersist()
  }

  function resizeSplit(projectId: string, nodeId: string, sizes: [number, number]) {
    const tree = paneTrees.value[projectId]
    if (!tree) return
    paneTrees.value[projectId] = updateSplitSizes(tree, nodeId, sizes)
    doPersist()
  }

  /**
   * 强制执行 Mir 工作区（`mir-workspace`）的标签数量上限（LRU 淘汰）。
   * 返回实际被关闭的标签 ID 列表。
   */
  function enforceMirWorkspaceTabLimit(overrideMaxTabs?: number): string[] {
    const groupsMap = tabGroups.value[MIR_WORKSPACE_PROJECT_ID]
    if (!groupsMap) return []
    let maxTabs = overrideMaxTabs
    if (maxTabs === undefined) {
      try {
        maxTabs = useSettingsStore().settings.mirWorkspaceMaxTabs
      } catch {
        maxTabs = 10
      }
    }
    const groups = Object.values(groupsMap)
    const toEvict = selectMirWorkspaceTabsToEvict({
      groups,
      maxTabs,
      activeTerminalIds: activeTerminalIds.value
    })
    if (toEvict.length === 0) return []

    const evictedIds: string[] = []
    for (const { groupId, tab } of toEvict) {
      const group = groupsMap[groupId]
      if (!group) continue
      const idx = group.tabs.findIndex(t => t.id === tab.id)
      if (idx === -1) continue
      const [removed] = group.tabs.splice(idx, 1)
      if (removed.type === 'terminal') removeTerminalSessions([removed])
      else releaseTabTargets([removed])
      evictedIds.push(removed.id)
      if (group.tabs.length === 0) {
        nextTick(() => closePane(MIR_WORKSPACE_PROJECT_ID, groupId))
      }
    }
    if (evictedIds.length > 0) {
      doPersist()
    }
    return evictedIds
  }

  // --- Tab CRUD ---

  async function addTab(
    projectId: string,
    type: TabType,
    extra?: Partial<Tab>
  ): Promise<Tab> {
    const fgId = ensureProject(projectId)
    const group = tabGroups.value[projectId][fgId]
    const tab: Tab = {
      id: uuidv4(),
      projectId,
      type,
      title: defaultTitle(type),
      ...extra,
      // 归属缺省按用户（保守）：只有 assistantBridge 的 mir_open_web 分支会显式传 'assistant'
      ...(type === 'browser' && extra?.webOrigin === undefined ? { webOrigin: 'user' as const } : {}),
      // Spread first, then issue: callers must never be able to hand us a
      // duplicate global number.
      tabNo: allocateTabNo(),
      lastAccessedAt: Date.now()
    }
    group.tabs.push(tab)
    group.activeTabId = tab.id
    if (projectId === MIR_WORKSPACE_PROJECT_ID) {
      enforceMirWorkspaceTabLimit()
    }
    doPersist()
    return tab
  }

  async function closeTab(projectId: string, tabId: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const { groupId, group } = result
    const idx = group.tabs.findIndex(t => t.id === tabId)
    if (idx === -1) return

    const tab = group.tabs[idx]
    try {
      const recentStore = useRecentStore()
      recentStore.tabClosed(
        {
          type: tab.type,
          title: tab.title,
          terminalCwd: tab.terminalCwd,
          browserUrl: tab.browserUrl,
          filePath: tab.filePath,
          acpSessionId: tab.acpSessionId
        },
        projectId
      )
    } catch { /* ignore if store not loaded */ }

    group.tabs.splice(idx, 1)
    if (tab.type === 'terminal') removeTerminalSessions([tab])
    // 非终端标签不会走 removeTerminalSessions，这里单独回收主进程的 #N 映射
    else releaseTabTargets([tab])
    if (group.activeTabId === tabId) {
      group.activeTabId =
        group.tabs[Math.max(0, idx - 1)]?.id ?? group.tabs[0]?.id ?? null
    }

    if (group.tabs.length === 0) {
      nextTick(() => closePane(projectId, groupId))
    }

    doPersist()
  }

  /**
   * 切换当前标签。
   *
   * `opts.userInitiated` 必须由**用户触发**的入口（标签栏点击/键盘切换/浏览器式快捷键）
   * 显式传 `true`：此时若目标是 Mirai 自建的网页标签，会永久标记 `webTouchedByUser`
   * （之后绝不参与任何自动回收）。Mirai 自己的 `mir_tab_manage activate` 等不传，
   * 从而不会把待回收的标签误判为用户已接管。
   */
  async function setActiveTab(projectId: string, tabId: string, opts?: { userInitiated?: boolean }) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    result.group.activeTabId = tabId
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (tab) {
      tab.lastAccessedAt = Date.now()
      if (opts?.userInitiated === true && tab.webOrigin === 'assistant') {
        tab.webTouchedByUser = true
      }
    }
    focusedGroupId.value[projectId] = result.groupId
    doPersist()
  }

  /** 标记网页标签已被 Mirai 读完（上限淘汰时优先被淘汰）。 */
  async function markWebTabConsumed(projectId: string, tabId: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (!tab) return
    if (tab.webConsumed === true) return
    tab.webConsumed = true
    doPersist()
  }

  /**
   * 一次性关闭所有「已被 Mirai 读完且用户未接管」的 assistant 网页标签。
   * 返回被关闭的标签 id 列表（供 UI 反馈）。
   */
  async function closeConsumedWebTabs(projectId?: string): Promise<string[]> {
    const closed: string[] = []
    const projectIds = projectId ? [projectId] : Object.keys(tabGroups.value)
    for (const pid of projectIds) {
      const groups = tabGroups.value[pid]
      if (!groups) continue
      for (const group of Object.values(groups)) {
        const targets = group.tabs.filter(
          (t) =>
            t.type === 'browser' &&
            t.webOrigin === 'assistant' &&
            t.webConsumed === true &&
            t.webTouchedByUser !== true
        )
        for (const t of targets) {
          await closeTab(pid, t.id)
          closed.push(t.id)
        }
      }
    }
    return closed
  }

  async function renameTab(projectId: string, tabId: string, title: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (tab) {
      tab.title = title
      doPersist()
    }
  }

  async function updateTab(projectId: string, tabId: string, patch: Partial<Tab>) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (tab) {
      Object.assign(tab, patch)
      if (!('lastAccessedAt' in patch)) {
        tab.lastAccessedAt = Date.now()
      }
      doPersist()
    }
  }

  /** 按全局标签编号反查标签（跨项目 / 跨分屏组）。 */
  function findTabByNo(tabNo: number): { projectId: string; groupId: string; tabId: string; tab: Tab } | null {
    if (typeof tabNo !== 'number' || !Number.isInteger(tabNo) || tabNo <= 0) return null
    for (const [projectId, groups] of Object.entries(tabGroups.value)) {
      if (!groups) continue
      for (const [groupId, group] of Object.entries(groups)) {
        for (const tab of group.tabs) {
          if (tab.tabNo === tabNo) return { projectId, groupId, tabId: tab.id, tab }
        }
      }
    }
    return null
  }

  async function togglePinTab(projectId: string, tabId: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (tab) {
      tab.pinned = !tab.pinned
      // 用户主动固定 = 用户接管该标签，之后绝不参与任何自动回收
      if (tab.pinned && tab.webOrigin === 'assistant') tab.webTouchedByUser = true
      tab.lastAccessedAt = Date.now()
      doPersist()
    }
  }

  async function reorderTabs(projectId: string, groupId: string, from: number, to: number) {
    const group = tabGroups.value[projectId]?.[groupId]
    if (!group) return
    const [item] = group.tabs.splice(from, 1)
    group.tabs.splice(to, 0, item)
    doPersist()
  }

  async function closeOtherTabs(projectId: string, tabId: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    removeTerminalSessions(result.group.tabs.filter(t => t.id !== tabId))
    result.group.tabs = result.group.tabs.filter(t => t.id === tabId)
    result.group.activeTabId = tabId
    doPersist()
  }

  async function closeTabsToRight(projectId: string, groupId: string, tabId: string) {
    const group = tabGroups.value[projectId]?.[groupId]
    if (!group) return
    const idx = group.tabs.findIndex(t => t.id === tabId)
    if (idx === -1) return
    removeTerminalSessions(group.tabs.slice(idx + 1))
    group.tabs = group.tabs.slice(0, idx + 1)
    if (!group.tabs.find(t => t.id === group.activeTabId)) {
      group.activeTabId = tabId
    }
    doPersist()
  }

  async function duplicateTab(projectId: string, tabId: string) {
    const result = findTabGroup(projectId, tabId)
    if (!result) return
    const tab = result.group.tabs.find(t => t.id === tabId)
    if (!tab) return
    const newTab: Tab = { ...tab, id: uuidv4(), tabNo: allocateTabNo(), lastAccessedAt: Date.now() }
    result.group.tabs.push(newTab)
    result.group.activeTabId = newTab.id
    focusedGroupId.value[projectId] = result.groupId
    if (projectId === MIR_WORKSPACE_PROJECT_ID) {
      enforceMirWorkspaceTabLimit()
    }
    doPersist()
  }

  function moveTab(
    projectId: string,
    tabId: string,
    toGroupId: string,
    insertIndex?: number
  ) {
    if (!tabGroups.value[projectId]) return
    const toGroup = tabGroups.value[projectId][toGroupId]
    if (!toGroup) return

    const from = findTabGroup(projectId, tabId)
    if (!from) return
    if (from.groupId === toGroupId) return // same group

    const tabIdx = from.group.tabs.findIndex(t => t.id === tabId)
    if (tabIdx === -1) return

    const [tab] = from.group.tabs.splice(tabIdx, 1)

    if (from.group.activeTabId === tabId) {
      from.group.activeTabId =
        from.group.tabs[Math.max(0, tabIdx - 1)]?.id ??
        from.group.tabs[0]?.id ??
        null
    }

    const idx = insertIndex ?? toGroup.tabs.length
    toGroup.tabs.splice(idx, 0, tab)
    toGroup.activeTabId = tab.id
    focusedGroupId.value[projectId] = toGroupId

    if (from.group.tabs.length === 0) {
      nextTick(() => closePane(projectId, from.groupId))
    }

    doPersist()
  }

  return {
    paneTrees,
    tabGroups,
    focusedGroupId,
    getPaneTree,
    getGroup,
    getGroupTabs,
    getGroupActiveTabId,
    getGroupActiveTab,
    getFocusedGroupId,
    getFirstRowPaneIds,
    getFirstRowPanes,
    getFirstRowSplitters,
    getAllTabs,
    getProjectTabs,
    getActiveTabId,
    getActiveTab,
    findTabGroup,
    findTabByNo,
    load,
    doPersist,
    backfillTabNumbers,
    purgeProject,
    splitPane,
    closePane,
    focusPane,
    resizeSplit,
    addTab,
    closeTab,
    setActiveTab,
    markWebTabConsumed,
    closeConsumedWebTabs,
    renameTab,
    updateTab,
    togglePinTab,
    reorderTabs,
    closeOtherTabs,
    closeTabsToRight,
    duplicateTab,
    moveTab,
    ensureProject,
    enforceMirWorkspaceTabLimit,
    markTerminalActive,
    markTerminalInactive
  }
})

function defaultTitle(type: TabType): string {
  switch (type) {
    case 'terminal':
      return 'Terminal'
    case 'editor':
      return 'Editor'
    case 'browser':
      return 'Browser'
    case 'file':
      return 'File'
    case 'diff':
      return 'Diff'
    case 'git-graph':
      return 'Git Graph'
    case 'settings':
      return 'Settings'
    default:
      return resolveTabTitle(type)
  }
}