/**
 * 远程网关轻量脱敏文件日志（remote-gateway.log）。
 *
 * - 写入 Electron userData 目录下的 `remote-gateway.log`
 * - 非 Electron / 单测环境下优雅降级，绝不抛错
 * - 文件超过 MAX_LOG_BYTES（1 MB）自动截断/轮转保留后半段或清空重写
 * - 绝不记录 token / secret / appSecret / 消息正文全文，仅记录结构化脱敏元信息
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const LOG_FILE_NAME = 'remote-gateway.log'
const MAX_LOG_BYTES = 1024 * 1024 // 1 MB
const KEEP_TAIL_BYTES = 256 * 1024 // 轮转时保留末尾 256 KB

export type RemoteLogChannel = 'qq' | 'feishu' | 'wechat' | 'telegram' | 'web' | 'gateway'
export type RemoteLogMode = 'passive' | 'proactive' | 'wakeup' | 'inbound' | 'system'

export interface RemoteLogEntry {
  channel: RemoteLogChannel
  event: string
  mode?: RemoteLogMode
  httpStatus?: number
  bizCode?: number
  error?: string
  textLen?: number
  hasUrl?: boolean
  sanitized?: boolean
  note?: string
}

let cachedLogPath: string | null | undefined

function resolveLogPath(): string | null {
  if (cachedLogPath !== undefined) return cachedLogPath
  try {
    // 动态加载 electron，避免在纯 Node 单测环境下导入失败
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { app?: { getPath?: (name: string) => string } }
    const userData = electron?.app?.getPath?.('userData')
    if (typeof userData === 'string' && userData.trim()) {
      cachedLogPath = join(userData, LOG_FILE_NAME)
      return cachedLogPath
    }
  } catch {
    // 非 Electron 环境忽略
  }
  cachedLogPath = null
  return null
}

function sanitizeErrorSnippet(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const singleLine = raw
    .replace(/[\r\n]+/g, ' ')
    // 脱敏可能误入错误文本的凭证字段
    .replace(/(appSecret|clientSecret|access_token|token|secret|authorization)\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .trim()
  return singleLine.length > 240 ? `${singleLine.slice(0, 240)}…` : singleLine
}

function rotateIfNeeded(filePath: string): void {
  try {
    const st = statSync(filePath)
    if (st.size <= MAX_LOG_BYTES) return
    const buf = readFileSync(filePath)
    const slice = buf.subarray(Math.max(0, buf.length - KEEP_TAIL_BYTES))
    const firstNewline = slice.indexOf(0x0a)
    const trimmed = firstNewline >= 0 ? slice.subarray(firstNewline + 1) : slice
    writeFileSync(filePath, trimmed)
  } catch {
    // 文件尚不存在或无法轮转时忽略
  }
}

export function writeRemoteGatewayLog(entry: RemoteLogEntry): void {
  const filePath = resolveLogPath()
  if (!filePath) return
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    rotateIfNeeded(filePath)
    const payload: Record<string, unknown> = {
      ts: new Date().toISOString(),
      channel: entry.channel,
      event: entry.event
    }
    if (entry.mode !== undefined) payload.mode = entry.mode
    if (entry.httpStatus !== undefined) payload.httpStatus = entry.httpStatus
    if (entry.bizCode !== undefined) payload.bizCode = entry.bizCode
    if (entry.textLen !== undefined) payload.textLen = entry.textLen
    if (entry.hasUrl !== undefined) payload.hasUrl = entry.hasUrl
    if (entry.sanitized !== undefined) payload.sanitized = entry.sanitized
    const safeError = sanitizeErrorSnippet(entry.error)
    if (safeError) payload.error = safeError
    if (entry.note) payload.note = entry.note
    appendFileSync(filePath, `${JSON.stringify(payload)}\n`, 'utf8')
  } catch {
    // 日志落盘失败绝不影响主流程
  }
}
