import { MIR_WORKSPACE_PROJECT_ID, type Project } from '../stores/projects'

/** `file:///abs/path` -> 本地绝对路径（复用原 markdownLink 中的实现，行为保持不变）。 */
export function decodeFileUrl(rawHref: string): string {
  try {
    const parsed = new URL(rawHref)
    if (parsed.protocol !== 'file:') return ''
    let pathname = decodeURIComponent(parsed.pathname)
    // On Windows, file:///C:/foo -> pathname is /C:/foo
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1)
    }
    return pathname
  } catch {
    return decodeURIComponent(rawHref.replace(/^file:\/\//, ''))
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

export function isRelativeTargetPath(raw: string): boolean {
  const p = normalizeTargetPath(raw)
  if (!p) return false
  if (isAbsolutePath(p)) return false
  if (p === '~' || p.startsWith('~/')) return false
  return true
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/')
}

function trimProjectRoot(p: string): string {
  const normalized = normalizeSlashes(p).replace(/\/+$/, '')
  return normalized === '' ? '/' : normalized
}

export function isMirWorkspaceProject(project: Pick<Project, 'id' | 'virtual'> | null | undefined): boolean {
  if (!project) return false
  return project.virtual === 'mir-workspace' || project.id === MIR_WORKSPACE_PROJECT_ID
}

/**
 * 判断路径是否位于 `~/.mir/` 内部目录（如 `~/.mir/assistant-workspace`、`~/.mir/workspaces/...` 等）。
 * 注意：仅匹配 `/.mir/`（或 `~/.../.mir/`）下的内部目录，不影响用户在普通路径下打开名为 `mir` 的源码仓库
 * （如 `~/Documents/GitHub/mir`）。
 */
export function isMirInternalPath(filePath: string): boolean {
  const normalized = normalizeSlashes(filePath).trim()
  if (!normalized) return false
  // 匹配 `/.mir/...` 或 `~/.mir/...` 或 `/.mir` 结尾
  return /(?:^|\/)\.mir(?:\/|$)/.test(normalized)
}

/**
 * 把会话里出现的各种写法归一化成可用的路径：
 * - 去掉包裹用的反引号 / 引号；
 * - `file://` URL 解码成本地路径；
 * - 百分号编码还原；
 * - 反斜杠统一成 `/`。
 */
export function normalizeTargetPath(raw: string): string {
  let p = (raw ?? '').trim()
  if (!p) return ''
  p = p.replace(/^[`'"]+/, '').replace(/[`'"]+$/, '')
  if (p.startsWith('file://')) {
    const decoded = decodeFileUrl(p)
    if (decoded) p = decoded
  }
  p = safeDecode(p)
  return normalizeSlashes(p.trim())
}

/**
 * 拆掉 `路径:行号` / `路径:行:列` 后缀（中英文冒号都认）。
 * 只在「冒号后面是纯数字」时拆，避免误伤 `C:\\foo` 或文件名里的冒号。
 */
export function splitLineSuffix(raw: string): { path: string; line?: number } {
  const value = (raw ?? '').trim()
  const match = /^(.*?)[:：](\d+)(?:[:：](\d+))?$/.exec(value)
  if (!match) return { path: value }
  const line = Number(match[2])
  return { path: match[1], ...(line > 0 ? { line } : {}) }
}

/** 相对路径按项目根拼成绝对路径；无法归属项目时原样返回。 */
export function resolveTargetPath(raw: string, projectPath?: string | null): string {
  const p = normalizeTargetPath(raw)
  if (!p) return ''
  if (isAbsolutePath(p)) return p
  // `~/...` 只能在 main 侧展开（renderer 拿不到 home 目录）：fs:readFile / fs:previewDocument
  // 会先做 `~` -> os.homedir() 展开，所以这里原样返回，保留用户写法。
  if (p.startsWith('~/') || p === '~') return p
  const root = projectPath ? trimProjectRoot(projectPath) : ''
  if (!root) return p
  return normalizeSlashes(`${root}/${p.replace(/^\.\//, '')}`)
}

/**
 * 从上下文文件引用列表中提取去重后的目录前缀（按出现顺序保留相对目录 / 绝对目录）。
 * 例如 `src/main/remote/telegramBot.ts` -> `src/main/remote`；
 * `/Users/alice/repo/src/main/remote/telegramBot.ts` -> `/Users/alice/repo/src/main/remote`。
 * 单段裸文件名（如 `gateway.ts`）无目录前缀，跳过。
 */
export function extractContextDirPrefixes(contextPaths?: string[]): string[] {
  if (!contextPaths?.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of contextPaths) {
    const { path: stripped } = splitLineSuffix(raw)
    const normalized = normalizeTargetPath(stripped)
    if (!normalized) continue
    const clean = normalized.replace(/^\.\//, '').replace(/\/+$/, '')
    const slashIdx = clean.lastIndexOf('/')
    if (slashIdx <= 0) continue
    const dir = clean.slice(0, slashIdx)
    if (!dir || dir === '.' || dir === '~') continue
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

/**
 * 从上下文路径中提取可能是「已知项目绝对根目录」或绝对目录的路径，用于优先探测。
 * 若 contextPath 是绝对路径且包含已知项目根目录，则优先返回该项目；
 * 也可直接返回绝对目录前缀本身用于直连拼接。
 */
export function extractContextAbsoluteDirs(contextPaths?: string[]): string[] {
  if (!contextPaths?.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of contextPaths) {
    const { path: stripped } = splitLineSuffix(raw)
    const normalized = normalizeTargetPath(stripped)
    if (!normalized || !isAbsolutePath(normalized)) continue
    const clean = normalized.replace(/\/+$/, '')
    const slashIdx = clean.lastIndexOf('/')
    if (slashIdx <= 0) continue
    const dir = clean.slice(0, slashIdx)
    if (!dir) continue
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

/**
 * 结合上下文目录前缀与相对路径，生成优先探测的相对/绝对组合路径列表（去重）。
 * 例如 contextPaths = ['src/main/remote/telegramBot.ts']，rawPath = 'gateway.ts'：
 * 返回 ['src/main/remote/gateway.ts']。
 * 若 rawPath 本身已是绝对路径或 `~/...`，返回空数组（无需前缀组合）。
 */
export function buildContextPrefixedPaths(rawPath: string, contextPaths?: string[]): string[] {
  const { path: stripped } = splitLineSuffix(rawPath)
  const normalized = normalizeTargetPath(stripped)
  if (!normalized || !isRelativeTargetPath(normalized)) return []
  const cleanTarget = normalized.replace(/^\.\//, '')
  const dirs = extractContextDirPrefixes(contextPaths)
  if (!dirs.length) return []

  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    // 若 target 已经与 dir 尾部重合或包含完整路径且等于 dir/basename，仍去重
    const joined = normalizeSlashes(`${dir}/${cleanTarget}`)
    const key = joined.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(joined)
  }
  return out
}

/**
 * 针对 `searchFiles` 返回的相对路径列表，按裸文件名或路径后缀精确匹配，并按：
 * 「命中上下文目录前缀 > 路径更浅（段数更少） > 字典序」排序，返回去重后的绝对路径数组。
 */
export function matchAndRankSearchedFiles(
  rawTarget: string,
  rootPath: string,
  relFiles: string[],
  contextPaths?: string[]
): string[] {
  const { path: stripped } = splitLineSuffix(rawTarget)
  const normalizedTarget = normalizeTargetPath(stripped).replace(/^\.\//, '')
  if (!normalizedTarget || !relFiles.length) return []

  const cleanRoot = trimProjectRoot(rootPath)
  if (!cleanRoot) return []

  const targetLower = normalizedTarget.toLowerCase()
  const contextDirs = extractContextDirPrefixes(contextPaths).map((d) => d.toLowerCase())

  interface RankedHit {
    absPath: string
    contextScore: number
    depth: number
    relLower: string
  }

  const hits: RankedHit[] = []
  const seenAbs = new Set<string>()

  for (const rawRel of relFiles) {
    const rel = normalizeSlashes(rawRel).replace(/^\.\//, '').replace(/^\/+/, '')
    if (!rel) continue
    const relLower = rel.toLowerCase()
    const matched = relLower === targetLower || relLower.endsWith(`/${targetLower}`)
    if (!matched) continue

    const absPath = normalizeSlashes(`${cleanRoot}/${rel}`)
    const absKey = absPath.toLowerCase()
    if (seenAbs.has(absKey)) continue
    seenAbs.add(absKey)

    const slashIdx = relLower.lastIndexOf('/')
    const relDirLower = slashIdx >= 0 ? relLower.slice(0, slashIdx) : ''
    // 判断是否命中上下文目录前缀（支持相对目录或绝对目录尾部包含 relDir）
    let contextScore = 0
    if (contextDirs.length > 0 && relDirLower) {
      for (const ctxDir of contextDirs) {
        if (
          ctxDir === relDirLower ||
          ctxDir.endsWith(`/${relDirLower}`) ||
          relDirLower.startsWith(`${ctxDir}/`)
        ) {
          contextScore = 2
          break
        }
        // 次优：同一上层目录下
        const topCtx = ctxDir.split('/')[0]
        const topRel = relDirLower.split('/')[0]
        if (topCtx && topRel && topCtx === topRel) {
          contextScore = Math.max(contextScore, 1)
        }
      }
    }

    const depth = rel.split('/').length
    hits.push({ absPath, contextScore, depth, relLower })
  }

  hits.sort((a, b) => {
    if (a.contextScore !== b.contextScore) return b.contextScore - a.contextScore
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.relLower.localeCompare(b.relLower)
  })

  return hits.map((h) => h.absPath)
}

/**
 * 为相对路径收集候选解析路径（按优先级去重）：
 * 1. `remoteCwd`（如当前会话 cwd）
 * 2. 当前活跃普通项目 `activeProject?.path`（非虚拟）
 * 3. `projects` 中其余非虚拟项目路径
 */
export function resolveCandidatePaths(
  rawPath: string,
  options: {
    remoteCwd?: string | null
    activeProject?: Project | null
    projects?: Project[]
  }
): string[] {
  const normalized = normalizeTargetPath(rawPath)
  if (!normalized) return []
  if (!isRelativeTargetPath(normalized)) {
    return [normalized]
  }

  const baseDirs: string[] = []
  const seenDirs = new Set<string>()
  const addDir = (dir?: string | null) => {
    if (!dir || !dir.trim()) return
    const trimmed = trimProjectRoot(dir)
    const key = trimmed.toLowerCase()
    if (seenDirs.has(key)) return
    seenDirs.add(key)
    baseDirs.push(trimmed)
  }

  addDir(options.remoteCwd)
  if (options.activeProject && !isMirWorkspaceProject(options.activeProject)) {
    addDir(options.activeProject.path)
  }
  for (const project of options.projects ?? []) {
    if (isMirWorkspaceProject(project)) continue
    addDir(project.path)
  }

  const out: string[] = []
  const seenPaths = new Set<string>()
  for (const dir of baseDirs) {
    const candidate = resolveTargetPath(normalized, dir)
    if (!candidate) continue
    const key = candidate.toLowerCase()
    if (seenPaths.has(key)) continue
    seenPaths.add(key)
    out.push(candidate)
  }
  return out
}

/**
 * 仅按最长前缀匹配真正包含该路径的本地项目（不含虚拟 mir-workspace，不退化到兜底项目）。
 * 若目标路径位于 `~/.mir/` 内部目录，且命中项目的根目录并不包含 `.mir`（例如用户把家目录 `~` 添加为了项目），
 * 不应将其误归属到 `~` 项目。
 */
export function findOwnedProjectInList(filePath: string, projects: Project[]): Project | null {
  if (!projects.length) return null
  const target = normalizeSlashes(filePath)
  const internalMirPath = isMirInternalPath(target)
  let best: Project | null = null
  let bestLength = -1
  for (const project of projects) {
    if (isMirWorkspaceProject(project)) continue
    const root = trimProjectRoot(project.path ?? '')
    if (!root) continue
    if (target === root || target.startsWith(`${root}/`)) {
      // ~/.mir/... 下的内部文件，不能归属给不含 `.mir` 的上层项目（如家目录 `~`）
      if (internalMirPath && !isMirInternalPath(root)) {
        continue
      }
      if (root.length > bestLength) {
        best = project
        bestLength = root.length
      }
    }
  }
  return best
}
