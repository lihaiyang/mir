/**
 * 渲染层的「远程项目感知」文件 IO 分流。
 *
 * 铁律：`Project.path` 永远是**本地锚点目录**。所有面向用户的路径（文件树节点、Tab 的
 * filePath、搜索命中）都是锚点下的本地路径；只有真正发 IPC 时才用 `pathMap` 把锚点前缀
 * 换成 `remote.remotePath`，回包再换回来。
 *
 * 未连接时的行为：**抛错**（不是静默返回空），由调用方（文件树）展示「未连接到远程容器」。
 */
import { toRemotePath, isInsideAnchor } from '@shared/pathMap'
import i18n from '../i18n'
import { useProjectStore, type Project } from '../stores/projects'

/** 读到的远程文件 revision 缓存（乐观锁 token），保存时按本地路径取回。 */
const revisionCache = new Map<string, string>()

/**
 * 保存失败是不是「乐观锁拒绝」（远程文件已被别人改过）。
 *
 * 注意：Electron 的 IPC 只把**消息**带过渲染层，主进程 `RemoteFsError.code`
 * 会丢掉，所以不能只靠 `error.code` 判——必须同时匹配消息文本。
 */
export function isStaleRevisionError(error: unknown): boolean {
  const raw = error as { code?: unknown; message?: unknown } | null
  const code = typeof raw?.code === 'string' ? raw.code : ''
  const message = String(raw?.message ?? error ?? '')
  return code === 'FS_STALE_REVISION' || /FS_STALE_REVISION|远程文件已被修改/.test(message)
}

/** 保存失败时给用户看的文案（乐观锁拒绝 → 专门一句；其它 → 带上原始错误）。 */
export function remoteSaveErrorMessage(error: unknown): string {
  const t = i18n.global.t
  if (isStaleRevisionError(error)) {
    return t('fileTree.remoteStaleRevision', '远程文件已被修改，请重新加载')
  }
  const raw = String((error as Error)?.message ?? error ?? '').trim() || 'unknown'
  return t('fileTree.remoteSaveFailed', '保存失败：{message}', { named: { message: raw } })
}

/** 发一条**强制可见**的错误提示（`force` 让它在 toasts 关闭时也弹出）。 */
export function notifySaveError(error: unknown): void {
  window.dispatchEvent(
    new CustomEvent('mir-notification', {
      detail: { type: 'error', text: remoteSaveErrorMessage(error), force: true }
    })
  )
}

/**
 * 找出 `localPath` 属于哪个远程项目（按锚点前缀匹配）。
 *
 * 兜底：路径落在某个**还没有 `remote`** 的项目目录内时，顺手向主进程触发一次
 * 「锚点现算」（`projectStore.ensureAnchorRemote`，**负缓存**：同一项目最多问一次）。
 * 本函数是同步的，触发的那次解析落地后 `project.remote` 会被写回 store，
 * 调用方下一次调用（或响应式重算）就走快路径。
 */
export function findRemoteProject(
  projects: Project[],
  localPath: string
): Project | undefined {
  for (const project of projects) {
    if (!project.remote) continue
    if (isInsideAnchor(project.remote.anchorPath, localPath)) return project
  }
  const pending = projects.find(
    (project) => !project.remote && !project.virtual && project.path && isInsideAnchor(project.path, localPath)
  )
  if (pending) void useProjectStore().ensureAnchorRemote(pending).catch(() => null)
  return undefined
}

/**
 * 解析「这条路径归谁管」：
 *   1. 显式传入的 project 只有在**路径确实落在它的锚点内**时才算数（否则可能是调用方
 *      拿 activeProject 兜底，会把本地路径误路由到远程 IPC）；
 *   2. 否则按锚点前缀在 projects 里找。
 */
function resolveOwner(
  localPath: string,
  projects: Project[],
  project?: Project | null
): Project | undefined {
  if (project?.remote && isInsideAnchor(project.remote.anchorPath, localPath)) return project
  return findRemoteProject(projects, localPath)
}

export interface RemoteAwareEntry {
  name: string
  isDirectory: boolean
  isFile: boolean
}

/**
 * 读目录（远程分流）。`project` 给了就直接用它，没给则按锚点前缀在 `projects` 里找。
 */
export async function readdirAware(
  dirPath: string,
  projects: Project[],
  project?: Project | null
): Promise<RemoteAwareEntry[]> {
  const owner = resolveOwner(dirPath, projects, project)
  if (!owner?.remote) return window.electronAPI.readdir(dirPath)
  const remoteDir = toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, dirPath)
  const entries = await window.electronAPI.remoteReaddir(owner.remote.poolKey, remoteDir)
  return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory, isFile: !e.isDirectory }))
}

/**
 * 读文件（远程分流）。远程读取会顺手记下 sha256 revision，供保存时做乐观锁。
 */
export async function readFileAware(
  localPath: string,
  projects: Project[],
  encoding?: string,
  project?: Project | null
): Promise<{ content: string; encoding: string; revision?: string }> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) return window.electronAPI.readFile(localPath, encoding)
  const remotePath = toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  const result = await window.electronAPI.remoteReadFile(owner.remote.poolKey, remotePath)
  revisionCache.set(localPath, result.revision)
  return { content: result.content, encoding: result.encoding, revision: result.revision }
}

/**
 * 写文件（远程分流）。远程保存**必须**带 revision；缺缓存时先读一次拿 revision。
 */
export async function writeFileAware(
  localPath: string,
  content: string,
  projects: Project[],
  encoding?: string,
  project?: Project | null
): Promise<void> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) {
    await window.electronAPI.writeFile(localPath, content, encoding)
    return
  }
  const remotePath = toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  let revision = revisionCache.get(localPath)
  if (!revision) {
    const fresh = await window.electronAPI.remoteReadFile(owner.remote.poolKey, remotePath)
    revision = fresh.revision
  }
  const saved = await window.electronAPI.remoteWriteFile(
    owner.remote.poolKey,
    remotePath,
    content,
    revision
  )
  revisionCache.set(localPath, saved.revision)
}

/** 建目录 / 建文件 / 删除 / 改名（远程分流；本地回落原有 IPC）。 */
export async function mkdirAware(
  localPath: string,
  projects: Project[],
  project?: Project | null
): Promise<void> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) {
    await window.electronAPI.mkdir(localPath)
    return
  }
  await window.electronAPI.remoteMkdir(
    owner.remote.poolKey,
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  )
}

export async function createFileAware(
  localPath: string,
  projects: Project[],
  project?: Project | null
): Promise<void> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) {
    await window.electronAPI.writeFile(localPath, '')
    return
  }
  const res = await window.electronAPI.remoteCreateFile(
    owner.remote.poolKey,
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  )
  revisionCache.set(localPath, res.revision)
}

export async function unlinkAware(
  localPath: string,
  projects: Project[],
  project?: Project | null
): Promise<void> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) {
    await window.electronAPI.deleteFile(localPath)
    return
  }
  revisionCache.delete(localPath)
  await window.electronAPI.remoteUnlink(
    owner.remote.poolKey,
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  )
}

export async function renameAware(
  oldLocalPath: string,
  newLocalPath: string,
  projects: Project[],
  project?: Project | null
): Promise<void> {
  const owner = resolveOwner(oldLocalPath, projects, project)
  if (!owner?.remote) {
    await window.electronAPI.rename(oldLocalPath, newLocalPath)
    return
  }
  const cached = revisionCache.get(oldLocalPath)
  revisionCache.delete(oldLocalPath)
  if (cached) revisionCache.set(newLocalPath, cached)
  await window.electronAPI.remoteRename(
    owner.remote.poolKey,
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, oldLocalPath),
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, newLocalPath)
  )
}

