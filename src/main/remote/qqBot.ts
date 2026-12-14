/**
 * QQ 机器人通道（腾讯 QQ 开放平台官方 Lite Bind 扫码 + WebSocket 网关）。
 *
 * 流程：
 * 1. createBindTask -> POST https://q.qq.com/lite/create_bind_task
 * 2. 生成二维码 URL: https://q.qq.com/qqbot/openclaw/connect.html?task_id=...
 * 3. 轮询 poll_bind_result，拿到加密凭据后用本地 bindKey (AES-256-GCM) 解密出 appId / appSecret / userOpenid
 * 4. 使用 @tencent-connect/qqbot-nodejs 建立 WebSocket 长连接
 */
import { createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import { QQBot, UploadDailyLimitExceededError, contentSanitizer, mentionGate, messageFilter } from '@tencent-connect/qqbot-nodejs'
import type { QqBotStatusView, RemoteLoginState } from '../../shared/remote'
import { isExplicitSilentMarkerText } from '../../shared/silentTurn'
import { writeRemoteGatewayLog } from './remoteLogger'

const DEFAULT_BIND_HOST = 'https://q.qq.com'
const BIND_PATH = '/qqbot/openclaw/connect.html'
const BIND_POLL_MS = 2000
const BIND_TIMEOUT_MS = 300_000
const BIND_REFRESH_LIMIT = 3
const SEEN_LIMIT = 500
const TYPING_DURATION_SEC = 30
const TYPING_REFRESH_MS = 25_000
const TYPING_MAX_MS = 600_000
const MAX_TEXT_CHUNK = 1800
export const PASSIVE_REPLY_LIMIT = 4
export const PASSIVE_REPLY_TTL_MS = 5 * 60 * 1000
const PASSIVE_REPLY_MAX_TRACKED = 1000
const SEND_FAIL_ERROR_PREFIX = 'QQ 发送失败'

const URL_PATTERN = /https?:\/\/[^\s<>()[\]{}"'`\u4e00-\u9fff]+/gi
const QQ_URL_BLOCKED_BIZ_CODES = new Set([40054005, 11254])
const QQ_PASSIVE_EXPIRED_OR_LIMIT_BIZ_CODES = new Set([
  11251, // 被动回复超时/过期
  11252, // 被动回复次数超限
  304003, // msg_id 无效/超时
  304022, // 被动消息回复次数超限
  40034001, // 被动回复超时
  40034002 // 被动回复次数超限
])
const QQ_PROACTIVE_QUOTA_BIZ_CODES = new Set([
  11253, // 主动消息配额/频控超限
  304023, // 主动消息频控/配额超限
  22009 // 消息发送频控
])

export interface QqBotCreds {
  version: 1
  appId: string
  appSecret: string
  userOpenid: string
  savedAt: string
}

export interface QqPeer {
  scope: 'c2c' | 'group'
  targetId: string
  msgId?: string
  msgReceivedAt?: number
}

export interface RemoteInboundAttachment {
  kind: 'image' | 'file' | 'voice' | 'video'
  name: string
  mimeType: string
  localPath: string
  size: number
  base64?: string
  asrText?: string
}

export type QqOutboundMediaType = 'image' | 'file' | 'video' | 'voice' | 'auto'

export interface QqSendMediaInput {
  filePath: string
  mediaType?: QqOutboundMediaType
  caption?: string
}

export interface QqSendMediaResult {
  ok: true
  mediaType: Exclude<QqOutboundMediaType, 'auto'>
  fileName: string
  size: number
  filePath: string
  captionSent: boolean
}

export interface QqInboundMessage {
  text: string
  peer: QqPeer
  senderOpenid: string
  messageId: string
  attachments?: RemoteInboundAttachment[]
}

const INBOUND_MAX_BYTES = 50 * 1024 * 1024 // 50MB
const INBOUND_IMAGE_BASE64_MAX_BYTES = 10 * 1024 * 1024 // 10MB
const INBOUND_DOWNLOAD_TIMEOUT_MS = 30_000
const OUTBOUND_LIMITS_BYTES: Record<Exclude<QqOutboundMediaType, 'auto'>, number> = {
  image: 30 * 1024 * 1024,
  file: 100 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  voice: 20 * 1024 * 1024
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const VIDEO_EXTS = new Set(['.mp4', '.mov'])
const VOICE_EXTS = new Set(['.amr', '.wav', '.mp3', '.silk'])

export function detectQqMediaType(filePath: string, requested: QqOutboundMediaType = 'auto'): Exclude<QqOutboundMediaType, 'auto'> {
  if (requested && requested !== 'auto') return requested
  const ext = path.extname(filePath).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (VOICE_EXTS.has(ext)) return 'voice'
  return 'file'
}

export function sanitizeMediaFileName(rawName: string, fallbackExt = ''): string {
  const base = path.basename(String(rawName || '').trim() || 'attachment')
  const cleaned = base
    .replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  const safe = cleaned || 'attachment'
  const truncated = safe.length > 120 ? safe.slice(0, 120) : safe
  if (fallbackExt && !path.extname(truncated)) {
    return `${truncated}${fallbackExt}`
  }
  return truncated
}

export function normalizeAttachmentUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  return trimmed
}

function inferAttachmentKind(contentType: string, fileName: string, isVoice = false): RemoteInboundAttachment['kind'] {
  if (isVoice) return 'voice'
  const mime = contentType.toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/') || mime.includes('voice') || mime.includes('silk') || mime.includes('amr')) return 'voice'
  const ext = path.extname(fileName).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (VOICE_EXTS.has(ext)) return 'voice'
  return 'file'
}

function extFromMimeType(mimeType: string): string {
  const mime = mimeType.toLowerCase().split(';')[0].trim()
  if (mime === 'image/png') return '.png'
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg'
  if (mime === 'image/gif') return '.gif'
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/bmp') return '.bmp'
  if (mime === 'video/mp4') return '.mp4'
  if (mime === 'video/quicktime') return '.mov'
  if (mime === 'audio/wav' || mime === 'audio/x-wav') return '.wav'
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') return '.mp3'
  if (mime === 'audio/amr') return '.amr'
  if (mime === 'application/pdf') return '.pdf'
  if (mime === 'text/plain') return '.txt'
  return ''
}

function getQqInboundMediaDir(): string {
  const dir = path.join(os.homedir(), '.mir', 'assistant-workspace', '.remote-media', 'qq')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

function formatQqMediaSendError(err: unknown): string {
  if (err instanceof UploadDailyLimitExceededError) {
    return `QQ 文件上传已达到每日上限（${err.message}）`
  }
  const meta = extractQqApiErrorMeta(err)
  const combined = `${meta.bizMessage ?? ''} ${meta.message}`.toLowerCase()
  if (
    meta.bizCode === 11255 ||
    meta.bizCode === 304045 ||
    combined.includes('file permission') ||
    combined.includes('无权限') ||
    combined.includes('没有权限') ||
    combined.includes('not authorized')
  ) {
    return `QQ 机器人暂无发送该类型文件/媒体的权限（${meta.bizCode ?? meta.httpStatus ?? '权限受限'}）：${meta.bizMessage || meta.message}`
  }
  return formatQqSendFailureError(err)
}

interface ActiveSession {
  bot: QQBot
  appId: string
  userOpenid: string
  startedAt: string
  abort: AbortController
  stopping: boolean
  ready: boolean
  error: string
}

interface TypingState {
  key: string
  peer: QqPeer
  startedAt: number
  cancelled: boolean
  timer?: ReturnType<typeof setTimeout>
}

interface PassiveReplyUsage {
  count: number
  firstUsedAt: number
}

export interface QqBotServiceOptions {
  loadCreds: () => QqBotCreds | null
  saveCreds: (creds: QqBotCreds | null) => void
  isOwnerOnly: () => boolean
  getSessionMeta: () => { sessionId: string; primarySessionId: string; agentId: string; cwd: string }
  onStatusChange: (status: QqBotStatusView) => void
  onInboundMessage: (msg: QqInboundMessage) => Promise<void>
}

function bindHost(): string {
  return String(process.env.QQ_BIND_HOST || DEFAULT_BIND_HOST).replace(/\/$/, '')
}

function bindHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'user-agent': 'mir-ide/0.2 (+qq-bot)'
  }
}

export function decryptBindSecret(encryptedSecret: string, bindKey: string): string {
  const payload = Buffer.from(String(encryptedSecret || ''), 'base64')
  const key = Buffer.from(String(bindKey || ''), 'base64')
  if (payload.length <= 28) throw new Error('QQ 返回的加密凭据格式无效')
  if (key.length !== 32) throw new Error('QQ 绑定密钥格式无效')
  const iv = payload.subarray(0, 12)
  const tag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(12, payload.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

function bindStatusOf(data: Record<string, unknown> | undefined): number {
  const value = data?.status
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const upper = value.toUpperCase()
    if (upper === 'COMPLETED') return 2
    if (upper === 'PENDING') return 1
    if (upper === 'EXPIRED') return 3
  }
  return 0
}

async function requestJson<T = Record<string, unknown>>(
  url: string,
  options: { method: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal; timeoutMs?: number }
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000)
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const res = await fetch(url, {
      method: options.method,
      headers: options.headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }
    return (await res.json()) as T
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', onAbort)
  }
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
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface QqApiErrorMeta {
  httpStatus?: number
  bizCode?: number
  bizMessage?: string
  message: string
}

function extractQqApiErrorMeta(err: unknown): QqApiErrorMeta {
  const message = errorText(err)
  if (!err || typeof err !== 'object') {
    return { message }
  }
  const rec = err as Record<string, unknown>
  const httpStatus = typeof rec.httpStatus === 'number' ? rec.httpStatus : undefined
  const rawBizCode = rec.bizCode ?? rec.code ?? rec.err_code
  const bizCode =
    typeof rawBizCode === 'number' && Number.isFinite(rawBizCode)
      ? rawBizCode
      : typeof rawBizCode === 'string' && /^\d+$/.test(rawBizCode)
        ? Number(rawBizCode)
        : undefined
  const bizMessage = typeof rec.bizMessage === 'string' ? rec.bizMessage : undefined
  return { httpStatus, bizCode, bizMessage, message }
}

function containsUrl(text: string): boolean {
  URL_PATTERN.lastIndex = 0
  return URL_PATTERN.test(text)
}

/**
 * 识别 QQ 开放平台 URL 策略拦截错误（非 msgId 失效类错误）。
 */
export function isQqUrlBlockedError(err: unknown): boolean {
  const meta = extractQqApiErrorMeta(err)
  if (meta.bizCode !== undefined && QQ_URL_BLOCKED_BIZ_CODES.has(meta.bizCode)) {
    return true
  }
  const combined = `${meta.bizMessage ?? ''} ${meta.message}`.toLowerCase()
  return (
    combined.includes('不允许发送url') ||
    combined.includes('不允许发送链接') ||
    combined.includes('禁止发送url') ||
    combined.includes('url is not allowed') ||
    combined.includes('not allowed to send url') ||
    (combined.includes('url') && (combined.includes('不允许') || combined.includes('禁止') || combined.includes('not allowed') || combined.includes('blocked')))
  )
}

/**
 * 区分被动回复过期 / 次数超限 / msgId 无效类错误，与内容风控类错误隔离开。
 */
export function isQqPassiveReplyExpiredOrLimitError(err: unknown): boolean {
  if (isQqUrlBlockedError(err)) return false
  const meta = extractQqApiErrorMeta(err)
  if (meta.bizCode !== undefined && QQ_PASSIVE_EXPIRED_OR_LIMIT_BIZ_CODES.has(meta.bizCode)) {
    return true
  }
  const combined = `${meta.bizMessage ?? ''} ${meta.message}`.toLowerCase()
  return (
    combined.includes('msg_id') ||
    combined.includes('msgid') ||
    combined.includes('被动回复') ||
    combined.includes('passive') ||
    combined.includes('回复次数') ||
    combined.includes('reply limit') ||
    combined.includes('expired') ||
    combined.includes('超时') ||
    combined.includes('过期')
  )
}

function isQqProactiveQuotaOrRateLimitError(err: unknown): boolean {
  if (isQqUrlBlockedError(err)) return false
  const meta = extractQqApiErrorMeta(err)
  if (meta.httpStatus === 429) return true
  if (meta.bizCode !== undefined && QQ_PROACTIVE_QUOTA_BIZ_CODES.has(meta.bizCode)) {
    return true
  }
  const combined = `${meta.bizMessage ?? ''} ${meta.message}`.toLowerCase()
  return (
    combined.includes('配额') ||
    combined.includes('频控') ||
    combined.includes('限流') ||
    combined.includes('频率') ||
    combined.includes('quota') ||
    combined.includes('rate limit') ||
    combined.includes('too many requests') ||
    combined.includes('exceed')
  )
}

/**
 * 将纯文本中的 `http://` / `https://` URL 转为可读且不被 QQ 判定为外链的形式：
 * - 去除协议前缀 `https://` / `http://`
 * - 将 host（域名 / IP）中的 `.` 替换为全角 `．`
 * - 保持路径、查询串、锚点可读；对普通非 URL 文本（如版本号 v1.2.3、文件名 foo.ts）无影响；幂等。
 */
export function sanitizeTextForQqUrlPolicy(text: string): string {
  if (!text) return text
  return text.replace(/https?:\/\/[^\s<>()[\]{}"'`\u4e00-\u9fff]+/gi, (rawUrl) => {
    // 剥离尾部常见中英文标点，避免误吞句末标点
    let url = rawUrl
    let trailing = ''
    while (url.length > 0 && /[.,;:!?，。；：！？、]$/.test(url)) {
      trailing = url.slice(-1) + trailing
      url = url.slice(0, -1)
    }
    const withoutScheme = url.replace(/^https?:\/\//i, '')
    const sepIdx = withoutScheme.search(/[/?#]/)
    const authority = sepIdx >= 0 ? withoutScheme.slice(0, sepIdx) : withoutScheme
    const rest = sepIdx >= 0 ? withoutScheme.slice(sepIdx) : ''
    const safeAuthority = authority.replace(/\./g, '．')
    return `${safeAuthority}${rest}${trailing}`
  })
}

export interface PassiveReplyCheckResult {
  allowed: boolean
  reason?: string
}

/**
 * 校验被动回复窗口（5 分钟 TTL + 单消息回复次数上限）。
 * 同时支持独立单测调用（可注入 now / usage map）。
 */
export function evaluatePassiveReplyWindow(params: {
  msgId: string
  msgReceivedAt?: number
  usage?: { count: number; firstUsedAt: number }
  now?: number
}): PassiveReplyCheckResult {
  const now = params.now ?? Date.now()
  const { msgReceivedAt, usage } = params
  const windowStart = msgReceivedAt ?? usage?.firstUsedAt
  if (windowStart !== undefined && now - windowStart >= PASSIVE_REPLY_TTL_MS) {
    return { allowed: false, reason: `msgId expired (>= ${PASSIVE_REPLY_TTL_MS / 60_000}m)` }
  }
  if (usage && usage.count >= PASSIVE_REPLY_LIMIT) {
    return { allowed: false, reason: `passive reply limit reached (${usage.count}/${PASSIVE_REPLY_LIMIT})` }
  }
  return { allowed: true }
}

function formatQqSendFailureError(err: unknown): string {
  const meta = extractQqApiErrorMeta(err)
  const codePart = meta.bizCode !== undefined ? ` (${meta.bizCode})` : meta.httpStatus ? ` (HTTP ${meta.httpStatus})` : ''
  const rawDetail = (meta.bizMessage || meta.message || '未知错误').replace(/[\r\n]+/g, ' ').trim()
  const detail = rawDetail.length > 120 ? `${rawDetail.slice(0, 120)}…` : rawDetail
  return `${SEND_FAIL_ERROR_PREFIX}${codePart}: ${detail}`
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

export class QqBotService {
  private readonly opts: QqBotServiceOptions
  private login: RemoteLoginState = { phase: 'idle', message: '未连接 QQ 机器人' }
  private loginNonce = 0
  private loginAbort: AbortController | undefined
  private session: ActiveSession | undefined
  private peer: QqPeer | undefined
  private lastError = ''
  private seenMessages = new Set<string>()
  private passiveReplyUsage = new Map<string, PassiveReplyUsage>()
  private typingTargets = new Map<string, TypingState>()
  private typingLocks = new Map<string, Promise<unknown>>()
  private typingSeq = 0

  constructor(opts: QqBotServiceOptions) {
    this.opts = opts
  }

  private emitStatus(): void {
    this.opts.onStatusChange(this.statusView())
  }

  statusView(): QqBotStatusView {
    const meta = this.opts.getSessionMeta()
    const s = this.session
    return {
      loggedIn: Boolean(s),
      ready: Boolean(s?.ready),
      appId: s?.appId ?? '',
      userOpenid: s?.userOpenid ?? '',
      startedAt: s?.startedAt ?? '',
      error: this.lastError,
      activeSessionId: meta.sessionId,
      primarySessionId: meta.primarySessionId,
      activeAgentId: meta.agentId,
      activeCwd: meta.cwd,
      login: { ...this.login }
    }
  }

  async autoStart(): Promise<void> {
    if (this.session) return
    if (['connecting', 'waiting', 'starting'].includes(this.login.phase)) return
    const creds = this.opts.loadCreds()
    if (!creds?.appId || !creds?.appSecret) return
    try {
      await this.startSession(creds)
    } catch (error) {
      this.lastError = errorText(error)
      this.login = { phase: 'error', message: `上次的 QQ 机器人登录不可用：${this.lastError}` }
      this.emitStatus()
    }
  }

  private async createBindTask(signal: AbortSignal): Promise<{ bindKey: string; taskId: string; qr: string }> {
    const bindKey = randomBytes(32).toString('base64')
    const created = await requestJson<{ retcode?: number; data?: { task_id?: string } }>(
      `${bindHost()}/lite/create_bind_task`,
      {
        method: 'POST',
        headers: bindHeaders(),
        body: { key: bindKey },
        signal,
        timeoutMs: 20_000
      }
    )
    if (!created || created.retcode !== 0 || !created.data?.task_id) {
      throw new Error(`创建绑定任务失败：${JSON.stringify(created)}`)
    }
    const taskId = String(created.data.task_id)
    const url = `${bindHost()}${BIND_PATH}?task_id=${encodeURIComponent(taskId)}&source=mir&_wv=2`
    const qr = await QRCode.toDataURL(url, { width: 256, margin: 2 })
    return { bindKey, taskId, qr }
  }

  async startLogin(): Promise<QqBotStatusView> {
    if (this.session || this.login.phase === 'connecting' || this.login.phase === 'starting') {
      return this.statusView()
    }
    this.loginNonce += 1
    const nonce = this.loginNonce
    this.loginAbort?.abort()
    const abort = new AbortController()
    this.loginAbort = abort
    this.lastError = ''
    this.login = { phase: 'connecting', message: '正在创建 QQ 绑定任务…' }
    this.emitStatus()

    const deadline = Date.now() + BIND_TIMEOUT_MS
    try {
      const task = await this.createBindTask(abort.signal)
      if (nonce !== this.loginNonce || abort.signal.aborted) return this.statusView()
      this.login = {
        phase: 'waiting',
        message: '请使用手机 QQ 扫描二维码创建并绑定机器人',
        qr: task.qr
      }
      this.emitStatus()
      void this.waitForBind({ nonce, abort, bindKey: task.bindKey, taskId: task.taskId, deadline })
    } catch (error) {
      if (nonce !== this.loginNonce || abort.signal.aborted) return this.statusView()
      this.lastError = errorText(error)
      this.login = { phase: 'error', message: `无法创建 QQ 绑定任务：${this.lastError}` }
      if (this.loginNonce === nonce) this.loginAbort = undefined
      this.emitStatus()
    }
    return this.statusView()
  }

  private async waitForBind(params: {
    nonce: number
    abort: AbortController
    bindKey: string
    taskId: string
    deadline: number
  }): Promise<void> {
    const { nonce, abort, deadline } = params
    let bindKey = params.bindKey
    let taskId = params.taskId

    try {
      for (let refresh = 0; refresh <= BIND_REFRESH_LIMIT; refresh += 1) {
        let refreshed = false
        while (Date.now() < deadline) {
          if (abort.signal.aborted) return
          await sleep(BIND_POLL_MS, abort.signal)
          const result = await requestJson<{
            retcode?: number
            data?: Record<string, unknown>
          }>(`${bindHost()}/lite/poll_bind_result`, {
            method: 'POST',
            headers: bindHeaders(),
            body: { task_id: taskId },
            signal: abort.signal,
            timeoutMs: 20_000
          })
          if (nonce !== this.loginNonce) return
          if (!result || result.retcode !== 0 || !result.data) {
            throw new Error(`查询绑定结果失败：${JSON.stringify(result)}`)
          }
          const status = bindStatusOf(result.data)
          if (status === 1) {
            this.login = { phase: 'waiting', message: '等待手机 QQ 确认绑定…', qr: this.login.qr }
            this.emitStatus()
            continue
          }
          if (status === 3) {
            this.login = { phase: 'waiting', message: '二维码已过期，正在刷新…', qr: this.login.qr }
            this.emitStatus()
            refreshed = true
            break
          }
          if (status === 2) {
            const data = result.data
            if (!data.bot_appid || !data.bot_encrypt_secret) {
              throw new Error('QQ 没有返回机器人凭据')
            }
            const appSecret = decryptBindSecret(String(data.bot_encrypt_secret), bindKey)
            const creds: QqBotCreds = {
              version: 1,
              appId: String(data.bot_appid),
              appSecret,
              userOpenid: String(data.user_openid || ''),
              savedAt: new Date().toISOString()
            }
            this.opts.saveCreds(creds)
            this.login = { phase: 'starting', message: '正在连接 QQ 机器人…' }
            this.emitStatus()
            await this.startSession(creds)
            return
          }
        }
        if (!refreshed || Date.now() >= deadline) break
        const next = await this.createBindTask(abort.signal)
        if (nonce !== this.loginNonce) return
        bindKey = next.bindKey
        taskId = next.taskId
        this.login = { phase: 'waiting', message: '请使用手机 QQ 扫描二维码完成绑定', qr: next.qr }
        this.emitStatus()
      }
      throw new Error('二维码已失效，请重新获取')
    } catch (error) {
      if (nonce !== this.loginNonce || abort.signal.aborted) return
      this.lastError = errorText(error)
      this.login = { phase: 'error', message: `QQ 机器人绑定失败：${this.lastError}` }
      this.emitStatus()
    } finally {
      if (this.loginNonce === nonce) this.loginAbort = undefined
    }
  }

  async startSession(creds: QqBotCreds): Promise<QqBotStatusView> {
    this.stopSession()
    this.login = { phase: 'starting', message: '正在连接 QQ 机器人…' }
    this.emitStatus()

    const bot = new QQBot({
      appId: creds.appId,
      appSecret: creds.appSecret,
      userAgent: 'mir-ide/0.2',
      logger: {
        info: () => {},
        warn: (msg: string) => {
          console.warn('[qq-bot]', msg)
        },
        error: (msg: string) => {
          console.error('[qq-bot]', msg)
        },
        debug: () => {}
      }
    })

    bot.use(messageFilter())
    bot.use(contentSanitizer({ stripBotMention: true }))
    bot.use(mentionGate({ requireMentionInGroup: true, alwaysAnswerC2C: true }))

    const session: ActiveSession = {
      bot,
      appId: creds.appId,
      userOpenid: creds.userOpenid || '',
      startedAt: new Date().toISOString(),
      abort: new AbortController(),
      stopping: false,
      ready: false,
      error: ''
    }
    this.session = session
    this.lastError = ''

    // 若已绑定 userOpenid，预先建立默认 C2C peer 以便主动推送或回复
    if (session.userOpenid) {
      this.peer = { scope: 'c2c', targetId: session.userOpenid }
    }

    bot.on('message', (_ctx, message) => {
      void this.handleMessage(session, message).catch((error) => {
        console.warn('[qq-bot] inbound message failed:', errorText(error))
      })
    })
    bot.on('ready', () => {
      session.ready = true
      session.error = ''
      this.lastError = ''
      this.login = { phase: 'success', message: `已连接 QQ 机器人：${session.appId}` }
      this.emitStatus()
    })
    bot.on('resumed', () => {
      session.ready = true
      session.error = ''
      this.lastError = ''
      this.emitStatus()
    })
    bot.on('disconnected', () => {
      session.ready = false
      this.lastError = 'QQ 网关连接已断开'
      this.emitStatus()
    })
    bot.on('error', (error: unknown) => {
      session.error = errorText(error)
      this.lastError = session.error
      this.emitStatus()
    })

    this.login = { phase: 'success', message: `已连接 QQ 机器人：${session.appId}` }
    this.emitStatus()

    void bot
      .start(session.abort.signal)
      .then(() => {
        this.onSessionClosed(session, session.error ? new Error(session.error) : undefined)
      })
      .catch((error: unknown) => {
        this.onSessionClosed(session, error)
      })

    return this.statusView()
  }

  private async downloadInboundAttachment(
    raw: {
      content_type?: string
      url?: string
      filename?: string
      voice_wav_url?: string
      asr_refer_text?: string
      size?: number
    },
    messageId: string,
    index: number
  ): Promise<RemoteInboundAttachment | null> {
    const isVoice = Boolean(raw.voice_wav_url || raw.asr_refer_text)
    const rawUrl = normalizeAttachmentUrl(raw.voice_wav_url || raw.url || '')
    if (!rawUrl || (!rawUrl.startsWith('https://') && !rawUrl.startsWith('http://'))) {
      return null
    }
    if (typeof raw.size === 'number' && raw.size > INBOUND_MAX_BYTES) {
      throw new Error(`附件体积超出 50MB 上限（${Math.round(raw.size / 1024 / 1024)}MB）`)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), INBOUND_DOWNLOAD_TIMEOUT_MS)
    let buf: Buffer
    let headerMime = ''
    try {
      const res = await fetch(rawUrl, { method: 'GET', signal: controller.signal })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`)
      }
      headerMime = res.headers.get('content-type') || ''
      const contentLen = Number(res.headers.get('content-length') || 0)
      if (contentLen > INBOUND_MAX_BYTES) {
        throw new Error(`附件体积超出 50MB 上限（${Math.round(contentLen / 1024 / 1024)}MB）`)
      }
      const arr = await res.arrayBuffer()
      buf = Buffer.from(arr)
      if (buf.length > INBOUND_MAX_BYTES) {
        throw new Error(`附件体积超出 50MB 上限（${Math.round(buf.length / 1024 / 1024)}MB）`)
      }
    } finally {
      clearTimeout(timer)
    }

    const mimeType = (raw.content_type || headerMime || 'application/octet-stream').split(';')[0].trim()
    const fallbackExt = extFromMimeType(mimeType)
    const urlPathName = (() => {
      try {
        return path.basename(new URL(rawUrl).pathname)
      } catch {
        return ''
      }
    })()
    const displayName = sanitizeMediaFileName(raw.filename || urlPathName || `attachment-${index + 1}`, fallbackExt)
    const kind = inferAttachmentKind(mimeType, displayName, isVoice)
    const uniquePrefix = `${Date.now()}-${(messageId || randomBytes(4).toString('hex')).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)}-${index}`
    const localPath = path.join(getQqInboundMediaDir(), `${uniquePrefix}-${displayName}`)
    writeFileSync(localPath, buf)

    const att: RemoteInboundAttachment = {
      kind,
      name: displayName,
      mimeType,
      localPath,
      size: buf.length
    }
    if (kind === 'image' && mimeType.startsWith('image/') && buf.length <= INBOUND_IMAGE_BASE64_MAX_BYTES) {
      att.base64 = buf.toString('base64')
    }
    if (typeof raw.asr_refer_text === 'string' && raw.asr_refer_text.trim()) {
      att.asrText = raw.asr_refer_text.trim()
    }
    return att
  }

  private async handleMessage(
    session: ActiveSession,
    message: {
      senderIsBot?: boolean
      senderId?: string
      messageId?: string
      content?: string
      replyTarget?: { scope?: string; targetId?: string }
      attachments?: Array<{
        content_type?: string
        url?: string
        filename?: string
        voice_wav_url?: string
        asr_refer_text?: string
        size?: number
      }>
      msgElements?: Array<{
        content?: string
        attachments?: Array<{
          content_type?: string
          url?: string
          filename?: string
          voice_wav_url?: string
          asr_refer_text?: string
          size?: number
        }>
      }>
    }
  ): Promise<void> {
    if (!message || message.senderIsBot) return
    const scope = message.replyTarget?.scope
    const targetId = message.replyTarget?.targetId
    if ((scope !== 'c2c' && scope !== 'group') || !targetId) return

    const id = String(message.messageId || '')
    if (id) {
      if (this.seenMessages.has(id)) return
      this.seenMessages.add(id)
      if (this.seenMessages.size > SEEN_LIMIT) {
        const oldest = this.seenMessages.values().next().value
        if (oldest) this.seenMessages.delete(oldest)
      }
    }

    const senderOpenid = String(message.senderId || (scope === 'c2c' ? targetId : ''))
    if (this.opts.isOwnerOnly() && session.userOpenid) {
      const isOwner = senderOpenid === session.userOpenid || (scope === 'c2c' && targetId === session.userOpenid)
      if (!isOwner) {
        console.warn(`[qq-bot] ignored message from unauthorized user: ${senderOpenid}`)
        return
      }
    }

    const receivedAt = Date.now()
    const peer: QqPeer = { scope, targetId, ...(id ? { msgId: id, msgReceivedAt: receivedAt } : {}) }
    this.peer = peer

    const rawAttachments = [
      ...(Array.isArray(message.attachments) ? message.attachments : []),
      ...(Array.isArray(message.msgElements)
        ? message.msgElements.flatMap((el) => (Array.isArray(el?.attachments) ? el.attachments : []))
        : [])
    ]

    const text = typeof message.content === 'string' ? message.content.trim() : ''
    if (!text && rawAttachments.length === 0) {
      await this.sendText('目前仅支持文本消息。', peer)
      return
    }

    const attachments: RemoteInboundAttachment[] = []
    const failedNotes: string[] = []
    for (let i = 0; i < rawAttachments.length; i += 1) {
      try {
        const downloaded = await this.downloadInboundAttachment(rawAttachments[i], id, i)
        if (downloaded) attachments.push(downloaded)
      } catch (err) {
        const label = rawAttachments[i]?.filename || `附件 ${i + 1}`
        failedNotes.push(`${label}: ${errorText(err)}`)
        console.warn('[qq-bot] download inbound attachment failed:', label, errorText(err))
      }
    }

    const effectiveText =
      text ||
      (attachments.length > 0
        ? ''
        : failedNotes.length > 0
          ? `[附件下载失败]\n${failedNotes.join('\n')}`
          : '')

    if (!effectiveText && attachments.length === 0) {
      await this.sendText('目前仅支持文本消息。', peer)
      return
    }

    await this.opts.onInboundMessage({
      text: effectiveText,
      peer,
      senderOpenid,
      messageId: id,
      ...(attachments.length > 0 ? { attachments } : {})
    })
  }

  canUsePassiveReply(msgId: string, msgReceivedAt?: number, now = Date.now()): PassiveReplyCheckResult {
    if (this.passiveReplyUsage.size > PASSIVE_REPLY_MAX_TRACKED) {
      for (const [id, rec] of this.passiveReplyUsage) {
        if (now - rec.firstUsedAt >= PASSIVE_REPLY_TTL_MS) {
          this.passiveReplyUsage.delete(id)
        }
      }
    }
    const rec = this.passiveReplyUsage.get(msgId)
    return evaluatePassiveReplyWindow({ msgId, msgReceivedAt, usage: rec, now })
  }

  private recordPassiveReply(msgId: string, msgReceivedAt?: number): void {
    const now = Date.now()
    const rec = this.passiveReplyUsage.get(msgId)
    if (!rec || now - rec.firstUsedAt >= PASSIVE_REPLY_TTL_MS) {
      this.passiveReplyUsage.set(msgId, { count: 1, firstUsedAt: msgReceivedAt ?? now })
    } else {
      rec.count += 1
    }
  }

  private clearExpiredPeerMsgId(msgId: string): void {
    if (this.peer?.msgId === msgId) {
      this.peer = { scope: this.peer.scope, targetId: this.peer.targetId }
    }
  }

  private markSendSuccess(): void {
    if (this.lastError.startsWith(SEND_FAIL_ERROR_PREFIX)) {
      this.lastError = ''
      this.emitStatus()
    }
  }

  private markSendFailure(err: unknown): void {
    this.lastError = formatQqSendFailureError(err)
    this.emitStatus()
  }

  private logSendAttempt(params: {
    event: string
    mode: 'passive' | 'proactive' | 'wakeup'
    chunk: string
    sanitized?: boolean
    err?: unknown
    note?: string
  }): void {
    const meta = params.err ? extractQqApiErrorMeta(params.err) : undefined
    writeRemoteGatewayLog({
      channel: 'qq',
      event: params.event,
      mode: params.mode,
      httpStatus: meta?.httpStatus,
      bizCode: meta?.bizCode,
      error: meta ? meta.bizMessage || meta.message : undefined,
      textLen: params.chunk.length,
      hasUrl: containsUrl(params.chunk),
      sanitized: params.sanitized,
      note: params.note
    })
  }

  private async trySendWakeup(session: ActiveSession, peer: QqPeer, chunk: string): Promise<boolean> {
    if (peer.scope !== 'c2c') return false
    const botWithWakeup = session.bot as QQBot & {
      sendWakeup?: (target: { scope: 'c2c' | 'group'; targetId: string }, content: string) => Promise<unknown>
    }
    if (typeof botWithWakeup.sendWakeup !== 'function') {
      return false
    }
    const target = { scope: 'c2c' as const, targetId: peer.targetId }
    try {
      await botWithWakeup.sendWakeup(target, chunk)
      this.logSendAttempt({ event: 'send_ok', mode: 'wakeup', chunk })
      return true
    } catch (wakeupErr) {
      if (isQqUrlBlockedError(wakeupErr)) {
        const sanitized = sanitizeTextForQqUrlPolicy(chunk)
        if (sanitized !== chunk) {
          this.logSendAttempt({ event: 'url_blocked_retry', mode: 'wakeup', chunk, err: wakeupErr })
          try {
            await botWithWakeup.sendWakeup(target, sanitized)
            this.logSendAttempt({ event: 'send_ok', mode: 'wakeup', chunk: sanitized, sanitized: true })
            return true
          } catch (retryErr) {
            this.logSendAttempt({ event: 'send_failed', mode: 'wakeup', chunk: sanitized, sanitized: true, err: retryErr })
            console.error('[qq-bot] wakeup sanitized retry failed:', errorText(retryErr))
            return false
          }
        }
      }
      this.logSendAttempt({ event: 'send_failed', mode: 'wakeup', chunk, err: wakeupErr })
      console.error('[qq-bot] wakeup fallback failed:', errorText(wakeupErr))
      return false
    }
  }

  hasActiveTarget(): boolean {
    return Boolean(this.session && this.peer)
  }

  private buildReplyTarget(
    peer: QqPeer,
    activeMsgId?: string
  ): { scope: 'c2c' | 'group'; targetId: string; msgId?: string } {
    return activeMsgId
      ? { scope: peer.scope, targetId: peer.targetId, msgId: activeMsgId }
      : { scope: peer.scope, targetId: peer.targetId }
  }

  async sendMedia(input: QqSendMediaInput, targetPeer?: QqPeer): Promise<QqSendMediaResult> {
    const session = this.session
    if (!session) {
      throw new Error('QQ 机器人未连接')
    }
    const peer = targetPeer ?? this.peer
    if (!peer) {
      throw new Error('QQ 机器人暂无活跃对话目标（请先在 QQ 中给机器人发一条消息）')
    }

    const filePath = path.resolve(String(input.filePath || '').trim())
    if (!filePath || !existsSync(filePath)) {
      throw new Error(`文件不存在：${input.filePath}`)
    }
    const stat = statSync(filePath)
    if (!stat.isFile()) {
      throw new Error(`目标路径不是普通文件：${filePath}`)
    }

    const mediaType = detectQqMediaType(filePath, input.mediaType ?? 'auto')
    const maxBytes = OUTBOUND_LIMITS_BYTES[mediaType]
    if (stat.size > maxBytes) {
      const limitMb = Math.round(maxBytes / 1024 / 1024)
      const actualMb = (stat.size / 1024 / 1024).toFixed(2)
      throw new Error(`${mediaType} 文件大小 ${actualMb}MB 超过 QQ 上限 ${limitMb}MB`)
    }

    const fileName = path.basename(filePath)
    const caption = typeof input.caption === 'string' ? input.caption.trim() : ''
    const key = this.typingKey(peer)

    return this.withTypingLock(key, async () => {
      this.stopTypingLocked(key)
      let activeMsgId = peer.msgId
      const msgReceivedAt = peer.msgReceivedAt
      let usePassive = false

      if (activeMsgId) {
        const check = this.canUsePassiveReply(activeMsgId, msgReceivedAt)
        if (check.allowed) {
          usePassive = true
        } else {
          this.clearExpiredPeerMsgId(activeMsgId)
          activeMsgId = undefined
        }
      }

      const sendOnce = async (msgId?: string): Promise<void> => {
        const target = this.buildReplyTarget(peer, msgId)
        const source = { localPath: filePath }
        if (mediaType === 'image') {
          await session.bot.sendImage(target, source, caption ? { content: caption } : undefined)
        } else if (mediaType === 'file') {
          await session.bot.sendFile(target, source, {
            fileName,
            ...(caption ? { content: caption } : {})
          })
        } else if (mediaType === 'video') {
          await session.bot.sendVideo(target, source, caption ? { content: caption } : undefined)
        } else {
          await session.bot.sendVoice(target, source)
        }
      }

      try {
        try {
          await sendOnce(usePassive ? activeMsgId : undefined)
          if (usePassive && activeMsgId) {
            this.recordPassiveReply(activeMsgId, msgReceivedAt)
          }
        } catch (err) {
          if (usePassive && activeMsgId && isQqPassiveReplyExpiredOrLimitError(err)) {
            this.clearExpiredPeerMsgId(activeMsgId)
            activeMsgId = undefined
            await sendOnce(undefined)
          } else {
            throw err
          }
        }

        let captionSent = Boolean(caption && mediaType !== 'voice')
        // voice 接口不支持 content 字段；若有 caption，补充发送一条文本说明
        if (caption && mediaType === 'voice') {
          const textTarget = this.buildReplyTarget(
            peer,
            activeMsgId && this.canUsePassiveReply(activeMsgId, msgReceivedAt).allowed ? activeMsgId : undefined
          )
          await session.bot.sendText(textTarget, caption)
          if (textTarget.msgId) {
            this.recordPassiveReply(textTarget.msgId, msgReceivedAt)
          }
          captionSent = true
        }

        writeRemoteGatewayLog({
          channel: 'qq',
          event: 'send_media_ok',
          mode: usePassive && activeMsgId ? 'passive' : 'proactive',
          note: `${mediaType}:${fileName}:${stat.size}`
        })
        this.markSendSuccess()
        return {
          ok: true,
          mediaType,
          fileName,
          size: stat.size,
          filePath,
          captionSent
        }
      } catch (err) {
        const readable = formatQqMediaSendError(err)
        writeRemoteGatewayLog({
          channel: 'qq',
          event: 'send_media_failed',
          mode: usePassive && activeMsgId ? 'passive' : 'proactive',
          error: readable,
          note: `${mediaType}:${fileName}:${stat.size}`
        })
        this.lastError = readable
        this.emitStatus()
        throw new Error(readable)
      }
    })
  }

  async sendText(text: string, targetPeer?: QqPeer): Promise<void> {
    if (isExplicitSilentMarkerText(text)) return
    const session = this.session
    if (!session) return
    const peer = targetPeer ?? this.peer
    if (!peer) return

    const chunks = splitChunks(text)
    if (chunks.length === 0) return

    const key = this.typingKey(peer)
    await this.withTypingLock(key, async () => {
      this.stopTypingLocked(key)
      let activeMsgId = peer.msgId
      const msgReceivedAt = peer.msgReceivedAt
      try {
        for (const chunk of chunks) {
          if (activeMsgId) {
            const check = this.canUsePassiveReply(activeMsgId, msgReceivedAt)
            if (check.allowed) {
              try {
                await session.bot.sendText(
                  { scope: peer.scope, targetId: peer.targetId, msgId: activeMsgId },
                  chunk
                )
                this.recordPassiveReply(activeMsgId, msgReceivedAt)
                this.logSendAttempt({ event: 'send_ok', mode: 'passive', chunk })
                continue
              } catch (error) {
                if (isQqUrlBlockedError(error)) {
                  // 内容 URL 拦截：绝不清空 activeMsgId，脱敏后使用同一个 msgId 重试
                  const sanitized = sanitizeTextForQqUrlPolicy(chunk)
                  this.logSendAttempt({ event: 'url_blocked_retry', mode: 'passive', chunk, err: error })
                  if (sanitized !== chunk) {
                    try {
                      await session.bot.sendText(
                        { scope: peer.scope, targetId: peer.targetId, msgId: activeMsgId },
                        sanitized
                      )
                      this.recordPassiveReply(activeMsgId, msgReceivedAt)
                      this.logSendAttempt({ event: 'send_ok', mode: 'passive', chunk: sanitized, sanitized: true })
                      continue
                    } catch (retryErr) {
                      this.logSendAttempt({
                        event: 'send_failed',
                        mode: 'passive',
                        chunk: sanitized,
                        sanitized: true,
                        err: retryErr
                      })
                      if (!isQqPassiveReplyExpiredOrLimitError(retryErr)) {
                        throw retryErr
                      }
                      console.warn(
                        '[qq-bot] passive reply expired/limited on sanitized retry, falling back to proactive send:',
                        errorText(retryErr)
                      )
                      this.clearExpiredPeerMsgId(activeMsgId)
                      activeMsgId = undefined
                    }
                  } else {
                    throw error
                  }
                } else {
                  const isPassiveExpiredOrLimit = isQqPassiveReplyExpiredOrLimitError(error)
                  this.logSendAttempt({
                    event: 'passive_fallback',
                    mode: 'passive',
                    chunk,
                    err: error,
                    note: isPassiveExpiredOrLimit ? 'passive_expired_or_limit' : 'passive_other_error'
                  })
                  console.warn(
                    '[qq-bot] passive reply limited/failed, falling back to proactive send:',
                    errorText(error)
                  )
                  this.clearExpiredPeerMsgId(activeMsgId)
                  activeMsgId = undefined
                }
              }
            } else {
              this.logSendAttempt({
                event: 'passive_skipped',
                mode: 'passive',
                chunk,
                note: check.reason
              })
              console.warn(
                '[qq-bot] passive reply limited/failed, falling back to proactive send:',
                check.reason
              )
              this.clearExpiredPeerMsgId(activeMsgId)
              activeMsgId = undefined
            }
          }

          // 主动推送（含 URL 拦截脱敏重试 + 配额/频控时的 C2C sendWakeup 兜底）
          let proactiveChunk = chunk
          try {
            await session.bot.sendText({ scope: peer.scope, targetId: peer.targetId }, proactiveChunk)
            this.logSendAttempt({ event: 'send_ok', mode: 'proactive', chunk: proactiveChunk })
          } catch (error) {
            if (isQqUrlBlockedError(error)) {
              const sanitized = sanitizeTextForQqUrlPolicy(proactiveChunk)
              this.logSendAttempt({ event: 'url_blocked_retry', mode: 'proactive', chunk: proactiveChunk, err: error })
              if (sanitized !== proactiveChunk) {
                proactiveChunk = sanitized
                try {
                  await session.bot.sendText({ scope: peer.scope, targetId: peer.targetId }, proactiveChunk)
                  this.logSendAttempt({
                    event: 'send_ok',
                    mode: 'proactive',
                    chunk: proactiveChunk,
                    sanitized: true
                  })
                  continue
                } catch (retryErr) {
                  error = retryErr
                }
              }
            }

            this.logSendAttempt({ event: 'send_failed', mode: 'proactive', chunk: proactiveChunk, err: error })

            if (isQqProactiveQuotaOrRateLimitError(error)) {
              const woke = await this.trySendWakeup(session, peer, proactiveChunk)
              if (woke) {
                continue
              }
            }

            console.error('[qq-bot] proactive send failed:', errorText(error))
            throw error
          }
        }
        this.markSendSuccess()
      } catch (err) {
        this.markSendFailure(err)
        throw err
      }
    })
  }

  /* ------------------------------ 输入中状态 ------------------------------ */

  private typingKey(peer: QqPeer): string {
    return `${peer.scope}:${peer.targetId}`
  }

  private withTypingLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.typingLocks.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(task)
    this.typingLocks.set(key, next)
    void next
      .finally(() => {
        if (this.typingLocks.get(key) === next) this.typingLocks.delete(key)
      })
      .catch(() => {})
    return next
  }

  beginTyping(targetPeer?: QqPeer): void {
    const peer = targetPeer ?? this.peer
    if (!peer || peer.scope !== 'c2c' || !peer.targetId) return
    const key = this.typingKey(peer)
    const existing = this.typingTargets.get(key)
    if (existing && !existing.cancelled) return
    const state: TypingState = {
      key,
      peer: { ...peer },
      startedAt: Date.now(),
      cancelled: false
    }
    this.typingTargets.set(key, state)
    void this.startTyping(state)
  }

  stopAllTyping(): void {
    for (const key of [...this.typingTargets.keys()]) {
      this.stopTypingLocked(key)
    }
  }

  private stopTypingLocked(key: string): void {
    const state = this.typingTargets.get(key)
    if (!state) return
    state.cancelled = true
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    this.typingTargets.delete(key)
  }

  private async startTyping(state: TypingState): Promise<void> {
    if (!this.session) {
      this.stopTypingLocked(state.key)
      return
    }
    try {
      await this.withTypingLock(state.key, async () => {
        if (state.cancelled) return
        await this.sendTypingIndicator(state.peer)
        if (!state.cancelled) this.scheduleTypingRefresh(state)
      })
    } catch {
      this.stopTypingLocked(state.key)
    }
  }

  private scheduleTypingRefresh(state: TypingState): void {
    if (state.cancelled || this.typingTargets.get(state.key) !== state) return
    const remaining = TYPING_MAX_MS - (Date.now() - state.startedAt)
    if (remaining <= 0) {
      this.stopTypingLocked(state.key)
      return
    }
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = undefined
      void this.refreshTyping(state)
    }, Math.min(TYPING_REFRESH_MS, remaining))
    state.timer.unref?.()
  }

  private async refreshTyping(state: TypingState): Promise<void> {
    if (state.cancelled || this.typingTargets.get(state.key) !== state || !this.session) {
      this.stopTypingLocked(state.key)
      return
    }
    try {
      await this.withTypingLock(state.key, async () => {
        if (state.cancelled || this.typingTargets.get(state.key) !== state) return
        if (Date.now() - state.startedAt >= TYPING_MAX_MS) {
          this.stopTypingLocked(state.key)
          return
        }
        await this.sendTypingIndicator(state.peer)
        if (!state.cancelled) this.scheduleTypingRefresh(state)
      })
    } catch {
      this.stopTypingLocked(state.key)
    }
  }

  private async sendTypingIndicator(peer: QqPeer): Promise<void> {
    const session = this.session
    if (!session) return
    const bot = session.bot as unknown as {
      apiClient?: { request: (token: string, method: string, path: string, body: unknown) => Promise<unknown> }
      tokenManager?: { getAccessToken: (appId: string, secret: string) => Promise<string> }
      creds?: { appId: string; clientSecret: string }
    }
    if (!bot.apiClient || !bot.tokenManager || !bot.creds) return
    const token = await bot.tokenManager.getAccessToken(bot.creds.appId, bot.creds.clientSecret)
    this.typingSeq = (this.typingSeq + 1) % 65536
    if (!this.typingSeq) this.typingSeq = 1
    const body: Record<string, unknown> = {
      msg_type: 6,
      input_notify: { input_type: 1, input_second: TYPING_DURATION_SEC },
      msg_seq: this.typingSeq
    }
    if (peer.msgId) body.msg_id = peer.msgId
    await bot.apiClient.request(token, 'POST', `/state/users/${peer.targetId}/messages`, body)
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  private onSessionClosed(session: ActiveSession, error?: unknown): void {
    if (this.session !== session) return
    this.stopAllTyping()
    const message = error ? errorText(error) : '连接已关闭'
    this.lastError = session.stopping ? '' : message
    this.session = undefined
    this.login = {
      phase: 'idle',
      message: session.stopping ? '已断开 QQ 机器人' : `QQ 机器人连接已断开：${message}`
    }
    this.emitStatus()
  }

  stopSession(): void {
    const session = this.session
    if (!session) return
    this.stopAllTyping()
    session.stopping = true
    try {
      session.bot.stop()
    } catch {
      // ignore
    }
    session.abort.abort()
    this.session = undefined
  }

  async logout(): Promise<QqBotStatusView> {
    this.loginNonce += 1
    this.loginAbort?.abort()
    this.loginAbort = undefined
    this.stopSession()
    this.opts.saveCreds(null)
    this.lastError = ''
    this.peer = undefined
    this.passiveReplyUsage.clear()
    this.login = { phase: 'idle', message: '已解绑并退出 QQ 机器人' }
    this.emitStatus()
    return this.statusView()
  }

  shutdown(): void {
    this.loginNonce += 1
    this.loginAbort?.abort()
    this.loginAbort = undefined
    this.stopSession()
  }
}
