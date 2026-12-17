/**
 * 连接恢复策略（退避 + 次数上限），照抄 dsh-cloud-dev 的 recovery.js 精简版。
 *
 * 只负责「重试策略」这一件事，绝不自己开 socket —— 「这个错误值不值得重试」的判断
 * 集中在这一处，便于审计。
 *
 * 策略要点（与 dsh 一致）：
 *   - 退避 `[1000, 2000, 5000, 10000, 20000, 30000, 60000]` + ±20% 抖动；
 *   - 单轮上限 8 次（约两分钟），耗尽后停止并把状态标成 failed；
 *   - 只有**瞬时错误**才重试：需要用户介入的（主机指纹未确认、认证失败）立刻停；
 *   - 恢复成功后 attempts 归零，下一次意外断开有全新预算。
 */

/** 每次尝试之间的等待；最后一个值重复使用直到预算耗尽。 */
export const BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 20000, 30000, 60000])

/** 一轮自动恢复最多尝试几次。 */
export const MAX_RECOVERY_ATTEMPTS = 8

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENODEV',
  'EHOSTDOWN',
  'UND_ERR_SOCKET'
])

const TRANSIENT_PATTERNS = [
  /尚未连接/,
  /连接已断开/,
  /已断开/,
  /已关闭/,
  /超时/,
  /timed? ?out/i,
  /socket hang up/i,
  /read ECONNRESET/i,
  /Client network socket disconnected/i,
  /No response from server/i,
  /Remote host closed/i,
  /Connection closed by/i,
  /kex_exchange_identification/i,
  /Connection reset by peer/i,
  /banner exchange/i,
  /Connection lost before handshake/i,
  /Handshake failed/i,
  /Channel open failure/i,
  /keepalive/i,
  /Not connected/i
]

/** 需要用户介入、重试无用的错误特征。 */
const PERMANENT_PATTERNS = [/主机指纹/, /交互认证/, /身份不匹配/, /认证失败/, /Permission denied/i]

export interface PermanentError extends Error {
  permanent?: boolean
  authRequired?: boolean
}

/** 打上「重试无用」标记（保留原始 cause）。 */
export function permanentError(message: string, cause?: unknown): PermanentError {
  const error: PermanentError =
    cause === undefined ? new Error(message) : new Error(message, { cause })
  error.permanent = true
  return error
}

/** 这个错误值不值得自动重试。 */
export function isTransientError(error: unknown): boolean {
  if (!error) return false
  const e = error as PermanentError & { code?: unknown; status?: number }
  if (e.permanent === true) return false
  if (e.permanent === false) return true
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return false
  if (e.status === 401 || e.status === 403) return false
  if (typeof e.code === 'string' && TRANSIENT_CODES.has(e.code)) return true
  const message = String(e.message ?? error)
  if (!message) return false
  if (PERMANENT_PATTERNS.some((pattern) => pattern.test(message))) return false
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))
}

/** `1s, 2s, 5s …` ±20% 抖动，避免多个项目同时重试形成尖峰。 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const index = Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)
  const base = BACKOFF_MS[index]
  const jitter = base * 0.2 * (random() * 2 - 1)
  return Math.max(250, Math.round(base + jitter))
}

export type RecoveryPhase = 'idle' | 'connecting' | 'waiting' | 'connected' | 'failed'

export interface RecoveryState {
  id: string
  phase: RecoveryPhase
  attempts: number
  error: string
  /** 下一次尝试的时间戳（毫秒），无计划时为 0 */
  nextAt: number
  connectedAt?: number
}

export interface RecoverySupervisorOptions {
  /** 真正执行一次重连；抛错表示失败。 */
  reconnect: (id: string, signal: AbortSignal, state: RecoveryState) => Promise<unknown>
  timer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  clear?: (handle: ReturnType<typeof setTimeout>) => void
  random?: () => number
  log?: (message: string) => void
  maxAttempts?: number
}

interface InternalState extends RecoveryState {
  promise?: Promise<unknown>
  settled?: boolean
  stopped?: boolean
  cancelled?: boolean
  timer?: ReturnType<typeof setTimeout>
  sleep?: { reject: (error: unknown) => void }
  controller?: AbortController
}

const describe = (error: unknown): string =>
  String((error as Error)?.message ?? error ?? '').trim() || '连接已断开'

/**
 * 单例式重连调度器：每个 targetId 一条状态机（connecting → waiting → failed），
 * 并发的恢复请求合并到同一个循环里。
 */
export class RecoverySupervisor {
  private readonly reconnect: RecoverySupervisorOptions['reconnect']
  private readonly timer: NonNullable<RecoverySupervisorOptions['timer']>
  private readonly clearTimer: NonNullable<RecoverySupervisorOptions['clear']>
  private readonly random: () => number
  private readonly log: (message: string) => void
  private readonly maxAttempts: number
  private readonly records = new Map<string, InternalState>()
  private disposed = false

  constructor(options: RecoverySupervisorOptions) {
    if (typeof options?.reconnect !== 'function') {
      throw new TypeError('RecoverySupervisor requires a reconnect function')
    }
    this.reconnect = options.reconnect
    this.timer = options.timer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimer = options.clear ?? ((handle) => clearTimeout(handle))
    this.random = options.random ?? Math.random
    this.log = options.log ?? (() => {})
    const max = options.maxAttempts ?? MAX_RECOVERY_ATTEMPTS
    if (!Number.isInteger(max) || max < 1) {
      throw new TypeError('RecoverySupervisor maxAttempts must be a positive integer')
    }
    this.maxAttempts = max
  }

  /** 某个 target 当前状态（从未尝试过则 undefined）。 */
  get(id: string): RecoveryState | undefined {
    const state = this.records.get(String(id))
    if (!state) return undefined
    const { id: key, phase, attempts, error, nextAt, connectedAt } = state
    return { id: key, phase, attempts, error, nextAt, connectedAt }
  }

  states(): RecoveryState[] {
    return [...this.records.keys()].map((id) => this.get(id)!).filter(Boolean)
  }

  /** 是否正在重试/连接中。 */
  busy(id: string): boolean {
    const state = this.records.get(String(id))
    return Boolean(state && (state.phase === 'connecting' || state.phase === 'waiting'))
  }

  /** 加入（或启动）某个 target 的恢复循环。 */
  run(id: string, options: { reason?: string; signal?: AbortSignal } = {}): Promise<unknown> {
    const key = String(id)
    if (this.disposed) return Promise.reject(permanentError('远程项目已卸载'))
    const existing = this.records.get(key)
    if (existing?.promise && !existing.settled) return existing.promise
    const state: InternalState = existing ?? { id: key, phase: 'connecting', attempts: 0, error: '', nextAt: 0 }
    state.phase = 'connecting'
    state.attempts = 0
    state.error = ''
    state.nextAt = 0
    state.settled = false
    state.stopped = false
    state.cancelled = false
    if (options.reason) state.error = describe(options.reason)
    this.records.set(key, state)
    const promise = this.loop(key, state, options.signal)
    state.promise = promise
    promise.then(
      () => {
        state.settled = true
      },
      () => {
        state.settled = true
      }
    )
    return promise
  }

  /** 忘记某个 target（用户主动断开 / 插件卸载）。 */
  stop(id: string, reason = '连接已停止'): void {
    const state = this.records.get(String(id))
    if (!state) return
    state.phase = 'failed'
    state.error = reason
    state.stopped = true
    state.settled = true
    if (state.timer !== undefined) {
      this.clearTimer(state.timer)
      state.timer = undefined
    }
    state.sleep?.reject(permanentError(reason))
    state.sleep = undefined
    state.controller?.abort(permanentError(reason))
  }

  /** 安静地忘记某个 target（连接已确认健康，不该再显示失败）。 */
  clear(id: string): void {
    const state = this.records.get(String(id))
    if (!state) return
    this.records.delete(String(id))
    state.cancelled = true
    state.stopped = true
    state.settled = true
    if (state.timer !== undefined) {
      this.clearTimer(state.timer)
      state.timer = undefined
    }
    state.sleep?.reject(permanentError('恢复连接已取消'))
    state.sleep = undefined
    state.controller?.abort(permanentError('恢复连接已取消'))
  }

  dispose(reason = '远程项目已卸载'): void {
    this.disposed = true
    for (const id of [...this.records.keys()]) this.stop(id, reason)
  }

  private async loop(key: string, state: InternalState, signal?: AbortSignal): Promise<unknown> {
    for (;;) {
      if (state.cancelled) return undefined
      if (state.stopped || this.disposed) throw permanentError(state.error || '连接已停止')
      state.attempts += 1
      state.phase = 'connecting'
      state.nextAt = 0
      const controller = new AbortController()
      state.controller = controller
      const abort = () => controller.abort(signal?.reason ?? permanentError('恢复连接已取消'))
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      try {
        const value = await this.reconnect(key, controller.signal, state)
        const used = state.attempts
        state.phase = 'connected'
        state.error = ''
        state.connectedAt = Date.now()
        state.stopped = false
        // 健康连接：下一轮恢复用全新预算
        state.attempts = 0
        state.nextAt = 0
        this.log('[remote-project] ' + key + ' 已恢复连接（第 ' + used + ' 次尝试）')
        return value
      } catch (error) {
        if (state.cancelled) return undefined
        if (state.stopped || this.disposed) throw permanentError(state.error || '连接已停止', error)
        if (!isTransientError(error)) {
          state.phase = 'failed'
          state.error = describe(error)
          this.log('[remote-project] ' + key + ' 无法自动恢复：' + state.error)
          throw error
        }
        if (state.attempts >= this.maxAttempts) {
          state.phase = 'failed'
          state.error =
            '已自动重试 ' +
            state.attempts +
            ' 次仍未恢复，已停止重连：' +
            describe(error) +
            '。请检查网络或容器状态后手动重连。'
          state.nextAt = 0
          this.log('[remote-project] ' + key + ' ' + state.error)
          throw permanentError(state.error, error)
        }
        state.phase = 'waiting'
        state.error = describe(error)
        const delay = backoffDelay(state.attempts - 1, this.random)
        state.nextAt = Date.now() + delay
        this.log(
          '[remote-project] ' +
            key +
            ' 第 ' +
            state.attempts +
            ' 次恢复失败（' +
            state.error +
            '），' +
            Math.round(delay / 1000) +
            's 后重试'
        )
        try {
          await this.sleep(delay, state, signal)
        } catch (error) {
          if (state.cancelled) return undefined
          throw error
        }
      } finally {
        signal?.removeEventListener('abort', abort)
        if (state.controller === controller) state.controller = undefined
      }
    }
  }

  private sleep(delay: number, state: InternalState, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        state.timer = undefined
        state.sleep = undefined
        signal?.removeEventListener('abort', abort)
        resolve()
      }
      const abort = () => {
        if (state.timer !== undefined) this.clearTimer(state.timer)
        state.timer = undefined
        state.sleep = undefined
        reject(signal?.reason ?? permanentError('恢复连接已取消'))
      }
      const timer = this.timer(done, delay)
      state.timer = timer
      state.sleep = { reject }
      ;(timer as { unref?: () => void })?.unref?.()
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
    })
  }
}
