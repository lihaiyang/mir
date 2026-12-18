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
import { randomUUID } from 'node:crypto'
import { getStore } from '../store'
import { anchorDirPath, writeAnchorDescriptor } from './anchor'
import { RemoteSshPool, type HostKeyStore, type RemoteEnsureResult } from './sshPool'
import { RemoteFileSystem } from './remoteFs'
import { closeAllRemoteTerminals, openRemoteTerminal } from './remoteTerminal'
import {
  resolveAnchorBinding,
  resolveAnchorBindingOrNull,
  findAnchorBindingInProjects
} from './anchorMigration'
import {
  normalizeHops,
  normalizeRemoteBinding,
  type RemoteAuthAnswer,
  type RemoteAuthAnswerResult,
  type RemoteAuthEvent,
  type RemoteAuthSnapshot,
  type RemoteConnectOptions,
  type RemoteConnectResult,
  type RemoteConnectionStatus,
  type RemoteProjectBinding
} from '../../shared/remoteProject'
import type { AnchorBindingFields } from '../../shared/remoteAnchor'
import { IpcAuthBridge } from './authBridge'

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

/* ----------------------------- 交互式认证会话 ----------------------------- */

/** `sessionId → bridge`（`remote:auth-answer` / `remote:auth-cancel` 按它路由）。 */
const authSessions = new Map<string, IpcAuthBridge>()
/** `poolKey → 在途交互式连接`（同一 poolKey 的并发交互式连接共享同一个会话）。 */
const interactiveSessions = new Map<string, { sessionId: string; promise: Promise<RemoteConnectResult> }>()

function broadcastAuthEvent(event: RemoteAuthEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (contents.isDestroyed()) continue
    contents.send('remote:auth-event', event)
  }
}

/**
 * 交互式连接（用户手动点「连接」）：按 poolKey 做**在途合并**，并把一个 `IpcAuthBridge`
 * 交给连接池。
 *
 * 为什么要合并：同一 poolKey 的双击/重试如果各建一个 session，界面会出现两个并行的
 * 认证面板（两份 promptId），用户只答其中一个就会挂住另一个。
 */
async function connectInteractive(
  binding: RemoteProjectBinding,
  options: RemoteConnectOptions
): Promise<RemoteConnectResult> {
  const poolKey = binding.poolKey
  const existing = interactiveSessions.get(poolKey)
  if (existing) return existing.promise
  const sessionId = randomUUID()
  const bridge = new IpcAuthBridge(poolKey, sessionId, broadcastAuthEvent)
  authSessions.set(sessionId, bridge)
  const raw = getRemotePool().connect(binding, { ...options, interactive: true, bridge })
  const promise = raw.finally(() => {
    // 会话结束（无论成败）：清掉挂起请求与路由，不留悬空 Promise。
    authSessions.delete(sessionId)
    bridge.dispose()
    if (interactiveSessions.get(poolKey)?.sessionId === sessionId) {
      interactiveSessions.delete(poolKey)
    }
  })
  interactiveSessions.set(poolKey, { sessionId, promise })
  return promise
}

/**
 * `poolKey → 绑定` 的内存索引：`remote:connect` 时登记。
 * 没有它时（比如刚启动、用户没点过连接）靠 {@link findRemoteBindingByPoolKey} 反查持久化数据。
 */
const poolKeyBindings = new Map<string, RemoteProjectBinding>()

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
 */
export function findRemoteBindingByAnchor(anchorPath: string): RemoteProjectBinding | undefined {
  if (!anchorPath) return undefined
  let raw: unknown
  try {
    raw = getStore().get('projects')
  } catch {
    return undefined
  }
  return findAnchorBindingInProjects(raw, anchorPath)
}

/** 把渲染层传来的绑定校验/归一化（兼容老结构，实现在 shared 里以便渲染层与单测共用）。 */
function normalizeBinding(raw: unknown): RemoteProjectBinding {
  return normalizeRemoteBinding(raw)
}

/**
 * 按 `poolKey` 反查远程绑定（先看内存索引，再扫 `mir-state.json` 的 `projects`）。
 * 风格与 {@link findRemoteBindingByAnchor} 一致：只读持久化数据，不改写任何东西。
 */
export function findRemoteBindingByPoolKey(poolKey: string): RemoteProjectBinding | undefined {
  const target = String(poolKey ?? '').trim()
  if (!target) return undefined
  const cached = poolKeyBindings.get(target)
  if (cached) return cached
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
    let binding: RemoteProjectBinding
    if (project.remote && typeof project.remote === 'object') {
      try {
        binding = normalizeBinding(project.remote)
      } catch {
        continue
      }
    } else {
      // 旧锚点项目：按目录自描述现算（与迁移共用 resolveAnchorBinding）。
      const derived = typeof project.path === 'string' ? resolveAnchorBinding(project.path) : undefined
      if (!derived) continue
      binding = derived
    }
    if (binding.poolKey === target) {
      poolKeyBindings.set(target, binding)
      return binding
    }
  }
  return undefined
}

/**
 * 远程 IPC 的统一「按需自动连接」入口。
 *
 * 未连接时由主进程自动拨号（有预算、可失败、**绝不绕过主机指纹确认**），而不是让用户先点
 * 「连接」——「新建终端 / 打开文件树」这类入口本身就带连接语义。
 */
export async function ensureRemoteConnected(poolKey: string): Promise<RemoteEnsureResult> {
  const key = String(poolKey ?? '')
  const remotePool = getRemotePool()
  if (!key) {
    return {
      ok: false,
      code: 'error',
      error: '缺少远程连接键',
      status: remotePool.status(''),
      dialed: false
    }
  }
  const binding = poolKeyBindings.get(key) ?? findRemoteBindingByPoolKey(key)
  if (!binding) {
    return {
      ok: false,
      code: 'error',
      error: '未找到远程项目绑定，无法自动连接',
      status: remotePool.status(key),
      dialed: false
    }
  }
  return remotePool.ensureConnected(binding)
}

/**
 * 把「连接不成立」转成可跨 IPC 的错误。
 *
 * Electron IPC 只能把 message 带过进程边界（会被包成 `Error invoking remote method …`），
 * 所以把分类码编进 message 前缀；同时**必须保留「尚未连接」关键词**（既有断言与用户提示都依赖它）。
 */
function remoteNotConnectedError(result: RemoteEnsureResult): Error {
  const code = result.code ?? 'error'
  const detail = result.error || result.status.lastError || '未知原因'
  const fp = result.hostKey?.fingerprint ? `（主机指纹：${result.hostKey.fingerprint}）` : ''
  return new Error(`[${code}] 远程容器尚未连接：${detail}${fp}`)
}

/** 确保已连接，否则抛出带分类码的「尚未连接」错误。 */
async function requireRemoteConnection(poolKey: string): Promise<void> {
  const result = await ensureRemoteConnected(poolKey)
  if (!result.ok) throw remoteNotConnectedError(result)
}

/** 连接类错误（未连接 / 握手失败）：不能被当成「文件不存在」吞掉。 */
function isConnectionError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error ?? '')
  return /尚未连接|未连接|连接已断开|连接已被取消|Not connected|Channel open failure|No response from server|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE/i.test(
    message
  )
}

/**
 * 把绑定写进锚点目录（`.mir/remote.json`）。
 * 写盘失败**绝不**阻断登记/连接，只记一行日志。
 */
function persistAnchorDescriptor(anchorPath: string, binding: AnchorBindingFields): void {
  try {
    writeAnchorDescriptor(anchorPath, binding)
  } catch (error) {
    console.warn('[remote-project] 写入锚点描述文件失败：' + String((error as Error)?.message ?? error))
  }
}

export function registerRemoteProjectIpc(): void {
  if (registered) return
  registered = true

  // --- 建锚点目录（渲染层不直接碰 fs） ---
  ipcMain.handle(
    'remote:project-add',
    async (
      _e,
      input: { host: string; port?: number; user?: string; remotePath: string; hops?: unknown }
    ): Promise<{ anchorPath: string; created: boolean }> => {
      const host = String(input?.host ?? '').trim()
      if (!/^[a-zA-Z0-9_.:-]+$/.test(host)) throw new Error('无效的主机名')
      const remotePath = String(input?.remotePath ?? '')
      if (!remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath)) {
        throw new Error('远程路径必须是有效的绝对路径')
      }
      const port = Number(input?.port ?? 22) || 22
      const user = String(input?.user ?? '').trim()
      // 跳板机链：与 normalizeRemoteBinding 同一套校验（不合法直接拒，不降级）。
      const hops = normalizeHops(input?.hops, { host, port })
      const anchorPath = anchorDirPath({ host, port, user, remotePath }, os.homedir())
      const existed = fs.existsSync(anchorPath)
      await fs.promises.mkdir(anchorPath, { recursive: true, mode: 0o700 })
      // 锚点目录自描述：把连接信息写进目录自己（写失败不阻断登记）。
      persistAnchorDescriptor(anchorPath, {
        host,
        port,
        user,
        remotePath,
        ...(hops && hops.length ? { hops } : {})
      })
      return { anchorPath, created: !existed }
    }
  )

  // --- 连接生命周期 ---
  ipcMain.handle(
    'remote:connect',
    async (_e, rawBinding: unknown, options?: RemoteConnectOptions) => {
      const binding = normalizeBinding(rawBinding)
      // 登记内存索引：后续按 poolKey 反查绑定不用再扫盘（见 ensureRemoteConnected）。
      poolKeyBindings.set(binding.poolKey, binding)
      // 锚点目录自描述：连上之前就把描述文件写好，目录自己就能说清「我指向哪里」。
      persistAnchorDescriptor(binding.anchorPath, binding)
      const interactive = options?.interactive === true
      const result = interactive
        ? await connectInteractive(binding, options ?? {})
        : // 自动路径：**绝不交互**（interactive:false → DenyAuthBridge）。
          await getRemotePool().connect(binding, { ...(options ?? {}), interactive: false })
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

  // --- 交互式认证（事件永不包含答案；答案只在主进程局部变量里交给 ssh2） ---
  ipcMain.handle('remote:auth-answer', (_e, input: RemoteAuthAnswer): RemoteAuthAnswerResult => {
    const sessionId = String(input?.sessionId ?? '')
    const bridge = authSessions.get(sessionId)
    if (!bridge) return { ok: false, reason: 'stale' }
    const promptId = String(input?.promptId ?? '')
    // sessionId + promptId **双匹配**：错配/已应答/已过期一律 stale。
    if (!promptId || !bridge.hasPrompt(promptId)) return { ok: false, reason: 'stale' }
    const ok = bridge.answer({
      promptId,
      ...(input?.accept !== undefined ? { accept: input.accept === true } : {}),
      ...(input?.answers !== undefined ? { answers: input.answers } : {})
    })
    return ok ? { ok: true } : { ok: false, reason: 'stale' }
  })

  ipcMain.handle('remote:auth-cancel', (_e, sessionId: string): boolean => {
    const bridge = authSessions.get(String(sessionId ?? ''))
    if (!bridge) return false
    bridge.cancel()
    return true
  })

  ipcMain.handle('remote:auth-snapshot', (_e, poolKey: string): RemoteAuthSnapshot => {
    const target = String(poolKey ?? '')
    const pending: RemoteAuthEvent[] = []
    for (const bridge of authSessions.values()) {
      if (bridge.poolKey !== target) continue
      pending.push(...bridge.pendingEvents())
    }
    return { poolKey: target, pending }
  })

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

  /**
   * 渲染层的「锚点兜底解析」：项目记录里没有 `remote` 时，按锚点目录自描述现算一份绑定。
   *
   * 为什么需要：启动迁移只在开机跑一次，而旧版插件是在 MIR **运行中**写 `.mir/rules.md`
   * 再调 `addAndActivate(localPath)` 登记项目的 —— 不重启就一直是「本地空目录」，
   * 会出现「Agent 在远程 / 终端在本地」的分裂态。
   *
   * 只读、幂等、纯查询：不改写任何持久化数据（写回由渲染层负责）。
   */
  ipcMain.handle('remote:resolve-anchor', (_e, anchorPath: string): RemoteProjectBinding | null => {
    let raw: unknown
    try {
      raw = getStore().get('projects')
    } catch {
      raw = undefined
    }
    return resolveAnchorBindingOrNull(raw, String(anchorPath ?? ''))
  })

  ipcMain.handle('remote:ping', async (_e, poolKey: string) => getRemotePool().ping(String(poolKey)))

  // --- 远程文件系统 ---
  // 每个入口先按需自动连接（有预算、不绕指纹确认）；失败时把分类码编进错误消息上抛。
  ipcMain.handle('remote:fs-readdir', async (_e, poolKey: string, remotePath: string) => {
    await requireRemoteConnection(String(poolKey))
    return getRemoteFileSystem().readdir(String(poolKey), remotePath)
  })

  // `remote:fs-stat`：渲染层目前无直接调用方（`statAware` 已删），但它是与
  // readdir / readfile 对称的 stat 原语入口，`RemoteFileSystem.stat` 自身也在用
  // （assertDirectory / readFile / remove），留给 Phase 2 的分流用。
  ipcMain.handle('remote:fs-stat', async (_e, poolKey: string, remotePath: string) => {
    // 连接问题必须上抛：吞成 null 会把「没连上」伪装成「文件不存在」。
    await requireRemoteConnection(String(poolKey))
    try {
      return await getRemoteFileSystem().stat(String(poolKey), remotePath)
    } catch (error) {
      // 只吞 FS 语义错误（路径不存在 / 不是文件），连接类错误照旧上抛。
      if (isConnectionError(error)) throw error
      return null
    }
  })

  ipcMain.handle('remote:fs-readfile', async (_e, poolKey: string, remotePath: string) => {
    await requireRemoteConnection(String(poolKey))
    return getRemoteFileSystem().readFile(String(poolKey), remotePath)
  })

  ipcMain.handle(
    'remote:fs-writefile',
    async (_e, poolKey: string, remotePath: string, content: string, revision: string) => {
      await requireRemoteConnection(String(poolKey))
      return getRemoteFileSystem().writeFile(String(poolKey), remotePath, content, revision)
    }
  )

  ipcMain.handle('remote:fs-createfile', async (_e, poolKey: string, remotePath: string) => {
    await requireRemoteConnection(String(poolKey))
    return getRemoteFileSystem().createFile(String(poolKey), remotePath, '')
  })

  ipcMain.handle('remote:fs-mkdir', async (_e, poolKey: string, remotePath: string) => {
    await requireRemoteConnection(String(poolKey))
    await getRemoteFileSystem().mkdir(String(poolKey), remotePath)
    return true
  })

  ipcMain.handle('remote:fs-unlink', async (_e, poolKey: string, remotePath: string) => {
    // 右键菜单对**目录**也提供「删除」，而 SFTP 的 unlink 只能删文件：
    // `remove()` 先 stat 分流，目录走递归 rmdir（只走 SFTP 原语，不拼 shell）。
    await requireRemoteConnection(String(poolKey))
    await getRemoteFileSystem().remove(String(poolKey), remotePath)
    return true
  })

  ipcMain.handle(
    'remote:fs-rename',
    async (_e, poolKey: string, oldRemotePath: string, newRemotePath: string) => {
      await requireRemoteConnection(String(poolKey))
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
      // 按需自动连接：未连接（或连接已掉）时先自己连，失败才抛「尚未连接」。
      await requireRemoteConnection(poolKey)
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
  for (const bridge of authSessions.values()) bridge.cancel()
  authSessions.clear()
  interactiveSessions.clear()
  pool?.disposeAll()
  pool = null
  files = null
  poolKeyBindings.clear()
}
