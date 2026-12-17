/**
 * 远程项目 SSH 层的 IPC 注册（`remote:project-add` / `remote:connect` / `remote:fs-*` …）。
 *
 * 注意与 `src/main/remote/index.ts`（手机远程控制：QQ / 飞书 / 微信）**无关**：
 * 那个模块的 IPC 前缀也是 `remote:`，但键名完全不同（`remote:get-state` 等），
 * 两者互不冲突；这里刻意单独注册，不去改远程控制那份文件。
 */
import { ipcMain, BrowserWindow } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { getStore } from '../store'
import { anchorDirPath } from './anchor'
import { RemoteSshPool, type HostKeyStore } from './sshPool'
import { RemoteFileSystem } from './remoteFs'
import { closeAllRemoteTerminals, openRemoteTerminal } from './remoteTerminal'
import {
  normalizeRemoteBinding,
  type RemoteConnectOptions,
  type RemoteConnectionStatus,
  type RemoteProjectBinding
} from '../../shared/remoteProject'

const HOST_KEYS_STORE_KEY = 'remote.hostKeys'

/**
 * 主机指纹存储：落 `mir-state.json` 的 `remote.hostKeys`（`host:port -> SHA256:...`）。
 * electron-store 用 dot-prop 存取嵌套键，所以读回来可能整段是一个对象。
 */
export class StoreHostKeyStore implements HostKeyStore {
  read(host: string): string | undefined {
    const raw = getStore().get(HOST_KEYS_STORE_KEY) as Record<string, unknown> | undefined
    const value = raw && typeof raw === 'object' ? raw[host] : undefined
    return typeof value === 'string' && value ? value : undefined
  }
  write(host: string, fingerprint: string): void {
    const raw = (getStore().get(HOST_KEYS_STORE_KEY) as Record<string, unknown> | undefined) ?? {}
    const next = { ...(raw && typeof raw === 'object' ? raw : {}), [host]: fingerprint }
    getStore().set(HOST_KEYS_STORE_KEY, next)
  }
}

let pool: RemoteSshPool | null = null
let files: RemoteFileSystem | null = null
let registered = false

/** 惰性建池：ssh2 客户端只在第一次真要连的时候才解析（selftest / 无网环境不受影响）。 */
export function getRemotePool(): RemoteSshPool {
  if (!pool) {
    pool = new RemoteSshPool({
      hostKeys: new StoreHostKeyStore(),
      writeSshConfig: true,
      log: (message) => console.warn(message)
    })
    pool.onClose((event) => {
      for (const window of BrowserWindow.getAllWindows()) {
        const contents = window.webContents
        if (contents.isDestroyed()) continue
        contents.send('remote:connection-closed', event)
      }
    })
  }
  return pool
}

export function getRemoteFileSystem(): RemoteFileSystem {
  if (!files) files = new RemoteFileSystem(getRemotePool())
  return files
}

/**
 * 从 `mir-state.json` 的 `projects` 里反查某个锚点目录对应的远程绑定。
 *
 * 为什么要反查：ACP 的 `session/new` 只带 `cwd`（= 本地锚点目录），而远程绑定存在
 * 渲染层的项目列表里（同样落在主进程的 electron-store）。主进程拿不到渲染层 store，
 * 所以这里读同一份持久化数据。
 *
 * 匹配用**路径归一后的全等**（不是前缀），避免嵌套锚点目录互相误命中。
 */
export function findRemoteBindingByAnchor(anchorPath: string): RemoteProjectBinding | undefined {
  if (!anchorPath) return undefined
  const target = path.resolve(anchorPath)
  let raw: unknown
  try {
    raw = getStore().get('projects')
  } catch {
    return undefined
  }
  if (!Array.isArray(raw)) return undefined
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const project = item as { path?: unknown; remote?: unknown }
    const projectPath = typeof project.path === 'string' ? project.path : ''
    if (!projectPath) continue
    if (path.resolve(projectPath) !== target) continue
    if (!project.remote || typeof project.remote !== 'object') continue
    try {
      return normalizeBinding(project.remote)
    } catch {
      return undefined
    }
  }
  return undefined
}

/** 把渲染层传来的绑定校验/归一化（兼容老结构，实现在 shared 里以便渲染层与单测共用）。 */
function normalizeBinding(raw: unknown): RemoteProjectBinding {
  return normalizeRemoteBinding(raw)
}

export function registerRemoteProjectIpc(): void {
  if (registered) return
  registered = true

  // --- 建锚点目录（渲染层不直接碰 fs） ---
  ipcMain.handle(
    'remote:project-add',
    async (
      _e,
      input: { host: string; port?: number; user?: string; remotePath: string }
    ): Promise<{ anchorPath: string; created: boolean }> => {
      const host = String(input?.host ?? '').trim()
      if (!/^[a-zA-Z0-9_.:-]+$/.test(host)) throw new Error('无效的主机名')
      const remotePath = String(input?.remotePath ?? '')
      if (!remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath)) {
        throw new Error('远程路径必须是有效的绝对路径')
      }
      const anchorPath = anchorDirPath(
        { host, port: Number(input?.port ?? 22) || 22, user: String(input?.user ?? '').trim(), remotePath },
        os.homedir()
      )
      const existed = fs.existsSync(anchorPath)
      await fs.promises.mkdir(anchorPath, { recursive: true, mode: 0o700 })
      return { anchorPath, created: !existed }
    }
  )

  // --- 连接生命周期 ---
  ipcMain.handle(
    'remote:connect',
    async (_e, rawBinding: unknown, options?: RemoteConnectOptions) => {
      const binding = normalizeBinding(rawBinding)
      const result = await getRemotePool().connect(binding, options ?? {})
      if (!result.ok) return result
      // 连上了就把 `remotePath` stat 一次：路径填错时项目依旧登记成功，但必须回报
      // 「目录不存在/不是目录」，否则用户只会看到一棵莫名空白的文件树（F18 同源）。
      try {
        await getRemoteFileSystem().assertDirectory(binding.poolKey, binding.remotePath)
        return { ...result, dirExists: true }
      } catch (error) {
        return { ...result, dirExists: false, dirError: String((error as Error)?.message ?? error) }
      }
    }
  )

  ipcMain.handle('remote:disconnect', (_e, poolKey: string) => {
    getRemotePool().disconnect(String(poolKey))
    return true
  })

  ipcMain.handle('remote:status', (_e, poolKey: string, rawBinding?: unknown) => {
    let binding: RemoteProjectBinding | undefined
    if (rawBinding) {
      try {
        binding = normalizeBinding(rawBinding)
      } catch {
        /* 绑定信息不完整时只返回已知状态 */
      }
    }
    return getRemotePool().status(String(poolKey), binding)
  })

  ipcMain.handle('remote:list', (): RemoteConnectionStatus[] => getRemotePool().list())

  ipcMain.handle('remote:ping', async (_e, poolKey: string) => getRemotePool().ping(String(poolKey)))

  // --- 远程文件系统 ---
  ipcMain.handle('remote:fs-readdir', async (_e, poolKey: string, remotePath: string) => {
    return getRemoteFileSystem().readdir(String(poolKey), remotePath)
  })

  // `remote:fs-stat`：渲染层目前无直接调用方（`statAware` 已删），但它是与
  // readdir / readfile 对称的 stat 原语入口，`RemoteFileSystem.stat` 自身也在用
  // （assertDirectory / readFile / remove），留给 Phase 2 的分流用。
  ipcMain.handle('remote:fs-stat', async (_e, poolKey: string, remotePath: string) => {
    try {
      return await getRemoteFileSystem().stat(String(poolKey), remotePath)
    } catch {
      return null
    }
  })

  ipcMain.handle('remote:fs-readfile', async (_e, poolKey: string, remotePath: string) => {
    return getRemoteFileSystem().readFile(String(poolKey), remotePath)
  })

  ipcMain.handle(
    'remote:fs-writefile',
    async (_e, poolKey: string, remotePath: string, content: string, revision: string) => {
      return getRemoteFileSystem().writeFile(String(poolKey), remotePath, content, revision)
    }
  )

  ipcMain.handle('remote:fs-createfile', async (_e, poolKey: string, remotePath: string) => {
    return getRemoteFileSystem().createFile(String(poolKey), remotePath, '')
  })

  ipcMain.handle('remote:fs-mkdir', async (_e, poolKey: string, remotePath: string) => {
    await getRemoteFileSystem().mkdir(String(poolKey), remotePath)
    return true
  })

  ipcMain.handle('remote:fs-unlink', async (_e, poolKey: string, remotePath: string) => {
    // 右键菜单对**目录**也提供「删除」，而 SFTP 的 unlink 只能删文件：
    // `remove()` 先 stat 分流，目录走递归 rmdir（只走 SFTP 原语，不拼 shell）。
    await getRemoteFileSystem().remove(String(poolKey), remotePath)
    return true
  })

  ipcMain.handle(
    'remote:fs-rename',
    async (_e, poolKey: string, oldRemotePath: string, newRemotePath: string) => {
      await getRemoteFileSystem().rename(String(poolKey), oldRemotePath, newRemotePath)
      return true
    }
  )

  // --- 远程终端（复用 pty:create 的创建入口 + 现有 pty:* 数据通道） ---
  ipcMain.handle(
    'pty:create-remote',
    async (
      e,
      id: string,
      params: { poolKey: string; remotePath: string; anchorPath?: string; cols?: number; rows?: number }
    ) => {
      const poolKey = String(params?.poolKey ?? '')
      const remotePath = String(params?.remotePath ?? '')
      await openRemoteTerminal(getRemotePool(), {
        tabId: id,
        poolKey,
        remotePath,
        cols: params?.cols,
        rows: params?.rows,
        sender: e.sender
      })
    }
  )
}

/** 应用退出时收尾：关掉所有远程终端并断开连接池。 */
export function shutdownRemoteProjects(): void {
  closeAllRemoteTerminals()
  pool?.disposeAll()
  pool = null
  files = null
}
