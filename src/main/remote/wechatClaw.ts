/**
 * 微信 Claw（OpenClaw / WeChat iLink Bot）通道实现。
 *
 * 协议对齐腾讯微信 iLink Bot API（https://ilinkai.weixin.qq.com）：
 * 1. GET  ilink/bot/get_bot_qrcode?bot_type=3          -> 生成登录二维码（qrcode + qrcode_img_content）
 * 2. GET  ilink/bot/get_qrcode_status?qrcode=<id>      -> 长轮询扫码确认（wait / scaned / confirmed / expired），拿 bot_token & baseurl
 * 3. POST ilink/bot/getupdates                         -> 长轮询收取新消息（get_updates_buf 游标持久化，支持 errcode=-14 session expired 暂停保护）
 * 4. POST ilink/bot/sendmessage                        -> 回复文本消息（携带 context_token）
 *
 * 同时支持手动填写 token / baseUrl / botType，以及断开重连、退出解绑、重新扫码。
 */
import { createHash, randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import type { WechatClawCredsInput, WechatClawStatusView, WechatPhase } from '../../shared/remote'
import { isExplicitSilentMarkerText } from '../../shared/silentTurn'

const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
const DEFAULT_BOT_TYPE = '3'
const CHANNEL_VERSION = 'mir-ide/0.3'
const QR_TIMEOUT_MS = 300_000
const QR_REFRESH_LIMIT = 3
const POLL_TIMEOUT_MS = 38_000
const SESSION_EXPIRED_ERRCODE = -14
const SESSION_PAUSE_MS = 60 * 60 * 1000
const MAX_CONSECUTIVE_FAILURES = 3
const RETRY_DELAY_MS = 2_000
const BACKOFF_DELAY_MS = 30_000
const SEEN_LIMIT = 500
const MAX_TEXT_CHUNK = 1800

export interface WechatClawCreds {
  version: 1
  enabled: boolean
  token: string
  baseUrl: string
  botType: string
  accountId: string
  userId: string
  allowFrom: string[]
  syncBuf: string
  lastPeerUserId: string
  contextTokens: Record<string, string>
  savedAt: string
}

export interface WechatPeer {
  userId: string
  contextToken?: string
}

export interface WechatInboundMessage {
  text: string
  peer: WechatPeer
  senderUserId: string
  messageId: string
}

export interface WechatClawServiceOptions {
  loadCreds: () => WechatClawCreds | null
  saveCreds: (creds: WechatClawCreds | null) => void
  isOwnerOnly: () => boolean
  onStatusChange: (status: WechatClawStatusView) => void
  onInboundMessage: (msg: WechatInboundMessage) => Promise<void>
}

interface ILinkMessageItem {
  type?: number
  text_item?: { text?: string }
  ref_msg?: {
    title?: string
    message_item?: ILinkMessageItem
  }
}

interface ILinkWeixinMessage {
  seq?: number
  message_id?: number | string
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  message_type?: number
  message_state?: number
  item_list?: ILinkMessageItem[]
  context_token?: string
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function normalizeBaseUrl(raw?: string): string {
  const clean = String(raw || '').trim().replace(/\/+$/, '')
  return clean || DEFAULT_ILINK_BASE_URL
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

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function buildILinkHeaders(token?: string, bodyStr?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin()
  }
  if (bodyStr !== undefined) {
    headers['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf8'))
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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

function extractTextFromItems(itemList?: ILinkMessageItem[]): string {
  if (!Array.isArray(itemList) || itemList.length === 0) return ''
  for (const item of itemList) {
    if (item.type === 1 && typeof item.text_item?.text === 'string') {
      const text = item.text_item.text.trim()
      if (item.ref_msg?.title) {
        return `[引用: ${item.ref_msg.title}]\n${text}`.trim()
      }
      return text
    }
  }
  return ''
}

export class WechatClawService {
  private readonly opts: WechatClawServiceOptions
  private creds: WechatClawCreds | null = null
  private phase: WechatPhase = 'idle'
  private ready = false
  private startedAt = ''
  private lastError = ''
  private statusMessage = '未绑定微信 Claw'
  private qr = ''
  private qrUrl = ''
  private qrAbort: AbortController | null = null
  private qrNonce = 0
  private pollAbort: AbortController | null = null
  private polling = false
  private pauseUntil = 0
  private seenMessages = new Set<string>()
  private contextTokens = new Map<string, string>()
  private lastPeerUserId = ''

  constructor(opts: WechatClawServiceOptions) {
    this.opts = opts
    this.creds = opts.loadCreds()
    if (this.creds) {
      this.lastPeerUserId = this.creds.lastPeerUserId || this.creds.userId || ''
      for (const [k, v] of Object.entries(this.creds.contextTokens ?? {})) {
        if (k && v) this.contextTokens.set(k, v)
      }
      if (this.creds.token) {
        this.statusMessage = this.creds.enabled ? '已绑定，等待连接' : '已绑定（已暂停）'
      }
    }
  }

  private emitStatus(): void {
    this.opts.onStatusChange(this.statusView())
  }

  statusView(): WechatClawStatusView {
    const creds = this.creds
    const loggedIn = Boolean(creds?.token)
    return {
      enabled: Boolean(creds?.enabled),
      loggedIn,
      ready: this.ready,
      phase: this.phase,
      baseUrl: creds?.baseUrl || DEFAULT_ILINK_BASE_URL,
      botType: creds?.botType || DEFAULT_BOT_TYPE,
      accountId: creds?.accountId || '',
      userId: creds?.userId || this.lastPeerUserId || '',
      allowFrom: creds?.allowFrom ?? [],
      startedAt: this.startedAt,
      error: this.lastError,
      message: this.statusMessage,
      qr: this.qr,
      qrUrl: this.qrUrl
    }
  }

  private persistCreds(): void {
    if (!this.creds) {
      this.opts.saveCreds(null)
      return
    }
    const tokenObj: Record<string, string> = {}
    let count = 0
    for (const [k, v] of this.contextTokens) {
      tokenObj[k] = v
      count += 1
      if (count >= 64) break
    }
    this.creds.contextTokens = tokenObj
    this.creds.lastPeerUserId = this.lastPeerUserId
    this.creds.savedAt = new Date().toISOString()
    this.opts.saveCreds(this.creds)
  }

  async autoStart(): Promise<void> {
    const creds = this.creds ?? this.opts.loadCreds()
    this.creds = creds
    if (!creds?.token || !creds.enabled) return
    await this.start().catch((err) => {
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `微信 Claw 自动连接失败：${this.lastError}`
      this.emitStatus()
    })
  }

  async startQrLogin(options?: { baseUrl?: string; botType?: string }): Promise<WechatClawStatusView> {
    this.stopPolling()
    this.qrNonce += 1
    const nonce = this.qrNonce
    this.qrAbort?.abort()
    const abort = new AbortController()
    this.qrAbort = abort

    const baseUrl = normalizeBaseUrl(options?.baseUrl || this.creds?.baseUrl)
    const botType = String(options?.botType || this.creds?.botType || DEFAULT_BOT_TYPE).trim() || DEFAULT_BOT_TYPE

    this.lastError = ''
    this.qr = ''
    this.qrUrl = ''
    this.phase = 'qr_loading'
    this.statusMessage = '正在获取微信 Claw 登录二维码…'
    this.emitStatus()

    try {
      const qrInfo = await this.fetchBotQrCode(baseUrl, botType, abort.signal)
      if (nonce !== this.qrNonce || abort.signal.aborted) return this.statusView()
      this.qrUrl = qrInfo.qrcodeImgContent
      this.qr = await QRCode.toDataURL(qrInfo.qrcodeImgContent, { width: 256, margin: 2 })
      this.phase = 'qr_waiting'
      this.statusMessage = '请使用微信扫描二维码确认绑定'
      this.emitStatus()

      void this.pollQrStatus({
        nonce,
        abort,
        baseUrl,
        botType,
        qrcode: qrInfo.qrcode,
        deadline: Date.now() + QR_TIMEOUT_MS
      })
    } catch (err) {
      if (nonce !== this.qrNonce || abort.signal.aborted) return this.statusView()
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `获取微信二维码失败：${this.lastError}`
      if (this.qrNonce === nonce) this.qrAbort = null
      this.emitStatus()
    }

    return this.statusView()
  }

  private async fetchBotQrCode(
    baseUrl: string,
    botType: string,
    signal: AbortSignal
  ): Promise<{ qrcode: string; qrcodeImgContent: string }> {
    const url = `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }
    const json = (await res.json()) as {
      qrcode?: string
      qrcode_img_content?: string
      ret?: number
      errmsg?: string
    }
    if (!json.qrcode || !json.qrcode_img_content) {
      throw new Error(json.errmsg || `未返回二维码数据：${JSON.stringify(json)}`)
    }
    return {
      qrcode: json.qrcode,
      qrcodeImgContent: json.qrcode_img_content
    }
  }

  private async pollQrStatus(params: {
    nonce: number
    abort: AbortController
    baseUrl: string
    botType: string
    qrcode: string
    deadline: number
  }): Promise<void> {
    const { nonce, abort, baseUrl, botType, deadline } = params
    let qrcode = params.qrcode
    let refreshCount = 0

    try {
      while (Date.now() < deadline) {
        if (abort.signal.aborted || nonce !== this.qrNonce) return
        const url = `${baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
        let data: {
          status?: 'wait' | 'scaned' | 'confirmed' | 'expired'
          bot_token?: string
          ilink_bot_id?: string
          baseurl?: string
          ilink_user_id?: string
        }
        try {
          const res = await fetch(url, {
            method: 'GET',
            headers: { 'iLink-App-ClientVersion': '1' },
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(38_000)])
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          data = (await res.json()) as typeof data
        } catch (err) {
          if (abort.signal.aborted || nonce !== this.qrNonce) return
          if (err instanceof Error && err.name === 'TimeoutError') {
            continue
          }
          await sleep(1500, abort.signal)
          continue
        }

        if (abort.signal.aborted || nonce !== this.qrNonce) return

        if (data.status === 'wait') {
          continue
        }
        if (data.status === 'scaned') {
          this.phase = 'qr_scanned'
          this.statusMessage = '已扫码，请在微信端点击确认授权…'
          this.emitStatus()
          continue
        }
        if (data.status === 'expired') {
          refreshCount += 1
          if (refreshCount > QR_REFRESH_LIMIT) {
            throw new Error('二维码已多次过期，请重新点击扫码绑定')
          }
          this.phase = 'qr_loading'
          this.statusMessage = '二维码已过期，正在刷新…'
          this.emitStatus()
          const next = await this.fetchBotQrCode(baseUrl, botType, abort.signal)
          if (abort.signal.aborted || nonce !== this.qrNonce) return
          qrcode = next.qrcode
          this.qrUrl = next.qrcodeImgContent
          this.qr = await QRCode.toDataURL(next.qrcodeImgContent, { width: 256, margin: 2 })
          this.phase = 'qr_waiting'
          this.statusMessage = '请使用微信扫描新二维码确认绑定'
          this.emitStatus()
          continue
        }
        if (data.status === 'confirmed') {
          if (!data.bot_token) {
            throw new Error('微信未返回 bot_token')
          }
          const finalBaseUrl = normalizeBaseUrl(data.baseurl || baseUrl)
          const accountId = String(data.ilink_bot_id || '')
          const userId = String(data.ilink_user_id || '')
          this.creds = {
            version: 1,
            enabled: true,
            token: data.bot_token,
            baseUrl: finalBaseUrl,
            botType,
            accountId,
            userId,
            allowFrom: this.creds?.allowFrom ?? [],
            syncBuf: '',
            lastPeerUserId: userId,
            contextTokens: {},
            savedAt: new Date().toISOString()
          }
          this.lastPeerUserId = userId
          this.contextTokens.clear()
          this.qr = ''
          this.qrUrl = ''
          this.persistCreds()
          await this.start()
          return
        }

        await sleep(1000, abort.signal)
      }
      throw new Error('扫码等待超时，请重新获取二维码')
    } catch (err) {
      if (abort.signal.aborted || nonce !== this.qrNonce) return
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `微信 Claw 扫码绑定失败：${this.lastError}`
      this.emitStatus()
    } finally {
      if (this.qrNonce === nonce) this.qrAbort = null
    }
  }

  async saveManualConfig(input: WechatClawCredsInput): Promise<WechatClawStatusView> {
    const token = input.token.trim()
    if (!token) {
      throw new Error('请填写微信 Claw Bot Token')
    }
    this.qrNonce += 1
    this.qrAbort?.abort()
    this.qrAbort = null
    this.qr = ''
    this.qrUrl = ''

    const prev = this.creds
    const tokenChanged = !prev || prev.token !== token
    const baseUrl = normalizeBaseUrl(input.baseUrl || prev?.baseUrl)
    const botType = String(input.botType || prev?.botType || DEFAULT_BOT_TYPE).trim() || DEFAULT_BOT_TYPE
    const accountId = String(input.accountId ?? prev?.accountId ?? '').trim()
    const userId = String(input.userId ?? prev?.userId ?? '').trim()
    const allowFrom = input.allowFrom !== undefined ? normalizeAllowList(input.allowFrom) : (prev?.allowFrom ?? [])

    if (tokenChanged) {
      this.contextTokens.clear()
    }

    this.creds = {
      version: 1,
      enabled: true,
      token,
      baseUrl,
      botType,
      accountId,
      userId,
      allowFrom,
      syncBuf: tokenChanged ? '' : (prev?.syncBuf ?? ''),
      lastPeerUserId: userId || prev?.lastPeerUserId || '',
      contextTokens: tokenChanged ? {} : (prev?.contextTokens ?? {}),
      savedAt: new Date().toISOString()
    }
    this.lastPeerUserId = this.creds.lastPeerUserId
    this.persistCreds()
    await this.restart()
    return this.statusView()
  }

  async start(): Promise<WechatClawStatusView> {
    const creds = this.creds ?? this.opts.loadCreds()
    if (!creds?.token) {
      throw new Error('尚未绑定微信 Claw Bot Token')
    }
    this.creds = { ...creds, enabled: true }
    this.persistCreds()

    if (this.polling) return this.statusView()

    this.pauseUntil = 0
    this.lastError = ''
    this.ready = false
    this.phase = 'connecting'
    this.statusMessage = '正在连接微信 Claw 长轮询网关…'
    this.emitStatus()

    const abort = new AbortController()
    this.pollAbort = abort
    this.polling = true
    void this.runPollLoop(abort)
    return this.statusView()
  }

  async restart(): Promise<WechatClawStatusView> {
    this.stopPolling()
    return this.start()
  }

  stop(): WechatClawStatusView {
    if (this.creds) {
      this.creds = { ...this.creds, enabled: false }
      this.persistCreds()
    }
    this.stopPolling()
    this.phase = 'idle'
    this.statusMessage = this.creds?.token ? '微信 Claw 已暂停' : '未绑定微信 Claw'
    this.emitStatus()
    return this.statusView()
  }

  async logout(): Promise<WechatClawStatusView> {
    this.qrNonce += 1
    this.qrAbort?.abort()
    this.qrAbort = null
    this.stopPolling()
    this.creds = null
    this.contextTokens.clear()
    this.lastPeerUserId = ''
    this.qr = ''
    this.qrUrl = ''
    this.lastError = ''
    this.phase = 'idle'
    this.statusMessage = '已解绑并退出微信 Claw'
    this.opts.saveCreds(null)
    this.emitStatus()
    return this.statusView()
  }

  shutdown(): void {
    this.qrNonce += 1
    this.qrAbort?.abort()
    this.qrAbort = null
    this.stopPolling()
  }

  private stopPolling(): void {
    this.polling = false
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = null
    }
    this.ready = false
  }

  private async runPollLoop(abort: AbortController): Promise<void> {
    let consecutiveFailures = 0

    while (!abort.signal.aborted && this.polling && this.creds?.token && this.creds.enabled) {
      if (this.pauseUntil > Date.now()) {
        const remainSec = Math.ceil((this.pauseUntil - Date.now()) / 1000)
        this.ready = false
        this.phase = 'error'
        this.statusMessage = `微信 Claw 会话已过期，暂停轮询（约 ${remainSec} 秒后重试）`
        this.emitStatus()
        try {
          await sleep(Math.min(30_000, this.pauseUntil - Date.now()), abort.signal)
        } catch {
          break
        }
        continue
      }

      try {
        const creds = this.creds
        const bodyObj = {
          get_updates_buf: creds.syncBuf || '',
          base_info: { channel_version: CHANNEL_VERSION }
        }
        const bodyStr = JSON.stringify(bodyObj)
        const res = await fetch(`${creds.baseUrl}/ilink/bot/getupdates`, {
          method: 'POST',
          headers: buildILinkHeaders(creds.token, bodyStr),
          body: bodyStr,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)])
        })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`)
        }
        const resp = (await res.json()) as {
          ret?: number
          errcode?: number
          errmsg?: string
          msgs?: ILinkWeixinMessage[]
          get_updates_buf?: string
        }

        const isErr =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isErr) {
          if (resp.errcode === SESSION_EXPIRED_ERRCODE || resp.ret === SESSION_EXPIRED_ERRCODE) {
            this.pauseUntil = Date.now() + SESSION_PAUSE_MS
            this.lastError = `会话过期 (errcode=${SESSION_EXPIRED_ERRCODE})，请重新扫码绑定`
            this.ready = false
            this.phase = 'error'
            this.statusMessage = this.lastError
            this.emitStatus()
            continue
          }
          throw new Error(resp.errmsg || `getupdates failed: ret=${resp.ret} errcode=${resp.errcode}`)
        }

        consecutiveFailures = 0
        if (!this.ready) {
          this.ready = true
          this.startedAt = new Date().toISOString()
          this.lastError = ''
          this.phase = 'connected'
          this.statusMessage = `已连接微信 Claw${creds.accountId ? ` (${creds.accountId})` : ''}`
          this.emitStatus()
        }

        if (typeof resp.get_updates_buf === 'string' && resp.get_updates_buf !== creds.syncBuf) {
          creds.syncBuf = resp.get_updates_buf
          this.persistCreds()
        }

        if (Array.isArray(resp.msgs) && resp.msgs.length > 0) {
          for (const msg of resp.msgs) {
            await this.handleInboundMsg(msg).catch((err) => {
              console.warn('[wechat-claw] handleInboundMsg error:', errorText(err))
            })
          }
        }
      } catch (err) {
        if (abort.signal.aborted || !this.polling) break
        if (err instanceof Error && err.name === 'TimeoutError') {
          // 长轮询超时属于正常保活窗口，重置连续失败计数
          consecutiveFailures = 0
          if (!this.ready && this.creds?.token) {
            this.ready = true
            this.startedAt = this.startedAt || new Date().toISOString()
            this.phase = 'connected'
            this.statusMessage = '已连接微信 Claw'
            this.emitStatus()
          }
          continue
        }
        consecutiveFailures += 1
        this.ready = false
        this.lastError = errorText(err)
        this.phase = 'error'
        this.statusMessage = `微信 Claw 轮询异常：${this.lastError}`
        this.emitStatus()

        const waitMs = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? BACKOFF_DELAY_MS : RETRY_DELAY_MS
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) consecutiveFailures = 0
        try {
          await sleep(waitMs, abort.signal)
        } catch {
          break
        }
      }
    }

    if (this.pollAbort === abort) {
      this.pollAbort = null
      this.polling = false
      this.ready = false
    }
  }

  private async handleInboundMsg(msg: ILinkWeixinMessage): Promise<void> {
    const creds = this.creds
    if (!creds) return
    // message_type === 2 表示机器人自身发出，忽略；仅处理 USER(1) 或未标明
    if (msg.message_type === 2) return

    const senderUserId = String(msg.from_user_id || '').trim()
    if (!senderUserId) return

    const msgId = String(msg.message_id ?? msg.seq ?? '')
    const dedupeKey = msgId || createHash('sha1').update(`${senderUserId}:${JSON.stringify(msg.item_list ?? [])}`).digest('hex')
    if (this.seenMessages.has(dedupeKey)) return
    this.seenMessages.add(dedupeKey)
    if (this.seenMessages.size > SEEN_LIMIT) {
      const oldest = this.seenMessages.values().next().value
      if (oldest) this.seenMessages.delete(oldest)
    }

    // 主人白名单校验：优先 allowFrom，否则在 ownerOnly 且已有绑定 userId 时校对
    if (creds.allowFrom.length > 0) {
      if (!creds.allowFrom.includes(senderUserId)) {
        console.warn(`[wechat-claw] ignored message from non-allowlisted user: ${senderUserId}`)
        return
      }
    } else if (this.opts.isOwnerOnly() && creds.userId && senderUserId !== creds.userId) {
      console.warn(`[wechat-claw] ignored message from unauthorized user: ${senderUserId}`)
      return
    }

    if (msg.context_token) {
      this.contextTokens.set(senderUserId, msg.context_token)
    }
    this.lastPeerUserId = senderUserId
    this.persistCreds()

    const peer: WechatPeer = {
      userId: senderUserId,
      contextToken: msg.context_token || this.contextTokens.get(senderUserId)
    }

    const text = extractTextFromItems(msg.item_list)
    if (!text) {
      await this.sendText('目前仅支持文本消息。', peer)
      return
    }

    await this.opts.onInboundMessage({
      text,
      peer,
      senderUserId,
      messageId: msgId
    })
  }

  async sendText(text: string, targetPeer?: WechatPeer): Promise<void> {
    if (isExplicitSilentMarkerText(text)) return
    const creds = this.creds
    if (!creds?.enabled || !creds.token) return

    const userId = targetPeer?.userId || this.lastPeerUserId || creds.userId
    if (!userId) return
    const contextToken = targetPeer?.contextToken || this.contextTokens.get(userId) || ''

    const chunks = splitChunks(text)
    if (chunks.length === 0) return

    for (const chunk of chunks) {
      const clientId = `mir-${Date.now()}-${randomBytes(4).toString('hex')}`
      const payload = {
        msg: {
          from_user_id: '',
          to_user_id: userId,
          client_id: clientId,
          message_type: 2, // BOT
          message_state: 2, // FINISH
          item_list: [{ type: 1, text_item: { text: chunk } }],
          ...(contextToken ? { context_token: contextToken } : {})
        },
        base_info: { channel_version: CHANNEL_VERSION }
      }
      const bodyStr = JSON.stringify(payload)
      const res = await fetch(`${creds.baseUrl}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: buildILinkHeaders(creds.token, bodyStr),
        body: bodyStr,
        signal: AbortSignal.timeout(15_000)
      })
      if (!res.ok) {
        throw new Error(`微信发送消息失败：HTTP ${res.status}`)
      }
      const resp = (await res.json()) as { ret?: number; errcode?: number; errmsg?: string }
      if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
        throw new Error(`微信发送消息失败：${resp.errmsg || resp.errcode || resp.ret}`)
      }
    }
  }
}
