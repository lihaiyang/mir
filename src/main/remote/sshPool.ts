/**
 * 远程项目 SSH 连接池（ssh2）。
 *
 * 设计照抄 dsh-cloud-dev / mir-cloud-dev 的 `class SSH`，并按 Phase 1 的需求裁剪：
 *   - `pool: Map<targetId, entry>`，transport 选项未变直接复用；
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
import type { RemoteConnectOptions, RemoteConnectResult, RemoteConnectionStatus, RemoteProjectBinding } from '../../shared/remoteProject'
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
  targetId: string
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
  targetId: string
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
      reconnect: async (targetId) => {
        const binding = this.bindings.get(targetId)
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
          const code = this.failureCodes.get(targetId)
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
   */
  async connect(
    binding: RemoteProjectBinding,
    options: RemoteConnectOptions = {}
  ): Promise<RemoteConnectResult> {
    const targetId = String(binding.targetId)
    if (this.disposed) {
      return {
        ok: false,
        code: 'error',
        error: '远程项目模块已卸载',
        status: this.statusOf(targetId, binding)
      }
    }
    const transport = transportKey(binding)
    const previous = this.pool.get(targetId)
    if (previous && previous.transport === transport) {
      // transport 没变：直接复用，只更新绑定的其余字段（remotePath/alias 等）。
      previous.connection = binding
      this.bindings.set(targetId, binding)
      if (options.autoRotateHostKey !== true) this.supervisor.clear(targetId)
      return { ok: true, status: this.statusOf(targetId, binding) }
    }
    // disconnect 会把绑定一并清掉，所以先断开再登记新绑定。
    if (previous) this.disconnect(targetId, { expected: true, reason: '连接参数已变更，重新连接' })
    this.bindings.set(targetId, binding)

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
      const entry: PoolEntry = {
        targetId,
        connection: binding,
        client: live,
        since: Date.now(),
        intentional: false,
        transport
      }
      this.pool.set(targetId, entry)
      this.attachLifecycle(entry)
      // 顺手把 Host 段写进 ~/.ssh/config，本地 `ssh <alias>` 也能直接排障。
      if (this.writeSshConfig) {
        void this.writeConfig(binding, privateKey ? binding.keyPath ?? '' : '')
      }
      this.failureCodes.delete(targetId)
      if (options.autoRotateHostKey !== true) this.supervisor.clear(targetId)
      return { ok: true, status: this.statusOf(targetId, binding) }
    } catch (error) {
      cleanup()
      const tagged = error as TaggedError
      const code = tagged?.code === 'host-key-unknown' || tagged?.code === 'host-key-changed'
        ? tagged.code
        : /认证|Permission denied|All configured authentication methods failed/i.test(describe(error))
          ? 'auth-failed'
          : 'error'
      const status = this.statusOf(targetId, binding)
      status.lastError = describe(error)
      const errno = (error as NodeJS.ErrnoException)?.code
      this.failureCodes.set(targetId, typeof errno === 'string' ? errno : undefined)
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
    const key = entry.targetId
    entry.client.on('close', () => {
      if (this.pool.get(key) === entry) this.pool.delete(key)
      this.endSftp(entry)
      const expected = entry.intentional
      const reason = entry.closeReason ?? 'SSH 连接已断开'
      for (const listener of this.closeListeners) {
        try {
          listener({ targetId: key, expected, reason })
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
      await this.supervisor.run(entry.targetId, { reason: entry.closeReason ?? 'SSH 连接已断开' })
    } catch (error) {
      this.log('[remote-project] ' + entry.targetId + ' 自动重连终止：' + describe(error))
    }
  }

  /** 订阅连接关闭事件（供上层把状态同步到界面）。返回取消订阅函数。 */
  onClose(listener: (event: RemotePoolCloseEvent) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  /** 取已建立的连接，没有则抛错（上层据此提示用户点「连接」）。 */
  require(targetId: string): PoolEntry {
    const entry = this.pool.get(String(targetId))
    if (!entry) throw new Error('远程容器尚未连接，请先点击「连接」')
    return entry
  }

  has(targetId: string): boolean {
    return this.pool.has(String(targetId))
  }

  /** 主动断开（不会触发自动重连）。 */
  disconnect(
    targetId: string,
    options: { expected?: boolean; reason?: string } = {}
  ): void {
    const key = String(targetId)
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
  async ping(targetId: string, options: { timeoutMs?: number } = {}): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 2500
    const entry = this.pool.get(String(targetId))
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

  /** 连接状态快照（无连接时也返回一份 host 信息，便于界面展示）。 */
  status(targetId: string, binding?: RemoteProjectBinding): RemoteConnectionStatus {
    return this.statusOf(String(targetId), binding)
  }

  private statusOf(targetId: string, binding?: RemoteProjectBinding): RemoteConnectionStatus {
    const entry = this.pool.get(targetId)
    const connection = entry?.connection ?? binding
    const recovery = this.supervisor.get(targetId)
    return {
      targetId,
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
    return [...this.pool.values()].map((entry) => this.statusOf(entry.targetId, entry.connection))
  }

  /** 恢复调度器状态（单测/诊断用）。 */
  recoveryState(targetId: string): RecoveryState | undefined {
    return this.supervisor.get(String(targetId))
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
   * 与 mir-cloud-dev 每次新建不同：这里把 sftp 存在 entry 上复用，连接关闭/出错时清掉。
   */
  async sftp(targetId: string): Promise<SftpLike> {
    const entry = this.require(targetId)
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
    targetId: string,
    remotePath: string,
    cols: number,
    rows: number
  ): Promise<SshChannelLike> {
    const entry = this.require(targetId)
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
