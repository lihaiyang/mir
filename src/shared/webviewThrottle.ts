/**
 * webview 节流决策（纯函数，主进程 / 渲染层 / selftest 共用）。
 *
 * 背景：主进程过去对所有 `<webview>` guest 强制 `backgroundThrottling = false`，
 * 隐藏标签页也全速跑定时器/rAF，18 个 renderer 进程里 5 个隐藏 guest 常年吃
 * 5–10% CPU。现在改成「默认允许后台节流」，只对**可见**或勾了「不休眠」的标签
 * 关闭节流（`webContents.setBackgroundThrottling(false)`）。
 *
 * 真值表（可见性 × 不休眠 → 是否全速）：
 *
 *   | 可见 | 不休眠 | 结果                     |
 *   |------|--------|--------------------------|
 *   | 是   | 否     | 全速（可见页面本来就不节流） |
 *   | 是   | 是     | 全速                     |
 *   | 否   | 是     | 全速（后台也不降频）        |
 *   | 否   | 否     | 允许节流（Chromium 默认）   |
 *
 * 「可见」= webview 元素自身及祖先都没有被 visibility/display 隐藏，
 * 且主窗口处于前台（失焦 / 最小化 / 隐藏都按不可见处理，由主进程裁决）。
 */

/** webview 宿主来源（只用于日志埋点与排障，不参与决策） */
export type WebviewThrottleSource = 'panel' | 'standalone' | 'preview'

export const WEBVIEW_THROTTLE_SOURCES: readonly WebviewThrottleSource[] = [
  'panel',
  'standalone',
  'preview'
]

/**
 * 渲染层 → 主进程的节流状态上报。
 * - `mount`：guest 首次上报（埋点 mount + 应用状态）
 * - `state`：可见性 / 不休眠开关变化（只应用状态）
 * - `unmount`：guest 已卸载（埋点 unmount + 清理映射）
 */
export interface WebviewThrottleReport {
  kind: 'mount' | 'state' | 'unmount'
  webContentsId: number
  source: WebviewThrottleSource
  tabId: string
  host: string
  visible?: boolean
  keepAwake?: boolean
}

/** 标签「不休眠」字段归一：只有严格 `true` 才是勾选（脏数据一律当未勾选=允许节流） */
export function normalizeKeepAwake(raw: unknown): boolean {
  return raw === true
}

/** 可见性归一：非 `true` 一律按不可见（保守 → 允许节流） */
export function normalizeVisible(raw: unknown): boolean {
  return raw === true
}

/** 该 guest 是否需要全速（= 关闭后台节流） */
export function shouldRunFullSpeed(visible: unknown, keepAwake: unknown): boolean {
  return normalizeVisible(visible) || normalizeKeepAwake(keepAwake)
}

/**
 * 传给 `webContents.setBackgroundThrottling()` 的取值。
 * `true` = 允许节流（隐藏时降频，Chromium 默认）；`false` = 全速。
 */
export function allowBackgroundThrottle(visible: unknown, keepAwake: unknown): boolean {
  return !shouldRunFullSpeed(visible, keepAwake)
}

/** 从 URL 取 host 用于日志（只对 http/https 网页给 host；mir:// 等内部 scheme / 非法 URL 一律空串，绝不抛异常） */
export function hostOfUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : ''
  } catch {
    return ''
  }
}

function normalizeSource(raw: unknown): WebviewThrottleSource {
  return (WEBVIEW_THROTTLE_SOURCES as readonly string[]).includes(raw as string)
    ? (raw as WebviewThrottleSource)
    : 'panel'
}

/**
 * 校验并归一化渲染层上报（IPC 边界：非法输入直接返回 null 丢弃，
 * 绝不让脏数据污染 guest 映射表）。
 */
export function normalizeThrottleReport(raw: unknown): WebviewThrottleReport | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const kind = obj.kind
  if (kind !== 'mount' && kind !== 'state' && kind !== 'unmount') return null
  const id = obj.webContentsId
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null
  return {
    kind,
    webContentsId: id,
    source: normalizeSource(obj.source),
    tabId: typeof obj.tabId === 'string' ? obj.tabId : '',
    host: typeof obj.host === 'string' ? obj.host : '',
    visible: normalizeVisible(obj.visible),
    keepAwake: normalizeKeepAwake(obj.keepAwake)
  }
}

/** 埋点日志行（`[webview-lifecycle]` 前缀，字段固定顺序便于 grep） */
export function formatThrottleLogLine(
  event: 'mount' | 'unmount' | 'throttle-on' | 'throttle-off',
  info: { source: string; tabId?: string; host?: string; webContentsId?: number }
): string {
  return (
    `[webview-lifecycle] ${event}` +
    ` source=${info.source || 'panel'}` +
    ` tabId=${info.tabId || '-'}` +
    ` host=${info.host || '-'}` +
    ` webContentsId=${info.webContentsId ?? '-'}`
  )
}
