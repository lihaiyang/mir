/**
 * 工作区 Agent 会话页顶栏「会话 (N)」浮层的点选决策（纯函数，无 Vue / Pinia 依赖，便于自测）。
 *
 * 分支（见 AcpChatTab.onSidebarPick）：
 * ① 该 session 已经在某个 acp-chat tab 打开 → 切过去（同项目的优先，跨项目由调用方切 activeProject）；
 * ② 当前 tab 还是空会话（没挂 session）→ 就地恢复，不再新开 tab；
 * ③' 当前 tab 已有活跃会话 + `reuseCurrentTab`（所有项目，除 `__remote__`）→ `rebind-here`：
 *    就地改绑当前 tab 到被点选的会话（复用同一个 agent 标签）；
 * ③ 当前 tab 已有活跃会话 + `reuseCurrentTab` 为 false（缺省值 / 守卫退回 / ⌘⌃⌥ 点击逃生舱）→
 *    新开一个 acp-chat tab。
 */

/** 页内嵌的 Mirai 远程项目 id（与 stores/remote.ts 的 REMOTE_PROJECT_ID 同值；此处写字面量以免引入 Pinia 依赖） */
const REMOTE_EMBED_PROJECT_ID = '__remote__'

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
 * 该项目是否「点选历史会话时就地复用当前 agent 标签」：**所有项目都复用**（v0.3.139 起，
 * 用户口径是通用的「切换会话还是同一个标签页，除非手动新建 Agent」）。
 * 唯一排除 `__remote__`（Mirai 页内嵌的远程工作区实例，纯防御——它本来就不渲染工具栏/侧栏）。
 */
export function shouldReuseChatTab(projectId: string): boolean {
  return projectId !== REMOTE_EMBED_PROJECT_ID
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
  /** 是否允许就地改绑当前 tab（缺省 false → 走 `open-new-tab`；作为守卫退回 / ⌘⌃⌥ 点击逃生舱的通道） */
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
