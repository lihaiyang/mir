import { useProjectStore, type Project } from '../stores/projects'
import { useTabStore } from '../stores/tabs'
import { useRemoteStore } from '../stores/remote'
import { useMirPreviewStore } from '../stores/mirPreview'
import { activateView } from './viewNavigation'
import {
  buildContextPrefixedPaths,
  decodeFileUrl,
  extractContextAbsoluteDirs,
  findOwnedProjectInList,
  isAbsolutePath,
  isMirInternalPath,
  isMirWorkspaceProject,
  isRelativeTargetPath,
  matchAndRankSearchedFiles,
  normalizeTargetPath,
  resolveCandidatePaths,
  resolveTargetPath,
  splitLineSuffix
} from './openTargetPaths'

export {
  decodeFileUrl,
  isMirInternalPath,
  isMirWorkspaceProject,
  isRelativeTargetPath,
  normalizeTargetPath,
  resolveCandidatePaths,
  resolveTargetPath,
  splitLineSuffix
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 仅按最长前缀匹配真正包含该路径的本地项目（不含虚拟 mir-workspace，不退化到兜底项目）。 */
export function findOwnedProjectForPath(filePath: string): Project | null {
  const projectStore = useProjectStore()
  return findOwnedProjectInList(filePath, projectStore.projects ?? [])
}

/** 按最长前缀匹配文件所属项目，匹配不到时退化为当前激活项目 / 第一个项目。 */
export function findProjectForPath(filePath: string): Project | null {
  const best = findOwnedProjectForPath(filePath)
  if (best) return best
  const projectStore = useProjectStore()
  const projects = projectStore.projects ?? []
  return projectStore.activeProject ?? projects[0] ?? null
}

function basename(p: string): string {
  const normalized = normalizeSlashes(p)
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

/**
 * 把路径归一成可直接比较的形式（不做 IO）：
 * - 反斜杠统一、折叠重复斜杠、去掉尾部斜杠；
 * - macOS 的 `/private/tmp` 与 `/tmp`（以及 /var、/etc）视为同一处；
 * - 大小写不敏感比较（macOS/Windows 默认卷大小写不敏感；做到「宁可合并也不重复开标签」）。
 */
export function comparablePath(p: string): string {
  let value = normalizeSlashes(p).trim().replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  if (!value) value = '/'
  value = value.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')
  return value.toLowerCase()
}

/** 同上，但额外用 main 侧 realpath 解析符号链接；解析失败（路径不存在 / IPC 不可用）回落到字符串归一。 */
async function canonicalPath(p: string): Promise<string> {
  let resolved = p
  try {
    const real = await window.electronAPI.realpath(p)
    if (real) resolved = real
  } catch {
    /* 路径不存在 / IPC 不可用时按原路径比较 */
  }
  return comparablePath(resolved)
}

async function pathExists(p: string): Promise<boolean> {
  try {
    if (typeof window.electronAPI?.exists === 'function') {
      return Boolean(await window.electronAPI.exists(p))
    }
    if (typeof window.electronAPI?.stat === 'function') {
      return (await window.electronAPI.stat(p)) !== null
    }
  } catch {
    /* ignore */
  }
  return false
}

const SEARCH_FILES_CACHE_TTL_MS = 10_000
const searchFilesCache = new Map<string, { files: string[]; expiresAt: number }>()
const searchFilesInFlight = new Map<string, Promise<string[]>>()

async function getProjectFilesCached(rootPath: string): Promise<string[]> {
  if (typeof window.electronAPI?.searchFiles !== 'function') return []
  const key = comparablePath(rootPath)
  const now = Date.now()
  const cached = searchFilesCache.get(key)
  if (cached && cached.expiresAt > now) {
    return cached.files
  }
  const pending = searchFilesInFlight.get(key)
  if (pending) return pending

  const promise = window.electronAPI
    .searchFiles({ rootPath, useIgnoreFiles: true })
    .then((res) => {
      const files = Array.isArray(res?.files) ? res.files : []
      searchFilesCache.set(key, { files, expiresAt: Date.now() + SEARCH_FILES_CACHE_TTL_MS })
      return files
    })
    .catch(() => [])
    .finally(() => {
      searchFilesInFlight.delete(key)
    })

  searchFilesInFlight.set(key, promise)
  return promise
}

function collectOrderedBaseDirs(contextPaths?: string[]): string[] {
  const remoteStore = useRemoteStore()
  const projectStore = useProjectStore()
  const activeProject = projectStore.activeProject
  const projects = projectStore.projects ?? []

  const dirs: string[] = []
  const seen = new Set<string>()
  const addDir = (dir?: string | null) => {
    if (!dir || !dir.trim()) return
    const norm = normalizeSlashes(dir).replace(/\/+$/, '') || '/'
    const key = norm.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(norm)
  }

  // 1. 上下文中出现过的绝对路径所属项目根目录，以及绝对目录本身
  if (contextPaths?.length) {
    for (const ctxRaw of contextPaths) {
      const { path: stripped } = splitLineSuffix(ctxRaw)
      const norm = normalizeTargetPath(stripped)
      if (norm && isAbsolutePath(norm)) {
        const owned = findOwnedProjectInList(norm, projects)
        if (owned?.path) addDir(owned.path)
      }
    }
    for (const absDir of extractContextAbsoluteDirs(contextPaths)) {
      addDir(absDir)
    }
  }

  // 2. remoteCwd -> activeProject(非虚拟) -> 其余非虚拟项目
  addDir(remoteStore.currentCwd)
  if (activeProject && !isMirWorkspaceProject(activeProject)) {
    addDir(activeProject.path)
  }
  for (const project of projects) {
    if (isMirWorkspaceProject(project)) continue
    addDir(project.path)
  }
  return dirs
}

function dedupePaths(paths: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    if (!p) continue
    const key = comparablePath(p)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

export interface ResolvedFileCandidates {
  /** 按优先级排序去重后的命中绝对路径列表（若为空则表示均未命中） */
  candidates: string[]
  /** 兜底路径（即使不存在也给出最有希望的拼装路径，供错误态展示） */
  fallbackPath: string
}

/**
 * 统一的文件路径异步解析器（复用于预览、编辑器打开、右键菜单）：
 * 1. 绝对路径或 `~/...`：直接探测（绝对路径做 exists 检查，若不存在仍保留原路径）。
 * 2. 相对路径直连：按「上下文绝对根目录 -> remoteCwd -> activeProject -> 其余非虚拟项目」探测 `fs:exists`。
 * 3. 上下文目录前缀组合：从同消息其他文件引用提取目录前缀（如 `src/main/remote`），组合相对路径（如 `src/main/remote/gateway.ts`）再探测 `fs:exists`。
 * 4. 文件树后缀搜索：若仍未命中，使用 `searchFiles`（10s TTL 缓存）在候选项目根目录精确匹配后缀并按「上下文前缀 > 路径更浅 > 字典序」排序。
 */
export async function resolveFileCandidates(
  rawPath: string,
  contextPaths?: string[]
): Promise<ResolvedFileCandidates> {
  const remoteStore = useRemoteStore()
  const projectStore = useProjectStore()
  const activeProject = projectStore.activeProject
  const suffix = splitLineSuffix(rawPath)
  const normalized = normalizeTargetPath(suffix.path)
  if (!normalized) {
    return { candidates: [], fallbackPath: '' }
  }

  if (!isRelativeTargetPath(normalized)) {
    return {
      candidates: (await pathExists(normalized)) ? [normalized] : [],
      fallbackPath: normalized
    }
  }

  const baseDirs = collectOrderedBaseDirs(contextPaths)
  const hits: string[] = []

  // Step 1: 相对路径直连探测
  const directCandidates = dedupePaths(
    baseDirs.map((dir) => resolveTargetPath(normalized, dir)).filter(Boolean)
  )
  for (const candidate of directCandidates) {
    if (await pathExists(candidate)) {
      hits.push(candidate)
    }
  }
  if (hits.length > 0) {
    return { candidates: hits, fallbackPath: hits[0] }
  }

  // Step 2: 上下文目录前缀组合探测（如 context=`src/main/remote/telegramBot.ts`, target=`gateway.ts`）
  const prefixedRelPaths = buildContextPrefixedPaths(normalized, contextPaths)
  if (prefixedRelPaths.length > 0) {
    const prefixedAbsCandidates: string[] = []
    for (const prefixed of prefixedRelPaths) {
      if (isAbsolutePath(prefixed)) {
        prefixedAbsCandidates.push(prefixed)
      } else {
        for (const dir of baseDirs) {
          prefixedAbsCandidates.push(resolveTargetPath(prefixed, dir))
        }
      }
    }
    for (const candidate of dedupePaths(prefixedAbsCandidates)) {
      if (await pathExists(candidate)) {
        hits.push(candidate)
      }
    }
    if (hits.length > 0) {
      return { candidates: hits, fallbackPath: hits[0] }
    }
  }

  // Step 3: 项目文件树 searchFiles 精确后缀匹配与排序
  const searchRoots: string[] = []
  const seenRoots = new Set<string>()
  const addSearchRoot = (dir?: string | null) => {
    if (!dir || !dir.trim()) return
    const norm = normalizeSlashes(dir).replace(/\/+$/, '') || '/'
    const key = norm.toLowerCase()
    if (seenRoots.has(key)) return
    seenRoots.add(key)
    searchRoots.push(norm)
  }
  if (remoteStore.currentCwd) addSearchRoot(remoteStore.currentCwd)
  if (activeProject && !isMirWorkspaceProject(activeProject)) addSearchRoot(activeProject.path)
  for (const p of projectStore.projects ?? []) {
    if (!isMirWorkspaceProject(p)) addSearchRoot(p.path)
  }

  const searchedHits: string[] = []
  for (const root of searchRoots) {
    const files = await getProjectFilesCached(root)
    if (!files.length) continue
    const ranked = matchAndRankSearchedFiles(normalized, root, files, contextPaths)
    for (const h of ranked) searchedHits.push(h)
  }
  const dedupedSearched = dedupePaths(searchedHits)
  if (dedupedSearched.length > 0) {
    return { candidates: dedupedSearched, fallbackPath: dedupedSearched[0] }
  }

  // Step 4: 均未命中时，给出兜底路径用于错误态展示
  const fallbackBase =
    (activeProject && !isMirWorkspaceProject(activeProject) ? activeProject.path : '') ||
    remoteStore.currentCwd ||
    baseDirs[0]
  return {
    candidates: [],
    fallbackPath: resolveTargetPath(normalized, fallbackBase)
  }
}

/**
 * 打开（或激活）文件预览：
 * - 当处于 Mir 助理视图（remoteStore.active）时，直接在 Mir 顶部下拉预览幕布中就地打开，
 *   不跳转、不污染用户的项目工作区；幕布顶栏保留一键「在所属项目中打开」升舱按钮。
 * - 当处于普通项目工作区时，继续在对应项目工作区的 file 标签中打开（同路径自动去重激活）。
 */
export function openFileForPreview(rawPath: string, line?: number, contextPaths?: string[]): void {
  const remoteStore = useRemoteStore()
  const suffix = splitLineSuffix(rawPath)
  const targetLine = line ?? suffix.line
  const normalized = normalizeTargetPath(suffix.path)
  if (!normalized) return

  if (remoteStore.active) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates, fallbackPath }) => {
      const hitPath = candidates[0] || fallbackPath
      if (!hitPath) return
      useMirPreviewStore().openFile(hitPath, targetLine, {
        rawPath: normalized,
        candidates: candidates.length > 1 ? candidates : undefined
      })
    })
    return
  }
  void openFileInProjectTab(rawPath, line, contextPaths)
}

/**
 * 显式在项目工作区标签中打开文件（供项目内点击及 Mir 预览幕布的「在项目中打开」升舱按钮使用）。
 */
export async function openFileInProjectTab(
  rawPath: string,
  line?: number,
  contextPaths?: string[]
): Promise<void> {
  const tabStore = useTabStore()
  const projectStore = useProjectStore()
  // `src/main/ipc.ts:42` 这种写法（工具输出里很常见）在这里拆出行号。
  const suffix = splitLineSuffix(rawPath)
  const targetLine = line ?? suffix.line
  const normalized = normalizeTargetPath(suffix.path)
  if (!normalized) return

  let filePath = ''
  if (isRelativeTargetPath(normalized)) {
    const { candidates, fallbackPath } = await resolveFileCandidates(rawPath, contextPaths)
    filePath = candidates[0] || fallbackPath
  } else {
    filePath = resolveTargetPath(suffix.path, projectStore.activeProject?.path)
  }
  if (!filePath) return

  const project = findProjectForPath(filePath)
  if (!project) {
    void window.electronAPI.openPath(filePath)
    return
  }
  // 会话可能在 Mir 视图 / 内置浏览器视图里，先切到项目视图再开标签，否则新标签不可见。
  if (projectStore.activeProjectId !== project.id) {
    activateView({ kind: 'project', id: project.id }, { userInitiated: true })
  }
  // 去重口径：realpath（解符号链接 / /tmp↔/private/tmp / 大小写）后再比，避免同一文件开两个标签。
  const targetKey = await canonicalPath(filePath)
  const fileTabs = tabStore.getAllTabs(project.id).filter((tab) => tab.type === 'file')
  let existing = fileTabs.find((tab) => tab.filePath && comparablePath(tab.filePath) === targetKey)
  if (!existing) {
    for (const tab of fileTabs) {
      if (!tab.filePath) continue
      if ((await canonicalPath(tab.filePath)) === targetKey) {
        existing = tab
        break
      }
    }
  }
  if (existing) {
    if (targetLine && existing.fileLine !== targetLine) {
      void tabStore.updateTab(project.id, existing.id, { fileLine: targetLine })
    }
    void tabStore.setActiveTab(project.id, existing.id)
    return
  }
  void tabStore.addTab(project.id, 'file', {
    title: basename(filePath) || filePath,
    filePath,
    ...(targetLine ? { fileLine: targetLine } : {})
  })
}

/**
 * 在访达（资源管理器）中显示文件；目录同样适用（main 侧按类型分流）。
 * main 侧现在会返回 { ok, error }：幽灵路径只记日志、不弹 toast（后台噪声不打扰用户）。
 */
export function revealInFinder(rawPath: string, contextPaths?: string[]): void {
  const projectStore = useProjectStore()
  const doReveal = (filePath: string) => {
    if (!filePath) return
    // env.d.ts 里 showItemInFolder 仍声明为 void（该文件由并行任务改，不在此处改类型声明），
    // 这里按运行时真实形状（main 侧返回 RevealResult）读取结果。
    const reveal = window.electronAPI.showItemInFolder(filePath) as unknown as Promise<
      { ok?: boolean; error?: string } | undefined
    >
    void Promise.resolve(reveal)
      .then((result) => {
        if (result && result.ok === false) {
          console.warn('[openTarget] revealInFinder failed:', filePath, result.error)
        }
      })
      .catch((error: unknown) => {
        console.warn('[openTarget] revealInFinder threw:', filePath, error)
      })
  }

  const suffix = splitLineSuffix(rawPath)
  const normalized = normalizeTargetPath(suffix.path)
  if (!normalized) return
  if (isRelativeTargetPath(normalized)) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates, fallbackPath }) => {
      doReveal(candidates[0] || fallbackPath)
    })
    return
  }
  doReveal(resolveTargetPath(suffix.path, projectStore.activeProject?.path))
}

/** 复制路径到剪贴板（已归一化为绝对路径，便于直接粘贴到终端）。 */
export function copyTargetPath(rawPath: string, contextPaths?: string[]): void {
  const projectStore = useProjectStore()
  const suffix = splitLineSuffix(rawPath)
  const normalized = normalizeTargetPath(suffix.path)
  if (!normalized) return
  if (isRelativeTargetPath(normalized)) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates, fallbackPath }) => {
      const target = candidates[0] || fallbackPath
      if (target) {
        void navigator.clipboard.writeText(target).catch(() => {})
      }
    })
    return
  }
  const filePath = resolveTargetPath(suffix.path, projectStore.activeProject?.path)
  if (!filePath) return
  void navigator.clipboard.writeText(filePath).catch(() => {})
}

/**
 * 中间省略：保留首尾片段，中间用 `…` 填充。
 * 用字符预算而不是 `direction: rtl` + `text-overflow`，避免路径被反向渲染、也避免依赖容器宽度测量。
 */
export function middleTruncate(text: string, maxChars: number): string {
  const value = text ?? ''
  if (maxChars <= 0 || value.length <= maxChars) return value
  if (maxChars <= 5) return `${value.slice(0, maxChars - 1)}…`
  const head = Math.ceil((maxChars - 1) / 2)
  const tail = maxChars - 1 - head
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`
}
