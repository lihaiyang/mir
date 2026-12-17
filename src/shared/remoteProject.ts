/**
 * 「真·远程项目」主进程 ↔ 渲染进程共享契约。
 *
 * 三条铁律：
 *   1. 远程路径**永不进入** `Project.path`。`Project.path` 永远是本地锚点目录（真实存在的
 *      空目录），远程根单独存 `remote.remotePath`。原因：`/root/projects/xxx` 在本地同样是
 *      合法绝对路径，写进 `path` 会让 `fs.existsSync` / chokidar / git / path.resolve 全部
 *      误判成本地命中。
 *   2. 锚点目录放在 `~/.mir/remote-projects/<sha256(poolKey)[0:20]>`
 *      （该后缀已在 `src/shared/resources.ts` 的 CLEAN_PROTECTED_SUFFIXES 里受保护）。
 *   3. 远程项目**不设** `virtual` 字段（`virtual` 是 mir-workspace 专用，设了用户就无法移除）。
 *
 * 绑定结构是**纯 SSH 绑定**：只描述「怎么连、连到哪」，不描述「这个目标从哪个平台来的」。
 * 来源信息（如果有）只作为可选元数据放在 `source` 里，字段名与取值都保持中性。
 */

/** 可选来源元数据（老数据迁移时由历史字段收拢而来，字段名中性、缺省可空）。 */
export interface RemoteProjectSource {
  /** 来源侧的目标标识（老数据里的目标 ID；没有来源概念时不带该字段） */
  id: string
  /** 来源侧的环境标记（可选） */
  env?: string
  /** 来源侧的展示名 / 分类（可选） */
  label?: string
}

/**
 * 远程项目绑定（**纯 SSH**）。
 *
 * `poolKey` 是连接池 / 状态表 / IPC 的统一键，从连接字段派生：
 * `host:port:user:remotePath`。同一条 SSH 连接上不同 `remotePath` 是两个独立条目。
 */
export interface RemoteProjectBinding {
  host: string
  port: number
  user: string
  /** `~/.ssh/config` 的 Host 别名（由 remoteAliasFor 派生，缺省自动生成） */
  alias: string
  /** 私钥路径（可选，缺省走 ssh agent / ~/.ssh/config） */
  keyPath?: string
  /** 远程主机 / 容器内项目根，远程绝对路径，如 /root/projects/foo */
  remotePath: string
  /** 本地锚点目录（= Project.path，冗余存一份便于主进程直接用） */
  anchorPath: string
  useJumper?: boolean
  jumperHost?: string
  /** 连接池键（从 host/port/user/remotePath 派生，见 remotePoolKey） */
  poolKey: string
  /** 可选来源元数据（中性字段，不参与连接） */
  source?: RemoteProjectSource
}

/** 派生 poolKey 所需的字段（全部来自 SSH 连接信息，不含任何来源标识）。 */
export interface RemotePoolKeyInput {
  host: string
  port?: number
  user?: string
  remotePath?: string
}

/**
 * 连接池键：`host:port:user:remotePath`。
 *
 * 为什么把 `remotePath` 也算进来：同一条 SSH 连接可以挂多个远程项目（不同目录），
 * 而「连接状态 / 远端工作目录 / 终端」都是按项目维度展示的；把 remotePath 编进键里，
 * 每个项目就是一个独立条目，不必再维护第二层映射。
 */
export function remotePoolKey(input: RemotePoolKeyInput): string {
  const host = String(input?.host ?? '').trim()
  const port = Number(input?.port ?? 22) || 22
  const user = String(input?.user ?? '').trim()
  const remotePath = String(input?.remotePath ?? '').trim()
  return `${host}:${port}:${user}:${remotePath}`
}

/** 32 位 FNV-1a（纯函数，渲染层可用；只用来派生稳定的短别名，不做安全用途）。 */
function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * `~/.ssh/config` 里的 Host 别名（纯函数，主进程与渲染层共用）。
 *
 * 形如 `mir-remote-<host>-<8 位摘要>`：前缀固定，便于「只重写自己拥有的那一段」时精确识别；
 * 摘要取自 poolKey，同一连接字段必得同一别名（幂等）。
 */
export function remoteAliasFor(input: RemotePoolKeyInput): string {
  const host = String(input?.host ?? '').replace(/[^A-Za-z0-9_.-]/g, '')
  const digest = fnv1aHex(remotePoolKey(input)).slice(0, 8)
  return host ? `mir-remote-${host}-${digest}` : `mir-remote-${digest}`
}

/** 本地绝对路径判断（不依赖 node:path，渲染层也能跑）。 */
function isAbsoluteLocalPath(value: string): boolean {
  return /^([A-Za-z]:[\\/]|[\\/])/.test(value)
}

/**
 * 老数据迁移：老结构的来源标识散在若干历史字段里，这里**只按字段名**取值。
 *
 * 刻意不看这些字段的取值（不出现任何来源平台的字面量），所以无论历史字段是什么值
 * 都能安全收拢进中性的 `source`；认不出来（没有标识字段）就不带 `source`。
 */
const LEGACY_ID_FIELDS = ['targetId', 'id', 'sourceId'] as const
const LEGACY_ENV_FIELDS = ['env'] as const
const LEGACY_LABEL_FIELDS = ['label', 'kind'] as const

function pickStringField(raw: Record<string, unknown>, fields: readonly string[]): string {
  for (const field of fields) {
    const value = raw[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function sourceOf(raw: Record<string, unknown>): RemoteProjectSource | undefined {
  const existing = raw.source
  if (existing && typeof existing === 'object') {
    const s = existing as Record<string, unknown>
    const id = typeof s.id === 'string' ? s.id.trim() : ''
    if (id) {
      return {
        id,
        ...(typeof s.env === 'string' && s.env ? { env: s.env } : {}),
        ...(typeof s.label === 'string' && s.label ? { label: s.label } : {})
      }
    }
  }
  const id = pickStringField(raw, LEGACY_ID_FIELDS)
  if (!id) return undefined
  const env = pickStringField(raw, LEGACY_ENV_FIELDS)
  const label = pickStringField(raw, LEGACY_LABEL_FIELDS)
  return { id, ...(env ? { env } : {}), ...(label ? { label } : {}) }
}

/**
 * 把渲染层 / 磁盘上的绑定校验并归一化成当前结构（**兼容老结构**）。
 *
 * 老结构没有 `poolKey`，缺它时按 `host:port:user:remotePath` 现算；老结构的其余来源字段
 * 被收拢进 `source`（见 {@link sourceOf}），顶层只保留纯 SSH 字段。
 */
export function normalizeRemoteBinding(raw: unknown): RemoteProjectBinding {
  if (!raw || typeof raw !== 'object') throw new Error('缺少远程项目绑定信息')
  const b = raw as Record<string, unknown>
  const host = String(b.host ?? '').trim()
  if (!/^[a-zA-Z0-9_.:-]+$/.test(host)) throw new Error('无效的主机名')
  const portRaw = Number(b.port ?? 22)
  if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) throw new Error('无效的 SSH 端口')
  const port = portRaw
  const user = String(b.user ?? '').trim()
  const remotePath = String(b.remotePath ?? '')
  if (!remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath)) {
    throw new Error('远程路径必须是有效的绝对路径')
  }
  const anchorPath = String(b.anchorPath ?? '')
  if (!anchorPath || !isAbsoluteLocalPath(anchorPath)) throw new Error('锚点目录必须是本地绝对路径')
  const keyInput: RemotePoolKeyInput = { host, port, user, remotePath }
  const poolKey = typeof b.poolKey === 'string' && b.poolKey.trim() ? b.poolKey.trim() : remotePoolKey(keyInput)
  const aliasRaw = typeof b.alias === 'string' ? b.alias.trim() : ''
  const alias = aliasRaw || remoteAliasFor(keyInput)
  const source = sourceOf(b)
  return {
    host,
    port,
    user,
    alias,
    ...(typeof b.keyPath === 'string' && b.keyPath ? { keyPath: b.keyPath } : {}),
    remotePath,
    anchorPath,
    ...(b.useJumper === true ? { useJumper: true } : {}),
    ...(typeof b.jumperHost === 'string' && b.jumperHost ? { jumperHost: b.jumperHost } : {}),
    poolKey,
    ...(source ? { source } : {})
  }
}

/** 远程目录项（`remote:fs-readdir` 的返回元素）。 */
export interface RemoteDirEntry {
  name: string
  isDirectory: boolean
  size?: number
  mtime?: number
}

export interface RemoteStat {
  isDirectory: boolean
  isFile: boolean
  size: number
  /** 秒级 Unix 时间戳（SFTP attrs.mtime） */
  mtime: number
}

/** 连接状态视图（`remote:status` / `remote:list` / `remote:connect` 共用）。 */
export interface RemoteConnectionStatus {
  /** 连接池键（`host:port:user:remotePath`） */
  poolKey: string
  connected: boolean
  host: string
  port: number
  user: string
  alias: string
  /** 连接建立时刻（毫秒） */
  since?: number
  /** 最近一次失败原因（连接成功时清空） */
  lastError?: string
  /** 是否正在退避重连中 */
  reconnecting?: boolean
  /** 本轮已尝试的重连次数 */
  attempts?: number
}

/** `remote:connect` 的失败分类：前两个需要渲染层弹一次确认后再重连。 */
export type RemoteConnectFailureCode =
  | 'host-key-unknown'
  | 'host-key-changed'
  | 'auth-failed'
  | 'error'

export interface RemoteConnectResult {
  ok: boolean
  status: RemoteConnectionStatus
  code?: RemoteConnectFailureCode
  /** 需要用户确认时带上主机指纹信息（`previous` 仅指纹变化时有值） */
  hostKey?: { host: string; fingerprint: string; previous?: string }
  error?: string
  /**
   * 连接成功后对 `binding.remotePath` 做的一次 stat 校验结果。
   * 填错路径时项目依旧登记成功，但必须告诉用户「目录不存在」而不是让文件树莫名空白。
   */
  dirExists?: boolean
  dirError?: string
}

export interface RemoteConnectOptions {
  /**
   * 用户已确认的指纹：主进程把它与本次握手实际拿到的指纹做**字符串相等**比对，
   * 相等才信任并写回，避免「显示的指纹」与「真正连上的指纹」不一致（TOCTOU）。
   */
  acceptFingerprint?: string
  /** 自动重连场景：指纹变化只告警并把新指纹写回（rotateHostKey 语义） */
  autoRotateHostKey?: boolean
}

export interface RemoteFileContent {
  content: string
  /** 内容 sha256（乐观锁 token，保存时必须带回） */
  revision: string
  encoding: string
}

export interface RemoteWriteResult {
  revision: string
}
