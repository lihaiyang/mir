/**
 * 远程终端：把 ssh2 shell 通道接进**现有的 `pty:*` 数据管道**。
 *
 * 关键约束：渲染层（TerminalTab.vue）只认识三件事 ——
 *   `pty:create` 建会话、`pty:data:<tabId>` 收输出、`pty:write` / `pty:resize` / `pty:close` 控制。
 * 所以远程终端**不另起一套渲染层协议**：数据流仍然发 `pty:data:<tabId>` 与 `pty:exit:<tabId>`，
 * 写入/改窗口大小仍走 `pty:write` / `pty:resize`，关闭仍走 `pty:close`。
 * 唯一的差别在创建入口：带 `remote` 参数的 `pty:create` 走这里而不是 node-pty。
 *
 * 与本地 PTY（src/main/pty.ts）共存：
 *   - `pty:write` / `pty:resize` / `pty:close` 三个 IPC 都先问 remoteTerminal 有没有这个 id，
 *     有就路由到 SSH 通道，否则回落到本地 node-pty；
 *   - 关闭会话时 ssh 通道与本地 PTY 都会被清理（`closeRemoteTerminal` 幂等）。
 */
import type { WebContents } from 'electron'
import type { RemoteSshPool } from './sshPool'
import type { SshChannelLike } from './sshTypes'
import { assertRemotePath } from './remoteFs'

interface RemoteTerminalSession {
  tabId: string
  targetId: string
  remotePath: string
  channel: SshChannelLike
  owner: WebContents | null
  onOwnerDestroyed: (() => void) | null
  cols: number
  rows: number
}

const sessions = new Map<string, RemoteTerminalSession>()

function safeSend(wc: WebContents | null, channel: string, payload: unknown): void {
  if (wc && !wc.isDestroyed()) wc.send(channel, payload)
}

/**
 * 开一条远程终端。数据/退出事件复用 `pty:data:<tabId>` / `pty:exit:<tabId>`，
 * 与本地 PTY 完全同构，渲染层无需分支。
 */
export async function openRemoteTerminal(
  pool: RemoteSshPool,
  options: {
    tabId: string
    targetId: string
    remotePath: string
    cols?: number
    rows?: number
    sender?: WebContents
  }
): Promise<void> {
  const { tabId, targetId } = options
  const remotePath = assertRemotePath(options.remotePath)
  const cols = Math.max(2, options.cols ?? 80)
  const rows = Math.max(2, options.rows ?? 24)
  // 同 tabId 重建（重启终端）先把旧通道关掉。
  closeRemoteTerminal(tabId)

  const channel = await pool.shell(targetId, remotePath, cols, rows)
  const owner = options.sender && !options.sender.isDestroyed() ? options.sender : null
  const session: RemoteTerminalSession = {
    tabId,
    targetId,
    remotePath,
    channel,
    owner,
    onOwnerDestroyed: null,
    cols,
    rows
  }
  if (owner) {
    session.onOwnerDestroyed = () => closeRemoteTerminal(tabId)
    owner.once('destroyed', session.onOwnerDestroyed)
  }
  sessions.set(tabId, session)

  channel.on('data', (chunk: Buffer | string) => {
    const data = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
    safeSend(session.owner, `pty:data:${tabId}`, data)
  })
  // 远端 stderr（某些 shell 配置会把报错写这边）同样并进数据流，避免静默丢失。
  channel.stderr?.on('data', (chunk: unknown) => {
    const data = Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : String(chunk)
    safeSend(session.owner, `pty:data:${tabId}`, data)
  })
  channel.on('close', (code?: number) => {
    const current = sessions.get(tabId)
    if (current) {
      if (current.onOwnerDestroyed && current.owner) {
        try {
          current.owner.removeListener('destroyed', current.onOwnerDestroyed)
        } catch {
          /* owner 可能已销毁 */
        }
      }
      sessions.delete(tabId)
    }
    safeSend(session.owner, `pty:exit:${tabId}`, typeof code === 'number' ? code : 0)
  })
  channel.on('error', (error: unknown) => {
    safeSend(session.owner, `pty:data:${tabId}`, `\r\n[remote] ${(error as Error)?.message ?? String(error)}\r\n`)
  })
}

export function hasRemoteTerminal(tabId: string): boolean {
  return sessions.has(tabId)
}

/** 写数据（`pty:write` 的远程分支）。返回是否命中远程会话。 */
export function writeRemoteTerminal(tabId: string, data: string): boolean {
  const session = sessions.get(tabId)
  if (!session) return false
  try {
    session.channel.write(data)
  } catch {
    /* 通道已关 */
  }
  return true
}

/** 改窗口大小（`pty:resize` 的远程分支）。返回是否命中远程会话。 */
export function resizeRemoteTerminal(tabId: string, cols: number, rows: number): boolean {
  const session = sessions.get(tabId)
  if (!session) return false
  session.cols = cols
  session.rows = rows
  try {
    session.channel.setWindow?.(rows, cols, 0, 0)
  } catch {
    /* 通道已关 */
  }
  return true
}

/** 关闭远程终端（幂等）。返回是否命中远程会话。 */
export function closeRemoteTerminal(tabId: string): boolean {
  const session = sessions.get(tabId)
  if (!session) return false
  sessions.delete(tabId)
  if (session.onOwnerDestroyed && session.owner) {
    try {
      session.owner.removeListener('destroyed', session.onOwnerDestroyed)
    } catch {
      /* ignore */
    }
  }
  try {
    session.channel.end?.()
  } catch {
    /* ignore */
  }
  try {
    session.channel.close?.()
  } catch {
    /* ignore */
  }
  return true
}

/** 应用退出时统一收尾。 */
export function closeAllRemoteTerminals(): void {
  for (const id of [...sessions.keys()]) closeRemoteTerminal(id)
}

/** 只读快照（诊断/资源管理器用）。 */
export function listRemoteTerminals(): Array<{ tabId: string; targetId: string; remotePath: string }> {
  return [...sessions.values()].map((s) => ({
    tabId: s.tabId,
    targetId: s.targetId,
    remotePath: s.remotePath
  }))
}
