import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export interface PathMentionEntry {
  /** 展示名（文件名或目录名） */
  name: string
  /** 写入输入框的插入路径（项目内为相对路径如 `src/main`，任意路径模式为 `~/...` 或 `/...` 或 `./...`） */
  insertPath: string
  /** 次级路径提示（父目录路径等） */
  hint: string
  /** 条目类型 */
  kind: 'directory' | 'file'
}

export interface ListPathMentionsParams {
  cwd?: string
  query?: string
  limit?: number
}

const DEFAULT_LIMIT = 30
const MAX_LIMIT = 60
const MAX_WALK_VISITS = 4000
const MAX_WALK_DEPTH = 8
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  '.cache',
  '__pycache__',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  'target',
  'build',
  '.turbo'
])

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function fuzzySubsequenceScore(query: string, target: string): number | null {
  if (!query) return 0
  if (!target) return null
  const q = query.toLowerCase()
  const t = target.toLowerCase()

  let qi = 0
  let score = 0
  let lastIdx = -1
  let streak = 0

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      score += 10
      if (lastIdx === ti - 1) {
        streak += 5
        score += streak
      } else {
        streak = 0
      }
      if (ti === 0 || t[ti - 1] === '/' || t[ti - 1] === '.' || t[ti - 1] === '-' || t[ti - 1] === '_') {
        score += 15
      }
      lastIdx = ti
      qi++
    }
  }

  if (qi < q.length) return null
  // Prefer shorter / tighter matches
  score -= (target.length - query.length) * 0.1
  // Bonus for exact substring or prefix match
  const idx = t.indexOf(q)
  if (idx === 0) score += 40
  else if (idx > 0) score += 20
  return score
}

function isBrowsePathMode(rawQuery: string): boolean {
  if (!rawQuery) return false
  if (rawQuery.startsWith('~') || rawQuery.startsWith('/') || rawQuery.startsWith('./') || rawQuery.startsWith('../')) {
    return true
  }
  if (process.platform === 'win32' && (/^[A-Za-z]:[/\\]/.test(rawQuery) || rawQuery.startsWith('.\\') || rawQuery.startsWith('..\\'))) {
    return true
  }
  return rawQuery.includes('/') || (process.platform === 'win32' && rawQuery.includes('\\'))
}

function expandHome(input: string): string {
  const home = os.homedir()
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2))
  }
  return input
}

/**
 * 判断是“按父目录浏览”还是“项目内模糊检索”：
 * - `@~`, `@~/`, `@/`, `@./`, `@../`, `@src/ag` 等含路径前缀/分隔符的场景：
 *   尝试按父目录列出子项并按最后一段过滤；
 *   若以 `src/ag` 这类相对项目路径开头且作为目录不存在时，也会回退到项目内模糊检索以增强容错。
 */
async function browseDirectory(
  rawQuery: string,
  cwd: string | undefined,
  limit: number
): Promise<PathMentionEntry[] | null> {
  const normalized = rawQuery.replace(/\\/g, '/')

  // Special case: `@~` without trailing slash -> treat as browsing `~/`
  const effective = normalized === '~' ? '~/' : normalized

  const lastSlash = effective.lastIndexOf('/')
  if (lastSlash < 0) return null

  const dirPrefixRaw = effective.slice(0, lastSlash + 1) // keeps trailing '/'
  const nameFilter = effective.slice(lastSlash + 1)

  let fsDir: string
  if (dirPrefixRaw.startsWith('~/')) {
    fsDir = expandHome(dirPrefixRaw)
  } else if (dirPrefixRaw.startsWith('/')) {
    fsDir = dirPrefixRaw
  } else if (process.platform === 'win32' && /^[A-Za-z]:\//.test(dirPrefixRaw)) {
    fsDir = dirPrefixRaw
  } else {
    const base = cwd && cwd.trim() ? cwd : os.homedir()
    fsDir = path.resolve(base, dirPrefixRaw)
  }

  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(fsDir, { withFileTypes: true })
  } catch {
    return null
  }

  const showHidden = nameFilter.startsWith('.')
  const candidates: Array<{ entry: PathMentionEntry; score: number }> = []

  for (const d of entries) {
    const name = d.name
    if (!showHidden && name.startsWith('.')) continue

    let isDir = d.isDirectory()
    let isFile = d.isFile()
    if (!isDir && !isFile && d.isSymbolicLink()) {
      try {
        const st = await fs.promises.stat(path.join(fsDir, name))
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }
    if (!isDir && !isFile) continue

    const score = nameFilter ? fuzzySubsequenceScore(nameFilter, name) : 0
    if (score === null) continue

    const insertPath = `${dirPrefixRaw}${name}`
    const hint = dirPrefixRaw.length > 1 ? dirPrefixRaw.replace(/\/+$/, '') : dirPrefixRaw
    candidates.push({
      entry: {
        name,
        insertPath,
        hint,
        kind: isDir ? 'directory' : 'file'
      },
      score: score + (isDir ? 4 : 0)
    })
  }

  candidates.sort((a, b) => {
    if (!nameFilter) {
      if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'directory' ? -1 : 1
      return a.entry.name.localeCompare(b.entry.name)
    }
    if (b.score !== a.score) return b.score - a.score
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'directory' ? -1 : 1
    return a.entry.name.localeCompare(b.entry.name)
  })

  return candidates.slice(0, limit).map((c) => c.entry)
}

async function searchProjectWorkspace(
  cwd: string,
  rawQuery: string,
  limit: number
): Promise<PathMentionEntry[]> {
  const trimmed = rawQuery.trim()

  // Empty query in workspace: list top-level items immediately (dirs first, fast O(1))
  if (!trimmed) {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(cwd, { withFileTypes: true })
    } catch {
      return []
    }
    const top: PathMentionEntry[] = []
    for (const d of entries) {
      if (d.name.startsWith('.') && d.name !== '.env' && d.name !== '.gitignore') continue
      if (IGNORED_DIRS.has(d.name)) continue
      let isDir = d.isDirectory()
      let isFile = d.isFile()
      if (!isDir && !isFile && d.isSymbolicLink()) {
        try {
          const st = await fs.promises.stat(path.join(cwd, d.name))
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
      }
      if (!isDir && !isFile) continue
      top.push({
        name: d.name,
        insertPath: d.name,
        hint: '.',
        kind: isDir ? 'directory' : 'file'
      })
    }
    top.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return top.slice(0, limit)
  }

  // BFS walk up to MAX_WALK_DEPTH / MAX_WALK_VISITS so shallow & mid-depth files come first
  const showHidden = trimmed.startsWith('.') || trimmed.includes('/.')
  const matches: Array<{ entry: PathMentionEntry; score: number; depth: number }> = []
  let visited = 0

  const queue: Array<{ dir: string; relDir: string; depth: number }> = [
    { dir: cwd, relDir: '', depth: 0 }
  ]

  while (queue.length > 0 && visited < MAX_WALK_VISITS) {
    const current = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const d of entries) {
      if (visited >= MAX_WALK_VISITS) break
      const name = d.name
      if (!showHidden && name.startsWith('.')) continue
      if (IGNORED_DIRS.has(name)) continue

      let isDir = d.isDirectory()
      let isFile = d.isFile()
      const fullPath = path.join(current.dir, name)
      if (!isDir && !isFile && d.isSymbolicLink()) {
        try {
          const st = await fs.promises.stat(fullPath)
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
      }
      if (!isDir && !isFile) continue

      visited++
      const relPosix = current.relDir ? `${current.relDir}/${name}` : name

      // Match against basename and relative path, preferring basename hits
      const nameScore = fuzzySubsequenceScore(trimmed, name)
      const relScore = fuzzySubsequenceScore(trimmed, relPosix)
      let bestScore: number | null = null
      if (nameScore !== null && relScore !== null) {
        bestScore = Math.max(nameScore + 18, relScore)
      } else if (nameScore !== null) {
        bestScore = nameScore + 18
      } else if (relScore !== null) {
        bestScore = relScore
      }

      if (bestScore !== null) {
        matches.push({
          entry: {
            name,
            insertPath: relPosix,
            hint: current.relDir || '.',
            kind: isDir ? 'directory' : 'file'
          },
          score: bestScore - current.depth * 1.5 + (isDir ? 2 : 0),
          depth: current.depth
        })
      }

      if (isDir && current.depth + 1 < MAX_WALK_DEPTH) {
        queue.push({ dir: fullPath, relDir: relPosix, depth: current.depth + 1 })
      }
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.depth !== b.depth) return a.depth - b.depth
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'directory' ? -1 : 1
    return a.entry.insertPath.localeCompare(b.entry.insertPath)
  })

  return matches.slice(0, limit).map((m) => m.entry)
}

export async function listPathMentions(params: ListPathMentionsParams): Promise<PathMentionEntry[]> {
  const rawQuery = typeof params?.query === 'string' ? params.query : ''
  const cwd = typeof params?.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined
  const limit = Math.min(Math.max(1, Number(params?.limit) || DEFAULT_LIMIT), MAX_LIMIT)

  try {
    if (isBrowsePathMode(rawQuery)) {
      const browsed = await browseDirectory(rawQuery, cwd, limit)
      if (browsed !== null) return browsed
      // Relative subpath like `@src/ag` might fail direct directory listing if `src/` doesn't exist
      // at root; if it's not explicitly `~/`, `/`, `./`, `../`, fall back to fuzzy project search.
      const isExplicitFsPrefix =
        rawQuery.startsWith('~') ||
        rawQuery.startsWith('/') ||
        rawQuery.startsWith('./') ||
        rawQuery.startsWith('../')
      if (isExplicitFsPrefix || !cwd) return []
    }

    const baseCwd = cwd || os.homedir()
    if (!cwd) {
      // No project cwd -> browse home directory safely
      const homeQuery = rawQuery ? `~/${rawQuery}` : '~/'
      return (await browseDirectory(homeQuery, undefined, limit)) ?? []
    }

    return await searchProjectWorkspace(baseCwd, rawQuery, limit)
  } catch {
    return []
  }
}

export function normalizePosixPath(p: string): string {
  return toPosix(p)
}
