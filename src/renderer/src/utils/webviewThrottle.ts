/**
 * 渲染层 webview 休眠上报（配合 src/main/webviewThrottle.ts）。
 *
 * 渲染层只负责上报「事实」：某个 guest 的 DOM 是否可见、标签是否勾了「不休眠」；
 * 「run 还是 sleep」由主进程用 @shared/webviewThrottle 的纯函数裁决（那里还能叠加
 * 主窗口失焦 / 最小化的判定，渲染层拿不到那个状态）。
 * 主进程裁决完通过 guest IPC 把休眠指令交给 src/preload/webview.ts 的计时器垫片。
 *
 * 两条纪律：
 *   1. **幂等**：状态没变绝不重复发 IPC（否则每次 layout 变化都会刷一遍通道）；
 *   2. **不销毁任何 webview**：这里只读 DOM 可见性并上报，绝不卸载 / 关闭标签。
 *
 * 可见性判定用 `Element.checkVisibility({ visibilityProperty: true })`——直接问浏览器
 * 「这个元素现在真的看得见吗」，而不是在 JS 里重算一遍 CSS class 条件（否则两处实现
 * 必然漂移：CenterPane 的 `.browser-panel-hidden` / `.standalone-hidden` /
 * `.browser-pane-hidden` / `.project-pane-hidden` 都靠 visibility/display 隐藏）。
 * 因为读的是 DOM 真相，所以必须在 DOM 更新之后（watchEffect flush: 'post'）调用。
 */
import { inject, type InjectionKey, type Ref } from 'vue'
import type { WebviewThrottleReport, WebviewThrottleSource } from '@shared/webviewThrottle'

export interface WebviewThrottleTarget {
  /** guest 的 webContents id（取不到就传 null，会被跳过） */
  webContentsId: number | null | undefined
  source: WebviewThrottleSource
  tabId: string
  /** 仅用于日志埋点 */
  host: string
  /** DOM 可见性（元素自身 + 祖先都没有被 visibility/display 隐藏） */
  visible: boolean
  /** 标签「不休眠」开关 */
  keepAwake: boolean
}

function send(report: WebviewThrottleReport): void {
  try {
    window.electronAPI?.reportWebviewThrottle?.(report)
  } catch {
    /* 上报失败不能影响 UI */
  }
}

/**
 * 取 `<webview>` guest 的 webContents id。
 * guest 尚未 attach / dom-ready 之前调用会抛异常，这里吞掉返回 null（等下一次 sync）。
 */
export function webviewGuestWebContentsId(el: unknown): number | null {
  if (!el) return null
  try {
    const fn = (el as { getWebContentsId?: () => number }).getWebContentsId
    if (typeof fn !== 'function') return null
    const id = fn.call(el)
    return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

/** 元素当前是否真的可见（自身 + 祖先都没有 visibility:hidden / display:none） */
export function isWebviewElementVisible(el: unknown): boolean {
  const node = el as (HTMLElement & {
    checkVisibility?: (options?: Record<string, boolean>) => boolean
  }) | null
  if (!node || typeof node !== 'object' || !node.isConnected) return false
  if (typeof node.checkVisibility === 'function') {
    return node.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
  }
  return node.getClientRects().length > 0
}

/**
 * 一个宿主组件（BrowserPanel / BrowserTab / 预览抽屉）各自持有一个 scope：
 * 用「当前仍挂载的全部 webview」全量同步，scope 自己负责识别消失的 guest 并上报 unmount。
 */
export function createWebviewThrottleScope(): {
  sync: (targets: WebviewThrottleTarget[]) => void
  dispose: () => void
} {
  // webContentsId → 上次上报的签名（含埋点字段，签名变了才发）
  const reported = new Map<number, string>()
  const meta = new Map<number, { source: WebviewThrottleSource; tabId: string; host: string }>()

  function reportUnmount(id: number): void {
    const m = meta.get(id)
    reported.delete(id)
    meta.delete(id)
    send({
      kind: 'unmount',
      webContentsId: id,
      source: m?.source ?? 'panel',
      tabId: m?.tabId ?? '',
      host: m?.host ?? ''
    })
  }

  function sync(targets: WebviewThrottleTarget[]): void {
    const seen = new Set<number>()
    for (const t of targets) {
      const id = t.webContentsId
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) continue
      seen.add(id)
      const visible = t.visible === true
      const keepAwake = t.keepAwake === true
      const sig = `${visible ? 1 : 0}|${keepAwake ? 1 : 0}|${t.source}|${t.tabId}|${t.host}`
      const prev = reported.get(id)
      if (prev === sig) continue
      reported.set(id, sig)
      meta.set(id, { source: t.source, tabId: t.tabId, host: t.host })
      send({
        kind: prev === undefined ? 'mount' : 'state',
        webContentsId: id,
        source: t.source,
        tabId: t.tabId,
        host: t.host,
        visible,
        keepAwake
      })
    }
    for (const id of [...reported.keys()]) {
      if (!seen.has(id)) reportUnmount(id)
    }
  }

  function dispose(): void {
    for (const id of [...reported.keys()]) reportUnmount(id)
  }

  return { sync, dispose }
}

/**
 * 「可能让 webview 的 DOM 可见性发生变化」的全局 epoch。
 * CenterPane 是唯一知道中心区当前显示谁的地方，由它 provide；消费者 inject 后把它
 * 读进 watchEffect，epoch 一变就重新用 checkVisibility() 量一遍。
 */
export const WEBVIEW_VISIBILITY_EPOCH: InjectionKey<Ref<unknown>> = Symbol('webviewVisibilityEpoch')

const staticEpoch = { value: 0 } as Ref<unknown>

export function useWebviewVisibilityEpoch(): Ref<unknown> {
  return inject<Ref<unknown>>(WEBVIEW_VISIBILITY_EPOCH, staticEpoch)
}
