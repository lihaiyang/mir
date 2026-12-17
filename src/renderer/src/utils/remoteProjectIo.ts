/**
 * 渲染层的「远程项目感知」文件 IO 分流。
 *
 * 铁律：`Project.path` 永远是**本地锚点目录**。所有面向用户的路径（文件树节点、Tab 的
 * filePath、搜索命中）都是锚点下的本地路径；只有真正发 IPC 时才用 `pathMap` 把锚点前缀
 * 换成 `remote.remotePath`，回包再换回来。
 *
 * 未连接时的行为：**抛错**（不是静默返回空），由调用方（文件树）展示「未连接到远程容器」。
 */
import { toLocalPath, toRemotePath, isInsideAnchor } from '@shared/pathMap'
import type { Project } from '../stores/projects'

/** 读到的远程文件 revision 缓存（乐观锁 token），保存时按本地路径取回。 */
const revisionCache = new Map<string, string>()

/** 这个项目是不是远程项目。 */
export function isRemoteProject(project: Project | null | undefined): boolean {
  return Boolean(project?.remote)
}

/** 找出 `localPath` 属于哪个远程项目（按锚点前缀匹配）。 */
export function findRemoteProject(
  projects: Project[],
  localPath: string
): Project | undefined {
  for (const project of projects) {
    if (!project.remote) continue
    if (isInsideAnchor(project.remote.anchorPath, localPath)) return project
  }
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

/** 本地锚点路径 → 远程路径（无远程项目则原样返回）。 */
export function localToRemote(project: Project | undefined, localPath: string): string {
  if (!project?.remote) return localPath
  return toRemotePath(project.remote.anchorPath, project.remote.remotePath, localPath)
}

/** 远程路径 → 本地锚点路径。 */
export function remoteToLocal(project: Project | undefined, remotePath: string): string {
  if (!project?.remote) return remotePath
  return toLocalPath(project.remote.anchorPath, project.remote.remotePath, remotePath)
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
  const entries = await window.electronAPI.remoteReaddir(owner.remote.targetId, remoteDir)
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
  const result = await window.electronAPI.remoteReadFile(owner.remote.targetId, remotePath)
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
    const fresh = await window.electronAPI.remoteReadFile(owner.remote.targetId, remotePath)
    revision = fresh.revision
  }
  const saved = await window.electronAPI.remoteWriteFile(
    owner.remote.targetId,
    remotePath,
    content,
    revision
  )
  revisionCache.set(localPath, saved.revision)
}

/** 丢弃某个文件的 revision 缓存（外部改动后重新读取时用）。 */
export function forgetRevision(localPath: string): void {
  revisionCache.delete(localPath)
}

/** 读 stat（远程分流，未连接时返回 null）。 */
export async function statAware(
  localPath: string,
  projects: Project[],
  project?: Project | null
): Promise<{ mtime: number; size: number; isDirectory: boolean } | null> {
  const owner = resolveOwner(localPath, projects, project)
  if (!owner?.remote) return window.electronAPI.stat(localPath)
  const remotePath = toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, localPath)
  const stat = await window.electronAPI.remoteStat(owner.remote.targetId, remotePath)
  if (!stat) return null
  return { mtime: stat.mtime * 1000, size: stat.size, isDirectory: stat.isDirectory }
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
    owner.remote.targetId,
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
    owner.remote.targetId,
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
    owner.remote.targetId,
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
    owner.remote.targetId,
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, oldLocalPath),
    toRemotePath(owner.remote.anchorPath, owner.remote.remotePath, newLocalPath)
  )
}

