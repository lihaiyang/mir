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

  const bypass =
    typeof obj.bypass === 'string'
      ? obj.bypass.trim()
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

  const bypassRules = normalized.bypass
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',')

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

  const noProxy = normalized.bypass
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '<local>')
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
