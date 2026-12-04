/**
 * 本地 Web/WS 控制台 + Cloudflare Quick Tunnel（无需自建中转服务器）。
 *
 * 1. 在本地回环端口启动 HTTP + WebSocket 服务，托管移动端 H5 页面；
 * 2. 拉起 `cloudflared tunnel --url http://127.0.0.1:<port> --no-autoupdate`；
 * 3. 解析出 `https://*.trycloudflare.com` 公网地址并生成带鉴权 Token 的二维码；
 *    若本机未安装 cloudflared，仍可提供局域网 / 本机地址，并在界面给出安装指引。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import QRCode from 'qrcode'
import { WebSocket, WebSocketServer } from 'ws'
import type { AcpEvent } from '../../shared/acp'
import type { WebTunnelPhase, WebTunnelStatusView } from '../../shared/remote'
import { installCloudflared, resolveCloudflaredBin } from './cloudflared'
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
  private tunnelProc: ChildProcess | null = null
  private clients = new Set<WebSocket>()
  private phase: WebTunnelPhase = 'idle'
  private port = 0
  private localUrl = ''
  private publicUrl = ''
  private qr = ''
  private error = ''
  private token = ''
  private installingCloudflared = false
  private installProgress = ''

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
    const resolved = resolveCloudflaredBin()
    return {
      running: Boolean(this.server),
      phase: this.phase,
      port: this.port,
      localUrl: this.localUrl,
      publicUrl: this.publicUrl,
      qr: this.qr,
      token: this.token,
      error: this.error,
      cloudflaredInstalled: Boolean(resolved),
      cloudflaredSource: resolved?.source ?? 'none',
      installingCloudflared: this.installingCloudflared,
      installProgress: this.installProgress,
      connectedClients: this.clients.size
    }
  }

  private async refreshQr(): Promise<void> {
    const base = this.publicUrl || this.localUrl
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
    this.publicUrl = ''
    this.emitStatus()

    try {
      await this.startHttpAndWs()
      await this.refreshQr()

      let bin = resolveCloudflaredBin()?.path ?? null
      if (!bin) {
        try {
          bin = await this.performInstallCloudflared()
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          this.phase = 'running'
          this.error = `未检测到 cloudflared，自动安装失败（${reason}）。已开启局域网访问，可稍后点击“一键安装”。`
          this.emitStatus()
          return this.statusView()
        }
      }

      if (!this.server) {
        return this.statusView()
      }

      this.startCloudflared(bin)
      this.emitStatus()
      return this.statusView()
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err)
      this.phase = 'error'
      this.stop()
      this.emitStatus()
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

  private startCloudflared(bin: string): void {
    const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${this.port}`, '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.tunnelProc = proc

    const onLog = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/)
      if (match && !this.publicUrl) {
        this.publicUrl = match[0]
        this.phase = 'running'
        this.error = ''
        void this.refreshQr().then(() => this.emitStatus())
      }
    }

    proc.stdout?.on('data', onLog)
    proc.stderr?.on('data', onLog)
    proc.on('error', (err) => {
      if (this.tunnelProc !== proc) return
      this.error = `cloudflared 启动失败：${err.message}`
      this.phase = 'running'
      this.emitStatus()
    })
    proc.on('close', (code) => {
      if (this.tunnelProc !== proc) return
      this.tunnelProc = null
      this.publicUrl = ''
      if (this.server && code !== 0 && code !== null) {
        this.error = `cloudflared 已退出 (${code})`
        void this.refreshQr().then(() => this.emitStatus())
      }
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

  private async performInstallCloudflared(): Promise<string> {
    this.installingCloudflared = true
    this.installProgress = '准备下载 cloudflared…'
    this.error = ''
    this.emitStatus()

    try {
      const bin = await installCloudflared((msg) => {
        this.installProgress = msg
        this.emitStatus()
      })
      return bin
    } finally {
      this.installingCloudflared = false
      this.installProgress = ''
      this.emitStatus()
    }
  }

  async installCloudflaredBin(): Promise<WebTunnelStatusView> {
    const existing = resolveCloudflaredBin()
    if (existing) {
      if (this.server && !this.tunnelProc) {
        this.startCloudflared(existing.path)
      }
      this.emitStatus()
      return this.statusView()
    }

    try {
      const bin = await this.performInstallCloudflared()
      if (this.server && !this.tunnelProc) {
        this.startCloudflared(bin)
      }
    } catch (err) {
      this.error = `安装 cloudflared 失败：${err instanceof Error ? err.message : String(err)}`
    }
    this.emitStatus()
    return this.statusView()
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
    if (this.tunnelProc) {
      try {
        this.tunnelProc.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.tunnelProc = null
    }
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
    this.publicUrl = ''
    this.qr = ''
    this.phase = 'idle'
    this.emitStatus()
    return this.statusView()
  }
}
