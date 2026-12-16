/**
 * Mirai 项目级记忆（~/.mir/project-memory/<slug>-<hash8>.md）。
 *
 * 设计取舍：
 * - **绝不写进项目仓库**（隐私扫描硬规则：仓库内不得出现个人记忆/本机路径），
 *   一律落在用户主目录 `~/.mir/project-memory/` 下，文件名由「项目目录名 slug + 绝对路径 sha1 前 8 位」组成，
 *   既人类可读又不会因为同名目录（如两个 `app/`）互相覆盖；
 * - 预算独立且比全局核心记忆更紧（2000 字 / 15 条 / 单条 300 字），因为项目记忆会随每个该目录下的会话注入；
 * - 复用 memory.ts 的 `createMemoryStore`，预算校验、读写、遗忘逻辑与全局记忆完全一致；
 * - 入参 cwd 必须是**绝对路径**且不含 `..` 段（防止相对路径 / 目录穿越把记忆写到意外位置）。
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import {
  createMemoryStore,
  type AssistantMemorySnapshot,
  type MemoryBudget,
  type MemoryStore
} from './memory'
// 标题常量与渲染进程（记忆编辑弹窗快速追加）共用同一份，防止两边字面量漂移
import { PROJECT_MEMORY_HEADER } from '../../shared/projectMemory'

export const PROJECT_MEMORY_DIR = join(homedir(), '.mir', 'project-memory')

/** 项目记忆独立预算（比全局核心记忆更紧） */
export const PROJECT_MEMORY_BUDGET: MemoryBudget = {
  maxChars: 2000,
  maxEntries: 15,
  maxEntryChars: 300
}

const SLUG_SAFE_RE = /[^A-Za-z0-9._-]/g
const HASH_LEN = 8

/**
 * 归一化 + 校验项目目录：必须绝对路径、不得含 `..` 段。
 * 返回去掉尾部分隔符、统一 `/` 的路径。
 */
export function normalizeProjectPath(cwd: string): string {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('项目路径不能为空')
  }
  const raw = cwd.trim()
  if (raw.split(/[/\\]+/).includes('..')) {
    throw new Error(`非法的项目路径（不允许包含 ".."）：${cwd}`)
  }
  if (!isAbsolute(raw)) {
    throw new Error(`项目路径必须是绝对路径：${cwd}`)
  }
  let normalized = normalize(raw).replace(/\\/g, '/')
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

/** 项目记忆文件名（不含扩展名）：`<slug>-<sha1(absPath).slice(0,8)>` */
export function projectMemoryKey(cwd: string): string {
  const normalized = normalizeProjectPath(cwd)
  const rawSlug = basename(normalized).replace(SLUG_SAFE_RE, '')
  const slug = rawSlug.replace(/^\.+/, '') || 'project'
  const hash8 = createHash('sha1').update(normalized).digest('hex').slice(0, HASH_LEN)
  return `${slug}-${hash8}`
}

/** 项目记忆文件绝对路径（始终位于 ~/.mir/project-memory/ 下，绝不落在项目仓库内） */
export function projectMemoryPath(cwd: string): string {
  return join(PROJECT_MEMORY_DIR, `${projectMemoryKey(cwd)}.md`)
}

function storeFor(cwd: string): MemoryStore {
  return createMemoryStore({
    file: projectMemoryPath(cwd),
    budget: PROJECT_MEMORY_BUDGET,
    header: PROJECT_MEMORY_HEADER,
    label: '项目记忆',
    noticeLabel: '项目记忆已超出预算',
    noticeTail: '可调用 mir_recall(scope="project") 读取全文，或精简条目。',
    archiveAdvice: '建议精简条目（项目记忆预算更紧）',
    overflowAdvice: '请精简项目记忆条目（或把长内容写进项目 .mir/rules.md / 归档）。'
  })
}

export function readProjectMemory(cwd: string): AssistantMemorySnapshot {
  return storeFor(cwd).read()
}

export function ensureProjectMemoryFile(cwd: string): string {
  return storeFor(cwd).ensureFile()
}

export function writeProjectMemory(cwd: string, content: string): AssistantMemorySnapshot {
  return storeFor(cwd).write(content)
}

export function rememberProjectMemory(
  cwd: string,
  note: string,
  opts?: { category?: string; replaceAll?: boolean; force?: boolean }
): AssistantMemorySnapshot & { added: boolean; warning?: string } {
  return storeFor(cwd).remember(note, opts)
}

export function forgetProjectMemory(cwd: string, query: string): AssistantMemorySnapshot & { removed: number } {
  return storeFor(cwd).forget(query)
}

export function projectMemoryPromptSlice(cwd: string): { text: string; notice: string; path: string } {
  const store = storeFor(cwd)
  const { text, notice } = store.promptSlice(store.read().content)
  return { text, notice, path: store.file }
}
