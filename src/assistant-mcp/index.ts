/**
 * Mir IDE 控制桥 stdio MCP Server 垫片。
 *
 * 由 MIR Harness（或任意支持 MCP 的 ACP Agent）作为 stdio MCP Server 拉起，
 * 将 `tools/list` 与 `tools/call` 转发给 Electron 主进程的本地 HTTP 控制桥。
 */
import { createInterface } from 'node:readline'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method: string
  params?: Record<string, unknown>
}

const CONTROL_URL = (process.env.MIR_CONTROL_URL || '').replace(/\/$/, '')
const CONTROL_TOKEN = process.env.MIR_CONTROL_TOKEN || ''
const SESSION_ROLE = process.env.MIR_SESSION_ROLE || ''

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function sendResult(id: number | string | null | undefined, result: unknown): void {
  if (id === undefined || id === null) return
  send({ jsonrpc: '2.0', id, result })
}

function sendError(id: number | string | null | undefined, code: number, message: string): void {
  if (id === undefined || id === null) return
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function callBridge<T = unknown>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  if (!CONTROL_URL) throw new Error('MIR_CONTROL_URL 未配置')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-mir-token': CONTROL_TOKEN
  }
  if (SESSION_ROLE) {
    headers['x-mir-role'] = SESSION_ROLE
  }
  const res = await fetch(`${CONTROL_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const payload = (await res.json()) as { ok?: boolean; data?: T; error?: string }
  if (!res.ok || payload.ok === false) {
    throw new Error(payload.error || `HTTP ${res.status}`)
  }
  return payload.data as T
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const { id, method, params } = req

  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mir-ide', version: '0.1.0' }
    })
    return
  }

  if (method === 'notifications/initialized') {
    return
  }

  if (method === 'ping') {
    sendResult(id, {})
    return
  }

  if (method === 'tools/list') {
    try {
      const tools = await callBridge<unknown[]>('/tools', 'GET')
      sendResult(id, { tools })
    } catch (err) {
      sendError(id, -32603, err instanceof Error ? err.message : String(err))
    }
    return
  }

  if (method === 'tools/call') {
    const name = typeof params?.name === 'string' ? params.name : ''
    const args = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
      string,
      unknown
    >
    try {
      const result = await callBridge<{ text: string; isError?: boolean }>('/call', 'POST', { name, arguments: args })
      sendResult(id, {
        content: [{ type: 'text', text: result.text }],
        isError: Boolean(result.isError)
      })
    } catch (err) {
      sendResult(id, {
        content: [{ type: 'text', text: `调用 mir-ide 工具失败：${err instanceof Error ? err.message : String(err)}` }],
        isError: true
      })
    }
    return
  }

  if (id !== undefined && id !== null) {
    sendError(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const req = JSON.parse(trimmed) as JsonRpcRequest
    void handleRequest(req)
  } catch {
    // ignore malformed line
  }
})
