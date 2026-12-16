import { reactive } from 'vue'

/**
 * 「历史会话」全局浮层状态（模块级 reactive 单例 + App.vue 全局挂载，参照 useContextMenu）。
 *
 * 背景：会话历史入口在 v0.3.130 里是「写 layoutStore.rightActivePanel = 'acp-agents'」，
 * 但该右栏面板已被撤销（右栏只留 files/git/search）。现在统一改为打开这个全局浮层：
 * - 左栏 Mirai 行 / 项目行右键菜单的「历史会话（N）」；
 * - 任何其它需要「看历史会话」的入口。
 */
export type SessionHistoryScopeMode = 'all' | 'project' | 'assistant'

export interface SessionHistoryPopoverState {
  visible: boolean
  scope: SessionHistoryScopeMode
  projectPath: string
  projectId: string
}

const state = reactive<SessionHistoryPopoverState>({
  visible: false,
  scope: 'all',
  projectPath: '',
  projectId: ''
})

function open(opts?: {
  scope?: SessionHistoryScopeMode
  projectPath?: string | null
  projectId?: string
}): void {
  state.scope = opts?.scope ?? 'all'
  state.projectPath = opts?.projectPath ?? ''
  state.projectId = opts?.projectId ?? ''
  state.visible = true
}

function close(): void {
  state.visible = false
}

export function useSessionHistoryPopover() {
  return { state, open, close }
}
