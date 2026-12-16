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

/**
 * 剥掉路径前导的 `./`（可连续多个）。
 *
 * `normalizeTargetPath` 只统一反斜杠、**不解 `./` 前缀**，于是 `./README.md` 里那个 `/` 会让
 * 「裸文件名」判定误判成「含目录的相对路径」——用户投诉的 `README.md` 跨项目兜底就会从
 * `./README.md` 这个写法原样复现（渲染侧 `` `./README.md` `` 与散文 `./README.md` 都会成链）。
 * ``.\\README.md`` 已由 `normalizeTargetPath` 归一成 `./README.md`，因此这里一并覆盖。
 * 注意：只剥 `./`，**不**剥 `../`（`../README.md` 显式指明了父目录，属于「含目录的相对路径」）。
 */
export function stripLeadingDotSegments(p: string): string {
  let value = normalizeSlashes(p ?? '').trim()
  while (value.startsWith('./')) value = value.slice(2)
  return value
}

/**
 * 解析用的统一归一化（**「是否裸文件名」判定与「相对路径拼接」共用同一口径**）：
 * 1. `splitLineSuffix` 拆掉 `:行号` / `:行:列`；
 * 2. `normalizeTargetPath`：去包裹引号 / `file://` 解码 / 百分号解码 / 反斜杠归一成 `/`；
 * 3. `stripLeadingDotSegments`：剥掉前导 `./`（`././README.md` -> `README.md`）。
 *
 * `isBareFileName` / `collectResolveBaseDirs` / `collectResolveSearchRoots` / `resolveCandidatePaths`
 * 以及 `openTarget.ts` 的各个打开入口全部走这里，避免「判定用 `./README.md`、拼接用 `README.md`」两套字符串。
 */
export function normalizeResolveTarget(raw: string): { path: string; line?: number } {
  const suffix = splitLineSuffix(raw ?? '')
  const normalized = stripLeadingDotSegments(normalizeTargetPath(suffix.path))
  return suffix.line ? { path: normalized, line: suffix.line } : { path: normalized }
}

/**
 * 「裸文件名」判定：相对路径里**没有任何目录分隔符**（`README.md` / `gateway.ts` / `index.ts:12` /
 * `./README.md` / `.\\README.md` / `././README.md`）。
 *
 * 为什么要单独区分：裸文件名信息量太低——几乎每个项目都有一个 `README.md`。若允许它按
 * 「activeProject -> 其余项目」逐级降级，用户在 Mirai 会话里点 `README.md` 会跳到 MIR 自己的
 * README（用户反馈「降级兜底做的有点过头了」）。因此裸文件名只允许在**本会话范围内**解析，
 * 含 `/` 的相对路径（`src/main/foo.ts` / `docs/README.md` / `../README.md`）信息足够具体，
 * 仍保留全部跨项目降级。
 *
 * 口径统一走 `normalizeResolveTarget`（含剥前导 `./`），不再直接看 `normalizeTargetPath` 的原始串。
 */
export function isBareFileName(raw: string): boolean {
  const { path: normalized } = normalizeResolveTarget(raw)
  if (!normalized) return false
  if (!isRelativeTargetPath(normalized)) return false
  return !normalized.includes('/')
}

/**
 * 「只允许在本会话范围内解析」的判定 = 裸文件名 **或** 以 `../` 开头的相对路径。
 *
 * `../README.md` 本身不算裸文件名（它显式指明了父目录，`isBareFileName` 返回 false），
 * 但它的语义同样绑定「当前所在目录」：把它拼到**别的项目根**上（`<activeProject>/../README.md`）
 * 会跑到项目外面去，恰好可能命中另一个项目的上层目录（例如 `~/Documents/GitHub/README.md`），
 * 等于换个写法复现「降级过头」。因此 `../` 前缀也收口到本会话范围（`contextDirs` + `remoteCwd`）：
 * 普通项目会话 cwd = 项目根时，monorepo 里的 `../shared/acp.ts` 仍能解析（cwd 就在会话范围内）。
 *
 * 真正含目录的 `src/main/foo.ts` / `docs/README.md` / `reports/02_x.pdf` 返回 false，保留跨项目降级。
 */
export function isSessionScopedPath(raw: string): boolean {
  const { path: normalized } = normalizeResolveTarget(raw)
  if (!normalized) return false
  if (!isRelativeTargetPath(normalized)) return false
  if (!normalized.includes('/')) return true
  return normalized === '..' || normalized.startsWith('../')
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

/** 解析作用域：由调用方（store）或自测传入的纯数据，便于把「降级范围」规则集中到本文件。 */
export interface ResolveScopeOptions {
  /** 当前会话 cwd（`remoteStore.currentCwd`）；Mirai 会话下为 `~/.mir/assistant-workspace` */
  remoteCwd?: string | null
  /** 当前激活项目（虚拟 mir-workspace 会被跳过） */
  activeProject?: Project | null
  /** 全部项目 */
  projects?: Project[]
  /** 同消息上下文里出现的**绝对目录**（`extractContextAbsoluteDirs` 的结果） */
  contextDirs?: string[]
  /** 同消息上下文里绝对路径所属的项目根目录（仅对含 `/` 的相对路径生效） */
  contextProjectRoots?: string[]
}

/**
 * 按「路径具体度」收集相对路径解析的基准目录（按优先级去重）：
 *
 * - **会话内路径**（`isSessionScopedPath`：裸文件名 / `./README.md` / `../README.md`）：
 *   只返回本会话范围——`contextDirs` + `remoteCwd`；**不拿** `activeProject` / 其余项目
 *   （包括上下文绝对路径所属项目根）当基准目录。
 * - **含目录的相对路径**（`src/main/foo.ts` / `docs/README.md`）：`contextProjectRoots`
 *   + `contextDirs` + `remoteCwd` + `activeProject`(非虚拟) + `projects`(其余非虚拟)。
 *
 * 绝对路径 / `~/...` 由调用方提前短路，不进入此函数。
 */
export function collectResolveBaseDirs(
  rawPath: string,
  options: ResolveScopeOptions
): string[] {
  // 与 isBareFileName 同口径：先归一化（含剥前导 `./`）再判「是否只允许会话内解析」。
  const { path: normalized } = normalizeResolveTarget(rawPath)
  const sessionScoped = isSessionScopedPath(normalized)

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

  // 会话内路径（裸文件名 / `./` / `../`）到此为止：不拿 activeProject / 其余项目当基准目录。
  if (!sessionScoped) {
    for (const root of options.contextProjectRoots ?? []) addDir(root)
  }
  for (const ctxDir of options.contextDirs ?? []) addDir(ctxDir)
  addDir(options.remoteCwd)

  if (!sessionScoped) {
    if (options.activeProject && !isMirWorkspaceProject(options.activeProject)) {
      addDir(options.activeProject.path)
    }
    for (const project of options.projects ?? []) {
      if (isMirWorkspaceProject(project)) continue
      addDir(project.path)
    }
  }

  return baseDirs
}

/**
 * 收集「全树 searchFiles 后缀搜索」的根目录（按优先级去重）：
 *
 * - **会话内路径**（裸文件名 / `./` / `../`）：只允许在**本会话范围**内搜——`contextDirs` + `remoteCwd`
 *   （保住历史修复：普通项目会话 cwd = 项目根时 `gateway.ts` 仍能搜到 `src/main/remote/gateway.ts`），**不跨项目**；
 * - **含目录的相对路径**：`contextProjectRoots` + `contextDirs` + `remoteCwd` + `activeProject` + `projects`。
 */
export function collectResolveSearchRoots(
  rawPath: string,
  options: ResolveScopeOptions
): string[] {
  const { path: normalized } = normalizeResolveTarget(rawPath)
  const sessionScoped = isSessionScopedPath(normalized)

  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (dir?: string | null) => {
    if (!dir || !dir.trim()) return
    const trimmed = trimProjectRoot(dir)
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    roots.push(trimmed)
  }

  if (!sessionScoped) {
    for (const root of options.contextProjectRoots ?? []) addRoot(root)
  }
  for (const ctxDir of options.contextDirs ?? []) addRoot(ctxDir)
  addRoot(options.remoteCwd)

  if (!sessionScoped) {
    if (options.activeProject && !isMirWorkspaceProject(options.activeProject)) {
      addRoot(options.activeProject.path)
    }
    for (const project of options.projects ?? []) {
      if (isMirWorkspaceProject(project)) continue
      addRoot(project.path)
    }
  }

  return roots
}

/**
 * 为相对路径收集候选解析路径（按优先级去重），按「路径具体度」分两档：
 *
 * 1. **会话内路径**（`isSessionScopedPath`：`README.md` / `./README.md` / `gateway.ts` / `../README.md`）：
 *    只允许在**本会话范围**内解析——`同消息上下文里的绝对目录 -> remoteCwd`。**绝不**拿 `activeProject`
 *    / 其余项目当基准目录，否则在 Mirai 会话里点 `README.md`（或 `./README.md`）会一路降级到 MIR 自己的
 *    README（已发生的用户投诉）。
 * 2. **含目录的相对路径**（`src/main/foo.ts` / `docs/README.md` / `reports/02_x.pdf`）：路径已足够具体，
 *    保留全部降级——`上下文目录/所属项目根 -> remoteCwd -> activeProject(非虚拟) -> 其余非虚拟项目`。
 *
 * 归一化统一走 `normalizeResolveTarget`（`splitLineSuffix` + `normalizeTargetPath` + 剥前导 `./`）。
 * 绝对路径与 `~/...` 不拼接项目目录，原样返回。
 */
export function resolveCandidatePaths(rawPath: string, options: ResolveScopeOptions): string[] {
  // 归一化口径与 isBareFileName / 拼接一致：`./README.md` -> `README.md`（不再出现 `<cwd>/./README.md`）。
  const { path: normalized } = normalizeResolveTarget(rawPath)
  if (!normalized) return []
  if (!isRelativeTargetPath(normalized)) {
    return [normalized]
  }

  const baseDirs = collectResolveBaseDirs(normalized, options)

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
