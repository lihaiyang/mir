/**
 * 工作区 Agent 会话页顶栏「会话 (N)」浮层的点选决策（纯函数，无 Vue / Pinia 依赖，便于自测）。
 *
 * 分支（见 AcpChatTab.onSidebarPick）：
 * ① 该 session 已经在某个 acp-chat tab 打开 → 切过去（同项目的优先，跨项目由调用方切 activeProject）；
 * ② 当前 tab 还是空会话（没挂 session）→ 就地恢复，不再新开 tab；
 * ③' 当前 tab 已有活跃会话 + `reuseCurrentTab`（Mir 工作区 mir-workspace）→ `rebind-here`：
 *    就地改绑当前 tab 到被点选的会话（复用同一个 agent 标签）；
 * ③ 当前 tab 已有活跃会话 + 普通项目 → 新开一个 acp-chat tab（一会话一 tab）。
 */

import { MIR_WORKSPACE_PROJECT_ID } from '../stores/tabEviction'

export interface OpenAcpTabRef {
  projectId: string
  tabId: string
}

export type SessionPickAction =
  | { kind: 'activate'; projectId: string; tabId: string }
  | { kind: 'restore-here' }
  | { kind: 'rebind-here' }
  | { kind: 'open-new-tab' }

/**
 * 该项目是否「点选历史会话时就地复用当前 agent 标签」：只有 Mir 工作区（mir-workspace）是。
 * 普通项目保持「一会话一 tab」，不受影响。
 */
export function shouldReuseChatTab(projectId: string): boolean {
  return projectId === MIR_WORKSPACE_PROJECT_ID
}

/** ① 在已打开的 acp-chat tab 里挑一个：同项目优先，否则取第一个 */
export function pickOpenTab(
  openTabs: readonly OpenAcpTabRef[],
  currentProjectId: string
): OpenAcpTabRef | null {
  if (openTabs.length === 0) return null
  return openTabs.find((t) => t.projectId === currentProjectId) ?? openTabs[0]
}

/** 决定点选一条历史会话后要做什么（①②③'③） */
export function decideSessionPick(input: {
  openTabs: readonly OpenAcpTabRef[]
  currentProjectId: string
  /** 当前 tab 是否已经挂上了活跃 session */
  hasSession: boolean
  /** 是否允许就地改绑当前 tab（Mir 工作区为 true；缺省 false → 普通项目行为不变） */
  reuseCurrentTab?: boolean
}): SessionPickAction {
  const existing = pickOpenTab(input.openTabs, input.currentProjectId)
  if (existing) {
    return { kind: 'activate', projectId: existing.projectId, tabId: existing.tabId }
  }
  if (!input.hasSession) return { kind: 'restore-here' }
  return input.reuseCurrentTab ? { kind: 'rebind-here' } : { kind: 'open-new-tab' }
}

/** 顶栏工具栏是否渲染：Mirai 页内嵌实例（hideHeaderActions）与 __remote__ 项目不渲染 */
export function shouldShowWorkspaceToolbar(hideHeaderActions: boolean, projectId: string, remoteProjectId: string): boolean {
  return !hideHeaderActions && projectId !== remoteProjectId
}

/** 顶栏「打开目录」/「记忆 (N)」的可见性判断用的项目形状（只取用到的两个字段） */
export interface ProjectLike {
  path?: string
  virtual?: string | boolean
}

/**
 * 是否对该项目启用「项目记忆」与「打开目录」：
 * - 虚拟项目（`mir-workspace`，`path` 是用户 home，见 stores/projects.ts）**不是真实项目目录**，
 *   若照常计算会把项目记忆键到 home（`<用户名>-<hash8>.md`），与「在 home 目录开真实项目」互相覆盖，
 *   因此虚拟项目直接跳过项目记忆（记忆按钮隐藏）；
 * - 没有项目目录（拿不到 path）时同样不启用。
 */
export function shouldShowProjectMemory(
  project: ProjectLike | null | undefined,
  projectPath: string
): boolean {
  if (project?.virtual) return false
  return Boolean(projectPath)
}
