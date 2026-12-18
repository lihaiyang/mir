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

/**
 * 跳板机（多跳）单跳描述。
 *
 * 数组顺序 = **离本机最近 → 最内层**，最后一跳之后才连 `binding.host`（目标机）。
 * 缺省值：`port=22`、`user` 取本机登录名（`keyPath` 缺省走 ssh agent / `~/.ssh/config`）。
 */
export interface RemoteJumpHop {
  host: string
  port?: number
  user?: string
  /** 私钥路径（支持 `~/` 展开） */
  keyPath?: string
  /** 显式要求走 ssh-agent（与 keyPath 同时给出时先试私钥再试 agent） */
  useAgent?: boolean
  /** 展示名（缺省用 host）；UI 的「经 A → B」与指纹归属文案都读它 */
  label?: string
}

/** 跳板机最大跳数（硬上限，超过一律拒绝而不是截断）。 */
export const HOP_MAX = 4

const HOP_HOST_RE = /^[a-zA-Z0-9_.:-]+$/
const HOP_USER_RE = /^[a-zA-Z0-9_.-]+$/
const HOP_KEYPATH_MAX = 1024
const HOP_LABEL_MAX = 128

/** 一跳的 `host:port` 端点（用于去重与环路判定）。 */
export function hopEndpoint(hop: { host?: unknown; port?: unknown }): string {
  const host = String(hop?.host ?? '').trim()
  const port = Number(hop?.port ?? 22) || 22
  return `${host}:${port}`
}

/**
 * 校验并归一化跳板机链（**拒绝而不降级**：任何一项不合法就抛中文错误）。
 *
 * - 最多 {@link HOP_MAX} 跳；
 * - `host` 白名单字符、禁 `-` 开头、禁控制字符；
 * - `user` 白名单字符、禁 `-` 开头；
 * - `port` 1–65535 的整数（缺省 22）；
 * - `keyPath` ≤ 1024 且不含 `\0\r\n`（`~` 展开由主进程在读盘时做）；
 * - 跳板机之间 `host:port` 去重；
 * - 任何一跳与目标机 `host:port` 相同 = 环路，直接拒绝。
 *
 * 空数组 / `undefined` 返回 `undefined`（= 没有跳板机）。
 */
export function normalizeHops(
  raw: unknown,
  target?: { host?: unknown; port?: unknown }
): RemoteJumpHop[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error('跳板机配置必须是数组')
  if (raw.length > HOP_MAX) throw new Error(`跳板机最多 ${HOP_MAX} 跳`)
  const out: RemoteJumpHop[] = []
  const seen = new Set<string>()
  const targetEndpoint = target && String(target.host ?? '').trim() ? hopEndpoint(target) : ''
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('跳板机配置格式不合法')
    const h = item as Record<string, unknown>
    const host = String(h.host ?? '').trim()
    if (!host || !HOP_HOST_RE.test(host) || host.startsWith('-')) throw new Error('无效的跳板机主机名')
    const portRaw = h.port === undefined || h.port === null || h.port === '' ? 22 : Number(h.port)
    if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) throw new Error('无效的跳板机端口')
    const hop: RemoteJumpHop = { host, port: portRaw }
    const user = String(h.user ?? '').trim()
    if (user) {
      if (!HOP_USER_RE.test(user) || user.startsWith('-')) throw new Error('无效的跳板机用户名')
      hop.user = user
    }
    const keyPath = typeof h.keyPath === 'string' ? h.keyPath.trim() : ''
    if (keyPath) {
      if (/[\0\r\n]/.test(keyPath) || keyPath.length > HOP_KEYPATH_MAX) {
        throw new Error('无效的跳板机密钥路径')
      }
      hop.keyPath = keyPath
    }
    if (h.useAgent === true) hop.useAgent = true
    const label = typeof h.label === 'string' ? h.label.trim() : ''
    if (label) {
      if (/[\0\r\n]/.test(label) || label.length > HOP_LABEL_MAX) throw new Error('无效的跳板机标签')
      hop.label = label
    }
    const endpoint = `${host}:${portRaw}`
    if (targetEndpoint && endpoint === targetEndpoint) throw new Error('跳板机不能与目标主机相同（环路）')
    if (seen.has(endpoint)) throw new Error('跳板机重复：' + endpoint)
    seen.add(endpoint)
    out.push(hop)
  }
  return out.length ? out : undefined
}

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
  /** 跳板机链（外层 → 内层），最后一跳之后才连 `host`。空/缺省 = 直连。 */
  hops?: RemoteJumpHop[]
  /** @deprecated 老字段，读到且没有 `hops` 时迁移为 `hops: [{ host: jumperHost }]` */
  useJumper?: boolean
  /** @deprecated 见 `useJumper` */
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
  // 跳板机链：新字段优先；老字段（useJumper/jumperHost）在没有 hops 时**迁移**成 hops。
  let hops = normalizeHops(b.hops, { host, port })
  if (!hops && typeof b.jumperHost === 'string' && b.jumperHost.trim()) {
    // 老字段迁移是**尽力而为**：老数据里的 jumperHost 从未参与过连接，值不合法时
    // 按「没有跳板机」处理（直连 = 连不上，而不是连错机器），绝不因此把老项目判死。
    try {
      hops = normalizeHops([{ host: b.jumperHost.trim() }], { host, port })
    } catch {
      hops = undefined
    }
  }
  return {
    host,
    port,
    user,
    alias,
    ...(typeof b.keyPath === 'string' && b.keyPath ? { keyPath: b.keyPath } : {}),
    remotePath,
    anchorPath,
    ...(hops && hops.length ? { hops } : {}),
    // 已经迁移成 hops 时不再回写老字段（避免两份互相矛盾的跳板机信息）。
    ...(hops && hops.length
      ? {}
      : {
          ...(b.useJumper === true ? { useJumper: true } : {}),
          ...(typeof b.jumperHost === 'string' && b.jumperHost ? { jumperHost: b.jumperHost } : {})
        }),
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
  /** 经哪些跳板机（展示名，外层 → 内层）；直连为空 */
  via?: string[]
  /** 当前挂起中的交互认证状态（面板关闭重开也能恢复提示） */
  authPending?: 'host-key' | 'prompts' | 'waiting'
}

/**
 * `remote:connect` 的失败分类。
 *
 * 前两个需要渲染层弹一次确认后再重连；后三个是**交互式认证**新增：
 * `auth-required` = 自动路径遇到需要人工的认证（绝不弹框，交回界面提示用户点连接）；
 * `auth-cancelled` = 用户主动取消（**不自动重试**，重复发起是风控源）；
 * `auth-timeout` = 人类阶段等待超时。
 */
export type RemoteConnectFailureCode =
  | 'host-key-unknown'
  | 'host-key-changed'
  | 'auth-failed'
  | 'auth-required'
  | 'auth-cancelled'
  | 'auth-timeout'
  | 'error'

export interface RemoteConnectResult {
  ok: boolean
  status: RemoteConnectionStatus
  code?: RemoteConnectFailureCode
  /** 需要用户确认时带上主机指纹信息（`previous` 仅指纹变化时有值） */
  hostKey?: {
    host: string
    fingerprint: string
    previous?: string
    /** 这条指纹属于链上的第几跳（0 = 最外层跳板机，`hops.length` = 目标机） */
    hopIndex?: number
    /** 归属：跳板机 / 目标机（指纹确认文案必须说清是谁的指纹） */
    role?: RemoteAuthRole
    /** 归属展示名（跳板机 label 或 host） */
    label?: string
  }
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
  /** 自动重连场景：指纹变化只告警并把新指纹写回（rotateHostKey 语义，**只对目标机生效**） */
  autoRotateHostKey?: boolean
  /**
   * 是否允许交互式认证（**跨 IPC 的唯一开关**，秘密绝不随 `remote:connect` 走）。
   *
   * 缺省/`false` = 自动路径：主进程用 `DenyAuthBridge`，任一跳需要人工立刻返回
   * `auth-required`；`true` = 用户手动连接，主进程按 poolKey 挂一个 `IpcAuthBridge`，
   * 通过 `remote:auth-event` / `remote:auth-answer` 与界面交互。
   */
  interactive?: boolean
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

/* ============================ 交互式认证 IPC 契约 ============================ */

/** 链上节点的归属：跳板机 / 目标机。 */
export type RemoteAuthRole = 'jump' | 'target'

/** 链上节点描述（事件的 `hop` 字段）。 */
export interface RemoteAuthHop {
  /** 0 = 最外层跳板机，`total - 1` = 目标机 */
  index: number
  /** 链上节点总数（跳板机数 + 1） */
  total: number
  role: RemoteAuthRole
  /** 展示名（跳板机 label 或 host；目标机用 host） */
  label?: string
  host: string
  port: number
  user: string
}

/** 一条键盘交互 prompt（`echo=false` 时界面必须用 password 输入框）。 */
export interface RemoteAuthPrompt {
  text: string
  echo: boolean
}

/**
 * 认证事件种类。
 *
 * - `chain-start` / `hop-start` / `hop-up`：进度（纯文字步骤列表用）；
 * - `host-key`：需要用户确认指纹（带 `promptId` 与归属信息）；
 * - `prompts`：需要用户输入（带 `promptId` + `prompts` + `deadlineMs`）；
 * - `waiting`：推断态（等手机推送确认），**不阻塞连接**、可取消；
 * - `chain-failed` / `chain-cancelled`：链终止（`failedAt` 指出是哪一跳）。
 */
export type RemoteAuthEventKind =
  | 'chain-start'
  | 'hop-start'
  | 'host-key'
  | 'prompts'
  | 'waiting'
  | 'hop-up'
  | 'chain-failed'
  | 'chain-cancelled'

/**
 * 主进程 → 渲染层的认证事件。
 *
 * **硬红线**：事件里**永不**出现任何答案/口令/密钥；`prompts` 只带 prompt 文案与 echo 标记。
 */
export interface RemoteAuthEvent {
  poolKey: string
  sessionId: string
  /** 同一 sessionId 内单调递增（界面据此去重/排序） */
  seq: number
  kind: RemoteAuthEventKind
  hop?: RemoteAuthHop
  /** 需要应答时的一次性标识（`host-key` / `prompts` 才有；答案必须带它回来） */
  promptId?: string
  prompts?: RemoteAuthPrompt[]
  /** 人类阶段 deadline（毫秒，绝对时长；界面据此倒计时） */
  deadlineMs?: number
  /** 纯文字提示（banner 文案 / 等待说明 / 失败原因） */
  hint?: string
  cancellable?: boolean
  /** `host-key` 事件带上待确认指纹（`previous` 仅指纹变化时有值） */
  fingerprint?: string
  previous?: string
  /** 链在哪一跳失败/取消 */
  failedAt?: { hopIndex: number; role: RemoteAuthRole }
}

/** 渲染层 → 主进程的应答（`remote:auth-answer`）。 */
export interface RemoteAuthAnswer {
  sessionId: string
  promptId: string
  /** 键盘交互逐条答案（与 `prompts` 一一对应）；`host-key` 确认时不需要 */
  answers?: string[]
  /** `host-key` 确认：true = 信任并写回 */
  accept?: boolean
}

/** `remote:auth-answer` 的结果（错配一律 `stale`，绝不回显答案）。 */
export interface RemoteAuthAnswerResult {
  ok: boolean
  reason?: 'stale' | 'invalid'
}

/** `remote:auth-snapshot` 的结果：面板重开时用它恢复当前挂起态。 */
export interface RemoteAuthSnapshot {
  poolKey: string
  pending: RemoteAuthEvent[]
}
