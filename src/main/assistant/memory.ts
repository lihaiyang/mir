/**
 * Mir 助理跨会话长期记忆存储（~/.mir/assistant-memory.md）。
 *
 * - 支持模型通过 `mir_remember` / `mir_recall` / `mir_forget` 读写；
 * - 支持用户在 Mir 面板中直接编辑并实时保存；
 * - 每次启动新会话或恢复会话时由 mir-harness 自动注入系统提示。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const ASSISTANT_MEMORY_FILE = join(homedir(), '.mir', 'assistant-memory.md')

const DEFAULT_HEADER = '# Mir Assistant Memory\n'

export interface AssistantMemorySnapshot {
  path: string
  content: string
  count: number
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

export function countMemoryEntries(content: string): number {
  const lines = normalizeText(content).split('\n')
  let count = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) continue
    if (/^[-*+]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      count += 1
    } else {
      count += 1
    }
  }
  return count
}

export function readAssistantMemory(): AssistantMemorySnapshot {
  if (!existsSync(ASSISTANT_MEMORY_FILE)) {
    return {
      path: ASSISTANT_MEMORY_FILE,
      content: '',
      count: 0
    }
  }
  const content = normalizeText(readFileSync(ASSISTANT_MEMORY_FILE, 'utf8'))
  return {
    path: ASSISTANT_MEMORY_FILE,
    content,
    count: countMemoryEntries(content)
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
    count: countMemoryEntries(finalContent)
  }
}

export function rememberAssistantMemory(
  note: string,
  opts?: { category?: string; replaceAll?: boolean }
): AssistantMemorySnapshot & { added: boolean } {
  const cleanNote = note.trim()
  if (!cleanNote) {
    throw new Error('记忆内容不能为空')
  }

  if (opts?.replaceAll) {
    const formatted = cleanNote.startsWith('#') || /^[-*+]\s+/.test(cleanNote)
      ? cleanNote
      : `${DEFAULT_HEADER}\n- ${cleanNote}`
    const snap = writeAssistantMemory(formatted)
    return { ...snap, added: true }
  }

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
    const body = category
      ? `${DEFAULT_HEADER}\n## ${category}\n\n${bullet}\n`
      : `${DEFAULT_HEADER}\n${bullet}\n`
    const snap = writeAssistantMemory(body)
    return { ...snap, added: true }
  }

  if (category) {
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
      const snap = writeAssistantMemory(lines.join('\n'))
      return { ...snap, added: true }
    }
    const snap = writeAssistantMemory(`${prev.trimEnd()}\n\n${heading}\n\n${bullet}\n`)
    return { ...snap, added: true }
  }

  const snap = writeAssistantMemory(`${prev.trimEnd()}\n${bullet}\n`)
  return { ...snap, added: true }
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
