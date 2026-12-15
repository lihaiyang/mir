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
import type { AcpUnreadEntry, AcpUnreadSnapshot } from '@shared/acp'
import { totalUnreadForCwd, unreadBadgeLabel } from '@shared/acpUnread'

export const useAcpUnreadStore = defineStore('acpUnread', () => {
  /** sessionId → 未读轮次数（0 的会话不入表） */
  const counts = reactive<Record<string, number>>({})
  /** sessionId → 完整条目（cwd / role / lastTurnEndAt，聚合要用） */
  const entries = reactive<Record<string, AcpUnreadEntry>>({})
  const updatedAt = ref(0)

  let initialized = false
  let offBroadcast: (() => void) | null = null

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

  async function init(): Promise<void> {
    if (initialized) return
    initialized = true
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

  /** 全部会话未读之和（折叠态黄点 / 应用 Dock 角标） */
  const total = computed(() => {
    let sum = 0
    for (const value of Object.values(counts)) sum += Math.max(0, value || 0)
    return sum
  })

  /**
   * 某个项目（cwd）下所有会话的未读之和：左栏项目行用。
   * 两侧都过 `normalizeCwdKey`（主进程落库的 cwd 已 `path.resolve` 过）。
   */
  function totalForCwd(cwd: string | undefined | null): number {
    if (!cwd) return 0
    return totalUnreadForCwd(Object.values(entries), cwd)
  }

  /**
   * Mirai 固定入口行角标：**只算 Mirai 主会话 + 分支会话**（`assistant-main` /
   * `assistant-branch`），即「Mirai 自己那几条对话」。
   *
   * 取舍（N6）：`worker` 会话不并入这里 —— 它是 Mirai 派发给某个项目干活的会话，
   * cwd 就是那个项目，未读已经显示在对应**项目行**上；再并进 Mirai 入口行会让同一个数字
   * 在左栏出现两次，也会让入口行变成「全局未读汇总」而与项目行语义打架。
   * 想一次看总量的地方是折叠态黄点与 Dock 角标（都用 `total`）。
   */
  function totalForMirai(): number {
    let sum = 0
    for (const entry of Object.values(entries)) {
      if (entry.role !== 'assistant-main' && entry.role !== 'assistant-branch') continue
      sum += Math.max(0, entry.count || 0)
    }
    return sum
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
    markRead,
    markAllRead,
    setReadable
  }
})
