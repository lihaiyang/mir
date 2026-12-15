/**
 * ACP 聊天消息持久化存储（主进程侧）。
 *
 * 将每个会话的 ChatItem[] 增量保存到 `<userData>/acp-chats/<sessionId>.json`，
 * 这样即便 Agent 不支持 `session/load`（或应用重启后尚未重连），也能查看历史消息与跨会话搜索。
 *
 * 搜索路径的性能约束（acp-chats 目录实测可达 700+ 文件 / 350MB+，单文件最大 ~60MB）：
 * - 一律用 `node:fs/promises` 异步读 + 有界并发（SCAN_CONCURRENCY），不再在主线程同步读文件；
 * - 预筛用 latin1 视图（1 字节 = 1 字符）做大小写不敏感正则匹配：相比
 *   `readFileSync(utf-8)` + `toLowerCase()` 省掉整文件 UTF-8 解码与整文件小写拷贝（快约 8x），
 *   预筛未命中的文件不再 JSON.parse；
 * - 超过 STREAM_PREFILTER_MIN_BYTES 的超大文件走「分块流式预筛」（带跨块重叠），命中才整文件解析；
 * - 解析结果按 (mtimeMs, size) 缓存为轻量索引（只保留 user/agent 正文），LRU + 预算上限，
 *   未变更文件的重复搜索零 I/O。
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type {
  AcpChatSearchResult,
  AcpPersistedChatItem,
  AcpSessionMetrics,
  AcpUsageState
} from '../../shared/acp'
import { measureChatCompleteness, type ChatCompleteness } from '../../shared/chatCompleteness'

export interface PersistedChatFile {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  updatedAt: number
  items: AcpPersistedChatItem[]
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
}

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/

/** 搜索时并发扫描的文件数（异步 I/O + 分块处理，避免占满主线程） */
const SCAN_CONCURRENCY = 4
/** 超过此大小的文件走分块流式预筛（命中才整文件解析） */
const STREAM_PREFILTER_MIN_BYTES = 4 * 1024 * 1024
/** 流式预筛每次读入的字节数（同时决定单次同步处理的最大耗时） */
const SCAN_CHUNK_BYTES = 2 * 1024 * 1024
/** 流式预筛跨块重叠的最小字符数（用于命中跨块边界的查询，必须 > 0） */
const PREFILTER_OVERLAP_MIN = 512
/** 搜索索引缓存的字符预算（≈ UTF-16 字节 / 2），超出按 LRU 淘汰 */
const INDEX_CACHE_BUDGET_CHARS = 12_000_000
/** 搜索索引缓存的最大条目数 */
const INDEX_CACHE_MAX_ENTRIES = 1000

function getChatsDir(): string {
  const dir = join(app.getPath('userData'), 'acp-chats')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function chatFilePath(sessionId: string): string | null {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return null
  return join(getChatsDir(), `${sessionId}.json`)
}

export function saveChatItems(payload: {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  items: AcpPersistedChatItem[]
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
  /**
   * 渲染进程只把快照的尾部窗口读进了内存（避免 8900+ 条全量常驻），
   * 因此落盘时必须把旧文件头部这么多条原样拼回去，否则历史会被截断。
   * 0/未传表示 `items` 已包含完整历史（旧行为）。
   */
  preserveHeadCount?: number
}): void {
  const filePath = chatFilePath(payload.sessionId)
  if (!filePath) return
  // 去掉正在流式中的标记，落盘为稳定态
  const windowItems = payload.items.map((item) =>
    item.streaming ? { ...item, streaming: false } : item
  )
  const headCount = Math.max(0, Math.floor(payload.preserveHeadCount ?? 0))
  let items = windowItems
  if (headCount > 0) {
    // 头部（更早的历史）在渲染进程里从未被修改过，直接沿用磁盘上的旧值
    const head = (readChatFile(filePath)?.items ?? []).slice(0, headCount)
    if (head.length > 0) items = [...head, ...windowItems]
  }
  const record: PersistedChatFile = {
    sessionId: payload.sessionId,
    agentId: payload.agentId,
    agentName: payload.agentName,
    title: payload.title,
    cwd: payload.cwd,
    updatedAt: Date.now(),
    items,
    ...(payload.usage ? { usage: payload.usage } : {}),
    ...(payload.metrics ? { metrics: payload.metrics } : {})
  }
  const tmpPath = `${filePath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(record), 'utf-8')
  renameSync(tmpPath, filePath)
  // 内容已变，作废该会话的搜索索引（下次搜索会按新的 mtime/size 重建）
  invalidateChatIndex(payload.sessionId)
}

function readChatFile(filePath: string): PersistedChatFile | null {
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as PersistedChatFile
    if (!parsed || !Array.isArray(parsed.items)) return null
    return parsed
  } catch {
    return null
  }
}

export function loadChatItems(sessionId: string): PersistedChatFile | null {
  const filePath = chatFilePath(sessionId)
  if (!filePath || !existsSync(filePath)) return null
  return readChatFile(filePath)
}

/** `loadChatItemsWindow` 的返回：快照头信息 + 请求到的 items 窗口 + 整份快照的完整性度量 */
export interface ChatItemsWindowResult extends PersistedChatFile {
  /** 文件里 items 的总条数 */
  total: number
  /** 本次返回窗口的第一条在文件里的下标 */
  from: number
  /** 整份本地快照（而非窗口）的完整性度量，用于与 Agent 回放比对 */
  completeness: ChatCompleteness
}

function clampIndex(value: number, total: number): number {
  if (!Number.isFinite(value)) return total
  return Math.min(Math.max(0, Math.floor(value)), total)
}

/**
 * 只读取快照的一个窗口（而不是整份 items）——供渲染进程做「尾部窗口 + 按需向前翻页」，
 * 同时也把整份快照的完整性度量一并算好，避免为了比对完整性再读一遍完整数据。
 *
 * - `tail`: 取最后 N 条；
 * - `from` / `to`: 取 [from, to) 区间（用于「加载更早消息」）。
 */
export function loadChatItemsWindow(
  sessionId: string,
  options?: { tail?: number; from?: number; to?: number }
): ChatItemsWindowResult | null {
  const filePath = chatFilePath(sessionId)
  if (!filePath) return null
  const record = readChatFile(filePath)
  if (!record) return null
  const total = record.items.length
  let from: number
  let to: number
  const tail = options?.tail
  if (typeof tail === 'number' && Number.isFinite(tail)) {
    from = Math.max(0, total - Math.max(0, Math.floor(tail)))
    to = total
  } else {
    from = clampIndex(options?.from ?? 0, total)
    to = clampIndex(options?.to ?? total, total)
  }
  if (to < from) to = from
  return {
    ...record,
    total,
    from,
    items: record.items.slice(from, to),
    completeness: measureChatCompleteness(record.items)
  }
}

/** hasNonEmptyChatSnapshot 头部探测读取的字节数（items 字段紧跟 updatedAt，正常远小于此值） */
const SNAPSHOT_HEAD_BYTES = 8 * 1024

/**
 * 轻量判断指定会话是否存在非空本地聊天快照（`<userData>/acp-chats/<sessionId>.json`）。
 *
 * 分两种情况，保证与旧实现（整文件 `readFileSync` + `JSON.parse`）**完全等价**：
 * - 文件 ≤ SNAPSHOT_HEAD_BYTES：头部读到的就是整个文件 → 直接走原逻辑（`JSON.parse` 判定），
 *   包括「损坏文件 → false」这类边界行为；
 * - 更大的文件：只读头部，按固定键序（sessionId/agentId/agentName/title/cwd/updatedAt/items）
 *   看 `items` 数组的首字符是否 `]` 来判定；头部判不了（看不到 items 字段 / 被截断 /
 *   老版本写了别的键序）就回退到整文件解析。
 * 这里只用来决定能否走 `session/resume` 快路径，判错也能自动降级到 `loadSession`。
 */
export async function hasNonEmptyChatSnapshot(sessionId: string): Promise<boolean> {
  const filePath = chatFilePath(sessionId)
  if (!filePath) return false
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
  } catch {
    return false
  }
  try {
    const { size } = await handle.stat()
    if (!size) return false
    const head = Buffer.allocUnsafe(Math.min(SNAPSHOT_HEAD_BYTES, size))
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    if (bytesRead < 16) return false
    const text = head.toString('utf-8', 0, bytesRead)
    if (bytesRead === size) {
      // 小文件（≤ 8KB）已经整文件读完：直接走原逻辑（JSON.parse + items 数组判定），
      // 与改造前完全等价（包括「损坏文件 → false」）
      const parsed = JSON.parse(text) as { items?: unknown }
      return Boolean(parsed && Array.isArray(parsed.items) && parsed.items.length > 0)
    }
    // 大文件：先看头部能否直接判定，判不了再整文件解析
    const itemsAt = /"items"\s*:\s*\[/.exec(text)
    if (itemsAt) {
      const after = text.slice(itemsAt.index + itemsAt[0].length).replace(/^\s+/, '')
      // 头部已能判定数组是否为空（`]` 开头 = 空数组）；若被头截断则落到下面的整文件兜底
      if (after.length > 0) return after[0] !== ']'
    }
    // 兜底：头部没看到 items 字段或头部被截断（异常/老格式），回到整文件解析
    const raw = await readFile(filePath, 'utf-8')
    if (!raw || raw.length < 16) return false
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Boolean(parsed && Array.isArray(parsed.items) && parsed.items.length > 0)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function deleteChatItems(sessionId: string): void {
  const filePath = chatFilePath(sessionId)
  if (!filePath || !existsSync(filePath)) return
  try {
    rmSync(filePath, { force: true })
  } catch {
    // ignore
  }
  invalidateChatIndex(sessionId)
}

export interface AcpChatContentMatch {
  snippet: string
  updatedAt: number
}

/* -------------------------------------------------------------------------- */
/* 搜索索引（按 mtime + size 缓存，LRU + 预算上限）                              */
/* -------------------------------------------------------------------------- */

interface ChatFileIndex {
  mtimeMs: number
  size: number
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  updatedAt: number
  /** user / agent 正文（保留原始大小写，用于 snippet 与命中判定） */
  segments: string[]
  /** 该索引占用的字符数（内存记账用） */
  chars: number
}

const indexCache = new Map<string, ChatFileIndex>()
let indexCacheChars = 0

function invalidateChatIndex(sessionId: string): void {
  const prev = indexCache.get(sessionId)
  if (!prev) return
  indexCache.delete(sessionId)
  indexCacheChars -= prev.chars
}

function cacheChatIndex(key: string, index: ChatFileIndex): void {
  invalidateChatIndex(key)
  // 单条索引超过预算 1/4 的不入缓存，避免一条巨大会话把别的索引全挤掉
  if (index.chars > INDEX_CACHE_BUDGET_CHARS / 4) return
  indexCache.set(key, index)
  indexCacheChars += index.chars
  while (indexCacheChars > INDEX_CACHE_BUDGET_CHARS || indexCache.size > INDEX_CACHE_MAX_ENTRIES) {
    const oldest = indexCache.keys().next()
    if (oldest.done) break
    invalidateChatIndex(oldest.value)
  }
}

/** 命中缓存时把条目移到队尾（Map 插入序 = LRU 顺序） */
function touchChatIndex(sessionId: string, index: ChatFileIndex): void {
  indexCache.delete(sessionId)
  indexCache.set(sessionId, index)
}

function buildChatIndex(sessionId: string, data: PersistedChatFile): ChatFileIndex | null {
  if (!data || !Array.isArray(data.items)) return null
  const segments: string[] = []
  let chars = 0
  for (const item of data.items) {
    if ((item.kind === 'user' || item.kind === 'agent') && item.text) {
      segments.push(item.text)
      chars += item.text.length
    }
  }
  if (data.title) chars += data.title.length
  return {
    mtimeMs: 0,
    size: 0,
    sessionId: data.sessionId || sessionId,
    agentId: data.agentId,
    agentName: data.agentName,
    ...(data.title ? { title: data.title } : {}),
    updatedAt: data.updatedAt,
    segments,
    chars
  }
}

/* -------------------------------------------------------------------------- */
/* 预筛与异步读取                                                              */
/* -------------------------------------------------------------------------- */

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 查询词里是否存在「带大小写的非 ASCII 字符」（É / Д / Ω 等）。
 * 汉字 / 假名 / 韩文等无大小写，可以走 latin1 字节快路；
 * 一旦存在这类字符，字节级 latin1 视图无法正确做大小写折叠，必须走 UTF-8 解码慢路。
 */
function hasCasedNonAscii(query: string): boolean {
  for (const ch of query) {
    if ((ch.codePointAt(0) ?? 0) < 128) continue
    if (ch.toLowerCase() !== ch.toUpperCase()) return true
  }
  return false
}

/**
 * 构造「原始文本 | JSON 转义后文本」二选一的大小写不敏感预筛正则。
 *
 * 默认跑在文件的 latin1 视图上（1 字节 = 1 字符）：查询词按 UTF-8 字节转成 latin1 串后
 * 逐字节等价匹配，因此中文查询同样有效；相比 UTF-8 解码整文件再 toLowerCase 快约 8x。
 * 命中是「可能含有」的超集判定，最终结果仍以 JSON 解析后的实际正文为准。
 */
function buildPrefilter(query: string): { re: RegExp; overlap: number; latin1: boolean } {
  const latin1 = !hasCasedNonAscii(query)
  const variants = new Set<string>()
  const encode = (text: string): string =>
    latin1 ? Buffer.from(text, 'utf-8').toString('latin1') : text
  variants.add(encode(query))
  // 正文里可能以 JSON 转义形式落盘（引号、换行、控制字符等）
  try {
    variants.add(encode(JSON.stringify(query).slice(1, -1)))
  } catch {
    // ignore
  }
  const pattern = [...variants].filter(Boolean).map(escapeRegExp).join('|')
  const maxLen = Math.max(...[...variants].map((v) => v.length), 1)
  return {
    re: new RegExp(pattern, 'i'),
    overlap: Math.max(PREFILTER_OVERLAP_MIN, maxLen * 2 + 8),
    latin1
  }
}

/** 分块流式预筛：内存占用恒定，且每块处理耗时可忽略，不会阻塞主线程 */
async function streamPrefilter(
  filePath: string,
  prefilter: { re: RegExp; overlap: number; latin1: boolean }
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES)
    const decoder = prefilter.latin1 ? null : new StringDecoder('utf8')
    // 不变量：overlap 必须 ≥ 1。若为 0，`chunk.slice(-0)` 会返回整块，
    // carry 将变成「累计整文件」，内存无界（这里硬兵保底，不依赖调用方）
    const overlap = Math.max(1, Math.floor(prefilter.overlap) || 0)
    let carry = ''
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, position)
      if (bytesRead <= 0) break
      position += bytesRead
      const chunk =
        carry +
        (decoder ? decoder.write(buf.subarray(0, bytesRead)) : buf.toString('latin1', 0, bytesRead))
      if (prefilter.re.test(chunk)) return true
      carry = chunk.length > overlap ? chunk.slice(-overlap) : chunk
    }
    return false
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * 取某个会话文件的搜索索引：
 * 1. stat → 与缓存 (mtimeMs, size) 一致则直接复用（零 I/O）；
 * 2. 不一致/未缓存 → 预筛（小文件整文件正则、大文件分块流式）；预筛未命中直接返回 null（不 JSON.parse）；
 * 3. 命中才整文件读 + JSON.parse，并把轻量索引写回缓存。
 */
async function loadChatIndex(
  sessionId: string,
  filePath: string,
  prefilter: { re: RegExp; overlap: number; latin1: boolean }
): Promise<ChatFileIndex | null> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(filePath)
  } catch {
    invalidateChatIndex(sessionId)
    return null
  }
  if (!info.isFile() || info.size <= 0) return null

  const cached = indexCache.get(sessionId)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    touchChatIndex(sessionId, cached)
    return cached
  }
  invalidateChatIndex(sessionId)

  if (info.size >= STREAM_PREFILTER_MIN_BYTES) {
    const hit = await streamPrefilter(filePath, prefilter)
    if (!hit) return null
    let raw: string
    try {
      raw = await readFile(filePath, 'utf-8')
    } catch {
      return null
    }
    return indexFromRaw(sessionId, raw, info)
  }

  // 小文件：先按 Buffer 读入（不先进 UTF-8 解码），用便宜的 latin1 视图预筛，命中才解码 + 解析
  let buf: Buffer
  try {
    buf = await readFile(filePath)
  } catch {
    return null
  }
  if (prefilter.latin1) {
    if (!prefilter.re.test(buf.toString('latin1'))) return null
    return indexFromRaw(sessionId, buf.toString('utf-8'), info)
  }
  const raw = buf.toString('utf-8')
  if (!prefilter.re.test(raw)) return null
  return indexFromRaw(sessionId, raw, info)
}

function indexFromRaw(
  sessionId: string,
  raw: string,
  info: { mtimeMs: number; size: number }
): ChatFileIndex | null {
  let data: PersistedChatFile
  try {
    data = JSON.parse(raw) as PersistedChatFile
  } catch {
    return null
  }
  const index = buildChatIndex(sessionId, data)
  if (!index) return null
  index.mtimeMs = info.mtimeMs
  index.size = info.size
  // 缓存键统一用文件名派生的 sessionId（与 loadChatIndex 的查找键一致）
  cacheChatIndex(sessionId, index)
  return index
}

/** 在索引正文里找命中片段（与旧实现完全一致的 snippet 规则） */
function snippetOfSegments(segments: string[], q: string): string {
  for (const text of segments) {
    if (!text) continue
    const idx = text.toLowerCase().indexOf(q)
    if (idx >= 0) {
      const start = Math.max(0, idx - 30)
      const end = Math.min(text.length, idx + q.length + 50)
      return (
        (start > 0 ? '…' : '') +
        text.slice(start, end).replace(/\s+/g, ' ') +
        (end < text.length ? '…' : '')
      )
    }
  }
  return ''
}

/** 有界并发地跑异步任务（保持结果顺序与输入一致） */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const run = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index])
      } catch {
        // 单个文件失败不影响整体搜索（与旧实现逐文件 try/catch 一致）
        results[index] = null as unknown as R
      }
    }
  }
  const lanes = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: lanes }, () => run()))
  return results
}

/**
 * 在指定 sessionIds（若不传则扫描目录下全部文件）的 `<userData>/acp-chats/*.json` 中
 * 检索对话正文（user / agent 文本），返回 sessionId -> 命中的片段。
 */
export async function searchChatContentsMap(
  query: string,
  sessionIds?: Iterable<string>
): Promise<Map<string, AcpChatContentMatch>> {
  const q = query.trim().toLowerCase()
  const matches = new Map<string, AcpChatContentMatch>()
  if (!q) return matches

  const dir = getChatsDir()
  let candidateIds: string[]
  if (sessionIds) {
    candidateIds = Array.from(new Set(sessionIds)).filter((id) => Boolean(id && SAFE_ID_RE.test(id)))
  } else {
    try {
      candidateIds = (await readdir(dir)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
    } catch {
      return matches
    }
  }
  if (candidateIds.length === 0) return matches

  const prefilter = buildPrefilter(q)
  const found = await mapWithConcurrency(candidateIds, SCAN_CONCURRENCY, async (sid) => {
    const index = await loadChatIndex(sid, join(dir, `${sid}.json`), prefilter)
    if (!index) return null
    const snippet = snippetOfSegments(index.segments, q)
    if (!snippet) return null
    return { sid, snippet, updatedAt: index.updatedAt }
  })

  for (const hit of found) {
    if (hit) matches.set(hit.sid, { snippet: hit.snippet, updatedAt: hit.updatedAt })
  }
  return matches
}

export async function searchChatItems(query: string): Promise<AcpChatSearchResult[]> {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const dir = getChatsDir()

  let files: string[]
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  if (files.length === 0) return []

  const prefilter = buildPrefilter(q)
  const results = await mapWithConcurrency(files, SCAN_CONCURRENCY, async (file) => {
    const sid = file.slice(0, -5)
    const index = await loadChatIndex(sid, join(dir, file), prefilter)
    if (!index) return null

    // 先查标题
    const titleMatch = index.title?.toLowerCase().includes(q) ?? false
    const snippet = snippetOfSegments(index.segments, q)
    if (!titleMatch && !snippet) return null

    const result: AcpChatSearchResult = {
      sessionId: index.sessionId,
      agentId: index.agentId,
      agentName: index.agentName,
      updatedAt: index.updatedAt,
      snippet: snippet || index.title || ''
    }
    if (index.title !== undefined) result.title = index.title
    return result
  })

  return results
    .filter((item): item is AcpChatSearchResult => item !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30)
}
