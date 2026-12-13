import type { AcpEvent } from '../../shared/acp'
import { isSilentBackgroundPlaceholderText } from '../../shared/silentTurn'

type PromptEndEvent = Extract<AcpEvent, { type: 'prompt-end' }>

const NON_SILENT_WAKE_KINDS = new Set(['queue_blocked', 'permission_request'])

export interface TurnActivity {
  calledTaskDispatch?: boolean
  hasUserDecision?: boolean
  replyText?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 判断一条工具调用标题是否匹配目标 MCP/内建工具名
 * （兼容 `mcp__mir-ide__<name>`、`<name>` 及带 ` · 参数` 后缀的展示标题）。
 */
export function matchesRemoteToolName(title: string | null | undefined, toolName: string): boolean {
  const trimmed = (title ?? '').trim()
  if (!trimmed) return false
  const head = trimmed.split(/\s+·\s+/)[0]?.trim() ?? ''
  if (!head) return false
  return head === toolName || head.endsWith(`__${toolName}`) || head.endsWith(`/${toolName}`)
}

/**
 * 判断一条工具调用是否属于需要用户介入/拍板的决策标记：
 * - `mir_task` 设置 `status: 'blocked'`
 * - `mir_task` 传入非空 `attention`（卡点提问）
 * - `mir_task` 设置 `waitingOn: 'user'` 或 `'approval'`
 */
export function isUserDecisionToolCall(title: string | null | undefined, rawInput: unknown): boolean {
  if (!matchesRemoteToolName(title, 'mir_task')) return false
  const input = asRecord(rawInput)
  if (!input) return false
  if (input.status === 'blocked') return true
  if (input.waitingOn === 'user' || input.waitingOn === 'approval') return true
  if (input.attention !== undefined && input.attention !== null && input.attention !== '') {
    return true
  }
  return false
}

/**
 * 判断一次主会话 prompt-end 是否属于「主会话与 Worker/分支之间的纯后台内部协作调度轮次」。
 *
 * 规则：
 * - 若该轮次混入过远程用户输入（`hasRemoteInput === true`），必须放行以免漏回用户消息；
 * - `source === 'worker-dispatch'` 属于派发给 Worker 的轮次，直接静音；
 * - `source !== 'assistant-wake'`（如 `user` / `remote` / `system`）必须放行；
 * - `wakeKind` 属于定时任务或 Webhook 唤醒（`schedule_trigger` / `schedule_webhook`），必须放行；
 * - `event.error` 存在，必须放行避免静默吞错；
 * - `wakeKind === 'queue_blocked'`，必须放行提醒用户；
 * - `activity?.hasUserDecision === true`（显式标记需用户决策/审批），必须放行；
 * - `activity?.calledTaskDispatch === true`（纯后台中间调度：继续派发了下一步/返工），静音不打扰 IM；
 * - `activity?.replyText` 命中 `isSilentBackgroundPlaceholderText`（如 `（后台继续等待...）` 类内部静默占位句），静音不打扰 IM；
 * - 其余情况（例如 `assistant-wake` + 未继续调用 `mir_task_dispatch` 且产出正式汇报）放行推送到 QQ/飞书/微信。
 */
export function isInternalWorkerCoordinationTurn(
  event: Pick<PromptEndEvent, 'source' | 'wakeKind' | 'replyPolicy' | 'silent' | 'hasRemoteInput' | 'error'>,
  activity?: TurnActivity
): boolean {
  if (event.hasRemoteInput) return false
  if (event.source === 'worker-dispatch') return true
  if (event.source !== 'assistant-wake') return false
  if (event.wakeKind && (event.wakeKind === 'schedule_trigger' || event.wakeKind === 'schedule_webhook')) return false
  if (event.error) return false
  if (event.wakeKind === 'ingress_event') {
    if (activity?.hasUserDecision) return false
    if (event.replyPolicy === 'silent' || event.silent === true) {
      return true
    }
    if (typeof activity?.replyText === 'string' && isSilentBackgroundPlaceholderText(activity.replyText)) {
      return true
    }
    return false
  }
  if (event.wakeKind && NON_SILENT_WAKE_KINDS.has(event.wakeKind)) return false
  if (activity?.hasUserDecision) return false
  if (activity?.calledTaskDispatch) return true
  if (typeof activity?.replyText === 'string' && isSilentBackgroundPlaceholderText(activity.replyText)) {
    return true
  }
  return false
}
