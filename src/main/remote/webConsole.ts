/**
 * 本地 Web/WS 控制台（局域网直连，无需自建中转服务器与域名）。
 *
 * 1. 在本地端口启动 HTTP + WebSocket 服务，托管移动端 H5 页面；
 * 2. 生成带鉴权 Token 的局域网地址与二维码，同网段手机浏览器扫码即可实时控制。
 */
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import QRCode from 'qrcode'
import { WebSocket, WebSocketServer } from 'ws'
import type { AcpEvent } from '../../shared/acp'
import type { WebTunnelPhase, WebTunnelStatusView } from '../../shared/remote'
import { renderMobilePage } from './mobilePage'

export interface WebConsoleServiceOptions {
  loadToken: () => string
  saveToken: (token: string) => void
  getMeta: () => { sessionId: string; agentId: string; cwd: string }
  onStatusChange: (status: WebTunnelStatusView) => void
  onInboundPrompt: (text: string) => Promise<void>
  onPermissionDecision: (requestId: string, optionId: string | null) => void
}

function firstLanIp(): string {
  const ifaces = os.networkInterfaces()
  for (const list of Object.values(ifaces)) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address
      }
    }
  }
  return '127.0.0.1'
}

export class WebConsoleService {
  private readonly opts: WebConsoleServiceOptions
  private server: http.Server | null = null
  private wss: WebSocketServer | null = null
  private clients = new Set<WebSocket>()
  private phase: WebTunnelPhase = 'idle'
  private port = 0
  private localUrl = ''
  private qr = ''
  private error = ''
  private token = ''

  constructor(opts: WebConsoleServiceOptions) {
    this.opts = opts
    const existing = opts.loadToken()
    this.token = existing || this.generateAndSaveToken()
  }

  private generateAndSaveToken(): string {
    const next = randomBytes(20).toString('hex')
    this.opts.saveToken(next)
    return next
  }

  private emitStatus(): void {
    this.opts.onStatusChange(this.statusView())
  }

  statusView(): WebTunnelStatusView {
    return {
      running: Boolean(this.server),
      phase: this.phase,
      port: this.port,
      localUrl: this.localUrl,
      qr: this.qr,
      token: this.token,
      error: this.error,
      connectedClients: this.clients.size
    }
  }

  private async refreshQr(): Promise<void> {
    const base = this.localUrl
    if (!base) {
      this.qr = ''
      return
    }
    const target = `${base}/?token=${encodeURIComponent(this.token)}`
    this.qr = await QRCode.toDataURL(target, { width: 256, margin: 2 })
  }

  async start(): Promise<WebTunnelStatusView> {
    if (this.server) return this.statusView()
    this.error = ''
    this.phase = 'starting'
    this.emitStatus()

    try {
      await this.startHttpAndWs()
      await this.refreshQr()
      this.phase = 'running'
      this.emitStatus()
      return this.statusView()
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err)
      this.phase = 'error'
      this.stop()
      return this.statusView()
    }
  }

  private startHttpAndWs(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (reqUrl.pathname !== '/') {
          res.writeHead(404)
          res.end('Not Found')
          return
        }
        const provided = reqUrl.searchParams.get('token') ?? ''
        if (provided !== this.token) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Unauthorized: invalid or missing token')
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(renderMobilePage(this.token))
      })

      const wss = new WebSocketServer({ noServer: true })
      server.on('upgrade', (req, socket, head) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        const provided = reqUrl.searchParams.get('token') ?? ''
        if (reqUrl.pathname !== '/ws' || provided !== this.token) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
          socket.destroy()
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws)
        })
      })

      wss.on('connection', (ws) => {
        this.clients.add(ws)
        this.emitStatus()
        const meta = this.opts.getMeta()
        this.sendToClient(ws, { type: 'meta', ...meta })

        ws.on('message', (raw) => {
          void this.handleClientMessage(ws, String(raw))
        })
        ws.on('close', () => {
          this.clients.delete(ws)
          this.emitStatus()
        })
      })

      server.on('error', reject)
      server.listen(0, '0.0.0.0', () => {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        this.server = server
        this.wss = wss
        this.port = port
        this.localUrl = `http://${firstLanIp()}:${port}`
        resolve()
      })
    })
  }

  private async handleClientMessage(ws: WebSocket, raw: string): Promise<void> {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }
    if (msg.type === 'prompt' && typeof msg.text === 'string' && msg.text.trim()) {
      try {
        await this.opts.onInboundPrompt(msg.text.trim())
      } catch (err) {
        this.sendToClient(ws, {
          type: 'notice',
          text: `❌ ${err instanceof Error ? err.message : String(err)}`
        })
      }
      return
    }
    if (msg.type === 'permission' && typeof msg.requestId === 'string') {
      const optionId = typeof msg.optionId === 'string' ? msg.optionId : null
      this.opts.onPermissionDecision(msg.requestId, optionId)
    }
  }

  private sendToClient(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(payload))
  }

  broadcast(payload: unknown): void {
    if (this.clients.size === 0) return
    const raw = JSON.stringify(payload)
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(raw)
    }
  }

  forwardAcpEvent(event: AcpEvent, activeSessionId: string): void {
    if (!activeSessionId || this.clients.size === 0) return

    if (event.type === 'session-update' && event.sessionId === activeSessionId) {
      const u = event.update
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        this.broadcast({ type: 'agent_chunk', text: u.content.text })
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        this.broadcast({
          type: 'tool',
          toolCallId: u.toolCallId,
          title: u.title,
          status: u.status
        })
      }
      return
    }

    if (event.type === 'prompt-end' && event.sessionId === activeSessionId) {
      this.broadcast({ type: 'prompt_end', error: event.error })
      return
    }

    if (event.type === 'permission-request' && event.request.sessionId === activeSessionId) {
      this.broadcast({ type: 'permission_request', request: event.request })
      return
    }

    if (event.type === 'permission-resolved') {
      this.broadcast({ type: 'permission_resolved', requestId: event.requestId })
    }
  }

  async rotateToken(): Promise<WebTunnelStatusView> {
    this.token = this.generateAndSaveToken()
    for (const ws of this.clients) {
      ws.close(4001, 'Token rotated')
    }
    this.clients.clear()
    await this.refreshQr()
    this.emitStatus()
    return this.statusView()
  }

  stop(): WebTunnelStatusView {
    for (const ws of this.clients) {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    this.clients.clear()
    if (this.wss) {
      try {
        this.wss.close()
      } catch {
        // ignore
      }
      this.wss = null
    }
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
    this.port = 0
    this.localUrl = ''
    this.qr = ''
    this.phase = 'idle'
    this.emitStatus()
    return this.statusView()
  }
}
