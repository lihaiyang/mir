/**
 * Mir 助理跨会话长期记忆存储（~/.mir/assistant-memory.md）与按需归档（~/.mir/assistant-memory-archive/）。
 *
 * 借鉴 dsh-ria/lib/memory.mjs：
 * - 核心记忆（注入 system prompt）实行严格预算管理（Unicode code point）：
 *   默认 maxChars=3600 / maxEntries=25 / maxEntryChars=350；
 * - mir_remember 写入超出预算时拒绝并返回结构化提示，引导使用 mir_memory_archive 外置归档；
 * - 用户在 UI 编辑器手工保存时允许保存，但注入 prompt 时仅装载完整且未超限的条目并附告警，不挤占上下文。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const ASSISTANT_MEMORY_FILE = join(homedir(), '.mir', 'assistant-memory.md')
export const ASSISTANT_MEMORY_ARCHIVE_DIR = join(homedir(), '.mir', 'assistant-memory-archive')

export const MEMORY_BUDGET_DEFAULTS = {
  maxChars: 3600,
  maxEntries: 25,
  maxEntryChars: 350
} as const

const ARCHIVE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ARCHIVE_PAGE_CHARS = 4000
const DEFAULT_HEADER = '# Mir Assistant Memory\n'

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

function codePoints(text: string): number {
  return [...text].length
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

export function countMemoryEntries(content: string): number {
  const lines = normalizeText(content).split('\n')
  let count = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    count += 1
  }
  return count
}

export function inspectAssistantMemory(content: string): AssistantMemoryBudgetStats {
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
    if (len > MEMORY_BUDGET_DEFAULTS.maxEntryChars) overEntries.push(entries)
  }

  const warnings: string[] = []
  if (chars >= Math.ceil(MEMORY_BUDGET_DEFAULTS.maxChars * 0.9)) {
    warnings.push(
      `记忆总长度 ${chars}/${MEMORY_BUDGET_DEFAULTS.maxChars} 字符，建议将长流程移至归档（mir_memory_archive）`
    )
  }
  if (entries >= Math.ceil(MEMORY_BUDGET_DEFAULTS.maxEntries * 0.9)) {
    warnings.push(`记忆条目数 ${entries}/${MEMORY_BUDGET_DEFAULTS.maxEntries}，建议合并或归档`)
  }
  if (longestEntryChars >= Math.ceil(MEMORY_BUDGET_DEFAULTS.maxEntryChars * 0.9)) {
    warnings.push(`最长单条记忆 ${longestEntryChars}/${MEMORY_BUDGET_DEFAULTS.maxEntryChars} 字符`)
  }

  const overBudget =
    chars > MEMORY_BUDGET_DEFAULTS.maxChars ||
    entries > MEMORY_BUDGET_DEFAULTS.maxEntries ||
    longestEntryChars > MEMORY_BUDGET_DEFAULTS.maxEntryChars

  return {
    chars,
    bytes,
    entries,
    maxChars: MEMORY_BUDGET_DEFAULTS.maxChars,
    maxEntries: MEMORY_BUDGET_DEFAULTS.maxEntries,
    maxEntryChars: MEMORY_BUDGET_DEFAULTS.maxEntryChars,
    longestEntryChars,
    overBudget,
    warnings
  }
}

export function memoryPromptSlice(content: string): { text: string; notice: string } {
  const source = normalizeText(content).trim()
  if (!source) return { text: '', notice: '' }
  const stats = inspectAssistantMemory(source)
  if (!stats.overBudget) return { text: source, notice: '' }

  const kept: string[] = []
  let chars = 0
  let entries = 0
  let omitted = 0

  for (const line of source.split('\n')) {
    const trimmed = line.trim()
    const isEntry = Boolean(trimmed && !trimmed.startsWith('#'))
    const len = codePoints(line)
    if (isEntry && (len > MEMORY_BUDGET_DEFAULTS.maxEntryChars || entries + 1 > MEMORY_BUDGET_DEFAULTS.maxEntries)) {
      omitted += 1
      continue
    }
    const nextChars = chars + (kept.length ? 1 : 0) + len
    if (nextChars > MEMORY_BUDGET_DEFAULTS.maxChars) {
      if (isEntry) omitted += 1
      continue
    }
    kept.push(line)
    chars = nextChars
    if (isEntry) entries += 1
  }

  const notice = `[注意：长期记忆文件已超出核心预算（${stats.chars}/${stats.maxChars} 字，${stats.entries}/${stats.maxEntries} 条），仅注入前 ${entries} 条完整条目，省略 ${omitted} 条。可调用 mir_recall 读取全文，或用 mir_memory_archive 将长内容外置归档。]`
  return { text: kept.join('\n').trim(), notice }
}

export function readAssistantMemory(): AssistantMemorySnapshot {
  if (!existsSync(ASSISTANT_MEMORY_FILE)) {
    return {
      path: ASSISTANT_MEMORY_FILE,
      content: '',
      count: 0,
      stats: inspectAssistantMemory('')
    }
  }
  const content = normalizeText(readFileSync(ASSISTANT_MEMORY_FILE, 'utf8'))
  return {
    path: ASSISTANT_MEMORY_FILE,
    content,
    count: countMemoryEntries(content),
    stats: inspectAssistantMemory(content)
  }
}

export function ensureAssistantMemoryFile(): string {
  mkdirSync(dirname(ASSISTANT_MEMORY_FILE), { recursive: true })
  if (!existsSync(ASSISTANT_MEMORY_FILE)) {
    writeFileSync(ASSISTANT_MEMORY_FILE, `${DEFAULT_HEADER}\n`, 'utf8')
  }
  return ASSISTANT_MEMORY_FILE
}

export function writeAssistantMemory(content: string): AssistantMemorySnapshot {
  mkdirSync(dirname(ASSISTANT_MEMORY_FILE), { recursive: true })
  const normalized = normalizeText(content)
  const finalContent = normalized.trim()
    ? normalized.endsWith('\n')
      ? normalized
      : `${normalized}\n`
    : ''
  writeFileSync(ASSISTANT_MEMORY_FILE, finalContent, 'utf8')
  return {
    path: ASSISTANT_MEMORY_FILE,
    content: finalContent,
    count: countMemoryEntries(finalContent),
    stats: inspectAssistantMemory(finalContent)
  }
}

export function rememberAssistantMemory(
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
      cleanNote.startsWith('#') || /^[-*+]\s+/.test(cleanNote) ? cleanNote : `${DEFAULT_HEADER}\n- ${cleanNote}`
  } else {
    const prev = readAssistantMemory().content
    const bareTarget = cleanNote.replace(/^[-*+]\s+/, '').trim()
    const existingLines = prev
      .split('\n')
      .map((line) => line.trim().replace(/^[-*+]\s+/, '').trim())
      .filter(Boolean)

    if (existingLines.includes(bareTarget)) {
      return { ...readAssistantMemory(), added: false }
    }

    const bullet = /^[-*+]\s+/.test(cleanNote) ? cleanNote : `- ${cleanNote}`
    const category = opts?.category?.trim()

    if (!prev.trim()) {
      candidateContent = category ? `${DEFAULT_HEADER}\n## ${category}\n\n${bullet}\n` : `${DEFAULT_HEADER}\n${bullet}\n`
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

  const stats = inspectAssistantMemory(candidateContent)
  if (stats.overBudget && !opts?.force) {
    throw new Error(
      `核心记忆超出预算（当前 ${stats.chars}/${stats.maxChars} 字，${stats.entries}/${stats.maxEntries} 条，最长单条 ${stats.longestEntryChars}/${stats.maxEntryChars} 字），未写入。请精简条目，或用 mir_memory_archive 存入归档主题（核心记忆仅留一行指针）。`
    )
  }

  const snap = writeAssistantMemory(candidateContent)
  return {
    ...snap,
    added: true,
    ...(stats.warnings.length ? { warning: stats.warnings.join('；') } : {})
  }
}

export function forgetAssistantMemory(query: string): AssistantMemorySnapshot & { removed: number } {
  const needle = query.trim().toLowerCase()
  if (!needle) {
    throw new Error('请提供要删除的记忆关键词或内容')
  }
  const prev = readAssistantMemory().content
  if (!prev.trim()) {
    return { ...readAssistantMemory(), removed: 0 }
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
    return { ...readAssistantMemory(), removed: 0 }
  }
  const snap = writeAssistantMemory(kept.join('\n').replace(/\n{3,}/g, '\n\n'))
  return { ...snap, removed }
}

/* -------------------------------------------------------------------------- */
/* 归档记忆（按主题存放于 ~/.mir/assistant-memory-archive/<slug>.md，不自动注入） */
/* -------------------------------------------------------------------------- */

function assertArchiveSlug(slug: string): string {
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
  writeFileSync(file, finalText, 'utf8')
  return {
    slug: clean,
    path: file,
    chars: codePoints(finalText),
    bytes: Buffer.byteLength(finalText, 'utf8')
  }
}
