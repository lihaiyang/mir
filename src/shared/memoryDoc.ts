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

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

export interface MemoryBudget {
  maxChars: number
  maxEntries: number
  maxEntryChars: number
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
  if (chars >= Math.ceil(budget.maxChars * 0.9)) {
    warnings.push(`记忆总长度 ${chars}/${budget.maxChars} 字符，${archiveAdvice}`)
  }
  if (entries >= Math.ceil(budget.maxEntries * 0.9)) {
    warnings.push(`记忆条目数 ${entries}/${budget.maxEntries}，建议合并或归档`)
  }
  if (longestEntryChars >= Math.ceil(budget.maxEntryChars * 0.9)) {
    warnings.push(`最长单条记忆 ${longestEntryChars}/${budget.maxEntryChars} 字符`)
  }

  const overBudget =
    chars > budget.maxChars ||
    entries > budget.maxEntries ||
    longestEntryChars > budget.maxEntryChars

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
