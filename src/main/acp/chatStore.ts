/**
 * ACP 聊天消息持久化存储（主进程侧）。
 *
 * 存储格式（JSONL）：每个会话一个 `<userData>/acp-chats/<sessionId>.jsonl`
 * - 第 0 行 = **定宽 meta 行**：`{"$mir":"acp-chat","v":1,…}` 后补空格到固定宽度（宽度由首个 0x0A 决定，
 *   写入侧动态取 2048/4096），元信息（updatedAt / usage / metrics / itemCount / completeness /
 *   sizeAtMeta / instanceId）全在这里 —— 钉在固定字节宽度里才能用一次 pwrite 原地更新，
 *   不必重写 60MB 的 item 区（这是「能追加」的前提）；
 * - 之后每行一条 item（`JSON.stringify(item)`）。切行一律按字节 0x0A（禁用行分隔符正则，
 *   否则 U+2028 之类会被切断；JSON.stringify 已把 \n / \r 转义，按 0x0A 切行永远安全）。
 *
 * 写入三模式（见 saveChatItems）：
 * - Mode A 纯追加：窗口与磁盘尾部一致时只追加新行 + pwrite 一次 meta（热路径）；
 * - Mode B1 copyFile + ftruncate + append + pwrite meta + rename：尾部有分歧时原子发布；
 * - Mode B2 整写：新建 / 首行损坏 / meta 变宽 / `preserveHeadCount=0`（整份覆盖语义）。
 * 写入顺序固定「先 item 行、后 meta」：崩在中间只会留下 `size > sizeAtMeta`，下次写前 repair 回卷；
 * meta.instanceId 做跨实例并发防护（活跃写者就跳过本次保存，静默 >60s 才抢占），不引入锁文件。
 *
 * 读取：`loadChatItemsWindow` 尾部倒读（256KB 块反向扫到 tail+1 个 0x0A）；
 * `from`/`to` 区间单趟正向流式扫描（只缓冲区间内的行）；`loadChatItems` 全量按 0x0A 切行；
 * `completeness`（整份快照度量，渲染进程 shouldPreferLocalSnapshot 依赖它）增量维护进 meta，
 * 并在全量读路径自愈，避免为了折一次度量再全量解析 60MB。
 *
 * 兼容：旧格式 `<sessionId>.json`（单行整写）读路径永久兼容且 `.jsonl` 优先；写路径惰性迁移；
 * 后台空闲按文件大小升序分批迁移。硬不变量：旧 `.json` 只在新 `.jsonl` rename 发布且双重校验
 * 通过后才 `rmSync`（`MIR_CHATS_KEEP_LEGACY=1` 可保留旧文件一个版本周期）。
 *
 * 搜索路径的性能约束（acp-chats 目录实测可达 700+ 文件 / 350MB+，单文件最大 ~60MB）：
 * - 一律用 `node:fs/promises` 异步读 + 有界并发（SCAN_CONCURRENCY），不再在主线程同步读文件；
 * - 预筛用 latin1 视图（1 字节 = 1 字符）做大小写不敏感正则匹配（相比 UTF-8 解码 + toLowerCase 快约 8x），
 *   预筛未命中的文件不再 JSON.parse；命中是「可能含有」的超集判定，真值校验仍以解析后的正文为准；
 * - `.jsonl` 大文件按「行对齐分块」预筛，只在命中的块里逐行解析（不再整文件 JSON.parse，
 *   也不再为 60MB 主会话分配 51MB 的 segments 索引）；
 * - 解析结果按 (mtimeMs, size) 缓存为轻量索引（只保留 user/agent 正文），LRU + 预算上限，
 *   未变更文件的重复搜索零 I/O。
 *
 * 注意：本文件刻意保持「除 electron / node 内置 / 两个 shared 相对 import 外不引入任何新依赖」，
 * 因为 scripts/perf-quickwin-renderer-selftest.mjs 与 scripts/acp-selftest.mjs 会直接 bundle 它。
 */
import { app } from 'electron'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { isDeepStrictEqual } from 'node:util'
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

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** 首行 meta 的魔数（`$mir` 字段值）；`AcpPersistedChatItem` 没有该字段，互不冲突 */
const META_MAGIC = 'acp-chat'
const META_VERSION = 1
/** 首行 meta 的定宽下限 / 上限（超过上限退化为「精确宽度 + 每次整写」） */
const META_WIDTH_MIN = 2048
const META_WIDTH_MAX = 4096
/**
 * 定位首行 meta 的读取策略：从 4096 起步，找不到 0x0A 就倍增扩读，硬上限 1MB。
 * **禁止**再用 `META_WIDTH_MAX + 1` / 64KB 这种写死的读取窗口 —— 首行一旦超过窗口就会
 * 定位不到 meta，导致「静默读不出 / 静默搜不到 / 新建直接抛错」（读侧必须永远能定位首行）。
 */
const META_READ_START_BYTES = 4096
const META_READ_HARD_MAX_BYTES = 1024 * 1024
/**
 * meta 里自由文本字段（title / agentName / cwd）写入时的 UTF-8 字节上限。
 * `acp:rename-session` 对 title 长度没有任何限制，若不收口，首行 meta 会被撑爆定宽（4096）甚至
 * 撑爆读取窗口；写入侧按字节截断后，正常路径下 meta 恒 ≤ 4096（读取侧仍按上一条兜底）。
 */
const META_TEXT_MAX_BYTES = 1024
/** 尾部倒读块大小 */
const TAIL_CHUNK_BYTES = 256 * 1024
/** 区间/修复扫描块大小 */
const BIG_SCAN_CHUNK_BYTES = 4 * 1024 * 1024
/** 别人实例的写者活跃窗口（超过即视为僵死，可抢占重写） */
const FOREIGN_WRITER_ACTIVE_MS = 60_000
/** 单行保护上限（异常超长半行会把内存吃穿） */
const MAX_SINGLE_LINE_BYTES = 64 * 1024 * 1024
/** 迁移：跳过最近这么多毫秒内被改过的文件（避免撞上正在进行的写入） */
const MIGRATION_HOT_WINDOW_MS = 120_000
/** 迁移：单文件字节上限，超限跳过并记日志 */
const MIGRATION_MAX_BYTES = 96 * 1024 * 1024
/** 迁移：启动后延迟多久开始（让首屏先跑完） */
const MIGRATION_START_DELAY_MS = 20_000
/** 迁移：每轮文件数 / 时间预算 / 最多轮数 */
const MIGRATION_ROUND_FILES = 8
const MIGRATION_ROUND_BUDGET_MS = 1500
const MIGRATION_MAX_ROUNDS = 5
/** 迁移：孤儿 `.tmp` 清理阈值 */
const ORPHAN_TMP_AGE_MS = 24 * 60 * 60 * 1000
/** 本进程的写者标识（跨实例并发防护用；node:crypto 内置，不是新增依赖） */
const INSTANCE_ID = randomUUID()
const INSTANCE_PID = process.pid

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

/* -------------------------------------------------------------------------- */
/* 路径                                                                        */
/* -------------------------------------------------------------------------- */

function getChatsDir(): string {
  const dir = join(app.getPath('userData'), 'acp-chats')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

interface ChatPaths {
  /** 新格式（JSONL） */
  jsonl: string
  /** 旧格式（单行 JSON），迁移后删除 */
  legacyJson: string
  jsonlTmp: string
  legacyTmp: string
}

/** 单点路径构造：会话 id 校验 + 四个相关路径（`.jsonl` / `.json` / 两个 tmp） */
function chatPaths(sessionId: string): ChatPaths | null {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return null
  const base = join(getChatsDir(), sessionId)
  return {
    jsonl: `${base}.jsonl`,
    legacyJson: `${base}.json`,
    jsonlTmp: `${base}.jsonl.tmp`,
    legacyTmp: `${base}.json.tmp`
  }
}

/* -------------------------------------------------------------------------- */
/* JSONL 格式：meta 行 + item 行                                               */
/* -------------------------------------------------------------------------- */

interface ChatMeta {
  $mir: string
  v: number
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  createdAt: number
  updatedAt: number
  /** item 行数（读取方以实际行数为准，这里只是 O(1) 快路径提示） */
  itemCount: number
  /** 写这份 meta 时文件的字节总长（水位锚点） */
  sizeAtMeta: number
  /** 整份快照的 completeness（不是窗口的） */
  completeness: ChatCompleteness
  instanceId: string
  instancePid: number
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
}

/**
 * 按 UTF-8 字节截断文本（超限时末尾加省略号），绝不切断多字节字符、也不切断代理对（emoji）。
 * 用 `for…of` 按 code point 迭代，天然不会把代理对截半；若入参本身含孤立代理项
 * （isWellFormed 为 false，JSON 能序列化但 UTF-8 编码会变成 U+FFFD），则用
 * `JSON.parse(JSON.stringify(value))` 把它们换成合法代理项 —— 保证「写出什么就能读回什么」。
 */
function truncateMetaText(value: string, maxBytes: number): string {
  const wellFormed = typeof value.isWellFormed === 'function' ? value.isWellFormed() : true
  const src = wellFormed ? value : (JSON.parse(JSON.stringify(value)) as string)
  if (Buffer.byteLength(src, 'utf8') <= maxBytes) return src
  const ellipsis = '…'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'))
  let out = ''
  let used = 0
  for (const ch of src) {
    const len = Buffer.byteLength(ch, 'utf8')
    if (used + len > budget) break
    out += ch
    used += len
  }
  return out + ellipsis
}

/** meta 里与「本次落盘」无关的稳定字段（来自 saveChatItems 入参） */
interface MetaBase {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  createdAt: number
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
}

/** 一条待写的 item 行（`bytes` 含结尾的 0x0A） */
interface ItemLine {
  json: string
  bytes: number
}

function toItemLine(item: AcpPersistedChatItem): ItemLine {
  const json = JSON.stringify(item)
  return { json, bytes: Buffer.byteLength(json, 'utf8') + 1 }
}

function baseFromPayload(payload: {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
}): MetaBase {
  return {
    sessionId: payload.sessionId,
    agentId: payload.agentId,
    agentName: payload.agentName,
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
    createdAt: Date.now(),
    ...(payload.usage ? { usage: payload.usage } : {}),
    ...(payload.metrics ? { metrics: payload.metrics } : {})
  }
}

/** 用 payload 的元信息覆盖 meta 的可变部分（agentId/agentName/title/cwd/usage/metrics） */
function applyBaseToMeta(meta: ChatMeta, base: MetaBase, updatedAt: number): ChatMeta {
  const next: ChatMeta = {
    ...meta,
    sessionId: base.sessionId,
    agentId: base.agentId,
    agentName: truncateMetaText(base.agentName, META_TEXT_MAX_BYTES),
    createdAt: meta.createdAt || base.createdAt,
    updatedAt
  }
  if (base.title !== undefined) next.title = truncateMetaText(base.title, META_TEXT_MAX_BYTES)
  else delete next.title
  if (base.cwd !== undefined) next.cwd = truncateMetaText(base.cwd, META_TEXT_MAX_BYTES)
  else delete next.cwd
  if (base.usage !== undefined) next.usage = base.usage
  else delete next.usage
  if (base.metrics !== undefined) next.metrics = base.metrics
  else delete next.metrics
  return next
}

function metaFromBase(base: MetaBase, updatedAt: number): ChatMeta {
  return {
    $mir: META_MAGIC,
    v: META_VERSION,
    sessionId: base.sessionId,
    agentId: base.agentId,
    agentName: truncateMetaText(base.agentName, META_TEXT_MAX_BYTES),
    ...(base.title !== undefined
      ? { title: truncateMetaText(base.title, META_TEXT_MAX_BYTES) }
      : {}),
    ...(base.cwd !== undefined ? { cwd: truncateMetaText(base.cwd, META_TEXT_MAX_BYTES) } : {}),
    createdAt: base.createdAt,
    updatedAt,
    itemCount: 0,
    sizeAtMeta: 0,
    completeness: { messageCount: 0, toolCount: 0, totalChars: 0 },
    instanceId: INSTANCE_ID,
    instancePid: INSTANCE_PID,
    ...(base.usage ? { usage: base.usage } : {}),
    ...(base.metrics ? { metrics: base.metrics } : {})
  }
}

function isCompleteness(value: unknown): value is ChatCompleteness {
  const c = value as ChatCompleteness | null
  return (
    Boolean(c) &&
    typeof c === 'object' &&
    typeof c?.messageCount === 'number' &&
    typeof c?.toolCount === 'number' &&
    typeof c?.totalChars === 'number'
  )
}

/** 解析首行 meta（`buf` 的 [0, nl) 是 JSON + 尾部空格填充；`JSON.parse` 天然容忍尾部空白） */
function parseMetaLine(buf: Buffer, nl: number): ChatMeta | null {
  if (nl <= 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(buf.toString('utf8', 0, nl).trim())
  } catch {
    return null
  }
  const meta = parsed as ChatMeta | null
  if (!meta || typeof meta !== 'object') return null
  if (meta.$mir !== META_MAGIC) return null
  if (typeof meta.itemCount !== 'number' || typeof meta.sizeAtMeta !== 'number') return null
  if (!isCompleteness(meta.completeness)) return null
  if (typeof meta.updatedAt !== 'number') meta.updatedAt = 0
  if (typeof meta.createdAt !== 'number') meta.createdAt = meta.updatedAt
  return meta
}

/** 把 meta 序列化成定宽首行（JSON + 空格填充 + 结尾 0x0A）。放不下返回 null */
function serializeMetaLine(meta: ChatMeta, width: number): Buffer | null {
  if (width <= 1) return null
  const json = JSON.stringify(meta)
  const len = Buffer.byteLength(json, 'utf8')
  if (len > width - 1) return null
  const line = Buffer.alloc(width, 0x20)
  line.write(json, 0, len, 'utf8')
  line[width - 1] = 0x0a
  return line
}

/**
 * 选取首行宽度：能沿用现状（`currentWidth`）就沿用（避免每次落盘都变宽 → 整写）；
 * 装不下则按 2 的幂放大到 2048/4096；仍装不下（异常，如 usage._meta 膨胀）就退回精确宽度，
 * 结果是「每次整写」—— 保底可用，不丢数据。
 */
function pickMetaWidth(jsonBytes: number, currentWidth: number): number {
  const need = jsonBytes + 1
  if (currentWidth >= need && currentWidth >= 2) return currentWidth
  let width = Math.max(META_WIDTH_MIN, currentWidth)
  while (width < need && width < META_WIDTH_MAX) width *= 2
  if (width < need) width = need
  return width
}

/**
 * 首行定位的扩读策略：返回下一次要读的字节数（0 = 放弃）。
 * 起始 4096，未找到 0x0A 就倍增，直到 META_READ_HARD_MAX_BYTES。
 */
function nextFirstLineReadSize(bytesRead: number, want: number, cap: number): number {
  if (bytesRead < want || want >= cap) return 0
  return Math.min(want * 2, cap)
}

/** 首行定位（同步）：返回「含首个 0x0A 的缓冲区」与该 0x0A 的下标；定位不到返回 null */
function readFirstLineFromFd(fd: number, size: number): { buf: Buffer; nl: number } | null {
  if (size <= 0) return null
  const cap = Math.min(size, META_READ_HARD_MAX_BYTES)
  let want = Math.min(META_READ_START_BYTES, cap)
  for (;;) {
    const buf = Buffer.allocUnsafe(want)
    let bytesRead = 0
    try {
      bytesRead = readSync(fd, buf, 0, want, 0)
    } catch {
      return null
    }
    if (bytesRead <= 0) return null
    const slice = buf.subarray(0, bytesRead)
    const nl = slice.indexOf(0x0a)
    if (nl >= 0) return { buf: slice, nl }
    const next = nextFirstLineReadSize(bytesRead, want, cap)
    if (next <= 0) return null
    want = next
  }
}

/** 首行定位（异步版，搜索路径用；与 readFirstLineFromFd 同一套扩读策略） */
async function readFirstLineFromHandle(
  handle: Awaited<ReturnType<typeof open>>,
  size: number
): Promise<{ buf: Buffer; nl: number } | null> {
  if (size <= 0) return null
  const cap = Math.min(size, META_READ_HARD_MAX_BYTES)
  let want = Math.min(META_READ_START_BYTES, cap)
  for (;;) {
    const buf = Buffer.allocUnsafe(want)
    let bytesRead = 0
    try {
      const res = await handle.read(buf, 0, want, 0)
      bytesRead = res.bytesRead
    } catch {
      return null
    }
    if (bytesRead <= 0) return null
    const slice = buf.subarray(0, bytesRead)
    const nl = slice.indexOf(0x0a)
    if (nl >= 0) return { buf: slice, nl }
    const next = nextFirstLineReadSize(bytesRead, want, cap)
    if (next <= 0) return null
    want = next
  }
}

/** 读 fd 的首行 meta：返回 meta（可能为 null=损坏）与首行结束偏移（meta 行之后 item 行的起点） */
function readMetaFromFd(fd: number, size: number): { meta: ChatMeta | null; lineEnd: number } {
  const first = readFirstLineFromFd(fd, size)
  if (!first) return { meta: null, lineEnd: 0 }
  return { meta: parseMetaLine(first.buf, first.nl), lineEnd: first.nl + 1 }
}

/* -------------------------------------------------------------------------- */
/* completeness 折叠与增删                                                      */
/* -------------------------------------------------------------------------- */

function zeroCompleteness(): ChatCompleteness {
  return { messageCount: 0, toolCount: 0, totalChars: 0 }
}

function addCompleteness(a: ChatCompleteness, b: ChatCompleteness): ChatCompleteness {
  return {
    messageCount: a.messageCount + b.messageCount,
    toolCount: a.toolCount + b.toolCount,
    totalChars: a.totalChars + b.totalChars
  }
}

function subCompleteness(a: ChatCompleteness, b: ChatCompleteness): ChatCompleteness {
  return {
    messageCount: a.messageCount - b.messageCount,
    toolCount: a.toolCount - b.toolCount,
    totalChars: a.totalChars - b.totalChars
  }
}

function sameCompleteness(a: ChatCompleteness, b: ChatCompleteness): boolean {
  return (
    a.messageCount === b.messageCount &&
    a.toolCount === b.toolCount &&
    a.totalChars === b.totalChars
  )
}

/** 逐行原始 JSON 折叠（把落盘的 item 行还原成对象再折叠） */
function foldRawLines(raws: readonly string[]): ChatCompleteness {
  const items: AcpPersistedChatItem[] = []
  for (const raw of raws) {
    const item = parseItemLine(raw)
    if (item) items.push(item)
  }
  return measureChatCompleteness(items)
}

function parseItemLine(raw: string): AcpPersistedChatItem | null {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as AcpPersistedChatItem
}

/** 解析若干行（跳过半行 / 损坏行 —— 读路径绝不因坏行抛错） */
function parseItemLines(raws: readonly string[]): AcpPersistedChatItem[] {
  const out: AcpPersistedChatItem[] = []
  for (const raw of raws) {
    const item = parseItemLine(raw)
    if (item) out.push(item)
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* 行扫描（一律按 0x0A 字节；禁用行分隔符正则）                                    */
/* -------------------------------------------------------------------------- */

interface RawLine {
  /** 该行在文件里的起始字节偏移 */
  offset: number
  raw: string
}

/**
 * 尾部倒读：从文件尾反向按 TAIL_CHUNK_BYTES 读，数到 `want + 1` 个 0x0A 即停
 * （最后一行以 0x0A 结尾，需要多一个换行才能切出第 `want` 行）。
 * 末尾无换行的半行（崩溃残留）会被忽略。
 *
 * @param minOffset 扫描下界（= meta 行之后，避免把 meta 行当成 item 行）
 */
function readTailLines(
  fd: number,
  size: number,
  minOffset: number,
  want: number
): { startOffset: number; lines: RawLine[] } {
  if (want <= 0 || size <= minOffset) return { startOffset: size, lines: [] }
  const chunks: { start: number; buf: Buffer }[] = []
  let minStart = size
  let pos = size
  let skippingTrailing = true
  let end = size
  let newlines = 0
  let startOffset = minOffset
  let found = false
  while (pos > minOffset && !found) {
    const len = Math.min(TAIL_CHUNK_BYTES, pos - minOffset)
    const start = pos - len
    const buf = Buffer.allocUnsafe(len)
    let bytesRead = 0
    try {
      bytesRead = readSync(fd, buf, 0, len, start)
    } catch {
      break
    }
    if (bytesRead <= 0) break
    const chunk = buf.subarray(0, bytesRead)
    chunks.push({ start, buf: chunk })
    minStart = start
    pos = start
    let effectiveEnd = bytesRead
    if (skippingTrailing) {
      const lastNl = chunk.lastIndexOf(0x0a)
      if (lastNl < 0) {
        // 整块都是尾部半行 → 丢弃，继续向前找
        chunks.pop()
        minStart = start + bytesRead
        continue
      }
      skippingTrailing = false
      end = start + lastNl + 1
      effectiveEnd = lastNl + 1
    }
    for (let i = effectiveEnd - 1; i >= 0; i--) {
      if (chunk[i] !== 0x0a) continue
      newlines += 1
      if (newlines === want + 1) {
        startOffset = start + i + 1
        found = true
        break
      }
    }
  }
  if (!found) startOffset = minOffset
  if (chunks.length === 0) return { startOffset, lines: [] }
  const ordered = chunks.slice().reverse()
  const merged = Buffer.concat(ordered.map((c) => c.buf))
  const sliceStart = Math.max(0, startOffset - minStart)
  const sliceEnd = Math.max(sliceStart, end - minStart)
  const region = merged.subarray(sliceStart, sliceEnd)
  const lines: RawLine[] = []
  let cursor = 0
  while (cursor < region.length) {
    const nl = region.indexOf(0x0a, cursor)
    const lineEnd = nl < 0 ? region.length : nl
    if (lineEnd > cursor) {
      lines.push({
        offset: startOffset + cursor,
        raw: region.toString('utf8', cursor, lineEnd)
      })
    }
    if (nl < 0) break
    cursor = nl + 1
  }
  return { startOffset, lines }
}

/**
 * 全文件流式扫行（同步）：对每个完整行回调一次 `raw`（已按 0x0A 切好、UTF-8 解码）。
 * 返回完整行数（含无法解析的行）与最后一个完整行之后的偏移（`lastLineEnd`，用于截掉尾部半行）。
 * 回调返回 `false` 可提前结束。
 */
function scanItemLinesSync(
  fd: number,
  size: number,
  startOffset: number,
  onLine: (index: number, offset: number, raw: string) => boolean | void
): { lineCount: number; lastLineEnd: number } {
  let lineCount = 0
  let lastLineEnd = startOffset
  if (startOffset >= size) return { lineCount, lastLineEnd }
  let pos = startOffset
  let carry: Buffer | null = null
  let carryStart = startOffset
  while (pos < size) {
    const len = Math.min(BIG_SCAN_CHUNK_BYTES, size - pos)
    const buf = Buffer.allocUnsafe(len)
    let bytesRead = 0
    try {
      bytesRead = readSync(fd, buf, 0, len, pos)
    } catch {
      break
    }
    if (bytesRead <= 0) break
    const chunk = buf.subarray(0, bytesRead)
    let cursor = 0
    for (;;) {
      const nl = chunk.indexOf(0x0a, cursor)
      if (nl < 0) break
      const tail = chunk.subarray(cursor, nl)
      const offset = carry ? carryStart : pos + cursor
      const lineBuf = carry ? Buffer.concat([carry, tail]) : tail
      lineCount += 1
      lastLineEnd = pos + nl + 1
      const keepGoing = onLine(lineCount - 1, offset, lineBuf.toString('utf8'))
      carry = null
      cursor = nl + 1
      if (keepGoing === false) {
        return { lineCount, lastLineEnd }
      }
    }
    if (cursor < chunk.length) {
      const rest = chunk.subarray(cursor)
      if (carry) {
        carry = Buffer.concat([carry, rest])
        if (carry.length > MAX_SINGLE_LINE_BYTES) break
      } else {
        carry = Buffer.from(rest)
        carryStart = pos + cursor
      }
    }
    pos += bytesRead
  }
  return { lineCount, lastLineEnd }
}

/** 正向流式读 [from, to) 区间：只用 `indexOf(0x0A)` 计数，只缓冲/解码落在区间内的行 */
function readLineRange(
  fd: number,
  size: number,
  startOffset: number,
  from: number,
  to: number
): RawLine[] {
  const out: RawLine[] = []
  if (to <= from || startOffset >= size) return out
  let pos = startOffset
  let carry: Buffer | null = null
  let carryStart = startOffset
  let index = -1
  while (pos < size) {
    const len = Math.min(BIG_SCAN_CHUNK_BYTES, size - pos)
    const buf = Buffer.allocUnsafe(len)
    let bytesRead = 0
    try {
      bytesRead = readSync(fd, buf, 0, len, pos)
    } catch {
      break
    }
    if (bytesRead <= 0) break
    const chunk = buf.subarray(0, bytesRead)
    let cursor = 0
    for (;;) {
      const nl = chunk.indexOf(0x0a, cursor)
      if (nl < 0) break
      index += 1
      if (index >= from && index < to) {
        const tail = chunk.subarray(cursor, nl)
        const offset = carry ? carryStart : pos + cursor
        const lineBuf = carry ? Buffer.concat([carry, tail]) : tail
        out.push({ offset, raw: lineBuf.toString('utf8') })
      }
      carry = null
      cursor = nl + 1
      if (index >= to - 1) return out
    }
    if (cursor < chunk.length) {
      const rest = chunk.subarray(cursor)
      if (carry) {
        carry = Buffer.concat([carry, rest])
        if (carry.length > MAX_SINGLE_LINE_BYTES) break
      } else {
        carry = Buffer.from(rest)
        carryStart = pos + cursor
      }
    }
    pos += bytesRead
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* 写入：整写 / 追加 / 尾部改写                                                 */
/* -------------------------------------------------------------------------- */

/** 批量写 item 行（攒到 1MB 再落一次 writeSync，避免 1 万次小 syscall） */
function writeItemLines(fd: number, startPos: number, lines: readonly ItemLine[]): number {
  const FLUSH_BYTES = 1 << 20
  let pos = startPos
  let batch: string[] = []
  let batchBytes = 0
  const flush = (): void => {
    if (batch.length === 0) return
    const payload = batch.join('')
    const written = writeSync(fd, payload, pos, 'utf8')
    if (written !== batchBytes) {
      throw new Error(`[chatStore] short write: ${written}/${batchBytes}`)
    }
    pos += written
    batch = []
    batchBytes = 0
  }
  for (const line of lines) {
    batch.push(line.json, '\n')
    batchBytes += line.bytes
    if (batchBytes >= FLUSH_BYTES) flush()
  }
  flush()
  return pos - startPos
}

function writeMetaAt(fd: number, line: Buffer): void {
  const written = writeSync(fd, line, 0, line.length, 0)
  if (written !== line.length) {
    throw new Error(`[chatStore] short meta write: ${written}/${line.length}`)
  }
}

interface FullWriteResult {
  size: number
  width: number
  meta: ChatMeta
}

/**
 * 整写一个 JSONL 文件（Meta B2 / 新建 / 迁移共用）。
 * 内容 = 定宽 meta 行 + 原样保留的 head 行 + 窗口 items 行。
 */
function writeJsonlFull(
  destPath: string,
  base: MetaBase,
  updatedAt: number,
  headLines: readonly ItemLine[],
  headCompleteness: ChatCompleteness,
  windowItems: readonly AcpPersistedChatItem[],
  currentWidth: number
): FullWriteResult {
  const windowLines = windowItems.map(toItemLine)
  const completeness = addCompleteness(
    headCompleteness,
    measureChatCompleteness(windowItems)
  )
  let itemsBytes = 0
  for (const line of headLines) itemsBytes += line.bytes
  for (const line of windowLines) itemsBytes += line.bytes
  const itemCount = headLines.length + windowLines.length

  let width = 0
  let metaLine: Buffer | null = null
  let size = 0
  let meta: ChatMeta | null = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidateSize = width > 0 ? width + itemsBytes : 0
    const draft: ChatMeta = {
      ...metaFromBase(base, updatedAt),
      itemCount,
      sizeAtMeta: candidateSize,
      completeness
    }
    const json = JSON.stringify(draft)
    const jsonBytes = Buffer.byteLength(json, 'utf8')
    if (width > 0 && jsonBytes <= width - 1) {
      const line = serializeMetaLine(draft, width)
      if (line) {
        metaLine = line
        size = candidateSize
        meta = draft
        break
      }
    }
    width = pickMetaWidth(jsonBytes, width > 0 ? width : currentWidth)
  }
  if (!metaLine || !meta) throw new Error('[chatStore] meta line too wide to serialize')

  const fd = openSync(destPath, 'w')
  try {
    const writtenMeta = writeSync(fd, metaLine, 0, metaLine.length, 0)
    if (writtenMeta !== metaLine.length) {
      throw new Error(`[chatStore] short meta write: ${writtenMeta}/${metaLine.length}`)
    }
    let pos = width
    pos += writeItemLines(fd, pos, headLines)
    pos += writeItemLines(fd, pos, windowLines)
    if (pos !== size) {
      throw new Error(`[chatStore] size mismatch after full write: ${pos}/${size}`)
    }
    const st = fstatSync(fd)
    if (st.size !== size) {
      throw new Error(`[chatStore] fstat size mismatch: ${st.size}/${size}`)
    }
  } finally {
    closeSync(fd)
  }
  return { size, width, meta }
}

/** 校验 JSONL 文件（迁移/整写发布前后的双重校验用）：meta + 行数 + 末行可解析 + sizeAtMeta */
function verifyJsonlFile(filePath: string, expectItems: number): boolean {
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return false
  }
  try {
    const st = fstatSync(fd)
    const { meta, lineEnd } = readMetaFromFd(fd, st.size)
    if (!meta || lineEnd <= 0) return false
    if (meta.itemCount !== expectItems) return false
    if (meta.sizeAtMeta !== st.size) return false
    let count = 0
    let lastRaw = ''
    const scan = scanItemLinesSync(fd, st.size, lineEnd, (_idx, _offset, raw) => {
      count += 1
      lastRaw = raw
    })
    if (count !== expectItems) return false
    if (scan.lastLineEnd !== st.size) return false
    if (count > 0 && !parseItemLine(lastRaw)) return false
    return true
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

/**
 * 写前修复：把「实际内容」重新对齐到 meta 水位。
 * 统计合法 item 行数、折叠 completeness、截掉尾部半行（崩溃残留）。
 * 只在异常路径执行（`size !== meta.sizeAtMeta`），正常路径零成本。
 */
interface RepairResult {
  itemCount: number
  completeness: ChatCompleteness
  size: number
}

function repairJsonl(fd: number, size: number, lineEnd: number): RepairResult {
  let itemCount = 0
  let completeness = zeroCompleteness()
  const scan = scanItemLinesSync(fd, size, lineEnd, (_idx, _offset, raw) => {
    const item = parseItemLine(raw)
    if (!item) return
    itemCount += 1
    completeness = addCompleteness(completeness, measureChatCompleteness([item]))
  })
  const sizeNow = scan.lastLineEnd
  if (sizeNow < size) {
    try {
      ftruncateSync(fd, sizeNow)
    } catch {
      // 截不掉也不影响读取（读路径会跳过坏行）
    }
  }
  return { itemCount, completeness, size: sizeNow }
}

function legacyJsonWrite(
  paths: ChatPaths,
  payload: {
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    usage?: AcpUsageState
    metrics?: AcpSessionMetrics
  },
  items: AcpPersistedChatItem[]
): void {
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
  writeFileSync(paths.legacyTmp, JSON.stringify(record), 'utf-8')
  renameSync(paths.legacyTmp, paths.legacyJson)
}

function saveWithLazyMigration(
  payload: Parameters<typeof saveChatItems>[0],
  paths: ChatPaths,
  windowItems: AcpPersistedChatItem[],
  headCount: number
): boolean {
  // 头部（更早的历史）在渲染进程里从未被修改过，直接沿用磁盘上的旧值（与旧实现逐字一致的语义）
  const legacy = readChatFile(paths.legacyJson)
  const head = (legacy?.items ?? []).slice(0, headCount)
  const items = head.length > 0 ? [...head, ...windowItems] : windowItems
  const now = Date.now()
  const base: MetaBase = {
    ...baseFromPayload(payload),
    createdAt: legacy?.updatedAt ?? now
  }
  try {
    const res = writeJsonlFull(paths.jsonlTmp, base, now, [], zeroCompleteness(), items, 0)
    if (!verifyJsonlFile(paths.jsonlTmp, items.length)) {
      rmSync(paths.jsonlTmp, { force: true })
      return false
    }
    renameSync(paths.jsonlTmp, paths.jsonl)
    // 发布后再校验一次，通过才允许删旧文件（硬不变量 I4）
    if (!verifyJsonlFile(paths.jsonl, res.meta.itemCount)) return false
    dropLegacyFile(paths.legacyJson)
    invalidateChatIndex(payload.sessionId)
    return true
  } catch (err) {
    try {
      rmSync(paths.jsonlTmp, { force: true })
    } catch {
      // ignore
    }
    console.error('[chatStore] lazy migration failed, legacy file kept:', err)
    return false
  }
}

/** 删旧 `.json`（`MIR_CHATS_KEEP_LEGACY=1` 时保留，作为降级逃生阀） */
function dropLegacyFile(legacyJson: string): void {
  if (process.env.MIR_CHATS_KEEP_LEGACY === '1') return
  try {
    rmSync(legacyJson, { force: true })
  } catch {
    // ignore
  }
}

const warnedForeign = new Set<string>()

function warnForeignWriter(sessionId: string): void {
  if (warnedForeign.has(sessionId)) return
  warnedForeign.add(sessionId)
  if (warnedForeign.size > 256) warnedForeign.clear()
  console.warn(`[chatStore] skip save, another MIR instance is writing session ${sessionId}`)
}

/* -------------------------------------------------------------------------- */
/* 写路径钩子（供全文索引等旁路订阅，默认 no-op；不引入任何新依赖）               */
/* -------------------------------------------------------------------------- */

export interface ChatStoreHooks {
  /** 落盘成功（或跳过写入）之后调用；旁路只应做去抖排队，不要同步做重活 */
  onSaved?: (sessionId: string) => void
  /** 会话记录被删除之后调用 */
  onDeleted?: (sessionId: string) => void
}

let chatStoreHooks: ChatStoreHooks = {}

export function setChatStoreHooks(hooks: ChatStoreHooks): void {
  chatStoreHooks = { ...hooks }
}

function notifyChatStoreSaved(sessionId: string): void {
  try {
    chatStoreHooks.onSaved?.(sessionId)
  } catch {
    // 旁路异常不影响主流程
  }
}

function notifyChatStoreDeleted(sessionId: string): void {
  try {
    chatStoreHooks.onDeleted?.(sessionId)
  } catch {
    // 旁路异常不影响主流程
  }
}

/**
 * 保存一个会话快照。
 *
 * `preserveHeadCount`：渲染进程只把快照的尾部窗口读进了内存（避免 8900+ 条全量常驻），
 * 因此落盘时必须把旧文件头部这么多条原样保留下来，最终内容 = `disk[0..min(H,T)) ++ items`；0/未传
 * 表示 `items` 已包含完整历史（整份覆盖语义）。
 */
export function saveChatItems(payload: {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  items: AcpPersistedChatItem[]
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
  preserveHeadCount?: number
}): void {
  saveChatItemsInternal(payload)
  // 写路径钩子：全文索引等旁路在这里排队（去抖 + 异步），不阻塞本次保存
  notifyChatStoreSaved(payload.sessionId)
}

function saveChatItemsInternal(payload: {
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  cwd?: string
  items: AcpPersistedChatItem[]
  usage?: AcpUsageState
  metrics?: AcpSessionMetrics
  preserveHeadCount?: number
}): void {
  const paths = chatPaths(payload.sessionId)
  if (!paths) return
  // 去掉正在流式中的标记，落盘为稳定态
  const windowItems = payload.items.map((item) =>
    item.streaming ? { ...item, streaming: false } : item
  )
  const headCount = Math.max(0, Math.floor(payload.preserveHeadCount ?? 0))
  const base = baseFromPayload(payload)
  const now = Date.now()
  const hasJsonl = existsSync(paths.jsonl)
  const hasLegacy = existsSync(paths.legacyJson)

  // 只有旧格式 → 写路径惰性迁移（迁移失败则退回旧格式落盘，保证本次保存不丢数据）
  if (!hasJsonl && hasLegacy) {
    if (saveWithLazyMigration(payload, paths, windowItems, headCount)) return
    const legacy = readChatFile(paths.legacyJson)
    const head = (legacy?.items ?? []).slice(0, headCount)
    legacyJsonWrite(paths, payload, head.length > 0 ? [...head, ...windowItems] : windowItems)
    invalidateChatIndex(payload.sessionId)
    return
  }

  // 全新文件：磁盘上没有任何 head，直接整写
  if (!hasJsonl) {
    writeJsonlFull(paths.jsonlTmp, base, now, [], zeroCompleteness(), windowItems, 0)
    if (verifyJsonlFile(paths.jsonlTmp, windowItems.length)) {
      renameSync(paths.jsonlTmp, paths.jsonl)
    } else {
      rmSync(paths.jsonlTmp, { force: true })
      throw new Error(`[chatStore] verify failed for new file ${payload.sessionId}`)
    }
    invalidateChatIndex(payload.sessionId)
    return
  }

  let fd: number
  try {
    fd = openSync(paths.jsonl, 'r+')
  } catch (err) {
    console.error('[chatStore] open failed, skip save:', err)
    return
  }
  let closed = false
  const closeFd = (): void => {
    if (closed) return
    closed = true
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }

  try {
    const st = fstatSync(fd)
    if (st.size === 0) {
      closeFd()
      writeJsonlFull(paths.jsonlTmp, base, now, [], zeroCompleteness(), windowItems, 0)
      renameSync(paths.jsonlTmp, paths.jsonl)
      invalidateChatIndex(payload.sessionId)
      return
    }
    let { meta, lineEnd } = readMetaFromFd(fd, st.size)
    if (lineEnd <= 0 || !meta) {
      // 首行都切不出 / meta 损坏 → 整写重建（旧 item 行已不可信）
      closeFd()
      writeJsonlFull(paths.jsonlTmp, base, now, [], zeroCompleteness(), windowItems, 0)
      renameSync(paths.jsonlTmp, paths.jsonl)
      invalidateChatIndex(payload.sessionId)
      return
    }
    let size = st.size

    // 跨实例并发防护：别人是活跃写者 → 本次保存直接跳过（渲染进程下次 flush 会重发）
    let preempted = false
    if (meta.instanceId && meta.instanceId !== INSTANCE_ID) {
      const age = now - (meta.updatedAt ?? 0)
      if (age < FOREIGN_WRITER_ACTIVE_MS) {
        warnForeignWriter(payload.sessionId)
        closeFd()
        return
      }
      preempted = true
    }

    // 水位漂移（崩溃残留 / 手动改动）→ 写前修复
    if (size !== meta.sizeAtMeta) {
      const repaired = repairJsonl(fd, size, lineEnd)
      size = repaired.size
      meta = {
        ...meta,
        itemCount: repaired.itemCount,
        completeness: repaired.completeness,
        sizeAtMeta: size
      }
    }

    const T = meta.itemCount
    const keepEnd = headCount === 0 ? 0 : Math.min(headCount, T)

    // 整写路径（H=0 的整份覆盖语义 / 抢占别的僵死写者）
    if (headCount === 0 || preempted) {
      const headRaw = keepEnd > 0 ? readLineRange(fd, size, lineEnd, 0, keepEnd) : []
      const headLines: ItemLine[] = headRaw.map((l) => ({
        json: l.raw,
        bytes: Buffer.byteLength(l.raw, 'utf8') + 1
      }))
      const headCompleteness = foldRawLines(headRaw.map((l) => l.raw))
      closeFd()
      const res = writeJsonlFull(
        paths.jsonlTmp,
        base,
        now,
        headLines,
        headCompleteness,
        windowItems,
        lineEnd
      )
      if (!verifyJsonlFile(paths.jsonlTmp, headLines.length + windowItems.length)) {
        rmSync(paths.jsonlTmp, { force: true })
        throw new Error(`[chatStore] verify failed for rewrite ${payload.sessionId}`)
      }
      renameSync(paths.jsonlTmp, paths.jsonl)
      const after = statSync(paths.jsonl)
      if (after.size !== res.size) {
        throw new Error(`[chatStore] size mismatch after rename: ${after.size}/${res.size}`)
      }
      invalidateChatIndex(payload.sessionId)
      return
    }

    // 读 [keepEnd, T) 尾部用于去重比较（通常 ≤500 行 / ~3MB）
    const seg: RawLine[] =
      keepEnd < T ? readTailLines(fd, size, lineEnd, T - keepEnd).lines : []
    let j = 0
    const lim = Math.min(seg.length, windowItems.length)
    while (j < lim && sameItem(seg[j].raw, windowItems[j])) j += 1
    const segmentEnd = j < seg.length ? seg[j].offset : size
    const removeBytes = size - segmentEnd
    const appendItems = windowItems.slice(j)
    const appendLines = appendItems.map(toItemLine)
    let appendBytes = 0
    for (const line of appendLines) appendBytes += line.bytes

    const baseOffset = removeBytes === 0 ? size : segmentEnd
    const newSize = baseOffset + appendBytes
    const dropped = seg.slice(j)
    const nextCompleteness = addCompleteness(
      subCompleteness(meta.completeness, foldRawLines(dropped.map((l) => l.raw))),
      measureChatCompleteness(appendItems)
    )
    const nextMeta = applyBaseToMeta(
      {
        ...meta,
        itemCount: keepEnd + windowItems.length,
        sizeAtMeta: newSize,
        completeness: nextCompleteness,
        instanceId: INSTANCE_ID,
        instancePid: INSTANCE_PID
      },
      base,
      now
    )
    const metaLine = serializeMetaLine(nextMeta, lineEnd)
    if (!metaLine) {
      // meta 变宽（title/usage 变长）→ 只能整写（换更宽的首行）
      const headRaw = keepEnd > 0 ? readLineRange(fd, size, lineEnd, 0, keepEnd) : []
      const headLines: ItemLine[] = headRaw.map((l) => ({
        json: l.raw,
        bytes: Buffer.byteLength(l.raw, 'utf8') + 1
      }))
      const headCompleteness = foldRawLines(headRaw.map((l) => l.raw))
      closeFd()
      const res = writeJsonlFull(
        paths.jsonlTmp,
        base,
        now,
        headLines,
        headCompleteness,
        windowItems,
        lineEnd
      )
      if (!verifyJsonlFile(paths.jsonlTmp, headLines.length + windowItems.length)) {
        rmSync(paths.jsonlTmp, { force: true })
        throw new Error(`[chatStore] verify failed for widen rewrite ${payload.sessionId}`)
      }
      renameSync(paths.jsonlTmp, paths.jsonl)
      const after = statSync(paths.jsonl)
      if (after.size !== res.size) {
        throw new Error(`[chatStore] size mismatch after widen rename: ${after.size}/${res.size}`)
      }
      invalidateChatIndex(payload.sessionId)
      return
    }

    if (removeBytes === 0) {
      // ---- Mode A：纯追加（先 item 行、后 meta）----
      if (appendLines.length > 0) writeItemLines(fd, size, appendLines)
      writeMetaAt(fd, metaLine)
      const st2 = fstatSync(fd)
      if (st2.size !== newSize) {
        throw new Error(`[chatStore] append size mismatch: ${st2.size}/${newSize}`)
      }
      closeFd()
      invalidateChatIndex(payload.sessionId)
      return
    }

    // ---- Mode B1：copyFile 克隆 + ftruncate + append + pwrite meta + rename（原子发布）----
    const tmp = paths.jsonlTmp
    copyFileSync(paths.jsonl, tmp)
    closeFd()
    let tfd: number
    try {
      tfd = openSync(tmp, 'r+')
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
    try {
      ftruncateSync(tfd, segmentEnd)
      if (appendLines.length > 0) writeItemLines(tfd, segmentEnd, appendLines)
      writeMetaAt(tfd, metaLine)
      const stT = fstatSync(tfd)
      if (stT.size !== newSize) {
        throw new Error(`[chatStore] tail-rewrite size mismatch: ${stT.size}/${newSize}`)
      }
    } catch (err) {
      try {
        closeSync(tfd)
      } catch {
        // ignore
      }
      rmSync(tmp, { force: true })
      throw err
    }
    closeSync(tfd)
    renameSync(tmp, paths.jsonl)
    invalidateChatIndex(payload.sessionId)
  } finally {
    closeFd()
  }
}

/** 判断磁盘上的 item 行与内存里的 item 是否同一条（先比原始字符串，不等再 deepEqual 容忍键序差异） */
function sameItem(raw: string, item: AcpPersistedChatItem): boolean {
  const json = JSON.stringify(item)
  if (raw === json) return true
  const parsed = parseItemLine(raw)
  if (!parsed) return false
  return isDeepStrictEqual(parsed, item)
}

/* -------------------------------------------------------------------------- */
/* 读取（旧格式 .json 永久兼容）                                                */
/* -------------------------------------------------------------------------- */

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

function recordFromMeta(
  meta: ChatMeta,
  sessionId: string,
  items: AcpPersistedChatItem[]
): PersistedChatFile {
  return {
    sessionId: meta.sessionId || sessionId,
    agentId: typeof meta.agentId === 'string' ? meta.agentId : '',
    agentName: typeof meta.agentName === 'string' ? meta.agentName : '',
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
    updatedAt: meta.updatedAt,
    items,
    ...(meta.usage ? { usage: meta.usage } : {}),
    ...(meta.metrics ? { metrics: meta.metrics } : {})
  }
}

export function loadChatItems(sessionId: string): PersistedChatFile | null {
  const paths = chatPaths(sessionId)
  if (!paths) return null
  if (existsSync(paths.jsonl)) {
    const record = loadJsonlFull(sessionId, paths.jsonl)
    if (record !== undefined) return record
  }
  return readChatFile(paths.legacyJson)
}

/** 全量读一个 JSONL 文件（按 0x0A 切行 + 逐行解析 + completeness 自愈）；不可用返回 undefined */
function loadJsonlFull(sessionId: string, jsonlPath: string): PersistedChatFile | undefined {
  let raw: Buffer
  try {
    raw = readFileSync(jsonlPath)
  } catch {
    return undefined
  }
  if (raw.length === 0) return undefined
  const nl = raw.indexOf(0x0a)
  if (nl < 0) return undefined
  const meta = parseMetaLine(raw, nl)
  if (!meta) return undefined
  const lineEnd = nl + 1
  const items: AcpPersistedChatItem[] = []
  let pos = lineEnd
  while (pos < raw.length) {
    const next = raw.indexOf(0x0a, pos)
    const end = next < 0 ? raw.length : next
    if (end > pos) {
      const item = parseItemLine(raw.toString('utf8', pos, end))
      if (item) items.push(item)
    }
    if (next < 0) break
    pos = next + 1
  }
  // completeness / itemCount 自愈（稳态文件才修：水位不一致留给写路径 repair）
  const fold = measureChatCompleteness(items)
  if (
    raw.length === meta.sizeAtMeta &&
    (meta.itemCount !== items.length || !sameCompleteness(meta.completeness, fold))
  ) {
    const fixed: ChatMeta = { ...meta, itemCount: items.length, completeness: fold }
    const line = serializeMetaLine(fixed, lineEnd)
    if (line) {
      try {
        const fd = openSync(jsonlPath, 'r+')
        try {
          writeMetaAt(fd, line)
        } finally {
          closeSync(fd)
        }
        meta.itemCount = items.length
        meta.completeness = fold
      } catch {
        // 只读 / 权限不足：忽略（下次写路径再修）
      }
    }
  }
  return recordFromMeta(meta, sessionId, items)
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
 * 同时也把整份快照的完整性度量一并返回（JSONL 下是 O(1) 取 meta，不再整文件折一遍）。
 *
 * - `tail`: 取最后 N 条（尾部倒读，只读尾部字节）；
 * - `from` / `to`: 取 [from, to) 区间（用于「加载更早消息」，单趟正向流式扫描）。
 */
export function loadChatItemsWindow(
  sessionId: string,
  options?: { tail?: number; from?: number; to?: number }
): ChatItemsWindowResult | null {
  const paths = chatPaths(sessionId)
  if (!paths) return null
  if (existsSync(paths.jsonl)) {
    const result = loadJsonlWindow(sessionId, paths.jsonl, options)
    if (result !== undefined) return result
  }
  const record = readChatFile(paths.legacyJson)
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

/** 读 JSONL 的窗口；不可用（损坏 / 打不开）返回 undefined → 调用方回退旧格式 */
function loadJsonlWindow(
  sessionId: string,
  jsonlPath: string,
  options?: { tail?: number; from?: number; to?: number }
): ChatItemsWindowResult | undefined {
  let fd: number
  try {
    fd = openSync(jsonlPath, 'r+')
  } catch {
    try {
      fd = openSync(jsonlPath, 'r')
    } catch {
      return undefined
    }
  }
  try {
    const st = fstatSync(fd)
    if (st.size === 0) return undefined
    const head = readMetaFromFd(fd, st.size)
    const lineEnd = head.lineEnd
    if (lineEnd <= 0) return undefined
    let meta = head.meta
    if (!meta) return undefined
    let size = st.size

    if (size !== meta.sizeAtMeta) {
      // 水位漂移 → 读前修复（自愈：写回修正后的 meta）
      const repaired = repairJsonl(fd, size, lineEnd)
      size = repaired.size
      const fixed: ChatMeta = {
        ...meta,
        itemCount: repaired.itemCount,
        completeness: repaired.completeness,
        sizeAtMeta: size
      }
      const line = serializeMetaLine(fixed, lineEnd)
      if (line) {
        try {
          writeMetaAt(fd, line)
        } catch {
          // 只读：忽略
        }
      }
      meta = fixed
    }

    const total = meta.itemCount
    const tail = options?.tail
    let from: number
    let to: number
    const isTail = typeof tail === 'number' && Number.isFinite(tail)
    if (isTail) {
      from = Math.max(0, total - Math.max(0, Math.floor(tail as number)))
      to = total
    } else {
      from = clampIndex(options?.from ?? 0, total)
      to = clampIndex(options?.to ?? total, total)
      if (to < from) to = from
    }

    let items: AcpPersistedChatItem[]
    if (isTail) {
      const { lines } = readTailLines(fd, size, lineEnd, to - from)
      items = parseItemLines(lines.map((l) => l.raw))
      from = Math.max(0, total - items.length)
      to = total
    } else {
      const lines = readLineRange(fd, size, lineEnd, from, to)
      items = parseItemLines(lines.map((l) => l.raw))
    }
    return {
      ...recordFromMeta(meta, sessionId, items),
      total,
      from,
      items,
      completeness: meta.completeness
    }
  } catch {
    return undefined
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

/** hasNonEmptyChatSnapshot 头部探测读取的字节数（旧格式：items 字段紧跟 updatedAt，正常远小于此值） */
const SNAPSHOT_HEAD_BYTES = 8 * 1024

/** 字节是否为 JSON 空白（用于「meta 行之后还有没有内容」的判定） */
function isWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

/** 判断一个 JSONL 缓冲区（可能只是头部）里是否存在非空快照 */
function jsonlHasContent(buf: Buffer, fileSize: number): boolean {
  const nl = buf.indexOf(0x0a)
  if (nl < 0) return false
  const meta = parseMetaLine(buf, nl)
  if (!meta) return false
  // 优先看「meta 行之后有没有非空白字节」（meta 因崩溃偏旧也不会误判空）
  for (let i = nl + 1; i < buf.length; i += 1) {
    if (!isWhitespaceByte(buf[i])) return true
  }
  if (buf.length < fileSize) {
    // 头部只读到 meta 行 + 空白，但文件还有更多内容 → 保守认为非空
    return meta.itemCount > 0 || fileSize > nl + 1
  }
  return meta.itemCount > 0
}

/**
 * 轻量判断指定会话是否存在非空本地聊天快照
 * （`<userData>/acp-chats/<sessionId>.jsonl`，旧格式 `.json` 仍兼容）。
 *
 * 这个判定只用来决定能否走 `session/resume` 快路径，两个方向判错都能自动降级
 * （多判 true → resume 失败回落 loadSession；少判 false → 直接走 loadSession）。
 */
export async function hasNonEmptyChatSnapshot(sessionId: string): Promise<boolean> {
  const paths = chatPaths(sessionId)
  if (!paths) return false
  if (existsSync(paths.jsonl)) {
    const verdict = await jsonlSnapshotHasContent(paths.jsonl)
    if (verdict !== null) return verdict
    // 新格式不可判（首行超宽等异常）→ 继续看旧格式
  }
  return legacySnapshotHasContent(paths.legacyJson)
}

/** 返回 null 表示「没法判（异常）」，调用方回退旧格式 */
async function jsonlSnapshotHasContent(jsonlPath: string): Promise<boolean | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(jsonlPath, 'r')
  } catch {
    return null
  }
  try {
    const { size } = await handle.stat()
    if (!size) return false
    const head = Buffer.allocUnsafe(Math.min(SNAPSHOT_HEAD_BYTES, size))
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    if (bytesRead < 8) return false
    const slice = head.subarray(0, bytesRead)
    if (slice.indexOf(0x0a) >= 0) return jsonlHasContent(slice, size)
    // 首行 meta 宽度 > 8KB（异常）→ 读足够字节（整文件）再判，保持保守
    const raw = await readFile(jsonlPath)
    return jsonlHasContent(raw, raw.length)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function legacySnapshotHasContent(filePath: string): Promise<boolean> {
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
  const paths = chatPaths(sessionId)
  if (!paths) return
  for (const p of [paths.jsonl, paths.legacyJson, paths.jsonlTmp, paths.legacyTmp]) {
    if (!existsSync(p)) continue
    try {
      rmSync(p, { force: true })
    } catch {
      // ignore
    }
  }
  invalidateChatIndex(sessionId)
  notifyChatStoreDeleted(sessionId)
}

/* -------------------------------------------------------------------------- */
/* 存量迁移（旧 .json → 新 .jsonl）                                             */
/* -------------------------------------------------------------------------- */

export interface ChatMigrationReport {
  /** 本次扫描到的旧格式候选文件数 */
  scanned: number
  /** 成功迁移（含幂等收尾）的文件数 */
  migrated: number
  /** 跳过（热文件 / 超限 / 无可迁移内容）的文件数 */
  skipped: number
  /** 失败（保留旧文件，下次重试）的文件数 */
  failed: number
  /** 本次迁移处理掉的旧文件字节数 */
  bytes: number
}

export interface ChatMigrationOptions {
  /** 单次调用最多迁移多少个文件（默认 8，节流用） */
  limitFiles?: number
  /** 单文件字节上限（默认 96MB，超限跳过并记日志） */
  maxBytes?: number
  /** 距离上次修改小于该毫秒数的文件跳过（默认 120_000，避免撞正在进行中的写入） */
  hotWindowMs?: number
  /** 时间预算（默认 1500ms，超时即结束本轮，留给下一轮） */
  budgetMs?: number
}

interface MigrateOutcome {
  ok: boolean
  /** 是否真的搬了数据（false = 幂等收尾 / 无需迁移） */
  migrated: boolean
  bytes: number
}

/** 读一个 JSONL 文件的 meta（只读首行；读不到返回 null） */
function readJsonlMetaSync(jsonlPath: string): ChatMeta | null {
  let fd: number
  try {
    fd = openSync(jsonlPath, 'r')
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    const { meta } = readMetaFromFd(fd, st.size)
    return meta
  } catch {
    return null
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

/**
 * 旧 `.json` 是否比新 `.jsonl` 更新（降级期间旧版本又写过新内容的场景）。
 * 判据：`updatedAt` 更新，**或** items 条数更多。
 * 读不了 / 解析不了旧文件时返回 false（按幂等收尾处理，与旧行为一致）。
 */
function legacyLooksNewer(legacyJson: string, meta: ChatMeta): boolean {
  let legacy: PersistedChatFile
  try {
    legacy = JSON.parse(readFileSync(legacyJson, 'utf-8')) as PersistedChatFile
  } catch {
    return false
  }
  if (!legacy || !Array.isArray(legacy.items)) return false
  const legacyUpdatedAt = typeof legacy.updatedAt === 'number' ? legacy.updatedAt : 0
  if (legacyUpdatedAt > meta.updatedAt) return true
  return legacy.items.length > meta.itemCount
}

/** 单文件迁移核心（同步）。幂等：可重复调用，可处理「rename 后、删旧前」的中断残留 */
function migrateOneSync(sessionId: string): MigrateOutcome {
  const paths = chatPaths(sessionId)
  if (!paths) return { ok: false, migrated: false, bytes: 0 }
  if (!existsSync(paths.legacyJson)) return { ok: true, migrated: false, bytes: 0 }
  const before = (() => {
    try {
      return statSync(paths.legacyJson).size
    } catch {
      return 0
    }
  })()

  // 情况 1：新文件已存在（上次崩在「发布后、删除前」）
  // 但若旧 `.json` 比 `.jsonl` 更新（降级期间旧版本写过新内容），绝不做幂等收尾 —— 否则
  // `rmSync` 旧 `.json` 会把新写的对话全部丢掉；改为走下面的正式迁移（以旧 `.json` 为准覆盖）
  let keepJsonlUntilRename = false
  if (existsSync(paths.jsonl)) {
    const meta = readJsonlMetaSync(paths.jsonl)
    let sizeOk = false
    try {
      sizeOk = Boolean(meta) && statSync(paths.jsonl).size === (meta?.sizeAtMeta ?? -1)
    } catch {
      sizeOk = false
    }
    if (meta && meta.itemCount > 0 && sizeOk) {
      if (!legacyLooksNewer(paths.legacyJson, meta)) {
        dropLegacyFile(paths.legacyJson)
        return { ok: true, migrated: false, bytes: before }
      }
      // 旧 `.json` 更新/更多条 → 不删旧，也不先删 `.jsonl`（保留到 rename 原子覆盖）
      keepJsonlUntilRename = true
    }
    if (!keepJsonlUntilRename) {
      // 新文件坏了 → 删掉它，走下面的正式迁移（旧文件仍在，数据不丢）
      try {
        rmSync(paths.jsonl, { force: true })
      } catch {
        return { ok: false, migrated: false, bytes: 0 }
      }
    }
  }

  // 情况 2：正式迁移
  let legacy: PersistedChatFile
  try {
    legacy = JSON.parse(readFileSync(paths.legacyJson, 'utf-8')) as PersistedChatFile
  } catch {
    return { ok: false, migrated: false, bytes: 0 }
  }
  if (!legacy || !Array.isArray(legacy.items)) return { ok: false, migrated: false, bytes: 0 }
  const items = legacy.items.map((item) =>
    item && item.streaming ? { ...item, streaming: false } : item
  )
  const now = Date.now()
  const updatedAt = typeof legacy.updatedAt === 'number' ? legacy.updatedAt : now
  const base: MetaBase = {
    sessionId,
    agentId: typeof legacy.agentId === 'string' ? legacy.agentId : '',
    agentName: typeof legacy.agentName === 'string' ? legacy.agentName : '',
    ...(legacy.title !== undefined ? { title: legacy.title } : {}),
    ...(legacy.cwd !== undefined ? { cwd: legacy.cwd } : {}),
    createdAt: updatedAt,
    ...(legacy.usage ? { usage: legacy.usage } : {}),
    ...(legacy.metrics ? { metrics: legacy.metrics } : {})
  }
  try {
    writeJsonlFull(paths.jsonlTmp, base, updatedAt, [], zeroCompleteness(), items, 0)
    // ★ 校验：行数 / 末行 / meta / sizeAtMeta 全通过才允许发布
    if (!verifyJsonlFile(paths.jsonlTmp, items.length)) {
      rmSync(paths.jsonlTmp, { force: true })
      return { ok: false, migrated: false, bytes: 0 }
    }
    renameSync(paths.jsonlTmp, paths.jsonl)
    // ★ 发布后再校验一次（通过才删旧文件；否则旧文件保留）
    if (!verifyJsonlFile(paths.jsonl, items.length)) {
      return { ok: false, migrated: false, bytes: 0 }
    }
    dropLegacyFile(paths.legacyJson)
    invalidateChatIndex(sessionId)
    return { ok: true, migrated: true, bytes: before }
  } catch (err) {
    try {
      rmSync(paths.jsonlTmp, { force: true })
    } catch {
      // ignore
    }
    console.error('[chatStore] migration failed, legacy file kept:', err)
    return { ok: false, migrated: false, bytes: 0 }
  }
}

/** 同步单文件迁移（写路径兜底 / 自测入口）；成功返回 true */
export function migrateLegacyChatFile(sessionId: string): boolean {
  return migrateOneSync(sessionId).ok
}

/**
 * 后台空闲批量迁移：按文件大小升序（先搬 p50 290KB 的小文件，68MB 主会话放最后），
 * 节流（limitFiles / budgetMs）、跳过热文件（hotWindowMs）。单文件迁移是同步的，
 * 文件之间 `await setImmediate` 让路给渲染进程与 IPC。
 */
export async function migrateLegacyChatFiles(
  opts: ChatMigrationOptions = {}
): Promise<ChatMigrationReport> {
  const limitFiles = Math.max(1, Math.floor(opts.limitFiles ?? 8))
  const maxBytes = opts.maxBytes ?? MIGRATION_MAX_BYTES
  const hotWindowMs = opts.hotWindowMs ?? MIGRATION_HOT_WINDOW_MS
  const budgetMs = opts.budgetMs ?? MIGRATION_ROUND_BUDGET_MS
  const report: ChatMigrationReport = {
    scanned: 0,
    migrated: 0,
    skipped: 0,
    failed: 0,
    bytes: 0
  }
  let dir: string
  try {
    dir = getChatsDir()
  } catch {
    return report
  }
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return report
  }
  const candidates: { sessionId: string; size: number; mtimeMs: number }[] = []
  for (const file of entries) {
    // `.jsonl` 不以 `.json` 结尾（'.jsonl'.endsWith('.json') === false），天然不误捡
    if (!file.endsWith('.json')) continue
    const sessionId = file.slice(0, -5)
    if (!sessionId || !SAFE_ID_RE.test(sessionId)) continue
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(join(dir, file))
    } catch {
      continue
    }
    if (!info.isFile()) continue
    candidates.push({ sessionId, size: info.size, mtimeMs: info.mtimeMs })
  }
  report.scanned = candidates.length
  if (candidates.length === 0) return report
  // 升序：体积收益最快的是小文件，最重的 IO（大文件）放最后
  candidates.sort((a, b) => a.size - b.size)
  const startedAt = Date.now()
  let handled = 0
  for (const candidate of candidates) {
    if (handled >= limitFiles) break
    if (Date.now() - startedAt > budgetMs) break
    if (candidate.size > maxBytes) {
      report.skipped += 1
      handled += 1
      console.warn(
        `[chatStore] skip migration (too large: ${candidate.size}B) session ${candidate.sessionId}`
      )
      continue
    }
    if (Date.now() - candidate.mtimeMs < hotWindowMs) {
      // 最近还在写（可能在渲染进程去抖窗口里）→ 留给下一轮
      report.skipped += 1
      handled += 1
      continue
    }
    const outcome = migrateOneSync(candidate.sessionId)
    handled += 1
    if (outcome.ok) {
      if (outcome.migrated) report.migrated += 1
      else report.skipped += 1
      report.bytes += outcome.bytes
    } else {
      report.failed += 1
    }
    // 让路：给渲染进程 / IPC 一个执行窗口
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return report
}

/** 清理孤儿 tmp（迁移中途崩溃留下的 `.jsonl.tmp` / `.json.tmp`，超过 1 天的才删） */
async function cleanOrphanChatTmp(): Promise<void> {
  let dir: string
  try {
    dir = getChatsDir()
  } catch {
    return
  }
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  const now = Date.now()
  for (const file of entries) {
    if (!file.endsWith('.jsonl.tmp') && !file.endsWith('.json.tmp')) continue
    try {
      const info = await stat(join(dir, file))
      if (now - info.mtimeMs < ORPHAN_TMP_AGE_MS) continue
      rmSync(join(dir, file), { force: true })
    } catch {
      // ignore
    }
  }
}

let migrationStarted = false
let migrationRun: Promise<void> | null = null

async function runMigrationRounds(): Promise<void> {
  await cleanOrphanChatTmp()
  for (let round = 0; round < MIGRATION_MAX_ROUNDS; round += 1) {
    const report = await migrateLegacyChatFiles({
      limitFiles: MIGRATION_ROUND_FILES,
      budgetMs: MIGRATION_ROUND_BUDGET_MS
    })
    if (report.migrated === 0 && report.failed === 0) return
  }
}

/**
 * 启动后台迁移（幂等、单飞）。延迟 MIGRATION_START_DELAY_MS 后开始，避开首屏恢复；
 * 每轮 limitFiles/budgetMs 节流，最多 MIGRATION_MAX_ROUNDS 轮，剩下的下次启动继续。
 */
export function startChatStoreMigration(): void {
  if (migrationStarted) return
  migrationStarted = true
  const timer = setTimeout(() => {
    if (migrationRun) return
    migrationRun = runMigrationRounds()
      .catch((err) => {
        console.warn('[chatStore] background migration failed:', err)
      })
      .finally(() => {
        migrationRun = null
      })
  }, MIGRATION_START_DELAY_MS)
  timer.unref?.()
}

/* -------------------------------------------------------------------------- */
/* 搜索索引（按 mtime + size 缓存，LRU + 预算上限）                              */
/* -------------------------------------------------------------------------- */

export interface AcpChatContentMatch {
  snippet: string
  updatedAt: number
}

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
  /** 轻量索引：只有 meta、没有 segments（大 JSONL 用，命中后走行扫描） */
  lightweight?: boolean
  /** 来源格式（缺省视为旧格式 json） */
  format?: 'json' | 'jsonl'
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
 * 取某个**旧格式**会话文件的搜索索引：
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
  if (cached && !cached.lightweight && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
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

/** 用「已命中的下标」造 snippet（与 snippetOfSegments 同一规则：前 30 后 50 + 省略号） */
function snippetAt(text: string, idx: number, qLen: number): string {
  const start = Math.max(0, idx - 30)
  const end = Math.min(text.length, idx + qLen + 50)
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, end).replace(/\s+/g, ' ') +
    (end < text.length ? '…' : '')
  )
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

/* -------------------------------------------------------------------------- */
/* 搜索：JSONL 侧（轻量 meta 缓存 + 行对齐分块预筛 + 只解析候选行）                */
/* -------------------------------------------------------------------------- */

interface ChatSearchHit {
  /** 文件名派生的 sessionId（contentsMap 的键） */
  key: string
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  updatedAt: number
  /** 正文命中片段；空串表示只有标题命中 */
  snippet: string
}

interface ChatSessionFiles {
  sessionId: string
  jsonl?: string
  json?: string
}

/** 列举目录下的会话文件（`.jsonl` 与 `.json` 都认，同 sessionId 两格式共存时优先 `.jsonl`） */
async function listChatSessionFiles(dir: string): Promise<ChatSessionFiles[]> {
  const map = new Map<string, ChatSessionFiles>()
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  for (const file of entries) {
    if (file.endsWith('.jsonl')) {
      const sessionId = file.slice(0, -6)
      if (!sessionId || !SAFE_ID_RE.test(sessionId)) continue
      const cur = map.get(sessionId) ?? { sessionId }
      cur.jsonl = join(dir, file)
      map.set(sessionId, cur)
    } else if (file.endsWith('.json')) {
      const sessionId = file.slice(0, -5)
      if (!sessionId || !SAFE_ID_RE.test(sessionId)) continue
      const cur = map.get(sessionId) ?? { sessionId }
      cur.json = join(dir, file)
      map.set(sessionId, cur)
    }
  }
  const out: ChatSessionFiles[] = []
  for (const entry of map.values()) {
    if (!entry.jsonl && !entry.json) continue
    out.push(entry)
  }
  return out
}

function pickSearchFile(entry: ChatSessionFiles): ChatSessionFiles | null {
  if (!entry.jsonl && !entry.json) return null
  return entry
}

function resolveSearchFile(dir: string, sessionId: string): ChatSessionFiles | null {
  const jsonl = join(dir, `${sessionId}.jsonl`)
  const legacy = join(dir, `${sessionId}.json`)
  const hasJsonl = existsSync(jsonl)
  const hasLegacy = existsSync(legacy)
  if (!hasJsonl && !hasLegacy) return null
  return {
    sessionId,
    ...(hasJsonl ? { jsonl } : {}),
    ...(hasLegacy ? { json: legacy } : {})
  }
}

function indexFromMeta(
  sessionId: string,
  meta: ChatMeta,
  info: { mtimeMs: number; size: number }
): ChatFileIndex {
  return {
    mtimeMs: info.mtimeMs,
    size: info.size,
    sessionId: meta.sessionId || sessionId,
    agentId: typeof meta.agentId === 'string' ? meta.agentId : '',
    agentName: typeof meta.agentName === 'string' ? meta.agentName : '',
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    updatedAt: meta.updatedAt,
    segments: [],
    chars: 0,
    lightweight: true,
    format: 'jsonl'
  }
}

/** 从一个 JSONL 缓冲区（含 meta 行）里抽出 user / agent 正文（小文件路径用） */
function segmentsFromJsonlBuffer(buf: Buffer, metaLineEnd: number): { segments: string[]; chars: number } {
  const segments: string[] = []
  let chars = 0
  let pos = metaLineEnd
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos)
    const end = nl < 0 ? buf.length : nl
    if (end > pos) {
      const item = parseItemLine(buf.toString('utf8', pos, end))
      if (item && (item.kind === 'user' || item.kind === 'agent') && typeof item.text === 'string' && item.text) {
        segments.push(item.text)
        chars += item.text.length
      }
    }
    if (nl < 0) break
    pos = nl + 1
  }
  return { segments, chars }
}

/**
 * 大 JSONL 文件的行对齐分块扫描：
 * 按 SCAN_CHUNK_BYTES 读块，块边界对齐到行尾（不完整的行留作下一块的前缀），
 * 对「完整行区」跑一次 latin1（或 UTF-8）预筛；只有预筛命中的块才逐行 JSON.parse
 * 并做真值校验（kind ∈ {user, agent} 且 text 命中）。
 *
 * 语义等价于 snippetOfSegments：文件顺序里第一条 user/agent 且 text 命中 q 的片段。
 */
async function scanJsonlForSnippet(
  filePath: string,
  metaLineEnd: number,
  q: string,
  prefilter: { re: RegExp; overlap: number; latin1: boolean }
): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
    const { size } = await handle.stat()
    let pos = metaLineEnd
    let carry: Buffer | null = null
    while (pos < size) {
      const len = Math.min(SCAN_CHUNK_BYTES, size - pos)
      const buf = Buffer.allocUnsafe(len)
      const { bytesRead } = await handle.read(buf, 0, len, pos)
      if (bytesRead <= 0) break
      const chunk = buf.subarray(0, bytesRead)
      const lastNl = chunk.lastIndexOf(0x0a)
      const completeEnd = lastNl < 0 ? 0 : lastNl + 1
      const complete = chunk.subarray(0, completeEnd)
      if (complete.length > 0) {
        const carryText = carry
          ? prefilter.latin1
            ? carry.toString('latin1')
            : carry.toString('utf8')
          : ''
        const bodyText = prefilter.latin1
          ? complete.toString('latin1')
          : complete.toString('utf8')
        if (prefilter.re.test(carryText + bodyText)) {
          const snippet = scanLinesForSnippet(carry, complete, q)
          if (snippet) return snippet
        }
      }
      if (completeEnd < chunk.length) {
        const rest = chunk.subarray(completeEnd)
        carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest)
        if (carry.length > MAX_SINGLE_LINE_BYTES) break
      } else {
        carry = null
      }
      pos += bytesRead
    }
    return ''
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** 解析「carry + 若干完整行」里的每一行，返回第一个命中的 snippet（或空串） */
function scanLinesForSnippet(carry: Buffer | null, complete: Buffer, q: string): string {
  let pos = 0
  let pending = carry
  while (pos < complete.length) {
    const nl = complete.indexOf(0x0a, pos)
    if (nl < 0) break
    const tail = complete.subarray(pos, nl)
    const lineBuf = pending ? Buffer.concat([pending, tail]) : tail
    pending = null
    pos = nl + 1
    const item = parseItemLine(lineBuf.toString('utf8'))
    if (!item) continue
    if (item.kind !== 'user' && item.kind !== 'agent') continue
    const text = typeof item.text === 'string' ? item.text : ''
    if (!text) continue
    const idx = text.toLowerCase().indexOf(q)
    if (idx >= 0) return snippetAt(text, idx, q.length)
  }
  return ''
}

/** 搜一个 JSONL 会话文件（小文件走整读 + segments 缓存，大文件走行对齐分块预筛） */
async function searchJsonlFile(
  key: string,
  filePath: string,
  prefilter: { re: RegExp; overlap: number; latin1: boolean },
  q: string
): Promise<{ usable: boolean; hit: ChatSearchHit | null }> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(filePath)
  } catch {
    invalidateChatIndex(key)
    return { usable: false, hit: null }
  }
  if (!info.isFile() || info.size <= 0) return { usable: false, hit: null }

  const cached = indexCache.get(key)
  if (cached && cached.format === 'jsonl' && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    touchChatIndex(key, cached)
    if (!cached.lightweight) {
      const snippet = snippetOfSegments(cached.segments, q)
      const titleMatch = cached.title?.toLowerCase().includes(q) ?? false
      if (!snippet && !titleMatch) return { usable: true, hit: null }
      return {
        usable: true,
        hit: {
          key,
          sessionId: cached.sessionId,
          agentId: cached.agentId,
          agentName: cached.agentName,
          ...(cached.title !== undefined ? { title: cached.title } : {}),
          updatedAt: cached.updatedAt,
          snippet
        }
      }
    }
  }

  let handle: Awaited<ReturnType<typeof open>> | null = null
  let meta: ChatMeta | null = null
  let metaLineEnd = 0
  try {
    handle = await open(filePath, 'r')
    // 首行定位按需扩读（4096 起步倍增到 1MB），不得写死 META_WIDTH_MAX + 1 的窗口：
    // 首行超过窗口会定位不到 meta → 该会话静默搜不到（旧实现就是这个问题）
    const first = await readFirstLineFromHandle(handle, info.size)
    if (first) {
      meta = parseMetaLine(first.buf, first.nl)
      metaLineEnd = first.nl + 1
    }
  } catch {
    meta = null
  } finally {
    await handle?.close().catch(() => {})
  }
  if (!meta || metaLineEnd <= 0) return { usable: false, hit: null }

  const titleMatch = meta.title?.toLowerCase().includes(q) ?? false
  let snippet = ''

  if (info.size < STREAM_PREFILTER_MIN_BYTES) {
    // 小文件：整读 + 便宜的 latin1 预筛 + 只为命中分配 segments（与旧格式行为一致）
    let buf: Buffer
    try {
      buf = await readFile(filePath)
    } catch {
      return { usable: true, hit: null }
    }
    const matched = prefilter.latin1
      ? prefilter.re.test(buf.toString('latin1'))
      : prefilter.re.test(buf.toString('utf-8'))
    if (!matched && !titleMatch) return { usable: true, hit: null }
    if (matched) {
      const { segments, chars } = segmentsFromJsonlBuffer(buf, metaLineEnd)
      snippet = snippetOfSegments(segments, q)
      const index: ChatFileIndex = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        sessionId: meta.sessionId || key,
        agentId: typeof meta.agentId === 'string' ? meta.agentId : '',
        agentName: typeof meta.agentName === 'string' ? meta.agentName : '',
        ...(meta.title !== undefined ? { title: meta.title } : {}),
        updatedAt: meta.updatedAt,
        segments,
        chars,
        format: 'jsonl'
      }
      cacheChatIndex(key, index)
    }
  } else {
    // 大文件：行对齐分块预筛，只解析命中的块（不再整文件 JSON.parse / 不再建 51MB segments）
    snippet = await scanJsonlForSnippet(filePath, metaLineEnd, q, prefilter)
    // 轻量索引（chars≈0，可常驻）：省掉重复搜索时的 meta 读
    cacheChatIndex(key, indexFromMeta(key, meta, info))
  }

  if (!snippet && !titleMatch) return { usable: true, hit: null }
  return {
    usable: true,
    hit: {
      key,
      sessionId: meta.sessionId || key,
      agentId: typeof meta.agentId === 'string' ? meta.agentId : '',
      agentName: typeof meta.agentName === 'string' ? meta.agentName : '',
      ...(meta.title !== undefined ? { title: meta.title } : {}),
      updatedAt: meta.updatedAt,
      snippet
    }
  }
}

/**
 * 搜一个会话（两种格式共用入口；同一 sessionId 两格式共存时优先 `.jsonl`，避免重复命中；
 * `.jsonl` 不可用（损坏/打不开）时回退 `.json` —— 与读路径的双读兼容口径一致）。
 */
async function searchOneChatFile(
  target: ChatSessionFiles,
  prefilter: { re: RegExp; overlap: number; latin1: boolean },
  q: string
): Promise<ChatSearchHit | null> {
  if (target.jsonl) {
    const attempt = await searchJsonlFile(target.sessionId, target.jsonl, prefilter, q)
    if (attempt.usable) return attempt.hit
  }
  if (!target.json) return null
  const index = await loadChatIndex(target.sessionId, target.json, prefilter)
  if (!index) return null
  const snippet = snippetOfSegments(index.segments, q)
  const titleMatch = index.title?.toLowerCase().includes(q) ?? false
  if (!snippet && !titleMatch) return null
  return {
    key: target.sessionId,
    sessionId: index.sessionId,
    agentId: index.agentId,
    agentName: index.agentName,
    ...(index.title !== undefined ? { title: index.title } : {}),
    updatedAt: index.updatedAt,
    snippet
  }
}

/**
 * 在指定 sessionIds（若不传则扫描目录下全部会话文件）的 `<userData>/acp-chats/` 中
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
  let targets: ChatSessionFiles[] = []
  if (sessionIds) {
    const ids = Array.from(new Set(sessionIds)).filter((id) => Boolean(id && SAFE_ID_RE.test(id)))
    for (const id of ids) {
      const target = resolveSearchFile(dir, id)
      if (target) targets.push(target)
    }
  } else {
    const entries = await listChatSessionFiles(dir)
    targets = entries
      .map((entry) => pickSearchFile(entry))
      .filter((t): t is ChatSessionFiles => t !== null)
  }
  if (targets.length === 0) return matches

  const prefilter = buildPrefilter(q)
  const found = await mapWithConcurrency(targets, SCAN_CONCURRENCY, async (target) => {
    const hit = await searchOneChatFile(target, prefilter, q)
    if (!hit || !hit.snippet) return null
    return { sid: hit.key, snippet: hit.snippet, updatedAt: hit.updatedAt }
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

  const entries = await listChatSessionFiles(dir)
  const targets = entries
    .map((entry) => pickSearchFile(entry))
    .filter((t): t is ChatSessionFiles => t !== null)
  if (targets.length === 0) return []

  const prefilter = buildPrefilter(q)
  const results = await mapWithConcurrency(targets, SCAN_CONCURRENCY, async (target) => {
    const hit = await searchOneChatFile(target, prefilter, q)
    if (!hit) return null
    if (!hit.snippet && !hit.title) return null

    const result: AcpChatSearchResult = {
      sessionId: hit.sessionId,
      agentId: hit.agentId,
      agentName: hit.agentName,
      updatedAt: hit.updatedAt,
      snippet: hit.snippet || hit.title || ''
    }
    if (hit.title !== undefined) result.title = hit.title
    return result
  })

  return results
    .filter((item): item is AcpChatSearchResult => item !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30)
}
