import type { AcpEvent } from '../../shared/acp'

type PromptEndEvent = Extract<AcpEvent, { type: 'prompt-end' }>

const SCHEDULE_WAKE_KINDS = new Set(['schedule_trigger', 'schedule_webhook'])

/**
 * 判断一次主会话 prompt-end 是否属于「主会话与 Worker/分支之间的内部协作唤醒轮次」。
 *
 * 规则：
 * - 仅当 `source` 为 `assistant-wake` 或 `worker-dispatch` 时才可能是内部协作轮次；
 * - 若该轮次混入过远程用户输入（`hasRemoteInput === true`），必须放行以免漏回用户消息；
 * - 若 `wakeKind` 属于定时任务或 Webhook 唤醒（`schedule_trigger` / `schedule_webhook`），必须放行；
 * - 其余（worker_idle / worker_cancelled / worker_closed / dispatch_failed / dispatch_unconfirmed /
 *   worker_error / startup_recovery / queue_wake / queue_blocked / assistant_wake 等）属于内部协作，跳过远程通道推送。
 */
export function isInternalWorkerCoordinationTurn(
  event: Pick<PromptEndEvent, 'source' | 'wakeKind' | 'hasRemoteInput'>
): boolean {
  if (event.hasRemoteInput) return false
  if (event.source === 'worker-dispatch') return true
  if (event.source !== 'assistant-wake') return false
  if (event.wakeKind && SCHEDULE_WAKE_KINDS.has(event.wakeKind)) return false
  return true
}
