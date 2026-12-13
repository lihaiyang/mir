import net from 'node:net'
import { session } from 'electron'
import {
  buildProxyEnv,
  normalizeProxyConfig,
  parseProxyEndpoint,
  toElectronProxyConfig,
  type NetworkProxyConfig
} from '../shared/proxy'
import { getStore } from './store'

export interface ProxyTestResult {
  ok: boolean
  tcpOk: boolean
  latencyMs?: number
  status?: number
  error?: string
}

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

// 启动时记录宿主机原始代理环境变量，供切回 system 模式时恢复
const initialHostProxyEnv: Record<string, string | undefined> = {}
for (const key of PROXY_ENV_KEYS) {
  initialHostProxyEnv[key] = process.env[key]
}

let currentProxyConfig: NetworkProxyConfig = normalizeProxyConfig(undefined)

export function getCurrentProxyConfig(): NetworkProxyConfig {
  return { ...currentProxyConfig }
}

export function readStoredProxyConfig(): NetworkProxyConfig {
  try {
    const rawSettings = getStore().get('settings') as Record<string, unknown> | undefined
    return normalizeProxyConfig(rawSettings?.networkProxy)
  } catch {
    return normalizeProxyConfig(undefined)
  }
}

function syncProcessProxyEnv(config: NetworkProxyConfig): void {
  if (config.mode === 'system') {
    for (const key of PROXY_ENV_KEYS) {
      const original = initialHostProxyEnv[key]
      if (original === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = original
      }
    }
    return
  }

  const nextEnv = buildProxyEnv(config, initialHostProxyEnv)
  for (const key of PROXY_ENV_KEYS) {
    const val = nextEnv[key]
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
  }
}

export async function applyGlobalProxy(rawConfig?: unknown): Promise<NetworkProxyConfig> {
  const config = rawConfig !== undefined ? normalizeProxyConfig(rawConfig) : readStoredProxyConfig()
  currentProxyConfig = config

  syncProcessProxyEnv(config)

  const electronProxy = toElectronProxyConfig(config)
  const sessions = [
    session.defaultSession,
    session.fromPartition('persist:browser', { cache: true }),
    session.fromPartition('userscripts-anonymous')
  ]

  await Promise.all(
    sessions.map((ses) =>
      ses.setProxy(electronProxy).catch((err) => {
        console.warn('[proxy] failed to apply setProxy on session:', err)
      })
    )
  )

  return config
}

function testTcpConnectivity(hostname: string, port: number, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port })
    let settled = false

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (err) reject(err)
      else resolve()
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish())
    socket.once('timeout', () => finish(new Error(`TCP handshake timeout (${timeoutMs}ms)`)))
    socket.once('error', (err) => finish(err))
  })
}

export async function testNetworkProxy(rawConfig: unknown): Promise<ProxyTestResult> {
  const config = normalizeProxyConfig(rawConfig)
  let tcpOk = true

  if (config.mode === 'custom') {
    const endpoint = parseProxyEndpoint(config)
    if (!endpoint) {
      return {
        ok: false,
        tcpOk: false,
        error: 'Invalid proxy address (expected host:port, e.g. 127.0.0.1:7899)'
      }
    }

    try {
      await testTcpConnectivity(endpoint.hostname, endpoint.port, 2000)
    } catch (err) {
      return {
        ok: false,
        tcpOk: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  const probePartition = `proxy-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const probeSession = session.fromPartition(probePartition)
  const electronProxy = toElectronProxyConfig(config)

  const start = Date.now()
  try {
    await probeSession.setProxy(electronProxy)
    const testUrls = [
      'https://www.gstatic.com/generate_204',
      'https://cp.cloudflare.com/generate_204'
    ]
    let lastError: unknown = null

    for (const url of testUrls) {
      try {
        const res = await probeSession.fetch(url, {
          method: 'HEAD',
          signal: AbortSignal.timeout(5000)
        })
        const latencyMs = Date.now() - start
        if (res.ok || res.status === 204 || (res.status >= 200 && res.status < 400)) {
          return {
            ok: true,
            tcpOk,
            latencyMs,
            status: res.status
          }
        }
        lastError = new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim())
      } catch (err) {
        lastError = err
      }
    }

    return {
      ok: false,
      tcpOk,
      latencyMs: Date.now() - start,
      error: lastError instanceof Error ? lastError.message : String(lastError || 'Proxy probe failed')
    }
  } catch (err) {
    return {
      ok: false,
      tcpOk,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    void probeSession.clearStorageData().catch(() => {})
  }
}
