/**
 * 站点图标（favicon / 字母底板）共享纯函数 + 渲染侧取图标入口。
 *
 * 这里是全仓唯一一份 monogram 实现：BrowserPanel 的地址建议 / 常访问站点 / 书签，
 * 以及公共组件 <SiteIcon>（左栏网页与浏览器行、browser 标签）都从这里取。
 *
 * 三条纪律：
 * 1. **只允许从站点自身 origin 取图标**：`faviconUrlFor()` 按 URL 解析出 origin 后
 *    只拼 `${origin}/favicon.ico`；本文件不得出现任何第三方 favicon 服务域名。
 * 2. **持久化体积**：`isPersistableFavicon()` 只放行 `http(s)://` 形态，`data:` / `blob:`
 *    等内联大字符串一律不写进 store（config.json 不随浏览历史线性膨胀）。
 * 3. **静默降级**：取不到就返回 null，由 <SiteIcon> 退回字母底板 / globe 图标。
 */

/**
 * 低饱和调色板（8 色，HSL 手调：暗色 S 46% / 亮色 S 50%，白字对比度 ≥ 4.2 / ≥ 5.0）。
 * 真正的色值定义在 `assets/main.css` 的 `--site-badge-0..7`（暗色在 `:root`，
 * 亮色在 `[data-theme='light']`）；下面两个数组只是「文档 + 自测对照用」的副本，
 * 改动时两边必须同步（icon-system:selftest 会逐对断言）。
 */
export const BADGE_PALETTE_DARK = [
  '#5979c2', '#3c83a2', '#32887c', '#338a57',
  '#997538', '#bb6247', '#c1577b', '#9366c7'
]

export const BADGE_PALETTE_LIGHT = [
  '#476cc2', '#317693', '#297a70', '#2a7e4d',
  '#8c692f', '#ae553a', '#bf406a', '#8a55c6'
]

/**
 * CSS 令牌版本（长度 8，与上面两套一一对应）。
 * monogramColor() 返回的就是这里的 token —— 这样同一主机名的颜色映射跨会话稳定，
 * 且亮/暗主题自动切套（不用在 JS 里读主题）。
 */
export const BADGE_PALETTE = BADGE_PALETTE_DARK.map((_, i) => `var(--site-badge-${i})`)

/** 同一 seed 永远得到同一配色（纯函数，跨会话稳定）。 */
export function monogramColor(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  return BADGE_PALETTE[Math.abs(hash) % BADGE_PALETTE.length]
}

/** 取首个字符并大写（CJK / 数字原样保留）。取不到返回空串。 */
export function firstGlyph(text?: string): string {
  const s = (text || '').trim()
  if (!s) return ''
  return s.charAt(0).toUpperCase()
}

/** 从 URL 取主机名；非 http(s) / 非法 URL 返回 ''。 */
export function hostnameOf(url: string): string {
  const raw = (url || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname
  } catch {
    return ''
  }
}

/**
 * 展示用主机名（全仓唯一实现：browserHistory 重新导出同一份）。
 * 去 `www.`；`file://` 归为 `local`；解析不了则原样返回字符串。
 */
export function extractHostname(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') return 'local'
    return parsed.hostname.replace(/^www\./i, '') || rawUrl
  } catch {
    return rawUrl
  }
}

/** 站点 origin（`https://host[:port]`）；非 http(s) 返回 ''。 */
export function originOf(url: string): string {
  const raw = (url || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch {
    return ''
  }
}

/**
 * 兜底抓取地址：只拼站点自身 origin 的 `/favicon.ico`。
 * 绝不接受外部传入的整串地址，也绝不拼接任何第三方 favicon 服务。
 */
export function faviconUrlFor(url: string): string {
  const origin = originOf(url)
  return origin ? `${origin}/favicon.ico` : ''
}

/**
 * 只有 `http(s)://` 形态的 favicon 才允许写进持久化 store。
 * `data:`（page-favicon-updated 偶尔会给内联 base64）、`blob:`、`file:` 一律拒绝。
 */
export function isPersistableFavicon(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const v = raw.trim()
  if (!v) return false
  if (v.length > 2048) return false
  return /^https?:\/\//i.test(v)
}

/** 可以交给 `<img src>` 的值（http(s) 或内联 data:image）。 */
export function isRenderableFavicon(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const v = raw.trim()
  if (!v) return false
  return /^https?:\/\//i.test(v) || /^data:image\//i.test(v)
}

/**
 * 旧签名（标题优先）：BrowserPanel 地址建议 / 常访问站点沿用的一直是这一版，
 * 保持行为不变。
 */
export function urlMonogram(title: string, url: string): string {
  const host = extractHostname(url)
  const src = title && title !== url ? title : host || url
  return firstGlyph(src) || '?'
}

/** 书签方块字母：标题首字母优先，退回 URL 首字母。 */
export function bookmarkMonogram(bm: { title?: string; url?: string }): string {
  return firstGlyph(bm.title || bm.url || '?') || '?'
}

/**
 * <SiteIcon> 用：主机名首字母优先（忽略 `www.`），取不到退回标题首字母；
 * 都没有则返回 ''（调用方退回 globe 图标）。
 */
export function siteMonogram(url: string, title?: string): string {
  // 只认 http(s) 主机名：about:blank / data: 这类页面不应凭空长出一个字母
  const host = hostnameOf(url).replace(/^www\./i, '')
  return firstGlyph(host) || firstGlyph(title)
}

/* -------------------------------------------------------------------------- */
/* 渲染进程侧的取图标缓存（内存，不落盘）                                       */
/* -------------------------------------------------------------------------- */

interface MemoEntry {
  value: string | null
  at: number
}

/** 命中失败（null）后多久允许重试：主进程另有 24h host 级抑制，这里只防同会话风暴。 */
const NEGATIVE_TTL_MS = 5 * 60 * 1000
const MAX_MEMO_ENTRIES = 300

const memo = new Map<string, MemoEntry>()
const inflight = new Map<string, Promise<string | null>>()

function remember(origin: string, value: string | null): void {
  if (memo.size >= MAX_MEMO_ENTRIES) {
    const oldest = memo.keys().next().value
    if (typeof oldest === 'string') memo.delete(oldest)
  }
  memo.set(origin, { value, at: Date.now() })
}

/** 测试 / 退出登录等场景清空渲染侧缓存。 */
export function clearSiteFaviconMemo(): void {
  memo.clear()
  inflight.clear()
}

/**
 * 向主进程要一次站点自身 origin 的 favicon（主进程负责磁盘缓存、超时与失败抑制）。
 * 返回 data URL 或 null；任何异常都静默降级，不抛。
 */
export function requestSiteFavicon(url: string): Promise<string | null> {
  const origin = originOf(url)
  if (!origin) return Promise.resolve(null)

  const hit = memo.get(origin)
  if (hit) {
    if (hit.value !== null) return Promise.resolve(hit.value)
    if (Date.now() - hit.at < NEGATIVE_TTL_MS) return Promise.resolve(null)
  }

  const pending = inflight.get(origin)
  if (pending) return pending

  const bridge = (globalThis as { electronAPI?: { fetchSiteFavicon?: (u: string) => Promise<unknown> } })
    .electronAPI
  if (!bridge?.fetchSiteFavicon) {
    remember(origin, null)
    return Promise.resolve(null)
  }

  const p = Promise.resolve()
    .then(() => bridge.fetchSiteFavicon!(origin))
    .then((res) => {
      const value = typeof res === 'string' && isRenderableFavicon(res) ? res : null
      remember(origin, value)
      return value
    })
    .catch(() => {
      remember(origin, null)
      return null
    })
    .finally(() => {
      inflight.delete(origin)
    })

  inflight.set(origin, p)
  return p
}
