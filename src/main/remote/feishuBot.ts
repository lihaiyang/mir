/**
 * 飞书 / Lark 机器人通道（长连接 WebSocket + OpenAPI 文本/卡片回复）。
 *
 * 零重依赖实现：
 * 1. 通过 POST <domain>/callback/ws/endpoint 获取 WebSocket 长连接地址与 ClientConfig；
 * 2. 使用内置 `ws` 库连接 WSS，手工编解码飞书 pbbp2 Protobuf 二进制 Frame 帧（无需 @larksuiteoapi/node-sdk）：
 *    - Frame.method = 0 (CONTROL): type=ping/pong 保活心跳
 *    - Frame.method = 1 (DATA): type=event 接收 im.message.receive_v1 等事件并回传 200 ACK 帧
 *    - 支持大包分片（sum/seq/message_id）重组
 * 3. 支持 tenant_access_token 自动获取与缓存刷新，支持私聊与群聊 @ 过滤、allowFrom 白名单。
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import QRCode from 'qrcode'
import { WebSocket } from 'ws'
import type {
  FeishuBotConfigInput,
  FeishuBotStatusView,
  FeishuDomain,
  FeishuOAuthQrInput,
  FeishuOAuthQrStartResult,
  FeishuOAuthResult,
  FeishuPhase
} from '../../shared/remote'
import { isExplicitSilentMarkerText } from '../../shared/silentTurn'

const FEISHU_OPEN_BASE = 'https://open.feishu.cn'
const LARK_OPEN_BASE = 'https://open.larksuite.com'
const SEEN_LIMIT = 500
const MAX_TEXT_CHUNK = 3800
const DEFAULT_PING_INTERVAL_MS = 120_000
const DEFAULT_RECONNECT_INTERVAL_MS = 10_000
const RECONNECT_MAX_INTERVAL_MS = 60_000
const DEFAULT_RECONNECT_NONCE_MS = 10_000
const OAUTH_TIMEOUT_MS = 180_000

export interface FeishuBotCreds {
  version: 1
  enabled: boolean
  appId: string
  appSecret: string
  domain: FeishuDomain
  allowFrom: string[]
  requireMentionInGroup: boolean
  savedAt: string
}

export interface FeishuPeer {
  chatId: string
  chatType: 'p2p' | 'group' | string
  messageId?: string
  senderOpenId?: string
}

export interface FeishuInboundMessage {
  text: string
  peer: FeishuPeer
  senderOpenId: string
  messageId: string
}

export interface FeishuBotServiceOptions {
  loadCreds: () => FeishuBotCreds | null
  saveCreds: (creds: FeishuBotCreds | null) => void
  onStatusChange: (status: FeishuBotStatusView) => void
  onInboundMessage: (msg: FeishuInboundMessage) => Promise<void>
  onOAuthResult?: (result: FeishuOAuthResult) => void
}

interface WsHeader {
  key: string
  value: string
}

interface WsFrame {
  seqID: bigint
  logID: bigint
  service: number
  method: number
  headers: WsHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  logIDNew?: string
}

interface WsEndpointResp {
  code?: number
  msg?: string
  data?: {
    URL?: string
    url?: string
    ClientConfig?: {
      ReconnectCount?: number
      ReconnectInterval?: number
      ReconnectNonce?: number
      PingInterval?: number
    }
    client_config?: {
      reconnect_count?: number
      reconnect_interval?: number
      reconnect_nonce?: number
      ping_interval?: number
    }
  }
}

interface CachedToken {
  token: string
  expiresAt: number
}

function domainBase(domain: FeishuDomain): string {
  return domain === 'lark' ? LARK_OPEN_BASE : FEISHU_OPEN_BASE
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeAllowList(list?: string[]): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const clean = String(item ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function splitChunks(text: string, limit = MAX_TEXT_CHUNK): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= limit) return [trimmed]
  const chunks: string[] = []
  let rest = trimmed
  while (rest.length > limit) {
    let splitAt = rest.lastIndexOf('\n', limit)
    if (splitAt < Math.floor(limit * 0.5)) splitAt = limit
    chunks.push(rest.slice(0, splitAt))
    rest = rest.slice(splitAt).replace(/^\n+/, '')
  }
  if (rest) chunks.push(rest)
  return chunks
}

/* -------------------------------------------------------------------------- */
/* 飞书 pbbp2 Protobuf 二进制帧编解码（零外部 proto 文件依赖）                  */
/* -------------------------------------------------------------------------- */
// schema:
// message Header { required string key = 1; required string value = 2; }
// message Frame {
//   required uint64 SeqID = 1;
//   required uint64 LogID = 2;
//   required int32 service = 3;
//   required int32 method = 4;
//   repeated Header headers = 5;
//   optional string payload_encoding = 6;
//   optional string payload_type = 7;
//   optional bytes payload = 8;
//   optional string LogIDNew = 9;
// }

function writeVarint(buf: number[], value: bigint | number): void {
  let v = typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(value))
  while (v >= 0x80n) {
    buf.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  buf.push(Number(v))
}

function writeTag(buf: number[], fieldNumber: number, wireType: number): void {
  writeVarint(buf, (fieldNumber << 3) | wireType)
}

function writeBytesField(buf: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(buf, fieldNumber, 2)
  writeVarint(buf, bytes.length)
  for (let i = 0; i < bytes.length; i += 1) buf.push(bytes[i])
}

function writeStringField(buf: number[], fieldNumber: number, str: string): void {
  const bytes = Buffer.from(str, 'utf8')
  writeBytesField(buf, fieldNumber, bytes)
}

export function encodeFeishuFrame(frame: WsFrame): Buffer {
  const out: number[] = []
  writeTag(out, 1, 0)
  writeVarint(out, frame.seqID)

  writeTag(out, 2, 0)
  writeVarint(out, frame.logID)

  writeTag(out, 3, 0)
  writeVarint(out, frame.service)

  writeTag(out, 4, 0)
  writeVarint(out, frame.method)

  for (const h of frame.headers) {
    const sub: number[] = []
    writeStringField(sub, 1, h.key)
    writeStringField(sub, 2, h.value)
    writeBytesField(out, 5, Uint8Array.from(sub))
  }

  if (frame.payloadEncoding !== undefined) {
    writeStringField(out, 6, frame.payloadEncoding)
  }
  if (frame.payloadType !== undefined) {
    writeStringField(out, 7, frame.payloadType)
  }
  if (frame.payload !== undefined) {
    writeBytesField(out, 8, frame.payload)
  }
  if (frame.logIDNew !== undefined) {
    writeStringField(out, 9, frame.logIDNew)
  }
  return Buffer.from(out)
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos]
    pos += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos }
    }
    shift += 7n
    if (shift > 70n) throw new Error('Protobuf varint overflow')
  }
  throw new Error('Unexpected EOF while reading protobuf varint')
}

function skipField(buf: Uint8Array, offset: number, wireType: number): number {
  if (wireType === 0) {
    return readVarint(buf, offset).next
  }
  if (wireType === 1) {
    return offset + 8
  }
  if (wireType === 2) {
    const { value, next } = readVarint(buf, offset)
    return next + Number(value)
  }
  if (wireType === 5) {
    return offset + 4
  }
  throw new Error(`Unsupported protobuf wireType: ${wireType}`)
}

function decodeHeader(buf: Uint8Array): WsHeader {
  let pos = 0
  let key = ''
  let value = ''
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    pos = tag.next
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 2) {
      const len = readVarint(buf, pos)
      const start = len.next
      const end = start + Number(len.value)
      const str = Buffer.from(buf.subarray(start, end)).toString('utf8')
      pos = end
      if (fieldNumber === 1) key = str
      else if (fieldNumber === 2) value = str
    } else {
      pos = skipField(buf, pos, wireType)
    }
  }
  return { key, value }
}

export function decodeFeishuFrame(raw: Uint8Array): WsFrame {
  const frame: WsFrame = {
    seqID: 0n,
    logID: 0n,
    service: 0,
    method: 0,
    headers: []
  }
  let pos = 0
  while (pos < raw.length) {
    const tag = readVarint(raw, pos)
    pos = tag.next
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)

    if (fieldNumber === 1 && wireType === 0) {
      const r = readVarint(raw, pos)
      frame.seqID = r.value
      pos = r.next
    } else if (fieldNumber === 2 && wireType === 0) {
      const r = readVarint(raw, pos)
      frame.logID = r.value
      pos = r.next
    } else if (fieldNumber === 3 && wireType === 0) {
      const r = readVarint(raw, pos)
      frame.service = Number(BigInt.asIntN(32, r.value))
      pos = r.next
    } else if (fieldNumber === 4 && wireType === 0) {
      const r = readVarint(raw, pos)
      frame.method = Number(BigInt.asIntN(32, r.value))
      pos = r.next
    } else if (wireType === 2) {
      const len = readVarint(raw, pos)
      const start = len.next
      const end = start + Number(len.value)
      const slice = raw.subarray(start, end)
      pos = end
      if (fieldNumber === 5) {
        frame.headers.push(decodeHeader(slice))
      } else if (fieldNumber === 6) {
        frame.payloadEncoding = Buffer.from(slice).toString('utf8')
      } else if (fieldNumber === 7) {
        frame.payloadType = Buffer.from(slice).toString('utf8')
      } else if (fieldNumber === 8) {
        frame.payload = slice
      } else if (fieldNumber === 9) {
        frame.logIDNew = Buffer.from(slice).toString('utf8')
      }
    } else {
      pos = skipField(raw, pos, wireType)
    }
  }
  return frame
}

function headerValue(headers: WsHeader[], key: string): string {
  for (const h of headers) {
    if (h.key === key) return h.value
  }
  return ''
}

function setHeader(headers: WsHeader[], key: string, value: string): WsHeader[] {
  const next = headers.filter((h) => h.key !== key)
  next.push({ key, value })
  return next
}

function extractMessageText(messageType: string, rawContent: string): string {
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>
    if (messageType === 'text') {
      return typeof parsed.text === 'string' ? parsed.text : ''
    }
    if (messageType === 'post') {
      // 富文本 post：提取各段落 text / a / at 文本
      const parts: string[] = []
      const collect = (node: unknown): void => {
        if (!node) return
        if (Array.isArray(node)) {
          for (const item of node) collect(item)
          return
        }
        if (typeof node === 'object') {
          const obj = node as Record<string, unknown>
          if (typeof obj.title === 'string' && obj.title.trim()) parts.push(obj.title.trim())
          if (obj.tag === 'text' && typeof obj.text === 'string') parts.push(obj.text)
          else if (obj.tag === 'a' && typeof obj.text === 'string') parts.push(obj.text)
          else if (Array.isArray(obj.content)) collect(obj.content)
          else {
            for (const v of Object.values(obj)) {
              if (v && typeof v === 'object') collect(v)
            }
          }
        }
      }
      collect(parsed)
      return parts.join(' ').trim()
    }
  } catch {
    // 非 JSON 回退原文
  }
  return ''
}

function stripMentionPlaceholders(
  text: string,
  mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>
): string {
  let out = text
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (m.key) {
        out = out.split(m.key).join('')
      }
    }
  }
  return out.replace(/@_user_\d+/g, '').trim()
}

export class FeishuBotService {
  private readonly opts: FeishuBotServiceOptions
  private creds: FeishuBotCreds | null = null
  private phase: FeishuPhase = 'idle'
  private ws: WebSocket | null = null
  private serviceId = 0
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private pingIntervalMs = DEFAULT_PING_INTERVAL_MS
  private reconnectIntervalMs = DEFAULT_RECONNECT_INTERVAL_MS
  private reconnectNonceMs = DEFAULT_RECONNECT_NONCE_MS
  private reconnectCount = -1
  private stopping = false
  private ready = false
  private startedAt = ''
  private lastError = ''
  private statusMessage = '未配置飞书机器人'
  private botName = ''
  private botOpenId = ''
  private tokenCache: CachedToken | null = null
  private lastPeer: FeishuPeer | null = null
  private seenMessages = new Set<string>()
  private chunkCache = new Map<string, { parts: Array<Uint8Array | undefined>; createdAt: number }>()
  private oauthSession: {
    server: Server
    timeout: ReturnType<typeof setTimeout>
    state: string
    appId: string
    appSecret: string
    domain: FeishuDomain
    redirectUri: string
  } | null = null

  constructor(opts: FeishuBotServiceOptions) {
    this.opts = opts
    this.creds = opts.loadCreds()
    if (this.creds?.appId && this.creds?.appSecret) {
      this.statusMessage = this.creds.enabled ? '已配置，等待连接' : '已配置（已停用）'
    }
  }

  private emitStatus(): void {
    this.opts.onStatusChange(this.statusView())
  }

  statusView(): FeishuBotStatusView {
    const creds = this.creds
    const configured = Boolean(creds?.appId && creds?.appSecret)
    return {
      enabled: Boolean(creds?.enabled),
      configured,
      running: Boolean(this.ws) || this.phase === 'connecting' || this.phase === 'reconnecting',
      ready: this.ready,
      phase: this.phase,
      domain: creds?.domain ?? 'feishu',
      appId: creds?.appId ?? '',
      hasSecret: Boolean(creds?.appSecret),
      botName: this.botName,
      botOpenId: this.botOpenId,
      allowFrom: creds?.allowFrom ?? [],
      requireMentionInGroup: creds?.requireMentionInGroup ?? true,
      startedAt: this.startedAt,
      error: this.lastError,
      message: this.statusMessage
    }
  }

  async autoStart(): Promise<void> {
    const creds = this.creds ?? this.opts.loadCreds()
    this.creds = creds
    if (!creds?.enabled || !creds.appId || !creds.appSecret) return
    await this.start().catch((err) => {
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `飞书机器人自动连接失败：${this.lastError}`
      this.emitStatus()
    })
  }

  async saveConfig(input: FeishuBotConfigInput): Promise<FeishuBotStatusView> {
    const prev = this.creds
    const appId = input.appId.trim()
    const appSecret = input.appSecret.trim() || prev?.appSecret || ''
    const domain: FeishuDomain = input.domain === 'lark' ? 'lark' : 'feishu'
    const allowFrom = normalizeAllowList(input.allowFrom)
    const requireMentionInGroup =
      typeof input.requireMentionInGroup === 'boolean' ? input.requireMentionInGroup : true
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : Boolean(prev?.enabled ?? true)

    if (!appId || !appSecret) {
      throw new Error('请填写飞书应用的 App ID 与 App Secret')
    }

    const credsChanged =
      !prev ||
      prev.appId !== appId ||
      prev.appSecret !== appSecret ||
      prev.domain !== domain

    if (credsChanged) {
      this.tokenCache = null
      this.botName = ''
      this.botOpenId = ''
    }

    const next: FeishuBotCreds = {
      version: 1,
      enabled,
      appId,
      appSecret,
      domain,
      allowFrom,
      requireMentionInGroup,
      savedAt: new Date().toISOString()
    }
    this.creds = next
    this.opts.saveCreds(next)

    if (enabled) {
      if (credsChanged || !this.ready) {
        await this.restart()
      } else {
        this.statusMessage = `已连接飞书机器人${this.botName ? `：${this.botName}` : ''}`
        this.emitStatus()
      }
    } else {
      this.stop()
      this.statusMessage = '飞书机器人已停用'
      this.emitStatus()
    }

    return this.statusView()
  }

  async clearConfig(): Promise<FeishuBotStatusView> {
    this.stop()
    this.creds = null
    this.tokenCache = null
    this.botName = ''
    this.botOpenId = ''
    this.lastPeer = null
    this.lastError = ''
    this.statusMessage = '已清除飞书机器人配置'
    this.opts.saveCreds(null)
    this.emitStatus()
    return this.statusView()
  }

  async start(): Promise<FeishuBotStatusView> {
    const creds = this.creds ?? this.opts.loadCreds()
    if (!creds?.appId || !creds?.appSecret) {
      throw new Error('尚未配置飞书 App ID / App Secret')
    }
    this.creds = { ...creds, enabled: true }
    this.opts.saveCreds(this.creds)

    if (this.ws && this.ready) return this.statusView()

    this.stopping = false
    this.clearTimers()
    this.lastError = ''
    this.phase = 'connecting'
    this.statusMessage = '正在获取飞书 tenant_access_token 与长连接节点…'
    this.emitStatus()

    try {
      await this.getTenantAccessToken(true)
      await this.fetchBotInfo().catch(() => {})
      await this.connectWs()
    } catch (err) {
      this.lastError = errorText(err)
      this.phase = 'error'
      this.ready = false
      this.statusMessage = `飞书连接失败：${this.lastError}`
      this.emitStatus()
    }
    return this.statusView()
  }

  async restart(): Promise<FeishuBotStatusView> {
    this.stopInternal(false)
    return this.start()
  }

  stop(): FeishuBotStatusView {
    if (this.creds) {
      this.creds = { ...this.creds, enabled: false }
      this.opts.saveCreds(this.creds)
    }
    this.stopInternal(true)
    this.statusMessage = this.creds?.appId ? '飞书机器人已停止' : '未配置飞书机器人'
    this.emitStatus()
    return this.statusView()
  }

  shutdown(): void {
    this.cancelOAuthQr()
    this.stopInternal(true)
  }

  async startOAuthQr(input?: FeishuOAuthQrInput): Promise<FeishuOAuthQrStartResult> {
    this.cancelOAuthQr()

    const saved = this.creds ?? this.opts.loadCreds()
    const appId = (input?.appId ?? '').trim() || saved?.appId || ''
    const appSecret = (input?.appSecret ?? '').trim() || saved?.appSecret || ''
    const domain: FeishuDomain =
      input?.domain === 'lark' || input?.domain === 'feishu'
        ? input.domain
        : (saved?.domain ?? 'feishu')

    if (!appId || !appSecret) {
      throw new Error('请先填写或保存飞书应用的 App ID 与 App Secret')
    }

    const state = randomBytes(16).toString('hex')
    const server = createServer((req, res) => {
      void this.handleOAuthCallback(req, res)
    })

    let redirectUri = ''
    let authorizeUrl = ''
    let qr = ''
    try {
      const port = await new Promise<number>((resolve, reject) => {
        const onErr = (err: Error) => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.removeListener('error', onErr)
          const addr = server.address()
          if (!addr || typeof addr === 'string') {
            reject(new Error('无法获取本地 OAuth 回调端口'))
            return
          }
          resolve(addr.port)
        }
        server.once('error', onErr)
        server.once('listening', onListening)
        server.listen(0, '127.0.0.1')
      })

      redirectUri = `http://127.0.0.1:${port}/feishu/oauth/callback`
      authorizeUrl = `${domainBase(domain)}/open-apis/authen/v1/authorize?app_id=${encodeURIComponent(appId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`
      qr = await QRCode.toDataURL(authorizeUrl, { width: 256, margin: 2 })
    } catch (err) {
      try {
        server.close()
      } catch {
        // ignore
      }
      throw err
    }

    const timeout = setTimeout(() => {
      const current = this.oauthSession
      if (!current || current.state !== state) return
      this.cancelOAuthQr()
      this.opts.onOAuthResult?.({ ok: false, error: '扫码授权超时（3 分钟），请重新生成二维码' })
    }, OAUTH_TIMEOUT_MS)

    this.oauthSession = {
      server,
      timeout,
      state,
      appId,
      appSecret,
      domain,
      redirectUri
    }

    return {
      qr,
      authorizeUrl,
      redirectUri,
      state,
      expiresInMs: OAUTH_TIMEOUT_MS
    }
  }

  cancelOAuthQr(): void {
    const sess = this.oauthSession
    if (!sess) return
    this.oauthSession = null
    clearTimeout(sess.timeout)
    try {
      sess.server.close()
    } catch {
      // ignore
    }
  }

  private sendOAuthHtml(res: ServerResponse, statusCode: number, title: string, bodyHtml: string): void {
    const safeTitle = escapeHtml(title)
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1115; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
  .card { max-width: 420px; width: 100%; background: #181b22; border: 1px solid rgba(255,255,255,0.1); border-radius: 12px; padding: 24px; text-align: center; }
  h1 { font-size: 18px; margin: 0 0 10px; }
  p { font-size: 14px; line-height: 1.6; color: #9ca3af; margin: 0; }
  code { display: inline-block; margin-top: 10px; padding: 4px 10px; border-radius: 6px; background: rgba(255,255,255,0.08); color: #e5e7eb; font-size: 13px; }
</style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    ${bodyHtml}
  </div>
</body>
</html>`
    res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
  }

  private async handleOAuthCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sess = this.oauthSession
    if (!sess) {
      this.sendOAuthHtml(res, 410, '授权会话已关闭', '<p>请返回 MIR 重新发起扫码获取。</p>')
      return
    }
    const rawUrl = req.url || '/'
    const parsed = new URL(rawUrl, sess.redirectUri)
    if (parsed.pathname !== '/feishu/oauth/callback') {
      res.writeHead(404)
      res.end('Not Found')
      return
    }

    const errParam = parsed.searchParams.get('error')
    const code = parsed.searchParams.get('code') || ''
    const state = parsed.searchParams.get('state') || ''

    if (errParam) {
      this.cancelOAuthQr()
      const msg = `飞书授权已取消或失败：${errParam}`
      this.opts.onOAuthResult?.({ ok: false, error: msg })
      this.sendOAuthHtml(res, 400, '授权失败', `<p>${escapeHtml(msg)}</p>`)
      return
    }

    if (!code || state !== sess.state) {
      this.cancelOAuthQr()
      const msg = '无效的 OAuth 回调参数（state 不匹配或缺少 code）'
      this.opts.onOAuthResult?.({ ok: false, error: msg })
      this.sendOAuthHtml(res, 400, '授权校验失败', `<p>${escapeHtml(msg)}</p>`)
      return
    }

    const { appId, appSecret, domain } = sess
    this.cancelOAuthQr()

    try {
      const user = await this.exchangeOAuthCode(domain, appId, appSecret, code)
      this.opts.onOAuthResult?.({ ok: true, openId: user.openId, name: user.name })
      const safeName = escapeHtml(user.name || '')
      const safeOpenId = escapeHtml(user.openId)
      this.sendOAuthHtml(
        res,
        200,
        '飞书账号绑定成功',
        `<p>已获取你的 open_id${safeName ? `（${safeName}）` : ''}并自动同步到 MIR 白名单，可关闭此页面。</p><code>${safeOpenId}</code>`
      )
    } catch (err) {
      const msg = errorText(err)
      this.opts.onOAuthResult?.({ ok: false, error: msg })
      this.sendOAuthHtml(res, 500, '获取用户信息失败', `<p>${escapeHtml(msg)}</p>`)
    }
  }

  private async exchangeOAuthCode(
    domain: FeishuDomain,
    appId: string,
    appSecret: string,
    code: string
  ): Promise<{ openId: string; name?: string }> {
    const base = domainBase(domain)
    const appTokenRes = await fetch(`${base}/open-apis/auth/v3/app_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(15_000)
    })
    if (!appTokenRes.ok) {
      throw new Error(`获取 app_access_token 失败：HTTP ${appTokenRes.status}`)
    }
    const appTokenJson = (await appTokenRes.json()) as {
      code?: number
      msg?: string
      app_access_token?: string
    }
    if (appTokenJson.code !== 0 || !appTokenJson.app_access_token) {
      throw new Error(`获取 app_access_token 失败：${appTokenJson.msg || appTokenJson.code || 'unknown'}`)
    }

    const userRes = await fetch(`${base}/open-apis/authen/v1/oidc/access_token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${appTokenJson.app_access_token}`
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code
      }),
      signal: AbortSignal.timeout(15_000)
    })
    if (!userRes.ok) {
      throw new Error(`换取用户 access_token 失败：HTTP ${userRes.status}`)
    }
    const userJson = (await userRes.json()) as {
      code?: number
      msg?: string
      data?: {
        access_token?: string
        open_id?: string
        name?: string
      }
    }
    if (userJson.code !== 0 || !userJson.data) {
      throw new Error(`飞书 OAuth 换取用户信息失败：${userJson.msg || userJson.code || 'unknown'}`)
    }

    let openId = userJson.data.open_id || ''
    let name = userJson.data.name || ''

    if (!openId && userJson.data.access_token) {
      const infoRes = await fetch(`${base}/open-apis/authen/v1/user_info`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${userJson.data.access_token}` },
        signal: AbortSignal.timeout(10_000)
      })
      if (infoRes.ok) {
        const infoJson = (await infoRes.json()) as {
          code?: number
          data?: { open_id?: string; name?: string }
        }
        if (infoJson.code === 0 && infoJson.data) {
          openId = infoJson.data.open_id || ''
          name = infoJson.data.name || name
        }
      }
    }

    if (!openId) {
      throw new Error('飞书未返回用户 open_id')
    }
    return { openId, ...(name ? { name } : {}) }
  }

  private stopInternal(userStopped: boolean): void {
    this.stopping = true
    this.clearTimers()
    this.ready = false
    if (this.ws) {
      const socket = this.ws
      this.ws = null
      try {
        socket.removeAllListeners()
        socket.close()
      } catch {
        // ignore
      }
    }
    this.phase = 'idle'
    if (userStopped) {
      this.lastError = ''
    }
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const creds = this.creds
    if (!creds?.appId || !creds?.appSecret) {
      throw new Error('缺少飞书凭据')
    }
    if (!forceRefresh && this.tokenCache && Date.now() < this.tokenCache.expiresAt - 120_000) {
      return this.tokenCache.token
    }

    const url = `${domainBase(creds.domain)}/open-apis/auth/v3/tenant_access_token/internal`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        app_id: creds.appId,
        app_secret: creds.appSecret
      }),
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) {
      throw new Error(`获取 tenant_access_token 失败：HTTP ${res.status}`)
    }
    const json = (await res.json()) as {
      code?: number
      msg?: string
      tenant_access_token?: string
      expire?: number
    }
    if (json.code !== 0 || !json.tenant_access_token) {
      throw new Error(`飞书鉴权失败：${json.msg || json.code || 'unknown'}`)
    }
    const expireSec = typeof json.expire === 'number' && json.expire > 0 ? json.expire : 7200
    this.tokenCache = {
      token: json.tenant_access_token,
      expiresAt: Date.now() + expireSec * 1000
    }
    return this.tokenCache.token
  }

  private async fetchBotInfo(): Promise<void> {
    const creds = this.creds
    if (!creds) return
    const token = await this.getTenantAccessToken()
    const res = await fetch(`${domainBase(creds.domain)}/open-apis/bot/v3/info/`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000)
    })
    if (!res.ok) return
    const json = (await res.json()) as {
      code?: number
      bot?: { app_name?: string; open_id?: string }
    }
    if (json.code === 0 && json.bot) {
      this.botName = json.bot.app_name || ''
      this.botOpenId = json.bot.open_id || ''
    }
  }

  private async fetchWsEndpoint(): Promise<string> {
    const creds = this.creds
    if (!creds) throw new Error('缺少飞书凭据')
    const url = `${domainBase(creds.domain)}/callback/ws/endpoint`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        locale: 'zh'
      },
      body: JSON.stringify({
        AppID: creds.appId,
        AppSecret: creds.appSecret
      }),
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) {
      throw new Error(`获取飞书长连接节点失败：HTTP ${res.status}`)
    }
    const json = (await res.json()) as WsEndpointResp
    if (json.code !== 0) {
      throw new Error(`飞书长连接鉴权失败 (${json.code ?? 'unknown'})：${json.msg || '请检查 AppID / AppSecret 与事件订阅配置'}`)
    }
    const wsUrl = json.data?.URL || json.data?.url
    if (!wsUrl) {
      throw new Error('飞书未返回长连接 WebSocket 地址，请确认后台已开启「使用长连接接收事件」')
    }
    const cc = json.data?.ClientConfig
    const ccSnake = json.data?.client_config
    const pingSec = cc?.PingInterval ?? ccSnake?.ping_interval
    const recIntSec = cc?.ReconnectInterval ?? ccSnake?.reconnect_interval
    const recNonceSec = cc?.ReconnectNonce ?? ccSnake?.reconnect_nonce
    const recCnt = cc?.ReconnectCount ?? ccSnake?.reconnect_count

    if (typeof pingSec === 'number' && pingSec > 0) this.pingIntervalMs = pingSec * 1000
    if (typeof recIntSec === 'number' && recIntSec > 0) this.reconnectIntervalMs = recIntSec * 1000
    if (typeof recNonceSec === 'number' && recNonceSec >= 0) this.reconnectNonceMs = recNonceSec * 1000
    if (typeof recCnt === 'number') this.reconnectCount = recCnt

    return wsUrl
  }

  private async connectWs(): Promise<void> {
    const wsUrl = await this.fetchWsEndpoint()
    const parsedUrl = new URL(wsUrl)
    const sidParam = parsedUrl.searchParams.get('service_id')
    this.serviceId = sidParam ? Number(sidParam) || 0 : 0

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(wsUrl)
      this.ws = ws

      const openTimeout = setTimeout(() => {
        if (!settled) {
          settled = true
          try {
            ws.close()
          } catch {
            // ignore
          }
          reject(new Error('飞书 WebSocket 握手超时'))
        }
      }, 15_000)

      ws.on('open', () => {
        clearTimeout(openTimeout)
        if (this.ws !== ws) {
          ws.close()
          return
        }
        settled = true
        this.ready = true
        this.reconnectAttempt = 0
        this.startedAt = new Date().toISOString()
        this.lastError = ''
        this.phase = 'connected'
        this.statusMessage = `已连接飞书机器人${this.botName ? `：${this.botName}` : ''}`
        this.startPingLoop()
        this.emitStatus()
        resolve()
      })

      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data as ArrayBuffer)
        void this.handleWsFrame(ws, buf).catch((err) => {
          console.warn('[feishu-bot] handle frame failed:', errorText(err))
        })
      })

      ws.on('error', (err) => {
        clearTimeout(openTimeout)
        this.lastError = errorText(err)
        if (!settled) {
          settled = true
          reject(err)
        } else {
          this.emitStatus()
        }
      })

      ws.on('close', (code, reason) => {
        clearTimeout(openTimeout)
        if (this.ws !== ws) return
        this.ws = null
        this.ready = false
        this.clearTimers()
        const reasonStr = reason ? reason.toString('utf8') : ''
        if (!settled) {
          settled = true
          reject(new Error(`飞书长连接被关闭 (${code}${reasonStr ? `: ${reasonStr}` : ''})`))
          return
        }
        if (this.stopping || !this.creds?.enabled) {
          this.phase = 'idle'
          this.statusMessage = '飞书机器人已断开'
          this.emitStatus()
          return
        }
        this.lastError = `连接断开 (${code}${reasonStr ? `: ${reasonStr}` : ''})`
        this.scheduleReconnect()
      })
    })
  }

  private startPingLoop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    const sendPing = (): void => {
      const ws = this.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      const frame = encodeFeishuFrame({
        seqID: 0n,
        logID: 0n,
        service: this.serviceId,
        method: 0, // CONTROL
        headers: [{ key: 'type', value: 'ping' }]
      })
      try {
        ws.send(frame)
      } catch {
        // ignore
      }
    }
    sendPing()
    this.pingTimer = setInterval(sendPing, Math.max(15_000, this.pingIntervalMs))
    this.pingTimer.unref?.()
  }

  private scheduleReconnect(): void {
    if (this.stopping || !this.creds?.enabled) return
    if (this.reconnectCount >= 0 && this.reconnectAttempt >= this.reconnectCount) {
      this.phase = 'error'
      this.statusMessage = `飞书长连接重连已达上限：${this.lastError}`
      this.emitStatus()
      return
    }
    this.reconnectAttempt += 1
    const base = Math.min(
      RECONNECT_MAX_INTERVAL_MS,
      this.reconnectIntervalMs * Math.pow(1.5, Math.min(4, this.reconnectAttempt - 1))
    )
    const jitter = this.reconnectAttempt === 1 && this.reconnectNonceMs > 0
      ? Math.floor(Math.random() * this.reconnectNonceMs)
      : Math.floor(Math.random() * 2000)
    const delay = Math.max(3000, Math.floor(base + jitter))

    this.phase = 'reconnecting'
    this.statusMessage = `飞书连接已断开，${Math.ceil(delay / 1000)} 秒后第 ${this.reconnectAttempt} 次重连…`
    this.emitStatus()

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopping || !this.creds?.enabled) return
      void this.connectWs().catch((err) => {
        this.lastError = errorText(err)
        this.scheduleReconnect()
      })
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private async handleWsFrame(ws: WebSocket, raw: Buffer): Promise<void> {
    const frame = decodeFeishuFrame(raw)
    const msgType = headerValue(frame.headers, 'type')

    // CONTROL frame (method === 0)
    if (frame.method === 0) {
      if (msgType === 'pong' && frame.payload?.length) {
        try {
          const cfg = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as {
            PingInterval?: number
            ReconnectInterval?: number
            ReconnectNonce?: number
            ReconnectCount?: number
          }
          if (typeof cfg.PingInterval === 'number' && cfg.PingInterval > 0) {
            const nextMs = cfg.PingInterval * 1000
            if (nextMs !== this.pingIntervalMs) {
              this.pingIntervalMs = nextMs
              this.startPingLoop()
            }
          }
          if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0) {
            this.reconnectIntervalMs = cfg.ReconnectInterval * 1000
          }
          if (typeof cfg.ReconnectNonce === 'number' && cfg.ReconnectNonce >= 0) {
            this.reconnectNonceMs = cfg.ReconnectNonce * 1000
          }
          if (typeof cfg.ReconnectCount === 'number') {
            this.reconnectCount = cfg.ReconnectCount
          }
        } catch {
          // ignore
        }
      }
      return
    }

    // DATA frame (method === 1)
    if (frame.method !== 1) return

    const sum = Number(headerValue(frame.headers, 'sum') || '1')
    const seq = Number(headerValue(frame.headers, 'seq') || '0')
    const msgId = headerValue(frame.headers, 'message_id')

    let payloadBytes = frame.payload ?? new Uint8Array(0)
    if (sum > 1 && msgId) {
      const merged = this.combinePayload(msgId, sum, seq, payloadBytes)
      if (!merged) return
      payloadBytes = merged
    }

    // 飞书要求 3 秒内返回 ACK 帧，否则会重推
    const startAt = Date.now()
    const ackPayload = Buffer.from(JSON.stringify({ code: 200 }))
    const ackHeaders = setHeader(
      frame.headers,
      'biz_rt',
      String(Math.max(1, Date.now() - startAt))
    )
    const ackFrame = encodeFeishuFrame({
      seqID: frame.seqID,
      logID: frame.logID,
      service: frame.service,
      method: frame.method,
      headers: ackHeaders,
      payload: ackPayload
    })
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(ackFrame)
    }

    if (msgType !== 'event' || payloadBytes.length === 0) return

    let eventBody: Record<string, unknown>
    try {
      eventBody = JSON.parse(Buffer.from(payloadBytes).toString('utf8')) as Record<string, unknown>
    } catch {
      return
    }

    await this.handleEventPayload(eventBody)
  }

  private combinePayload(
    messageId: string,
    sum: number,
    seq: number,
    chunk: Uint8Array
  ): Uint8Array | null {
    const now = Date.now()
    for (const [k, v] of this.chunkCache) {
      if (now - v.createdAt > 15_000) this.chunkCache.delete(k)
    }
    let entry = this.chunkCache.get(messageId)
    if (!entry) {
      entry = { parts: new Array<Uint8Array | undefined>(sum), createdAt: now }
      this.chunkCache.set(messageId, entry)
    }
    entry.parts[seq] = chunk
    if (entry.parts.some((p) => p === undefined)) return null
    this.chunkCache.delete(messageId)
    return Buffer.concat(entry.parts.map((p) => p!))
  }

  private async handleEventPayload(body: Record<string, unknown>): Promise<void> {
    const header = (body.header ?? {}) as Record<string, unknown>
    const eventType = String(header.event_type || body.type || '')
    const event = (body.event ?? {}) as Record<string, unknown>

    if (eventType !== 'im.message.receive_v1') return

    const sender = (event.sender ?? {}) as Record<string, unknown>
    if (sender.sender_type === 'app') return

    const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>
    const senderOpenId = String(senderIdObj.open_id || senderIdObj.user_id || '')

    const message = (event.message ?? {}) as Record<string, unknown>
    const messageId = String(message.message_id || '')
    const chatId = String(message.chat_id || '')
    const chatType = String(message.chat_type || 'p2p')
    const messageType = String(message.message_type || '')
    const rawContent = String(message.content || '')
    const mentions = Array.isArray(message.mentions)
      ? (message.mentions as Array<{ key?: string; id?: { open_id?: string }; name?: string }>)
      : []

    if (!chatId) return

    const dedupeKey = messageId || createHash('sha1').update(`${chatId}:${rawContent}`).digest('hex')
    if (this.seenMessages.has(dedupeKey)) return
    this.seenMessages.add(dedupeKey)
    if (this.seenMessages.size > SEEN_LIMIT) {
      const oldest = this.seenMessages.values().next().value
      if (oldest) this.seenMessages.delete(oldest)
    }

    const creds = this.creds
    if (!creds) return

    // 白名单校验：允许匹配 senderOpenId 或 chatId
    if (creds.allowFrom.length > 0) {
      const allowed =
        (senderOpenId && creds.allowFrom.includes(senderOpenId)) ||
        creds.allowFrom.includes(chatId)
      if (!allowed) {
        console.warn(`[feishu-bot] ignored message from non-allowlisted sender=${senderOpenId} chat=${chatId}`)
        return
      }
    }

    // 群聊默认要求 @ 机器人
    if (chatType === 'group' && creds.requireMentionInGroup) {
      const mentionedBot =
        mentions.length > 0 &&
        (!this.botOpenId || mentions.some((m) => m.id?.open_id === this.botOpenId))
      if (!mentionedBot) return
    }

    const peer: FeishuPeer = {
      chatId,
      chatType,
      ...(messageId ? { messageId } : {}),
      ...(senderOpenId ? { senderOpenId } : {})
    }
    this.lastPeer = peer

    const rawText = extractMessageText(messageType, rawContent)
    const text = stripMentionPlaceholders(rawText, mentions)
    if (!text) {
      await this.sendText('目前仅支持文本与富文本消息。', peer)
      return
    }

    await this.opts.onInboundMessage({
      text,
      peer,
      senderOpenId,
      messageId
    })
  }

  async sendText(text: string, targetPeer?: FeishuPeer): Promise<void> {
    if (isExplicitSilentMarkerText(text)) return
    const creds = this.creds
    if (!creds?.enabled || !creds.appId || !creds.appSecret) return
    const peer = targetPeer ?? this.lastPeer
    if (!peer?.chatId) return

    const chunks = splitChunks(text)
    if (chunks.length === 0) return

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]
      if (i === 0 && peer.messageId && peer.chatType === 'group') {
        await this.replyMessage(peer.messageId, chunk)
      } else {
        await this.createMessage(peer.chatId, chunk)
      }
    }
  }

  private async createMessage(chatId: string, text: string): Promise<void> {
    const creds = this.creds
    if (!creds) return
    const token = await this.getTenantAccessToken()
    const res = await fetch(
      `${domainBase(creds.domain)}/open-apis/im/v1/messages?receive_id_type=chat_id`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text })
        }),
        signal: AbortSignal.timeout(15_000)
      }
    )
    if (!res.ok) {
      throw new Error(`飞书发送消息失败：HTTP ${res.status}`)
    }
    const json = (await res.json()) as { code?: number; msg?: string }
    if (json.code !== 0) {
      throw new Error(`飞书发送消息失败 (${json.code ?? 'unknown'}): ${json.msg || ''}`)
    }
  }

  private async replyMessage(messageId: string, text: string): Promise<void> {
    const creds = this.creds
    if (!creds) return
    const token = await this.getTenantAccessToken()
    const res = await fetch(
      `${domainBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          msg_type: 'text',
          content: JSON.stringify({ text })
        }),
        signal: AbortSignal.timeout(15_000)
      }
    )
    if (!res.ok) {
      throw new Error(`飞书回复消息失败：HTTP ${res.status}`)
    }
    const json = (await res.json()) as { code?: number; msg?: string }
    if (json.code !== 0) {
      throw new Error(`飞书回复消息失败 (${json.code ?? 'unknown'}): ${json.msg || ''}`)
    }
  }
}
