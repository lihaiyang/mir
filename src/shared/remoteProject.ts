/**
 * 「真·远程项目」主进程 ↔ 渲染进程共享契约。
 *
 * 三条铁律（照抄 dsh-cloud-dev 的设计，见本仓库 Phase 1 设计蓝本）：
 *   1. 远程路径**永不进入** `Project.path`。`Project.path` 永远是本地锚点目录（真实存在的
 *      空目录），远程根单独存 `remote.remotePath`。原因：`/root/projects/xxx` 在本地同样是
 *      合法绝对路径，写进 `path` 会让 `fs.existsSync` / chokidar / git / path.resolve 全部
 *      误判成本地命中。
 *   2. 锚点目录放在 `~/.mir/cloud-dev-projects/<sha256(env:targetId:remotePath)[0:20]>`
 *      （该后缀已在 `src/shared/resources.ts` 的 CLEAN_PROTECTED_SUFFIXES 里受保护）。
 *   3. 远程项目**不设** `virtual` 字段（`virtual` 是 mir-workspace 专用，设了用户就无法移除）。
 */

export type RemoteProjectKind = 'cloudide' | 'codelab'

export interface RemoteProjectBinding {
  kind: RemoteProjectKind
  /** Cloud IDE 的 19 位 id 或 `codelab:<id>` */
  targetId: string
  /** 'prod' | 'test' */
  env: string
  host: string
  port: number
  user: string
  /** ~/.ssh/config 的 Host 别名，如 cloudide-2080112288084856833 */
  alias: string
  /** 私钥路径（可选，缺省走 ssh agent / ~/.ssh/config） */
  keyPath?: string
  /** 容器内项目根，远程绝对路径，如 /root/projects/foo */
  remotePath: string
  /** 本地锚点目录（= Project.path，冗余存一份便于主进程直接用） */
  anchorPath: string
  useJumper?: boolean
  jumperHost?: string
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
  targetId: string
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
  /** 自动重连场景：指纹变化只告警并把新指纹写回（照抄 dsh 的 rotateHostKey 语义） */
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

/**
 * `~/.ssh/config` 里的 Host 别名（纯函数，主进程与渲染层共用）。
 * 用 `cloudide-` / `codelab-` 前缀与用户自己的别名区分开，保证「只重写自己拥有的那一段」时
 * 能精确识别。
 */
export function remoteAliasFor(kind: RemoteProjectKind, targetId: string): string {
  const safe = String(targetId).replace(/^codelab:/, '').replace(/[^A-Za-z0-9_.-]/g, '')
  return `${kind === 'codelab' ? 'codelab' : 'cloudide'}-${safe}`
}
