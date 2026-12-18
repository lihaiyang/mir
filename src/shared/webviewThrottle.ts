/**
 * webview 休眠决策（纯函数，主进程 / 渲染层 / selftest 共用）。
 *
 * 背景：主进程过去对所有 `<webview>` guest 强制 `backgroundThrottling = false`，
 * 隐藏标签页也全速跑定时器/rAF，18 个 renderer 进程里 5 个隐藏 guest 常年 5–10% CPU。
 *
 * 实测结论（用 /tmp 里的 Electron 探针跑出来的，见结单数据表）：
 *   1. Electron 会接管 webview guest 的 Page Visibility：`document.hidden/visibilityState`
 *      由建 guest 时的 `hiddenPage` webPreference + 内部 IPC `GUEST_INSTANCE_VISIBILITY_CHANGE`
 *      驱动，**只跟窗口可见性走，`<webview>` 元素的 CSS `visibility:hidden` 不会让 guest 变 hidden**。
 *      所以 `webContents.setBackgroundThrottling(true)` 对隐藏的 MIR 标签页**完全无效**
 *      （探针：setInterval 仍 62Hz）。
 *   2. 反过来，`setBackgroundThrottling(false)` 是**不可逆**的：设过之后即使再设回 true，
 *      guest 也会一直按 120Hz 跑 rAF（探针：rAF 0 → 121Hz，CPU 2.0% → 7.5%，设回 true 不回退）。
 *      这正是原来「每个 webview 都 backgroundThrottling=false」时隐藏标签页烧 CPU 的主因。
 *   3. CDP `Page.setWebLifecycleState({state:'frozen'})` 只在页面**内部可见性为 hidden** 时生效；
 *      对内部可见的 guest 返回 ok 但**毫无效果**（探针：计时器仍 62Hz、CPU 5.9%）。
 *   4. 真正有效且不影响「切回不重载」的做法：**绝不调 setBackgroundThrottling**（让隐藏元素自然
 *      不合成 → rAF=0），再加一层**页面内计时器休眠**（webview preload 在主世界先于页面脚本
 *      挂钩 setTimeout/setInterval：休眠时取消原生定时器、唤醒时按原周期重新挂上）。
 *      探针：休眠中 CPU 0.0% / wakeups 0 / 定时器 0Hz，唤醒后 62.8Hz 恢复，
 *      DOM/滚动/表单/loadId 全保留，无 reload、无 navigation。
 *
 * 真值表（可见性 × 不休眠 → 运行模式）：
 *
 *   | 可见 | 不休眠 | 模式    | 说明                                   |
 *   |------|--------|---------|----------------------------------------|
 *   | 是   | 否     | run     | 可见页面全速（本来就不节流/不冻结）        |
 *   | 是   | 是     | run     | 同上                                   |
 *   | 否   | 是     | run     | 后台也不休眠（轮询/心跳继续跑）            |
 *   | 否   | 否     | sleep   | 休眠：页面定时器挂起（rAF 本来就不跑）      |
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

/** guest 运行模式：`run` = 全速；`sleep` = 页面定时器挂起（不休眠未勾选 + 不可见） */
export type WebviewActivityMode = 'run' | 'sleep'

/** 主进程 → guest preload：休眠/唤醒指令（guest 侧 preload 挂监听） */
export const WEBVIEW_SLEEP_CHANNEL = 'mir:webview-sleep'
/** guest preload → 主进程（同步）：这个 guest 当前是否该休眠（页面脚本跑起来之前就要知道） */
export const WEBVIEW_SLEEP_STATE_CHANNEL = 'mir:webview-sleep-state'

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
  /** 兜底用的 host（主进程优先用 guest 自己的 URL 取 host） */
  host: string
  visible?: boolean
  keepAwake?: boolean
}

/** 标签「不休眠」字段归一：只有严格 `true` 才是勾选（脏数据一律当未勾选=允许休眠） */
export function normalizeKeepAwake(raw: unknown): boolean {
  return raw === true
}

/** 可见性归一：非 `true` 一律按不可见（保守 → 可以休眠） */
export function normalizeVisible(raw: unknown): boolean {
  return raw === true
}

/** 该 guest 是否需要全速（可见 或 勾了不休眠） */
export function shouldRunFullSpeed(visible: unknown, keepAwake: unknown): boolean {
  return normalizeVisible(visible) || normalizeKeepAwake(keepAwake)
}

/** 真值表本体：可见性 × 不休眠 → 运行模式 */
export function decideActivityMode(visible: unknown, keepAwake: unknown): WebviewActivityMode {
  return shouldRunFullSpeed(visible, keepAwake) ? 'run' : 'sleep'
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

export type WebviewLogEvent = 'mount' | 'unmount' | 'sleep' | 'wake'

/** 埋点日志行（`[webview-lifecycle]` 前缀，字段固定顺序便于 grep） */
export function formatThrottleLogLine(
  event: WebviewLogEvent,
  info: { source?: string; tabId?: string; host?: string; webContentsId?: number }
): string {
  return (
    `[webview-lifecycle] ${event}` +
    ` source=${info.source || 'panel'}` +
    ` tabId=${info.tabId || '-'}` +
    ` host=${info.host || '-'}` +
    ` webContentsId=${info.webContentsId ?? '-'}`
  )
}
