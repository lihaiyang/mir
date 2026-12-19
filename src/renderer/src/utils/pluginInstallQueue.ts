/**
 * 插件安装队列（FIFO，并发度恒为 1）。
 *
 * 背景：插件市场 / Git / 目录三个安装入口最终都会落到主进程的写盘（`<userData>/plugins/<id>`）与
 * `plugins` 状态读写。以前前端用全局 `installingId` 单值做静默拦截，一个安装进行中点击另一个插件的
 * 安装会直接 early-return，界面毫无反馈（用户感知为「点了没反应」）。
 *
 * 现在改为：任意入口触发的安装都先入队（per-plugin 状态 queued / installing），由泵函数保证
 * 同一时刻只有一个安装真正在执行；单项失败只回调 `onError` 并继续跑下一个，不阻塞队列。
 *
 * 本模块刻意保持纯 TypeScript（不依赖 Vue / window），便于在 selftest 里用注入的 installer 做单测。
 */

export type PluginInstallState = 'queued' | 'installing'

export interface PluginInstallQueueOptions {
  /** 任意条目状态变化时回调（传入的是状态表的副本，可直接赋给 Vue ref）。 */
  onStateChange?: (states: Record<string, PluginInstallState>) => void
  /** 某个安装任务抛错时回调；队列会继续执行后续任务。 */
  onError?: (id: string, error: unknown) => void
}

export interface PluginInstallQueue {
  /** 入队；同 id 已在队列或正在安装时返回 false（幂等去重，不重复入队）。 */
  enqueue: (id: string, task: () => Promise<void> | void) => boolean
  /** 该 id 是否处于 queued / installing。 */
  isPending: (id: string) => boolean
  /** 该 id 当前状态，未排队时为 null。 */
  stateOf: (id: string) => PluginInstallState | null
  /** 状态表副本。 */
  states: () => Record<string, PluginInstallState>
  /** 队列里等待执行（不含正在执行）的任务数。 */
  queuedCount: () => number
  /** 队列彻底空闲（无等待、无执行中）时 resolve。 */
  whenIdle: () => Promise<void>
}

interface QueueItem {
  id: string
  task: () => Promise<void> | void
}

export function createPluginInstallQueue(options: PluginInstallQueueOptions = {}): PluginInstallQueue {
  const queue: QueueItem[] = []
  const states: Record<string, PluginInstallState> = {}
  let pumping = false
  let idleWaiters: Array<() => void> = []

  function emit(): void {
    options.onStateChange?.({ ...states })
  }

  function flushIdleWaiters(): void {
    if (pumping || queue.length > 0) return
    const waiters = idleWaiters
    idleWaiters = []
    for (const w of waiters) w()
  }

  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      while (queue.length > 0) {
        const item = queue.shift() as QueueItem
        states[item.id] = 'installing'
        emit()
        try {
          // 必须 await：并发度恒为 1 的关键。去掉 await 会让后面的任务与当前任务并发起跑。
          await item.task()
        } catch (error) {
          try {
            options.onError?.(item.id, error)
          } catch {
            // onError 回调自身抛错绝不能打断 pump（否则后续任务会永久卡在 queued，按钮一直禁用）。
          }
        } finally {
          delete states[item.id]
          emit()
        }
      }
    } finally {
      pumping = false
      flushIdleWaiters()
    }
  }

  function enqueue(id: string, task: () => Promise<void> | void): boolean {
    // 幂等去重：同 id 已在排队或安装中则忽略本次点击。
    if (Object.prototype.hasOwnProperty.call(states, id)) return false
    states[id] = 'queued'
    queue.push({ id, task })
    emit()
    void pump()
    return true
  }

  return {
    enqueue,
    isPending: (id) => Object.prototype.hasOwnProperty.call(states, id),
    stateOf: (id) => states[id] ?? null,
    states: () => ({ ...states }),
    queuedCount: () => queue.length,
    whenIdle: () => {
      if (!pumping && queue.length === 0) return Promise.resolve()
      return new Promise<void>((res) => {
        idleWaiters.push(res)
      })
    }
  }
}

export interface PluginInstallFeedback {
  success: boolean
  text: string
}

export interface PluginInstallFeedbackState {
  /** 当前反馈区展示的那一条。 */
  message: PluginInstallFeedback | null
  /** 已在同批排队中出现、但仍需在后续成功提示里带出的失败文案（按时间顺序、去重）。 */
  failures: string[]
}

/**
 * 合并「安装成功 / 失败」反馈，避免同批排队里 A 失败被紧接的 B 成功静默覆盖：
 *  - 失败：记入 failures 并展示该失败；
 *  - 成功且 failures 未空：合并成一条纯文字「<成功文案>；✗ <失败1>；✗ <失败2>」，失败列表保留到成功提示被消费掉；
 *  - 成功且无遗留失败：原文案。
 */
export function applyInstallFeedback(
  state: PluginInstallFeedbackState,
  event: PluginInstallFeedback
): PluginInstallFeedbackState {
  if (!event.success) {
    const failures = state.failures.includes(event.text)
      ? state.failures
      : [...state.failures, event.text]
    return { message: { success: false, text: event.text }, failures }
  }
  if (state.failures.length === 0) {
    return { message: { success: true, text: event.text }, failures: [] }
  }
  const merged = `${event.text}；${state.failures.map((f) => `✗ ${f}`).join('；')}`
  return { message: { success: true, text: merged }, failures: state.failures }
}
