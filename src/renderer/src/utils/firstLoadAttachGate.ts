/**
 * 「首屏抓包」闸（渲染进程侧）：AI 新建的网页标签先挂 `about:blank`，等主进程
 * 在**登记时就把 CDP 附着做好**（`Network.enable` 已就绪）之后再放行首屏导航。
 *
 * 为什么需要这道闸：
 * 旧实现（已下线的后台隐藏 BrowserWindow）在导航前就 `ensureAttached`，所以首屏
 * 请求（文档本身、首屏 JS、首屏 XHR/fetch）全都进抓包缓冲区。统一到「`mir_open_web`
 * 开 mir-workspace 标签页 → 第一次 `mir_browser_*` 才按需 attach」之后，模型第一次
 * 调用工具时首屏请求早就发完了 —— 抓不到。
 *
 * 而「导航前 attach」在渲染侧只有一个可行时机：`#N → webContentsId` 的映射要等
 * `<webview>` 的 guest 起来（`dom-ready` / `webview.getWebContentsId()`）才存在，
 * 主进程在那之前根本碰不到这个 webContents。所以只能反着来：
 *
 *   1. AI 打开网页 → `armFirstLoadAttachGate(url)` 上闸（短 TTL，只消费一次）；
 *   2. `BrowserTab.vue` 挂载时 consume 到闸 → `<webview src="about:blank">`（不导航）；
 *   3. about:blank 的 `dom-ready` → 登记 `#N`（带 `attach: true`）→ 主进程附着并
 *      等 `Network.enable` 回执后才回 IPC；
 *   4. 渲染侧拿到返回值 → 放开闸 → 真正导航 → 首屏请求全部被捕获。
 *
 * 用户自己开的标签永远拿不到闸（没人给它 arm），行为完全不变。
 */

/** 闸的存活时间：AI 开标签到 `<webview>` 挂载只有毫秒级，留 5s 余量即可 */
const GATE_TTL_MS = 5000

interface ArmedGate {
  url: string
  at: number
}

let armed: ArmedGate | null = null

function normalize(url: string | null | undefined): string {
  const raw = (url || '').trim()
  if (!raw) return ''
  try {
    return new URL(raw).toString()
  } catch {
    return raw
  }
}

/**
 * 上闸：告诉 `BrowserTab.vue`，「接下来挂载的这个 URL 是 AI 新建的标签，首屏导航要等
 * 主进程 attach 完成」。只对**新标签**调用（复用已有标签的路径不导航，不需要闸）。
 */
export function armFirstLoadAttachGate(url: string | null | undefined): void {
  const target = normalize(url)
  armed = target ? { url: target, at: Date.now() } : null
}

/**
 * 挂牌（一次性）：`BrowserTab.vue` 挂载时问一句「我这个标签要不要延迟首屏导航」。
 * 命中即消费（同一个 URL 只生效一次），超时/不匹配则立刻返回 `false`，绝不让用户
 * 自己开的标签被延迟加载。
 */
export function consumeFirstLoadAttachGate(url: string | null | undefined): boolean {
  if (!armed) return false
  if (Date.now() - armed.at > GATE_TTL_MS) {
    armed = null
    return false
  }
  const target = normalize(url)
  if (!target || target !== armed.url) return false
  armed = null
  return true
}

/** 清空闸（自测 / 极端场景兜底）。 */
export function clearFirstLoadAttachGate(): void {
  armed = null
}

/** 自测用：等价于 clearFirstLoadAttachGate（命名与其它 selftest 的 __reset* 保持一致）。 */
export function __resetFirstLoadAttachGateForTest(): void {
  armed = null
}
