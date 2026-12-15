export type ProxyMode = 'direct' | 'system' | 'custom'
export type ProxyProtocol = 'http' | 'https' | 'socks5' | 'socks4'

export interface NetworkProxyConfig {
  mode: ProxyMode
  protocol: ProxyProtocol
  host: string
  bypass: string
}

export interface ElectronProxyConfig {
  mode: 'direct' | 'system' | 'fixed_servers'
  proxyRules?: string
  proxyBypassRules?: string
}

export interface ParsedProxyEndpoint {
  protocol: ProxyProtocol
  host: string
  hostname: string
  port: number
}

export const DEFAULT_PROXY_BYPASS = 'localhost,127.0.0.1,<local>'

export const DEFAULT_NETWORK_PROXY_CONFIG: NetworkProxyConfig = {
  mode: 'system',
  protocol: 'http',
  host: '',
  bypass: DEFAULT_PROXY_BYPASS
}

/**
 * 「绕过地址（noProxy）」的分隔符集合。
 *
 * 存储层 canonical 形式始终是英文逗号分隔，但用户输入/粘贴可能带换行或分号，
 * 所以解析侧统一按 `[,\n;]+` 切分（与 `toElectronProxyConfig` / `buildProxyEnv` 一致）。
 */
const BYPASS_SPLIT_RE = /[,\n;]+/

const VALID_MODES = new Set<ProxyMode>(['direct', 'system', 'custom'])
const VALID_PROTOCOLS = new Set<ProxyProtocol>(['http', 'https', 'socks5', 'socks4'])

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy'
] as const

/**
 * 解析用户输入的代理地址或完整 URL（例如 `http://127.0.0.1:7899`、`socks5://127.0.0.1:7899` 或 `127.0.0.1:7899`）。
 * 返回识别到的协议（若有）和去掉协议前缀、尾部斜杠后的 `host:port`。
 */
export function parseProxyInput(
  rawInput: string,
  fallbackProtocol: ProxyProtocol = 'http'
): { protocol: ProxyProtocol; host: string; protocolDetected: boolean } {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return { protocol: fallbackProtocol, host: '', protocolDetected: false }
  }

  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1].toLowerCase()
    const rest = schemeMatch[2].replace(/\/+$/, '').trim()
    let protocol = fallbackProtocol
    let protocolDetected = false
    if (rawScheme === 'socks' || rawScheme === 'socks5h') {
      protocol = 'socks5'
      protocolDetected = true
    } else if (rawScheme === 'socks4a') {
      protocol = 'socks4'
      protocolDetected = true
    } else if (VALID_PROTOCOLS.has(rawScheme as ProxyProtocol)) {
      protocol = rawScheme as ProxyProtocol
      protocolDetected = true
    }
    return { protocol, host: rest, protocolDetected }
  }

  return {
    protocol: fallbackProtocol,
    host: trimmed.replace(/\/+$/, ''),
    protocolDetected: false
  }
}

/**
 * 把「绕过地址」文本拆成规则列表：按 `,` / `\n` / `;` 切分 → 去首尾空白 → 去空项 →
 * 保序去重（域名大小写不敏感，保留第一次出现的原始写法）。
 */
export function parseBypassList(raw: string): string[] {
  if (typeof raw !== 'string' || !raw) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(BYPASS_SPLIT_RE)) {
    const item = part.trim()
    if (!item) continue
    const key = item.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 把规则列表写回 canonical 字符串（英文逗号分隔、无空项、已去重）。 */
export function formatBypassList(list: readonly string[]): string {
  if (!Array.isArray(list)) return ''
  return parseBypassList(list.join(',')).join(',')
}

/**
 * 规范化一段「绕过地址」文本：`parseBypassList` + `formatBypassList` 的组合。
 *
 * 空串/纯分隔符输入会规范化为空串（保持「不绕过任何地址」语义），
 * 不会被默认值覆盖；`normalizeBypassString(DEFAULT_PROXY_BYPASS)` 是不动点。
 */
export function normalizeBypassString(raw: string): string {
  return formatBypassList(parseBypassList(raw))
}

function isValidBypassPort(text: string): boolean {
  if (!/^\d{1,5}$/.test(text)) return false
  const port = Number(text)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function isValidBypassIPv4(text: string): boolean {
  const parts = text.split('.')
  if (parts.length !== 4) return false
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** 宽松 IPv6 / IPv6 CIDR 主体校验：允许 `::`、`[::1]` 与末位内嵌 IPv4。 */
function isValidBypassIPv6(text: string): boolean {
  const s = text.trim()
  if (!s) return false
  if (s === '::') return true
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return false
  if (!s.includes(':')) return false
  const halves = s.split('::')
  if (halves.length > 2) return false
  const groups: string[] = []
  for (const half of halves) {
    if (!half) continue
    groups.push(...half.split(':'))
  }
  if (groups.length === 0 || groups.length > 8) return false
  return groups.every((g, i) => {
    if (g.includes('.')) return i === groups.length - 1 && isValidBypassIPv4(g)
    return /^[0-9a-fA-F]{1,4}$/.test(g)
  })
}

function isValidBypassHostname(text: string): boolean {
  let host = text
  if (host.startsWith('*.')) host = host.slice(2)
  else if (host.startsWith('.')) host = host.slice(1)
  if (!host || host.startsWith('.') || host.endsWith('.')) return false
  return host.split('.').every((label) => /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/i.test(label))
}

/**
 * 「绕过地址」单条规则的宽松白名单校验（仅用于 UI 行内提示，不阻塞保存）。
 *
 * 放行：`<local>`、`localhost`、`example.com`、`.example.com`、`*.example.com`、
 * IPv4 / IPv6、IPv4 / IPv6 CIDR，以及可选的 `:port`。
 * 拒绝：空串不算非法；含空白、含 `://`、非 CIDR 的 `/`、纯 `.` / `*` 通配。
 */
export function isValidBypassEntry(raw: string): boolean {
  const s = (raw ?? '').trim()
  if (!s) return true
  if (/\s/.test(s)) return false
  if (s.includes('://')) return false
  if (s.toLowerCase() === '<local>') return true
  if (/^[.*]+$/.test(s)) return false

  const slash = s.indexOf('/')
  if (slash !== -1) {
    const base = s.slice(0, slash)
    const maskText = s.slice(slash + 1)
    if (!base || !/^\d{1,3}$/.test(maskText)) return false
    const bracketed = base.startsWith('[') && base.endsWith(']')
    const body = bracketed ? base.slice(1, -1) : base
    if (body.includes(':')) {
      return isValidBypassIPv6(body) && Number(maskText) <= 128
    }
    return isValidBypassIPv4(body) && Number(maskText) <= 32
  }

  // 带方括号的 IPv6，可跟端口：`[::1]` / `[::1]:8080`
  if (s.startsWith('[')) {
    const m = s.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/)
    if (!m) return false
    if (!isValidBypassIPv6(m[1])) return false
    if (m[2] && !isValidBypassPort(m[2])) return false
    return true
  }

  // 不带括号的裸 IPv6（多个冒号，此时不允许再跟端口）
  if (s.indexOf(':') !== s.lastIndexOf(':')) {
    return isValidBypassIPv6(s)
  }

  const colon = s.indexOf(':')
  const host = colon === -1 ? s : s.slice(0, colon)
  const port = colon === -1 ? '' : s.slice(colon + 1)
  if (port && !isValidBypassPort(port)) return false
  if (!host) return false
  if (isValidBypassIPv4(host)) return true
  return isValidBypassHostname(host)
}

export function normalizeProxyConfig(raw: unknown): NetworkProxyConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NETWORK_PROXY_CONFIG }
  }
  const obj = raw as Record<string, unknown>
  const mode: ProxyMode =
    typeof obj.mode === 'string' && VALID_MODES.has(obj.mode as ProxyMode)
      ? (obj.mode as ProxyMode)
      : DEFAULT_NETWORK_PROXY_CONFIG.mode

  let protocol: ProxyProtocol =
    typeof obj.protocol === 'string' && VALID_PROTOCOLS.has(obj.protocol as ProxyProtocol)
      ? (obj.protocol as ProxyProtocol)
      : DEFAULT_NETWORK_PROXY_CONFIG.protocol

  // 兼容传入 host 或 url 字段
  const rawHostValue =
    typeof obj.host === 'string' && obj.host.trim()
      ? obj.host
      : typeof obj.url === 'string'
        ? obj.url
        : ''

  const parsed = parseProxyInput(rawHostValue, protocol)
  if (parsed.protocolDetected) {
    protocol = parsed.protocol
  }

  // 空串保持空串（= 不绕过任何地址），只有字段缺失/非字符串才回落默认值。
  const bypass =
    typeof obj.bypass === 'string'
      ? normalizeBypassString(obj.bypass)
      : DEFAULT_PROXY_BYPASS

  return {
    mode,
    protocol,
    host: parsed.host,
    bypass
  }
}

/**
 * 解析自定义代理的 host/port（用于校验和 TCP 握手探测）。
 * 支持 `127.0.0.1:7899`、`[::1]:7899`、`user:pass@127.0.0.1:7899` 或完整 URL。
 */
export function parseProxyEndpoint(config: NetworkProxyConfig): ParsedProxyEndpoint | null {
  const normalized = normalizeProxyConfig(config)
  if (!normalized.host) return null

  const candidateUrl = `${normalized.protocol}://${normalized.host}`
  try {
    const u = new URL(candidateUrl)
    const hostname = u.hostname.replace(/^\[|\]$/g, '')
    if (!hostname) return null
    const port = u.port
      ? Number(u.port)
      : normalized.protocol === 'https'
        ? 443
        : normalized.protocol === 'http'
          ? 80
          : 1080
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      protocol: normalized.protocol,
      host: normalized.host,
      hostname,
      port
    }
  } catch {
    return null
  }
}

export function buildProxyUrl(config: NetworkProxyConfig): string {
  const normalized = normalizeProxyConfig(config)
  if (!normalized.host) return ''
  return `${normalized.protocol}://${normalized.host}`
}

export function toElectronProxyConfig(config: NetworkProxyConfig): ElectronProxyConfig {
  const normalized = normalizeProxyConfig(config)
  if (normalized.mode === 'direct') {
    return { mode: 'direct' }
  }
  if (normalized.mode === 'system') {
    return { mode: 'system' }
  }

  const proxyUrl = buildProxyUrl(normalized)
  if (!proxyUrl) {
    return { mode: 'system' }
  }

  const bypassRules = formatBypassList(parseBypassList(normalized.bypass))

  const result: ElectronProxyConfig = {
    mode: 'fixed_servers',
    proxyRules: proxyUrl
  }
  if (bypassRules) {
    result.proxyBypassRules = bypassRules
  }
  return result
}

export function buildProxyEnv(
  config: NetworkProxyConfig,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const normalized = normalizeProxyConfig(config)
  const env: NodeJS.ProcessEnv = { ...baseEnv }

  if (normalized.mode === 'system') {
    return env
  }

  if (normalized.mode === 'direct') {
    for (const key of PROXY_ENV_KEYS) {
      delete env[key]
    }
    return env
  }

  const proxyUrl = buildProxyUrl(normalized)
  if (!proxyUrl) {
    return env
  }

  env.ALL_PROXY = proxyUrl
  env.all_proxy = proxyUrl
  env.HTTP_PROXY = proxyUrl
  env.http_proxy = proxyUrl
  env.HTTPS_PROXY = proxyUrl
  env.https_proxy = proxyUrl

  // NO_PROXY 是给各语言 HTTP 客户端读的环境变量，只有 Chromium 认识 `<local>`，
  // 写进去会让 curl / Node 之类的客户端把它当普通域名，所以这里剔掉。
  // 大小写不敏感：`<LOCAL>` / `<Local>` 同样剔除。
  const noProxy = parseBypassList(normalized.bypass)
    .filter((s) => s.toLowerCase() !== '<local>')
    .join(',')

  if (noProxy) {
    env.NO_PROXY = noProxy
    env.no_proxy = noProxy
  } else {
    delete env.NO_PROXY
    delete env.no_proxy
  }

  return env
}
