/**
 * Mirai 跨会话长期记忆存储（~/.mir/assistant-memory.md）与按需归档（~/.mir/assistant-memory-archive/）。
 *
 * 借鉴 dsh-ria/lib/memory.mjs：
 * - 核心记忆（注入 system prompt）实行严格预算管理（Unicode code point）：
 *   默认值来自 `DEFAULT_HARNESS_MEMORY_CONFIG.global`（当前 6000 / 40 / 400），
 *   **且可配置、逐次使用热读**（见 `src/main/assistant/memoryConfig.ts`，存 `~/.mir-harness/config.json`）；
 * - mir_remember 写入超出预算时拒绝，并抛出带**结构化溢出报告**的 `MemoryOverflowError`
 *   （字数 / 条数 / 各章节占用 / 建议下沉的候选条目），引导模型用 `mir_memory_compact`
 *   把同类条目合并成一条更高层结论，或用 mir_memory_archive 外置归档；
 * - 用户在 UI 编辑器手工保存时允许保存，但注入 prompt 时仅装载完整且未超限的条目并附告警，不挤占上下文。
 *
 * 本文件同时导出参数化的 `createMemoryStore({ file, budget, ... })`：
 * 项目级记忆（src/main/assistant/projectMemory.ts）复用同一套预算 / 读写 / 遗忘逻辑，
 * 只是换一份存储文件与独立预算。**本文件原有导出的签名与行为保持不变**（避免回归）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_HARNESS_MEMORY_CONFIG } from '../../shared/harness'
import {
  buildMemoryOverflowReport,
  formatMemoryOverflowReport,
  memoryArchiveTitle,
  memoryBudgetExceeds,
  memoryBudgetNearLimit,
  normalizeMemoryFileContent,
  renderMemoryArchiveIndex,
  type MemoryOverflowReport
} from '../../shared/memoryDoc'
import { currentArchiveIndexConfig, currentGlobalMemoryBudget } from './memoryConfig'

export { resetMemoryConfigCache } from './memoryConfig'

export const ASSISTANT_MEMORY_FILE = join(homedir(), '.mir', 'assistant-memory.md')
export const ASSISTANT_MEMORY_ARCHIVE_DIR = join(homedir(), '.mir', 'assistant-memory-archive')

/** 默认额度常量（值等于 `~/.mir-harness/config.json` 的 `memory.global` 默认值；实际生效值走热读） */
export const MEMORY_BUDGET_DEFAULTS: MemoryBudget = { ...DEFAULT_HARNESS_MEMORY_CONFIG.global }

const ARCHIVE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ARCHIVE_PAGE_CHARS = 4000
const DEFAULT_HEADER = '# Mirai Memory\n'

export interface AssistantMemoryBudgetStats {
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

export interface AssistantMemorySnapshot {
  path: string
  content: string
  count: number
  stats?: AssistantMemoryBudgetStats
}

/* -------------------------------------------------------------------------- */
/* 参数化记忆存储（全局记忆与项目记忆共用一套预算 / 读写 / 遗忘实现）              */
/* -------------------------------------------------------------------------- */

export interface MemoryBudget {
  maxChars: number
  maxEntries: number
  maxEntryChars: number
}

export interface MemoryStoreOptions {
  /** 记忆文件绝对路径 */
  file: string
  /**
   * 独立预算（缺省用 MEMORY_BUDGET_DEFAULTS）。
   *
   * 传函数则**逐次使用热读**（全局 / 项目记忆都这么用）：用户在设置里改完额度后
   * 无需重启进程，下一次 `remember` / `inspect` / 注入就生效。
   */
  budget?: MemoryBudget | (() => MemoryBudget)
  /** 空文件/首条写入时的默认标题行（含换行） */
  header?: string
  /** 预算提示里的称呼，如「核心记忆」/「项目记忆」 */
  label?: string
  /** promptSlice 超预算提示的正文前缀 */
  noticeLabel?: string
  /** promptSlice 超预算提示的补救建议（结尾） */
  noticeTail?: string
  /** 单条超长告警里的建议动作 */
  archiveAdvice?: string
  /** remember 超预算报错里的建议动作 */
  overflowAdvice?: string
}

export interface MemoryStore {
  file: string
  /** 当前生效预算（传函数时取调用瞬间的值） */
  budget: MemoryBudget
  header: string
  /** 预算提示里的称呼，如「核心记忆」/「项目记忆」 */
  label: string
  countEntries(content: string): number
  inspect(content: string): AssistantMemoryBudgetStats
  promptSlice(content: string): { text: string; notice: string }
  read(): AssistantMemorySnapshot
  ensureFile(): string
  write(content: string): AssistantMemorySnapshot
  remember(
    note: string,
    opts?: { category?: string; replaceAll?: boolean; force?: boolean }
  ): AssistantMemorySnapshot & { added: boolean; warning?: string }
  forget(query: string): AssistantMemorySnapshot & { removed: number }
}

function codePoints(text: string): number {
  return [...text].length
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/**
 * `mir_remember` 写超限时抛出的错误：除了拒写，还带着**结构化溢出报告**
 * （字数 / 条数 / 各章节占用 / 建议下沉的候选条目），让模型据此做「再次抽象」
 * （合并同类条目成一条更高层结论，走 `mir_memory_compact`），而不是只能报错。
 */
export class MemoryOverflowError extends Error {
  readonly report: MemoryOverflowReport
  readonly path: string
  readonly label: string

  constructor(message: string, detail: { report: MemoryOverflowReport; path: string; label: string }) {
    super(message)
    this.name = 'MemoryOverflowError'
    this.report = detail.report
    this.path = detail.path
    this.label = detail.label
  }
}

/** 把待写入的内容落盘（tmp + rename）：写失败不破坏旧文件，也不留 .tmp 垃圾 */
function atomicWriteMemoryFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } catch (err) {
    try {
      unlinkSync(temp)
    } catch {
      // 已不存在
    }
    throw err
  }
}

export function createMemoryStore(options: MemoryStoreOptions): MemoryStore {
  const file = options.file
  const budgetSource: MemoryBudget | (() => MemoryBudget) = options.budget ?? MEMORY_BUDGET_DEFAULTS
  /** 当前生效预算：传函数时每次都重读（热读），否则用常量对象 */
  const currentBudget = (): MemoryBudget =>
    typeof budgetSource === 'function' ? budgetSource() : budgetSource
  const header = options.header ?? DEFAULT_HEADER
  const label = options.label ?? '核心记忆'
  const noticeLabel = options.noticeLabel ?? '长期记忆文件已超出核心预算'
  const noticeTail =
    options.noticeTail ?? '可调用 mir_recall 读取全文，或用 mir_memory_archive 将长内容外置归档。'
  const archiveAdvice = options.archiveAdvice ?? '建议将长流程移至归档（mir_memory_archive）'
  const overflowAdvice =
    options.overflowAdvice ?? '请精简条目，或用 mir_memory_archive 存入归档主题（核心记忆仅留一行指针）。'

  function countEntries(content: string): number {
    const lines = normalizeText(content).split('\n')
    let count = 0
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      count += 1
    }
    return count
  }

  function inspect(content: string): AssistantMemoryBudgetStats {
    const budget = currentBudget()
    const source = normalizeText(content)
    const counted = source.endsWith('\n') ? source.slice(0, -1) : source
    const chars = codePoints(counted)
    const bytes = Buffer.byteLength(source, 'utf8')
    const lines = source.split('\n')

    let entries = 0
    let longestEntryChars = 0
    const overEntries: number[] = []

    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      entries += 1
      const len = codePoints(line)
      if (len > longestEntryChars) longestEntryChars = len
      if (memoryBudgetExceeds(len, budget.maxEntryChars)) overEntries.push(entries)
    }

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

  function promptSlice(content: string): { text: string; notice: string } {
    const budget = currentBudget()
    const source = normalizeText(content).trim()
    if (!source) return { text: '', notice: '' }
    const stats = inspect(source)
    if (!stats.overBudget) return { text: source, notice: '' }

    const kept: string[] = []
    let chars = 0
    let entries = 0
    let omitted = 0

    for (const line of source.split('\n')) {
      const trimmed = line.trim()
      const isEntry = Boolean(trimmed && !trimmed.startsWith('#'))
      const len = codePoints(line)
      if (
        isEntry &&
        (memoryBudgetExceeds(len, budget.maxEntryChars) ||
          memoryBudgetExceeds(entries + 1, budget.maxEntries))
      ) {
        omitted += 1
        continue
      }
      const nextChars = chars + (kept.length ? 1 : 0) + len
      if (memoryBudgetExceeds(nextChars, budget.maxChars)) {
        if (isEntry) omitted += 1
        continue
      }
      kept.push(line)
      chars = nextChars
      if (isEntry) entries += 1
    }

    const notice = `[注意：${noticeLabel}（${stats.chars}/${stats.maxChars} 字，${stats.entries}/${stats.maxEntries} 条），仅注入前 ${entries} 条完整条目，省略 ${omitted} 条。${noticeTail}]`
    return { text: kept.join('\n').trim(), notice }
  }

  function read(): AssistantMemorySnapshot {
    if (!existsSync(file)) {
      return {
        path: file,
        content: '',
        count: 0,
        stats: inspect('')
      }
    }
    const content = normalizeText(readFileSync(file, 'utf8'))
    return {
      path: file,
      content,
      count: countEntries(content),
      stats: inspect(content)
    }
  }

  function ensureFile(): string {
    mkdirSync(dirname(file), { recursive: true })
    if (!existsSync(file)) {
      writeFileSync(file, `${header}\n`, 'utf8')
    }
    return file
  }

  function write(content: string): AssistantMemorySnapshot {
    const normalized = normalizeText(content)
    const finalContent = normalized.trim()
      ? normalized.endsWith('\n')
        ? normalized
        : `${normalized}\n`
      : ''
    atomicWriteMemoryFile(file, finalContent)
    return {
      path: file,
      content: finalContent,
      count: countEntries(finalContent),
      stats: inspect(finalContent)
    }
  }

  function remember(
    note: string,
    opts?: { category?: string; replaceAll?: boolean; force?: boolean }
  ): AssistantMemorySnapshot & { added: boolean; warning?: string } {
    const cleanNote = note.trim()
    if (!cleanNote) {
      throw new Error('记忆内容不能为空')
    }

    let candidateContent = ''
    if (opts?.replaceAll) {
      candidateContent =
        cleanNote.startsWith('#') || /^[-*+]\s+/.test(cleanNote) ? cleanNote : `${header}\n- ${cleanNote}`
    } else {
      const prev = read().content
      const bareTarget = cleanNote.replace(/^[-*+]\s+/, '').trim()
      const existingLines = prev
        .split('\n')
        .map((line) => line.trim().replace(/^[-*+]\s+/, '').trim())
        .filter(Boolean)

      if (existingLines.includes(bareTarget)) {
        return { ...read(), added: false }
      }

      const bullet = /^[-*+]\s+/.test(cleanNote) ? cleanNote : `- ${cleanNote}`
      const category = opts?.category?.trim()

      if (!prev.trim()) {
        candidateContent = category ? `${header}\n## ${category}\n\n${bullet}\n` : `${header}\n${bullet}\n`
      } else if (category) {
        const lines = prev.split('\n')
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
          candidateContent = lines.join('\n')
        } else {
          candidateContent = `${prev.trimEnd()}\n\n${heading}\n\n${bullet}\n`
        }
      } else {
        candidateContent = `${prev.trimEnd()}\n${bullet}\n`
      }
    }

    const budget = currentBudget()
    const stats = inspect(candidateContent)
    if (stats.overBudget && !opts?.force) {
      const report = buildMemoryOverflowReport(candidateContent, budget)
      throw new MemoryOverflowError(
        formatMemoryOverflowReport(report, { label, advice: overflowAdvice }),
        { report, path: file, label }
      )
    }

    const snap = write(candidateContent)
    return {
      ...snap,
      added: true,
      ...(stats.warnings.length ? { warning: stats.warnings.join('；') } : {})
    }
  }

  function forget(query: string): AssistantMemorySnapshot & { removed: number } {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      throw new Error('请提供要删除的记忆关键词或内容')
    }
    const prev = read().content
    if (!prev.trim()) {
      return { ...read(), removed: 0 }
    }

    const lines = prev.split('\n')
    const kept: string[] = []
    let removed = 0
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed && !trimmed.startsWith('#') && trimmed.toLowerCase().includes(needle)) {
        removed += 1
        continue
      }
      kept.push(line)
    }

    if (removed === 0) {
      return { ...read(), removed: 0 }
    }
    const snap = write(kept.join('\n').replace(/\n{3,}/g, '\n\n'))
    return { ...snap, removed }
  }

  return {
    file,
    get budget() {
      return currentBudget()
    },
    header,
    label,
    countEntries,
    inspect,
    promptSlice,
    read,
    ensureFile,
    write,
    remember,
    forget
  }
}

/* -------------------------------------------------------------------------- */
/* 默认存储：Mirai 全局长期记忆（~/.mir/assistant-memory.md）                    */
/* -------------------------------------------------------------------------- */

const globalMemoryStore = createMemoryStore({
  file: ASSISTANT_MEMORY_FILE,
  // 热读：每次使用都重新取 `~/.mir-harness/config.json` 里的当前额度
  budget: () => currentGlobalMemoryBudget(),
  header: DEFAULT_HEADER,
  label: '核心记忆'
})

export function countMemoryEntries(content: string): number {
  return globalMemoryStore.countEntries(content)
}

export function inspectAssistantMemory(content: string): AssistantMemoryBudgetStats {
  return globalMemoryStore.inspect(content)
}

export function memoryPromptSlice(content: string): { text: string; notice: string } {
  return globalMemoryStore.promptSlice(content)
}

export function readAssistantMemory(): AssistantMemorySnapshot {
  return globalMemoryStore.read()
}

export function ensureAssistantMemoryFile(): string {
  return globalMemoryStore.ensureFile()
}

export function writeAssistantMemory(content: string): AssistantMemorySnapshot {
  return globalMemoryStore.write(content)
}

export function rememberAssistantMemory(
  note: string,
  opts?: { category?: string; replaceAll?: boolean; force?: boolean }
): AssistantMemorySnapshot & { added: boolean; warning?: string } {
  return globalMemoryStore.remember(note, opts)
}

export function forgetAssistantMemory(query: string): AssistantMemorySnapshot & { removed: number } {
  return globalMemoryStore.forget(query)
}

/* -------------------------------------------------------------------------- */
/* 压缩（再次抽象）：先备份被合并的原文到归档，再原子写回新核心记忆              */
/* -------------------------------------------------------------------------- */

export const MEMORY_SUPERSEDED_ARCHIVE_SLUG = 'memory-superseded'

export interface MemoryCompactOptions {
  /** 合并后的核心记忆全文（漏 Markdown） */
  content: string
  /** 被合并 / 删除的原文片段（可选：不传时也会自动备份「当前有、新内容里没」的条目） */
  superseded?: string[]
  /** 写入备份归档的说明 */
  note?: string
  /** 备份归档 slug（缺省 memory-superseded） */
  slug?: string
  /** 新内容仍超限时是否强行写入（默认拒绝） */
  force?: boolean
}

export interface MemoryCompactResult {
  ok: true
  /** 新核心记忆文件路径 */
  path: string
  /** 备份归档去向 */
  backupSlug: string
  backupPath: string
  /** 备份条目数（显式 superseded + 自动算出的被删条目，去重后） */
  backupCount: number
  /** 是否因无差异而跳过了备份（仅当新旧内容字面完全一致时才会拒绝写入，不走这里） */
  before: { chars: number; entries: number }
  after: { chars: number; entries: number }
  /** 写回新内容失败时已把归档回滚到备份前的状态（不丢原文） */
  rolledBack: boolean
}

/** 备份块的一条分隔头（时间戳 + 说明），追加到归档不会覆盖历史备份 */
export function memorySupersededBlockHeader(count: number, note?: string): string {
  const now = new Date()
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n))
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const lines = [`## ${stamp} · 被合并 / 下沉的原文（${count} 条）`]
  if (note && note.trim()) lines.push(`> ${note.trim()}`)
  return lines.join('\n')
}

/** 把一条快照渲染成备份块里的行：单行 → `- xxx`；多行 → 围栏代码块 */
function renderSupersededEntry(snippet: string): string {
  const text = snippet.trim()
  if (!text) return ''
  if (!/[\r\n]/.test(text)) return /^[-*+]\s+/.test(text) ? text : `- ${text}`
  return `\n\`\`\`\n${text}\n\`\`\`\n`
}

/**
 * 对一个存储执行「再次抽象」压缩：
 *
 * 严格顺序 —— ① **先**把将被合并 / 删除的原文追加备份进归档 → ② **再**原子写回新的核心记忆；
 * 两步背后任一步失败都回滚，**不丢原文**：
 * - 校验（空内容 / 无差异 / 新内容仍超限）**全部发生在写盘之前**，不产生任何副作用；
 * - ① 失败 → 不写核心记忆（旧内容原封不动）；
 * - ② 失败 → 把归档回滚到备份前的字节，核心记忆仍是旧内容。
 */
export function compactMemoryStore(store: MemoryStore, opts: MemoryCompactOptions): MemoryCompactResult {
  const label = store.label
  const before = store.read()
  const beforeStats = before.stats ?? store.inspect(before.content)

  const nextContent = normalizeMemoryFileContent(opts.content ?? '')
  if (!nextContent.trim()) {
    throw new Error('合并后的记忆内容不能为空（mir_memory_compact 不会把记忆文件清空）')
  }
  if (nextContent.trim() === before.content.trim()) {
    throw new Error('内容与当前记忆完全一致，无需压缩')
  }

  // 闸门：新内容仍超限就不写（避免「压缩完还是超限」的无效写盘）
  const afterStats = store.inspect(nextContent)
  if (afterStats.overBudget && !opts.force) {
    const report = buildMemoryOverflowReport(nextContent, store.budget)
    throw new MemoryOverflowError(formatMemoryOverflowReport(report, { label }), {
      report,
      path: store.file,
      label
    })
  }

  // 要被备份的原文 = 显式传入的 superseded + 自动算出的「当前有、新内容里没」的条目行
  const nextLines = new Set(
    nextContent
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  )
  const autoRemoved = before.content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !nextLines.has(line))
  const explicit = (opts.superseded ?? [])
    .map((snippet) => String(snippet ?? '').trim())
    .filter(Boolean)
  /*
   * 去重时按「去掉 bullet 后的文本」归一：模型传 `偏好甲` 而文件里是 `- 偏好甲`
   * 时（两步都会进候选）不能备份两遍。显式传入的优先保留（原样）。
   */
  const backupByText = new Map<string, string>()
  for (const snippet of [...explicit, ...autoRemoved]) {
    const key = snippet.replace(/^[-*+]\s+/, '').trim()
    if (!key || backupByText.has(key)) continue
    backupByText.set(key, snippet)
  }
  const backupEntries = [...backupByText.values()]
  if (backupEntries.length === 0) {
    throw new Error(
      '没有可备份的被合并原文：请传 superseded（被合并掉的原文片段），或确保新内容确实删掉了部分条目。'
    )
  }

  // ── ① 先备份（追加）到归档 ──
  const slug = opts.slug ?? MEMORY_SUPERSEDED_ARCHIVE_SLUG
  const backupPath = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${assertArchiveSlug(slug)}.md`)
  /*
   * `archiveExisted` 与 `archiveBefore` 必须分开：
   * - 旧写法用 `archiveBefore === null` 同时表示「归档本来不存在」和「读归档失败」，
   *   一旦是后者（读失败 + ① 写成功 + ② 失败），回滚会 `unlinkSync` 掉一份**已存在**的归档；
   * - 现在读失败时（`archiveExisted=true` 但 `archiveBefore=null`）**直接放弃回滚**：
   *   宁可留下一份多了一段备份的归档，也绝不删用户已有的归档。
   */
  let archiveExisted = false
  let archiveBefore: string | null = null
  try {
    archiveExisted = existsSync(backupPath)
    if (archiveExisted) archiveBefore = readFileSync(backupPath, 'utf8')
  } catch {
    archiveBefore = null
  }
  const header = memorySupersededBlockHeader(backupEntries.length, opts.note)
  const block = [header, ...backupEntries.map(renderSupersededEntry).filter(Boolean)].join('\n')
  const backup = writeMemoryArchive(slug, `${block}\n`, true)
  // 备份回来校验：确实能读到本次写入的块，否则不写核心记忆
  if (!readFileSync(backup.path, 'utf8').includes(header)) {
    throw new Error('备份归档写入后校验失败，已放弃写回核心记忆（旧记忆未被修改）')
  }

  // ── ② 再原子写回新的核心记忆 ──
  try {
    store.write(nextContent)
  } catch (err) {
    // 回滚归档：只有拿到「备份前的字节」或确认过「本来不存在」才动它，否则放弃回滚（绝不 unlink 已存在的归档）
    let rolledBack = false
    if (!archiveExisted) {
      try {
        unlinkSync(backup.path)
        rolledBack = true
      } catch {
        rolledBack = false
      }
    } else if (archiveBefore !== null) {
      try {
        atomicWriteMemoryFile(backup.path, archiveBefore)
        rolledBack = true
      } catch {
        rolledBack = false
      }
    }
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(
      `写回新记忆失败（旧记忆未被修改）：${reason}；备份归档${rolledBack ? '已回滚' : '保留'}：${backup.path}`
    )
  }

  const after = store.read()
  const afterRead = after.stats ?? store.inspect(after.content)
  return {
    ok: true,
    path: store.file,
    backupSlug: backup.slug,
    backupPath: backup.path,
    backupCount: backupEntries.length,
    before: { chars: beforeStats.chars, entries: beforeStats.entries },
    after: { chars: afterRead.chars, entries: afterRead.entries },
    rolledBack: false
  }
}

/** 全局核心记忆的「再次抽象」压缩（先备份原文到 memory-superseded，再原子写回） */
export function compactAssistantMemory(opts: MemoryCompactOptions): MemoryCompactResult {
  return compactMemoryStore(globalMemoryStore, opts)
}

/* -------------------------------------------------------------------------- */
/* 归档记忆（按主题存放于 ~/.mir/assistant-memory-archive/<slug>.md，不自动注入） */
/* -------------------------------------------------------------------------- */

export function assertArchiveSlug(slug: string): string {
  const clean = slug.trim()
  if (!ARCHIVE_SLUG_RE.test(clean) || clean.includes('..')) {
    throw new Error(`非法的归档标识 "${slug}"，仅允许字母、数字、点、下划线与连字符`)
  }
  return clean
}

export function listMemoryArchives(): Array<{ slug: string; chars: number; bytes: number; updatedAt: number }> {
  if (!existsSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) return []
  const items: Array<{ slug: string; chars: number; bytes: number; updatedAt: number }> = []
  for (const name of readdirSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) {
    if (!name.endsWith('.md')) continue
    const slug = name.slice(0, -3)
    if (!ARCHIVE_SLUG_RE.test(slug)) continue
    const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, name)
    try {
      const st = statSync(file)
      if (!st.isFile()) continue
      const content = readFileSync(file, 'utf8')
      items.push({
        slug,
        chars: codePoints(content),
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: st.mtimeMs
      })
    } catch {
      // ignore
    }
  }
  return items.sort((a, b) => a.slug.localeCompare(b.slug))
}

/**
 * 归档目录条目（带标题，供「温层目录」注入用）：
 * 与 `listMemoryArchives()` 同口径，多一个 `title`（复用 `memoryArchiveTitle()`
 * 处理 H1 / H2 / 首个 bullet / 首行三种形态）。
 */
export function listMemoryArchiveEntries(): Array<{
  slug: string
  title: string
  updatedAt: number
}> {
  if (!existsSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) return []
  const items: Array<{ slug: string; title: string; updatedAt: number }> = []
  for (const name of readdirSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) {
    if (!name.endsWith('.md')) continue
    const slug = name.slice(0, -3)
    if (!ARCHIVE_SLUG_RE.test(slug)) continue
    const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, name)
    try {
      const st = statSync(file)
      if (!st.isFile()) continue
      const content = normalizeText(readFileSync(file, 'utf8'))
      items.push({ slug, title: memoryArchiveTitle(content), updatedAt: st.mtimeMs })
    } catch {
      // 读不到就跳过这篇归档，不影响目录其余条目
    }
  }
  return items
}

/**
 * 渲染注入用系统提示词的「归档目录」段（温层）。
 *
 * - 额度（条数 / 整段字符）热读自 `~/.mir-harness/config.json` 的 `memory.archiveIndex`；
 * - 没有归档时返回空串（不注入空段）；
 * - 封顶与「… 还有 N 篇归档未列出」汇总句由 `renderMemoryArchiveIndex()` 负责。
 */
export function memoryArchiveIndexSection(): string {
  const caps = currentArchiveIndexConfig()
  return renderMemoryArchiveIndex(listMemoryArchiveEntries(), {
    maxEntries: caps.maxEntries,
    maxChars: caps.maxChars
  })
}

export function readMemoryArchive(slug: string, offset = 0) {
  const clean = assertArchiveSlug(slug)
  const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${clean}.md`)
  if (!existsSync(file)) throw new Error(`记忆归档不存在：${clean}`)
  const text = normalizeText(readFileSync(file, 'utf8'))
  const chars = [...text]
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0
  const page = chars.slice(start, start + ARCHIVE_PAGE_CHARS).join('')
  const nextOffset = start + [...page].length
  return {
    slug: clean,
    path: file,
    text: page,
    chars: chars.length,
    offset: start,
    nextOffset: nextOffset < chars.length ? nextOffset : null,
    truncated: nextOffset < chars.length
  }
}

export function writeMemoryArchive(slug: string, content: string, append = false) {
  const clean = assertArchiveSlug(slug)
  mkdirSync(ASSISTANT_MEMORY_ARCHIVE_DIR, { recursive: true })
  const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${clean}.md`)
  const normalized = normalizeText(content)
  let finalText = normalized
  if (append && existsSync(file)) {
    const prev = normalizeText(readFileSync(file, 'utf8')).trimEnd()
    finalText = prev ? `${prev}\n\n${normalized.trimStart()}` : normalized
  }
  if (finalText.trim() && !finalText.endsWith('\n')) finalText += '\n'
  // 原子写（tmp + rename）：compact 第①步崩溃时不会把 history 归档（memory-superseded.md）截成半截
  atomicWriteMemoryFile(file, finalText)
  return {
    slug: clean,
    path: file,
    chars: codePoints(finalText),
    bytes: Buffer.byteLength(finalText, 'utf8')
  }
}
