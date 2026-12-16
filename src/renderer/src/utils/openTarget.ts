import { useProjectStore, type Project } from '../stores/projects'
import { useTabStore } from '../stores/tabs'
import { useRemoteStore } from '../stores/remote'
import { useMirPreviewStore } from '../stores/mirPreview'
import i18n from '../i18n'
import { activateView } from './viewNavigation'
import {
  buildContextPrefixedPaths,
  collectResolveBaseDirs,
  collectResolveSearchRoots,
  decodeFileUrl,
  extractContextAbsoluteDirs,
  findOwnedProjectInList,
  isAbsolutePath,
  isMirInternalPath,
  isMirWorkspaceProject,
  isSessionScopedPath,
  isRelativeTargetPath,
  matchAndRankSearchedFiles,
  normalizeResolveTarget,
  normalizeTargetPath,
  resolveCandidatePaths,
  resolveTargetPath,
  splitLineSuffix,
  type ResolveScopeOptions
} from './openTargetPaths'

export {
  decodeFileUrl,
  isMirInternalPath,
  isMirWorkspaceProject,
  isRelativeTargetPath,
  normalizeResolveTarget,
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

/**
 * 从 store 读出「解析作用域」纯数据（规则本身在 openTargetPaths.ts 的纯函数里，
 * 便于 open-target:selftest 直接断言，不用造整堆 pinia store）。
 */
function buildResolveScope(contextPaths?: string[]): ResolveScopeOptions {
  const remoteStore = useRemoteStore()
  const projectStore = useProjectStore()
  const projects = projectStore.projects ?? []

  // 上下文中出现的绝对路径若落在某个已知项目内，优先拿该项目根目录。
  // 注意：这些「项目根」只在**含 `/` 的相对路径**下生效（见 collectResolveBaseDirs），
  // 裸文件名不能靠它跨项目兜底。
  const contextProjectRoots: string[] = []
  const seenRoots = new Set<string>()
  if (contextPaths?.length) {
    for (const ctxRaw of contextPaths) {
      const { path: stripped } = splitLineSuffix(ctxRaw)
      const norm = normalizeTargetPath(stripped)
      if (!norm || !isAbsolutePath(norm)) continue
      const owned = findOwnedProjectInList(norm, projects)
      if (!owned?.path) continue
      const key = owned.path.toLowerCase()
      if (seenRoots.has(key)) continue
      seenRoots.add(key)
      contextProjectRoots.push(owned.path)
    }
  }

  return {
    remoteCwd: remoteStore.currentCwd,
    activeProject: projectStore.activeProject,
    projects,
    contextDirs: extractContextAbsoluteDirs(contextPaths),
    contextProjectRoots
  }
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
  /**
   * 兜底路径（即使不存在也给出最有希望的拼装路径，**仅供错误态展示**）：
   * 调用方**不得**拿它去执行任何打开 / 访达显示动作（见 R2：不存在的文件只提示，不打开）。
   */
  fallbackPath: string
}

/**
 * 统一的文件路径异步解析器（复用于预览、编辑器打开、右键菜单）。
 *
 * 降级范围按「路径具体度」分两档（规则实现在 openTargetPaths.ts 的纯函数里）：
 * 1. 绝对路径或 `~/...`：直接探测 `fs:exists`，不拼接任何项目目录（不存在时 `candidates` 为空）。
 * 2. **裸文件名**（`README.md` / `gateway.ts`，不含 `/`）：**只在本次会话范围内解析**——
 *    同消息上下文绝对目录 + `remoteStore.currentCwd`，包含在 `currentCwd` 内做 `searchFiles` 全树后缀搜索。
 *    **不得**拿 `activeProject` / 其余项目当基准目录，也不得跨项目全树搜索
 *    （否则在 Mirai 会话里点 `README.md` 会一路降级到 MIR 自己的 README）。
 * 3. **含 `/` 的相对路径**（`src/main/foo.ts`）：保留全部降级——上下文目录/所属项目根 -> `remoteCwd`
 *    -> `activeProject`(非虚拟) -> 其余非虚拟项目，并允许跨项目 `searchFiles` 后缀搜索。
 *
 * 每一档内部的探测顺序：
 * a. 直连：把相对路径拼到各基准目录后探 `fs:exists`；
 * b. 上下文目录前缀组合：从同消息其他文件引用提取目录前缀（如 `src/main/remote`）再拼再探；
 * c. 文件树后缀搜索：`searchFiles`（10s TTL 缓存）按「上下文前缀 > 路径更浅 > 字典序」排序。
 * 全部未命中时 `candidates` 为空，只给出供错误态展示的 `fallbackPath`。
 */
export async function resolveFileCandidates(
  rawPath: string,
  contextPaths?: string[]
): Promise<ResolvedFileCandidates> {
  const remoteStore = useRemoteStore()
  const projectStore = useProjectStore()
  const activeProject = projectStore.activeProject
  // 归一化口径与 isBareFileName / isSessionScopedPath 一致：剥前导 `./`（`./README.md` -> `README.md`），
  // 否则拼接结果会出现 `<cwd>/./README.md` 这种脏路径。
  const { path: normalized } = normalizeResolveTarget(rawPath)
  if (!normalized) {
    return { candidates: [], fallbackPath: '' }
  }

  if (!isRelativeTargetPath(normalized)) {
    return {
      candidates: (await pathExists(normalized)) ? [normalized] : [],
      fallbackPath: normalized
    }
  }

  const scope = buildResolveScope(contextPaths)
  // 裸文件名只拿「本会话范围」基准目录与搜索根；含 `/` 的相对路径保留全部降级。
  const baseDirs = collectResolveBaseDirs(normalized, scope)
  const searchRoots = collectResolveSearchRoots(normalized, scope)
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
  // 搜索根同样受「路径具体度」约束：裸文件名不跨项目。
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

  // Step 4: 均未命中。仅给出兜底路径供错误态展示（**不得**用它去打开任何文件）。
  // 会话内路径（裸文件名 / `./` / `../`）的兜底也限定在会话 cwd，不再指向 activeProject
  // （否则提示里的路径会是别的项目）。
  const fallbackBase = isSessionScopedPath(normalized)
    ? remoteStore.currentCwd || baseDirs[0]
    : (activeProject && !isMirWorkspaceProject(activeProject) ? activeProject.path : '') ||
      remoteStore.currentCwd ||
      baseDirs[0]
  return {
    candidates: [],
    fallbackPath: resolveTargetPath(normalized, fallbackBase)
  }
}

/**
 * 「文件不存在」用户可见提示。
 *
 * 必须带 `force: true`：`settings.showNotificationToasts` 默认为 false，
 * 不带 force 的 `mir-notification` 在默认配置下是静默 no-op（App.vue 的 onMirNotification 会直接 return）。
 * 同一路径 800ms 内去重，避免悬停预检 / 点击 / 右键菜单重复弹同一条。
 */
const NOT_FOUND_TOAST_DEDUPE_MS = 800
const lastNotFoundToastAt = new Map<string, number>()

/** 清空「文件不存在」toast 的去重表（自测用；生产只在路径不同或超时后才会再弹）。 */
export function resetNotFoundToastDedupe(): void {
  lastNotFoundToastAt.clear()
}

export function notifyFileNotFound(rawPath: string): void {
  const label = (rawPath ?? '').trim() || '?'
  const now = Date.now()
  const last = lastNotFoundToastAt.get(label)
  if (last !== undefined && now - last < NOT_FOUND_TOAST_DEDUPE_MS) return
  lastNotFoundToastAt.set(label, now)
  const t = i18n.global.t
  const text = t('fileRef.notFound', '文件不存在：{path}', { named: { path: label } })
  window.dispatchEvent(
    new CustomEvent('mir-notification', {
      detail: { type: 'error', text, force: true }
    })
  )
}

/**
 * 打开（或激活）文件预览：
 * - 当处于 Mir 助理视图（remoteStore.active）时，直接在 Mir 顶部下拉预览幕布中就地打开，
 *   不跳转、不污染用户的项目工作区；幕布顶栏保留一键「在所属项目中打开」升舱按钮。
 * - 当处于普通项目工作区时，继续在对应项目工作区的 file 标签中打开（同路径自动去重激活）。
 */
export function openFileForPreview(rawPath: string, line?: number, contextPaths?: string[]): void {
  const remoteStore = useRemoteStore()
  const { path: normalized, line: suffixLine } = normalizeResolveTarget(rawPath)
  const targetLine = line ?? suffixLine
  if (!normalized) return

  if (remoteStore.active) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates }) => {
      // 无候选命中 = 文件不存在：不打开任何文件（不再用 fallbackPath 开幽灵路径），只提示。
      if (!candidates.length) {
        notifyFileNotFound(normalized)
        return
      }
      useMirPreviewStore().openFile(candidates[0], targetLine, {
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
 *
 * 解析未命中（文件不存在）时**不打开**任何标签 / 系统默认应用，只弹一次「文件不存在」提示。
 */
export async function openFileInProjectTab(
  rawPath: string,
  line?: number,
  contextPaths?: string[]
): Promise<void> {
  const tabStore = useTabStore()
  const projectStore = useProjectStore()
  // `src/main/ipc.ts:42` 这种写法（工具输出里很常见）在这里拆出行号。
  // 归一化与 isBareFileName / resolveFileCandidates 同口径（含剥前导 `./`）。
  const { path: normalized, line: suffixLine } = normalizeResolveTarget(rawPath)
  const targetLine = line ?? suffixLine
  if (!normalized) return

  let filePath = ''
  if (isRelativeTargetPath(normalized)) {
    const { candidates } = await resolveFileCandidates(rawPath, contextPaths)
    // 未命中：不拿 fallbackPath 去开标签 / 丢给系统默认应用（openPath），只提示。
    if (!candidates.length) {
      notifyFileNotFound(normalized)
      return
    }
    filePath = candidates[0]
  } else {
    filePath = resolveTargetPath(normalized, projectStore.activeProject?.path)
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

  const { path: normalized } = normalizeResolveTarget(rawPath)
  if (!normalized) return
  if (isRelativeTargetPath(normalized)) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates }) => {
      // 没命中就不拿幽灵 fallbackPath 去访达里显示，改为提示。
      if (!candidates.length) {
        notifyFileNotFound(normalized)
        return
      }
      doReveal(candidates[0])
    })
    return
  }
  doReveal(resolveTargetPath(normalized, projectStore.activeProject?.path))
}

/**
 * 复制路径到剪贴板（已命中时归一化为绝对路径，便于直接粘贴到终端）。
 * 未命中（文件不存在）时**不编造**幽灵绝对路径，直接复制消息里的原文。
 */
export function copyTargetPath(rawPath: string, contextPaths?: string[]): void {
  const projectStore = useProjectStore()
  const { path: normalized } = normalizeResolveTarget(rawPath)
  if (!normalized) return
  if (isRelativeTargetPath(normalized)) {
    void resolveFileCandidates(rawPath, contextPaths).then(({ candidates }) => {
      const target = candidates[0] || normalized
      if (target) {
        void navigator.clipboard.writeText(target).catch(() => {})
      }
    })
    return
  }
  const filePath = resolveTargetPath(normalized, projectStore.activeProject?.path)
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
