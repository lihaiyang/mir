/**
 * 远程项目 SSH 连接池（ssh2）。
 *
 * 设计要点：
 *   - `pool: Map<poolKey, entry>`（`poolKey = host:port:user:remotePath`），
 *     transport 选项未变直接复用；
 *   - 认证：私钥 `keyPath`（可选，缺省走 ssh agent / ~/.ssh/config）；
 *     `tryKeyboard: true`、`readyTimeout: 120000`、`keepaliveInterval: 15000`、`keepaliveCountMax: 3`；
 *   - 主机指纹 **TOFU**：首次连接**不静默接受** —— 抛出 `host-key-unknown` 并把指纹带回渲染层，
 *     用户确认后带 `acceptFingerprint` 重连（主进程把用户确认的指纹与本次握手实际拿到的
 *     指纹做字符串相等比对，避免「显示的指纹」与「真正连上的指纹」不一致）；指纹变化时
 *     手动连接同样要确认，自动重连（`autoRotateHostKey`）只告警并把新指纹写回；
 *   - **重连策略**：激活/重载不自动重连；只有「已连接过又意外断开」才由 RecoverySupervisor
 *     退避重连（见 recovery.ts 与本文件的 onClose 监听）；
 *   - SFTP 子系统**缓存复用**（`entry.sftp`），不再每次新建。
 *
 * 本模块**不 import electron**：hostKeys 存储与日志由调用方注入，便于纯 Node 单测。
 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname as dirnamePath, join as joinPath } from 'node:path'
import { remotePoolKey } from '../../shared/remoteProject'
import type {
  RemoteConnectFailureCode,
  RemoteConnectOptions,
  RemoteConnectResult,
  RemoteConnectionStatus,
  RemoteProjectBinding
} from '../../shared/remoteProject'
import type { SftpLike, SshChannelLike, SshClientCtor, SshClientLike } from './sshTypes'
import { configureSSH } from './sshConfig'
import { RecoverySupervisor, permanentError, type RecoveryState } from './recovery'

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
  hostKey?: { host: string; fingerprint: string; previous?: string }
  status: RemoteConnectionStatus
  /** 本次调用是否真的拨了号（false = 复用已有连接 / 被预算抑制） */
  dialed: boolean
}

/**
 * 连接选项的**等价签名**：只有「指纹确认 / 自动轮换」两项会改变握手语义。
 *
 * 为什么去重要看它：`connect` 的并发去重按 poolKey 合并同一个 Promise，但
 *   - 用户手动带 `acceptFingerprint` 的调用若并入在途的**自动**拨号，会拿到
 *     `host-key-unknown` → 用户得再点一次确认（确认白点了）；
 *   - `RecoverySupervisor` 的 `autoRotateHostKey` 若并入在途的**普通**拨号，会被判
 *     `permanentError` 提前停止重试。
 * 所以：**同 poolKey 且 options 等价才复用同一个 Promise**，不等价各拨各的。
 */
export function connectOptionsSignature(options: RemoteConnectOptions = {}): string {
  const fingerprint =
    typeof options.acceptFingerprint === 'string' && options.acceptFingerprint
      ? 'fp:' + options.acceptFingerprint
      : '-'
  const rotate = options.autoRotateHostKey === true ? 'rotate' : '-'
  return fingerprint + '|' + rotate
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
  fingerprint?: string
  previous?: string
}

const describe = (error: unknown): string =>
  String((error as Error)?.message ?? error ?? '').trim() || '连接失败'

/** transport 指纹：只比较真正影响连接的字段，其余（alias/anchor/remotePath）变了不必重连。 */
function transportKey(connection: RemoteProjectBinding): string {
  return JSON.stringify({
    host: connection.host,
    port: connection.port,
    user: connection.user,
    keyPath: connection.keyPath ?? '',
    useJumper: connection.useJumper === true,
    jumperHost: connection.jumperHost ?? ''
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
    this.supervisor = new RecoverySupervisor({
      reconnect: async (poolKey) => {
        const binding = this.bindings.get(poolKey)
        if (!binding) throw permanentError('连接已不存在，放弃自动重连')
        const result = await this.connect(binding, { autoRotateHostKey: true })
        if (!result.ok) {
          // 主机指纹未确认 / 认证失败 = 需要用户介入，重试无用（permanentError）。
          if (result.code === 'host-key-unknown' || result.code === 'host-key-changed' || result.code === 'auth-failed') {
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
    options: RemoteConnectOptions = {}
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
   * 三条约束：
   *   1. **已连接就直接返回**：不拨号、不重连；
   *   2. **有预算**：同一 poolKey 只自动尝试一次，失败后进入冷却窗口
   *      （{@link AUTO_CONNECT_COOLDOWN_MS}），窗口内不再自动拨号，直接返回 `auto-suppressed`；
   *      手动 connect() 成功或手动断开清零；
   *   3. **绝不绕过主机指纹确认**：这里只调 `connect(binding, {})` —— 既不传 `acceptFingerprint`
   *      也不传 `autoRotateHostKey`。首次指纹必须由用户手动确认；`autoRotateHostKey` 只保留在
   *      「已连过又断线」的 RecoverySupervisor 路径里。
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

    const clients: SshClientLike[] = []
    const cleanup = (): void => {
      for (const client of clients) {
        this.pending.delete(client)
        try {
          client.destroy()
        } catch {
          /* 已销毁 */
        }
      }
    }

    const hostPort = `${binding.host}:${binding.port || 22}`
    let pendingHostKey: TaggedError | null = null
    let verificationError: TaggedError | null = null

    try {
      const privateKey = await this.readOptionalKey(binding.keyPath)
      const client = new this.ClientClass()
      clients.push(client)
      this.pending.add(client)

      const opened = new Promise<SshClientLike>((resolve, reject) => {
        let settled = false
        const fail = (error: unknown): void => {
          if (settled) return
          settled = true
          reject((verificationError ?? pendingHostKey ?? error) as Error)
        }
        client.on('error', fail)
        client.once('close', () => {
          if (!settled) fail(new Error('SSH 连接已关闭'))
        })
        const verify = (key: unknown, done: (ok: boolean) => void): void => {
          try {
            const fp = fingerprintOf(key as Buffer)
            const stored = this.hostKeys.read(hostPort)
            if (stored && stored !== fp) {
              // 容器会被回收重建 → 主机指纹变化是常态。自动重连场景只告警并轮换；
              // 手动连接要用户确认（除非用户已确认过这个指纹）。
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
              const err: TaggedError = new Error(
                'SSH 主机指纹发生变化：' + hostPort + '。为防止中间人攻击，已拒绝连接，请核实后重新确认。'
              )
              err.code = 'host-key-changed'
              err.fingerprint = fp
              err.previous = stored
              pendingHostKey = err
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
              const err: TaggedError = new Error('首次连接须确认 SSH 主机指纹：' + hostPort)
              err.code = 'host-key-unknown'
              err.fingerprint = fp
              pendingHostKey = err
              done(false)
              return
            }
            done(true)
          } catch (error) {
            verificationError = error as TaggedError
            done(false)
          }
        }
        const config: Record<string, unknown> = {
          host: binding.host,
          port: binding.port || 22,
          username: binding.user,
          hostVerifier: verify,
          readyTimeout: 120000,
          keepaliveInterval: 15000,
          keepaliveCountMax: 3,
          tryKeyboard: true
        }
        if (privateKey) config.privateKey = privateKey
        // 没给私钥路径时退到 ssh-agent（“缺省走 ssh agent” 的那一半；~/.ssh/config 的
        // Host 段由我们写好后，本地 ssh 命令也能直接用）。
        else if (process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK
        client.once('ready', () => {
          if (settled) return
          settled = true
          this.pending.delete(client)
          resolve(client)
        })
        client.connect(config)
      })

      const live = await opened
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
        void this.writeConfig(binding, privateKey ? binding.keyPath ?? '' : '')
      }
      this.failureCodes.delete(poolKey)
      // 手动连接成功：清零按需自动连接的失败预算（下次自动路径可以立刻再试）。
      this.autoAttempts.delete(poolKey)
      if (options.autoRotateHostKey !== true) this.supervisor.clear(poolKey)
      return { ok: true, status: this.statusOf(poolKey, binding) }
    } catch (error) {
      cleanup()
      const tagged = error as TaggedError
      const code = tagged?.code === 'host-key-unknown' || tagged?.code === 'host-key-changed'
        ? tagged.code
        : /认证|Permission denied|All configured authentication methods failed/i.test(describe(error))
          ? 'auth-failed'
          : 'error'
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
          ? { hostKey: { host: hostPort, fingerprint: tagged.fingerprint, previous: tagged.previous } }
          : {})
      }
    }
  }

  private async writeConfig(binding: RemoteProjectBinding, keyPath: string): Promise<void> {
    try {
      await configureSSH(
        { alias: binding.alias, host: binding.host, port: binding.port || 22, user: binding.user },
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
        : {})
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
    this.closeListeners.clear()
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
    try {
      const key = await readFile(keyPath)
      return key.length > 0 ? key : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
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
