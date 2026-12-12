import { useProjectStore, type Project, MIR_WORKSPACE_PROJECT_ID } from '../stores/projects'
import { useTabStore } from '../stores/tabs'
import { useRemoteStore } from '../stores/remote'
import { useMirPreviewStore } from '../stores/mirPreview'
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
  // `~/...` 只能在 main 侧展开（renderer 拿不到 home 目录）：fs:readFile / fs:previewDocument
  // 会先做 `~` -> os.homedir() 展开，所以这里原样返回，保留用户写法。
  if (p.startsWith('~/') || p === '~') return p
  const root = projectPath ? trimProjectRoot(projectPath) : ''
  if (!root) return p
  return normalizeSlashes(`${root}/${p.replace(/^\.\//, '')}`)
}

/** 仅按最长前缀匹配真正包含该路径的本地项目（不含虚拟 mir-workspace，不退化到兜底项目）。 */
export function findOwnedProjectForPath(filePath: string): Project | null {
  const projectStore = useProjectStore()
  const projects = projectStore.projects ?? []
  if (!projects.length) return null
  const target = normalizeSlashes(filePath)
  let best: Project | null = null
  let bestLength = -1
  for (const project of projects) {
    if (project.virtual === 'mir-workspace' || project.id === MIR_WORKSPACE_PROJECT_ID) continue
    const root = trimProjectRoot(project.path ?? '')
    if (!root) continue
    if (target === root || target.startsWith(`${root}/`)) {
      if (root.length > bestLength) {
        best = project
        bestLength = root.length
      }
    }
  }
  return best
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

/**
 * 打开（或激活）文件预览：
 * - 当处于 Mir 助理视图（remoteStore.active）时，直接在 Mir 顶部下拉预览幕布中就地打开，
 *   不跳转、不污染用户的项目工作区；幕布顶栏保留一键「在所属项目中打开」升舱按钮。
 * - 当处于普通项目工作区时，继续在对应项目工作区的 file 标签中打开（同路径自动去重激活）。
 */
export function openFileForPreview(rawPath: string, line?: number): void {
  const remoteStore = useRemoteStore()
  if (remoteStore.active) {
    const suffix = splitLineSuffix(rawPath)
    const targetLine = line ?? suffix.line
    const baseCwd = remoteStore.currentCwd || useProjectStore().activeProject?.path
    const filePath = resolveTargetPath(suffix.path, baseCwd)
    if (!filePath) return
    useMirPreviewStore().openFile(filePath, targetLine)
    return
  }
  void openFileInProjectTab(rawPath, line)
}

/**
 * 显式在项目工作区标签中打开文件（供项目内点击及 Mir 预览幕布的「在项目中打开」升舱按钮使用）。
 */
export async function openFileInProjectTab(rawPath: string, line?: number): Promise<void> {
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
