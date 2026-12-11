/**
 * Mir 助理（主进程 ↔ 渲染进程）控制桥契约。
 */

export interface AssistantCommandRequest {
  requestId: string
  action:
    | 'get_state'
    | 'get_editor_context'
    | 'settings_get'
    | 'settings_set'
    | 'switch_project'
    | 'add_project'
    | 'remove_project'
    | 'rename_project'
    | 'pin_project'
    | 'open_file'
    | 'open_diff'
    | 'open_web'
    | 'tab_manage'
    | 'set_layout'
    | 'ui_action'
    | 'notify'
    | 'terminal_list'
    | 'terminal_exec'
    | 'terminal_close'
    | 'browser_open'
    | 'browser_read'
    | 'browser_eval'
    | 'browser_tabs'
    | 'browser_tab_pin'
    | 'browser_set_vertical'
    | 'webpage_list'
    | 'webpage_open'
  params: Record<string, unknown>
}

export interface AssistantCommandResult {
  requestId: string
  ok: boolean
  data?: unknown
  error?: string
}
