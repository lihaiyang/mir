import { reactive } from 'vue'

/**
 * 工作区 Agent 会话页左侧「会话侧边栏」开关状态（模块级 reactive 单例）。
 *
 * 对齐 Mirai 主页侧栏（RemotePanel.vue 的 sidebarOpen + localStorage
 * 'mir:assistant-sidebar-open'）：默认展开，只有显式存过 'false' 才收起；
 * 全应用只维护一份，供：
 * - `WorkspaceChatToolbar.vue` 的「会话 (N)」按钮开合（toggle）；
 * - `AcpChatTab.vue` 渲染侧栏 + 列表（open / scope / requestId）；
 * - `LeftPane.vue` 的「历史会话（N）」入口导航后置开并带范围（openFor）。
 */
export type WorkspaceSessionSidebarScope = 'all' | 'project' | 'assistant'

export const WORKSPACE_SESSION_SIDEBAR_STORAGE_KEY = 'mir:workspace-session-sidebar-open'

export interface WorkspaceSessionSidebarState {
  /** 侧栏是否展开（默认展开，与 Mirai 主页一致） */
  open: boolean
  /**
   * 侧栏列表的默认范围：`null` 表示跟随当前 tab 的项目语境
   * （有项目目录用 'project'，否则 'all'）；左栏「历史会话（N）」入口会显式指定。
   */
  scope: WorkspaceSessionSidebarScope | null
  /** 左栏入口带来的目录过滤基准（`scope='assistant'` 时为空串） */
  projectPath: string
  /** 每次 openFor 自增，供组件 watch（同一范围重复打开时也能重新同步） */
  requestId: number
}

function readInitialOpen(): boolean {
  try {
    return localStorage.getItem(WORKSPACE_SESSION_SIDEBAR_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

function writeOpen(open: boolean): void {
  try {
    localStorage.setItem(WORKSPACE_SESSION_SIDEBAR_STORAGE_KEY, String(open))
  } catch {
    // localStorage 不可用（隐私模式 / 测试环境）不影响内存里的开关状态
  }
}

const state = reactive<WorkspaceSessionSidebarState>({
  open: readInitialOpen(),
  scope: null,
  projectPath: '',
  requestId: 0
})

/** 开合侧栏（顶栏「会话 (N)」按钮） */
function toggle(): void {
  state.open = !state.open
  writeOpen(state.open)
}

function setOpen(open: boolean): void {
  state.open = open
  writeOpen(open)
}

/**
 * 置开侧栏并带上范围（左栏「历史会话（N）」入口）：
 * 记 scope / projectPath，requestId 自增让已挂载的 AcpChatTab 侧栏列表重新对齐范围。
 */
function openFor(opts: { scope?: WorkspaceSessionSidebarScope; projectPath?: string }): void {
  state.scope = opts.scope ?? null
  state.projectPath = opts.projectPath ?? ''
  state.requestId += 1
  setOpen(true)
}

export function useWorkspaceSessionSidebar() {
  return { state, toggle, setOpen, openFor }
}
