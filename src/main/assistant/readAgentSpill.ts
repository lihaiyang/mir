/**
 * 会话消息 Inline & Spill 续读与分页切片纯函数。
 *
 * 抽离为无 Electron 依赖的独立模块，便于：
 * 1. `bridge.ts` 处理 `mir_read_agent` 时调用；
 * 2. 单测直接导入验证 `beforeIndex`、`messageIndex`、`fromIndex/toIndex`、截断 spill 元信息与 `refs.linkedTaskIds`。
 */
import { extractItemText } from '../acp/transcriptFormat'

export const READ_AGENT_DEFAULT_LIMIT = 20
export const READ_AGENT_MIN_LIMIT = 1
export const READ_AGENT_MAX_LIMIT = 80
export const READ_AGENT_DEFAULT_MAX_CHARS = 8000
export const READ_AGENT_MIN_MAX_CHARS = 200
export const READ_AGENT_MAX_MAX_CHARS = 50000

export interface ReadAgentRawItem {
  kind: string
  at?: number
  text?: string
  toolCall?: {
    title?: string
    status?: string
    /** tool 正文（`[{type:'content',content:{type:'text',text}}]`），由 extractItemText 兜底提取 */
    content?: unknown
  }
}

export interface ReadAgentPaginationOptions {
  limit?: number
  maxChars?: number
  beforeIndex?: number
  messageIndex?: number
  /** 区间读取起点（0-based，含）；与 toIndex 配合，优先于 beforeIndex / 默认尾部窗口 */
  fromIndex?: number
  /** 区间读取终点（0-based，不含）；缺省为 fromIndex + limit */
  toIndex?: number
}

export interface ReadAgentMessageView {
  index: number
  kind: string
  at?: number
  text?: string
  truncated?: true
  originalChars?: number
  totalChars?: number
  toolTitle?: string
  toolStatus?: string
}

export interface ReadAgentPaginationMeta {
  totalMessages: number
  startIndex: number
  endIndex: number
  hasMoreOlder: boolean
  /** 向前（更旧）续读的索引上界；startIndex=0 时为 null */
  nextBeforeIndex: number | null
  /** 向后（更新 / 区间续读）的索引起点；endIndex=totalMessages 时为 null */
  nextFromIndex: number | null
}

export interface ReadAgentSpillSliceResult {
  effectiveMaxChars: number
  pagination: ReadAgentPaginationMeta
  messages: ReadAgentMessageView[]
}

export function clampReadAgentMaxChars(maxChars?: number): number {
  const n = typeof maxChars === 'number' && Number.isFinite(maxChars) ? Math.floor(maxChars) : READ_AGENT_DEFAULT_MAX_CHARS
  return Math.max(READ_AGENT_MIN_MAX_CHARS, Math.min(READ_AGENT_MAX_MAX_CHARS, n))
}

export function clampReadAgentLimit(limit?: number): number {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : READ_AGENT_DEFAULT_LIMIT
  return Math.max(READ_AGENT_MIN_LIMIT, Math.min(READ_AGENT_MAX_LIMIT, n))
}

/**
 * 对原始持久化会话条目执行 Inline & Spill 分页截取：
 * - 仅保留 `user` / `agent` / `tool` 三类消息（索引基于过滤后的消息序列，0-based）；
 * - 若传入 `messageIndex`，精确放大读取该单条消息（越界返回空数组）；
 * - 若传入 `beforeIndex`，向前翻页取 `[max(0, beforeIndex - limit), beforeIndex)`；
 * - 默认不传时从末尾取最近 `limit` 条，与旧行为完全兼容。
 */
export function sliceAgentConversationMessages(
  rawItems: readonly ReadAgentRawItem[],
  options: ReadAgentPaginationOptions = {}
): ReadAgentSpillSliceResult {
  const effectiveMaxChars = clampReadAgentMaxChars(options.maxChars)
  const effectiveLimit = clampReadAgentLimit(options.limit)
  const filtered = rawItems.filter((item) => item.kind === 'user' || item.kind === 'agent' || item.kind === 'tool')
  const totalMessages = filtered.length

  let startIndex = 0
  let endIndex = 0

  if (options.messageIndex !== undefined && Number.isFinite(options.messageIndex)) {
    const idx = Math.floor(options.messageIndex)
    if (idx >= 0 && idx < totalMessages) {
      startIndex = idx
      endIndex = idx + 1
    } else {
      startIndex = Math.max(0, Math.min(totalMessages, idx))
      endIndex = startIndex
    }
  } else if (options.fromIndex !== undefined && Number.isFinite(options.fromIndex)) {
    // 区间读取：fromIndex 起（含），到 toIndex（不含）或 fromIndex + limit
    const from = Math.max(0, Math.min(totalMessages, Math.floor(options.fromIndex)))
    const rawTo =
      options.toIndex !== undefined && Number.isFinite(options.toIndex)
        ? Math.floor(options.toIndex)
        : from + effectiveLimit
    startIndex = from
    endIndex = Math.max(from, Math.min(totalMessages, rawTo))
  } else if (options.beforeIndex !== undefined && Number.isFinite(options.beforeIndex)) {
    const upper = Math.max(0, Math.min(totalMessages, Math.floor(options.beforeIndex)))
    startIndex = Math.max(0, upper - effectiveLimit)
    endIndex = upper
  } else {
    endIndex = totalMessages
    startIndex = Math.max(0, totalMessages - effectiveLimit)
  }

  const messages: ReadAgentMessageView[] = []
  for (let i = startIndex; i < endIndex; i++) {
    const item = filtered[i]
    // tool 消息的正文在 toolCall.content（不在 item.text），统一走 extractItemText 兜底
    const fullText = item.text || extractItemText(item)
    const textFields = fullText
      ? fullText.length > effectiveMaxChars
        ? {
            text: fullText.slice(0, effectiveMaxChars),
            truncated: true as const,
            originalChars: fullText.length,
            totalChars: fullText.length
          }
        : { text: fullText }
      : {}
    messages.push({
      index: i,
      kind: item.kind,
      ...(item.at !== undefined ? { at: item.at } : {}),
      ...textFields,
      ...(item.toolCall ? { toolTitle: item.toolCall.title, toolStatus: item.toolCall.status } : {})
    })
  }

  const hasMoreOlder = startIndex > 0
  return {
    effectiveMaxChars,
    pagination: {
      totalMessages,
      startIndex,
      endIndex,
      hasMoreOlder,
      nextBeforeIndex: hasMoreOlder ? startIndex : null,
      // 区间 / 分页向前续读：还有更靠后的消息时给出下一起点
      nextFromIndex: endIndex < totalMessages ? endIndex : null
    },
    messages
  }
}
