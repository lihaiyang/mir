/**
 * 跨会话长期知识库（Knowledge Base）主进程侧读写层。
 *
 * 设计要点：
 * - **不重复实现落盘语义**：全局记忆 / 项目记忆的读写仍走 `memory.ts` / `projectMemory.ts`
 *   的既有导出（预算常量、路径计算、`createMemoryStore`），本文件只做「索引 + 条目级改写 + 归档 CRUD」；
 * - **原子写**：tmp + fsync + rename（照抄 `taskStore.ts:123-135`），权限沿用目标文件 mode，新建 0o600；
 * - **revision 乐观锁**：revision = sha256(content)。渲染侧带回旧 revision，主侧重读比对不一致
 *   就返回 `{ ok:false, conflict:true }`，**绝不静默覆盖**（记忆文件是唯一的长期记忆副本）；
 * - **归档 slug 校验复用 `memory.ts` 的 `assertArchiveSlug`**（不复制正则）；
 * - 项目记忆列表用 `getStore().get('projects')` 反算 `projectMemoryKey(path)` 匹配项目名，
 *   并**显式跳过 virtual 项目**（`mir-workspace` 的 path 是用户 home，会把记忆键到 home，
 *   见 `src/renderer/src/utils/sessionPick.ts:74-86`）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  applyEntryOp,
  hasLiteralNewlineEscape,
  inspectMemoryDoc,
  memoryArchiveTitle,
  normalizeMemoryFileContent,
  normalizeMemoryText,
  parseMemoryDoc,
  countMemoryCodePoints,
  type MemoryBudget,
  type MemoryDocStats,
  type MemoryDocWriteResult,
  type MemoryEntryApplyRequest,
  type MemoryLibraryArchiveEntry,
  type MemoryLibraryIndex,
  type MemoryLibraryProjectEntry,
  type MemoryArchiveDoc
} from '../../shared/memoryDoc'
import { assertArchiveSlug, ASSISTANT_MEMORY_ARCHIVE_DIR, ASSISTANT_MEMORY_FILE, readAssistantMemory } from './memory'
import { PROJECT_MEMORY_DIR, projectMemoryKey } from './projectMemory'
import { currentGlobalMemoryBudget, currentProjectMemoryBudget } from './memoryConfig'
import { getStore } from '../store'

const PROJECT_MEMORY_FILE_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})\.md$/

/** 归档 / 项目记忆文件名里的 slug 安全校验（项目记忆 key 允许点、下划线、连字符）。 */
const PROJECT_MEMORY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** 归档不参与注入预算 → 用一个「恒不超限」的预算只做体积统计。 */
const UNBOUNDED_BUDGET: MemoryBudget = {
  maxChars: Number.MAX_SAFE_INTEGER,
  maxEntries: Number.MAX_SAFE_INTEGER,
  maxEntryChars: Number.MAX_SAFE_INTEGER
}

function revisionOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** tmp + fsync + rename（与 `src/main/assistant/taskStore.ts:123-135` 同款）。 */
function atomicWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  let mode = 0o600
  try {
    const st = statSync(file)
    if (st.isFile()) mode = st.mode & 0o777
  } catch {
    // 新建文件：0o600（记忆里可能有个人偏好，不给 group/other 读）
  }
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const fd = openSync(temp, 'w', mode)
  try {
    writeSync(fd, text, undefined, 'utf8')
    fsyncSync(fd)
  } catch (err) {
    // 写盘失败：关掉 fd 并清掉残留 .tmp，不留垃圾文件
    try {
      closeSync(fd)
    } catch {
      // fd 可能已不可用
    }
    try {
      unlinkSync(temp)
    } catch {
      // 已不存在
    }
    throw err
  }
  closeSync(fd)
  try {
    renameSync(temp, file)
  } catch (err) {
    // rename 失败（目标不可写 / 权限）：同样清掉 .tmp，不覆盖旧文件
    try {
      unlinkSync(temp)
    } catch {
      // 已不存在
    }
    throw err
  }
}

function readTextFile(file: string): string | null {
  try {
    return normalizeMemoryText(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function statUpdatedAt(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/* -------------------------------------------------------------------------- */
/* 项目记忆归属（mir-state.json 的 projects 反算）                              */
/* -------------------------------------------------------------------------- */

interface ProjectLike {
  id?: string
  name?: string
  path?: string
  virtual?: string | boolean
}

function readKnownProjects(): ProjectLike[] {
  try {
    const raw = getStore().get('projects')
    return Array.isArray(raw) ? (raw as ProjectLike[]) : []
  } catch {
    return []
  }
}

/**
 * key → { projectPath, projectName } 映射。
 * **显式跳过 virtual 项目**（`mir-workspace` 的 path 是用户 home，不能作为项目记忆归属）。
 */
function projectOwnerByKey(): Map<string, { projectPath: string; projectName: string }> {
  const out = new Map<string, { projectPath: string; projectName: string }>()
  for (const project of readKnownProjects()) {
    if (!project || project.virtual) continue
    const path = typeof project.path === 'string' ? project.path.trim() : ''
    if (!path) continue
    try {
      const key = projectMemoryKey(path)
      if (!out.has(key)) {
        out.set(key, { projectPath: path, projectName: String(project.name ?? '') })
      }
    } catch {
      // 非法路径（相对路径 / 含 ..）直接跳过，不影响其它项目
    }
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* 索引                                                                        */
/* -------------------------------------------------------------------------- */

function projectMemoryStats(content: string): MemoryDocStats {
  // 热读当前额度：用户在设置里改完额度后，列表里的预算数字立即跟着变
  return inspectMemoryDoc(content, currentProjectMemoryBudget(), {
    archiveAdvice: '建议精简条目（项目记忆预算更紧）'
  })
}

function globalMemoryStats(content: string): MemoryDocStats {
  return inspectMemoryDoc(content, currentGlobalMemoryBudget())
}

export function listProjectMemoryFiles(): MemoryLibraryProjectEntry[] {
  if (!existsSync(PROJECT_MEMORY_DIR)) return []
  const owners = projectOwnerByKey()
  const items: MemoryLibraryProjectEntry[] = []
  for (const name of readdirSync(PROJECT_MEMORY_DIR)) {
    const m = PROJECT_MEMORY_FILE_RE.exec(name)
    if (!m) continue
    const key = m[1]
    const file = join(PROJECT_MEMORY_DIR, name)
    let st
    try {
      st = statSync(file)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const content = readTextFile(file)
    if (content === null) continue
    const owner = owners.get(key)
    items.push({
      key,
      file,
      title: parseMemoryDoc(content).title,
      content,
      stats: projectMemoryStats(content),
      updatedAt: st.mtimeMs,
      revision: revisionOf(content),
      ...(owner ? { projectPath: owner.projectPath, projectName: owner.projectName } : {})
    })
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
}

export function listArchiveEntries(): MemoryLibraryArchiveEntry[] {
  if (!existsSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) return []
  const items: MemoryLibraryArchiveEntry[] = []
  for (const name of readdirSync(ASSISTANT_MEMORY_ARCHIVE_DIR)) {
    if (!name.endsWith('.md')) continue
    const slug = name.slice(0, -3)
    try {
      assertArchiveSlug(slug)
    } catch {
      continue
    }
    const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, name)
    let st
    try {
      st = statSync(file)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const content = readTextFile(file)
    if (content === null) continue
    items.push({
      slug,
      title: memoryArchiveTitle(content),
      chars: countMemoryCodePoints(content),
      bytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: st.mtimeMs,
      revision: revisionOf(content)
    })
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
}

export function getMemoryLibraryIndex(): MemoryLibraryIndex {
  const snap = readAssistantMemory()
  const content = normalizeMemoryText(snap.content)
  const doc = parseMemoryDoc(content)
  return {
    global: {
      path: ASSISTANT_MEMORY_FILE,
      content,
      stats: snap.stats ?? globalMemoryStats(content),
      revision: revisionOf(content),
      title: doc.title,
      sections: doc.sections,
      loose: doc.loose
    },
    archives: listArchiveEntries(),
    projects: listProjectMemoryFiles(),
    budgets: { global: { ...currentGlobalMemoryBudget() }, project: { ...currentProjectMemoryBudget() } }
  }
}

/* -------------------------------------------------------------------------- */
/* 归档文档 CRUD                                                               */
/* -------------------------------------------------------------------------- */

function archivePath(slug: string): string {
  return join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${assertArchiveSlug(slug)}.md`)
}

export function readMemoryArchiveDoc(slug: string): MemoryArchiveDoc {
  const clean = assertArchiveSlug(slug)
  const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${clean}.md`)
  if (!existsSync(file)) throw new Error(`记忆归档不存在：${clean}`)
  const content = normalizeMemoryText(readFileSync(file, 'utf8'))
  return {
    slug: clean,
    path: file,
    content,
    revision: revisionOf(content),
    chars: countMemoryCodePoints(content),
    bytes: Buffer.byteLength(content, 'utf8'),
    updatedAt: statUpdatedAt(file)
  }
}

export function writeMemoryArchiveDoc(
  slug: string,
  content: string,
  revision?: string | null
): MemoryDocWriteResult {
  const clean = assertArchiveSlug(slug)
  const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${clean}.md`)
  // 语义收口：`null` 与 `undefined` 一样视为「不做乐观锁校验」（归一后判定）
  const expectedRevision = revision ?? undefined
  if (expectedRevision !== undefined) {
    const current = existsSync(file) ? normalizeMemoryText(readFileSync(file, 'utf8')) : ''
    const currentRevision = revisionOf(current)
    if (currentRevision !== expectedRevision) {
      return {
        ok: false,
        conflict: true,
        reason: 'revision-mismatch',
        message: '归档内容已被其它操作修改，请重新加载后再保存。',
        content: current,
        revision: currentRevision
      }
    }
  }
  const finalText = normalizeMemoryFileContent(content)
  atomicWrite(file, finalText)
  return {
    ok: true,
    path: file,
    content: finalText,
    revision: revisionOf(finalText),
    stats: inspectMemoryDoc(finalText, UNBOUNDED_BUDGET)
  }
}

export function deleteMemoryArchive(slug: string): { ok: true; slug: string; path: string } {
  const clean = assertArchiveSlug(slug)
  const file = join(ASSISTANT_MEMORY_ARCHIVE_DIR, `${clean}.md`)
  if (!existsSync(file)) throw new Error(`记忆归档不存在：${clean}`)
  const st = statSync(file)
  if (!st.isFile()) throw new Error(`不是归档文件：${clean}`)
  // 归档是"长内容外置"的独立文件，删除即整篇移除（与条目级删除语义不同）
  unlinkSync(file)
  return { ok: true, slug: clean, path: file }
}

/* -------------------------------------------------------------------------- */
/* 条目级操作（全局记忆 / 项目记忆 / 归档通用）                                  */
/* -------------------------------------------------------------------------- */

interface TargetDoc {
  path: string
  content: string
  budget: MemoryBudget
  header: string
  archiveAdvice?: string
}

function resolveTarget(req: MemoryEntryApplyRequest): TargetDoc {
  if (req.scope === 'archive') {
    const slug = typeof req.slug === 'string' ? req.slug : ''
    if (!slug) throw new Error('缺少归档标识 slug')
    const file = archivePath(slug)
    const content = existsSync(file) ? normalizeMemoryText(readFileSync(file, 'utf8')) : ''
    return {
      path: file,
      content,
      // 归档不参与核心记忆注入预算；用极大阈值让守卫恒不触发
      budget: UNBOUNDED_BUDGET,
      header: ''
    }
  }
  if (req.scope === 'project') {
    const key = typeof req.projectKey === 'string' ? req.projectKey.trim() : ''
    if (!key) throw new Error('缺少项目记忆标识 projectKey')
    if (!PROJECT_MEMORY_KEY_RE.test(key) || key.includes('..')) {
      throw new Error(`非法的项目记忆标识 "${req.projectKey}"`)
    }
    const file = join(PROJECT_MEMORY_DIR, `${key}.md`)
    const content = existsSync(file) ? normalizeMemoryText(readFileSync(file, 'utf8')) : ''
    return {
      path: file,
      content,
      budget: currentProjectMemoryBudget(),
      header: '# Mirai Project Memory\n',
      archiveAdvice: '建议精简条目（项目记忆预算更紧）'
    }
  }
  const content = normalizeMemoryText(readAssistantMemory().content)
  return {
    path: ASSISTANT_MEMORY_FILE,
    content,
    budget: currentGlobalMemoryBudget(),
    header: '# Mirai Memory\n'
  }
}

export function applyMemoryEntryOp(req: MemoryEntryApplyRequest): MemoryDocWriteResult {
  let target: TargetDoc
  try {
    target = resolveTarget(req)
  } catch (e) {
    return {
      ok: false,
      conflict: false,
      reason: 'invalid-target',
      message: e instanceof Error ? e.message : String(e)
    }
  }

  const currentRevision = revisionOf(target.content)
  // 语义收口：`null` 与 `undefined` 一样视为「不做乐观锁校验」（归一后判定）
  const expectedRevision = req.revision ?? undefined
  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    return {
      ok: false,
      conflict: true,
      reason: 'revision-mismatch',
      message: '记忆文件已被其它操作修改，请重新加载后再操作。',
      content: target.content,
      revision: currentRevision
    }
  }

  const applied = applyEntryOp(target.content, req.op, { header: target.header })
  if (!applied.ok) {
    return {
      ok: false,
      conflict: applied.conflict,
      reason: applied.reason,
      message: applied.conflict
        ? '目标条目已被其它操作修改，请重新加载后再操作。'
        : `条目操作被拒绝：${applied.reason}`,
      content: target.content,
      revision: currentRevision
    }
  }

  const stats = inspectMemoryDoc(applied.content, target.budget, {
    archiveAdvice: target.archiveAdvice
  })
  // 归档不参与预算；全局 / 项目记忆的条目级写入走与 remember() 相同的守卫（memory.ts:304-309）
  if (req.scope !== 'archive' && stats.overBudget && !req.force) {
    return {
      ok: false,
      conflict: false,
      reason: 'over-budget',
      message:
        `超出预算（当前 ${stats.chars}/${stats.maxChars} 字，${stats.entries}/${stats.maxEntries} 条，` +
        `最长单条 ${stats.longestEntryChars}/${stats.maxEntryChars} 字），未写入。` +
        (req.scope === 'project'
          ? '请精简项目记忆条目（或把长内容写进项目 .mir/rules.md / 归档）。'
          : '请用 mir_memory_compact 合并同类条目（会先把被合并的原文备份进归档），或用 mir_memory_archive 存入归档主题。'),
      content: target.content,
      revision: currentRevision
    }
  }

  atomicWrite(target.path, applied.content)
  return {
    ok: true,
    path: target.path,
    content: applied.content,
    revision: revisionOf(applied.content),
    stats
  }
}

/* -------------------------------------------------------------------------- */
/* 供自测 / UI 复用的小工具                                                     */
/* -------------------------------------------------------------------------- */

export const __MEMORY_LIBRARY_FOR_TEST = {
  revisionOf,
  atomicWrite,
  hasLiteralNewlineEscape
}
