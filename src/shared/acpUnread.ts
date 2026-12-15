/**
 * 左栏「会话未读数字角标」的纯逻辑（主进程 / 渲染进程 / 离线自测共用）。
 *
 * ⚠️ 本文件**不导入 electron、不导入 node:path**（渲染进程也会 import 它）。
 * 需要真实路径解析（`path.resolve`）的调用方自己去 resolve，再把结果传进来。
 *
 * 为什么未读表必须放主进程：
 * - 渲染器 `stores/acp.ts` 只处理「内存里有 state」的会话，后台会话（用户没打开过的
 *   分支会话 / 别的项目里起的 worker 会话）的 `prompt-end` 会被直接丢弃；
 * - `loadSession` 之前登记的占位会话 `cwd` 还是空串，主进程可以从 `sessions` /
 *   历史补齐 `cwd` / `role`。
 *
 * 为什么只认 `prompt-end`（绝不认 `session-update`）：
 * `agent_message_chunk` 每来一个 chunk 就发一条 `session-update`，按它计数会让角标
 * 每秒狂跳；`prompt-end` 才是「一轮结束」的稳定边界，一轮记 1。
 *
 * 明确不在范围内（不做，也不要试图实现）：
 * 1. 跨 MIR 实例：dev 版与正式版的数据目录是隔离的，没有跨实例 IPC，无法互相感知；
 * 2. 外部 CLI 直接起的 mir-harness 进程：MIR 不托管该进程，拿不到它的 ACP 事件。
 */
import type { AcpEvent, AcpSessionRole, AcpUnreadEntry } from './acp'

/** 角标数字上限：超过就显示 `99+`（与浏览器 / 网页行一致，避免左栏行宽被撑开） */
export const UNREAD_BADGE_MAX = 99
/** 计数上限：兜底防脏数据把 count 顶成天文数字（UI 侧仍然按 99+ 截断） */
export const UNREAD_COUNT_MAX = 999

/** 一次 turn 结束事件的未读计数输入（从 `prompt-end` 抽取出来的最小集） */
export interface AcpUnreadTurnInput {
  sessionId: string
  silent?: boolean
  source?: string
  wakeKind?: string
  error?: string
  /** 本轮是否混入过远程/入站用户输入（最高优先级：这类轮次一定要计） */
  hasRemoteInput?: boolean
  /** 本轮停止原因；`'cancelled'` = 用户点了停止 / 会话被关闭时的取消，不算新消息 */
  stopReason?: string
}

/** 未读记录的会话元信息（cwd / agentId / role，用于左栏按项目聚合） */
export interface AcpUnreadSessionMeta {
  cwd?: string
  agentId?: string
  role?: AcpSessionRole
}

export type AcpUnreadState = Record<string, AcpUnreadEntry>

/**
 * `source === 'assistant-wake'` 且 `wakeKind` 落在这些值里的轮次，是 Mirai 主会话被
 * 「纯后台管道」唤醒的自动轮次（重启恢复 / UI 恢复 / 队列补水），
 * 不代表任何用户在等的新内容 —— 计入未读只会产生噪声（R8）。
 *
 * 注意两点：
 * 1. 用**黑名单**而不是白名单：新增的用户可见唤醒类型（如 worker_idle /
 *    permission_request / schedule_trigger / ingress_event）默认仍然计数，不会漏通知；
 * 2. **`watchdog_alert` 不在黑名单里** —— 它在 `assistant/outboxBatch.ts` 的
 *    `URGENT_WAKE_KINDS` 中，`remote/turnFilter.ts` 也不会静音它（会正常推 QQ/飞书/微信），
 *    未读口径必须与推送口径一致，否则用户在这边看不到任何提示。
 */
const INTERNAL_AUTO_WAKE_KINDS = new Set(['startup_recovery', 'ui_resume', 'queue_wake'])

/**
 * 会话工作目录归一：统一正斜杠、压缩重复斜杠、去掉尾部斜杠。
 *
 * 不依赖 `node:path`，所以渲染进程也能用同一份实现；两侧（主进程落库的 `cwd`
 * 与左栏项目的 `path`）都会过这个函数，Windows 反斜杠路径与末尾斜杠差异不会漏配。
 */
export function normalizeCwdKey(cwd: string | undefined | null): string {
  let p = typeof cwd === 'string' ? cwd.trim() : ''
  if (!p) return ''
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

/**
 * 从 ACP 事件里抽出「一轮结束」的未读计数输入。
 *
 * 只认 `prompt-end`：其他事件（尤其是 `session-update`）一律返回 `null`，
 * 这是「不能按 chunk 计未读」这条硬约束的落点。
 */
export function unreadTurnFromEvent(event: AcpEvent | null | undefined): AcpUnreadTurnInput | null {
  if (!event || event.type !== 'prompt-end') return null
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : ''
  if (!sessionId) return null
  const turn: AcpUnreadTurnInput = { sessionId }
  if (typeof event.silent === 'boolean') turn.silent = event.silent
  if (typeof event.source === 'string') turn.source = event.source
  if (typeof event.wakeKind === 'string') turn.wakeKind = event.wakeKind
  if (typeof event.error === 'string') turn.error = event.error
  if (typeof event.stopReason === 'string') turn.stopReason = event.stopReason
  if (event.hasRemoteInput === true) turn.hasRemoteInput = true
  return turn
}

/**
 * 判断这一轮是否应该计入未读。判定顺序（越靠前优先级越高）：
 *
 * 1. `hasRemoteInput === true` → **计**。本轮混入过远程/入站用户输入，必须让用户看见
 *    （与 `remote/turnFilter.ts` 把它当最高优先级放行保持一致），哪怕这轮同时是 silent；
 * 2. `silent === true` → 不计（入站事件的静默处理等）；
 * 3. `error` 存在 → **计**（失败必须暴露，且优先级要高于「被取消」——取消动作本身也会
 *    以 error 收尾的路径不该被静音）；
 * 4. `stopReason === 'cancelled'` → 不计（用户自己点了停止 / 会话被关闭时的取消，
 *    没有新内容可看）；
 * 5. `source === 'assistant-wake'` 且 `wakeKind` 属于纯后台管道唤醒 → 不计（R8 噪声）；
 * 6. 其余（用户提问 / 远程控制 / worker 派发 / 定时任务 / 入站事件…）→ 计。
 */
export function shouldCountUnreadTurn(turn: AcpUnreadTurnInput | null | undefined): boolean {
  if (!turn || !turn.sessionId) return false
  if (turn.hasRemoteInput === true) return true
  if (turn.silent === true) return false
  if (turn.error) return true
  if (turn.stopReason === 'cancelled') return false
  if (turn.source === 'assistant-wake') {
    if (turn.wakeKind && INTERNAL_AUTO_WAKE_KINDS.has(turn.wakeKind)) return false
  }
  return true
}

/**
 * 累加一轮未读。返回新状态；返回 `null` 表示这一轮不该计入（调用方无需落盘 / 广播）。
 *
 * 纯函数：不读盘、不取 `Date.now()`（时间由 `now` 传入），便于离线断言。
 */
export function applyUnreadBump(
  state: AcpUnreadState,
  turn: AcpUnreadTurnInput | null | undefined,
  meta: AcpUnreadSessionMeta = {},
  now: number = Date.now()
): AcpUnreadState | null {
  if (!shouldCountUnreadTurn(turn)) return null
  const sessionId = turn!.sessionId
  const previous = state[sessionId]
  const count = Math.min(UNREAD_COUNT_MAX, Math.max(0, previous?.count ?? 0) + 1)
  // cwd 用「新的非空值优先，否则回退上一条记录」：meta.cwd 是空串 / 空白时**不能**算数，
  // 否则解析器一时查不到 cwd 就会把已有条目的 cwd 抹成 ''，项目行角标随之消失
  // （数字只留在全局汇总里）。这就是验收里的 N1。
  const cwd = normalizeCwdKey(meta.cwd) || normalizeCwdKey(previous?.cwd)
  const agentId = meta.agentId ?? previous?.agentId
  const role = meta.role ?? previous?.role
  const entry: AcpUnreadEntry = {
    sessionId,
    count,
    lastTurnEndAt: now,
    cwd
  }
  if (agentId) entry.agentId = agentId
  if (role) entry.role = role
  return { ...state, [sessionId]: entry }
}

/**
 * `session-removed` 时是否要清掉该会话的未读记录。
 *
 * 只有 `reason === 'closed'`（`closeSession()`：用户真的关掉了这个会话）才清。
 * `agent-disconnected`（`disconnectAgent()` 丢弃该 Agent 的全部内存会话）与
 * `load-failed`（load/resume 失败回滚占位会话）都不清 —— 这两种情况下历史里的会话还在，
 * 用户随时能再打开，未读必须留着。`reason` 缺失（未知来源）也按**不清**处理：
 * 少清一次最多留个角标（可右键清零），多清一次会默默吞掉通知。
 */
export function shouldClearUnreadOnSessionRemoved(reason: string | undefined | null): boolean {
  return reason === 'closed'
}

/**
 * 裁剪：只保留 `validIds` 里的会话未读记录。
 * 返回新状态；返回 `null` 表示没有任何条目被裁掉（调用方不必落盘）。
 *
 * 调用点：`session-removed`（会话被关闭 / 断开）与 `acp-history` 裁剪之后。
 */
export function pruneUnreadState(
  state: AcpUnreadState,
  validIds: Iterable<string>
): AcpUnreadState | null {
  const valid = new Set<string>()
  for (const id of validIds) {
    if (typeof id === 'string' && id) valid.add(id)
  }
  const kept: AcpUnreadState = {}
  let dropped = false
  for (const [sessionId, entry] of Object.entries(state)) {
    if (valid.has(sessionId)) kept[sessionId] = entry
    else dropped = true
  }
  return dropped ? kept : null
}

/**
 * 某个 cwd 下所有会话的未读轮次之和（左栏「项目行」用）。
 *
 * 两侧都过 `normalizeCwdKey`，所以 `C:\repo` / `C:/repo/` / `/repo/` 都能对上。
 */
export function totalUnreadForCwd(
  entries: readonly AcpUnreadEntry[],
  cwd: string | undefined | null
): number {
  const key = normalizeCwdKey(cwd)
  if (!key) return 0
  let total = 0
  for (const entry of entries) {
    if (normalizeCwdKey(entry.cwd) !== key) continue
    total += Math.max(0, entry.count || 0)
  }
  return total
}

/** 未读轮次之和（折叠态黄点 / Dock 角标 / Mirai 入口行用） */
export function totalUnread(entries: readonly AcpUnreadEntry[]): number {
  let total = 0
  for (const entry of entries) total += Math.max(0, entry.count || 0)
  return total
}

/**
 * 角标文案：`>99` 截断成 `99+`，`<=0` 返回空串（调用方据此决定是否渲染）。
 * 与左栏既有的 `.item-unread`（浏览器 / 网页行）截断规则保持一致。
 */
export function unreadBadgeLabel(count: number): string {
  const n = Number.isFinite(count) ? Math.floor(count) : 0
  if (n <= 0) return ''
  return n > UNREAD_BADGE_MAX ? `${UNREAD_BADGE_MAX}+` : String(n)
}
