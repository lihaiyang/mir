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
   * 未连接时**返回空数组**，由调用方（FileTreeRight）用 `remoteErrorOf` 展示
   * 「未连接到远程容器」+「连接」纯文字操作。
   */
  async function readDir(
    dirPath: string,
    showHidden = false,
    project?: Project | null
  ): Promise<FileNode[]> {
    const projectStore = useProjectStore()
    const owner = project?.remote ? project : findRemoteProject(projectStore.projects, dirPath)
    let entries: { name: string; isDirectory: boolean; isFile: boolean }[]
    if (owner?.remote) {
      const remoteStore = useRemoteProjectStore()
      if (!remoteStore.isConnected(owner.remote.targetId)) {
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
