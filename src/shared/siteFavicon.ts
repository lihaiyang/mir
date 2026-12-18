/**
 * 站点 favicon 兜底抓取的共享纯逻辑（主进程用，自测脚本也直接跑这一份）。
 *
 * 安全红线（硬约束，任何改动都不得突破）：
 * - **只允许访问站点自身的 origin**：`faviconRequestUrl()` 只接受 http(s) URL，
 *   解析出 origin 后固定拼 `/favicon.ico`。不接受调用方传入整串地址，也绝不拼
 *   任何第三方 favicon 服务（内网域名外发是绝对禁止的）。
 * - **体积纪律**：单文件 ≤ 64KB，只接受 png / ico / svg / jpeg 四种真实图片
 *   （按魔数嗅探，不信任 Content-Type —— 很多站点对 /favicon.ico 返回 200 + HTML）。
 */

export const FAVICON_MAX_BYTES = 64 * 1024
export const FAVICON_MAX_ENTRIES = 200
export const FAVICON_TIMEOUT_MS = 2500
export const FAVICON_FAILURE_TTL_MS = 24 * 60 * 60 * 1000

export interface FaviconSniffResult {
  mime: string
  ext: string
}

/** origin → `${origin}/favicon.ico`；非 http(s) 一律返回 ''。 */
export function faviconRequestUrl(rawUrl: string): string {
  const raw = (rawUrl || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    if (!u.hostname) return ''
    return `${u.origin}/favicon.ico`
  } catch {
    return ''
  }
}

/** 缓存键：只按 host（同 host 不同端口/协议视为同一站点图标）。 */
export function faviconHostOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false
  }
  return true
}

/**
 * 按魔数识别图片类型；识别不出（典型：200 OK 的 HTML 错误页）返回 null。
 * 白名单固定为 ico / png / jpeg / svg。
 */
export function sniffFaviconType(bytes: Uint8Array): FaviconSniffResult | null {
  if (!bytes || bytes.length === 0) return null
  // ICO: 00 00 01 00
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return { mime: 'image/x-icon', ext: 'ico' }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: 'image/png', ext: 'png' }
  }
  // JPEG: FF D8 FF
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' }
  // SVG: 文本且前 512 字节内含 <svg
  const head = bytes.subarray(0, Math.min(bytes.length, 512))
  let text = ''
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(head).trimStart()
  } catch {
    text = ''
  }
  if (text.startsWith('<') && /<svg[\s>]/i.test(text)) return { mime: 'image/svg+xml', ext: 'svg' }
  return null
}

/** 数据是否适合作为图标缓存（体积 + 魔数双闸）。 */
export function isUsableFaviconPayload(bytes: Uint8Array | null | undefined): FaviconSniffResult | null {
  if (!bytes || bytes.length === 0 || bytes.length > FAVICON_MAX_BYTES) return null
  return sniffFaviconType(bytes)
}
