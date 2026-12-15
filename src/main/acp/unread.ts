/**
 * ACP 会话未读表（主进程权威）。
 *
 * 存储范式与 `tokenStats.ts` 一致：落在 electron-store 的 `mir-state.json` 里
 * （本次用 `acp-unread` 键），**内存即时生效 + 去抖落盘 + 退出前 flush**，重启不丢。
 * 去抖是必须的：`mir-state.json` 已经有几百 KB，每个 `prompt-end` 全量写一次
 * （同一轮 `patchHistory` 还要再写一次）会造成明显写放大；快照与广播不等落盘。
 *
 * 为什么放主进程而不是渲染器：
 * - 渲染器 `stores/acp.ts` 只处理「内存里有 state」的会话，后台会话（用户没打开过的
 *   分支会话、别的项目里起的 worker 会话）的 `prompt-end` 会被直接丢弃；
 * - `loadSession` 之前的占位会话 `cwd` 是空串，主进程能从 `sessions` / 历史补齐；
 * - 主进程单点维护 + 广播（`acp:unread`），多窗口天然一致。
 *
 * 计数口径：**按 turn**，一轮结束记 1（`prompt-end`）。绝不按 `session-update`
 * 计 —— `agent_message_chunk` 每个 chunk 都会来一条，按它计数角标会疯狂抖动。
 *
 * 不在范围内（明确的取舍，不要试图实现）：
 * 1. 跨 MIR 实例：dev 版与正式版的数据目录隔离，没有跨实例 IPC；
 * 2. 外部 CLI 直接起的 mir-harness 进程：MIR 不托管该进程，收不到它的 ACP 事件。
 */
import { resolve } from 'node:path'
import { getStore } from '../store'
import type { AcpHistoryEntry, AcpUnreadEntry, AcpUnreadSnapshot } from '../../shared/acp'
import {
  applyUnreadBump,
  normalizeCwdKey,
  pruneUnreadState,
  totalUnread,
  type AcpUnreadSessionMeta,
  type AcpUnreadState,
  type AcpUnreadTurnInput
} from '../../shared/acpUnread'

const STORE_KEY = 'acp-unread'
/** 去抖窗口：连续多轮 prompt-end 只落一次盘（内存 / 广播仍然是即时的） */
const SAVE_DEBOUNCE_MS = 1500

type UnreadListener = (snapshot: AcpUnreadSnapshot) => void
type MetaResolver = (sessionId: string) => AcpUnreadSessionMeta | undefined
/** 「历史全量」读取器（由 `acp/index.ts` 注入，用于启动回填 / 裁剪） */
type HistoryReader = () => readonly AcpHistoryEntry[]

let cache: AcpUnreadState | null = null
let metaResolver: MetaResolver | null = null
let historyReader: HistoryReader | null = null
/** 启动回填是否已真正跑过（拿不到 history 时保持 false，下次 load 再试） */
let hydrated = false
let saveTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
const listeners = new Set<UnreadListener>()

/**
 * 注入「会话元信息解析器」（由 `acp/index.ts` 在注册 IPC 时挂上）。
 * 用注入而不是直接 import `sessionManager` / `history`，是为了让本模块保持
 * 可离线单测（esbuild 打包时不牵连 electron / 一大堆主进程模块）。
 */
export function setUnreadMetaResolver(resolver: MetaResolver | null): void {
  metaResolver = resolver
}

/**
 * 注入「历史全量」读取器（`acp/index.ts` 在注册 IPC 时挂上，与 metaResolver 同处）。
 * 同样用注入而不是直接 import `history`，保持本模块可离线单测。
 */
export function setUnreadHistoryReader(reader: HistoryReader | null): void {
  historyReader = reader
}

export function addUnreadListener(listener: UnreadListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 落库 / 对外用的 cwd 归一：先 `path.resolve`（绝对化 + 去 `..`），再统一正斜杠 */
function cwdKey(cwd: string | undefined | null): string {
  const raw = typeof cwd === 'string' ? cwd.trim() : ''
  if (!raw) return ''
  try {
    return normalizeCwdKey(resolve(raw))
  } catch {
    return normalizeCwdKey(raw)
  }
}

function normalizeEntry(sessionId: string, raw: unknown): AcpUnreadEntry | null {
  if (!sessionId || typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const count = typeof record.count === 'number' && Number.isFinite(record.count) ? Math.floor(record.count) : 0
  if (count <= 0) return null
  const lastTurnEndAt =
    typeof record.lastTurnEndAt === 'number' && Number.isFinite(record.lastTurnEndAt)
      ? record.lastTurnEndAt
      : Date.now()
  const entry: AcpUnreadEntry = {
    sessionId,
    count,
    lastTurnEndAt,
    cwd: cwdKey(typeof record.cwd === 'string' ? record.cwd : '')
  }
  if (typeof record.agentId === 'string' && record.agentId) entry.agentId = record.agentId
  if (typeof record.role === 'string' && record.role) {
    entry.role = record.role as AcpUnreadEntry['role']
  }
  if (record.origin === 'user' || record.origin === 'assistant') entry.origin = record.origin
  return entry
}

/**
 * 启动回填 + 裁剪（幂等，异常安全）。
 *
 * - **回填**：老版本落库的条目可能缺 `role` / `origin` / `cwd`，从 history 补齐。
 *   `origin` 是口径过滤的关键字段（`'assistant'` = Mirai 派发的后台会话，不计入角标），
 *   缺了就只能默认放行，幽灵未读会活下来 —— 所以启动时必须补一次；
 * - **裁剪**：history 里已经不存在的会话直接删掉（与 `history.ts` 的 `pruneUnread` 同源，
 *   但启动即执行，不用等到下次历史被改写）；
 * - **不**在这里按 `origin === 'assistant'` 删数据：过滤是聚合层的事
 *   （见 `shared/acpUnread.ts` 的 `isUnreadCountable`），这里删了就再也回不去，
 *   而且会引入 taskStore 依赖；
 * - 拿不到 history（读取器未注入 / 抛错）时**一条都不动**，绝不因此丢数据。
 */
function hydrateAndPrune(): void {
  if (!cache || hydrated) return
  let history: readonly AcpHistoryEntry[] | null = null
  try {
    const rows = historyReader?.()
    if (Array.isArray(rows)) history = rows
  } catch (err) {
    console.warn('[acp] 读取历史失败，跳过未读表回填/裁剪:', err)
  }
  if (!history) return
  hydrated = true

  const byId = new Map<string, AcpHistoryEntry>()
  for (const row of history) {
    if (row && typeof row.sessionId === 'string' && row.sessionId) byId.set(row.sessionId, row)
  }

  const next: AcpUnreadState = {}
  let changed = false
  for (const [sessionId, entry] of Object.entries(cache)) {
    const row = byId.get(sessionId)
    // 历史里已经不存在（被 trim / 清空过）→ 这条未读永远点不到，直接裁掉
    if (!row) {
      changed = true
      continue
    }
    const merged: AcpUnreadEntry = { ...entry }
    if (!merged.role && row.role) {
      merged.role = row.role
      changed = true
    }
    if (!merged.origin && row.origin) {
      merged.origin = row.origin
      changed = true
    }
    if (!normalizeCwdKey(merged.cwd) && row.cwd) {
      merged.cwd = cwdKey(row.cwd)
      changed = true
    }
    next[sessionId] = merged
  }
  if (!changed) return
  save(next)
}

function load(): AcpUnreadState {
  if (cache) {
    // 上一次 load 时还没拿到 history（读取器未注入）→ 这次补跑
    hydrateAndPrune()
    return cache
  }
  const raw: unknown = getStore().get(STORE_KEY)
  const state: AcpUnreadState = {}
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = normalizeEntry(sessionId, value)
      if (entry) state[sessionId] = entry
    }
  }
  cache = state
  hydrateAndPrune()
  return cache
}

/**
 * 记一笔变更：内存态立刻更新（快照 / 广播不等落盘），落盘去抖。
 *
 * 只有「写盘失败」才会保留 dirty 让下次重试；定时器 unref 掉，不拖住进程退出。
 */
function save(state: AcpUnreadState): void {
  cache = state
  dirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeNow()
  }, SAVE_DEBOUNCE_MS)
  saveTimer.unref?.()
}

/** 立刻把内存态落盘（幂等：无待写变更时直接返回） */
function writeNow(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!dirty || !cache) return
  try {
    getStore().set(STORE_KEY, cache)
    dirty = false
  } catch (err) {
    // 落盘失败：保持 dirty + 内存态，下次写入或退出前 flush 再试（不丢内存里的数据）
    console.warn('[acp] 保存会话未读失败:', err)
  }
}

/**
 * 退出前刷盘（同步）。由 `shutdownAcp()` 在 app 的 `before-quit` 里调用，
 * 范式同 `flushTokenStats()`。
 */
export function flushUnread(): void {
  writeNow()
}

/** 快照：条目按最近一轮结束时间降序，附带 total（折叠态黄点 / Dock 角标用） */
export function getUnreadSnapshot(): AcpUnreadSnapshot {
  const entries = Object.values(load()).sort((a, b) => b.lastTurnEndAt - a.lastTurnEndAt)
  // ⚠️ 这里的 total 是「未读表里有多少轮」的裸汇总（落库口径）。左栏角标用的是
  // 渲染器侧按 `isUnreadCountable` 过滤后的数字（项目归属只有渲染器知道），两者不是一回事。
  return { entries, total: totalUnread(entries), updatedAt: Date.now() }
}

function notify(): void {
  const snapshot = getUnreadSnapshot()
  for (const listener of listeners) {
    try {
      listener(snapshot)
    } catch {
      // 单个监听者异常不影响其他监听者
    }
  }
}

/**
 * 合并「调用方给的元信息」与「解析器现查的元信息」。
 *
 * ⚠️ `cwd` **必须保持 `undefined` 而不是兜成 `''`**：这里一旦恒返回字符串，
 * `applyUnreadBump` 里 `meta.cwd ?? previous?.cwd` 的回退就永远走不到，
 * 解析器一时查不到 cwd（会话刚被移出内存 / 历史还没写）就会把已有条目的 cwd 抹成空串
 * —— 项目行角标凭空消失，数字只留在全局汇总里。
 */
function resolveMeta(sessionId: string, meta: AcpUnreadSessionMeta): AcpUnreadSessionMeta {
  const resolved = metaResolver?.(sessionId) ?? {}
  return {
    cwd: meta.cwd ?? resolved.cwd,
    agentId: meta.agentId ?? resolved.agentId,
    role: meta.role ?? resolved.role,
    origin: meta.origin ?? resolved.origin
  }
}

/**
 * 记一轮未读（一轮记 1）。
 *
 * `silent === true` 的轮次不计；`assistant-wake` 的纯后台管道唤醒也不计
 * （见 shared/acpUnread.ts 的 INTERNAL_AUTO_WAKE_KINDS 与 R8 噪声说明）。
 * 返回是否真的计了数（调用方据此决定要不要广播）。
 */
export function bumpUnread(
  turn: AcpUnreadTurnInput,
  meta: AcpUnreadSessionMeta = {},
  options: { sessionAlive?: boolean } = {}
): boolean {
  const state = load()
  // 竞态兜底（N7）：会话已经被关掉 / Agent 已断连，之后迟到的 prompt-end 不能新建记录，
  // 否则会留下一个「用户点不到、也清不掉」的幽灵角标。
  // `sessionAlive` 未传（未知）时按存活处理，不误杀后台会话。
  if (options.sessionAlive === false) return false
  const resolved = resolveMeta(turn.sessionId, meta)
  const normalizedCwd = cwdKey(resolved.cwd)
  // 同样遵守 N1：cwd 归一后为空就整个键都不传，让 applyUnreadBump 回退到上一条记录
  const metaForApply: AcpUnreadSessionMeta = {
    agentId: resolved.agentId,
    role: resolved.role,
    origin: resolved.origin
  }
  if (normalizedCwd) metaForApply.cwd = normalizedCwd
  const next = applyUnreadBump(state, turn, metaForApply)
  if (!next) return false
  save(next)
  notify()
  return true
}

/** 清零单个会话（滚到底 + 可见 / 切到该会话 / 窗口 focus / 右键标记已读） */
export function markRead(sessionId: string): boolean {
  if (!sessionId) return false
  const state = load()
  if (!state[sessionId]) return false
  const next = { ...state }
  delete next[sessionId]
  save(next)
  notify()
  return true
}

/**
 * 全部清零。带 `cwd` 时只清该项目下的会话（左栏项目行右键「全部已读」），
 * 不带 `cwd` 时清空整张表（Mirai 入口行右键）。
 */
export function markAllRead(cwd?: string): number {
  const state = load()
  const key = cwdKey(cwd)
  const next: AcpUnreadState = {}
  let cleared = 0
  for (const [sessionId, entry] of Object.entries(state)) {
    const match = key ? normalizeCwdKey(entry.cwd) === key : true
    if (match) {
      cleared += 1
      continue
    }
    next[sessionId] = entry
  }
  if (cleared === 0) return 0
  save(next)
  notify()
  return cleared
}

/**
 * 裁剪未读表：只保留 `validIds` 里的会话。
 * 用于 `acp-history` 裁剪之后（历史里已经查不到的会话不该还挂着角标）。
 */
export function pruneUnread(validIds: Iterable<string>): number {
  const state = load()
  const next = pruneUnreadState(state, validIds)
  if (!next) return 0
  const dropped = Object.keys(state).length - Object.keys(next).length
  save(next)
  notify()
  return dropped
}

/** 会话被关闭 / 断开（`session-removed`）时丢掉它自己的未读记录 */
export function forgetUnreadSession(sessionId: string): boolean {
  if (!sessionId) return false
  const state = load()
  if (!state[sessionId]) return false
  const next = { ...state }
  delete next[sessionId]
  save(next)
  notify()
  return true
}
