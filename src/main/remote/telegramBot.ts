/**
 * Telegram Bot 远程通道实现（方案 A1：Bot Token + Deep-link 二维码配对 + 长轮询 getUpdates）。
 *
 * 特点：
 * 1. 所有请求统一走 `electron.net.fetch`（不可用时回退 Node fetch），自动继承 MIR 全局代理 / SOCKS5 / 系统代理。
 * 2. `startQrPairing(token?)`：
 *    - 调用 `getMe` 校验 Bot Token 并获取 `botUsername` / `botName`；
 *    - 生成一次性 `pairingCode`（有效期 5 分钟），生成 `https://t.me/<botUsername>?start=<pairingCode>` 二维码；
 *    - 立即启动轮询等待用户扫码点击 Start（`/start <pairingCode>`），捕获后自动绑定主人 `chatId` / `userId` / `username` 并切换至 `connected` 长轮询。
 * 3. 长轮询 `getUpdates`：
 *    - 持久化 `offset` 游标，重启不重复消费旧消息；
 *    - 支持 `ownerOnly`（默认绑定扫码主人）与 `allowFrom` 白名单过滤；
 *    - 收到消息时发送 `sendChatAction('typing')` 并回调 `onInboundMessage`；
 *    - `sendText` 支持 4096 字符分片及 Markdown 解析失败自动降级纯文本发送。
 */
import { randomBytes } from 'node:crypto'
import { net } from 'electron'
import QRCode from 'qrcode'
import type { TelegramBotConfigInput, TelegramBotStatusView, TelegramPhase } from '../../shared/remote'
import { isExplicitSilentMarkerText } from '../../shared/silentTurn'
import { writeRemoteGatewayLog } from './remoteLogger'

const TG_API_BASE = 'https://api.telegram.org'
const PAIRING_TTL_MS = 5 * 60 * 1000
const LONG_POLL_TIMEOUT_SEC = 25
const LONG_POLL_HTTP_TIMEOUT_MS = 35_000
const PAIRING_POLL_TIMEOUT_SEC = 10
const PAIRING_HTTP_TIMEOUT_MS = 18_000
const RETRY_DELAY_MS = 2_000
const BACKOFF_DELAY_MS = 15_000
const MAX_CONSECUTIVE_FAILURES = 3
const MAX_TEXT_CHUNK = 4096
const SEEN_LIMIT = 500

export interface TelegramBotCreds {
  version: 1
  enabled: boolean
  token: string
  botUsername: string
  botName: string
  boundChatId: string
  boundUserId: string
  boundUsername: string
  allowFrom: string[]
  ownerOnly: boolean
  offset: number
  lastMessageAt: number
  savedAt: string
}

export interface TelegramPeer {
  chatId: string
  userId?: string
  username?: string
}

export interface TelegramInboundMessage {
  text: string
  peer: TelegramPeer
  messageId: string
}

export interface TelegramBotServiceOptions {
  loadCreds: () => TelegramBotCreds | null
  saveCreds: (creds: TelegramBotCreds | null) => void
  isGlobalOwnerOnly: () => boolean
  onStatusChange: (status: TelegramBotStatusView) => void
  onInboundMessage: (msg: TelegramInboundMessage) => Promise<void>
}

interface TgApiResponse<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
}

interface TgUser {
  id: number
  is_bot?: boolean
  first_name?: string
  username?: string
}

interface TgChat {
  id: number
  type?: string
  username?: string
  first_name?: string
  title?: string
}

interface TgMessage {
  message_id: number
  date?: number
  from?: TgUser
  chat: TgChat
  text?: string
  caption?: string
}

interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function normalizeAllowList(list?: string[]): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const clean = String(item ?? '').trim().replace(/^@/, '')
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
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

function doFetch(url: string, init?: RequestInit): Promise<Response> {
  const fetchFn = typeof net?.fetch === 'function' ? net.fetch.bind(net) : fetch
  return fetchFn(url, init)
}

export class TelegramBotService {
  private readonly opts: TelegramBotServiceOptions
  private creds: TelegramBotCreds | null = null
  private phase: TelegramPhase = 'idle'
  private ready = false
  private startedAt = ''
  private lastError = ''
  private statusMessage = '尚未配置 Telegram Bot'
  private qrDataUrl = ''
  private deepLink = ''
  private pairingCode = ''
  private pairingExpiresAt = 0
  private pairingAbort: AbortController | null = null
  private pairingNonce = 0
  private pollAbort: AbortController | null = null
  private polling = false
  private seenUpdates = new Set<number>()

  constructor(opts: TelegramBotServiceOptions) {
    this.opts = opts
    this.creds = opts.loadCreds()
    if (this.creds?.token) {
      if (this.creds.boundChatId) {
        this.statusMessage = this.creds.enabled ? '已绑定，等待连接' : '已绑定（已暂停）'
      } else {
        this.statusMessage = '已保存 Token，等待扫码配对'
      }
    }
  }

  private emitStatus(): void {
    this.opts.onStatusChange(this.statusView())
  }

  private persistCreds(): void {
    if (!this.creds) {
      this.opts.saveCreds(null)
      return
    }
    this.creds.savedAt = new Date().toISOString()
    this.opts.saveCreds(this.creds)
  }

  statusView(): TelegramBotStatusView {
    const creds = this.creds
    const configured = Boolean(creds?.token)
    const loggedIn = Boolean(creds?.token && creds?.boundChatId)
    return {
      enabled: Boolean(creds?.enabled),
      configured,
      loggedIn,
      ready: this.ready,
      phase: this.phase,
      botUsername: creds?.botUsername || '',
      botName: creds?.botName || '',
      boundChatId: creds?.boundChatId || '',
      boundUserId: creds?.boundUserId || '',
      boundUsername: creds?.boundUsername || '',
      allowFrom: creds?.allowFrom ?? [],
      ownerOnly: creds?.ownerOnly ?? true,
      qrDataUrl: this.qrDataUrl,
      deepLink: this.deepLink,
      pairingExpiresAt: this.pairingExpiresAt,
      startedAt: this.startedAt,
      lastError: this.lastError,
      lastMessageAt: creds?.lastMessageAt ?? 0,
      message: this.statusMessage
    }
  }

  private async callTelegram<T>(
    token: string,
    method: string,
    body?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<T> {
    const url = `${TG_API_BASE}/bot${encodeURIComponent(token)}/${method}`
    const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? 15_000)
    const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal

    const res = await doFetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal
    })

    let json: TgApiResponse<T>
    try {
      json = (await res.json()) as TgApiResponse<T>
    } catch {
      throw new Error(`Telegram API HTTP ${res.status} ${res.statusText}`)
    }

    if (!res.ok || !json.ok || json.result === undefined) {
      const code = json.error_code ?? res.status
      const desc = json.description || res.statusText || 'Telegram API error'
      const err = new Error(`Telegram API (${code}): ${desc}`)
      ;(err as unknown as Record<string, unknown>).httpStatus = res.status
      ;(err as unknown as Record<string, unknown>).bizCode = code
      throw err
    }

    return json.result
  }

  async autoStart(): Promise<void> {
    const creds = this.creds ?? this.opts.loadCreds()
    this.creds = creds
    if (!creds?.token || !creds.enabled || !creds.boundChatId) return
    await this.start().catch((err) => {
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `Telegram 自动连接失败：${this.lastError}`
      this.emitStatus()
    })
  }

  async saveConfig(input: TelegramBotConfigInput): Promise<TelegramBotStatusView> {
    const prev = this.creds
    const nextToken = input.token !== undefined ? input.token.trim() : (prev?.token ?? '')
    if (!nextToken) {
      throw new Error('请填写 Telegram Bot Token')
    }

    const tokenChanged = !prev || prev.token !== nextToken
    let botUsername = prev?.botUsername ?? ''
    let botName = prev?.botName ?? ''

    if (tokenChanged || !botUsername) {
      const me = await this.callTelegram<TgUser>(nextToken, 'getMe')
      if (!me.username) {
        throw new Error('无法获取 Bot username，请检查 Bot Token 是否有效')
      }
      botUsername = me.username
      botName = me.first_name || me.username
    }

    const allowFrom =
      input.allowFrom !== undefined ? normalizeAllowList(input.allowFrom) : (prev?.allowFrom ?? [])
    const ownerOnly = input.ownerOnly !== undefined ? Boolean(input.ownerOnly) : (prev?.ownerOnly ?? true)
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (prev?.enabled ?? true)

    this.creds = {
      version: 1,
      enabled,
      token: nextToken,
      botUsername,
      botName,
      boundChatId: tokenChanged ? '' : (prev?.boundChatId ?? ''),
      boundUserId: tokenChanged ? '' : (prev?.boundUserId ?? ''),
      boundUsername: tokenChanged ? '' : (prev?.boundUsername ?? ''),
      allowFrom,
      ownerOnly,
      offset: tokenChanged ? 0 : (prev?.offset ?? 0),
      lastMessageAt: tokenChanged ? 0 : (prev?.lastMessageAt ?? 0),
      savedAt: new Date().toISOString()
    }
    this.persistCreds()
    this.lastError = ''

    if (this.creds.boundChatId && this.creds.enabled) {
      await this.restart()
    } else if (this.creds.boundChatId && !this.creds.enabled) {
      this.stopPolling()
      this.phase = 'idle'
      this.statusMessage = 'Telegram Bot 已暂停'
      this.emitStatus()
    } else {
      this.stopPolling()
      this.phase = 'idle'
      this.statusMessage = `已校验 @${botUsername}，请生成二维码完成绑定`
      this.emitStatus()
    }

    return this.statusView()
  }

  async startQrPairing(tokenInput?: string): Promise<TelegramBotStatusView> {
    this.stopPolling()
    this.pairingNonce += 1
    const nonce = this.pairingNonce
    this.pairingAbort?.abort()
    const abort = new AbortController()
    this.pairingAbort = abort

    const token = (tokenInput !== undefined ? tokenInput : this.creds?.token || '').trim()
    if (!token) {
      throw new Error('请先输入 BotFather 提供的 Bot Token')
    }

    this.lastError = ''
    this.qrDataUrl = ''
    this.deepLink = ''
    this.pairingCode = ''
    this.pairingExpiresAt = 0
    this.phase = 'qr_loading'
    this.statusMessage = '正在校验 Bot Token 并生成绑定二维码…'
    this.emitStatus()

    try {
      const me = await this.callTelegram<TgUser>(token, 'getMe', undefined, { signal: abort.signal })
      if (nonce !== this.pairingNonce || abort.signal.aborted) return this.statusView()
      if (!me.username) {
        throw new Error('该 Bot 未设置 username，无法生成 t.me 配对链接')
      }

      const prev = this.creds
      const tokenChanged = !prev || prev.token !== token
      this.creds = {
        version: 1,
        enabled: true,
        token,
        botUsername: me.username,
        botName: me.first_name || me.username,
        boundChatId: tokenChanged ? '' : (prev?.boundChatId ?? ''),
        boundUserId: tokenChanged ? '' : (prev?.boundUserId ?? ''),
        boundUsername: tokenChanged ? '' : (prev?.boundUsername ?? ''),
        allowFrom: prev?.allowFrom ?? [],
        ownerOnly: prev?.ownerOnly ?? true,
        offset: tokenChanged ? 0 : (prev?.offset ?? 0),
        lastMessageAt: tokenChanged ? 0 : (prev?.lastMessageAt ?? 0),
        savedAt: new Date().toISOString()
      }
      this.persistCreds()

      const code = `mir_${randomBytes(6).toString('hex')}`
      const link = `https://t.me/${me.username}?start=${code}`
      const qr = await QRCode.toDataURL(link, { width: 256, margin: 2 })
      if (nonce !== this.pairingNonce || abort.signal.aborted) return this.statusView()

      this.pairingCode = code
      this.deepLink = link
      this.qrDataUrl = qr
      this.pairingExpiresAt = Date.now() + PAIRING_TTL_MS
      this.phase = 'qr_waiting'
      this.statusMessage = `请用手机 Telegram 扫描二维码并点击底部的 Start 按钮完成绑定`
      this.emitStatus()

      writeRemoteGatewayLog({
        channel: 'telegram',
        event: 'pairing_qr_generated',
        note: `bot=@${me.username}`
      })

      void this.pollForPairing({
        nonce,
        abort,
        token,
        code,
        deadline: this.pairingExpiresAt
      })
    } catch (err) {
      if (nonce !== this.pairingNonce || abort.signal.aborted) return this.statusView()
      this.lastError = errorText(err)
      this.phase = 'error'
      this.statusMessage = `生成绑定二维码失败：${this.lastError}`
      if (this.pairingNonce === nonce) this.pairingAbort = null
      this.emitStatus()
      writeRemoteGatewayLog({
        channel: 'telegram',
        event: 'pairing_qr_failed',
        error: this.lastError
      })
    }

    return this.statusView()
  }

  private async pollForPairing(params: {
    nonce: number
    abort: AbortController
    token: string
    code: string
    deadline: number
  }): Promise<void> {
    const { nonce, abort, token, code, deadline } = params
    let offset = this.creds?.offset ?? 0

    try {
      while (Date.now() < deadline) {
        if (abort.signal.aborted || nonce !== this.pairingNonce) return
        try {
          const updates = await this.callTelegram<TgUpdate[]>(
            token,
            'getUpdates',
            {
              offset,
              timeout: PAIRING_POLL_TIMEOUT_SEC,
              allowed_updates: ['message']
            },
            { signal: abort.signal, timeoutMs: PAIRING_HTTP_TIMEOUT_MS }
          )

          if (abort.signal.aborted || nonce !== this.pairingNonce) return

          for (const upd of updates) {
            offset = Math.max(offset, upd.update_id + 1)
            const msg = upd.message
            const text = (msg?.text || '').trim()
            if (!msg || !text) continue

            // 匹配 `/start <code>` 或 `/start@botUsername <code>`
            const match = text.match(/^\/start(?:@\S+)?\s+(\S+)$/i)
            if (match && match[1] === code) {
              const chatId = String(msg.chat.id)
              const userId = msg.from ? String(msg.from.id) : chatId
              const username = msg.from?.username || msg.chat.username || msg.from?.first_name || chatId

              if (this.creds) {
                this.creds.boundChatId = chatId
                this.creds.boundUserId = userId
                this.creds.boundUsername = username
                this.creds.offset = offset
                this.creds.enabled = true
                this.creds.lastMessageAt = Date.now()
                this.persistCreds()
              }

              this.qrDataUrl = ''
              this.deepLink = ''
              this.pairingCode = ''
              this.pairingExpiresAt = 0

              writeRemoteGatewayLog({
                channel: 'telegram',
                event: 'pairing_confirmed',
                note: `user=${username}`
              })

              await this.sendTextRaw(
                token,
                chatId,
                '✅ 已成功绑定 Mirai！现在可以直接在这里发送消息与桌面端主会话对话（发送 /help 查看指令）。'
              ).catch(() => {})

              await this.start()
              return
            }
          }

          if (this.creds && offset !== this.creds.offset) {
            this.creds.offset = offset
            this.persistCreds()
          }
        } catch (err) {
          if (abort.signal.aborted || nonce !== this.pairingNonce) return
          if (err instanceof Error && err.name === 'TimeoutError') {
            continue
          }
          await sleep(1500, abort.signal)
        }
      }

      throw new Error('扫码配对超时（5 分钟），请重新生成二维码')
    } catch (err) {
      if (abort.signal.aborted || nonce !== this.pairingNonce) return
      this.lastError = errorText(err)
      this.phase = 'error'
      this.qrDataUrl = ''
      this.pairingCode = ''
      this.pairingExpiresAt = 0
      this.statusMessage = `Telegram 配对失败：${this.lastError}`
      this.emitStatus()
    } finally {
      if (this.pairingNonce === nonce) this.pairingAbort = null
    }
  }

  async start(): Promise<TelegramBotStatusView> {
    const creds = this.creds ?? this.opts.loadCreds()
    if (!creds?.token) {
      throw new Error('尚未配置 Telegram Bot Token')
    }
    if (!creds.boundChatId) {
      throw new Error('尚未完成扫码绑定主人账号')
    }

    this.pairingNonce += 1
    this.pairingAbort?.abort()
    this.pairingAbort = null
    this.qrDataUrl = ''
    this.deepLink = ''
    this.pairingCode = ''
    this.pairingExpiresAt = 0

    this.creds = { ...creds, enabled: true }
    this.persistCreds()

    if (this.polling) return this.statusView()

    this.lastError = ''
    this.ready = false
    this.phase = 'connecting'
    this.statusMessage = `正在连接 Telegram Bot (@${creds.botUsername || 'bot'})…`
    this.emitStatus()

    const abort = new AbortController()
    this.pollAbort = abort
    this.polling = true
    void this.runPollLoop(abort)
    return this.statusView()
  }

  async restart(): Promise<TelegramBotStatusView> {
    this.stopPolling()
    return this.start()
  }

  stop(): TelegramBotStatusView {
    this.pairingNonce += 1
    this.pairingAbort?.abort()
    this.pairingAbort = null
    this.qrDataUrl = ''
    this.deepLink = ''
    this.pairingCode = ''
    this.pairingExpiresAt = 0

    if (this.creds) {
      this.creds = { ...this.creds, enabled: false }
      this.persistCreds()
    }
    this.stopPolling()
    this.phase = 'idle'
    this.statusMessage = this.creds?.boundChatId ? 'Telegram Bot 已暂停' : '尚未配置 Telegram Bot'
    this.emitStatus()
    return this.statusView()
  }

  async logout(): Promise<TelegramBotStatusView> {
    this.pairingNonce += 1
    this.pairingAbort?.abort()
    this.pairingAbort = null
    this.stopPolling()
    this.creds = null
    this.seenUpdates.clear()
    this.qrDataUrl = ''
    this.deepLink = ''
    this.pairingCode = ''
    this.pairingExpiresAt = 0
    this.lastError = ''
    this.startedAt = ''
    this.phase = 'idle'
    this.statusMessage = '已解绑并清空 Telegram Bot 凭据'
    this.opts.saveCreds(null)
    this.emitStatus()
    return this.statusView()
  }

  shutdown(): void {
    this.pairingNonce += 1
    this.pairingAbort?.abort()
    this.pairingAbort = null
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

    // 先验证一次 getMe 确保 token 仍有效
    try {
      const creds = this.creds
      if (creds?.token) {
        const me = await this.callTelegram<TgUser>(creds.token, 'getMe', undefined, {
          signal: abort.signal
        })
        if (me.username && this.creds) {
          this.creds.botUsername = me.username
          this.creds.botName = me.first_name || me.username
          this.persistCreds()
        }
      }
    } catch (err) {
      if (!abort.signal.aborted && this.polling) {
        this.lastError = errorText(err)
        this.phase = 'reconnecting'
        this.statusMessage = `Telegram 握手失败，准备重试：${this.lastError}`
        this.emitStatus()
      }
    }

    while (!abort.signal.aborted && this.polling && this.creds?.token && this.creds.enabled) {
      try {
        const creds = this.creds
        const updates = await this.callTelegram<TgUpdate[]>(
          creds.token,
          'getUpdates',
          {
            offset: creds.offset || 0,
            timeout: LONG_POLL_TIMEOUT_SEC,
            allowed_updates: ['message']
          },
          { signal: abort.signal, timeoutMs: LONG_POLL_HTTP_TIMEOUT_MS }
        )

        consecutiveFailures = 0
        if (!this.ready) {
          this.ready = true
          this.startedAt = new Date().toISOString()
          this.lastError = ''
          this.phase = 'connected'
          this.statusMessage = `已连接 Telegram (@${creds.botUsername})`
          this.emitStatus()
          writeRemoteGatewayLog({
            channel: 'telegram',
            event: 'connected',
            note: `bot=@${creds.botUsername}`
          })
        }

        if (updates.length > 0) {
          let maxOffset = creds.offset || 0
          for (const upd of updates) {
            if (upd.update_id + 1 > maxOffset) {
              maxOffset = upd.update_id + 1
            }
          }
          if (maxOffset !== creds.offset) {
            creds.offset = maxOffset
            this.persistCreds()
          }

          for (const upd of updates) {
            await this.handleUpdate(upd).catch((err) => {
              console.warn('[telegram] handleUpdate error:', errorText(err))
            })
          }
        }
      } catch (err) {
        if (abort.signal.aborted || !this.polling) break
        if (err instanceof Error && err.name === 'TimeoutError') {
          consecutiveFailures = 0
          if (!this.ready && this.creds?.token) {
            this.ready = true
            this.startedAt = this.startedAt || new Date().toISOString()
            this.phase = 'connected'
            this.statusMessage = `已连接 Telegram (@${this.creds.botUsername})`
            this.emitStatus()
          }
          continue
        }

        consecutiveFailures += 1
        this.ready = false
        this.lastError = errorText(err)
        this.phase = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? 'error' : 'reconnecting'
        this.statusMessage = `Telegram 轮询异常：${this.lastError}`
        this.emitStatus()

        writeRemoteGatewayLog({
          channel: 'telegram',
          event: 'poll_error',
          error: this.lastError
        })

        const waitMs =
          consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? BACKOFF_DELAY_MS : RETRY_DELAY_MS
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

  private isSenderAllowed(chatId: string, userId: string, username: string): boolean {
    const creds = this.creds
    if (!creds) return false
    const cleanUsername = username.replace(/^@/, '')

    if (creds.allowFrom.length > 0) {
      return (
        creds.allowFrom.includes(chatId) ||
        creds.allowFrom.includes(userId) ||
        (cleanUsername ? creds.allowFrom.includes(cleanUsername) : false)
      )
    }

    const enforceOwner = creds.ownerOnly && this.opts.isGlobalOwnerOnly()
    if (enforceOwner && creds.boundChatId) {
      return chatId === creds.boundChatId || (creds.boundUserId ? userId === creds.boundUserId : false)
    }
    return true
  }

  private async handleUpdate(upd: TgUpdate): Promise<void> {
    if (this.seenUpdates.has(upd.update_id)) return
    this.seenUpdates.add(upd.update_id)
    if (this.seenUpdates.size > SEEN_LIMIT) {
      const oldest = this.seenUpdates.values().next().value
      if (oldest !== undefined) this.seenUpdates.delete(oldest)
    }

    const msg = upd.message
    if (!msg) return
    if (msg.from?.is_bot) return

    const chatId = String(msg.chat.id)
    const userId = msg.from ? String(msg.from.id) : chatId
    const username = msg.from?.username || msg.chat.username || msg.from?.first_name || ''

    if (!this.isSenderAllowed(chatId, userId, username)) {
      console.warn(`[telegram] ignored message from unauthorized user: chat=${chatId}, user=${userId}`)
      return
    }

    const rawText = (msg.text || msg.caption || '').trim()
    if (!rawText) {
      await this.sendText('目前仅支持文本消息。', { chatId, userId, username })
      return
    }

    // 忽略纯配对命令重复触发，若用户在已连接状态下发 /start 则友好提示
    if (/^\/start(?:@\S+)?(?:\s+\S+)?$/i.test(rawText)) {
      await this.sendText('👋 Mirai Telegram 通道已就绪，直接发送消息即可开始对话，发送 /help 查看指令。', {
        chatId,
        userId,
        username
      })
      return
    }

    if (this.creds) {
      this.creds.lastMessageAt = Date.now()
      this.persistCreds()
      this.emitStatus()
    }

    // 发送 typing 动作反馈
    void this.sendTyping(chatId)

    await this.opts.onInboundMessage({
      text: rawText,
      peer: { chatId, userId, username },
      messageId: String(msg.message_id)
    })
  }

  async sendTyping(chatId?: string): Promise<void> {
    const creds = this.creds
    if (!creds?.enabled || !creds.token) return
    const targetChat = chatId || creds.boundChatId
    if (!targetChat) return
    await this.callTelegram(creds.token, 'sendChatAction', {
      chat_id: targetChat,
      action: 'typing'
    }).catch(() => {})
  }

  private async sendTextRaw(token: string, chatId: string, text: string): Promise<void> {
    const chunks = splitChunks(text)
    for (const chunk of chunks) {
      try {
        await this.callTelegram(token, 'sendMessage', {
          chat_id: chatId,
          text: chunk,
          parse_mode: 'Markdown',
          disable_web_page_preview: true
        })
      } catch (err) {
        // Markdown 解析失败等 400 错误自动降级为纯文本
        const msg = errorText(err)
        if (/parse|markdown|entities|400/i.test(msg)) {
          await this.callTelegram(token, 'sendMessage', {
            chat_id: chatId,
            text: chunk,
            disable_web_page_preview: true
          })
        } else {
          throw err
        }
      }
    }
  }

  async sendText(text: string, targetPeer?: TelegramPeer): Promise<void> {
    if (isExplicitSilentMarkerText(text)) return
    const creds = this.creds
    if (!creds?.enabled || !creds.token) return
    const chatId = targetPeer?.chatId || creds.boundChatId
    if (!chatId) return
    await this.sendTextRaw(creds.token, chatId, text)
  }
}
