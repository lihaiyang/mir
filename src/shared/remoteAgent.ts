/**
 * Agent 远程执行面的 ACP 扩展协议（`mir/remote/*`）。
 *
 * 为什么需要这一层：MIR 的 Agent 是独立子进程（`ELECTRON_RUN_AS_NODE=1 out/main/agent/index.js`），
 * 拿不到主进程的 `RemoteSshPool` 与 `StoreHostKeyStore`（依赖 electron-store）。
 * 路线 A：**不新建 SSH 池**，Agent 通过 ACP SDK 已有的 `extMethod` / `extNotification`
 * 把远程操作请求发给主进程，由主进程用现有的连接池执行 —— 连接池与主机指纹存储始终只有一份。
 *
 * 约定（两侧必须一致，所以放在 shared 里）：
 *   - 请求（agent → main）：`extMethod('mir/remote/<op>', params)`，返回普通 JSON 对象；
 *   - 流式输出（main → agent）：`extNotification('mir/remote/exec-data' | 'mir/remote/exec-exit', ...)`；
 *   - 取消（agent → main）：`extNotification('mir/remote/exec-signal', { execId })`。
 *
 * 路径语义：**agent 只传原样路径**（可能是锚点下的本地绝对路径，也可能是远程绝对路径），
 * 换算统一由主进程做（`toRemotePath(anchorPath, remotePath, p)` 再 `assertRemotePath`），
 * 单一真源，避免两端各算一次算出不同结果。
 */

/** Agent → 主进程的扩展方法名（请求/响应）。 */
export const REMOTE_EXT = {
  stat: 'mir/remote/stat',
  read: 'mir/remote/read',
  write: 'mir/remote/write',
  mkdir: 'mir/remote/mkdir',
  ls: 'mir/remote/ls',
  find: 'mir/remote/find',
  grep: 'mir/remote/grep',
  exec: 'mir/remote/exec',
  upload: 'mir/remote/upload',
  download: 'mir/remote/download'
} as const

/** Agent → 主进程的扩展通知（无响应）。 */
export const REMOTE_EXT_NOTIFY = {
  execSignal: 'mir/remote/exec-signal'
} as const

/** 主进程 → Agent 的扩展通知（流式输出与退出）。 */
export const REMOTE_PUSH = {
  execData: 'mir/remote/exec-data',
  execExit: 'mir/remote/exec-exit'
} as const

/** 所有 `mir/remote/*` 扩展方法的公共前缀（AcpClient 据此分流）。 */
export const REMOTE_EXT_PREFIX = 'mir/remote/'

export interface RemoteExtStatResult {
  isDirectory: boolean
  isFile: boolean
  size: number
  mtime: number
}

export interface RemoteExtReadResult {
  /** UTF-8 文本内容（encoding='utf8' 时给出） */
  content?: string
  /** base64 字节（encoding='base64' 时给出） */
  base64?: string
  size: number
  revision: string
}

export interface RemoteExtWriteResult {
  revision: string
}

export interface RemoteExtLsResult {
  entries: { name: string; isDirectory: boolean; size: number; mtime: number }[]
}

export interface RemoteExtFindResult {
  files: string[]
}

export interface RemoteExtGrepMatch {
  path: string
  line: number
  text: string
  isMatch: boolean
}

export interface RemoteExtGrepResult {
  matches: RemoteExtGrepMatch[]
  limitReached: boolean
  fallback: boolean
}

export interface RemoteExtExecStartResult {
  execId: string
}

export interface RemoteExtExecData {
  execId: string
  stream: 'stdout' | 'stderr'
  /** base64 编码的字节（JSON-RPC 是文本协议，二进制必须转 base64） */
  data: string
}

export interface RemoteExtExecExit {
  execId: string
  exitCode: number | null
  signal?: string
  truncated: boolean
  timedOut: boolean
  aborted: boolean
  /** 执行本身失败（通道开不了、连接断了等）时的错误文本 */
  error?: string
}

/**
 * 会话的远程绑定随 `session/new`（以及 `session/load` / `session/resume`）的 `_meta` 下发给 Agent。
 *
 * 为什么走 `_meta` 而不是其它方案：
 *   - `_meta` 是 ACP 官方扩展口子（zod schema 里是 `Record<string, unknown>`，不会被 strip 掉）；
 *   - 不用改 capability，也不用新增握手字段；
 *   - 比「锚点目录下放标记文件」干净：锚点目录刻意保持为空，
 *     往里塞文件会和插件侧的目录约定打架。
 */
export interface MirSessionMeta {
  /** 会话所属项目的远程绑定（本地项目不带该字段） */
  remote?: {
    poolKey: string
    remotePath: string
    anchorPath: string
    host: string
    port: number
    user: string
    alias: string
  }
}

/** 从 `session/new` 的 `_meta` 里取 MIR 会话元数据（容错，任何异常都当没有）。 */
export function readMirSessionMeta(meta: unknown): MirSessionMeta {
  if (!meta || typeof meta !== 'object') return {}
  const mir = (meta as Record<string, unknown>).mir
  if (!mir || typeof mir !== 'object') return {}
  const remote = (mir as Record<string, unknown>).remote
  if (!remote || typeof remote !== 'object') return {}
  const r = remote as Record<string, unknown>
  const poolKey = typeof r.poolKey === 'string' ? r.poolKey : ''
  const remotePath = typeof r.remotePath === 'string' ? r.remotePath : ''
  const anchorPath = typeof r.anchorPath === 'string' ? r.anchorPath : ''
  if (!poolKey || !remotePath.startsWith('/') || !anchorPath) return {}
  return {
    remote: {
      poolKey,
      remotePath,
      anchorPath,
      host: typeof r.host === 'string' ? r.host : '',
      port: typeof r.port === 'number' ? r.port : 22,
      user: typeof r.user === 'string' ? r.user : '',
      alias: typeof r.alias === 'string' ? r.alias : ''
    }
  }
}
