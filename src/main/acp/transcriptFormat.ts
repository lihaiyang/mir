/**
 * 会话记录（`<userData>/acp-chats/*.jsonl`）全文索引的**纯函数层**。
 *
 * 为什么单独抽出来：
 * - 主进程 `transcriptIndex.ts` 与离线 selftest 都要用同一套分词 / 提取 / 片段规则；
 * - 本文件**不 import electron、不 import 任何第三方依赖**（只用 node:crypto），
 *   可以被 esbuild 直接 bundle 进 Node 进程跑断言。
 *
 * 关键约定（与 chatStore.ts 的读路径保持同一口径）：
 * - 切行一律按字节 `0x0A`（`JSON.stringify` 已转义 `\n`，按 0x0A 切行永远安全）；
 * - 坏行 / 空行跳过（与 `parseItemLines` 一致）；
 * - `kind: 'tool'` 的正文不在 `item.text`，而在 `toolCall.content` 的 text block 里；
 * - 索引只覆盖 `user / agent / tool` 三类（与 `sliceAgentConversationMessages` 的过滤序列一致，
 *   这样 `msg_index` 可以直接当 `mir_history_read` / `mir_read_agent` 的 `messageIndex` 用）。
 */
import { createHash } from 'node:crypto'

export const INDEXED_KINDS = ['user', 'agent', 'tool'] as const
export type IndexedKind = (typeof INDEXED_KINDS)[number]

/** 单条消息入索引的最大字符数（实测 7 万条 tool 输出里仅 384 条超 32KB） */
export const MAX_INDEXED_CHARS_PER_ITEM = 32768
/** 查询串最大字符数（超过视为异常查询，回退文件扫描） */
export const MAX_QUERY_CHARS = 512
/** snippet 上下文：命中位置前 30 / 后 50（与 chatStore.snippetAt 完全一致） */
export const SNIPPET_BEFORE_CHARS = 30
export const SNIPPET_AFTER_CHARS = 50

export interface ItemTextSource {
  kind?: unknown
  text?: unknown
  toolCall?: { title?: unknown; content?: unknown; status?: unknown } | null
}

export interface TranscriptItem extends ItemTextSource {
  kind?: string
  id?: string
  at?: number
  endedAt?: number
  toolCall?: { title?: string; content?: unknown; status?: string }
}

export function isIndexedKind(kind: unknown): kind is IndexedKind {
  return kind === 'user' || kind === 'agent' || kind === 'tool'
}

/** 解析一行 item（坏行返回 null，绝不抛错） */
export function parseItemLine(raw: string): TranscriptItem | null {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as TranscriptItem
}

function collectContentText(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectContentText(entry, out, depth + 1)
    return
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.text === 'string' && record.text) out.push(record.text)
    if (record.content !== undefined) collectContentText(record.content, out, depth + 1)
  }
}

/**
 * 取一条 item 的「可索引 / 可读正文」。
 * - `user` / `agent`：`item.text`；
 * - `tool`：`toolCall.title` + `toolCall.content` 里的 text block（`{type:'content',content:{type:'text',text}}`）；
 * - 其它 kind：空串。
 */
export function extractItemText(item: ItemTextSource | null | undefined): string {
  if (!item) return ''
  if (item.kind === 'tool') {
    const title = typeof item.toolCall?.title === 'string' ? item.toolCall.title.trim() : ''
    const parts: string[] = []
    collectContentText(item.toolCall?.content, parts)
    const body = parts.join('\n').trim()
    if (title && body) return `${title}\n${body}`
    return title || body
  }
  return typeof item.text === 'string' ? item.text : ''
}

/**
 * 索引侧文本变换：每个 code point 之间插一个空格。
 *
 * 为什么这样：FTS5 `unicode61` 把连续 CJK 当成一个 token（查 2 字词查不到），
 * trigram 又不支持 <3 字符查询；全字符空格化后「短语查询 = 子串且相邻」，
 * 对任意语言、任意长度（≥1）都等价于 `String.includes`，且索引体积仅约文本的 1.4 倍。
 * 代价是 token 数 = 字符数（可接受，实测 20MB 文本建索引 ~1s）。
 */
export function toFtsText(raw: string, maxChars: number = MAX_INDEXED_CHARS_PER_ITEM): { text: string; indexedChars: number } {
  const src = typeof raw === 'string' ? raw : ''
  if (!src) return { text: '', indexedChars: 0 }
  let out = ''
  let count = 0
  for (const ch of src) {
    if (count >= maxChars) break
    out += count === 0 ? ch : ` ${ch}`
    count += 1
  }
  return { text: out, indexedChars: count }
}

/**
 * 查询侧构造 FTS5 短语查询：只保留字母/数字（标点在索引侧也会被 tokenizer 丢掉，
 * 保留它们只会引入 FTS 语法风险），字符间加空格后包成短语。
 * 返回 null 表示「无法用 FTS 表达」→ 调用方回退文件扫描。
 */
export function buildFtsQuery(query: string): string | null {
  if (typeof query !== 'string') return null
  const kept: string[] = []
  for (const ch of query) {
    if (kept.length >= MAX_QUERY_CHARS) return null
    if (/[\p{L}\p{N}]/u.test(ch)) kept.push(ch)
  }
  if (kept.length === 0) return null
  return `"${kept.join(' ')}"`
}

/** 与 chatStore.snippetAt 同一规则：命中位置前 30 / 后 50 + 空白折叠 + 两端省略号 */
export function snippetAt(
  text: string,
  idx: number,
  qLen: number,
  before: number = SNIPPET_BEFORE_CHARS,
  after: number = SNIPPET_AFTER_CHARS
): string {
  const start = Math.max(0, idx - before)
  const end = Math.min(text.length, idx + qLen + after)
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, end).replace(/\s+/g, ' ') +
    (end < text.length ? '…' : '')
  )
}

export function sha1Hex(input: Uint8Array | string): string {
  return createHash('sha1').update(input).digest('hex')
}

export interface RawLine {
  /** 该行在文件里的起始字节偏移 */
  offset: number
  /** 该行字节数（不含结尾 0x0A） */
  length: number
  /** 该行 UTF-8 文本（不含 0x0A） */
  raw: string
}

/**
 * 从缓冲区里切出**完整的行**（以 0x0A 结尾）；尾部不完整的一段不返回。
 * `baseOffset` 是 `buf[0]` 在文件里的绝对偏移（用于回读定位）。
 * 空行（连续的 0x0A）会被消费但不产生 line。
 */
export function splitCompleteLines(buf: Buffer, baseOffset: number): { lines: RawLine[]; consumed: number } {
  const lines: RawLine[] = []
  let pos = 0
  for (;;) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) break
    if (nl > pos) {
      lines.push({ offset: baseOffset + pos, length: nl - pos, raw: buf.toString('utf8', pos, nl) })
    }
    pos = nl + 1
  }
  return { lines, consumed: pos }
}
