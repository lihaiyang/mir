/**
 * ACP 会话历史（只存摘要，不存消息体）。
 *
 * 存储在 electron-store 的 `acp-history` 键下，每个 Agent 最多保留 MAX_PER_AGENT 条。
 * 历史是本地权威：Agent 不支持 session/list 时也能恢复列表；支持时用 reconcile 补齐。
 *
 * 注意：`firstPrompt` 只保存**摘要**（≤ FIRST_PROMPT_MAX_CHARS 个 code point + 尾部省略号）。
 * 历史条目只用于会话列表展示与关键词命中，完整首条 prompt（以及整段对话正文）
 * 本来就落在 `<userData>/acp-chats/<sessionId>.jsonl` 里（旧格式 `.json` 仍兼容读取），需要全文时从那里取
 * （`queryHistory` 的 content 命中、聊天记录面板展示都走 acp-chats）。
 *
 * 已知取舍：`queryHistory` 的 `matchedIn: 'firstPrompt'` 只能命中摘要（前 200 字符）；
 * 若某条历史的 `acp-chats` 会话文件已缺失（被手动删除 / 从未写过快照），则这个会话
 * **200 字之后的 keyword 不会再命中**（content 路径无文件可扫）。
 * 另外：实时会话的内存态（`session.detail.firstPrompt`）仍是完整原文，不受此限制。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { getStore } from '../store'
import { pruneUnread } from './unread'
import type { AcpHistoryEntry, AcpRemoteSession, AcpSessionOrigin, AcpSessionRole } from '../../shared/acp'

const STORE_KEY = 'acp-history'
/**
 * 每个 Agent 保留的历史条数上限。
 *
 * 曾经是 100，但真实环境里 acp-chats / sessions 都有 800+ 个，100 条会把
 * 「重启后想重新打开的那个老会话」静默裁掉（trim 后连历史都查不到，恢复链路直接断）。
 * 历史条目只存摘要不存消息体，500 条的体量可以忽略，换回的是重启后能找回会话。
 */
const MAX_PER_AGENT = 500
/** 历史条目里 firstPrompt 摘要的最大长度（按 code point 计，含尾部省略号占 1） */
export const FIRST_PROMPT_MAX_CHARS = 200

/**
 * 把首条 prompt 压成摘要：超过上限就截断并补尾部省略号。
 * 幂等：对已截断的字符串再次调用结果不变（用于存量历史的自然收敛）。
 *
 * 按 **code point** 截断（`Array.from`），避免把 emoji / 代理对劈成孤立高代理项
 * （孤立代理会使 electron-store 写入utf-8 时变成 U+FFFD，展示成乱码）。
 */
export function summarizeFirstPrompt(prompt: string): string {
  if (typeof prompt !== 'string' || !prompt) return ''
  // 快路：UTF-16 长度已不超上限时，code point 数必然也不超
  if (prompt.length <= FIRST_PROMPT_MAX_CHARS) return prompt
  const chars = Array.from(prompt)
  if (chars.length <= FIRST_PROMPT_MAX_CHARS) return prompt
  return `${chars.slice(0, FIRST_PROMPT_MAX_CHARS).join('')}…`
}

let cache: AcpHistoryEntry[] | null = null

const VALID_ROLES: readonly AcpSessionRole[] = ['assistant-main', 'assistant-branch', 'worker']
const VALID_ORIGINS: readonly AcpSessionOrigin[] = ['user', 'assistant']

/** 兼容存量历史：根据 agentId 与 cwd 推断默认角色 */
export function inferSessionRole(agentId: string, cwd: string): AcpSessionRole {
  if (agentId !== 'mir-harness') return 'worker'
  if (cwd) {
    const resolved = resolve(cwd)
    const assistantWs = resolve(join(homedir(), '.mir', 'assistant-workspace'))
    if (resolved === assistantWs) return 'assistant-main'
  }
  return 'assistant-branch'
}

function normalizeRole(raw: unknown, agentId: string, cwd: string): AcpSessionRole {
  if (typeof raw === 'string' && (VALID_ROLES as readonly string[]).includes(raw)) {
    return raw as AcpSessionRole
  }
  return inferSessionRole(agentId, cwd)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeEntry(raw: unknown): AcpHistoryEntry | null {
  if (!isRecord(raw)) return null
  const agentId = typeof raw.agentId === 'string' ? raw.agentId : undefined
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined
  if (!agentId || !sessionId) return null

  const now = Date.now()
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now
  const lastActiveAt =
    typeof raw.lastActiveAt === 'number' && Number.isFinite(raw.lastActiveAt) ? raw.lastActiveAt : createdAt

  const cwd = typeof raw.cwd === 'string' ? raw.cwd : ''
  const entry: AcpHistoryEntry = {
    agentId,
    sessionId,
    cwd,
    role: normalizeRole(raw.role, agentId, cwd),
    createdAt,
    lastActiveAt
  }
  if (typeof raw.origin === 'string' && (VALID_ORIGINS as readonly string[]).includes(raw.origin)) {
    entry.origin = raw.origin as AcpSessionOrigin
  }
  if (entry.role !== 'assistant-main') {
    if (typeof raw.title === 'string' && raw.title) entry.title = raw.title
    if (raw.titleCustomized === true) entry.titleCustomized = true
  }
  // 存量历史可能存着完整长 prompt：读取时就收敛为摘要，下次 save 自然写回缩短后的版本
  if (typeof raw.firstPrompt === 'string' && raw.firstPrompt) {
    entry.firstPrompt = summarizeFirstPrompt(raw.firstPrompt)
  }
  if (raw.archived === true) entry.archived = true
  return entry
}

function load(): AcpHistoryEntry[] {
  if (cache) return cache
  const raw: unknown = getStore().get(STORE_KEY)
  cache = Array.isArray(raw)
    ? raw.map(normalizeEntry).filter((entry): entry is AcpHistoryEntry => entry !== null)
    : []
  return cache
}

function save(entries: AcpHistoryEntry[]): void {
  // 唯一写入口兜底：确保任何路径写进去的 firstPrompt 都是摘要（幂等，不产生额外拷贝）
  const normalized = entries.map((entry) =>
    entry.firstPrompt ? { ...entry, firstPrompt: summarizeFirstPrompt(entry.firstPrompt) } : entry
  )
  cache = normalized
  getStore().set(STORE_KEY, normalized)
  // 历史裁剪后顺手裁掉「历史里已经不存在」的会话未读记录，避免左栏残留幽灵角标。
  // 安全性：凡是产生过 prompt-end 的会话，创建/加载时就 upsertHistory 过，且裁剪按
  // lastActiveAt 降序保留最新的，刚结束一轮的会话不会被裁掉；确实被裁掉的旧会话本就
  // 不在任何会话列表里。
  pruneUnread(normalized.map((entry) => entry.sessionId))
}

/** 全部历史，按最近活跃降序 */
export function listHistory(): AcpHistoryEntry[] {
  return [...load()].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
}

/** 每个 Agent 内优先保留未归档条目，并按最近活跃降序裁剪 */
export function trimPerAgent(entries: AcpHistoryEntry[]): AcpHistoryEntry[] {
  const counts = new Map<string, number>()
  const sorted = [...entries].sort((a, b) => {
    const aArchived = a.archived === true ? 1 : 0
    const bArchived = b.archived === true ? 1 : 0
    if (aArchived !== bArchived) return aArchived - bArchived
    return b.lastActiveAt - a.lastActiveAt
  })
  const kept: AcpHistoryEntry[] = []
  for (const entry of sorted) {
    const count = counts.get(entry.agentId) ?? 0
    if (count >= MAX_PER_AGENT) continue
    counts.set(entry.agentId, count + 1)
    kept.push(entry)
  }
  return kept
}

/** 插入或更新一条历史 */
export function upsertHistory(entry: AcpHistoryEntry): AcpHistoryEntry {
  const entries = load()
  const previous = entries.find(
    (item) => item.agentId === entry.agentId && item.sessionId === entry.sessionId
  )
  const filtered = entries.filter(
    (item) => !(item.agentId === entry.agentId && item.sessionId === entry.sessionId)
  )
  const next: AcpHistoryEntry = { ...entry }
  if (!next.cwd && previous) {
    next.cwd = previous.cwd
  }
  if (!next.role) {
    next.role = previous?.role ?? inferSessionRole(next.agentId, next.cwd)
  }
  if (!next.origin && previous?.origin) {
    next.origin = previous.origin
  }
  if (next.firstPrompt) next.firstPrompt = summarizeFirstPrompt(next.firstPrompt)
  if (next.role === 'assistant-main') {
    delete next.title
    delete next.titleCustomized
  } else if (previous?.titleCustomized && next.titleCustomized === undefined) {
    next.titleCustomized = true
  }
  if (previous?.archived !== undefined && next.archived === undefined) {
    next.archived = previous.archived
  }
  filtered.push(next)
  save(trimPerAgent(filtered))
  return next
}

/** 局部更新一条历史（不存在则忽略） */
export function patchHistory(
  agentId: string,
  sessionId: string,
  patch: Partial<AcpHistoryEntry>
): AcpHistoryEntry | undefined {
  const entries = load()
  const index = entries.findIndex((item) => item.agentId === agentId && item.sessionId === sessionId)
  if (index < 0) return undefined
  const current = entries[index]
  const next: AcpHistoryEntry = {
    ...current,
    ...patch,
    agentId: current.agentId,
    sessionId: current.sessionId
  }
  if (!next.cwd) next.cwd = current.cwd
  if (next.firstPrompt) next.firstPrompt = summarizeFirstPrompt(next.firstPrompt)
  if (next.role === 'assistant-main') {
    delete next.title
    delete next.titleCustomized
  }
  const updated = [...entries]
  updated[index] = next
  save(trimPerAgent(updated))
  return next
}

/** 删除一条历史 */
export function removeHistory(agentId: string, sessionId: string): void {
  const entries = load()
  const next = entries.filter((item) => !(item.agentId === agentId && item.sessionId === sessionId))
  if (next.length !== entries.length) save(trimPerAgent(next))
}

/**
 * 用 Agent 端的 session/list 结果补齐本地历史。
 * 只新增/刷新，不删除本地条目（本地可能有 Agent 已遗忘的旧会话）。
 */
export function reconcile(agentId: string, remote: AcpRemoteSession[]): AcpHistoryEntry[] {
  const entries = load()
  const byId = new Map(entries.map((entry) => [entry.sessionId, entry]))

  for (const session of remote) {
    const existing = byId.get(session.sessionId)
    const remoteUpdatedAt = session.updatedAt ?? Date.now()

    if (!existing) {
      const role = inferSessionRole(agentId, session.cwd ?? '')
      const entry: AcpHistoryEntry = {
        agentId,
        sessionId: session.sessionId,
        cwd: session.cwd ?? '',
        role,
        createdAt: remoteUpdatedAt,
        lastActiveAt: remoteUpdatedAt
      }
      if (role !== 'assistant-main' && session.title) entry.title = session.title
      entries.push(entry)
      byId.set(entry.sessionId, entry)
      continue
    }

    existing.lastActiveAt = Math.max(existing.lastActiveAt, remoteUpdatedAt)
    if (session.cwd) existing.cwd = session.cwd
    if (existing.role === 'assistant-main') {
      delete existing.title
      delete existing.titleCustomized
    } else if (session.title && !existing.titleCustomized) {
      existing.title = session.title
    }
  }

  save(trimPerAgent(entries))
  return listHistory()
}

/** 清空某 Agent 的历史（断开 Agent 时不用，仅调试用） */
export function clearHistory(agentId?: string): void {
  const entries = agentId ? load().filter((item) => item.agentId !== agentId) : []
  save(entries)
}
