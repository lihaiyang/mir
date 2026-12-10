import { useProjectStore, type Project } from '../stores/projects'
import { useTabStore } from '../stores/tabs'
import { activateView } from './viewNavigation'

/**
 * 统一的「打开 / 揭示文件」落点。
 *
 * 会话消息（Markdown 正文、工具卡片 chip、resource_link）与标签右键菜单都收敛到这里，
 * 保证：
 * - 同一路径只会有一个 file 标签（点击已有文件时激活而不是再开一个重复标签）；
 * - 相对路径按「所属项目根」解析（先按最长前缀匹配项目，再退化为当前激活项目）；
 * - 「在访达中显示」只有一个调用口径，便于后续在 main 侧加校验。
 */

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

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/')
}

function trimProjectRoot(p: string): string {
  const normalized = normalizeSlashes(p).replace(/\/+$/, '')
  return normalized === '' ? '/' : normalized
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
  // `~/...` 交给 main 进程展开（renderer 拿不到 home 目录），这里只做展示/条目归属判断。
  if (p.startsWith('~/')) return p
  const root = projectPath ? trimProjectRoot(projectPath) : ''
  if (!root) return p
  return normalizeSlashes(`${root}/${p.replace(/^\.\//, '')}`)
}

/** 按最长前缀匹配文件所属项目，匹配不到时退化为当前激活项目 / 第一个项目。 */
export function findProjectForPath(filePath: string): Project | null {
  const projectStore = useProjectStore()
  const projects = projectStore.projects ?? []
  if (!projects.length) return null
  const target = normalizeSlashes(filePath)
  let best: Project | null = null
  let bestLength = -1
  for (const project of projects) {
    const root = trimProjectRoot(project.path ?? '')
    if (!root) continue
    if (target === root || target.startsWith(`${root}/`)) {
      if (root.length > bestLength) {
        best = project
        bestLength = root.length
      }
    }
  }
  if (best) return best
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

/** 同上，但额外用 main 侧 realpath 解析符号链接；解析失败回落到字符串归一。 */
async function canonicalPath(p: string): Promise<string> {
  let resolved = p
  try {
    const api = window.electronAPI as unknown as {
      realpath?: (target: string) => Promise<string | null>
    }
    const real = api.realpath ? await api.realpath(p) : null
    if (real) resolved = real
  } catch {
    /* 路径不存在 / IPC 不可用时按原路径比较 */
  }
  return comparablePath(resolved)
}

/**
 * 打开（或激活）文件预览标签。
 * - 已存在同路径 file 标签时只激活，不再新开（修掉原 ToolCallCard.openFile 的重复开标签问题）；
 * - 传了 line 时写入 fileLine，FileTab 会 revealLineInCenter；
 * - 文件不属于任何项目 / 没有可用项目时，退化为系统默认应用打开。
 */
export function openFileForPreview(rawPath: string, line?: number): void {
  void openFileForPreviewAsync(rawPath, line)
}

async function openFileForPreviewAsync(rawPath: string, line?: number): Promise<void> {
  const tabStore = useTabStore()
  const projectStore = useProjectStore()
  // `src/main/ipc.ts:42` 这种写法（工具输出里很常见）在这里拆出行号。
  const suffix = splitLineSuffix(rawPath)
  const targetLine = line ?? suffix.line
  const project = findProjectForPath(
    resolveTargetPath(suffix.path, projectStore.activeProject?.path)
  )
  const filePath = resolveTargetPath(suffix.path, project?.path)
  if (!filePath) return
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
export function revealInFinder(rawPath: string): void {
  const projectStore = useProjectStore()
  const filePath = resolveTargetPath(rawPath, projectStore.activeProject?.path)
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

/** 复制路径到剪贴板（已归一化为绝对路径，便于直接粘贴到终端）。 */
export function copyTargetPath(rawPath: string): void {
  const projectStore = useProjectStore()
  const filePath = resolveTargetPath(rawPath, projectStore.activeProject?.path)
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
