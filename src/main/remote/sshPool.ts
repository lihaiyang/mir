/**
 * 远程项目 SSH 连接池（ssh2）。
 *
 * 设计要点：
 *   - `pool: Map<poolKey, entry>`（`poolKey = host:port:user:remotePath`），
 *     transport 选项未变直接复用；
 *   - 认证：私钥 `keyPath`（可选，**支持 `~/` 展开**，缺省走 ssh agent / ~/.ssh/config）；
 *     `tryKeyboard: true`、`readyTimeout: 0`（关闭 ssh2 自带总超时，改**两级自管 deadline**）、
 *     `keepaliveInterval: 15000`、`keepaliveCountMax: 3`；
 *   - **多跳**：`binding.hops` 逐跳 `forwardOut` 拿 `ClientChannel` 当下一跳的 `config.sock`；
 *     跳板机连接常驻 `HopPool`（`host:port:user`，不含 remotePath，跨项目共享）；
 *   - **交互式认证**：
 *     - 自动路径（`interactive` 缺省/false）用 `DenyAuthBridge`：**绝不交互**，任一跳需人工
 *       立即返回 `auth-required`（文案以「需要交互认证」开头，永久错误）；
 *     - 手动路径（`interactive: true` + 主进程注入的 `IpcAuthBridge`）：指纹确认 / 键盘交互逐轮
 *       应答 / 「等手机推送确认」推断态；取消 → `auth-cancelled`（**不自动重试**）；
 *     - 两级 deadline：机器阶段（握手 + 等服务器回应）默认 30s；人类阶段（等用户操作）
 *       默认 300s（可配 30–900s）；
 *   - 主机指纹 **TOFU**：首次连接**不静默接受** —— 抛出 `host-key-unknown` 并把指纹带回渲染层，
 *     用户确认后带 `acceptFingerprint` 重连（主进程把用户确认的指纹与本次握手实际拿到的
 *     指纹做字符串相等比对，避免「显示的指纹」与「真正连上的指纹」不一致）；指纹变化时
 *     手动连接同样要确认，自动重连（`autoRotateHostKey`）只告警并把新指纹写回
 *     —— **且只对 `role === 'target'` 生效，跳板机指纹变化永不自动轮换**；
 *   - **重连策略**：激活/重载不自动重连；只有「已连接过又意外断开」才由 RecoverySupervisor
 *     退避重连（见 recovery.ts 与本文件的 onClose 监听）；
 *   - SFTP 子系统**缓存复用**（`entry.sftp`），不再每次新建。
 *
 * 本模块**不 import electron**：hostKeys 存储与日志由调用方注入，便于纯 Node 单测。
 */
import { readFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname as dirnamePath, join as joinPath } from 'node:path'
import { remotePoolKey } from '../../shared/remoteProject'
import type {
  RemoteAuthHop,
  RemoteConnectFailureCode,
  RemoteConnectOptions,
  RemoteConnectResult,
  RemoteConnectionStatus,
  RemoteJumpHop,
  RemoteProjectBinding
} from '../../shared/remoteProject'
import type { SftpLike, SshChannelLike, SshClientCtor, SshClientLike } from './sshTypes'
import { configureSSH } from './sshConfig'
import { RecoverySupervisor, permanentError, type RecoveryState } from './recovery'
import { DenyAuthBridge, type AuthBridge } from './authBridge'
import { HopPool, hopPoolKey, hopTransportKey } from './hopPool'

/** 主机指纹存储（`host:port` → `SHA256:...`）。缺省实现由主进程注入 electron-store。 */
export interface HostKeyStore {
  read(host: string): string | undefined
  write(host: string, fingerprint: string): void
}

/** 内存实现（单测 / 无 electron 环境）。 */
export class MemoryHostKeyStore implements HostKeyStore {
  private readonly map = new Map<string, string>()
  read(host: string): string | undefined {
    return this.map.get(host)
  }
  write(host: string, fingerprint: string): void {
    this.map.set(host, fingerprint)
  }
}

export function fingerprintOf(key: Buffer | string): string {
  return (
    'SHA256:' + createHash('sha256').update(key as never).digest('base64').replace(/=+$/, '')
  )
}

/** 远程 exec 的默认超时（毫秒）。 */
export const EXEC_DEFAULT_TIMEOUT_MS = 120_000
/** 远程 exec 的超时硬上限（1 小时，区间校验 1–3600000ms）。 */
export const EXEC_MAX_TIMEOUT_MS = 3_600_000
/** 单次 exec 累计输出硬上限（8 MiB）：超限即截断并关闭通道，避免把内存拉爆。 */
export const EXEC_MAX_BYTES = 8 * 1024 * 1024
/** 单条远程命令的最大长度（含 NUL 检查，防命令注入面）。 */
export const EXEC_MAX_COMMAND_LENGTH = 65_536
/** 发出 INT+close 后等 close 事件的兜底时长：半开连接上事件可能永远不来。 */
const EXEC_CLOSE_GRACE_MS = 5_000

/**
 * 按需自动连接的失败冷却窗口（毫秒）。
 *
 * 同一 poolKey 自动尝试失败后，窗口内**不再自动拨号**（直接返回 `auto-suppressed`），
 * 否则文件树那种 3 秒一轮的轮询会退化成拨号风暴；手动 connect() 成功 / 手动断开都会清零。
 */
export const AUTO_CONNECT_COOLDOWN_MS = 30_000

/** 按需自动连接的失败分类：在连接失败码之上多一个「被预算抑制」。 */
export type RemoteEnsureCode = RemoteConnectFailureCode | 'auto-suppressed'

export interface RemoteEnsureResult {
  ok: boolean
  code?: RemoteEnsureCode
  error?: string
  /** 需要用户确认主机指纹时带回（自动路径**绝不**自己确认，交回上层/界面） */
  hostKey?: RemoteConnectResult['hostKey']
  status: RemoteConnectionStatus
  /** 本次调用是否真的拨了号（false = 复用已有连接 / 被预算抑制） */
  dialed: boolean
}

/**
 * 连接选项的**等价签名**：只有「指纹确认 / 自动轮换 / 是否交互」三项会改变握手语义。
 *
 * 为什么去重要看它：`connect` 的并发去重按 poolKey 合并同一个 Promise，但
 *   - 用户手动带 `acceptFingerprint` 的调用若并入在途的**自动**拨号，会拿到
 *     `host-key-unknown` → 用户得再点一次确认（确认白点了）；
 *   - `RecoverySupervisor` 的 `autoRotateHostKey` 若并入在途的**普通**拨号，会被判
 *     `permanentError` 提前停止重试；
 *   - 带 `AuthBridge` 的**交互式**调用若并入在途的**自动**拨号，用户永远等不到输入框
 *     （反过来自动路径并入交互式拨号则会挂在一个等人工的 Promise 上）。
 * 所以：**同 poolKey 且 options 等价才复用同一个 Promise**，不等价各拨各的。
 */
export function connectOptionsSignature(options: RemoteConnectOptions = {}): string {
  const fingerprint =
    typeof options.acceptFingerprint === 'string' && options.acceptFingerprint
      ? 'fp:' + options.acceptFingerprint
      : '-'
  const rotate = options.autoRotateHostKey === true ? 'rotate' : '-'
  const interactive = options.interactive === true ? 'interactive' : '-'
  return fingerprint + '|' + rotate + '|' + interactive
}

export type RemoteExecStream = 'stdout' | 'stderr'

export interface RemoteExecOptions {
  /** 远程工作目录（绝对路径）：非空时命令会被拼成 `cd -- '<cwd>' && <command>`。 */
  cwd?: string
  /** 超时毫秒数（缺省 120s，上限 1h）。 */
  timeoutMs?: number
  /** 累计输出上限（缺省 8 MiB）。 */
  maxBytes?: number
  /** 额外环境变量（走 ssh2 exec 的 env 请求）。 */
  env?: Record<string, string>
  /** 取消信号：触发时先发 SIGINT 再关通道。 */
  signal?: AbortSignal
  /** 流式回调：stdout / stderr 数据一到就回调（数据已按 maxBytes 截断）。 */
  onData?: (stream: RemoteExecStream, chunk: Buffer) => void
}

export interface RemoteExecResult {
  exitCode: number | null
  signal?: string
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  aborted: boolean
}

export interface RemotePoolOptions {
  /** 注入假 ClientClass 做单测；缺省懒解析 ssh2 的 client.js。 */
  ClientClass?: SshClientCtor
  hostKeys?: HostKeyStore
  /** 连接成功后是否把 Host 段写进 ~/.ssh/config（默认 true）。 */
  writeSshConfig?: boolean
  /** 覆盖 home 目录（单测用）。 */
  home?: string
  log?: (message: string) => void
  /** 恢复调度器参数（单测注入立即执行的 timer）。 */
  supervisor?: { timer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>; clear?: (h: ReturnType<typeof setTimeout>) => void; random?: () => number; maxAttempts?: number }
  /**
   * 机器阶段 deadline（毫秒）：从拨号到握手完成 / 等服务器回应。
   * 缺省 {@link HOP_CONNECT_TIMEOUT_DEFAULT_MS}（30s）。
   */
  hopConnectTimeoutMs?: number
  /**
   * 人类阶段 deadline（毫秒）：等用户确认指纹 / 输入 / 手机推送确认。
   * 缺省 {@link AUTH_DEADLINE_DEFAULT_MS}（300s）；用户设置边界用 {@link clampAuthDeadline} 夹到 30–900s。
   */
  authDeadlineMs?: number
  /** 「静默 N 秒 → 等手机确认」推断态的阀值（毫秒，缺省 3000）。 */
  authSilenceMs?: number
  /** 跳板机常驻池（跨项目共享；缺省内部新建一份）。 */
  hopPool?: HopPool
  /** 跳板机空闲 TTL（毫秒，5–120 分钟，缺省 30 分钟）。 */
  hopIdleTtlMs?: number
  /** 跳板机认证失败后自动路径的冷却窗口（毫秒，缺省 60s）。 */
  hopAuthCooldownMs?: number
}

/** 机器阶段（握手 / 等服务器回应）缺省 deadline。 */
export const HOP_CONNECT_TIMEOUT_DEFAULT_MS = 30_000
/** 人类阶段（等用户操作）缺省 deadline。 */
export const AUTH_DEADLINE_DEFAULT_MS = 300_000
/** 人类阶段 deadline 的可配区间（30–900 秒）。 */
export const AUTH_DEADLINE_MIN_MS = 30_000
export const AUTH_DEADLINE_MAX_MS = 900_000
/** 「发出认证请求后静默 N 秒 → 等手机推送确认」的阀值。 */
export const AUTH_SILENCE_DEFAULT_MS = 3_000

/** 人类阶段 deadline 区间校验（用户设置边界用：夹到 30–900 秒）。 */
export function clampAuthDeadline(value?: number): number {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return AUTH_DEADLINE_DEFAULT_MS
  return Math.min(Math.max(Math.floor(ms), AUTH_DEADLINE_MIN_MS), AUTH_DEADLINE_MAX_MS)
}

/**
 * 连接池内部的 connect 选项：在可跨 IPC 的 `RemoteConnectOptions` 上多一个**主进程专用**的
 * `bridge`（`AuthBridge` **永不跨 IPC**）。
 */
export interface RemotePoolConnectOptions extends RemoteConnectOptions {
  /** 交互式认证桥（缺省 / 非交互路径一律用 `DenyAuthBridge`） */
  bridge?: AuthBridge
}

interface PoolEntry {
  poolKey: string
  connection: RemoteProjectBinding
  client: SshClientLike
  sftp?: SftpLike
  sftpPromise?: Promise<SftpLike>
  since: number
  intentional: boolean
  closeReason?: string
  lastError?: string
  transport: string
  /** 断线恢复是否已被触发（避免一次断开触发多轮） */
  recovering?: boolean
}

export interface RemotePoolCloseEvent {
  poolKey: string
  expected: boolean
  reason: string
}

type TaggedError = Error & {
  code?: string
  /** 需要用户介入、自动重试无用的错误（recovery.isTransientError 会直接判 false） */
  permanent?: boolean
  fingerprint?: string
  previous?: string
  /** 指纹归属（`host-key-*` 错误必带） */
  hopIndex?: number
  role?: RemoteAuthHop['role']
  label?: string
  hostPort?: string
}

const describe = (error: unknown): string =>
  String((error as Error)?.message ?? error ?? '').trim() || '连接失败'

/** 需要用户介入的分类码：这类错误一律打 `permanent = true`（自动重试无用）。 */
const PERMANENT_CODES = new Set([
  'host-key-unknown',
  'host-key-changed',
  'auth-required',
  'auth-cancelled',
  'auth-timeout'
])

/** 给错误打上分类码（保持 message 原样，不把任何敏感信息拼进去）。 */
function tagError(code: string, message: string): TaggedError {
  const error: TaggedError = new Error(message)
  error.code = code
  if (PERMANENT_CODES.has(code)) error.permanent = true
  return error
}

/** 给错误附上「哪一跳」的归属信息（指纹确认文案 / 失败定位都要用）。 */
function attachHopMeta(
  error: TaggedError,
  hop: RemoteAuthHop,
  host: string,
  port: number
): TaggedError {
  error.hopIndex = hop.index
  error.role = hop.role
  if (hop.label) error.label = hop.label
  error.hostPort = `${host}:${port}`
  return error
}

/** 把连接错误归到 `RemoteConnectFailureCode`（新码透传，老口径保持兼容）。 */
function classifyConnectError(error: unknown): RemoteConnectFailureCode {
  const tagged = error as TaggedError
  const known = tagged?.code
  if (
    known === 'host-key-unknown' ||
    known === 'host-key-changed' ||
    known === 'auth-required' ||
    known === 'auth-cancelled' ||
    known === 'auth-timeout'
  ) {
    return known
  }
  const message = describe(error)
  if (
    known === 'auth-failed' ||
    /认证|Permission denied|All configured authentication methods failed/i.test(message)
  ) {
    return 'auth-failed'
  }
  return 'error'
}

/** 正的毫秒数（缺省 / 非法值回退到 fallback）。 */
function resolvePositiveMs(value: unknown, fallback: number): number {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return fallback
  return Math.floor(ms)
}

/** `~/x` → `<home>/x`（私钥路径支持 `~` 展开；非 `~` 开头原样返回）。 */
function expandHomePath(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return joinPath(home, value.slice(2))
  return value
}

/** 拨一跳（跳板机或目标机）的入参。 */
interface DialSpec {
  bridge: AuthBridge
  options: RemotePoolConnectOptions
  info: RemoteAuthHop
  host: string
  port: number
  user: string
  keyPath?: string
  useAgent?: boolean
  /**
   * 上游跳板机（多跳链）；无上游 = 直连本跳。
   *
   * 注意：这里只存「上游是谁」，**不存通道** —— `forwardOut` 通道必须在
   * `dialHopWithRetry` 的每一轮里重新建（真 ssh2 的 `client.destroy()` 会连带销毁本跳的
   * sock，复用已销毁通道会让写入静默丢弃 → 重试形同虚设）。
   */
  upstream?: { key: string; client: SshClientLike }
  poolKey: string
}

/** transport 指纹：只比较真正影响连接的字段，其余（alias/anchor/remotePath）变了不必重连。 */
function transportKey(connection: RemoteProjectBinding): string {
  return JSON.stringify({
    host: connection.host,
    port: connection.port,
    user: connection.user,
    keyPath: connection.keyPath ?? '',
    useJumper: connection.useJumper === true,
    jumperHost: connection.jumperHost ?? '',
    // 跳板机链也算 transport：换跳板机（或改它的端口/用户/密钥/agent 开关）必重连。
    hops: (connection.hops ?? []).map((hop) => ({
      host: hop.host,
      port: hop.port ?? 22,
      user: hop.user ?? '',
      keyPath: hop.keyPath ?? '',
      useAgent: hop.useAgent === true
    }))
  })
}

const callback = <T,>(target: unknown, method: string, ...args: unknown[]): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const fn = (target as Record<string, (...a: unknown[]) => void>)[method]
    if (typeof fn !== 'function') {
      reject(new Error(`远端不支持 ${method}`))
      return
    }
    fn.call(target, ...args, (error: Error | null | undefined, value: T) => {
      if (error) reject(error)
      else resolve(value)
    })
  })

export class RemoteSshPool {
  private readonly ClientClass: SshClientCtor
  private readonly hostKeys: HostKeyStore
  private readonly writeSshConfig: boolean
  private readonly home?: string
  private readonly log: (message: string) => void
  private readonly pool = new Map<string, PoolEntry>()
  /** 最近一次连接用的绑定（断线重连时用它，不把死连接留在 pool 里假装在线）。 */
  private readonly bindings = new Map<string, RemoteProjectBinding>()
  /**
   * 最近一次失败的错误码（`ECONNREFUSED` 等）。
   * `connect()` 返回的是可跨 IPC 的结构化结果，错误码不该进渲染层，但自动重连需要它来
   * 区分「瞬时错误（继续退避重试）」与「需用户介入（立刻停）」—— 所以单独记一份。
   */
  private readonly failureCodes = new Map<string, string | undefined>()
  /**
   * 在途 connect（同一 poolKey 的并发调用共享同一个 Promise，避免双拨/泄漏）。
   *
   * 存着拨号时的**世代**：`disconnect()` 会推进世代，于是旧的 in-flight 条目自动失效，
   * 用户断开后可以立刻重新连接，不会被上一个未落地的 Promise 挡住。
   */
  private readonly connecting = new Map<
    string,
    { promise: Promise<RemoteConnectResult>; generation: number }
  >()

  /** 在途 connect 的索引键：poolKey + 选项签名（见 {@link connectOptionsSignature}）。 */
  private inflightKey(poolKey: string, options: RemoteConnectOptions): string {
    return poolKey + '\u0000' + connectOptionsSignature(options)
  }
  /**
   * 按需自动连接的预算账本（`count` 只做诊断，`lastFailAt` 决定冷却窗口）。
   * 手动 connect() 成功 / 手动断开都会清零。
   */
  private readonly autoAttempts = new Map<string, { count: number; lastFailAt: number; error?: string }>()
  /**
   * 连接世代：`disconnect()` 推进它，用来作废在途 connect —— 用户点了断开之后，
   * 那次还在握手途中的连接绝不允许再进池（否则「断开」形同虚设）。
   */
  private readonly generation = new Map<string, number>()
  private readonly pending = new Set<SshClientLike>()
  private readonly closeListeners = new Set<(event: RemotePoolCloseEvent) => void>()
  private readonly supervisor: RecoverySupervisor
  /** 跳板机常驻池（跨项目共享；连接成功一次，后续开文件树/终端/重连都免认证）。 */
  private readonly hopPool: HopPool
  private readonly hopConnectTimeoutMs: number
  private readonly authDeadlineMs: number
  private readonly authSilenceMs: number
  /** 每个 poolKey 当前挂起中的交互认证状态（`remote:status.authPending`）。 */
  private readonly authPending = new Map<string, 'host-key' | 'prompts' | 'waiting'>()
  /** promptId 生成器的单调序号（**不**包含任何答案信息）。 */
  private promptSeq = 0
  private disposed = false

  constructor(options: RemotePoolOptions = {}) {
    this.ClientClass = options.ClientClass ?? defaultClientClass()
    if (typeof this.ClientClass !== 'function') {
      throw new Error('SSH 客户端必须是有效构造函数')
    }
    this.hostKeys = options.hostKeys ?? new MemoryHostKeyStore()
    this.writeSshConfig = options.writeSshConfig !== false
    this.home = options.home
    this.log = options.log ?? (() => {})
    this.hopConnectTimeoutMs = resolvePositiveMs(
      options.hopConnectTimeoutMs,
      HOP_CONNECT_TIMEOUT_DEFAULT_MS
    )
    this.authDeadlineMs = resolvePositiveMs(options.authDeadlineMs, AUTH_DEADLINE_DEFAULT_MS)
    this.authSilenceMs = resolvePositiveMs(options.authSilenceMs, AUTH_SILENCE_DEFAULT_MS)
    this.hopPool =
      options.hopPool ??
      new HopPool({
        idleTtlMs: options.hopIdleTtlMs,
        authCooldownMs: options.hopAuthCooldownMs,
        log: this.log
      })
    this.supervisor = new RecoverySupervisor({
      reconnect: async (poolKey) => {
        const binding = this.bindings.get(poolKey)
        if (!binding) throw permanentError('连接已不存在，放弃自动重连')
        // 恢复调度器属于**自动路径**：interactive 缺省 false → DenyAuthBridge，绝不弹任何界面。
        const result = await this.connect(binding, { autoRotateHostKey: true })
        if (!result.ok) {
          // 主机指纹未确认 / 认证失败 / 需要交互认证 / 认证被取消或超时 = 需要用户介入，
          // 重试无用（permanentError，绝不自己弹框或重发手机推送）。
          if (
            result.code === 'host-key-unknown' ||
            result.code === 'host-key-changed' ||
            result.code === 'auth-failed' ||
            result.code === 'auth-required' ||
            result.code === 'auth-cancelled' ||
            result.code === 'auth-timeout'
          ) {
            throw permanentError(result.error || '自动重连失败')
          }
          // 其余按瞬时错误交给退避策略：把原始 errno 码带上，否则 ECONNREFUSED 这类
          // 只有码、没有「超时/已断开」字样的错误会被误判成永久失败。
          const error = new Error(result.error || '自动重连失败') as Error & {
            code?: string
            permanent?: boolean
          }
          const code = this.failureCodes.get(poolKey)
          if (code) error.code = code
          else error.permanent = false
          throw error
        }
        return result.status
      },
      timer: options.supervisor?.timer,
      clear: options.supervisor?.clear,
      random: options.supervisor?.random,
      maxAttempts: options.supervisor?.maxAttempts,
      log: this.log
    })
  }

  /* ------------------------------ 连接生命周期 ------------------------------ */

  /**
   * 建立（或复用）一条到 `binding.host:port` 的 SSH 连接。
   *
   * 返回结构化结果而不是抛错：主机指纹未确认/变化时需要把指纹交回渲染层，
   * 让用户确认后带 `acceptFingerprint` 重连。
   *
   * **并发去重**：同一 poolKey 的并发调用共享同一个 Promise（同一次握手）。没有去重时
   * 两个并发 connect 会双拨，后完成的覆盖 `pool.set`，先完成的 client 既不进池也不
   * destroy —— 连接泄漏，它的 close 监听还会触发一轮无意义的 recover。
   */
  async connect(
    binding: RemoteProjectBinding,
    options: RemotePoolConnectOptions = {}
  ): Promise<RemoteConnectResult> {
    // 老结构（无 poolKey）也走得通：缺就按 host:port:user:remotePath 现算。
    const poolKey = String(binding.poolKey ?? '') || remotePoolKey(binding)
    const generation = this.generationOf(poolKey)
    const key = this.inflightKey(poolKey, options)
    const inflight = this.connecting.get(key)
    if (inflight && inflight.generation === generation) return inflight.promise
    const entry = { promise: this.doConnect(binding, options, poolKey, generation), generation }
    this.connecting.set(key, entry)
    try {
      return await entry.promise
    } finally {
      if (this.connecting.get(key) === entry) this.connecting.delete(key)
    }
  }

  /**
   * 按需自动连接（终端 / 文件树 / Agent 远程执行等入口在「真正动手」前调用）。
   *
   * 四条约束：
   *   1. **已连接就直接返回**：不拨号、不重连；
   *   2. **有预算**：同一 poolKey 只自动尝试一次，失败后进入冷却窗口
   *      （{@link AUTO_CONNECT_COOLDOWN_MS}），窗口内不再自动拨号，直接返回 `auto-suppressed`；
   *      手动 connect() 成功或手动断开清零；
   *   3. **绝不绕过主机指纹确认**：这里只调 `connect(binding, {})` —— 既不传 `acceptFingerprint`
   *      也不传 `autoRotateHostKey`。首次指纹必须由用户手动确认；`autoRotateHostKey` 只保留在
   *      「已连过又断线」的 RecoverySupervisor 路径里；
   *   4. **绝不交互**：`interactive` 缺省就是 `false`，连接池内部一律用 `DenyAuthBridge` ——
   *      任一跳需要人工输入/指纹确认，立即返回 `auth-required`（文案以「需要交互认证」开头），
   *      不弹框、不发任何事件、不自动重试。
   */
  async ensureConnected(
    binding: RemoteProjectBinding,
    options: { cooldownMs?: number } = {}
  ): Promise<RemoteEnsureResult> {
    const poolKey = String(binding.poolKey ?? '') || remotePoolKey(binding)
    if (this.disposed) {
      return {
        ok: false,
        code: 'error',
        error: '远程项目模块已卸载',
        status: this.statusOf(poolKey, binding),
        dialed: false
      }
    }
    if (this.pool.has(poolKey)) {
      return { ok: true, status: this.statusOf(poolKey, binding), dialed: false }
    }
    const cooldownMs = options.cooldownMs ?? AUTO_CONNECT_COOLDOWN_MS
    const record = this.autoAttempts.get(poolKey)
    if (record && Date.now() - record.lastFailAt < cooldownMs) {
      return {
        ok: false,
        code: 'auto-suppressed',
        error: record.error ?? '自动连接失败后冷却中，请稍后重试或手动连接',
        status: this.statusOf(poolKey, binding),
        dialed: false
      }
    }
    // TOFU 红线：只走「不带任何指纹选项」的普通连接。
    const result = await this.connect(binding, {})
    if (result.ok) {
      this.autoAttempts.delete(poolKey)
      return { ok: true, status: result.status, dialed: true }
    }
    this.autoAttempts.set(poolKey, {
      count: (record?.count ?? 0) + 1,
      lastFailAt: Date.now(),
      ...(result.error ? { error: result.error } : {})
    })
    return {
      ok: false,
      ...(result.code ? { code: result.code } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.hostKey ? { hostKey: result.hostKey } : {}),
      status: result.status,
      dialed: true
    }
  }

  private generationOf(poolKey: string): number {
    return this.generation.get(poolKey) ?? 0
  }

  private async doConnect(
    binding: RemoteProjectBinding,
    options: RemoteConnectOptions,
    poolKey: string,
    generation: number
  ): Promise<RemoteConnectResult> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'error',
        error: '远程项目模块已卸载',
        status: this.statusOf(poolKey, binding)
      }
    }
    const transport = transportKey(binding)
    const previous = this.pool.get(poolKey)
    if (previous && previous.transport === transport) {
      // transport 没变：直接复用，只更新绑定的其余字段（remotePath/alias 等）。
      previous.connection = binding
      this.bindings.set(poolKey, binding)
      if (options.autoRotateHostKey !== true) this.supervisor.clear(poolKey)
      return { ok: true, status: this.statusOf(poolKey, binding) }
    }
    // disconnect 会把绑定一并清掉，所以先断开再登记新绑定。
    // 这里用 dropEntry（**不推进世代**）：这次断开是本次拨号自己发起的，
    // 推进世代会把本次拨号当成「被用户取消」。
    if (previous) {
      this.dropEntry(poolKey, { expected: true, reason: '连接参数已变更，重新连接' })
    }
    this.bindings.set(poolKey, binding)

    // 交互式认证桥：**自动路径一律 DenyAuthBridge**（绝不交互、绝不弹界面、不发事件）。
    const bridge = this.resolveBridge(options, poolKey)
    const hops = binding.hops ?? []
    const total = hops.length + 1
    const targetPort = binding.port || 22
    const targetInfo: RemoteAuthHop = {
      index: hops.length,
      total,
      role: 'target',
      label: binding.host,
      host: binding.host,
      port: targetPort,
      user: binding.user
    }
    // 跳板机没写 user 时退回本机登录名（与本地 ssh 一致）。
    const fallbackUser = process.env.USER || process.env.USERNAME || ''
    let currentHop: RemoteAuthHop = targetInfo
    let upstream: { key: string; client: SshClientLike } | undefined
    let live: SshClientLike | undefined

    bridge.notifyProgress({ kind: 'chain-start', cancellable: true })
    try {
      // ---- 跳板机逐跳：命中 hopPool 且 transport 一致 → 零认证跳过 ----
      for (let i = 0; i < hops.length; i++) {
        const hop = hops[i]
        const info: RemoteAuthHop = {
          index: i,
          total,
          role: 'jump',
          label: hop.label || hop.host,
          host: hop.host,
          port: hop.port || 22,
          user: hop.user || fallbackUser
        }
        currentHop = info
        const hopKey = hopPoolKey(hop, fallbackUser)
        const hopTransport = hopTransportKey(hop)
        const reused = this.hopPool.acquire(hopKey, hopTransport)
        if (reused) {
          // 跳板机已在 hopPool 里且 transport 一致：**零认证**直接复用。
          bridge.notifyProgress({ kind: 'hop-up', hop: info })
          upstream = { key: hopKey, client: reused.client }
          continue
        }
        if (!bridge.interactive && this.hopPool.isCoolingDown(hopKey)) {
          // 冷却窗口内自动路径**零拨号**直接返回：否则 10 项目 × 3 秒轮询 = 手机推送风暴。
          throw attachHopMeta(
            tagError(
              'auth-required',
              '需要交互认证：跳板机「' + info.label + '」认证失败后冷却中，请稍后手动连接'
            ),
            info,
            info.host,
            info.port
          )
        }
        bridge.notifyProgress({ kind: 'hop-start', hop: info, cancellable: true })
        const client = await this.ensureHopClient({
          bridge,
          options,
          info,
          hop,
          hopKey,
          hopTransport,
          upstream,
          upstreamKey: upstream?.key,
          poolKey
        })
        upstream = { key: hopKey, client }
        bridge.notifyProgress({ kind: 'hop-up', hop: info })
      }

      // ---- 目标机 ----
      bridge.notifyProgress({ kind: 'hop-start', hop: targetInfo, cancellable: true })
      live = await this.dialHopWithRetry({
        bridge,
        options,
        info: targetInfo,
        host: binding.host,
        port: targetPort,
        user: binding.user,
        ...(binding.keyPath ? { keyPath: binding.keyPath } : {}),
        ...(upstream ? { upstream } : {}),
        poolKey
      })
      // 目标机挂到最后一跳的下游：上游一断级联 destroy（不留半开连接）。
      if (upstream) this.hopPool.addDownstream(upstream.key, live)
      bridge.notifyProgress({ kind: 'hop-up', hop: targetInfo })

      // 世代已推进（或模块已卸载）= 拨号期间用户点了断开：新连接绝不能再进池。
      if (this.disposed || this.generationOf(poolKey) !== generation) {
        this.pending.delete(live)
        try {
          live.destroy()
        } catch {
          /* 已销毁 */
        }
        return {
          ok: false,
          code: 'error',
          error: '连接已被取消（已断开）',
          status: this.statusOf(poolKey, binding)
        }
      }
      // 并发且选项不等价的另一次拨号可能已经先落地（各拨各的）：先把它按预期断开，
      // 否则后完成的覆盖 `pool.set`，先完成的那条 client 既不进池也不 destroy → 泄漏。
      const landed = this.pool.get(poolKey)
      if (landed) this.dropEntry(poolKey, { expected: true, reason: '被更新的连接取代' })
      const entry: PoolEntry = {
        poolKey,
        connection: binding,
        client: live,
        since: Date.now(),
        intentional: false,
        transport
      }
      this.pool.set(poolKey, entry)
      this.attachLifecycle(entry)
      // 顺手把 Host 段写进 ~/.ssh/config，本地 `ssh <alias>` 也能直接排障。
      if (this.writeSshConfig) {
        void this.writeConfig(binding, await this.configKeyPath(binding.keyPath))
      }
      this.failureCodes.delete(poolKey)
      // 手动连接成功：清零按需自动连接的失败预算（下次自动路径可以立刻再试）。
      this.autoAttempts.delete(poolKey)
      if (options.autoRotateHostKey !== true) this.supervisor.clear(poolKey)
      return { ok: true, status: this.statusOf(poolKey, binding) }
    } catch (error) {
      if (live && !this.pool.has(poolKey)) {
        this.pending.delete(live)
        try {
          live.destroy()
        } catch {
          /* 已销毁 */
        }
      }
      const tagged = error as TaggedError
      const code = classifyConnectError(error)
      // 跳板机认证类失败 → 置 hop 级冷却（自动路径窗口内零拨号）。
      if (currentHop.role === 'jump' && (code === 'auth-failed' || code === 'auth-required')) {
        this.hopPool.markAuthFailure(hopPoolKey(currentHop, fallbackUser))
      }
      bridge.notifyProgress({
        kind: code === 'auth-cancelled' ? 'chain-cancelled' : 'chain-failed',
        hop: currentHop,
        failedAt: { hopIndex: currentHop.index, role: currentHop.role },
        hint: describe(error)
      })
      const status = this.statusOf(poolKey, binding)
      status.lastError = describe(error)
      const errno = (error as NodeJS.ErrnoException)?.code
      this.failureCodes.set(poolKey, typeof errno === 'string' ? errno : undefined)
      return {
        ok: false,
        code,
        error: describe(error),
        status,
        ...(tagged?.fingerprint
          ? {
              hostKey: {
                host: tagged.hostPort ?? `${binding.host}:${targetPort}`,
                fingerprint: tagged.fingerprint,
                ...(tagged.previous ? { previous: tagged.previous } : {}),
                ...(typeof tagged.hopIndex === 'number' ? { hopIndex: tagged.hopIndex } : {}),
                ...(tagged.role ? { role: tagged.role } : {}),
                ...(tagged.label ? { label: tagged.label } : {})
              }
            }
          : {})
      }
    } finally {
      // 无论成败，本 poolKey 的挂起态都结束了（面板不会再显示「等待输入」）。
      this.authPending.delete(poolKey)
    }
  }

  /* ------------------------- 交互式认证 / 多跳建链 ------------------------- */

  /** 交互式开关 + 主进程注入的 bridge → 真正的桥（缺省一律 DenyAuthBridge）。 */
  private resolveBridge(options: RemotePoolConnectOptions, poolKey: string): AuthBridge {
    if (options.interactive === true && options.bridge) return options.bridge
    return new DenyAuthBridge(poolKey)
  }

  /**
   * 经上游跳板机开一条转发通道（多跳链的 `sock`）。
   *
   * 通道必须登记到上游条目上：上游断时一并关掉，不留半开通道；
   * 失败/重试时由 {@link releaseChannel} 主动摘除并销毁。
   */
  private async forwardOutChannel(
    upstream: { key: string; client: SshClientLike },
    host: string,
    port: number
  ): Promise<SshChannelLike> {
    const fn = upstream.client.forwardOut
    if (typeof fn !== 'function') {
      throw tagError('error', '当前 SSH 客户端不支持端口转发，无法经跳板机连接')
    }
    const channel = await new Promise<SshChannelLike>((resolve, reject) => {
      fn.call(upstream.client, '127.0.0.1', 0, host, port, (error, ch) => {
        if (error) reject(error)
        else resolve(ch)
      })
    })
    this.hopPool.addChannel(upstream.key, channel)
    return channel
  }

  /**
   * 回收一条本轮建立但没用上的转发通道（失败 / 重试 / 取消时都要调）。
   *
   * 不回收的后果：通道只增不减地挂在 hopPool 里，直到上游断开才被级联拆除。
   */
  private releaseChannel(
    hopKey: string | undefined,
    channel: SshChannelLike | undefined
  ): void {
    if (!channel) return
    if (hopKey) this.hopPool.removeChannel(hopKey, channel)
    try {
      if (typeof channel.destroy === 'function') channel.destroy()
      else if (typeof channel.close === 'function') channel.close()
      else channel.end?.()
    } catch {
      /* 已关闭 */
    }
  }

  /**
   * 拨一跳跳板机（带在途合并与冷却标记），成功后登记进 hopPool。
   *
   * 在途合并只看「同一个 hopKey + 同样的 interactive + 同样的上游」：
   * 自动路径绝不并入一个正在等人工的拨号（否则会挂在一个等人类的 Promise 上）。
   */
  private async ensureHopClient(input: {
    bridge: AuthBridge
    options: RemotePoolConnectOptions
    info: RemoteAuthHop
    hop: RemoteJumpHop
    hopKey: string
    hopTransport: string
    /** 上游跳板机（通道由 `dialHopWithRetry` 每轮现建，不在外面预算） */
    upstream: { key: string; client: SshClientLike } | undefined
    upstreamKey: string | undefined
    poolKey: string
  }): Promise<SshClientLike> {
    const inflight = this.hopPool.inflight(input.hopKey)
    if (
      inflight &&
      inflight.interactive === input.bridge.interactive &&
      inflight.upstreamKey === input.upstreamKey
    ) {
      return inflight.promise
    }
    const promise = this.dialHopWithRetry({
      bridge: input.bridge,
      options: input.options,
      info: input.info,
      host: input.hop.host,
      port: input.hop.port || 22,
      user: input.info.user,
      ...(input.hop.keyPath ? { keyPath: input.hop.keyPath } : {}),
      ...(input.hop.useAgent === true ? { useAgent: true } : {}),
      ...(input.upstream ? { upstream: input.upstream } : {}),
      poolKey: input.poolKey
    }).then(
      (client) => {
        this.hopPool.register(input.hopKey, input.hopTransport, client)
        this.hopPool.clearCooldown(input.hopKey)
        return client
      },
      (error) => {
        const code = (error as TaggedError)?.code
        if (code === 'auth-failed' || code === 'auth-required') {
          this.hopPool.markAuthFailure(input.hopKey)
        }
        throw error
      }
    )
    this.hopPool.trackInflight(input.hopKey, {
      promise,
      interactive: input.bridge.interactive,
      ...(input.upstreamKey ? { upstreamKey: input.upstreamKey } : {})
    })
    return promise
  }

  /**
   * 拨一跳，认证失败允许重试（最多 3 次，第 4 次终止并置 hop 级冷却）。
   *
   * 只有交互式路径才重试（自动路径重试毫无意义且会造成拨号风暴）；
   * 取消（`auth-cancelled`）/ 需人工（`auth-required`）/ 超时（`auth-timeout`）**一律不重试**。
   *
   * **每一轮重试都在循环体里重新 `forwardOut`**：真 ssh2 的 `Client.destroy()` 会销毁本跳的
   * `config.sock`（`forwardOut` 返回的 ClientChannel 就是可写 Duplex），而 ssh2 的写入路径有
   * `if (isWritable(sock))` 守卫 —— 复用已销毁通道会静默丢写入，既不报错也不前进，
   * 最后拖成 30s 握手超时，把真正的「认证失败」覆盖掉。
   */
  private async dialHopWithRetry(spec: DialSpec): Promise<SshClientLike> {
    let attempt = 0
    for (;;) {
      // 本轮专用的转发通道（无上游 = 直连，不建通道）。
      let sock: SshChannelLike | undefined
      if (spec.upstream) {
        try {
          sock = await this.forwardOutChannel(spec.upstream, spec.host, spec.port)
        } catch (error) {
          // forwardOut 本身失败（前置校验 / 上游拒绝）：没有通道需要回收，直接上抛。
          throw error
        }
      }
      try {
        return await this.dialHopOnce(spec, sock)
      } catch (error) {
        // 本轮通道随连接一起销毁并摘除（失败 / 取消 / 超时 / 重试都走这里）。
        this.releaseChannel(spec.upstream?.key, sock)
        // 分类落到 `error.code` 上：否则「All configured authentication methods failed」
        // 这种纯英文错误在重试判断里没有 code，会退化成不重试。
        const tagged = error as TaggedError
        if (tagged && typeof tagged === 'object' && !tagged.code) {
          tagged.code = classifyConnectError(error)
        }
        if (
          tagged?.code === 'auth-failed' &&
          spec.bridge.interactive &&
          attempt < 3 &&
          !spec.bridge.signal.aborted
        ) {
          attempt++
          continue
        }
        throw error
      }
    }
  }

  /**
   * 拨一跳（跳板机或目标机）并等它 ready。
   *
   * 两级 deadline（`readyTimeout: 0` 关掉 ssh2 自带总超时）：
   *   - 机器阶段：握手 + 等服务器回应，缺省 30s；
   *   - 人类阶段：等用户确认指纹 / 输入 / 手机推送确认，缺省 300s。
   * 所有 timer 都 `unref()` 且在 settle 时清理。
   */
  private async dialHopOnce(spec: DialSpec, sock?: SshChannelLike): Promise<SshClientLike> {
    const { bridge } = spec
    // M5/M6 变异锚点里的 `options.xxx` 字面量必须保持原样：这里直接别名到 spec.options。
    const options = spec.options
    const hostPort = `${spec.host}:${spec.port}`
    const privateKey = await this.readOptionalKey(spec.keyPath)
    const client = new this.ClientClass()
    this.pending.add(client)
    try {
      const opened = new Promise<SshClientLike>((resolve, reject) => {
        let settled = false
        let machineTimer: ReturnType<typeof setTimeout> | undefined
        let humanTimer: ReturnType<typeof setTimeout> | undefined
        let silenceTimer: ReturnType<typeof setTimeout> | undefined
        let promptRound = 0
        let waitingNotified = false
        let sawPrompt = false
        let pendingHostKeyError: TaggedError | null = null
        let verificationError: TaggedError | null = null

        const clearTimers = (): void => {
          if (machineTimer) clearTimeout(machineTimer)
          if (humanTimer) clearTimeout(humanTimer)
          if (silenceTimer) clearTimeout(silenceTimer)
          machineTimer = undefined
          humanTimer = undefined
          silenceTimer = undefined
        }
        /**
         * 落定本次拨号。`destroy=false` 用于「先落定再 respond/destroy」：
         * ssh2 的 `finish()`（以及假 client）可能在同一次调用里同步触发 ready/error，
         * 不先落定就会被它抢先（自动路径会把 auth-required 误判成连接成功）。
         */
        const settle = (error?: unknown, destroy = true): void => {
          if (settled) return
          settled = true
          clearTimers()
          this.pending.delete(client)
          bridge.signal.removeEventListener('abort', onAbort)
          if (error) {
            if (destroy) {
              try {
                client.destroy()
              } catch {
                /* 已销毁 */
              }
            }
            reject(error as Error)
          } else {
            resolve(client)
          }
        }
        /** 失败：先落定再 destroy（destroy 会同步/异步触发 close，不能让它抢先）。 */
        const abortWith = (error: unknown): void => settle(error)

        const onAbort = (): void => {
          abortWith(tagError('auth-cancelled', '认证已取消'))
        }

        const armMachineTimer = (): void => {
          if (settled) return
          if (machineTimer) clearTimeout(machineTimer)
          if (humanTimer) return
          machineTimer = setTimeout(() => {
            abortWith(
              tagError(
                'error',
                `连接超时（${Math.round(this.hopConnectTimeoutMs / 1000)} 秒内未完成握手）`
              )
            )
          }, this.hopConnectTimeoutMs)
          ;(machineTimer as { unref?: () => void })?.unref?.()
        }
        /** 进入人类阶段：停掉机器阶段 timer，改成 300s（可配 30–900s）的人类阶段 deadline。 */
        const enterHumanPhase = (): void => {
          if (settled) return
          if (machineTimer) {
            clearTimeout(machineTimer)
            machineTimer = undefined
          }
          if (humanTimer) return
          humanTimer = setTimeout(() => {
            abortWith(tagError('auth-timeout', '认证超时（等待用户确认/输入超时）'))
          }, this.authDeadlineMs)
          ;(humanTimer as { unref?: () => void })?.unref?.()
        }
        /** 回到机器阶段：等服务器回应。 */
        const backToMachinePhase = (): void => {
          if (settled) return
          if (humanTimer) {
            clearTimeout(humanTimer)
            humanTimer = undefined
          }
          armMachineTimer()
        }

        if (bridge.signal.aborted) {
          settle(tagError('auth-cancelled', '认证已取消'))
          return
        }
        bridge.signal.addEventListener('abort', onAbort, { once: true })

        client.on('error', (error: unknown) => {
          settle((verificationError ?? pendingHostKeyError ?? error) as Error)
        })
        client.once('close', () => {
          settle(
            (verificationError ?? pendingHostKeyError ?? new Error('SSH 连接已关闭')) as Error
          )
        })

        // 指纹校验（TOFU）。M5/M6 变异锚点：下面两段文本是变异测试的固定替换目标，不要改写。
        const verify = (key: unknown, done: (ok: boolean) => void): void => {
          try {
            const fp = fingerprintOf(key as Buffer)
            const stored = this.hostKeys.read(hostPort)
            if (stored && stored !== fp) {
              // 跳板机指纹变化**永不**自动轮换（`autoRotateHostKey` 只对 role==='target' 生效）。
              if (spec.info.role !== 'target' && options.autoRotateHostKey === true) {
                const err = attachHopMeta(
                  tagError(
                    'host-key-changed',
                    'SSH 主机指纹发生变化：' + hostPort + '。为防止中间人攻击，已拒绝连接，请核实后重新确认。'
                  ),
                  spec.info,
                  spec.host,
                  spec.port
                )
                err.fingerprint = fp
                err.previous = stored
                pendingHostKeyError = err
                done(false)
                return
              }
              if (options.autoRotateHostKey === true) {
                this.log(
                  '[remote-project] SSH 主机指纹已更新（容器可能被重建）：' + hostPort + ' ' + stored + ' → ' + fp
                )
                this.hostKeys.write(hostPort, fp)
                done(true)
                return
              }
              if (options.acceptFingerprint === fp) {
                this.hostKeys.write(hostPort, fp)
                done(true)
                return
              }
              if (bridge.interactive) {
                confirmHostKey(spec, fp, stored, done, () => settled)
                return
              }
              const err = attachHopMeta(
                tagError(
                  'host-key-changed',
                  'SSH 主机指纹发生变化：' + hostPort + '。为防止中间人攻击，已拒绝连接，请核实后重新确认。'
                ),
                spec.info,
                spec.host,
                spec.port
              )
              err.fingerprint = fp
              err.previous = stored
              pendingHostKeyError = err
              done(false)
              return
            }
            if (!stored) {
              // 首次连接：绝不静默接受，把指纹交回渲染层让用户确认。
              if (options.acceptFingerprint === fp) {
                this.hostKeys.write(hostPort, fp)
                done(true)
                return
              }
              if (bridge.interactive) {
                confirmHostKey(spec, fp, undefined, done, () => settled)
                return
              }
              const err = attachHopMeta(
                tagError('host-key-unknown', '首次连接须确认 SSH 主机指纹：' + hostPort),
                spec.info,
                spec.host,
                spec.port
              )
              err.fingerprint = fp
              pendingHostKeyError = err
              done(false)
              return
            }
            done(true)
          } catch (error) {
            verificationError = error as TaggedError
            done(false)
          }
        }

        // 认证顺序显式定序：agent → publickey → keyboard-interactive（'none' 探针在最前，
        // 与 ssh2 缺省一致，兼容「无需认证」的服务器）。
        const authOrder: string[] = ['none']
        if (spec.useAgent === true || (!privateKey && process.env.SSH_AUTH_SOCK)) {
          if (process.env.SSH_AUTH_SOCK) authOrder.push('agent')
        }
        if (privateKey) authOrder.push('publickey')
        authOrder.push('keyboard-interactive')
        const authHandler = (
          methodsLeft: unknown,
          _partialSuccess: unknown,
          next: (method: unknown) => void
        ): void => {
          const left = Array.isArray(methodsLeft) ? (methodsLeft as string[]) : null
          for (const method of authOrder) {
            if (left && !left.includes(method)) continue
            next(method)
            return
          }
          next(false)
        }

        /** 把指纹交给界面确认（带归属：这是跳板机 A 的指纹，不是目标机 B 的）。 */
        const confirmHostKey = (
          dialSpec: DialSpec,
          fingerprint: string,
          previous: string | undefined,
          done: (ok: boolean) => void,
          isSettled: () => boolean
        ): void => {
          enterHumanPhase()
          this.authPending.set(dialSpec.poolKey, 'host-key')
          const promptId = this.nextPromptId(dialSpec.info)
          void bridge
            .askHostKey({
              hop: dialSpec.info,
              promptId,
              fingerprint,
              ...(previous ? { previous } : {}),
              deadlineMs: this.authDeadlineMs
            })
            .then(
              (ok) => {
                this.authPending.delete(dialSpec.poolKey)
                if (isSettled()) {
                  done(false)
                  return
                }
                if (ok) {
                  this.hostKeys.write(hostPort, fingerprint)
                  backToMachinePhase()
                  done(true)
                  return
                }
                const err = attachHopMeta(
                  tagError('auth-cancelled', '已取消指纹确认：' + hostPort),
                  dialSpec.info,
                  dialSpec.host,
                  dialSpec.port
                )
                err.fingerprint = fingerprint
                if (previous) err.previous = previous
                pendingHostKeyError = err
                done(false)
              },
              (error) => {
                this.authPending.delete(dialSpec.poolKey)
                pendingHostKeyError = tagError('error', describe(error))
                done(false)
              }
            )
        }

        const config: Record<string, unknown> = {
          host: spec.host,
          port: spec.port,
          username: spec.user,
          hostVerifier: verify,
          authHandler,
          // 关闭 ssh2 自带总超时：它会把「等用户输入 / 等手机确认」直接判成握手超时。
          readyTimeout: 0,
          keepaliveInterval: 15000,
          keepaliveCountMax: 3,
          tryKeyboard: true
        }
        if (privateKey) config.privateKey = privateKey
        // 没给私钥路径时退到 ssh-agent（“缺省走 ssh agent” 的那一半；~/.ssh/config 的
        // Host 段由我们写好后，本地 ssh 命令也能直接用）。显式 useAgent 时两者都给。
        if (spec.useAgent === true || !privateKey) {
          if (process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK
        }
        // 多跳：本轮现建的 forwardOut 通道直接当本跳的 sock（ssh2 只检查 sock.connecting 是布尔）。
        if (sock) config.sock = sock

        // 必须**始终**挂 keyboard-interactive listener：否则 ssh2 只 emit 不消费，会挂到超时。
        // 0-prompt 的 USERAUTH_INFO_REQUEST 由 ssh2 自动应答（这里再兜一个空数组兼容假 client）。
        const onKeyboardInteractive = (
          _name: unknown,
          _instructions: unknown,
          _lang: unknown,
          prompts: unknown,
          respond: (answers: string[]) => void
        ): void => {
          /** respond 包一层：连接已销毁时 ssh2 可能抛错，但**必须**最终调用 finish。 */
          const safeRespond = (answers: string[]): void => {
            try {
              respond(answers)
            } catch {
              /* 连接已销毁：服务端自然快速失败 */
            }
          }
          const list = (Array.isArray(prompts) ? prompts : []) as Array<{
            prompt?: unknown
            echo?: unknown
          }>
          if (list.length === 0) {
            safeRespond([])
            return
          }
          sawPrompt = true
          const items = list.map((p) => ({
            text: String(p?.prompt ?? ''),
            echo: p?.echo !== false
          }))
          if (!bridge.interactive) {
            // 自动路径：绝不交互。**先落定** auth-required，再回空数组让服务端快速失败
            // （listener 所有分支最终都必须 respond，否则真 ssh2 会挂到超时）。
            settle(
              attachHopMeta(
                tagError(
                  'auth-required',
                  '需要交互认证：「' + (spec.info.label || spec.info.host) + '」要求键盘交互输入'
                ),
                spec.info,
                spec.host,
                spec.port
              ),
              false
            )
            safeRespond([])
            try {
              client.destroy()
            } catch {
              /* 已销毁 */
            }
            return
          }          const promptId = this.nextPromptId(spec.info)
          promptRound += 1
          enterHumanPhase()
          this.authPending.set(spec.poolKey, 'prompts')
          void bridge
            .askPrompts({
              hop: spec.info,
              promptId,
              prompts: items,
              round: promptRound,
              deadlineMs: this.authDeadlineMs
            })
            .then(
              (answers) => {
                this.authPending.delete(spec.poolKey)
                if (settled) {
                  if (answers) answers.fill('')
                  safeRespond([])
                  return
                }
                if (!answers) {
                  // 用户取消：先落定 auth-cancelled（**不自动重试**），再回空应答并销毁连接。
                  settle(tagError('auth-cancelled', '已取消认证'), false)
                  safeRespond([])
                  try {
                    client.destroy()
                  } catch {
                    /* 已销毁 */
                  }
                  return
                }
                // 凭据安全：答案只在局部变量里直接交 `respond`（ssh2 的 finish），
                // 不落盘 / 不进日志 / 不进 binding / 不进 lastError；交完立即清空引用。
                const copy = answers.map((value) => String(value ?? ''))
                safeRespond(copy)
                copy.fill('')
                answers.fill('')
                backToMachinePhase()
              },
              (error) => {
                this.authPending.delete(spec.poolKey)
                safeRespond([])
                abortWith(tagError('error', describe(error)))
              }
            )
        }
        client.on(
          'keyboard-interactive',
          onKeyboardInteractive as unknown as (...args: unknown[]) => void
        )

        // 「等手机推送确认」推断态：banner 文案优先；无 banner 时静默 N 秒（缺省 3s）兜底。
        // **不阻塞连接**、绝不因启发式中止连接。
        client.on('handshake', () => {
          if (!bridge.interactive || settled) return
          if (silenceTimer) clearTimeout(silenceTimer)
          silenceTimer = setTimeout(() => {
            if (settled || sawPrompt || waitingNotified) return
            waitingNotified = true
            enterHumanPhase()
            this.authPending.set(spec.poolKey, 'waiting')
            bridge.notifyWaiting({
              hop: spec.info,
              hint: '正在等待认证（可能是手机推送确认）…',
              deadlineMs: this.authDeadlineMs,
              cancellable: true
            })
          }, this.authSilenceMs)
          ;(silenceTimer as { unref?: () => void })?.unref?.()
        })
        client.on('banner', (message: unknown) => {
          if (!bridge.interactive || settled) return
          const hint = String(message ?? '').trim()
          waitingNotified = true
          if (silenceTimer) clearTimeout(silenceTimer)
          enterHumanPhase()
          this.authPending.set(spec.poolKey, 'waiting')
          bridge.notifyWaiting({
            hop: spec.info,
            ...(hint ? { hint } : {}),
            deadlineMs: this.authDeadlineMs,
            cancellable: true
          })
        })

        client.once('ready', () => {
          this.authPending.delete(spec.poolKey)
          settle()
        })

        armMachineTimer()
        client.connect(config)
      })
      return await opened
    } catch (error) {
      this.pending.delete(client)
      try {
        client.destroy()
      } catch {
        /* 已销毁 */
      }
      throw error
    }
  }

  /** promptId 一次性标识（**不含任何答案信息**）。 */
  private nextPromptId(hop: RemoteAuthHop): string {
    this.promptSeq += 1
    return `${hop.index}-${hop.role}-${this.promptSeq}-${randomBytes(4).toString('hex')}`
  }

  private async writeConfig(binding: RemoteProjectBinding, keyPath: string): Promise<void> {
    try {
      await configureSSH(
        {
          alias: binding.alias,
          host: binding.host,
          port: binding.port || 22,
          user: binding.user,
          // 有跳板机时把 ProxyJump 也写进去（本地 `ssh <alias>` 同样能排障）。
          ...(binding.hops && binding.hops.length ? { hops: binding.hops } : {})
        },
        keyPath,
        this.home
      )
    } catch (error) {
      // ~/.ssh/config 写失败不该影响连接本身，只记日志。
      this.log('[remote-project] 写入 ~/.ssh/config 失败：' + describe(error))
    }
  }

  private attachLifecycle(entry: PoolEntry): void {
    const key = entry.poolKey
    entry.client.on('close', () => {
      if (this.pool.get(key) === entry) this.pool.delete(key)
      this.endSftp(entry)
      const expected = entry.intentional
      const reason = entry.closeReason ?? 'SSH 连接已断开'
      for (const listener of this.closeListeners) {
        try {
          listener({ poolKey: key, expected, reason })
        } catch (error) {
          this.log('[remote-project] close 监听器抛错：' + describe(error))
        }
      }
      // 只有「已连接过又意外断开」才进退避重连；用户主动断开/模块卸载绝不重连。
      if (!expected && !this.disposed) void this.recover(entry)
    })
    entry.client.on('error', (error: unknown) => {
      entry.closeReason = describe(error)
    })
  }

  private async recover(entry: PoolEntry): Promise<void> {
    if (entry.recovering) return
    entry.recovering = true
    try {
      await this.supervisor.run(entry.poolKey, { reason: entry.closeReason ?? 'SSH 连接已断开' })
    } catch (error) {
      this.log('[remote-project] ' + entry.poolKey + ' 自动重连终止：' + describe(error))
    }
  }

  /** 订阅连接关闭事件（供上层把状态同步到界面）。返回取消订阅函数。 */
  onClose(listener: (event: RemotePoolCloseEvent) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  /** 取已建立的连接，没有则抛错（上层据此提示用户点「连接」）。 */
  require(poolKey: string): PoolEntry {
    const entry = this.pool.get(String(poolKey))
    if (!entry) throw new Error('远程容器尚未连接，请先点击「连接」')
    return entry
  }

  has(poolKey: string): boolean {
    return this.pool.has(String(poolKey))
  }

  /** 主动断开（不会触发自动重连）。 */
  disconnect(
    poolKey: string,
    options: { expected?: boolean; reason?: string } = {}
  ): void {
    const key = String(poolKey)
    // 推进世代：在途 connect 落地后会发现世代已变，销毁 client 且绝不进池。
    this.generation.set(key, this.generationOf(key) + 1)
    // 手动断开是用户意图：清零自动连接预算。
    this.autoAttempts.delete(key)
    this.dropEntry(key, options)
  }

  /**
   * 把一条连接从池里拿掉并销毁 client（不推进世代）。
   * 只给「本次拨号自己发起的重连」与 {@link disconnect} 用。
   */
  private dropEntry(key: string, options: { expected?: boolean; reason?: string } = {}): void {
    const entry = this.pool.get(key)
    this.pool.delete(key)
    this.bindings.delete(key)
    this.failureCodes.delete(key)
    this.supervisor.stop(key, options.reason ?? '已断开连接')
    if (!entry) return
    entry.intentional = options.expected !== false
    entry.closeReason = options.reason ?? 'SSH 连接已断开'
    this.endSftp(entry)
    try {
      entry.client.destroy()
    } catch {
      /* 已销毁 */
    }
  }

  /** 心跳探测：半开连接（合盖休眠后）只有真跑一次往返才能发现。 */
  async ping(poolKey: string, options: { timeoutMs?: number } = {}): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 2500
    const entry = this.pool.get(String(poolKey))
    if (!entry) return false
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          reject(new Error('远程心跳超时'))
        }, timeoutMs)
        ;(timer as { unref?: () => void })?.unref?.()
        const finish = (error?: unknown): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          error ? reject(error) : resolve()
        }
        if (typeof entry.client.exec !== 'function') {
          finish(new Error('客户端不支持 exec 探测'))
          return
        }
        entry.client.exec('true', (error, stream) => {
          if (error) {
            finish(error)
            return
          }
          stream.on('close', () => finish())
          stream.on('error', (e: unknown) => finish(e))
        })
      })
      return true
    } catch (error) {
      entry.lastError = describe(error)
      return false
    }
  }

  /* --------------------------------- exec --------------------------------- */

  /**
   * 通用远程命令执行（**流式**，Phase 2 的 Agent 远程执行面）。
   *
   * 与 `ping` 的 `client.exec('true')` 不同，这里是真正的执行通道：
   *   - 流式：`channel.data` / `channel.stderr.data` 一边收一边回调 `onData`，同时累积到返回值；
   *   - 超时：缺省 120s、上限 1h，超时先 `signal('INT')` 再 `close()`（给进程收尾机会，不留孤儿）；
   *   - 取消：`signal` 触发同样先 INT 再 close；
   *   - 输出上限 8 MiB：超限置 `truncated=true` 并关闭通道；
   *   - 命令注入防线：长度 ≤ 65536、含 `\0` 直接拒绝；cwd 必须是合法远程绝对路径并 shellQuote 转义。
   *
   * `exitCode` 来自 ssh2 channel 的 `close(code, signal)` 事件（服务端 `exit-status` / `exit-signal`）。
   */
  async exec(
    poolKey: string,
    command: string,
    options: RemoteExecOptions = {}
  ): Promise<RemoteExecResult> {
    if (typeof command !== 'string' || !command.trim()) throw new Error('远程命令不能为空')
    if (command.length > EXEC_MAX_COMMAND_LENGTH) {
      throw new Error(`远程命令过长（上限 ${EXEC_MAX_COMMAND_LENGTH} 字符）`)
    }
    if (command.includes('\0')) throw new Error('远程命令不能包含 NUL 字符')
    const timeoutMs = resolveExecTimeout(options.timeoutMs)
    const maxBytes = resolveExecMaxBytes(options.maxBytes)
    const cwd = options.cwd === undefined ? undefined : assertExecCwd(options.cwd)
    if (options.signal?.aborted) throw new Error('远程命令已取消')

    const entry = this.require(poolKey)
    const full = cwd ? 'cd -- ' + shellQuote(cwd) + ' && ' + command : command

    const channel = await new Promise<SshChannelLike>((resolve, reject) => {
      if (typeof entry.client.exec !== 'function') {
        reject(new Error('客户端不支持 exec 通道'))
        return
      }
      const cb = (error: Error | undefined, stream: SshChannelLike): void => {
        if (error) reject(error)
        else resolve(stream)
      }
      const env = options.env && Object.keys(options.env).length > 0 ? options.env : undefined
      if (env) {
        ;(
          entry.client.exec as unknown as (
            cmd: string,
            opts: Record<string, unknown>,
            callback: typeof cb
          ) => void
        )(full, { env }, cb)
      } else {
        entry.client.exec(full, cb)
      }
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let totalBytes = 0
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let stopRequested = false
    let exitCode: number | null = null
    let exitSignal: string | undefined
    let channelError: Error | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    await new Promise<void>((resolve) => {
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (graceTimer) clearTimeout(graceTimer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      /** 先给进程 SIGINT 机会收尾，再关通道；close 事件迟迟不来时有兜底定时器。 */
      const stop = (name = 'INT'): void => {
        if (stopRequested) return
        stopRequested = true
        try {
          channel.signal?.(name)
        } catch {
          /* 通道可能已经关了 */
        }
        try {
          channel.close?.()
        } catch {
          /* 同上 */
        }
        graceTimer = setTimeout(finish, EXEC_CLOSE_GRACE_MS)
        ;(graceTimer as { unref?: () => void })?.unref?.()
      }
      const onAbort = (): void => {
        aborted = true
        stop('INT')
      }
      const accept = (stream: RemoteExecStream, chunk: Buffer | string): void => {
        if (settled) return
        const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const remaining = maxBytes - totalBytes
        if (remaining <= 0) {
          truncated = true
          stop('INT')
          return
        }
        const kept = raw.length > remaining ? raw.subarray(0, remaining) : raw
        if (stream === 'stdout') outChunks.push(kept)
        else errChunks.push(kept)
        totalBytes += kept.length
        options.onData?.(stream, kept)
        if (raw.length > remaining) {
          truncated = true
          stop('INT')
        }
      }

      channel.on('data', (chunk: Buffer | string) => accept('stdout', chunk))
      channel.stderr?.on('data', ((chunk: Buffer | string) => accept('stderr', chunk)) as (
        ...args: unknown[]
      ) => void)
      channel.on('close', ((code?: number, signal?: string) => {
        if (typeof code === 'number') exitCode = code
        if (typeof signal === 'string' && signal) exitSignal = signal
        finish()
      }) as (...args: unknown[]) => void)
      channel.on('error', ((error: Error) => {
        channelError = error instanceof Error ? error : new Error(String(error))
        finish()
      }) as (...args: unknown[]) => void)

      timeoutTimer = setTimeout(() => {
        timedOut = true
        stop('INT')
      }, timeoutMs)
      ;(timeoutTimer as { unref?: () => void })?.unref?.()
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })

    if (channelError) throw channelError
    return {
      exitCode,
      ...(exitSignal ? { signal: exitSignal } : {}),
      stdout: Buffer.concat(outChunks).toString('utf-8'),
      stderr: Buffer.concat(errChunks).toString('utf-8'),
      truncated,
      timedOut,
      aborted
    }
  }

  /** 连接状态快照（无连接时也返回一份 host 信息，便于界面展示）。 */
  status(poolKey: string, binding?: RemoteProjectBinding): RemoteConnectionStatus {
    return this.statusOf(String(poolKey), binding)
  }

  private statusOf(poolKey: string, binding?: RemoteProjectBinding): RemoteConnectionStatus {
    const entry = this.pool.get(poolKey)
    const connection = entry?.connection ?? binding
    const recovery = this.supervisor.get(poolKey)
    const via = (connection?.hops ?? []).map((hop) => hop.label || hop.host)
    const authPending = this.authPending.get(poolKey)
    return {
      poolKey,
      connected: Boolean(entry),
      host: connection?.host ?? '',
      port: connection?.port ?? 22,
      user: connection?.user ?? '',
      alias: connection?.alias ?? '',
      ...(entry ? { since: entry.since } : {}),
      ...(entry?.lastError ?? recovery?.error ? { lastError: entry?.lastError ?? recovery?.error } : {}),
      ...(recovery && (recovery.phase === 'connecting' || recovery.phase === 'waiting')
        ? { reconnecting: true, attempts: recovery.attempts }
        : {}),
      ...(via.length ? { via } : {}),
      ...(authPending ? { authPending } : {})
    }
  }

  /** 当前池里所有连接的状态（`remote:list`）。 */
  list(): RemoteConnectionStatus[] {
    return [...this.pool.values()].map((entry) => this.statusOf(entry.poolKey, entry.connection))
  }

  /** 恢复调度器状态（单测/诊断用）。 */
  recoveryState(poolKey: string): RecoveryState | undefined {
    return this.supervisor.get(String(poolKey))
  }

  disposeAll(): void {
    this.disposed = true
    this.supervisor.dispose()
    for (const id of [...this.pool.keys()]) {
      this.disconnect(id, { expected: true, reason: '应用退出' })
    }
    for (const client of this.pending) {
      try {
        client.destroy()
      } catch {
        /* 已销毁 */
      }
    }
    this.pending.clear()
    // 跳板机连接也一并拆除（否则进程退出前还会挂着已认证的上游连接）。
    this.hopPool.disposeAll()
    this.authPending.clear()
    this.closeListeners.clear()
  }

  /** 跳板机池（诊断/单测用）。 */
  get hopPoolRef(): HopPool {
    return this.hopPool
  }

  /* --------------------------------- SFTP --------------------------------- */

  /**
   * 取（并缓存）该连接的 SFTP 子系统。
   *
   * 与每次新建 SFTP 子系统的做法不同：这里把 sftp 存在 entry 上复用，连接关闭/出错时清掉。
   */
  async sftp(poolKey: string): Promise<SftpLike> {
    const entry = this.require(poolKey)
    if (entry.sftp && !entry.sftp.destroyed) return entry.sftp
    if (!entry.sftpPromise) {
      entry.sftpPromise = callback<SftpLike>(entry.client, 'sftp')
        .then((sftp) => {
          entry.sftp = sftp
          const clear = (): void => {
            if (entry.sftp === sftp) entry.sftp = undefined
          }
          sftp.on?.('close', clear)
          sftp.on?.('error', clear)
          return sftp
        })
        .finally(() => {
          entry.sftpPromise = undefined
        })
    }
    return entry.sftpPromise
  }

  private endSftp(entry: PoolEntry): void {
    const sftp = entry.sftp
    entry.sftp = undefined
    entry.sftpPromise = undefined
    try {
      sftp?.end?.()
    } catch {
      /* 已关闭 */
    }
  }

  /* --------------------------------- shell -------------------------------- */

  /**
   * 打开一条交互式 shell 通道并立刻 `cd -- <remotePath>`。
   * 数据流仍走现有 `pty:data:<tabId>` / `pty:write` / `pty:resize` 通道（见 remoteTerminal.ts）。
   */
  async shell(
    poolKey: string,
    remotePath: string,
    cols: number,
    rows: number
  ): Promise<SshChannelLike> {
    const entry = this.require(poolKey)
    // 纵深防御：`cd -- <path>` 是拼进远端 shell 的命令，路径必须先过绝对路径校验
    // （调用方 openRemoteTerminal 已校验过一次，这里再校验一次避免漏网）。
    if (!remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath) || remotePath.length > 4096) {
      throw new Error('远程路径必须是有效的绝对路径')
    }
    const channel = await new Promise<SshChannelLike>((resolve, reject) => {
      if (typeof entry.client.shell !== 'function') {
        reject(new Error('客户端不支持 shell 通道'))
        return
      }
      entry.client.shell(
        { term: 'xterm-256color', cols: Math.max(2, cols | 0), rows: Math.max(2, rows | 0) },
        (error, stream) => (error ? reject(error) : resolve(stream))
      )
    })
    // 立刻切到项目根：远程路径已在调用方校验过（remotePath 校验见 remoteFs.ts 的 assertRemotePath）。
    channel.write('cd -- ' + shellQuote(remotePath) + '\r')
    return channel
  }

  private async readOptionalKey(keyPath?: string): Promise<Buffer | undefined> {
    if (!keyPath) return undefined
    // `~` 展开：`~/.ssh/id_demo` 这种写法以前会直接 ENOENT 被当成「没有密钥」，
    // 于是默默退到 ssh-agent（或干脆认证失败）。
    const resolved = expandHomePath(keyPath, this.home ?? homedir())
    try {
      const key = await readFile(resolved)
      return key.length > 0 ? key : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  /** `~/.ssh/config` 里写 IdentityFile 用的密钥路径：读不到就不写（留空才能走 agent）。 */
  private async configKeyPath(keyPath?: string): Promise<string> {
    if (!keyPath) return ''
    try {
      const key = await this.readOptionalKey(keyPath)
      return key ? keyPath : ''
    } catch {
      return ''
    }
  }
}

/** exec 超时校验：缺省 120s，显式给出时必须落在 [1, 3600000] 毫秒。 */
export function resolveExecTimeout(value?: number): number {
  if (value === undefined || value === null) return EXEC_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(value) || value < 1) throw new Error('远程命令超时必须是不小于 1 的毫秒数')
  if (value > EXEC_MAX_TIMEOUT_MS) throw new Error('远程命令超时上限为 1 小时（3600000 毫秒）')
  return Math.floor(value)
}

/** exec 输出上限校验：缺省 8 MiB，显式给出时必须是正数且不超过 8 MiB。 */
export function resolveExecMaxBytes(value?: number): number {
  if (value === undefined || value === null) return EXEC_MAX_BYTES
  if (!Number.isFinite(value) || value < 1) throw new Error('远程命令输出上限必须是正整数')
  return Math.min(Math.floor(value), EXEC_MAX_BYTES)
}

/** exec 的 cwd 校验：必须是远程绝对路径（与 remoteFs.assertRemotePath 同口径）。 */
export function assertExecCwd(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\0\r\n]/.test(value) || value.length > 4096) {
    throw new Error('远程工作目录必须是有效的绝对路径')
  }
  return value
}

/** shell 单引号转义（与 dsh protocol.js 的 shellQuote 一致）。 */
export function shellQuote(value: string): string {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

/**
 * 懒解析 ssh2 客户端构造函数。
 *
 * 直接 `require('ssh2/package.json')` 再取 `lib/client.js`，而不是 `require('ssh2')`：
 * 包入口的具名导出可能被 profile loader 重新包装，而 `lib/client.js` 就是 CJS 构造函数本身。
 */
function defaultClientClass(): SshClientCtor {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const req: NodeRequire = typeof require === 'function' ? require : (undefined as never)
  if (!req) throw new Error('当前环境不支持 require，无法加载 ssh2')
  const pkg = req.resolve('ssh2/package.json')
  const clientModule = req(joinPath(dirnamePath(pkg), 'lib', 'client.js'))
  const Client = typeof clientModule === 'function' ? clientModule : clientModule?.default
  if (typeof Client !== 'function') throw new Error('ssh2 客户端文件未导出构造函数')
  return Client as SshClientCtor
}
