import { EXCLUDE_DIRS } from '../constants'
import { useProjectStore, type Project } from '../stores/projects'
import { useRemoteProjectStore } from '../stores/remoteProject'
import { readdirAware, findRemoteProject } from '../utils/remoteProjectIo'

export interface FileNode {
  name: string
  path: string
  isDirectory: boolean
  children?: FileNode[]
  loaded?: boolean
}

function joinPath(parent: string, name: string): string {
  return parent.endsWith('/') ? parent + name : parent + '/' + name
}

export function useFileTree() {
  /**
   * 读目录。远程项目分流到 `remote:fs-readdir`（锚点前缀 → remotePath 由 pathMap 换算）；
   * 未连接时**抛错**（「未连接到远程容器」），由调用方（FileTreeRight）接住后保留空树，
   * 并用 `remoteErrorOf` 展示「未连接到远程容器」+「连接」纯文字操作。
   *
   * 这里的 `isConnected` 守卫必须保留：它是 3 秒轮询不变成拨号风暴的第一道防线
   * （按需自动连接本身另有预算，两道防线叠加）。
   *
   * 远程身份判定同理：`ensureAnchorRemote` 有负缓存，同一个项目最多问主进程一次。
   */
  async function readDir(
    dirPath: string,
    showHidden = false,
    project?: Project | null
  ): Promise<FileNode[]> {
    const projectStore = useProjectStore()
    let owner = project?.remote ? project : findRemoteProject(projectStore.projects, dirPath)
    if (!owner && project && !project.remote && !project.virtual) {
      // 兜底：项目记录里没有 `remote`（运行期登记的旧锚点 / 启动迁移没跑到）时，
      // 向主进程现算一次远程身份（**负缓存**，不会每 3 秒轮询都发 IPC）。
      // 命中后 `project.remote` 被写回 store，后续轮询走快路径。
      const binding = await projectStore.ensureAnchorRemote(project)
      // 取 store 里的那条（`remote` 已被写回），避免调用方传进来的是非响应式副本。
      if (binding) owner = projectStore.projects.find(p => p.id === project.id) ?? project
    }
    let entries: { name: string; isDirectory: boolean; isFile: boolean }[]
    if (owner?.remote) {
      const remoteStore = useRemoteProjectStore()
      if (!remoteStore.isConnected(owner.remote.poolKey)) {
        throw new Error('未连接到远程容器')
      }
      entries = await readdirAware(dirPath, projectStore.projects, owner)
    } else {
      entries = await window.electronAPI.readdir(dirPath)
    }
    return entries
      .filter(e => !EXCLUDE_DIRS.has(e.name) && (showHidden || !e.name.startsWith('.')))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      .map(e => ({
        name: e.name,
        path: joinPath(dirPath, e.name),
        isDirectory: e.isDirectory
      }))
  }

  return { readDir, joinPath }
}
