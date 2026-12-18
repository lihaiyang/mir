/**
 * 跳板机常驻池（多跳链的上游复用）。
 *
 * 为什么独立于目标机连接池（`pool`）：
 *   1. `hopKey = host:port:user`（**不含 remotePath**），**跨项目共享** ——
 *      同一条跳板机上的多个远程项目（甚至不同 remotePath）共用同一条已认证连接，
 *      开文件树 / 建 3 个终端 / 断开目标机重连都**不再**重新认证跳板机（不重弹手机确认）；
 *   2. 跳板机连接的生命周期比目标机长：目标机重连只从目标机那一步开始；
 *   3. 上游断 → **级联拆除**下游（含每个 `forwardOut` 通道），不留半开连接。
 *
 * 三条风控约束：
 *   - `hopAutoCooldown`：某跳板机认证失败后 60s 内，自动路径**零拨号**直接返回
 *     `auth-required`（否则 10 个项目 × 3 秒轮询 = 手机推送风暴）；
 *   - 空闲 TTL 默认 30 分钟（可配 5–120 分钟）：这就是「确认后一小段时间免认证」；
 *   - 在途合并（`hopConnecting`）记录是否 interactive：自动路径绝不并入一个正在等人工的拨号。
 *
 * 本模块**不 import electron**：日志由调用方注入，便于纯 Node 单测。
 */
import type { SshClientLike } from './sshTypes'

/** 空闲 TTL 缺省 30 分钟（= 确认后免认证的窗口）。 */
export const HOP_IDLE_TTL_DEFAULT_MS = 30 * 60_000
export const HOP_IDLE_TTL_MIN_MS = 5 * 60_000
export const HOP_IDLE_TTL_MAX_MS = 120 * 60_000
/** 跳板机认证失败后自动路径的冷却窗口。 */
export const HOP_AUTH_COOLDOWN_MS = 60_000

/** 一跳的连接标识（**不含 remotePath**，所以跨项目共享）。 */
export function hopPoolKey(
  hop: { host?: unknown; port?: unknown; user?: unknown },
  fallbackUser = ''
): string {
  const host = String(hop?.host ?? '').trim()
  const port = Number(hop?.port ?? 22) || 22
  const user = String(hop?.user ?? '').trim() || String(fallbackUser ?? '').trim()
  return `${host}:${port}:${user}`
}

/** 跳板机连接的等价签名：任一字段变了就必须重拨（换跳板机必重连）。 */
export function hopTransportKey(hop: {
  host?: unknown
  port?: unknown
  user?: unknown
  keyPath?: unknown
  useAgent?: unknown
}): string {
  return JSON.stringify({
    host: String(hop?.host ?? '').trim(),
    port: Number(hop?.port ?? 22) || 22,
    user: String(hop?.user ?? '').trim(),
    keyPath: typeof hop?.keyPath === 'string' ? hop.keyPath : '',
    useAgent: hop?.useAgent === true
  })
}

/** 空闲 TTL 区间校验（5–120 分钟；越界夹到边界）。 */
export function resolveHopIdleTtl(value?: number): number {
  if (value === undefined || value === null) return HOP_IDLE_TTL_DEFAULT_MS
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return HOP_IDLE_TTL_DEFAULT_MS
  return Math.min(Math.max(Math.floor(ms), HOP_IDLE_TTL_MIN_MS), HOP_IDLE_TTL_MAX_MS)
}

/** 转发通道的最小结构（`forwardOut` 拿到的 `ClientChannel`）。 */
export interface HopChannelLike {
  destroy?(): void
  close?(): void
  end?(): void
  /** 通道关闭事件（用于「通道关了就从事先登记的集合里摘掉」） */
  on?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface HopPoolEntry {
  hopKey: string
  transport: string
  client: SshClientLike
  since: number
  lastUsedAt: number
  /** 下游 client（下一跳跳板机 / 目标机）：上游断时全部 destroy */
  downstream: Set<SshClientLike>
  /** 本跳建立的转发通道：上游断时一并关掉 */
  channels: Set<HopChannelLike>
  idleTimer?: ReturnType<typeof setTimeout>
}

export interface HopPoolInflight {
  promise: Promise<SshClientLike>
  /** 这次拨号是否交互式（自动路径绝不并入一个正在等人工的拨号） */
  interactive: boolean
  /** 拨号时用的上游跳板机键（无上游 = 直连第一跳） */
  upstreamKey?: string
}

export interface HopPoolOptions {
  /** 空闲 TTL（毫秒，5–120 分钟，缺省 30 分钟） */
  idleTtlMs?: number
  /** 认证失败冷却窗口（毫秒，缺省 60s） */
  authCooldownMs?: number
  now?: () => number
  log?: (message: string) => void
}

const describe = (error: unknown): string =>
  String((error as Error)?.message ?? error ?? '').trim() || '未知错误'

export class HopPool {
  private readonly entries = new Map<string, HopPoolEntry>()
  private readonly connecting = new Map<string, HopPoolInflight>()
  private readonly cooldownUntil = new Map<string, number>()
  private readonly idleTtlMs: number
  private readonly authCooldownMs: number
  private readonly now: () => number
  private readonly log: (message: string) => void
  private disposed = false

  constructor(options: HopPoolOptions = {}) {
    this.idleTtlMs = resolveHopIdleTtl(options.idleTtlMs)
    this.authCooldownMs =
      Number.isFinite(Number(options.authCooldownMs)) && Number(options.authCooldownMs) > 0
        ? Number(options.authCooldownMs)
        : HOP_AUTH_COOLDOWN_MS
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => {})
  }

  /** 池里现存的跳板机连接数（诊断/单测用）。 */
  get size(): number {
    return this.entries.size
  }

  keys(): string[] {
    return [...this.entries.keys()]
  }

  has(hopKey: string): boolean {
    return this.entries.has(hopKey)
  }

  /**
   * 取一条可复用的跳板机连接。
   *
   * transport 不一致（换了跳板机 / 换了密钥 / 改了 agent 开关）时**当场拆除**旧连接并返回
   * `undefined` —— 「换跳板链必重连」，绝不允许旧链被当成新链复用。
   */
  acquire(hopKey: string, transport: string): HopPoolEntry | undefined {
    const entry = this.entries.get(String(hopKey))
    if (!entry) return undefined
    if (entry.transport !== transport) {
      this.drop(entry, '跳板机连接参数已变更')
      return undefined
    }
    entry.lastUsedAt = this.now()
    return entry
  }

  /** 登记一条已认证成功的跳板机连接（同 key 的旧连接会被拆除，避免泄漏）。 */
  register(hopKey: string, transport: string, client: SshClientLike): HopPoolEntry {
    const key = String(hopKey)
    const existing = this.entries.get(key)
    if (existing && existing.client !== client) this.drop(existing, '被更新的跳板机连接取代')
    const entry: HopPoolEntry = {
      hopKey: key,
      transport,
      client,
      since: this.now(),
      lastUsedAt: this.now(),
      downstream: new Set(),
      channels: new Set()
    }
    this.entries.set(key, entry)
    // 上游断 → 级联拆除下游（含每个 forwardOut 通道）。
    client.on('close', () => {
      if (this.entries.get(key) === entry) this.drop(entry, '跳板机连接已断开')
    })
    // 已认证成功后仍必须留一个 error 监听：ssh2 的 'error' 无人消费会直接崩主进程。
    client.on('error', (error: unknown) => {
      this.log('[remote-project] 跳板机连接错误 ' + key + '：' + describe(error))
    })
    this.armIdleTimer(entry)
    return entry
  }

  /** 把下游 client（下一跳跳板机 / 目标机）挂到上游条目上，用于级联拆除。 */
  addDownstream(hopKey: string, child: SshClientLike): void {
    const entry = this.entries.get(String(hopKey))
    if (!entry) return
    entry.downstream.add(child)
    try {
      child.on('close', () => entry.downstream.delete(child))
    } catch {
      /* 假 client / 已销毁：忽略 */
    }
    entry.lastUsedAt = this.now()
  }

  /** 把 `forwardOut` 拿到的通道挂到上游条目上（上游断时一并关掉）。 */
  addChannel(hopKey: string, channel: HopChannelLike): void {
    const entry = this.entries.get(String(hopKey))
    if (!entry) return
    entry.channels.add(channel)
    // 通道自己关了就从集合里摘掉：否则 `channels` 只增不减（长会话里会无限涨）。
    try {
      channel.on?.('close', () => entry.channels.delete(channel))
    } catch {
      /* 假通道 / 已关闭：忽略 */
    }
    entry.lastUsedAt = this.now()
  }

  /** 摘掉一条已登记的转发通道（**不负责销毁**：销毁由调用方做）。 */
  removeChannel(hopKey: string, channel: HopChannelLike): void {
    const entry = this.entries.get(String(hopKey))
    if (!entry) return
    entry.channels.delete(channel)
  }

  /** 某跳板机当前挂着的转发通道数（诊断/单测用：确认失败/重试后没有残留）。 */
  channelCount(hopKey: string): number {
    return this.entries.get(String(hopKey))?.channels.size ?? 0
  }

  /* ------------------------------ 在途合并 ------------------------------ */

  inflight(hopKey: string): HopPoolInflight | undefined {
    return this.connecting.get(String(hopKey))
  }

  trackInflight(hopKey: string, record: HopPoolInflight): void {
    const key = String(hopKey)
    this.connecting.set(key, record)
    const done = (): void => {
      if (this.connecting.get(key) === record) this.connecting.delete(key)
    }
    record.promise.then(done, done)
  }

  /* ------------------------------ 冷却窗口 ------------------------------ */

  /** 标记某跳板机认证失败：窗口内自动路径零拨号。 */
  markAuthFailure(hopKey: string): void {
    this.cooldownUntil.set(String(hopKey), this.now() + this.authCooldownMs)
  }

  isCoolingDown(hopKey: string): boolean {
    const key = String(hopKey)
    const until = this.cooldownUntil.get(key)
    if (!until) return false
    if (this.now() >= until) {
      this.cooldownUntil.delete(key)
      return false
    }
    return true
  }

  clearCooldown(hopKey: string): void {
    this.cooldownUntil.delete(String(hopKey))
  }

  /* ------------------------------ 拆除 ------------------------------ */

  /** 主动拆除一条跳板机连接（含级联下游）。 */
  remove(hopKey: string, reason = '已断开'): void {
    const entry = this.entries.get(String(hopKey))
    if (entry) this.drop(entry, reason)
  }

  private drop(entry: HopPoolEntry, reason: string): void {
    if (this.entries.get(entry.hopKey) === entry) this.entries.delete(entry.hopKey)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
    // 级联：下游 client 全部 destroy（下一跳自己也有 close 监听 → 继续往下级联）。
    for (const child of [...entry.downstream]) {
      try {
        child.destroy()
      } catch {
        /* 已销毁 */
      }
    }
    entry.downstream.clear()
    for (const channel of [...entry.channels]) {
      try {
        if (typeof channel.destroy === 'function') channel.destroy()
        else if (typeof channel.close === 'function') channel.close()
        else channel.end?.()
      } catch {
        /* 已关闭 */
      }
    }
    entry.channels.clear()
    try {
      entry.client.destroy()
    } catch {
      /* 已销毁 */
    }
    this.log('[remote-project] 跳板机连接拆除 ' + entry.hopKey + '：' + reason)
  }

  private armIdleTimer(entry: HopPoolEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    const remaining = entry.lastUsedAt + this.idleTtlMs - this.now()
    const delay = remaining > 0 ? remaining : 0
    const timer = setTimeout(() => {
      if (this.disposed) return
      if (this.entries.get(entry.hopKey) !== entry) return
      const idleFor = this.now() - entry.lastUsedAt
      if (idleFor < this.idleTtlMs) {
        // 期间被用过：按剩余时间重新计时（不重置整段 TTL）。
        this.armIdleTimer(entry)
        return
      }
      this.drop(entry, `空闲超过 ${Math.round(this.idleTtlMs / 60_000)} 分钟`)
    }, delay)
    ;(timer as { unref?: () => void })?.unref?.()
    entry.idleTimer = timer
  }

  /** 应用退出：拆掉所有跳板机连接并停止计时器。 */
  disposeAll(): void {
    this.disposed = true
    for (const entry of [...this.entries.values()]) this.drop(entry, '应用退出')
    this.entries.clear()
    this.connecting.clear()
    this.cooldownUntil.clear()
  }
}
