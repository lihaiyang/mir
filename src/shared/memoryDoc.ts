/**
 * 跨会话长期知识库的**纯文档层**（零 electron / 零 fs / 零 Buffer，渲染进程与主进程共用）。
 *
 * 为什么单独抽一层：
 * - `src/main/assistant/memory.ts` 的 `inspect()`（预算统计）与 `remember()`（分类插入）、
 *   `forget()`（删行 + 空行折叠）是**注入 system prompt 的格式真相**，知识库界面必须与之逐字段等价，
 *   但渲染进程不能 import 主进程模块（会拖进 node:fs）；
 * - 所以这里实现同一套口径的纯函数版本，并由 `scripts/memory-library-selftest.mjs` 做
 *   **等价性自证**（同一批样例分别过本文件与 `createMemoryStore().inspect()` 逐字段比对）。
 *   若将来 `memory.ts` 的口径变了而这里没跟上，自测会直接变红。
 *
 * 口径约定（与 memory.ts 严格对齐）：
 * - **条目** = 非空且不以 `#` 开头的行（`memory.ts:116-125` `countEntries`）；
 * - `chars` = 全文（去掉末尾那一个 `\n` 后）的 Unicode code point 数（`memory.ts:128-130`）；
 * - `entries` = 上述条目行数；`longestEntryChars` = 最长条目行的 code point 数；
 * - 90% 软告警与 `overBudget` 判定见 `memory.ts:153-166`；
 * - 落盘归一化见 `memory.ts:235-243`（`write()`）。
 *
 * 本文件同时承载「知识库 IPC 契约」类型（索引 / 归档文档 / 条目操作结果），
 * 供主进程、preload、渲染进程与自测共用同一份类型定义。
 */
import { DEFAULT_HARNESS_MEMORY_CONFIG } from './harness'

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

export interface MemoryBudget {
  maxChars: number
  maxEntries: number
  maxEntryChars: number
}

/**
 * 额度语义的单一真相：**`0` 表示该项不限**。
 *
 * 为什么不能直接写 `chars > budget.maxChars`：配置里填 `0`（不限）时，
 * `chars > 0` 会把**每一条**都判成超限，直接变成「什么都写不进」的反直觉行为。
 * 两边（`src/shared/memoryDoc.ts` 与 `src/main/assistant/memory.ts`）必须用同一口径。
 */
export const MEMORY_BUDGET_UNLIMITED = 0

/** 是否超出上限（`limit <= 0` 视为不限，恒不超限） */
export function memoryBudgetExceeds(value: number, limit: number): boolean {
  return limit > 0 && value > limit
}

/** 是否到达 90% 软告警阈值（`limit <= 0` 视为不限，恒不告警） */
export function memoryBudgetNearLimit(value: number, limit: number): boolean {
  return limit > 0 && value >= Math.ceil(limit * 0.9)
}

/** 把额度数值渲染成文案：`0` → 「不限」，其余原样 */
export function memoryLimitText(limit: number): string {
  return limit > 0 ? String(limit) : '不限'
}

export const MEMORY_DOC_DEFAULT_HEADER = '# Mirai Memory\n'
/** `memory.ts:112` 的默认归档建议文案（warnings 里会用） */
export const MEMORY_DOC_ARCHIVE_ADVICE = '建议将长流程移至归档（mir_memory_archive）'
/** `projectMemory.ts:80` 的项目记忆归档建议文案（warnings 里会用） */
export const MEMORY_DOC_PROJECT_ARCHIVE_ADVICE = '建议精简条目（项目记忆预算更紧）'

/** Unicode code point 计数（与 `memory.ts:96-98` 的 `codePoints()` 等价） */
export function countMemoryCodePoints(text: string): number {
  return [...text].length
}

/** 换行归一（与 `memory.ts:100-102` 的 `normalizeText()` 等价，只处理 CRLF） */
export function normalizeMemoryText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function utf8ByteLength(text: string): number {
  // TextEncoder 在 Node 与浏览器都可用；结果与 Buffer.byteLength(text, 'utf8') 相同。
  return new TextEncoder().encode(text).length
}

/**
 * 落盘归一化（与 `memory.ts:235-243` 的 `write()` 完全一致）：
 * 全空白 → 空串；否则保证以单个 `\n` 结尾。
 */
export function normalizeMemoryFileContent(content: string): string {
  const normalized = normalizeMemoryText(content)
  if (!normalized.trim()) return ''
  return normalized.endsWith('\n') ? normalized : `${normalized}\n`
}

/* -------------------------------------------------------------------------- */
/* 预算统计（与 memory.ts inspect() 逐字段等价）                                */
/* -------------------------------------------------------------------------- */

export interface MemoryDocStats {
  chars: number
  bytes: number
  entries: number
  maxChars: number
  maxEntries: number
  maxEntryChars: number
  longestEntryChars: number
  overBudget: boolean
  warnings: string[]
}

export function inspectMemoryDoc(
  content: string,
  budget: MemoryBudget,
  opts?: { archiveAdvice?: string }
): MemoryDocStats {
  const source = normalizeMemoryText(content)
  const counted = source.endsWith('\n') ? source.slice(0, -1) : source
  const chars = countMemoryCodePoints(counted)
  const bytes = utf8ByteLength(source)
  const lines = source.split('\n')

  let entries = 0
  let longestEntryChars = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    entries += 1
    const len = countMemoryCodePoints(line)
    if (len > longestEntryChars) longestEntryChars = len
  }

  const archiveAdvice = opts?.archiveAdvice ?? MEMORY_DOC_ARCHIVE_ADVICE
  const warnings: string[] = []
  if (memoryBudgetNearLimit(chars, budget.maxChars)) {
    warnings.push(`记忆总长度 ${chars}/${budget.maxChars} 字符，${archiveAdvice}`)
  }
  if (memoryBudgetNearLimit(entries, budget.maxEntries)) {
    warnings.push(`记忆条目数 ${entries}/${budget.maxEntries}，建议合并或归档`)
  }
  if (memoryBudgetNearLimit(longestEntryChars, budget.maxEntryChars)) {
    warnings.push(`最长单条记忆 ${longestEntryChars}/${budget.maxEntryChars} 字符`)
  }

  const overBudget =
    memoryBudgetExceeds(chars, budget.maxChars) ||
    memoryBudgetExceeds(entries, budget.maxEntries) ||
    memoryBudgetExceeds(longestEntryChars, budget.maxEntryChars)

  return {
    chars,
    bytes,
    entries,
    maxChars: budget.maxChars,
    maxEntries: budget.maxEntries,
    maxEntryChars: budget.maxEntryChars,
    longestEntryChars,
    overBudget,
    warnings
  }
}

/* -------------------------------------------------------------------------- */
/* 解析                                                                        */
/* -------------------------------------------------------------------------- */

export interface MemoryDocEntry {
  /** 在文件里的 0-based 行号（`applyEntryOp` 的唯一稳定定位键） */
  lineIndex: number
  /** 原始整行（未 trim，含缩进与 bullet） */
  raw: string
  /** 展示 / 比对用文本：去掉 bullet 前缀后的 trim 文本 */
  text: string
  /** bullet 前缀（含缩进），如 `- `；无 bullet 时为空串 */
  bullet: string
}

export interface MemoryDocSection {
  /** `## ` 后的章节名 */
  heading: string
  /** 标题所在行号 */
  lineIndex: number
  entries: MemoryDocEntry[]
}

export interface MemoryDoc {
  /** 第一个 `# ` 标题（无则 null） */
  title: string | null
  titleLineIndex: number
  sections: MemoryDocSection[]
  /** 落在任何 `## ` 之前（或 `# ` 之后）的条目 */
  loose: MemoryDocEntry[]
}

const BULLET_PREFIX_RE = /^(\s*)([-*+]\s+)([\s\S]*)$/

function toEntry(lineIndex: number, raw: string): MemoryDocEntry {
  const m = BULLET_PREFIX_RE.exec(raw)
  if (m) return { lineIndex, raw, bullet: `${m[1]}${m[2]}`, text: m[3].trim() }
  return { lineIndex, raw, bullet: '', text: raw.trim() }
}

export function parseMemoryDoc(content: string): MemoryDoc {
  const lines = normalizeMemoryText(content).split('\n')
  const sections: MemoryDocSection[] = []
  const loose: MemoryDocEntry[] = []
  let title: string | null = null
  let titleLineIndex = -1
  let current: MemoryDocSection | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (trimmed.startsWith('## ')) {
      current = { heading: trimmed.slice(3).trim(), lineIndex: i, entries: [] }
      sections.push(current)
      continue
    }
    if (trimmed.startsWith('# ')) {
      if (title === null) {
        title = trimmed.slice(2).trim()
        titleLineIndex = i
      }
      current = null
      continue
    }
    // 其它 `#` 开头（`###`、`#`）与空行都不是条目（与 countEntries 口径一致）
    if (!trimmed || trimmed.startsWith('#')) continue
    const entry = toEntry(i, raw)
    if (current) current.entries.push(entry)
    else loose.push(entry)
  }

  return { title, titleLineIndex, sections, loose }
}

/** 全部条目（loose + 各章节，按文件行号升序） */
export function flattenMemoryEntries(doc: MemoryDoc): MemoryDocEntry[] {
  const all: MemoryDocEntry[] = [...doc.loose]
  for (const section of doc.sections) all.push(...section.entries)
  return all.sort((a, b) => a.lineIndex - b.lineIndex)
}

/* -------------------------------------------------------------------------- */
/* 条目级操作                                                                  */
/* -------------------------------------------------------------------------- */

export interface MemoryEntryOp {
  kind: 'add' | 'update' | 'delete'
  /** add 时的目标章节名（缺省追加到文末）；update/delete 时忽略 */
  section?: string
  /** update / delete 的目标行号（来自 parseMemoryDoc 的 entry.lineIndex） */
  lineIndex?: number
  /** 乐观锁：与目标条目当前 text 不一致则返回冲突，不写 */
  expectedText?: string
  /** add / update 的新文本（单行，禁止换行） */
  text?: string
}

export type MemoryEntryOpResult =
  | { ok: true; content: string }
  | { ok: false; conflict: boolean; reason: string }

/**
 * 在文档上应用一个条目级操作，返回**整篇新内容**（未落盘）。
 *
 * - `update`：只替换该行文本，保留原 bullet 前缀（`- ` / `* ` / 缩进）；
 * - `delete`：删行后 `\n{3,} → \n\n`，与 `forget()`（`memory.ts:344`）逐字节一致（保留空 `## ` 标题）；
 * - `add`：复用 `remember()` 的分类插入算法（`memory.ts:282-298`）。
 *
 * 拒绝多行文本：`memory.ts` 的条目是**单行**语义（`promptSlice` 按行判定条目，
 * `memory.ts:187-196`），插入换行会把后半段算成新条目并打破预算统计。
 */
export function applyEntryOp(
  content: string,
  op: MemoryEntryOp,
  opts?: { header?: string }
): MemoryEntryOpResult {
  const source = normalizeMemoryText(content)
  const header = opts?.header ?? MEMORY_DOC_DEFAULT_HEADER

  if (op.kind === 'add') {
    const rawText = (op.text ?? '').trim()
    if (!rawText) return { ok: false, conflict: false, reason: 'empty-text' }
    if (/[\r\n]/.test(rawText)) return { ok: false, conflict: false, reason: 'multiline-text' }
    const bullet = /^[-*+]\s+/.test(rawText) ? rawText : `- ${rawText}`
    const category = op.section?.trim()

    let candidate: string
    if (!source.trim()) {
      // header 为空（归档文件无固定标题）时不补空行，避免写出以 `\n` 开头的文件
      const lead = header ? `${header}\n` : ''
      candidate = category ? `${lead}## ${category}\n\n${bullet}\n` : `${lead}${bullet}\n`
    } else if (category) {
      const lines = source.split('\n')
      const heading = `## ${category}`
      const idx = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase())
      if (idx >= 0) {
        let insertAt = idx + 1
        while (insertAt < lines.length && !lines[insertAt].trim().startsWith('## ')) {
          insertAt += 1
        }
        while (insertAt > idx + 1 && !lines[insertAt - 1].trim()) {
          insertAt -= 1
        }
        lines.splice(insertAt, 0, bullet)
        candidate = lines.join('\n')
      } else {
        candidate = `${source.trimEnd()}\n\n${heading}\n\n${bullet}\n`
      }
    } else {
      candidate = `${source.trimEnd()}\n${bullet}\n`
    }
    return { ok: true, content: normalizeMemoryFileContent(candidate) }
  }

  const lineIndex = op.lineIndex
  if (typeof lineIndex !== 'number' || !Number.isInteger(lineIndex) || lineIndex < 0) {
    return { ok: false, conflict: false, reason: 'invalid-line' }
  }
  const lines = source.split('\n')
  if (lineIndex >= lines.length) return { ok: false, conflict: false, reason: 'out-of-range' }

  const raw = lines[lineIndex]
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('#')) {
    return { ok: false, conflict: false, reason: 'not-an-entry' }
  }
  const entry = toEntry(lineIndex, raw)
  if (op.expectedText !== undefined && op.expectedText !== entry.text) {
    return { ok: false, conflict: true, reason: 'entry-changed' }
  }

  if (op.kind === 'delete') {
    const kept = lines.slice(0, lineIndex).concat(lines.slice(lineIndex + 1))
    return {
      ok: true,
      content: normalizeMemoryFileContent(kept.join('\n').replace(/\n{3,}/g, '\n\n'))
    }
  }

  const nextText = (op.text ?? '').trim()
  if (!nextText) return { ok: false, conflict: false, reason: 'empty-text' }
  if (/[\r\n]/.test(nextText)) return { ok: false, conflict: false, reason: 'multiline-text' }
  const next = lines.slice()
  next[lineIndex] = `${entry.bullet}${nextText}`
  return { ok: true, content: normalizeMemoryFileContent(next.join('\n')) }
}

/* -------------------------------------------------------------------------- */
/* 全文检索                                                                    */
/* -------------------------------------------------------------------------- */

export interface MemorySearchHit {
  lineIndex: number
  /** 命中在**该行**内的起止偏移（code unit，可直接切字符串） */
  start: number
  end: number
}

/** 纯文本、大小写不敏感的逐行检索（无正则、无回溯风险）。 */
export function searchMemory(text: string, query: string): MemorySearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const lines = normalizeMemoryText(text).split('\n')
  const hits: MemorySearchHit[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lower = line.toLowerCase()
    let from = 0
    for (;;) {
      const at = lower.indexOf(q, from)
      if (at < 0) break
      hits.push({ lineIndex: i, start: at, end: Math.min(at + q.length, line.length) })
      from = at + Math.max(1, q.length)
    }
  }
  return hits
}

export interface MemoryHighlightSegment {
  text: string
  hit: boolean
}

/**
 * 把一行切成「命中 / 未命中」片段（渲染侧 `v-for` 渲染 `<mark>`，**禁止 v-html**）。
 */
export function splitHighlightSegments(text: string, query: string): MemoryHighlightSegment[] {
  const q = query.trim().toLowerCase()
  if (!q || !text) return [{ text, hit: false }]
  const lower = text.toLowerCase()
  const segments: MemoryHighlightSegment[] = []
  let cursor = 0
  for (;;) {
    const at = lower.indexOf(q, cursor)
    if (at < 0) break
    if (at > cursor) segments.push({ text: text.slice(cursor, at), hit: false })
    const end = Math.min(at + q.length, text.length)
    segments.push({ text: text.slice(at, end), hit: true })
    cursor = end
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false })
  return segments.length > 0 ? segments : [{ text, hit: false }]
}

/* -------------------------------------------------------------------------- */
/* 归档标题 / 字面量换行检测                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 归档文件标题（归档**没有 frontmatter**，实测 28 个文件形态各异）：
 * 第一个 `# ` → 否则第一个 `## ` → 否则首个 bullet → 否则首个非空行；统一截断到 maxLen。
 */
export function memoryArchiveTitle(content: string, maxLen = 60): string {
  const lines = normalizeMemoryText(content).split('\n')
  const clip = (s: string): string => {
    const cps = [...s]
    return cps.length > maxLen ? `${cps.slice(0, maxLen).join('')}…` : s
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (t.startsWith('# ')) return clip(t.slice(2).trim())
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (t.startsWith('## ')) return clip(t.slice(3).trim())
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (/^[-*+]\s+/.test(t)) return clip(t.replace(/^[-*+]\s+/, '').trim())
  }
  for (const raw of lines) {
    const t = raw.trim()
    if (t) return clip(t)
  }
  return ''
}

/**
 * 字面量 `\n` 两字符处于**文档结构位**的模式：后面紧跟另一个 `\n` 转义、`#`（标题）、`-`/`*`（bullet）、空白或行尾。
 *
 * 为什么不直接 `content.includes('\\n')`：实测归档里还有 Windows 路径（`C:\new`）与
 * shell 格式串（`"%{http_code}\n"`）—— 那是**正常正文**，报「历史遗留换行」属于误报。
 */
const LITERAL_NEWLINE_STRUCTURAL_RE = /\\n(?=\\n|#|-|\*|\s|$)/

/**
 * 归档正文里是否存在**处于结构位的字面量 `\n` 两字符**（模型把换行写成转义序列的历史遗留）。
 *
 * 实测现网 28 个归档文件：宽口径（任意 `\n`）命中 3 个，其中 1 个（`release-hotupdate-verification.md`）
 * 是 shell 格式串误报；本口径命中 2 个（`daxiang-userscript-ui.md` / `user-pace-preference.md`），
 * 且不误报 `C:\new` 类 Windows 路径。
 *
 * 知识库必须原样呈现与回写，绝不自动"修好"（那是静默改写用户数据）。
 */
export function hasLiteralNewlineEscape(content: string): boolean {
  return LITERAL_NEWLINE_STRUCTURAL_RE.test(content)
}

/* -------------------------------------------------------------------------- */
/* 归档目录（温层）渲染                                                        */
/* -------------------------------------------------------------------------- */

export interface MemoryArchiveIndexItem {
  slug: string
  /** 归档标题（用 memoryArchiveTitle() 解析，缺省时回退 slug） */
  title?: string
  /** 归档文件 mtime（毫秒） */
  updatedAt: number
}

export interface MemoryArchiveIndexOptions {
  /** 最多列多少条；`0` = 不限（缺省取 DEFAULT_HARNESS_MEMORY_CONFIG.archiveIndex） */
  maxEntries?: number
  /** 整段渲染后的最大字符数（按 Unicode code point 算）；`0` = 不限 */
  maxChars?: number
  /** 段首标题（缺省 MEMORY_ARCHIVE_INDEX_HEADER） */
  header?: string
  /** 段尾汇总句（缺省 MEMORY_ARCHIVE_INDEX_OVERFLOW） */
  overflowHint?: string
}

export const MEMORY_ARCHIVE_INDEX_HEADER =
  '【可查的归档主题（温层目录，按最近更新排序）】下面是已归档的长内容，需要时用 mir_memory_archive read 按 slug 读取：'

export const MEMORY_ARCHIVE_INDEX_OVERFLOW =
  '… 还有 {count} 篇归档未列出，可用 mir_memory_archive list 查看'

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 归档目录行尾的 `mm-dd`（本地时间；非法 mtime 回退 `--`） */
export function formatArchiveIndexDate(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return '--'
  const date = new Date(updatedAt)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * 渲染「归档目录」注入段（温层：只列目录，正文不进来）。
 *
 * 口径：
 * - 按 `updatedAt` 降序（最近更新的先列），同时间按 slug 升序保证确定性；
 * - 每行 `- <slug> · <标题> · <mm-dd>`；
 * - **必须封顶**：条数上限（缺省 25）与整段字符上限（缺省 1200，含段首标题与汇总句），
 *   超出部分不列，改为段尾一行汇总「… 还有 N 篇归档未列出」；
 * - 没任何归档时返回空串（不注入空段）。
 */
export function renderMemoryArchiveIndex(
  items: readonly MemoryArchiveIndexItem[],
  opts: MemoryArchiveIndexOptions = {}
): string {
  const list = (items ?? []).filter((item) => item && typeof item.slug === 'string' && item.slug.trim())
  if (list.length === 0) return ''

  const maxEntries = opts.maxEntries ?? DEFAULT_HARNESS_MEMORY_CONFIG.archiveIndex.maxEntries
  const maxChars = opts.maxChars ?? DEFAULT_HARNESS_MEMORY_CONFIG.archiveIndex.maxChars
  const header = opts.header ?? MEMORY_ARCHIVE_INDEX_HEADER
  const overflowHint = opts.overflowHint ?? MEMORY_ARCHIVE_INDEX_OVERFLOW

  const sorted = [...list].sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.slug.localeCompare(b.slug)
  )
  const lineOf = (item: MemoryArchiveIndexItem): string => {
    const title = (item.title ?? '').trim() || item.slug
    return `- ${item.slug} · ${title} · ${formatArchiveIndexDate(item.updatedAt)}`
  }
  const renderBlock = (lines: string[], remaining: number): string => {
    const parts = [header, ...lines]
    if (remaining > 0) parts.push(overflowHint.replace('{count}', String(remaining)))
    return parts.join('\n')
  }

  // 条数上限：0 = 不限
  const entryCap = maxEntries > 0 ? Math.min(maxEntries, sorted.length) : sorted.length
  const shown: string[] = []
  for (const item of sorted) {
    if (shown.length >= entryCap) break
    const next = [...shown, lineOf(item)]
    const remaining = sorted.length - next.length
    // 字符上限按「渲染后整段」算（包含段首标题与可能要加的汇总句），0 = 不限
    if (maxChars > 0 && countMemoryCodePoints(renderBlock(next, remaining)) > maxChars) break
    shown.push(lineOf(item))
  }

  const remaining = sorted.length - shown.length
  const block = renderBlock(shown, remaining)
  if (maxChars > 0 && countMemoryCodePoints(block) > maxChars) {
    // 极端配置（字符上限小到连段首 + 汇总句都放不下）→ 不注入，而不是注入一段超限文本
    return ''
  }
  return block
}

/* -------------------------------------------------------------------------- */
/* 溢出报告（mir_remember 超限时返回的结构化可操作信息）                          */
/* -------------------------------------------------------------------------- */

export interface MemoryOverflowSectionStat {
  /** 章节名（未分章节的条目归到「未分章节」） */
  heading: string
  entries: number
  /** 该章节所有条目行（含 bullet）的 code point 字数之和 */
  chars: number
}

export interface MemoryOverflowCandidate {
  /** 1-based 条目序号（按文件顺序，模型可以直接引用） */
  index: number
  lineIndex: number
  chars: number
  /** 截断后的条目文本（不含 bullet） */
  text: string
  /** 为何被选为候选：最长 / 最早（按条目顺序代理「最久未更新」） */
  reason: string
}

export interface MemoryOverflowReport {
  chars: number
  maxChars: number
  entries: number
  maxEntries: number
  longestEntryChars: number
  maxEntryChars: number
  sections: MemoryOverflowSectionStat[]
  candidates: MemoryOverflowCandidate[]
}

export interface MemoryOverflowReportOptions {
  /** 候选条目上限，默认 5 */
  maxCandidates?: number
  /** 候选文本截断长度（code point），默认 80 */
  textLimit?: number
}

function clipCodePoints(text: string, limit: number): string {
  const cps = [...text]
  return cps.length > limit ? `${cps.slice(0, limit).join('')}…` : text
}

/**
 * 构建「写超限」的结构化报告：当前字数 / 条数、上限、**各章节占用**、
 * 以及建议下沉 / 合并的候选条目（最长 + 最早，按条目顺序代理「最久未更新」）。
 *
 * 纯函数（不读盘不写盘），目标只是让模型据此把同类条目合并成一条更高层结论。
 */
export function buildMemoryOverflowReport(
  content: string,
  budget: MemoryBudget,
  opts: MemoryOverflowReportOptions = {}
): MemoryOverflowReport {
  const stats = inspectMemoryDoc(content, budget)
  const doc = parseMemoryDoc(content)
  const maxCandidates = Math.max(1, opts.maxCandidates ?? 5)
  const textLimit = Math.max(8, opts.textLimit ?? 80)

  const sectionStats: MemoryOverflowSectionStat[] = []
  const pushSection = (heading: string, entries: MemoryDocEntry[]): void => {
    if (entries.length === 0) return
    sectionStats.push({
      heading,
      entries: entries.length,
      chars: entries.reduce((sum, entry) => sum + countMemoryCodePoints(entry.raw), 0)
    })
  }
  pushSection('未分章节', doc.loose)
  for (const section of doc.sections) pushSection(section.heading, section.entries)
  sectionStats.sort((a, b) => b.chars - a.chars || b.entries - a.entries)

  const all = flattenMemoryEntries(doc).map((entry, i) => ({
    index: i + 1,
    lineIndex: entry.lineIndex,
    chars: countMemoryCodePoints(entry.raw),
    text: entry.text,
    reason: ''
  }))

  const picked = new Map<number, MemoryOverflowCandidate>()
  const addCandidate = (item: MemoryOverflowCandidate, reason: string): void => {
    if (picked.size >= maxCandidates || picked.has(item.lineIndex)) return
    picked.set(item.lineIndex, { ...item, text: clipCodePoints(item.text, textLimit), reason })
  }
  const byLength = [...all].sort((a, b) => b.chars - a.chars || a.index - b.index)
  for (const item of byLength) addCandidate(item, '最长')
  for (const item of all) addCandidate(item, '最早（按条目顺序代理最久未更新）')

  return {
    chars: stats.chars,
    maxChars: stats.maxChars,
    entries: stats.entries,
    maxEntries: stats.maxEntries,
    longestEntryChars: stats.longestEntryChars,
    maxEntryChars: stats.maxEntryChars,
    sections: sectionStats,
    candidates: [...picked.values()]
  }
}

/**
 * 把溢出报告渲染成给模型看的文本：前半段人读（一句话结论 + 章节占用 + 候选条目），
 * 末尾一行是机器可读的 JSON（`code: 'memory-over-budget'`）。
 */
export function formatMemoryOverflowReport(
  report: MemoryOverflowReport,
  opts: { label?: string; advice?: string } = {}
): string {
  const label = opts.label ?? '核心记忆'
  const lines: string[] = []
  lines.push(
    `${label}超出预算（当前 ${report.chars}/${memoryLimitText(report.maxChars)} 字，` +
      `${report.entries}/${memoryLimitText(report.maxEntries)} 条，` +
      `最长单条 ${report.longestEntryChars}/${memoryLimitText(report.maxEntryChars)} 字），未写入。`
  )
  if (report.sections.length > 0) {
    lines.push('各章节占用（按占用字数降序）：')
    for (const section of report.sections) {
      lines.push(`- ${section.heading}：${section.entries} 条 / ${section.chars} 字`)
    }
  }
  if (report.candidates.length > 0) {
    lines.push('建议下沉 / 合并的候选条目（可用序号引用）：')
    for (const candidate of report.candidates) {
      lines.push(`- [第 ${candidate.index} 条 · ${candidate.chars} 字 · ${candidate.reason}] ${candidate.text}`)
    }
  }
  if (opts.advice) lines.push(opts.advice)
  lines.push(
    `结构化明细：${JSON.stringify({ code: 'memory-over-budget', ...report })}`
  )
  return lines.join('\n')
}

/* -------------------------------------------------------------------------- */
/* 知识库索引 / IPC 契约类型                                                    */
/* -------------------------------------------------------------------------- */

export type MemoryLibraryScope = 'global' | 'archive' | 'project'

export interface MemoryLibraryGlobal {
  path: string
  content: string
  stats: MemoryDocStats
  /** sha256(content)，写回时作为乐观锁 */
  revision: string
  title: string | null
  sections: MemoryDocSection[]
  loose: MemoryDocEntry[]
}

export interface MemoryLibraryArchiveEntry {
  slug: string
  title: string
  chars: number
  bytes: number
  updatedAt: number
  revision: string
}

export interface MemoryLibraryProjectEntry {
  /** 项目记忆文件名（不含 `.md`）：`<slug>-<sha1(abs).slice(0,8)>` */
  key: string
  file: string
  title: string | null
  content: string
  stats: MemoryDocStats
  updatedAt: number
  revision: string
  /** 能在 `mir-state.json` 的 projects 里反查到项目时的归属信息（孤儿文件无此字段） */
  projectPath?: string
  projectName?: string
}

export interface MemoryLibraryIndex {
  global: MemoryLibraryGlobal
  archives: MemoryLibraryArchiveEntry[]
  projects: MemoryLibraryProjectEntry[]
  budgets: { global: MemoryBudget; project: MemoryBudget }
}

export interface MemoryArchiveDoc {
  slug: string
  path: string
  content: string
  revision: string
  chars: number
  bytes: number
  updatedAt: number
}

export interface MemoryEntryApplyRequest {
  scope: MemoryLibraryScope
  /** scope='archive' 时必填 */
  slug?: string
  /** scope='project' 时必填 */
  projectKey?: string
  /**
   * 渲染侧带回的旧 revision；不一致 → `{ ok:false, conflict:true }`，绝不静默覆盖。
   *
   * 语义收口：**`undefined` / `null` 均视为「不做乐观锁校验」**（归一为 undefined），
   * 不再把 `null` 当「与当前 revision 不等」的冲突（那会让 UI 传 `revision: null` 时莫名其妙无法保存）。
   * 自测 M7-8 / M7-9 锁死该语义。
   */
  revision?: string | null
  op: MemoryEntryOp
  /** 显式忽略预算守卫（UI 二次确认后才传；页面 `applyOp` 在超预算提示下提供「仍然写入」） */
  force?: boolean
}

export type MemoryDocWriteResult =
  | {
      ok: true
      path: string
      content: string
      revision: string
      stats: MemoryDocStats
    }
  | {
      ok: false
      conflict: boolean
      reason: string
      message: string
      /** 冲突时的当前磁盘内容（供 UI 提示"重新加载"） */
      content?: string
      revision?: string
    }

export interface MemoryRevealRequest {
  scope: MemoryLibraryScope
  slug?: string
  projectKey?: string
}
