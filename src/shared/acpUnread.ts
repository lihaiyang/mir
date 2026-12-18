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
import type { AcpEvent, AcpSessionOrigin, AcpSessionRole, AcpUnreadEntry } from './acp'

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
  /**
   * 本轮是否混入过桌面端用户输入。
   *
   * 主会话被后台唤醒后，用户可能在本轮进行中从桌面输入框插话（steer / queued），
   * 此时 `prompt-end` 仍然带着 `source: 'assistant-wake'`，但这一轮里确实有用户在等的答复
   * —— 必须与 `hasRemoteInput` 一样强制计入未读，否则用户自己的提问会被后台唤醒规则吞掉。
   */
  hasDesktopInput?: boolean
  /** 本轮停止原因；`'cancelled'` = 用户点了停止 / 会话被关闭时的取消，不算新消息 */
  stopReason?: string
}

/** 未读记录的会话元信息（cwd / agentId / role / origin，用于左栏按项目聚合与口径过滤） */
export interface AcpUnreadSessionMeta {
  cwd?: string
  agentId?: string
  role?: AcpSessionRole
  /**
   * 会话创建来源。口径过滤的关键字段：`'assistant'` = Mirai 派发的后台会话
   * （`role` 区分不了「用户手动开的项目会话」与「Mirai 派发的后台会话」，两者都是
   * `assistant-branch`，只有 origin 能区分）。
   */
  origin?: AcpSessionOrigin
}

export type AcpUnreadState = Record<string, AcpUnreadEntry>

/**
 * `source === 'assistant-wake'` 的轮次里，**只有**这些「面向用户」的唤醒类型才计入未读，
 * 其余一律视为后台调度噪声（用户口径：「后台调度消息不计入未读」）。
 *
 * 为什么改成**白名单**（默认不计）：
 * 1. 后台调度的 wakeKind 有一大票（worker_idle / worker_cancelled / worker_closed /
 *    dispatch_failed / dispatch_unconfirmed / worker_error / auto_retry /
 *    permission_request / watchdog_alert / queue_blocked / batched_wake /
 *    startup_recovery / ui_resume / queue_wake），逐个列黑名单意味着以后新增一个
 *    后台 kind 就会再冒出一次「幽灵未读」——白名单才是「默认不计」这条口径的正面表达；
 * 2. 用户在等的真实内容走的是别的来源：桌面输入 `source: 'user'`、远程通道
 *    `source: 'remote'`（`hasRemoteInput`），以及下面这三类面向用户的唤醒：
 *    - `schedule_trigger` / `schedule_webhook`：用户自己配置的定时任务 / Webhook 触发；
 *    - `ingress_event`：外部入站事件（QQ/飞书/Webhook 等显式投给 Mirai 的事件）；
 * 3. `error` 的优先级高于本规则（见 `shouldCountUnreadTurn`），所以后台轮次真的跑挂了
 *    仍然会让用户看到角标；纯后台轮次的远程推送口径由 `remote/turnFilter.ts` 独立决定，
 *    与未读角标互不影响。
 */
const USER_FACING_WAKE_KINDS = new Set(['schedule_trigger', 'schedule_webhook', 'ingress_event'])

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
  // 桌面输入预览非空 = 本轮混入过桌面用户输入（主进程 sessionManager 的 activeTurnDesktopPrompts）
  if (typeof event.desktopPromptPreview === 'string' && event.desktopPromptPreview.trim() !== '') {
    turn.hasDesktopInput = true
  }
  return turn
}

/**
 * 判断这一轮是否应该计入未读。判定顺序（越靠前优先级越高）：
 *
 * 1. `hasRemoteInput === true` → **计**。本轮混入过远程/入站用户输入，必须让用户看见
 *    （与 `remote/turnFilter.ts` 把它当最高优先级放行保持一致），哪怕这轮同时是 silent；
 * 2. `hasDesktopInput === true` → **计**。本轮混入过桌面用户输入（唤醒轮次里用户插话），
 *    用户自己在等的答复不能被「后台唤醒不计」吞掉；
 * 3. `silent === true` → 不计（入站事件的静默处理等）；
 * 4. `error` 存在 → **计**（失败必须暴露，且优先级要高于「被取消」——取消动作本身也会
 *    以 error 收尾的路径不该被静音）；
 * 5. `stopReason === 'cancelled'` → 不计（用户自己点了停止 / 会话被关闭时的取消，
 *    没有新内容可看）；
 * 6. `source === 'assistant-wake'` → **走白名单**：只有
 *    `schedule_trigger` / `schedule_webhook` / `ingress_event` 计入，其余后台调度唤醒
 *    （含 `wakeKind` 缺失的）一律不计（用户口径：后台调度消息不计入未读）；
 * 7. 其余（用户提问 / 远程控制 / worker 派发…）→ 计。
 */
export function shouldCountUnreadTurn(turn: AcpUnreadTurnInput | null | undefined): boolean {
  if (!turn || !turn.sessionId) return false
  if (turn.hasRemoteInput === true) return true
  if (turn.hasDesktopInput === true) return true
  if (turn.silent === true) return false
  if (turn.error) return true
  if (turn.stopReason === 'cancelled') return false
  if (turn.source === 'assistant-wake') {
    return USER_FACING_WAKE_KINDS.has(turn.wakeKind ?? '')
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
  // origin 同样遵守 N1 回退：本轮查不到（解析器一时失联 / 占位会话还没落库）时
  // **不能**把已有条目的 origin 抹掉，否则 Mirai 派发的后台会话会退化成「origin 缺失」
  // 而被默认放行，幽灵未读又回来了。
  const origin = meta.origin ?? previous?.origin
  const entry: AcpUnreadEntry = {
    sessionId,
    count,
    lastTurnEndAt: now,
    cwd
  }
  if (agentId) entry.agentId = agentId
  if (role) entry.role = role
  if (origin) entry.origin = origin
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

/* -------------------------------------------------------------------------- */
/* 未读口径过滤（左栏角标「该不该算」的唯一判定点）                            */
/* -------------------------------------------------------------------------- */

/**
 * 未读记录的有效期：超过这个时间没有新一轮结束的记录不再计入任何角标。
 *
 * 为什么需要：未读表是落库的，一条「用户根本点不到」的后台会话未读会跨重启长期滞留
 * （清不掉、也看不见），角标就永远挂在那儿。24h 之后仍然没人看的未读按过期处理。
 */
export const UNREAD_TTL_MS = 24 * 60 * 60 * 1000

/** 口径过滤的输入（时间与 join 结果都由调用方传入，便于离线断言） */
export interface UnreadScopeOptions {
  /** 当前时间（ms）。TTL 判定用它，不用 `Date.now()`，方便离线断言 */
  now: number
  /** 历史里已归档（`archived === true`）的 sessionId 集合；不传则跳过归档判定 */
  archivedIds?: Iterable<string>
  /** 历史里仍然存在的 sessionId 集合；不传则跳过存在性判定 */
  knownIds?: Iterable<string>
  /**
   * 左栏真实（非 virtual）项目的 cwd 集合；不传则跳过「归属项目行」判定。
   * 传了以后：cwd 不命中任何项目行的条目（如 git worktree 临时目录里的会话）
   * 不计入全局 total，避免 Dock 角标 / 折叠黄点出现「无归属数字」。
   */
  projectCwds?: Iterable<string>
}

function toStringSet(values?: Iterable<string>): Set<string> | null {
  if (!values) return null
  const set = new Set<string>()
  for (const value of values) {
    if (typeof value === 'string' && value) set.add(value)
  }
  return set
}

/**
 * 一条未读记录是否应该计入左栏角标（**唯一口径**，三处聚合共用同一份判定）。
 *
 * 判定顺序（全部通过才计入）：
 * 1. `count <= 0` / 无 sessionId → 不计；
 * 2. `lastTurnEndAt` 超过 `UNREAD_TTL_MS`（24h）→ 不计；
 * 3. 历史里已归档（`archived === true`）或已不存在 → 不计；
 * 4. `role === 'assistant-main'`（Mirai 主会话 / 本体）→ **计**。
 *    无论 origin、也无论 cwd 是否属于某个项目行 —— 主会话的 cwd 是 assistant workspace，
 *    本来就不是左栏项目，按项目归属过滤会把它误杀。
 * 5. `origin === 'assistant'`（Mirai 派发的后台会话，含 assistant-branch / worker）→ **不计**
 *    （含全局 total）。用户明确要求「Mirai 行只显示主会话的未读」，这类后台派发轮次
 *    用户既看不到内容、又没有可点开的 tab 去清零，只会变成清不掉的幽灵角标。
 *    ⚠️ 老数据可能没有 origin 字段 → **缺失时默认放行**（宁多勿漏，不误杀真实未读），
 *    由主进程启动时的 `hydrateAndPrune()` 从 history 回填补齐；
 * 6. 项目行归属：cwd 必须精确命中某个真实（非 virtual）项目，否则不计。
 */
export function isUnreadCountable(
  entry: AcpUnreadEntry | null | undefined,
  opts: UnreadScopeOptions
): boolean {
  if (!entry || typeof entry.sessionId !== 'string' || !entry.sessionId) return false
  if (Math.max(0, entry.count || 0) <= 0) return false

  const now = Number.isFinite(opts?.now) ? (opts.now as number) : Date.now()
  const at = Number.isFinite(entry.lastTurnEndAt) ? entry.lastTurnEndAt : 0
  // lastTurnEndAt 缺失（0）时不按过期处理：宁可多显示一个角标，也不默默吞掉通知
  if (at > 0 && now - at > UNREAD_TTL_MS) return false

  const archived = toStringSet(opts?.archivedIds)
  if (archived?.has(entry.sessionId)) return false
  const known = toStringSet(opts?.knownIds)
  if (known && !known.has(entry.sessionId)) return false

  // Mirai 主会话（本体）：一律计入 Mirai 入口行
  if (entry.role === 'assistant-main') return true

  // Mirai 派发的后台会话：一律不计（origin 缺失时默认放行，见上面的说明）
  if (entry.origin === 'assistant') return false

  // 项目行归属：必须精确命中某个真实项目
  const projectCwds = toStringSet(opts?.projectCwds)
  if (projectCwds) {
    const key = normalizeCwdKey(entry.cwd)
    if (!key) return false
    let hit = false
    for (const cwd of projectCwds) {
      if (normalizeCwdKey(cwd) === key) {
        hit = true
        break
      }
    }
    if (!hit) return false
  }

  return true
}

/**
 * 按统一口径过滤后的未读轮次之和（全局 total / 折叠黄点 / Dock 角标用）。
 *
 * 与 `totalUnread()` 的区别：后者是「表里有多少轮」的裸汇总（落库快照用），
 * 这里才是「左栏该显示多少」的口径汇总。
 */
export function totalUnreadInScope(
  entries: readonly AcpUnreadEntry[],
  opts: UnreadScopeOptions
): number {
  let total = 0
  for (const entry of entries) {
    if (!isUnreadCountable(entry, opts)) continue
    total += Math.max(0, entry.count || 0)
  }
  return total
}

/**
 * 按统一口径过滤后、某个 cwd 下的未读轮次之和（左栏项目行用）。
 *
 * 两侧都过 `normalizeCwdKey`；`opts.projectCwds` 不传时也会把目标 cwd 当作唯一项目。
 */
export function totalUnreadForCwdInScope(
  entries: readonly AcpUnreadEntry[],
  cwd: string | undefined | null,
  opts: UnreadScopeOptions
): number {
  const key = normalizeCwdKey(cwd)
  if (!key) return 0
  let total = 0
  for (const entry of entries) {
    if (normalizeCwdKey(entry.cwd) !== key) continue
    if (!isUnreadCountable(entry, opts)) continue
    total += Math.max(0, entry.count || 0)
  }
  return total
}

/**
 * Mirai 入口行的未读之和：**只算 Mirai 主会话**（`role === 'assistant-main'`）。
 *
 * 用户口径（2026-12）：「mirai 只显示主会话的未读就行了」。分支会话（无论是用户手动开的
 * 还是 Mirai 派发的）与 worker 会话都不再并进这个数字 —— 前者没有可清零的 tab，
 * 后者归它 cwd 对应的项目行。
 */
export function totalUnreadForMiraiRow(
  entries: readonly AcpUnreadEntry[],
  opts: UnreadScopeOptions
): number {
  let total = 0
  for (const entry of entries) {
    if (entry.role !== 'assistant-main') continue
    if (!isUnreadCountable(entry, opts)) continue
    total += Math.max(0, entry.count || 0)
  }
  return total
}

/**
 * 一条未读记录是否应该计入**分支会话行的局部角标**（Mirai 面板里的分支列表行用）。
 *
 * 与 `isUnreadCountable` 的唯一差别：**刻意不做「归属某个项目行」的判定**。
 * 分支会话（用户手动开的 assistant-branch）的 cwd 是 `~/.mir/assistant-workspace`，
 * 本来就不属于左栏任何真实项目，套上 `projectCwds` 会把它们全判 false → 角标全灭。
 *
 * 判定顺序（全部通过才计入）：
 * 1. `count <= 0` / 无 sessionId → 不计；
 * 2. `lastTurnEndAt` 超过 `UNREAD_TTL_MS`（24h）→ 不计；
 * 3. 历史里已归档（`archived === true`）或已不存在 → 不计；
 * 4. `origin === 'assistant'`（Mirai 自动创建 / 派发的分支会话）→ **不计**
 *    （用户口径：「mirai 中自动创建的分支会话如果有新消息不要有角标」）；
 *    老数据缺 origin 时默认放行（同 `isUnreadCountable`）；
 * 5. `origin === 'user'`（用户主动创建的分支会话）→ **计**。
 */
export function isBranchRowUnreadCountable(
  entry: AcpUnreadEntry | null | undefined,
  opts: UnreadScopeOptions
): boolean {
  if (!entry || typeof entry.sessionId !== 'string' || !entry.sessionId) return false
  if (Math.max(0, entry.count || 0) <= 0) return false
  // 显式重建 scope：只透传时间与 join 上下文，**绝不透传 projectCwds**
  const scope: UnreadScopeOptions = {
    now: Number.isFinite(opts?.now) ? (opts.now as number) : Date.now()
  }
  if (opts?.archivedIds) scope.archivedIds = opts.archivedIds
  if (opts?.knownIds) scope.knownIds = opts.knownIds
  return isUnreadCountable(entry, scope)
}

/**
 * 分支会话行角标的未读轮次数：按 `sessionId` 从条目集合里取出那一条，
 * 过 `isBranchRowUnreadCountable` 口径后返回计数（0 表示不渲染角标）。
 */
export function branchRowUnreadCount(
  entries: readonly AcpUnreadEntry[],
  sessionId: string | undefined | null,
  opts: UnreadScopeOptions
): number {
  if (!sessionId) return 0
  let total = 0
  for (const entry of entries) {
    if (!entry || entry.sessionId !== sessionId) continue
    if (!isBranchRowUnreadCountable(entry, opts)) continue
    total += Math.max(0, entry.count || 0)
  }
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
