import type { ChatItem, NoticeChatItem, ToolChatItem } from '../stores/acp'

/**
 * 判断一条工具调用是否匹配目标 MCP/内建工具名（兼容 `mcp__mir-ide__<name>`、`<name>` 及带 ` · 参数` 后缀的展示标题）。
 */
function matchesToolName(item: ToolChatItem, toolName: string): boolean {
  const title = (item.toolCall.title ?? '').trim()
  if (!title) return false
  const head = title.split(/\s+·\s+/)[0]?.trim() ?? ''
  if (!head) return false
  return head === toolName || head.endsWith(`__${toolName}`) || head.endsWith(`/${toolName}`)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 判断一条工具调用是否属于需要用户介入/拍板的决策标记：
 * - `mir_task` 设置 `status: 'blocked'`
 * - `mir_task` 传入 `attention`（卡点提问）
 * - `mir_task` 设置 `waitingOn: 'user'` 或 `'approval'`
 */
function isUserDecisionToolCall(item: ToolChatItem): boolean {
  if (!matchesToolName(item, 'mir_task')) return false
  const input = asRecord(item.toolCall.rawInput)
  if (!input) return false
  if (input.status === 'blocked') return true
  if (input.waitingOn === 'user' || input.waitingOn === 'approval') return true
  if (input.attention !== undefined && input.attention !== null && input.attention !== '') {
    return true
  }
  return false
}

/**
 * 判断一个主会话后台唤醒轮次（`turnBackground`）是否属于「纯后台中间调度轮次」：
 * - 触发 notice 及本轮内不存在 `error` 级 notice；
 * - 本轮调用了 `mir_task_dispatch`（即继续派发了新任务 / 下一步 / 返工）；
 * - 本轮未调用需要用户介入的决策标记（如 `mir_task` 置 `status=blocked`、`attention` 或 `waitingOn=user/approval`）。
 *
 * 判定为 true 时，整轮（含 `trailing` 助手文本）全部折叠进后台调度块，主聊天流不弹出多余气泡；
 * 判定为 false 时（例如全部收口完成不再派发新任务、或触发 blocked/attention/error 需用户拍板），
 * 仅折叠过程步骤，`trailing` 正式回复作为正常气泡展现在主聊天流中。
 */
export function isSilentBackgroundOrchestrationTurn(
  trigger: NoticeChatItem,
  turnItems: readonly ChatItem[]
): boolean {
  if (trigger.level === 'error') return false

  let hasDispatch = false
  for (const item of turnItems) {
    if (item.kind === 'notice' && item.level === 'error') {
      return false
    }
    if (item.kind === 'tool') {
      if (isUserDecisionToolCall(item)) return false
      if (matchesToolName(item, 'mir_task_dispatch')) {
        hasDispatch = true
      }
    }
  }
  return hasDispatch
}
