/**
 * ACP 会话记录（`<userData>/acp-chats/*.jsonl`）的 **SQLite 全文索引**（主进程侧）。
 *
 * 选型：内置 `node:sqlite`（`DatabaseSync`）+ FTS5 —— 零第三方依赖（Electron 44 = Node 24.20 /
 * SQLite 3.53.4，主进程实测可用，FTS5 与 `contentless_delete=1` 均已验证）。
 * 库文件：`<userData>/acp-chats-index/transcript.db`（可删可重建的纯缓存；
 * **刻意不登记**进 `src/shared/resources.ts` 的 buildStorageSpecs —— 那张静态表被
 * `scripts/system-resources-selftest.mjs` 断言为精确 34 条且每个 id 都有 i18n 文案）。
 *
 * 索引结构（见 DDL）：`sessions`（每会话的增量水位/代际）+ `messages`（消息元数据 + 文件偏移）
 * + `messages_fts`（contentless FTS5，rowid = messages.id，不存正文，snippet 靠回读文件行生成）。
 *
 * 增量与崩溃一致性：
 * - 水位 `indexed_offset` 与 FTS/messages 插入在**同一事务**提交，崩在中间只会停在上一批；
 * - `UNIQUE(session_id, generation, msg_index)` 兜底幂等；
 * - `tail_hash`（最后 64 字节 sha1）+ `meta_line_end` + `size < indexed_offset` 三重判定检测
 *   原地重写（Mode B1/B2 / repair），命中则 `generation + 1` 全量重建（旧代延迟清理，重建期间
 *   查询仍可用旧代结果）。
 *
 * 阻塞控制：`DatabaseSync` 是同步 API，所有写入按「≤200 行 / ≤256KB 文本 / 单批 ≤15ms」分批，
 * 批间 `setTimeout(0)` 让出事件循环；回填按时间预算切片（后台低优先级、可中断、幂等）。
 *
 * 语义一致性：FTS 只做「候选超集」，命中一律回读该行做 `toLowerCase().includes(q)` 精确校验，
 * 片段规则与 `chatStore.snippetAt` 逐字一致；索引不可用（禁用 / 未就绪 / 坏 / 查询无法表达）时
 * 调用方回退现有文件扫描。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync as statSyncFs
} from 'node:fs'
import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  buildFtsQuery,
  extractItemText,
  INDEXED_KINDS,
  isIndexedKind,
  parseItemLine,
  sha1Hex,
  snippetAt,
  splitCompleteLines,
  toFtsText,
  type IndexedKind
} from './transcriptFormat'

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

export const TRANSCRIPT_INDEX_SCHEMA_VERSION = 1
export const TRANSCRIPT_INDEX_DIR_NAME = 'acp-chats-index'
export const TRANSCRIPT_INDEX_DB_NAME = 'transcript.db'

/** 单个写入事务的最大行数 / 文本字节数 / 目标耗时（超过就让出事件循环） */
const BATCH_MAX_LINES = 200
const BATCH_MAX_TEXT_BYTES = 256 * 1024
const BATCH_MAX_MS = 15
const READ_CHUNK_BYTES = 256 * 1024
/** 单行保护上限：超过就当坏行跳过（正常 item 行最大是带 base64 图片的几 MB） */
const MAX_LINE_BYTES = 32 * 1024 * 1024
const META_READ_START_BYTES = 4096
const META_READ_HARD_MAX_BYTES = 1024 * 1024
const TAIL_HASH_BYTES = 64
const FTS_CANDIDATE_LIMIT = 4000
const IN_CHUNK_SIZE = 400
const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/

/** 回填：延后启动（避开首屏恢复），每轮限量，可中断幂等 */
const BACKFILL_START_DELAY_MS = 15_000
const BACKFILL_ROUND_FILES = 4
const BACKFILL_ROUND_BYTES = 4 * 1024 * 1024
const BACKFILL_ROUND_BUDGET_MS = 120
const BACKFILL_NEXT_GAP_MS = 300
const BACKFILL_IDLE_GAP_MS = 10 * 60 * 1000

/** 写路径钩子：每会话去抖 400ms，单次增量索引预算 */
const NOTIFY_DEBOUNCE_MS = 400
const NOTIFY_MAX_MS = 300
const NOTIFY_MAX_BYTES = 4 * 1024 * 1024

/** 查询前的「尾部追平」：文件只增长且增量 ≤ 2MB 时就地补齐再查，避免回退去扫 100MB 大文件 */
const INDEX_TAIL_CATCHUP_MAX_BYTES = 2 * 1024 * 1024
const INDEX_TAIL_CATCHUP_MAX_MS = 200

/** 扫描回退：单文件字节上限 / 时间预算 */
const SCAN_DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const SCAN_DEFAULT_TIME_BUDGET_MS = 2000
const SCAN_CHUNK_BYTES = 256 * 1024

/* -------------------------------------------------------------------------- */
/* DDL                                                                         */
/* -------------------------------------------------------------------------- */

const DDL = `
CREATE TABLE IF NOT EXISTS index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id      TEXT PRIMARY KEY,
  file_path       TEXT NOT NULL,
  file_format     TEXT NOT NULL,
  file_size       INTEGER NOT NULL DEFAULT 0,
  file_mtime_ms   INTEGER NOT NULL DEFAULT 0,
  meta_line_end   INTEGER NOT NULL DEFAULT 0,
  indexed_offset  INTEGER NOT NULL DEFAULT 0,
  tail_hash       TEXT,
  generation      INTEGER NOT NULL DEFAULT 1,
  build_state     TEXT NOT NULL DEFAULT 'pending',
  msg_count       INTEGER NOT NULL DEFAULT 0,
  line_count      INTEGER NOT NULL DEFAULT 0,
  indexed_at      INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL,
  generation    INTEGER NOT NULL,
  msg_index     INTEGER NOT NULL,
  line_index    INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  ts            INTEGER,
  item_id       TEXT,
  tool_title    TEXT,
  byte_offset   INTEGER NOT NULL,
  byte_len      INTEGER NOT NULL,
  chars         INTEGER NOT NULL,
  indexed_chars INTEGER NOT NULL,
  UNIQUE(session_id, generation, msg_index)
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, generation, msg_index);
CREATE INDEX IF NOT EXISTS idx_messages_item ON messages(session_id, item_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  content='',
  contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);
`

/* -------------------------------------------------------------------------- */
/* 类型                                                                        */
/* -------------------------------------------------------------------------- */

export type TranscriptIndexState = 'disabled' | 'idle' | 'backfilling' | 'ready' | 'error'

export interface TranscriptIndexStatus {
  state: TranscriptIndexState
  chatsDir: string
  dbPath: string
  schemaVersion: number
  filesTotal: number
  filesIndexed: number
  bytesTotal: number
  bytesIndexed: number
  itemsIndexed: number
  dbBytes: number
  lastError: string | null
}

export interface TranscriptIndexInitOptions {
  /** `<userData>/acp-chats` 目录 */
  chatsDir: string
  /** 库文件路径（缺省 `<userData>/acp-chats-index/transcript.db`） */
  dbPath?: string
}

export interface IndexSessionResult {
  sessionId: string
  action: 'skipped' | 'unchanged' | 'incremental' | 'rebuild' | 'legacy' | 'missing' | 'error'
  indexedItems: number
  bytesProcessed: number
  finished: boolean
}

export interface TranscriptSearchOptions {
  kinds?: ReadonlyArray<IndexedKind>
  limit?: number
  regex?: boolean
  maxBytes?: number
  timeBudgetMs?: number
}

export interface TranscriptSearchMatch {
  sessionId: string
  /** 过滤序列（user|agent|tool）的 0-based 下标 —— 与 mir_history_read / mir_read_agent 的 messageIndex 同口径 */
  index: number
  kind: IndexedKind
  at?: number
  itemId?: string
  toolTitle?: string
  snippet: string
  chars: number
}

export interface TranscriptSearchResult {
  used: 'fts' | 'scan' | 'mixed'
  matches: TranscriptSearchMatch[]
  total: number
  truncated: boolean
  pendingSessions: number
}

export type TranscriptFallbackSearch = (
  query: string,
  sessionIds?: Iterable<string>
) => Promise<Map<string, { snippet: string; updatedAt: number }>>

interface SessionRow {
  session_id: string
  file_path: string
  file_format: string
  file_size: number
  file_mtime_ms: number
  meta_line_end: number
  indexed_offset: number
  tail_hash: string | null
  generation: number
  build_state: string
  msg_count: number
  line_count: number
  indexed_at: number
  last_error: string | null
}

interface Prepared {
  insertMessage: StatementSync
  insertFts: StatementSync
  deleteFts: StatementSync
  deleteMessageById: StatementSync
  getSession: StatementSync
  insertSession: StatementSync
  updateProgress: StatementSync
  setBuildState: StatementSync
  deleteSessionRow: StatementSync
  deleteMessagesForSession: StatementSync
}

interface DirEntry {
  sessionId: string
  path: string
  format: 'jsonl' | 'json'
  size: number
  mtimeMs: number
}

interface FtsCandidateRow {
  session_id: string
  msg_index: number
  kind: string
  ts: number | null
  item_id: string | null
  tool_title: string | null
  byte_offset: number
  byte_len: number
  chars: number
}

/* -------------------------------------------------------------------------- */
/* 模块状态                                                                    */
/* -------------------------------------------------------------------------- */

let chatsDirState = ''
let dbPathState = ''
let disabledState = false
let lastErrorState: string | null = null
let indexState: TranscriptIndexState = 'idle'
let db: DatabaseSync | null = null
let stmts: Prepared | null = null

const notifyTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notifyQueue = new Set<string>()
let notifyRunning = false

let backfillTimer: ReturnType<typeof setTimeout> | null = null
let backfillStarted = false
let backfillRunning = false

/* -------------------------------------------------------------------------- */
/* 生命周期                                                                    */
/* -------------------------------------------------------------------------- */

function prepareStatements(conn: DatabaseSync): Prepared {
  return {
    insertMessage: conn.prepare(
      `INSERT OR IGNORE INTO messages
        (session_id, generation, msg_index, line_index, kind, ts, item_id, tool_title, byte_offset, byte_len, chars, indexed_chars)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ),
    insertFts: conn.prepare('INSERT INTO messages_fts(rowid, text) VALUES (?, ?)'),
    deleteFts: conn.prepare('DELETE FROM messages_fts WHERE rowid = ?'),
    deleteMessageById: conn.prepare('DELETE FROM messages WHERE id = ?'),
    getSession: conn.prepare('SELECT * FROM sessions WHERE session_id = ?'),
    insertSession: conn.prepare(
      `INSERT INTO sessions
        (session_id, file_path, file_format, file_size, file_mtime_ms, meta_line_end, indexed_offset, tail_hash,
         generation, build_state, msg_count, line_count, indexed_at, last_error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         file_path=excluded.file_path, file_format=excluded.file_format, file_size=excluded.file_size,
         file_mtime_ms=excluded.file_mtime_ms, meta_line_end=excluded.meta_line_end,
         indexed_offset=excluded.indexed_offset, tail_hash=excluded.tail_hash, generation=excluded.generation,
         build_state=excluded.build_state, msg_count=excluded.msg_count, line_count=excluded.line_count,
         indexed_at=excluded.indexed_at, last_error=excluded.last_error`
    ),
    updateProgress: conn.prepare(
      `UPDATE sessions
         SET indexed_offset=?, file_size=?, file_mtime_ms=?, tail_hash=?, msg_count=?, line_count=?, indexed_at=?
       WHERE session_id=?`
    ),
    setBuildState: conn.prepare('UPDATE sessions SET build_state=?, last_error=?, indexed_at=? WHERE session_id=?'),
    deleteSessionRow: conn.prepare('DELETE FROM sessions WHERE session_id = ?'),
    deleteMessagesForSession: conn.prepare('DELETE FROM messages WHERE session_id = ?')
  }
}

function openAndInitDb(): void {
  const conn = new DatabaseSync(dbPathState)
  try {
    conn.exec('PRAGMA journal_mode = WAL')
    conn.exec('PRAGMA synchronous = NORMAL')
    conn.exec('PRAGMA busy_timeout = 5000')
    conn.exec('PRAGMA temp_store = MEMORY')
    const versionRow = conn.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const version = typeof versionRow?.user_version === 'number' ? versionRow.user_version : 0
    if (version !== 0 && version !== TRANSCRIPT_INDEX_SCHEMA_VERSION) {
      // schema 升级：索引是纯缓存，直接丢弃重建
      conn.exec('DROP TABLE IF EXISTS messages_fts')
      conn.exec('DROP TABLE IF EXISTS messages')
      conn.exec('DROP TABLE IF EXISTS sessions')
      conn.exec('DROP TABLE IF EXISTS index_meta')
    }
    conn.exec(DDL)
    conn.exec(`PRAGMA user_version = ${TRANSCRIPT_INDEX_SCHEMA_VERSION}`)
    db = conn
    stmts = prepareStatements(conn)
  } catch (err) {
    try {
      conn.close()
    } catch {
      /* ignore */
    }
    throw err
  }
}

function recoverCorruptDb(): void {
  try {
    db?.close()
  } catch {
    /* ignore */
  }
  db = null
  stmts = null
  const stamp = Date.now()
  for (const suffix of ['', '-wal', '-shm']) {
    const from = dbPathState + suffix
    try {
      if (existsSync(from)) renameSync(from, `${from}.corrupt-${stamp}`)
    } catch {
      /* ignore */
    }
  }
  openAndInitDb()
}

/**
 * 初始化索引（幂等，会先关闭旧连接）。`MIR_TRANSCRIPT_INDEX=0` 时整体禁用（回滚开关）。
 * 损坏的库会被改名成 `transcript.db.corrupt-<ts>` 后重建。
 */
export function initTranscriptIndex(options: TranscriptIndexInitOptions): TranscriptIndexStatus {
  closeTranscriptIndex()
  chatsDirState = options.chatsDir
  dbPathState = options.dbPath ?? join(dirname(options.chatsDir), TRANSCRIPT_INDEX_DIR_NAME, TRANSCRIPT_INDEX_DB_NAME)
  lastErrorState = null
  if (process.env.MIR_TRANSCRIPT_INDEX === '0') {
    disabledState = true
    indexState = 'disabled'
    return getTranscriptIndexStatus()
  }
  disabledState = false
  try {
    mkdirSync(dirname(dbPathState), { recursive: true })
    openAndInitDb()
    indexState = 'idle'
  } catch (err) {
    lastErrorState = err instanceof Error ? err.message : String(err)
    try {
      recoverCorruptDb()
      indexState = 'idle'
    } catch (err2) {
      lastErrorState = `${lastErrorState} | recover failed: ${err2 instanceof Error ? err2.message : String(err2)}`
      indexState = 'error'
      db = null
      stmts = null
    }
  }
  return getTranscriptIndexStatus()
}

/** 关闭索引（清理定时器 + 关连接） */
export function closeTranscriptIndex(): void {
  for (const timer of notifyTimers.values()) clearTimeout(timer)
  notifyTimers.clear()
  notifyQueue.clear()
  notifyRunning = false
  if (backfillTimer) {
    clearTimeout(backfillTimer)
    backfillTimer = null
  }
  backfillStarted = false
  backfillRunning = false
  try {
    db?.close()
  } catch {
    /* ignore */
  }
  db = null
  stmts = null
  disabledState = false
  lastErrorState = null
  indexState = 'idle'
}

export function isTranscriptIndexEnabled(): boolean {
  return !disabledState && db !== null && stmts !== null
}

export function getTranscriptIndexStatus(): TranscriptIndexStatus {
  const base = {
    chatsDir: chatsDirState,
    dbPath: dbPathState,
    schemaVersion: TRANSCRIPT_INDEX_SCHEMA_VERSION,
    lastError: lastErrorState
  }
  const zero = {
    filesTotal: 0,
    filesIndexed: 0,
    bytesTotal: 0,
    bytesIndexed: 0,
    itemsIndexed: 0,
    dbBytes: 0
  }
  if (disabledState) return { ...base, state: 'disabled', ...zero }
  if (!db || !stmts) {
    return { ...base, state: indexState === 'error' ? 'error' : 'idle', ...zero }
  }
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN build_state = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
                COALESCE(SUM(file_size), 0) AS bytes_total,
                COALESCE(SUM(indexed_offset), 0) AS bytes_indexed,
                COALESCE(SUM(msg_count), 0) AS items
         FROM sessions`
      )
      .get() as {
      total?: number
      ready?: number
      bytes_total?: number
      bytes_indexed?: number
      items?: number
    }
    let dbBytes = 0
    try {
      dbBytes = existsSync(dbPathState) ? statSyncFs(dbPathState).size : 0
    } catch {
      dbBytes = 0
    }
    return {
      ...base,
      state: indexState,
      filesTotal: Number(row.total ?? 0),
      filesIndexed: Number(row.ready ?? 0),
      bytesTotal: Number(row.bytes_total ?? 0),
      bytesIndexed: Number(row.bytes_indexed ?? 0),
      itemsIndexed: Number(row.items ?? 0),
      dbBytes
    }
  } catch (err) {
    lastErrorState = err instanceof Error ? err.message : String(err)
    return { ...base, state: 'error', ...zero }
  }
}

/* -------------------------------------------------------------------------- */
/* 文件读取小工具                                                              */
/* -------------------------------------------------------------------------- */

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function resolveSessionFile(sessionId: string): Promise<{ path: string; format: 'jsonl' | 'json' } | null> {
  if (!chatsDirState || !SAFE_ID_RE.test(sessionId)) return null
  const jsonl = join(chatsDirState, `${sessionId}.jsonl`)
  try {
    const st = await stat(jsonl)
    if (st.isFile()) return { path: jsonl, format: 'jsonl' }
  } catch {
    /* ignore */
  }
  const legacy = join(chatsDirState, `${sessionId}.json`)
  try {
    const st = await stat(legacy)
    if (st.isFile()) return { path: legacy, format: 'json' }
  } catch {
    /* ignore */
  }
  return null
}

/** 首行 meta 的结束偏移（含 0x0A）；定位不到返回 0（与 chatStore 同一套扩读策略） */
async function readMetaLineEnd(filePath: string): Promise<number> {
  const handle = await open(filePath, 'r')
  try {
    const st = await handle.stat()
    const cap = Math.min(st.size, META_READ_HARD_MAX_BYTES)
    let want = Math.min(META_READ_START_BYTES, cap)
    for (;;) {
      if (want <= 0) return 0
      const buf = Buffer.allocUnsafe(want)
      const { bytesRead } = await handle.read(buf, 0, want, 0)
      if (bytesRead <= 0) return 0
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a)
      if (nl >= 0) return nl + 1
      if (bytesRead < want || want >= cap) return 0
      want = Math.min(want * 2, cap)
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

async function readTailHash(filePath: string, offset: number): Promise<string | null> {
  if (offset <= 0) return null
  const len = Math.min(TAIL_HASH_BYTES, offset)
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await handle.read(buf, 0, len, offset - len)
    if (bytesRead <= 0) return null
    return sha1Hex(buf.subarray(0, bytesRead))
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

function readTailHashSync(filePath: string, offset: number): string | null {
  if (offset <= 0) return null
  const len = Math.min(TAIL_HASH_BYTES, offset)
  const buf = Buffer.allocUnsafe(len)
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const n = readSync(fd, buf, 0, len, offset - len)
    if (n <= 0) return null
    return sha1Hex(buf.subarray(0, n))
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

async function listChatDirEntries(): Promise<DirEntry[]> {
  if (!chatsDirState) return []
  let names: string[]
  try {
    names = await readdir(chatsDirState)
  } catch {
    return []
  }
  const map = new Map<string, { jsonl?: string; json?: string }>()
  for (const name of names) {
    if (name.endsWith('.jsonl')) {
      const id = name.slice(0, -6)
      if (!SAFE_ID_RE.test(id)) continue
      const cur = map.get(id) ?? {}
      cur.jsonl = join(chatsDirState, name)
      map.set(id, cur)
    } else if (name.endsWith('.json')) {
      const id = name.slice(0, -5)
      if (!SAFE_ID_RE.test(id)) continue
      const cur = map.get(id) ?? {}
      cur.json = join(chatsDirState, name)
      map.set(id, cur)
    }
  }
  const out: DirEntry[] = []
  for (const [sessionId, files] of map) {
    const path = files.jsonl ?? files.json
    if (!path) continue
    try {
      const st = await stat(path)
      if (!st.isFile()) continue
      out.push({
        sessionId,
        path,
        format: files.jsonl ? 'jsonl' : 'json',
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs)
      })
    } catch {
      /* ignore */
    }
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* 索引写入（增量 / 全量重建 / 删除）                                            */
/* -------------------------------------------------------------------------- */

function getSessionRow(sessionId: string): SessionRow | null {
  if (!stmts) return null
  const row = stmts.getSession.get(sessionId) as SessionRow | undefined
  return row ?? null
}

interface BatchOutcome {
  indexedItems: number
  bytesProcessed: number
  finished: boolean
  newOffset: number
}

/**
 * 从 `row.indexed_offset`（或 `meta_line_end`）起顺序索引完整行。
 * 每个子批一个事务：插入 messages + FTS + 更新 sessions 水位（同一事务 ⇒ 崩溃可恢复）。
 */
async function runIndexBatches(
  sessionId: string,
  filePath: string,
  row: SessionRow,
  fileSize: number,
  fileMtimeMs: number,
  options: { maxMs?: number; maxBytes?: number }
): Promise<BatchOutcome> {
  const conn = db!
  const s = stmts!
  const startedAt = Date.now()
  const maxMs = options.maxMs ?? NOTIFY_MAX_MS
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY
  const generation = row.generation
  let offset = Math.max(row.meta_line_end, row.indexed_offset)
  let msgIndex = row.msg_count
  let lineCount = row.line_count
  let indexedItems = 0
  let bytesProcessed = 0
  let finished = false
  let skippedOversize = false

  const handle = await open(filePath, 'r')
  let carry: Buffer = Buffer.alloc(0)
  let carryOffset = offset
  let readPos = offset
  try {
    for (;;) {
      if (readPos < fileSize) {
        const toRead = Math.min(READ_CHUNK_BYTES, fileSize - readPos)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, readPos)
        if (bytesRead <= 0) {
          readPos = fileSize
        } else {
          readPos += bytesRead
          bytesProcessed += bytesRead
          const chunk = Buffer.from(buf.subarray(0, bytesRead))
          carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
        }
      }

      const { lines } = splitCompleteLines(carry, carryOffset)
      if (lines.length === 0) {
        // 没有完整行：要么还需要继续读，要么是超长半行
        if (carry.length > MAX_LINE_BYTES) {
          // 超长行保护：丢弃当前缓冲（无法安全解析），推进到已读位置
          skippedOversize = true
          carryOffset = readPos
          offset = readPos
          carry = Buffer.alloc(0)
        }
        if (readPos >= fileSize) {
          // 尾部残留未换行的半行（崩溃残留 / 正在写）：完整行都已处理完 → 视为完成，
          // 水位停在半行起点（offset 不前进），后续追加补全后仍能增量补上。
          finished = true
          break
        }
        if (Date.now() - startedAt >= maxMs || bytesProcessed >= maxBytes) break
        continue
      }

      let i = 0
      let processedEnd = carryOffset
      let budgetHit = false
      while (i < lines.length) {
        let textBytes = 0
        const start = i
        while (i < lines.length && i - start < BATCH_MAX_LINES && textBytes < BATCH_MAX_TEXT_BYTES) {
          textBytes += lines[i].length
          i += 1
        }
        const batch = lines.slice(start, i)
        const batchEndOffset = batch[batch.length - 1].offset + batch[batch.length - 1].length + 1

        conn.exec('BEGIN IMMEDIATE')
        try {
          for (const line of batch) {
            const item = parseItemLine(line.raw)
            const lineIndex = lineCount
            lineCount += 1
            if (!item || !isIndexedKind(item.kind)) continue
            const text = extractItemText(item)
            const { text: ftsText, indexedChars } = toFtsText(text)
            const res = s.insertMessage.run(
              sessionId,
              generation,
              msgIndex,
              lineIndex,
              item.kind,
              typeof item.at === 'number' && Number.isFinite(item.at) ? Math.round(item.at) : null,
              typeof item.id === 'string' ? item.id : null,
              typeof item.toolCall?.title === 'string' ? item.toolCall.title : null,
              line.offset,
              line.length,
              text.length,
              indexedChars
            )
            if (Number(res.changes) > 0) {
              const rowId = Number(res.lastInsertRowid)
              if (ftsText.length > 0) s.insertFts.run(rowId, ftsText)
              msgIndex += 1
              indexedItems += 1
            }
          }
          const tailHash = readTailHashSync(filePath, batchEndOffset)
          s.updateProgress.run(batchEndOffset, fileSize, fileMtimeMs, tailHash, msgIndex, lineCount, Date.now(), sessionId)
          conn.exec('COMMIT')
        } catch (err) {
          try {
            conn.exec('ROLLBACK')
          } catch {
            /* ignore */
          }
          throw err
        }
        processedEnd = batchEndOffset
        await yieldToEventLoop()
        if (Date.now() - startedAt >= maxMs || bytesProcessed >= maxBytes) {
          budgetHit = true
          break
        }
      }

      offset = processedEnd
      if (processedEnd > carryOffset) {
        const drop = processedEnd - carryOffset
        carry = drop < carry.length ? Buffer.from(carry.subarray(drop)) : Buffer.alloc(0)
        carryOffset = processedEnd
      }

      if (readPos >= fileSize) {
        // 文件读完：剩余 carry 里若还有完整行（预算用尽时才会出现），留给下次；否则算完成
        if (carry.indexOf(0x0a) < 0) finished = true
        break
      }
      if (budgetHit || Date.now() - startedAt >= maxMs || bytesProcessed >= maxBytes) break
    }
  } finally {
    await handle.close().catch(() => {})
  }

  if (finished) {
    // 收尾统一写一次进度：尾部半行时 offset 不变，但 file_size / file_mtime_ms 必须同步，
    // 否则 ensureFreshForQuery 会一直判定「不新鲜」→ 永远走扫描回退。
    const tailHash = readTailHashSync(filePath, offset)
    s.updateProgress.run(offset, fileSize, fileMtimeMs, tailHash, msgIndex, lineCount, Date.now(), sessionId)
    if (skippedOversize) {
      s.setBuildState.run('ready', 'oversize line skipped', Date.now(), sessionId)
    } else {
      s.setBuildState.run('ready', null, Date.now(), sessionId)
    }
    if (row.build_state === 'building') {
      await cleanupOldGenerations(sessionId, generation)
    }
  }
  return { indexedItems, bytesProcessed, finished, newOffset: offset }
}

/** 清理重建后遗留的旧代 rows（FTS 与 messages 同步删；分批让出事件循环） */
async function cleanupOldGenerations(sessionId: string, generation: number): Promise<void> {
  if (!db || !stmts) return
  const conn = db
  const s = stmts
  for (let round = 0; round < 400; round += 1) {
    let rows: Array<{ id: number }> = []
    try {
      rows = conn
        .prepare('SELECT id FROM messages WHERE session_id = ? AND generation < ? LIMIT 500')
        .all(sessionId, generation) as Array<{ id: number }>
    } catch {
      return
    }
    if (rows.length === 0) return
    conn.exec('BEGIN IMMEDIATE')
    try {
      for (const r of rows) {
        try {
          s.deleteFts.run(r.id)
        } catch {
          /* ignore */
        }
        s.deleteMessageById.run(r.id)
      }
      conn.exec('COMMIT')
    } catch {
      try {
        conn.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      return
    }
    await yieldToEventLoop()
  }
}

function deleteSessionFromIndex(sessionId: string): void {
  if (!db || !stmts) return
  const conn = db
  const s = stmts
  conn.exec('BEGIN IMMEDIATE')
  try {
    const rows = conn.prepare('SELECT id FROM messages WHERE session_id = ?').all(sessionId) as Array<{ id: number }>
    for (const r of rows) {
      try {
        s.deleteFts.run(r.id)
      } catch {
        /* ignore */
      }
    }
    s.deleteMessagesForSession.run(sessionId)
    s.deleteSessionRow.run(sessionId)
    conn.exec('COMMIT')
  } catch {
    try {
      conn.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
  }
}

async function indexSessionFile(
  sessionId: string,
  filePath: string,
  options: { maxMs?: number; maxBytes?: number } = {}
): Promise<IndexSessionResult> {
  if (!db || !stmts || disabledState) {
    return { sessionId, action: 'skipped', indexedItems: 0, bytesProcessed: 0, finished: false }
  }
  let st: { size: number; mtimeMs: number }
  try {
    st = await stat(filePath)
  } catch {
    return { sessionId, action: 'missing', indexedItems: 0, bytesProcessed: 0, finished: false }
  }
  const size = st.size
  const mtimeMs = Math.round(st.mtimeMs)
  const metaLineEnd = await readMetaLineEnd(filePath)
  if (metaLineEnd <= 0 || size <= metaLineEnd) {
    // 空文件 / 首行还没写完：跳过，等下次扫描（不写 error 状态，避免噪声）
    return { sessionId, action: 'skipped', indexedItems: 0, bytesProcessed: 0, finished: false }
  }

  const existing = getSessionRow(sessionId)
  let row: SessionRow
  let action: IndexSessionResult['action']

  if (!existing || existing.file_format !== 'jsonl') {
    action = 'rebuild'
    const generation = (existing?.generation ?? 0) + 1
    stmts.insertSession.run(
      sessionId,
      filePath,
      'jsonl',
      size,
      mtimeMs,
      metaLineEnd,
      metaLineEnd,
      null,
      generation,
      'building',
      0,
      0,
      Date.now(),
      null
    )
    row = getSessionRow(sessionId)!
  } else if (existing.build_state === 'building') {
    // 上次全量重建被中断：从已提交水位继续（同一代）
    action = 'rebuild'
    row = existing
  } else if (existing.build_state !== 'ready') {
    action = 'rebuild'
    const generation = existing.generation + 1
    stmts.insertSession.run(
      sessionId,
      filePath,
      'jsonl',
      size,
      mtimeMs,
      metaLineEnd,
      metaLineEnd,
      null,
      generation,
      'building',
      0,
      0,
      Date.now(),
      null
    )
    row = getSessionRow(sessionId)!
  } else if (
    existing.meta_line_end !== metaLineEnd ||
    size < existing.indexed_offset ||
    (existing.tail_hash !== null &&
      existing.indexed_offset > 0 &&
      (await readTailHash(filePath, existing.indexed_offset)) !== existing.tail_hash)
  ) {
    // 原地重写（Mode B1/B2 / repair）或 meta 首行变宽：全量重建（新代）
    action = 'rebuild'
    const generation = existing.generation + 1
    stmts.insertSession.run(
      sessionId,
      filePath,
      'jsonl',
      size,
      mtimeMs,
      metaLineEnd,
      metaLineEnd,
      null,
      generation,
      'building',
      0,
      0,
      Date.now(),
      null
    )
    row = getSessionRow(sessionId)!
  } else if (size === existing.indexed_offset) {
    // 没有新字节（可能只是 meta 被 pwrite 改了 mtime）：同步 size/mtime 即可
    stmts.updateProgress.run(
      existing.indexed_offset,
      size,
      mtimeMs,
      existing.tail_hash,
      existing.msg_count,
      existing.line_count,
      Date.now(),
      sessionId
    )
    return { sessionId, action: 'unchanged', indexedItems: 0, bytesProcessed: 0, finished: true }
  } else {
    action = 'incremental'
    row = existing
  }

  try {
    const outcome = await runIndexBatches(sessionId, filePath, row, size, mtimeMs, options)
    return {
      sessionId,
      action,
      indexedItems: outcome.indexedItems,
      bytesProcessed: outcome.bytesProcessed,
      finished: outcome.finished
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    lastErrorState = message
    try {
      stmts?.setBuildState.run(row.build_state === 'ready' ? 'ready' : 'error', message, Date.now(), sessionId)
    } catch {
      /* ignore */
    }
    return { sessionId, action: 'error', indexedItems: 0, bytesProcessed: 0, finished: false }
  }
}

/** 立即索引某个会话（selftest / 诊断用；正常路径走 notify 与回填） */
export async function indexSessionNow(
  sessionId: string,
  options: { maxMs?: number; maxBytes?: number } = {}
): Promise<IndexSessionResult> {
  if (!isTranscriptIndexEnabled() || !SAFE_ID_RE.test(sessionId)) {
    return { sessionId, action: 'skipped', indexedItems: 0, bytesProcessed: 0, finished: false }
  }
  const file = await resolveSessionFile(sessionId)
  if (!file) {
    return { sessionId, action: 'missing', indexedItems: 0, bytesProcessed: 0, finished: false }
  }
  if (file.format !== 'jsonl') {
    try {
      const st = await stat(file.path)
      const row = getSessionRow(sessionId)
      if (!row) {
        stmts!.insertSession.run(
          sessionId,
          file.path,
          'json',
          st.size,
          Math.round(st.mtimeMs),
          0,
          0,
          null,
          1,
          'ready',
          0,
          0,
          Date.now(),
          null
        )
      }
    } catch {
      /* ignore */
    }
    return { sessionId, action: 'legacy', indexedItems: 0, bytesProcessed: 0, finished: true }
  }
  return indexSessionFile(sessionId, file.path, options)
}

/* -------------------------------------------------------------------------- */
/* 写路径钩子（去抖 + 串行队列）                                                */
/* -------------------------------------------------------------------------- */

export function notifyTranscriptChanged(sessionId: string): void {
  if (!isTranscriptIndexEnabled() || !SAFE_ID_RE.test(sessionId)) return
  const existing = notifyTimers.get(sessionId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    notifyTimers.delete(sessionId)
    notifyQueue.add(sessionId)
    void drainNotifyQueue()
  }, NOTIFY_DEBOUNCE_MS)
  timer.unref?.()
  notifyTimers.set(sessionId, timer)
}

async function drainNotifyQueue(): Promise<void> {
  if (notifyRunning) return
  notifyRunning = true
  try {
    while (notifyQueue.size > 0) {
      const sessionId = notifyQueue.values().next().value as string
      notifyQueue.delete(sessionId)
      if (!isTranscriptIndexEnabled()) continue
      try {
        const file = await resolveSessionFile(sessionId)
        if (!file) continue
        if (file.format !== 'jsonl') continue
        await indexSessionFile(sessionId, file.path, { maxMs: NOTIFY_MAX_MS, maxBytes: NOTIFY_MAX_BYTES })
      } catch (err) {
        lastErrorState = err instanceof Error ? err.message : String(err)
      }
    }
  } finally {
    notifyRunning = false
  }
}

export function notifyTranscriptDeleted(sessionId: string): void {
  const timer = notifyTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    notifyTimers.delete(sessionId)
  }
  notifyQueue.delete(sessionId)
  if (!isTranscriptIndexEnabled() || !SAFE_ID_RE.test(sessionId)) return
  try {
    deleteSessionFromIndex(sessionId)
  } catch (err) {
    lastErrorState = err instanceof Error ? err.message : String(err)
  }
}

/* -------------------------------------------------------------------------- */
/* 旧数据回填（后台低优先级、可中断、幂等）                                      */
/* -------------------------------------------------------------------------- */

export function scheduleTranscriptBackfill(): void {
  if (backfillStarted || !isTranscriptIndexEnabled()) return
  backfillStarted = true
  indexState = 'backfilling'
  const timer = setTimeout(() => {
    backfillTimer = null
    void runBackfillTick()
  }, BACKFILL_START_DELAY_MS)
  timer.unref?.()
  backfillTimer = timer
}

function scheduleNextBackfill(more: boolean): void {
  if (!isTranscriptIndexEnabled()) return
  if (backfillTimer) clearTimeout(backfillTimer)
  const timer = setTimeout(() => {
    backfillTimer = null
    void runBackfillTick()
  }, more ? BACKFILL_NEXT_GAP_MS : BACKFILL_IDLE_GAP_MS)
  timer.unref?.()
  backfillTimer = timer
}

async function runBackfillTick(): Promise<void> {
  if (backfillRunning || !isTranscriptIndexEnabled()) return
  backfillRunning = true
  let more = false
  try {
    const entries = await listChatDirEntries()
    const seen = new Set(entries.map((e) => e.sessionId))
    // 清理磁盘上已删除的会话
    const known = db!.prepare('SELECT session_id FROM sessions').all() as Array<{ session_id: string }>
    for (const row of known) {
      if (!seen.has(row.session_id)) deleteSessionFromIndex(row.session_id)
    }
    const pending: DirEntry[] = []
    for (const entry of entries) {
      if (entry.format !== 'jsonl') {
        const row = getSessionRow(entry.sessionId)
        if (!row) {
          stmts!.insertSession.run(
            entry.sessionId,
            entry.path,
            'json',
            entry.size,
            entry.mtimeMs,
            0,
            0,
            null,
            1,
            'ready',
            0,
            0,
            Date.now(),
            null
          )
        }
        continue
      }
      const row = getSessionRow(entry.sessionId)
      if (!row || row.build_state !== 'ready' || row.file_size !== entry.size || row.file_mtime_ms !== entry.mtimeMs) {
        pending.push(entry)
      }
    }
    // 最近活跃的会话优先
    pending.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const startedAt = Date.now()
    let files = 0
    let bytes = 0
    let idx = 0
    while (idx < pending.length) {
      if (files >= BACKFILL_ROUND_FILES || bytes >= BACKFILL_ROUND_BYTES || Date.now() - startedAt >= BACKFILL_ROUND_BUDGET_MS) {
        break
      }
      const entry = pending[idx]
      idx += 1
      try {
        const outcome = await indexSessionFile(entry.sessionId, entry.path, {
          maxMs: 80,
          maxBytes: Math.max(256 * 1024, BACKFILL_ROUND_BYTES - bytes)
        })
        bytes += outcome.bytesProcessed
        if (!outcome.finished) more = true
      } catch (err) {
        lastErrorState = err instanceof Error ? err.message : String(err)
      }
      files += 1
      await yieldToEventLoop()
    }
    if (idx < pending.length) more = true
    if (idx > 0) {
      console.log(
        `[transcriptIndex] 回填推进：本轮 ${files} 个会话 / ${(bytes / 1048576).toFixed(1)}MB，剩余待处理 ${Math.max(0, pending.length - idx)}`
      )
    }
    if (!more) indexState = 'ready'
  } catch (err) {
    lastErrorState = err instanceof Error ? err.message : String(err)
  } finally {
    backfillRunning = false
  }
  scheduleNextBackfill(more)
}

/* -------------------------------------------------------------------------- */
/* 查询：索引候选 → 回读校验 → 片段                                            */
/* -------------------------------------------------------------------------- */

async function readLineAt(
  filePath: string,
  offset: number,
  length: number,
  handles: Map<string, FileHandle>
): Promise<string | null> {
  if (offset < 0 || length <= 0 || length > MAX_LINE_BYTES) return null
  let handle = handles.get(filePath)
  if (!handle) {
    try {
      handle = await open(filePath, 'r')
    } catch {
      return null
    }
    handles.set(filePath, handle)
  }
  try {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, offset)
    if (bytesRead <= 0) return null
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return null
  }
}

async function closeHandles(handles: Map<string, FileHandle>): Promise<void> {
  for (const handle of handles.values()) {
    await handle.close().catch(() => {})
  }
  handles.clear()
}

interface VerifiedHit extends TranscriptSearchMatch {}

/** 对 FTS 候选行回读文件做精确校验（FTS 只保证是超集） */
async function verifyCandidates(
  candidates: FtsCandidateRow[],
  filePaths: Map<string, string>,
  q: string,
  qLen: number
): Promise<VerifiedHit[]> {
  const out: VerifiedHit[] = []
  const handles = new Map<string, FileHandle>()
  try {
    for (const c of candidates) {
      const filePath = filePaths.get(c.session_id)
      if (!filePath) continue
      const raw = await readLineAt(filePath, c.byte_offset, c.byte_len, handles)
      if (!raw) continue
      const item = parseItemLine(raw)
      if (!item) continue
      const text = extractItemText(item)
      if (!text) continue
      const idx = text.toLowerCase().indexOf(q)
      if (idx < 0) continue
      out.push({
        sessionId: c.session_id,
        index: c.msg_index,
        kind: c.kind as IndexedKind,
        ...(typeof c.ts === 'number' ? { at: c.ts } : {}),
        ...(c.item_id ? { itemId: c.item_id } : {}),
        ...(c.tool_title ? { toolTitle: c.tool_title } : {}),
        snippet: snippetAt(text, idx, qLen),
        chars: text.length
      })
    }
  } finally {
    await closeHandles(handles)
  }
  return out
}

function queryFtsCandidates(
  ftsQuery: string,
  sessionIds: string[],
  kinds: ReadonlyArray<IndexedKind>
): { rows: FtsCandidateRow[]; capped: boolean; failedSessions: string[] } {
  if (!db) return { rows: [], capped: false, failedSessions: [] }
  const conn = db
  const rows: FtsCandidateRow[] = []
  const failedSessions: string[] = []
  let capped = false
  for (let i = 0; i < sessionIds.length; i += IN_CHUNK_SIZE) {
    const chunk = sessionIds.slice(i, i + IN_CHUNK_SIZE)
    const idPlaceholders = chunk.map(() => '?').join(',')
    const kindPlaceholders = kinds.map(() => '?').join(',')
    // 注意：FTS5 的 MATCH 左值必须写**表名**（别名会报 `no such column: f`）
    const sql = `SELECT m.session_id, m.msg_index, m.kind, m.ts, m.item_id, m.tool_title,
                        m.byte_offset, m.byte_len, m.chars
                 FROM messages_fts
                 JOIN messages m ON m.id = messages_fts.rowid
                 JOIN sessions s ON s.session_id = m.session_id AND s.generation = m.generation
                 WHERE messages_fts MATCH ?
                   AND m.kind IN (${kindPlaceholders})
                   AND m.session_id IN (${idPlaceholders})
                 ORDER BY m.session_id, m.msg_index
                 LIMIT ?`
    const params = [ftsQuery, ...kinds, ...chunk, FTS_CANDIDATE_LIMIT + 1]
    try {
      const got = conn.prepare(sql).all(...params) as unknown as FtsCandidateRow[]
      if (got.length > FTS_CANDIDATE_LIMIT) {
        capped = true
        rows.push(...got.slice(0, FTS_CANDIDATE_LIMIT))
      } else {
        rows.push(...got)
      }
    } catch (err) {
      // 运行期 FTS 报错（索引损坏 / SQL 失败）：绝不静默返回空候选（那会被当成「无命中」），
      // 记录错误并把该 chunk 的会话标记为失败 → 调用方回退文件扫描。
      lastErrorState = err instanceof Error ? err.message : String(err)
      failedSessions.push(...chunk)
    }
  }
  return { rows, capped, failedSessions }
}

interface ScanOptions {
  kinds: Set<IndexedKind>
  limit: number
  regex: boolean
  maxBytes: number
  timeBudgetMs: number
}

function matchText(text: string, q: string, regex: RegExp | null): { idx: number; qLen: number } | null {
  if (!text) return null
  if (regex) {
    const m = regex.exec(text)
    if (!m) return null
    return { idx: m.index, qLen: Math.max(1, m[0].length) }
  }
  const idx = text.toLowerCase().indexOf(q)
  if (idx < 0) return null
  return { idx, qLen: q.length }
}

async function scanJsonlFile(
  sessionId: string,
  filePath: string,
  q: string,
  regex: RegExp | null,
  options: ScanOptions,
  startedAt: number,
  budget: { bytes: number; timeMs: number }
): Promise<{ matches: TranscriptSearchMatch[]; truncated: boolean }> {
  const matches: TranscriptSearchMatch[] = []
  let truncated = false
  const maxMatches = Math.max(options.limit * 4, 100)
  let handle: FileHandle | null = null
  try {
    handle = await open(filePath, 'r')
    const st = await handle.stat()
    const fileSize = st.size
    const metaLineEnd = await readMetaLineEnd(filePath)
    if (metaLineEnd <= 0) return { matches, truncated: false }
    let readPos = metaLineEnd
    let carry: Buffer = Buffer.alloc(0)
    let carryOffset = metaLineEnd
    let msgIndex = 0
    let bytesRead = 0
    const maxBytes = Math.min(fileSize, options.maxBytes)

    for (;;) {
      if (readPos < fileSize) {
        if (Date.now() - startedAt >= options.timeBudgetMs || budget.bytes + bytesRead >= maxBytes) {
          truncated = true
          break
        }
        const toRead = Math.min(SCAN_CHUNK_BYTES, fileSize - readPos)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead: n } = await handle.read(buf, 0, toRead, readPos)
        if (n <= 0) break
        readPos += n
        bytesRead += n
        const chunk = Buffer.from(buf.subarray(0, n))
        carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
      }
      const { lines } = splitCompleteLines(carry, carryOffset)
      if (lines.length === 0) {
        if (carry.length > MAX_LINE_BYTES) {
          carryOffset = readPos
          carry = Buffer.alloc(0)
        }
        if (readPos >= fileSize) break
        continue
      }
      let lastEnd = carryOffset
      for (const line of lines) {
        lastEnd = line.offset + line.length + 1
        const item = parseItemLine(line.raw)
        if (!item || !isIndexedKind(item.kind)) continue
        const currentIndex = msgIndex
        msgIndex += 1
        if (!options.kinds.has(item.kind)) continue
        const text = extractItemText(item)
        const hit = matchText(text, q, regex)
        if (!hit) continue
        matches.push({
          sessionId,
          index: currentIndex,
          kind: item.kind,
          ...(typeof item.at === 'number' ? { at: item.at } : {}),
          ...(typeof item.id === 'string' ? { itemId: item.id } : {}),
          ...(typeof item.toolCall?.title === 'string' ? { toolTitle: item.toolCall.title } : {}),
          snippet: snippetAt(text, hit.idx, hit.qLen),
          chars: text.length
        })
        if (matches.length >= maxMatches) {
          truncated = true
          return { matches, truncated }
        }
      }
      if (lastEnd > carryOffset) {
        const drop = lastEnd - carryOffset
        carry = drop < carry.length ? Buffer.from(carry.subarray(drop)) : Buffer.alloc(0)
        carryOffset = lastEnd
      }
      if (readPos >= fileSize && carry.length === 0) break
    }
    budget.bytes += bytesRead
  } catch {
    /* 单个文件扫描失败不影响其它会话 */
  } finally {
    await handle?.close().catch(() => {})
  }
  return { matches, truncated }
}

async function scanLegacyJsonFile(
  sessionId: string,
  filePath: string,
  q: string,
  regex: RegExp | null,
  options: ScanOptions
): Promise<{ matches: TranscriptSearchMatch[]; truncated: boolean }> {
  const matches: TranscriptSearchMatch[] = []
  let truncated = false
  const maxMatches = Math.max(options.limit * 4, 100)
  try {
    const st = await stat(filePath)
    if (st.size > options.maxBytes) return { matches, truncated: true }
    const handle = await open(filePath, 'r')
    let raw = ''
    try {
      const buf = Buffer.allocUnsafe(st.size)
      const { bytesRead } = await handle.read(buf, 0, st.size, 0)
      raw = buf.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close().catch(() => {})
    }
    const parsed = JSON.parse(raw) as { items?: Array<Record<string, unknown>> }
    const items = Array.isArray(parsed?.items) ? parsed.items : []
    let msgIndex = 0
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const kind = (item as { kind?: unknown }).kind
      if (!isIndexedKind(kind)) continue
      const currentIndex = msgIndex
      msgIndex += 1
      if (!options.kinds.has(kind)) continue
      const text = extractItemText(item as never)
      const hit = matchText(text, q, regex)
      if (!hit) continue
      const rec = item as { id?: unknown; at?: unknown; toolCall?: { title?: unknown } }
      matches.push({
        sessionId,
        index: currentIndex,
        kind,
        ...(typeof rec.at === 'number' ? { at: rec.at } : {}),
        ...(typeof rec.id === 'string' ? { itemId: rec.id } : {}),
        ...(typeof rec.toolCall?.title === 'string' ? { toolTitle: rec.toolCall.title } : {}),
        snippet: snippetAt(text, hit.idx, hit.qLen),
        chars: text.length
      })
      if (matches.length >= maxMatches) {
        truncated = true
        break
      }
    }
  } catch {
    /* ignore */
  }
  return { matches, truncated }
}

async function scanSessions(
  sessionIds: string[],
  query: string,
  options: ScanOptions
): Promise<TranscriptSearchResult> {
  const q = query.trim().toLowerCase()
  let regex: RegExp | null = null
  if (options.regex) {
    try {
      regex = new RegExp(query, 'i')
    } catch {
      regex = null
    }
  }
  const startedAt = Date.now()
  const budget = { bytes: 0, timeMs: options.timeBudgetMs }
  const matches: TranscriptSearchMatch[] = []
  let truncated = false
  for (const sessionId of sessionIds) {
    const file = await resolveSessionFile(sessionId)
    if (!file) continue
    const outcome =
      file.format === 'jsonl'
        ? await scanJsonlFile(sessionId, file.path, q, regex, options, startedAt, budget)
        : await scanLegacyJsonFile(sessionId, file.path, q, regex, options)
    if (outcome.truncated) truncated = true
    matches.push(...outcome.matches)
    if (matches.length >= Math.max(options.limit * 4, 100)) {
      truncated = true
      break
    }
    if (Date.now() - startedAt >= options.timeBudgetMs) {
      truncated = true
      break
    }
  }
  const total = matches.length
  const sliced = matches.slice(0, options.limit)
  return { used: 'scan', matches: sliced, total, truncated: truncated || total > sliced.length, pendingSessions: 0 }
}

/**
 * 判断某会话能否走 FTS：索引 ready 且与磁盘一致；文件只增长且增量很小（≤2MB）时就地补齐再判定。
 * 返回可用则给出文件路径；否则返回 null（调用方回退扫描，并已安排后台补索引）。
 */
async function ensureFreshForQuery(
  sessionId: string,
  filePath: string
): Promise<string | null> {
  let row = getSessionRow(sessionId)
  if (!row || row.file_format !== 'jsonl') {
    notifyTranscriptChanged(sessionId)
    return null
  }
  let st: { size: number; mtimeMs: number }
  try {
    st = await stat(filePath)
  } catch {
    return null
  }
  const size = st.size
  const mtimeMs = Math.round(st.mtimeMs)
  if (row.build_state === 'ready' && row.file_size === size && row.file_mtime_ms === mtimeMs) return filePath
  if (
    row.build_state === 'ready' &&
    size > row.indexed_offset &&
    size - row.indexed_offset <= INDEX_TAIL_CATCHUP_MAX_BYTES
  ) {
    try {
      await indexSessionFile(sessionId, filePath, {
        maxMs: INDEX_TAIL_CATCHUP_MAX_MS,
        maxBytes: INDEX_TAIL_CATCHUP_MAX_BYTES
      })
    } catch {
      /* ignore */
    }
    row = getSessionRow(sessionId)
    try {
      const st2 = await stat(filePath)
      if (
        row &&
        row.build_state === 'ready' &&
        row.file_size === st2.size &&
        row.file_mtime_ms === Math.round(st2.mtimeMs)
      ) {
        return filePath
      }
    } catch {
      /* ignore */
    }
  }
  // 其余情况（未索引 / 重建中 / 文件被重写）：后台补，本次回退扫描
  notifyTranscriptChanged(sessionId)
  return null
}

/**
 * 在给定会话集合里检索原始历史消息（`mir_history_search` 的底层）。
 * 优先走 FTS（候选）→ 回读校验；未就绪/不可表达/正则 → 回退逐行扫描。
 * 返回的 `matches` 按传入 `sessionIds` 的顺序、同会话内 `index` 升序。
 */
export async function searchTranscriptSessions(
  sessionIds: string[],
  query: string,
  options: TranscriptSearchOptions = {}
): Promise<TranscriptSearchResult> {
  const kindsList = (options.kinds && options.kinds.length > 0 ? options.kinds : INDEXED_KINDS).filter(isIndexedKind)
  const kinds = new Set<IndexedKind>(kindsList.length > 0 ? kindsList : INDEXED_KINDS)
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const q = query.trim().toLowerCase()
  const empty: TranscriptSearchResult = { used: 'scan', matches: [], total: 0, truncated: false, pendingSessions: 0 }
  if (!q) return empty
  const ids = [...new Set(sessionIds.filter((id) => id && SAFE_ID_RE.test(id)))]
  if (ids.length === 0) return empty

  const scanOpts: ScanOptions = {
    kinds,
    limit,
    regex: options.regex === true,
    maxBytes: options.maxBytes ?? SCAN_DEFAULT_MAX_BYTES,
    timeBudgetMs: options.timeBudgetMs ?? SCAN_DEFAULT_TIME_BUDGET_MS
  }

  if (!isTranscriptIndexEnabled() || scanOpts.regex) {
    return scanSessions(ids, query, scanOpts)
  }
  const ftsQuery = buildFtsQuery(query)
  if (!ftsQuery) return scanSessions(ids, query, scanOpts)

  const ftsSessions: string[] = []
  const scanIds: string[] = []
  const filePaths = new Map<string, string>()
  let pendingSessions = 0
  for (const id of ids) {
    const file = await resolveSessionFile(id)
    if (!file || file.format !== 'jsonl') {
      scanIds.push(id)
      pendingSessions += 1
      continue
    }
    const ready = await ensureFreshForQuery(id, file.path)
    if (ready) {
      ftsSessions.push(id)
      filePaths.set(id, ready)
    } else {
      scanIds.push(id)
      pendingSessions += 1
    }
  }

  const ftsQueryResult =
    ftsSessions.length > 0
      ? queryFtsCandidates(ftsQuery, ftsSessions, [...kinds])
      : { rows: [], capped: false, failedSessions: [] }
  const { rows, capped, failedSessions } = ftsQueryResult
  // 两种退化都必须退回文件扫描，绝不静默漏检：
  // 1) 运行期 FTS 报错（failedSessions）；
  // 2) 候选被 LIMIT 截断（capped：高频词下按 session_id 字母序截断会漏掉后面的会话）。
  const failedSet = new Set(failedSessions)
  const degraded = capped ? [...ftsSessions] : ftsSessions.filter((id) => failedSet.has(id))
  if (degraded.length > 0) {
    for (const id of degraded) {
      filePaths.delete(id)
      scanIds.push(id)
      pendingSessions += 1
    }
    const remaining = ftsSessions.filter((id) => !degraded.includes(id))
    ftsSessions.length = 0
    ftsSessions.push(...remaining)
  }
  const usableRows = ftsSessions.length > 0 ? rows.filter((r) => ftsSessions.includes(r.session_id)) : []
  // 按传入 sessionIds 的顺序 + 会话内 msg_index 排序
  const order = new Map(ids.map((id, i) => [id, i]))
  usableRows.sort((a, b) => {
    const ao = order.get(a.session_id) ?? 1e9
    const bo = order.get(b.session_id) ?? 1e9
    if (ao !== bo) return ao - bo
    return a.msg_index - b.msg_index
  })
  const verified = usableRows.length > 0 ? await verifyCandidates(usableRows, filePaths, q, q.length) : []

  let scanResult: TranscriptSearchResult | null = null
  if (scanIds.length > 0) {
    scanResult = await scanSessions(scanIds, query, { ...scanOpts, limit })
  }

  const merged: TranscriptSearchMatch[] = []
  for (const id of ids) {
    if (order.has(id) && ftsSessions.includes(id)) {
      for (const m of verified) if (m.sessionId === id) merged.push(m)
    } else if (scanResult) {
      for (const m of scanResult.matches) if (m.sessionId === id) merged.push(m)
    }
  }
  const total = verified.length + (scanResult?.total ?? 0)
  const truncated = capped || (scanResult?.truncated ?? false) || merged.length > limit || total > merged.length
  const sliced = merged.slice(0, limit)
  const used: TranscriptSearchResult['used'] =
    ftsSessions.length > 0 && scanIds.length > 0 ? 'mixed' : ftsSessions.length > 0 ? 'fts' : 'scan'
  return { used, matches: sliced, total, truncated, pendingSessions }
}

/* -------------------------------------------------------------------------- */
/* 与 queryHistory 对接（保持旧语义）                                           */
/* -------------------------------------------------------------------------- */

function listSessionIdsFromDir(): string[] {
  // 同步版本只在极少数路径（未传 sessionIds）使用；调用方基本都会传候选集合
  return []
}

/**
 * `queryHistory` 的 content 命中来源：优先走索引，未索引/不可用/不可表达时回退旧的文件扫描
 * （`fallback` 由调用方注入 `chatStore.searchChatContentsMap`，避免本模块依赖 electron）。
 *
 * 语义与旧实现一致：只匹配 `user` / `agent` 文本，每个会话只返回**文件顺序第一条**命中的 snippet。
 */
export async function searchChatContentsMapIndexed(
  query: string,
  sessionIds: Iterable<string> | undefined,
  fallback: TranscriptFallbackSearch
): Promise<Map<string, { snippet: string; updatedAt: number }>> {
  const q = query.trim().toLowerCase()
  const out = new Map<string, { snippet: string; updatedAt: number }>()
  if (!q) return out
  if (!isTranscriptIndexEnabled()) return fallback(query, sessionIds)
  const ftsQuery = buildFtsQuery(query)
  if (!ftsQuery) return fallback(query, sessionIds)

  let ids: string[]
  if (sessionIds) {
    ids = [...new Set(Array.from(sessionIds).filter((id) => Boolean(id && SAFE_ID_RE.test(id))))]
  } else {
    const entries = await listChatDirEntries()
    ids = entries.map((e) => e.sessionId)
  }
  if (ids.length === 0) return out

  const ftsSessions: string[] = []
  const filePaths = new Map<string, string>()
  const others: string[] = []
  for (const id of ids) {
    const file = await resolveSessionFile(id)
    if (!file || file.format !== 'jsonl') {
      others.push(id)
      continue
    }
    const ready = await ensureFreshForQuery(id, file.path)
    if (ready) {
      ftsSessions.push(id)
      filePaths.set(id, ready)
    } else {
      others.push(id)
    }
  }

  if (ftsSessions.length > 0) {
    const { rows, capped, failedSessions } = queryFtsCandidates(ftsQuery, ftsSessions, ['user', 'agent'])
    // 运行期 FTS 报错 或 候选被 LIMIT 截断（按 session_id 字母序截断会漏后面的会话）→
    // 相关会话退回旧的文件扫描（fallback），保证与旧实现一致的「不漏检」。
    const failedSet = new Set(failedSessions)
    const degraded = capped ? [...ftsSessions] : ftsSessions.filter((id) => failedSet.has(id))
    for (const id of degraded) {
      filePaths.delete(id)
      others.push(id)
    }
    const remaining = capped ? [] : ftsSessions.filter((id) => !degraded.includes(id))
    if (remaining.length > 0) {
      const verified = await verifyCandidates(
        rows.filter((r) => remaining.includes(r.session_id)),
        filePaths,
        q,
        q.length
      )
      for (const hit of verified) {
        if (out.has(hit.sessionId)) continue
        const row = getSessionRow(hit.sessionId)
        out.set(hit.sessionId, { snippet: hit.snippet, updatedAt: row?.indexed_at ?? Date.now() })
      }
    }
  }
  if (others.length > 0) {
    try {
      const fb = await fallback(query, others)
      for (const [id, match] of fb) {
        if (!out.has(id)) out.set(id, match)
      }
    } catch {
      /* 回退失败不影响已命中的索引结果 */
    }
  }
  return out
}

/* 保留一个占位导出，避免 tree-shake 误删（供后续 UI 面板用） */
export const __transcriptIndexInternals = { listSessionIdsFromDir }
