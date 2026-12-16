/**
 * ACP 会话「是否仍然存活」的共用判定（纯函数，无 Vue / Pinia 依赖，便于自测）。
 *
 * 两处必须共用同一口径，避免判定分叉：
 * - `stores/acp.ts` 的 `restoreTabSession()`：已存活的会话直接复用，不重发 `session/load`；
 * - `AcpChatTab.vue` 的 `openIntoCurrentTab()`：就地改绑到存活会话时只 `updateTab` + `setActiveTab`，
 *   不重发 `session/load`——主进程 `loadSession` 会 `sessions.set(sessionId, newSessionRuntime(...))`
 *   覆盖原 runtime，可能打断仍在跑的那一轮；对 `capabilities.loadSession === false` 的 Agent 还会直接
 *   抛错，把活着的会话退化成只读本地快照（UI 显示已断开 / 可恢复）。
 */
import type { AcpSessionStatus } from '@shared/acp'

/** 会话状态是否「已挂在活着的 Agent 上」（active / interrupted）；loading / closed / 未知都不算 */
export function isAcpSessionStatusAlive(status: AcpSessionStatus | undefined | null): boolean {
  return status !== undefined && status !== null && status !== 'loading' && status !== 'closed'
}

/** 按 session state 判定（state 不存在 → 视为不存活） */
export function isAcpSessionAlive(
  state: { session?: { status?: AcpSessionStatus } } | null | undefined
): boolean {
  return isAcpSessionStatusAlive(state?.session?.status)
}

/**
 * 就地改绑当前 tab 到某会话时的动作：
 * - `rebind-only`：目标会话仍存活 → 只改绑（+ 激活），不重发 `session/load`；
 * - `load`：目标会话不存活 / 未知 → 走 `loadSession`（含失败回落本地快照）。
 */
export type ChatTabRebindPlan = 'rebind-only' | 'load'

export function planChatRebind(
  state: { session?: { status?: AcpSessionStatus } } | null | undefined
): ChatTabRebindPlan {
  return isAcpSessionAlive(state) ? 'rebind-only' : 'load'
}
