/**
 * 全局「实时耗时」心跳（渲染进程单例）。
 *
 * 背景：AcpChatTab 之前用一个 100ms 的 `setInterval` 写入响应式 `liveNow`，模板里的
 * `stepBlockDurationMs` / `formatDuration` / `stepRenderRows` 都依赖它，于是每 100ms 触发一次
 * 整个聊天表格的 render + 全量 vnode diff，并每次重新分配 stepRenderRows 的 Map/数组。
 *
 * 现在把「正在运行的步骤耗时」这个高频变化点隔离到 LiveStepDuration 小组件里，并共用这里的
 * 唯一一条定时器：
 * - 任意时刻最多只有 1 个 setInterval（而不是每个活跃耗时各一个）；
 * - 没有任何订阅者时定时器立刻停掉，不留悬挂定时器；
 * - 心跳 500ms：`formatDuration` 只显示到 0.1s，秒级显示不需要 100ms 精度，
 *   而 500ms 又能让「第一秒」不至于看上去卡住不动。
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'

/** 心跳间隔（ms）：秒级/0.1 秒级显示足够，且显著降低重渲染频率。 */
export const LIVE_CLOCK_TICK_MS = 500

type LiveClockListener = (now: number) => void

const listeners = new Set<LiveClockListener>()
let timer: ReturnType<typeof setInterval> | null = null

function startTimer(): void {
  if (timer !== null) return
  timer = setInterval(() => {
    if (listeners.size === 0) {
      stopTimer()
      return
    }
    const now = Date.now()
    // 复制一份再遍历，避免回调内部退订导致遍历错乱
    for (const listener of [...listeners]) listener(now)
  }, LIVE_CLOCK_TICK_MS)
}

function stopTimer(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

/** 订阅全局心跳，返回退订函数（退订到 0 个订阅者时自动停表）。 */
export function subscribeLiveClock(listener: LiveClockListener): () => void {
  listeners.add(listener)
  startTimer()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) stopTimer()
  }
}

/** 当前活跃订阅数（自测/调试用）。 */
export function liveClockListenerCount(): number {
  return listeners.size
}

/** 当前是否已经挂起心跳定时器（自测/调试用）。 */
export function isLiveClockRunning(): boolean {
  return timer !== null
}

/**
 * 只在 `active()` 为真时订阅全局心跳；为假时立即退订，返回的 ref 不再变化。
 *
 * 作用域销毁（组件卸载）时自动退订，不会泄漏定时器。
 */
export function useLiveNow(active: () => boolean): Readonly<Ref<number>> {
  const liveNow = ref(Date.now())
  let unsubscribe: (() => void) | null = null

  const sync = (on: boolean): void => {
    if (on) {
      if (unsubscribe) return
      liveNow.value = Date.now()
      unsubscribe = subscribeLiveClock((value) => {
        liveNow.value = value
      })
    } else if (unsubscribe) {
      unsubscribe()
      unsubscribe = null
    }
  }

  watch(active, (on) => sync(Boolean(on)), { immediate: true })
  onScopeDispose(() => sync(false))

  return liveNow as Readonly<Ref<number>>
}
