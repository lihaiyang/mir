/**
 * 左栏「会话未读数字角标」渲染器侧 store。
 *
 * 未读表是**主进程权威**（后台会话的 `prompt-end` 渲染器根本收不到，见
 * `src/main/acp/unread.ts` 的说明），这里只做三件事：
 *   1. 启动拉一次全量快照 + 订阅 `acp:unread` 广播（多窗口一致）；
 *   2. 提供按 cwd 聚合（项目行）/ 全局汇总（Mirai 入口行、折叠态黄点）的派生读法；
 *   3. 提供清零入口（`markRead` / `markAllRead`）与「当前可读会话」登记
 *      （窗口重新获得焦点时把正看着的会话清零）。
 *
 * reactive Record 写法照 `stores/browser.ts` 的 `tabUnread`。
 */
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import type { AcpHistoryEntry, AcpUnreadEntry, AcpUnreadSnapshot } from '@shared/acp'
import {
  branchRowUnreadCount,
  isUnreadCountable,
  normalizeCwdKey,
  totalUnreadForMiraiRow,
  unreadBadgeLabel,
  type UnreadScopeOptions
} from '@shared/acpUnread'

/**
 * 口径过滤需要的外部上下文（由 `App.vue` 在 `init()` 时注入）：
 * - `history`：拿 `archived` / 存在性（即 `acpStore.history`）；
 * - `projectCwds`：左栏真实（非 virtual）项目的 cwd（即 `projectStore.projects`）。
 *
 * 为什么用注入而不是直接 import 那两个 store：避免 pinia 循环依赖（`acp` / `projects`
 * 两条 store 链比本模块重得多，静态 import 会把 vue-i18n 等一大堆东西拖进离线自测），
 * 同时让「拿不到上下文」时能干净地退化成「只看 entry 自带字段」。
 */
export interface AcpUnreadScopeSource {
  history?: () => readonly AcpHistoryEntry[] | undefined
  projectCwds?: () => readonly string[] | undefined
}

export const useAcpUnreadStore = defineStore('acpUnread', () => {
  /** sessionId → 未读轮次数（0 的会话不入表） */
  const counts = reactive<Record<string, number>>({})
  /** sessionId → 完整条目（cwd / role / lastTurnEndAt，聚合要用） */
  const entries = reactive<Record<string, AcpUnreadEntry>>({})
  const updatedAt = ref(0)

  let initialized = false
  let offBroadcast: (() => void) | null = null
  /** 口径过滤的外部上下文（拿不到时退化为只看 entry 自带字段，见 `scopeOptions`） */
  let scopeSource: AcpUnreadScopeSource | null = null

  /**
   * 「当前用户正看着」的会话集合：聊天 tab 可见且滚到底 / Mirai 会话栏选中的会话。
   * 用普通 Set（不参与响应式），窗口 focus 时统一清零。
   */
  const readable = new Set<string>()
  /**
   * 「本地已乐观清零、但还没被主进程快照确认为已清」的会话集合。
   *
   * 乐观清零后 `counts` 里已经没有这条记录了，于是 `markRead` 的
   * 「本地有未读才发 IPC」短路会让 focus 重试变成 no-op —— 主进程表里的未读就永远留在那儿
   * （下次广播回来角标又冒出来）。所以这里单独记一笔，focus 时强制重发。
   */
  const pendingAck = new Set<string>()

  function applySnapshot(snapshot: AcpUnreadSnapshot | null | undefined): void {
    if (!snapshot || !Array.isArray(snapshot.entries)) return
    for (const key of Object.keys(counts)) delete counts[key]
    for (const key of Object.keys(entries)) delete entries[key]
    for (const entry of snapshot.entries) {
      const count = Math.max(0, Math.floor(entry?.count ?? 0))
      if (!entry?.sessionId || count <= 0) continue
      counts[entry.sessionId] = count
      entries[entry.sessionId] = entry
    }
    // 主进程快照里已经没有的会话 → 这次清零确实生效了，撤掉待确认记录
    for (const sessionId of [...pendingAck]) {
      if (!counts[sessionId]) pendingAck.delete(sessionId)
    }
    updatedAt.value = snapshot.updatedAt || Date.now()
  }

  async function init(scope?: AcpUnreadScopeSource): Promise<void> {
    if (initialized) return
    initialized = true
    if (scope) scopeSource = scope
    offBroadcast = window.electronAPI.onAcpUnread((snapshot) => applySnapshot(snapshot))
    window.addEventListener('focus', onWindowFocus)
    const snapshot = await window.electronAPI.acpGetUnread().catch(() => null)
    if (snapshot) applySnapshot(snapshot)
  }

  function dispose(): void {
    offBroadcast?.()
    offBroadcast = null
    window.removeEventListener('focus', onWindowFocus)
    readable.clear()
    pendingAck.clear()
    scopeSource = null
    initialized = false
  }

  function countOf(sessionId: string | undefined | null): number {
    if (!sessionId) return 0
    return Math.max(0, counts[sessionId] || 0)
  }

  /** 角标文案（>99 → 99+，0 → 空串）：与左栏既有 `.item-unread` 一致 */
  function labelOf(count: number): string {
    return unreadBadgeLabel(count)
  }

  /**
   * 当前口径过滤的上下文（三处聚合共用同一份，保证同一口径）：
   * - `now` 每次求值取一次，TTL（24h）过期的不再计入；
   * - `history` 拿不到（或还没加载完，数组为空）→ **跳过** archived / 存在性判定，
   *   退化成「只看 entry 自带字段」：join 失败宁可多显示一个角标，也不能误杀未读；
   * - `projectCwds` 拿不到 → 跳过「归属项目行」判定（同上）。
   *
   * 注意：在 `computed` 里调用 `scopeSource.history()` / `projectCwds()` 时读的是 pinia 的
   * ref，所以历史 / 项目列表一变，角标会自动重算。
   */
  function scopeOptions(): UnreadScopeOptions {
    const opts: UnreadScopeOptions = { now: Date.now() }
    let history: readonly AcpHistoryEntry[] | undefined
    try {
      history = scopeSource?.history?.()
    } catch {
      history = undefined
    }
    if (history && history.length > 0) {
      const archived = new Set<string>()
      const known = new Set<string>()
      for (const row of history) {
        if (!row || typeof row.sessionId !== 'string' || !row.sessionId) continue
        known.add(row.sessionId)
        if (row.archived === true) archived.add(row.sessionId)
      }
      opts.archivedIds = archived
      opts.knownIds = known
    }
    let projectCwds: readonly string[] | undefined
    try {
      projectCwds = scopeSource?.projectCwds?.()
    } catch {
      projectCwds = undefined
    }
    if (projectCwds) opts.projectCwds = projectCwds
    return opts
  }

  /** 全部会话未读之和（折叠态黄点 / 应用 Dock 角标） */
  const total = computed(() => {
    const opts = scopeOptions()
    let sum = 0
    for (const entry of Object.values(entries)) {
      // 统一口径：Mirai 派发的后台会话（origin='assistant'）不计、TTL 过期不计、
      // cwd 不命中任何项目行（如 git worktree 临时目录里的会话）不计 ——
      // 否则 Dock 角标 / 折叠黄点会出现一个「左栏里找不到归属」的数字。
      if (!isUnreadCountable(entry, opts)) continue
      sum += Math.max(0, entry.count || 0)
    }
    return sum
  })

  /**
   * 某个项目（cwd）下所有会话的未读之和：左栏项目行用。
   * 两侧都过 `normalizeCwdKey`（主进程落库的 cwd 已 `path.resolve` 过），
   * 并接入与 `total` 完全相同的过滤谓词（`origin='assistant'` / TTL / 归档都不算）。
   */
  function totalForCwd(cwd: string | undefined | null): number {
    if (!cwd) return 0
    const key = normalizeCwdKey(cwd)
    if (!key) return 0
    const opts = scopeOptions()
    let sum = 0
    for (const entry of Object.values(entries)) {
      if (normalizeCwdKey(entry.cwd) !== key) continue
      if (!isUnreadCountable(entry, opts)) continue
      sum += Math.max(0, entry.count || 0)
    }
    return sum
  }

  /**
   * Mirai 固定入口行角标：**只算 Mirai 主会话**（`role === 'assistant-main'`）。
   *
   * 用户口径（本轮修正）：「mirai 只显示主会话的未读就行了」。之前把 `assistant-branch`
   * 也计进来，而分支会话（尤其是 Mirai 派发的后台分支）没有可点开的 tab 去触发清零，
   * 于是左栏长期挂着一个看不出来源的数字。分支 / worker 会话现在都不进这个数字：
   * worker 归它 cwd 对应的项目行，分支会话看 Mirai 面板里的单条角标。
   * 想一次看总量的地方是折叠态黄点与 Dock 角标（都用 `total`）。
   */
  function totalForMirai(): number {
    return totalUnreadForMiraiRow(Object.values(entries), scopeOptions())
  }

  /**
   * 分支会话行的局部未读角标（Mirai 面板分支列表用）：
   * - 只算用户主动创建的分支（`origin === 'user'`）；Mirai 自动创建 / 派发的
   *   （`origin === 'assistant'`）**不显示角标**；
   * - TTL / 归档口径与全局一致；
   * - **不带 `projectCwds`**：分支会话的 cwd 是 assistant workspace，不属于左栏
   *   任何真实项目，带上会被归属判定误杀（角标全灭）。
   *
   * 同样**不**参与左栏任何汇总数字（Mirai 入口行只算主会话未读）。
   */
  function branchRowUnread(entry: { sessionId?: string } | undefined | null): number {
    if (!entry?.sessionId) return 0
    const opts = scopeOptions()
    delete opts.projectCwds
    return branchRowUnreadCount(Object.values(entries), entry.sessionId, opts)
  }

  /**
   * 清零单个会话（滚到底 + 可见 / 切到该会话 / 窗口 focus / 右键标记已读）。
   *
   * `force: true` 用于重发上一次没被主进程确认的清零：那时本地记录已经被乐观删掉，
   * 按「本地有未读才发」的短路会直接 return，重试就成了 no-op。
   */
  async function markRead(
    sessionId: string | undefined | null,
    options: { force?: boolean } = {}
  ): Promise<void> {
    if (!sessionId) return
    if (!options.force && !counts[sessionId]) return
    // 乐观清零，避免 watcher 在 IPC 往返期间重复触发
    pendingAck.add(sessionId)
    delete counts[sessionId]
    delete entries[sessionId]
    const snapshot = await window.electronAPI.acpMarkRead(sessionId).catch(() => null)
    // 拿到快照就说明主进程已受理；失败时 pendingAck 保留，等下一次 focus 重发
    if (snapshot) applySnapshot(snapshot)
  }

  /** 全部清零；带 cwd 时只清该项目下（项目行右键「全部已读」） */
  async function markAllRead(cwd?: string): Promise<void> {
    const snapshot = await window.electronAPI.acpMarkAllRead(cwd).catch(() => null)
    if (snapshot) applySnapshot(snapshot)
  }

  /**
   * 登记 / 注销「当前用户正看着」的会话。
   * 登记为 true 的瞬间就清零（用户已经看到内容了），窗口重新获得焦点时再兜底清一次。
   */
  function setReadable(sessionId: string | undefined | null, value: boolean): void {
    if (!sessionId) return
    if (value) {
      readable.add(sessionId)
      void markRead(sessionId)
    } else {
      readable.delete(sessionId)
    }
  }

  function onWindowFocus(): void {
    for (const sessionId of [...readable]) void markRead(sessionId)
    // 上一次乐观清零没被主进程确认（窗口重载 / IPC 抛错）→ 强制重发，别让主进程表里留着
    for (const sessionId of [...pendingAck]) void markRead(sessionId, { force: true })
  }

  return {
    counts,
    entries,
    updatedAt,
    total,
    init,
    dispose,
    countOf,
    labelOf,
    totalForCwd,
    totalForMirai,
    branchRowUnread,
    markRead,
    markAllRead,
    setReadable
  }
})
