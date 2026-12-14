/**
 * 远程控制网关（Remote Gateway）：
 *
 * 将手机端 / IM 通道（QQ 机器人、飞书机器人、微信 Claw、Web 控制台）消息统一路由到 MIR 的 ACP 主会话
 * （默认使用 mir-harness），共用：
 * - primarySessionId 主会话锚点与生命周期管理
 * - 斜杠命令（/help /status /stop /new /clear /cd /agent）
 * - 权限审批转发与文本快速回复（1/2/3/y/n）
 * - 任务唤醒通知与后台调度推送（sendRemoteNotice）
 */
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import os from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AcpEvent, AcpInputChannel, AcpPermissionRequest, AcpPromptBlock } from '../../shared/acp'
import { stripExplicitSilentMarkerLines } from '../../shared/silentTurn'
import {
  DEFAULT_REMOTE_CONFIG,
  type FeishuBotConfigInput,
  type FeishuBotStatusView,
  type FeishuOAuthQrInput,
  type FeishuOAuthQrStartResult,
  type QqBotStatusView,
  type RemoteConfig,
  type RemoteEvent,
  type RemoteStateSnapshot,
  type TelegramBotConfigInput,
  type TelegramBotStatusView,
  type WebTunnelStatusView,
  type WechatClawCredsInput,
  type WechatClawStatusView
} from '../../shared/remote'
import { getStore } from '../store'
import { loadChatItems } from '../acp/chatStore'
import { getAcpConfig } from '../acp/config'
import { addAcpEventListener, emitAcpEvent } from '../acp/events'
import {
  archiveSession,
  cancelPrompt,
  closeSession,
  createSession,
  forgetSession,
  getHistory as getAcpHistory,
  getState as getAcpState,
  isSessionPrompting,
  loadSession,
  respondPermission,
  submitInput
} from '../acp/sessionManager'
import { FeishuBotService, type FeishuBotCreds, type FeishuInboundMessage } from './feishuBot'
import { formatChannelAwarePrompt, formatImReplyWithDesktopQuote } from './imFormat'
import {
  QqBotService,
  type QqBotCreds,
  type QqInboundMessage,
  type QqOutboundMediaType,
  type QqSendMediaResult,
  type RemoteInboundAttachment
} from './qqBot'
import { writeRemoteGatewayLog, type RemoteLogChannel } from './remoteLogger'
import {
  isInternalWorkerCoordinationTurn,
  isUserDecisionToolCall,
  matchesRemoteToolName,
  type TurnActivity
} from './turnFilter'
import { WebConsoleService } from './webConsole'
import { TelegramBotService, type TelegramBotCreds, type TelegramInboundMessage } from './telegramBot'
import { WechatClawService, type WechatClawCreds, type WechatInboundMessage } from './wechatClaw'

const STORE_CONFIG_KEY = 'remote.config'
const STORE_QQ_CREDS_KEY = 'remote.qqCreds'
const STORE_FEISHU_CREDS_KEY = 'remote.feishuCreds'
const STORE_WECHAT_CREDS_KEY = 'remote.wechatCreds'
const STORE_TELEGRAM_CREDS_KEY = 'remote.telegramCreds'
const STORE_BINDING_KEY = 'remote.binding'
const STORE_WEB_TOKEN_KEY = 'remote.webToken'

type RemoteEventSink = (event: RemoteEvent) => void

type RemoteChannelTag = 'QQ' | '飞书' | '微信' | 'Telegram' | 'Web'

interface RemoteChannelAdapter {
  tag: RemoteChannelTag
  channel: Extract<AcpInputChannel, 'qq' | 'feishu' | 'wechat' | 'telegram' | 'web'>
  reply: (text: string) => Promise<void>
  beginTyping?: () => void
  stopTyping?: () => void
}

interface ActiveBinding {
  sessionId: string
  /** 全局唯一 Mir 主会话 ID（始终作为默认入口、远程消息锚点与任务唤醒归口） */
  primarySessionId: string
  agentId: string
  cwd: string
}

let eventSink: RemoteEventSink | null = null
let disposeAcpListener: (() => void) | null = null
let activeBinding: ActiveBinding = {
  sessionId: '',
  primarySessionId: '',
  agentId: 'mir-harness',
  cwd: ''
}

interface SessionTurnActivity extends TurnActivity {
  toolTitles: Map<string, string>
}

/** 正在通过远程触发或已绑定会话的流式文本缓冲 */
const bufferedText = new Map<string, string>()
/** 主会话当前轮次的工具调用活动追踪（用于精准判断纯后台中间调度 vs 最终正式汇报） */
const turnActivity = new Map<string, SessionTurnActivity>()
/** 挂起等待手机确认的权限请求队列（按时间顺序） */
const pendingRemotePermissions: AcpPermissionRequest[] = []

function loadConfig(): RemoteConfig {
  const raw = getStore().get(STORE_CONFIG_KEY) as Partial<RemoteConfig> | undefined
  return {
    defaultAgentId:
      typeof raw?.defaultAgentId === 'string' && raw.defaultAgentId.trim()
        ? raw.defaultAgentId.trim()
        : DEFAULT_REMOTE_CONFIG.defaultAgentId,
    defaultCwd: typeof raw?.defaultCwd === 'string' ? raw.defaultCwd.trim() : '',
    autoConnect: typeof raw?.autoConnect === 'boolean' ? raw.autoConnect : DEFAULT_REMOTE_CONFIG.autoConnect,
    ownerOnly: typeof raw?.ownerOnly === 'boolean' ? raw.ownerOnly : DEFAULT_REMOTE_CONFIG.ownerOnly,
    sessionStartPolicy:
      raw?.sessionStartPolicy === 'new' || raw?.sessionStartPolicy === 'latest'
        ? raw.sessionStartPolicy
        : DEFAULT_REMOTE_CONFIG.sessionStartPolicy,
    launchIntoMir: typeof raw?.launchIntoMir === 'boolean' ? raw.launchIntoMir : DEFAULT_REMOTE_CONFIG.launchIntoMir,
    quoteDesktopPromptInIm:
      typeof raw?.quoteDesktopPromptInIm === 'boolean'
        ? raw.quoteDesktopPromptInIm
        : DEFAULT_REMOTE_CONFIG.quoteDesktopPromptInIm
  }
}

function saveConfig(patch: Partial<RemoteConfig>): RemoteConfig {
  const current = loadConfig()
  const next: RemoteConfig = {
    defaultAgentId:
      typeof patch.defaultAgentId === 'string' && patch.defaultAgentId.trim()
        ? patch.defaultAgentId.trim()
        : current.defaultAgentId,
    defaultCwd: typeof patch.defaultCwd === 'string' ? patch.defaultCwd.trim() : current.defaultCwd,
    autoConnect: typeof patch.autoConnect === 'boolean' ? patch.autoConnect : current.autoConnect,
    ownerOnly: typeof patch.ownerOnly === 'boolean' ? patch.ownerOnly : current.ownerOnly,
    sessionStartPolicy:
      patch.sessionStartPolicy === 'new' || patch.sessionStartPolicy === 'latest'
        ? patch.sessionStartPolicy
        : current.sessionStartPolicy,
    launchIntoMir: typeof patch.launchIntoMir === 'boolean' ? patch.launchIntoMir : current.launchIntoMir,
    quoteDesktopPromptInIm:
      typeof patch.quoteDesktopPromptInIm === 'boolean'
        ? patch.quoteDesktopPromptInIm
        : current.quoteDesktopPromptInIm
  }
  getStore().set(STORE_CONFIG_KEY, next)
  emitRemoteEvent({ type: 'config-updated', config: next })
  return next
}

function loadBinding(): ActiveBinding {
  const raw = getStore().get(STORE_BINDING_KEY) as Partial<ActiveBinding> | undefined
  const cfg = loadConfig()
  const sessionId = typeof raw?.sessionId === 'string' ? raw.sessionId : ''
  const primarySessionId =
    typeof raw?.primarySessionId === 'string' && raw.primarySessionId
      ? raw.primarySessionId
      : sessionId
  return {
    sessionId,
    primarySessionId,
    agentId: typeof raw?.agentId === 'string' && raw.agentId ? raw.agentId : cfg.defaultAgentId,
    cwd: typeof raw?.cwd === 'string' ? raw.cwd : ''
  }
}

function saveBinding(binding: ActiveBinding): void {
  activeBinding = { ...binding }
  getStore().set(STORE_BINDING_KEY, activeBinding)
}

function getAssistantWorkspace(): string {
  const dir = join(os.homedir(), '.mir', 'assistant-workspace')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

function isAssistantGlobalWorkspace(dir: string): boolean {
  if (!dir) return false
  const resolved = resolve(dir)
  if (resolved === resolve(getAssistantWorkspace())) return true
  return isManagedMirWorkspace(resolved)
}

function isAssistantHistoryEntry(entry: { agentId: string; cwd: string; role?: string }): boolean {
  if (entry.role === 'assistant-main') return true
  if (entry.role === 'assistant-branch' && isAssistantGlobalWorkspace(entry.cwd)) return true
  return entry.agentId === 'mir-harness' && isAssistantGlobalWorkspace(entry.cwd)
}

function emitRemoteEvent(event: RemoteEvent): void {
  if (!eventSink) return
  try {
    eventSink(event)
  } catch {
    // 窗口已关闭时忽略
  }
}

function getMirWorkspacesRoot(): string {
  return join(os.homedir(), '.mir', 'workspaces')
}

function isManagedMirWorkspace(dir: string): boolean {
  if (!dir) return false
  const root = resolve(getMirWorkspacesRoot())
  const target = resolve(dir)
  return target.startsWith(root + '/') || target.startsWith(root + '\\')
}

function tryRemoveIfEmptyDir(dir: string): void {
  if (!isManagedMirWorkspace(dir) || !existsSync(dir)) return
  try {
    if (readdirSync(dir).length === 0) {
      rmdirSync(dir)
    }
  } catch {
    // 忽略删除失败
  }
}

function isSessionEmpty(sessionId: string): boolean {
  if (!sessionId) return false
  const historyEntry = getAcpHistory().find((h) => h.sessionId === sessionId)
  if (historyEntry?.firstPrompt) return false
  const chat = loadChatItems(sessionId)
  return !chat || chat.items.length === 0
}

const qqBot = new QqBotService({
  loadCreds: () => (getStore().get(STORE_QQ_CREDS_KEY) as QqBotCreds | undefined) ?? null,
  saveCreds: (creds) => {
    if (creds) getStore().set(STORE_QQ_CREDS_KEY, creds)
    else getStore().delete(STORE_QQ_CREDS_KEY)
  },
  isOwnerOnly: () => loadConfig().ownerOnly,
  getSessionMeta: () => ({
    sessionId: activeBinding.sessionId,
    primarySessionId: activeBinding.primarySessionId || activeBinding.sessionId,
    agentId: activeBinding.agentId,
    cwd: activeBinding.cwd
  }),
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'qq-status', status })
  },
  onInboundMessage: async (msg) => {
    await handleQqInbound(msg)
  }
})

const feishuBot = new FeishuBotService({
  loadCreds: () => (getStore().get(STORE_FEISHU_CREDS_KEY) as FeishuBotCreds | undefined) ?? null,
  saveCreds: (creds) => {
    if (creds) getStore().set(STORE_FEISHU_CREDS_KEY, creds)
    else getStore().delete(STORE_FEISHU_CREDS_KEY)
  },
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'feishu-status', status })
  },
  onInboundMessage: async (msg) => {
    await handleFeishuInbound(msg)
  },
  onOAuthResult: (result) => {
    emitRemoteEvent({ type: 'feishu-oauth-result', result })
  }
})

const wechatClaw = new WechatClawService({
  loadCreds: () => (getStore().get(STORE_WECHAT_CREDS_KEY) as WechatClawCreds | undefined) ?? null,
  saveCreds: (creds) => {
    if (creds) getStore().set(STORE_WECHAT_CREDS_KEY, creds)
    else getStore().delete(STORE_WECHAT_CREDS_KEY)
  },
  isOwnerOnly: () => loadConfig().ownerOnly,
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'wechat-status', status })
  },
  onInboundMessage: async (msg) => {
    await handleWechatInbound(msg)
  }
})

const telegramBot = new TelegramBotService({
  loadCreds: () => (getStore().get(STORE_TELEGRAM_CREDS_KEY) as TelegramBotCreds | undefined) ?? null,
  saveCreds: (creds) => {
    if (creds) getStore().set(STORE_TELEGRAM_CREDS_KEY, creds)
    else getStore().delete(STORE_TELEGRAM_CREDS_KEY)
  },
  isGlobalOwnerOnly: () => loadConfig().ownerOnly,
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'telegram-status', status })
  },
  onInboundMessage: async (msg) => {
    await handleTelegramInbound(msg)
  }
})

const webConsole = new WebConsoleService({
  loadToken: () => String(getStore().get(STORE_WEB_TOKEN_KEY) || ''),
  saveToken: (token) => {
    getStore().set(STORE_WEB_TOKEN_KEY, token)
  },
  getMeta: () => ({ ...activeBinding }),
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'web-status', status })
  },
  onInboundPrompt: async (text) => {
    await handleWebInbound(text)
  },
  onPermissionDecision: (requestId, optionId) => {
    const idx = pendingRemotePermissions.findIndex((p) => p.requestId === requestId)
    if (idx >= 0) pendingRemotePermissions.splice(idx, 1)
    respondPermission(requestId, optionId)
  }
})

async function ensurePrimarySession(): Promise<string> {
  const cfg = loadConfig()
  const targetAgent = cfg.defaultAgentId || activeBinding.agentId || 'mir-harness'
  const acpState = getAcpState()
  const primaryId = activeBinding.primarySessionId || activeBinding.sessionId

  // 1. 内存里主会话已存活：直接复用并确保当前激活会话指向主会话（如从支线切回）
  if (primaryId) {
    const live = acpState.sessions.find((s) => s.sessionId === primaryId && s.status !== 'closed')
    if (live) {
      if (activeBinding.sessionId !== live.sessionId || activeBinding.primarySessionId !== live.sessionId) {
        saveBinding({
          sessionId: live.sessionId,
          primarySessionId: live.sessionId,
          agentId: live.agentId,
          cwd: live.cwd
        })
        emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
      }
      return live.sessionId
    }

    // 2. 应用重启后内存为空：优先从磁盘 loadSession 恢复原主会话，绝不乱建新会话
    const hist = getAcpHistory().find((h) => h.sessionId === primaryId && !h.archived)
    if (hist && isAssistantHistoryEntry(hist)) {
      const mainCwd = getAssistantWorkspace()
      try {
        const loaded = await loadSession(hist.agentId || targetAgent, hist.sessionId, mainCwd, {
          role: 'assistant-main'
        })
        saveBinding({
          sessionId: loaded.sessionId,
          primarySessionId: loaded.sessionId,
          agentId: loaded.agentId,
          cwd: loaded.cwd
        })
        emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
        return loaded.sessionId
      } catch {
        // 磁盘文件不可用时继续兜底
      }
    }
  }

  // 3. 历史兜底：仅从 assistant-main（或 ~/.mir 全局工作区）中查找最近一条未归档会话，绝不捞取项目支线
  const candidates = getAcpHistory()
    .filter((h) => h.agentId === targetAgent && !h.archived && isAssistantHistoryEntry(h))
    .sort((a, b) => {
      const aMain = a.role === 'assistant-main' ? 1 : 0
      const bMain = b.role === 'assistant-main' ? 1 : 0
      if (aMain !== bMain) return bMain - aMain
      return b.lastActiveAt - a.lastActiveAt
    })

  for (const candidate of candidates) {
    try {
      const loaded = await loadSession(targetAgent, candidate.sessionId, getAssistantWorkspace(), {
        role: 'assistant-main'
      })
      saveBinding({
        sessionId: loaded.sessionId,
        primarySessionId: loaded.sessionId,
        agentId: loaded.agentId,
        cwd: loaded.cwd
      })
      emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
      return loaded.sessionId
    } catch {
      // skip invalid
    }
  }

  // 4. 首次初始化：在固定工作区 ~/.mir/assistant-workspace 创建唯一主会话
  const cwd = getAssistantWorkspace()
  const created = await createSession(targetAgent, cwd, { role: 'assistant-main' })
  saveBinding({
    sessionId: created.sessionId,
    primarySessionId: created.sessionId,
    agentId: created.agentId,
    cwd: created.cwd
  })
  emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
  return created.sessionId
}

async function createBranchSession(): Promise<string> {
  const cfg = loadConfig()
  const targetAgent = cfg.defaultAgentId || activeBinding.agentId || 'mir-harness'
  const acpState = getAcpState()

  // 若当前正在一个未对话过的空支线中，直接复用，避免产生大量空支线
  if (
    activeBinding.sessionId &&
    activeBinding.sessionId !== activeBinding.primarySessionId &&
    isSessionEmpty(activeBinding.sessionId)
  ) {
    const existing = acpState.sessions.find((s) => s.sessionId === activeBinding.sessionId && s.status !== 'closed')
    if (existing) return existing.sessionId
  }

  // 确保主会话 ID 已存在，支线不会覆盖 primarySessionId
  if (!activeBinding.primarySessionId) {
    await ensurePrimarySession()
  }

  const cwd = getAssistantWorkspace()
  const created = await createSession(targetAgent, cwd, { role: 'assistant-branch', origin: 'user' })
  saveBinding({
    sessionId: created.sessionId,
    primarySessionId: activeBinding.primarySessionId || created.sessionId,
    agentId: created.agentId,
    cwd: created.cwd
  })
  emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
  return created.sessionId
}

async function ensureActiveSession(forceNewBranch = false): Promise<string> {
  if (forceNewBranch) {
    return createBranchSession()
  }
  // 默认桌面切换或远程发消息：若当前绑定了活跃支线（桌面用户主动切到支线）可保留；若无则确保主会话
  if (activeBinding.sessionId) {
    const acpState = getAcpState()
    const live = acpState.sessions.find((s) => s.sessionId === activeBinding.sessionId && s.status !== 'closed')
    if (live) return live.sessionId
  }
  return ensurePrimarySession()
}

function channelTagToLogChannel(channel: RemoteChannelTag): RemoteLogChannel {
  if (channel === 'QQ') return 'qq'
  if (channel === '飞书') return 'feishu'
  if (channel === '微信') return 'wechat'
  if (channel === 'Telegram') return 'telegram'
  return 'web'
}

function logRemoteSendWarn(channel: RemoteChannelTag, error: unknown): void {
  const errMsg = error instanceof Error ? error.message : String(error)
  console.warn(`[remote] ${channel} sendText failed:`, errMsg)
  const rec = error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
  writeRemoteGatewayLog({
    channel: channelTagToLogChannel(channel),
    event: 'gateway_send_failed',
    httpStatus: typeof rec?.httpStatus === 'number' ? rec.httpStatus : undefined,
    bizCode: typeof rec?.bizCode === 'number' ? rec.bizCode : undefined,
    error: errMsg
  })
}

function broadcastToAllChannels(text: string): void {
  const clean = text.trim()
  if (!clean) return
  void qqBot.sendText(clean).catch((err) => logRemoteSendWarn('QQ', err))
  void feishuBot.sendText(clean).catch((err) => logRemoteSendWarn('飞书', err))
  void wechatClaw.sendText(clean).catch((err) => logRemoteSendWarn('微信', err))
  void telegramBot.sendText(clean).catch((err) => logRemoteSendWarn('Telegram', err))
  webConsole.broadcast({ type: 'notice', text: clean })
}

function formatPermissionPrompt(req: AcpPermissionRequest): string {
  const title = req.toolCall.title || '工具调用'
  const lines = [`🔐 权限请求：${title}`]
  req.options.forEach((opt, idx) => {
    lines.push(`${idx + 1}. ${opt.name}`)
  })
  lines.push('请直接回复数字（如 1）或回复 y 允许 / n 拒绝')
  return lines.join('\n')
}

function tryResolvePermissionFromText(text: string, channel?: RemoteChannelAdapter): boolean {
  const current = pendingRemotePermissions[0]
  if (!current) return false
  const lower = text.trim().toLowerCase()

  let optionIndex = -1
  if (/^[1-9]$/.test(lower)) {
    optionIndex = Number(lower) - 1
  } else if (lower === 'y' || lower === 'yes' || lower === '/allow' || lower === '允许') {
    optionIndex = current.options.findIndex((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
    if (optionIndex < 0 && current.options.length > 0) optionIndex = 0
  } else if (lower === 'n' || lower === 'no' || lower === '/deny' || lower === '拒绝') {
    optionIndex = current.options.findIndex((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
  }

  if (optionIndex < 0 || optionIndex >= current.options.length) return false

  const chosen = current.options[optionIndex]
  pendingRemotePermissions.shift()
  respondPermission(current.requestId, chosen.optionId)
  if (channel) {
    void channel.reply(`✅ 已选择：${chosen.name}`).catch((err) => logRemoteSendWarn(channel.tag, err))
  } else {
    broadcastToAllChannels(`✅ 已选择：${chosen.name}`)
  }
  return true
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function buildInboundAttachmentBlocks(params: {
  rawText: string
  attachments?: RemoteInboundAttachment[]
  channel: Extract<AcpInputChannel, 'qq' | 'feishu' | 'wechat' | 'telegram' | 'web'>
  supportsPromptImages: boolean
}): {
  blocks: AcpPromptBlock[]
  displayText: string
  hasAttachments: boolean
} {
  const trimmedText = params.rawText.trim()
  const attachments = Array.isArray(params.attachments) ? params.attachments : []
  if (attachments.length === 0) {
    return {
      blocks: [{ type: 'text', text: formatChannelAwarePrompt(trimmedText, params.channel) }],
      displayText: trimmedText,
      hasAttachments: false
    }
  }

  const manifestLines = attachments.map((att, idx) => {
    const parts = [
      `${idx + 1}. [${att.kind}] ${att.name} (${att.mimeType}, ${formatBytesHuman(att.size)})`,
      `本地路径: ${att.localPath}`
    ]
    if (att.asrText) {
      parts.push(`语音识别(ASR): ${att.asrText}`)
    }
    return parts.join(' | ')
  })

  const baseBody = trimmedText || `[用户发送了 ${attachments.length} 个附件]`
  const promptWithManifest = `${baseBody}\n\n[附件清单]\n${manifestLines.join('\n')}`
  const llmPromptText = formatChannelAwarePrompt(promptWithManifest, params.channel)

  const blocks: AcpPromptBlock[] = [{ type: 'text', text: llmPromptText }]
  for (const att of attachments) {
    if (att.kind === 'image' && att.base64 && params.supportsPromptImages) {
      blocks.push({
        type: 'image',
        data: att.base64,
        mimeType: att.mimeType,
        name: att.name
      })
    } else if (att.kind !== 'image') {
      blocks.push({
        type: 'resource_link',
        uri: pathToFileURL(att.localPath).href,
        name: att.name,
        mimeType: att.mimeType
      })
    }
  }

  const displayParts: string[] = []
  if (trimmedText) displayParts.push(trimmedText)
  displayParts.push(attachments.map((a) => `[${a.kind}:${a.name}]`).join(' '))

  return {
    blocks,
    displayText: displayParts.join(' ').trim(),
    hasAttachments: true
  }
}

/**
 * 所有远程通道共用的入站消息路由与斜杠命令处理器。
 */
async function handleRemoteInbound(
  rawText: string,
  channel: RemoteChannelAdapter,
  attachments?: RemoteInboundAttachment[]
): Promise<void> {
  const text = rawText.trim()
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0
  if (!text && !hasAttachments) return

  // 1. 优先检查是否有挂起的权限请求等待确认
  if (text && !hasAttachments && tryResolvePermissionFromText(text, channel)) return

  // 2. 统一斜杠指令
  if (text && !hasAttachments) {
    if (text === '/help' || text === '/?') {
      await channel.reply(
        [
          '🤖 Mirai 远程控制指令：',
          '/status - 查看当前会话、工作区与在线通道',
          '/new - 新建支线会话',
          '/clear - 重置并新建主会话',
          '/stop - 中止当前执行',
          '/cd <路径> - 切换工作区目录并新建会话',
          '/agent <id> - 切换 Agent（默认 mir-harness）',
          '直接发送文字、图片或文件即可与 mir-harness 对话。'
        ].join('\n')
      )
      return
    }

    if (text === '/status') {
      const cfg = loadConfig()
      const cwd = activeBinding.cwd || '(待新建)'
      const primaryId = activeBinding.primarySessionId || activeBinding.sessionId
      const acpSessions = getAcpState().sessions
      const primaryBusy = primaryId && isSessionPrompting(primaryId) ? '忙碌中（外部消息将排队等待本轮结束）' : '空闲'
      const activeBranches = acpSessions.filter(
        (s) => s.status === 'active' && s.sessionId !== primaryId && (s.role === 'assistant-branch' || s.role === 'worker')
      )
      const busyBranches = activeBranches.filter((s) => isSessionPrompting(s.sessionId))
      const channels: string[] = []
      if (qqBot.statusView().ready) channels.push('QQ')
      if (feishuBot.statusView().ready) channels.push('飞书')
      if (wechatClaw.statusView().ready) channels.push('微信Claw')
      if (telegramBot.statusView().ready) channels.push('Telegram')
      if (webConsole.statusView().running) channels.push('Web')
      await channel.reply(
        [
          `📡 Agent：${activeBinding.agentId || cfg.defaultAgentId}`,
          `📁 工作区：${cwd}`,
          `💬 本体主会话：${primaryId ? `${primaryId.slice(0, 12)}（${primaryBusy}）` : '未创建（发消息自动创建）'}`,
          `🔀 分身会话：${activeBranches.length} 个活跃（${busyBranches.length} 个执行中）`,
          `🔗 在线通道：${channels.length ? channels.join(' / ') : '无'}`,
          `⏳ 待确认权限：${pendingRemotePermissions.length}`
        ].join('\n')
      )
      return
    }

    if (text === '/stop') {
      const targetSessionId = activeBinding.primarySessionId || activeBinding.sessionId
      if (!targetSessionId) {
        await channel.reply('当前没有运行中的主会话。')
        return
      }
      await cancelPrompt(targetSessionId)
      channel.stopTyping?.()
      await channel.reply('⏹ 已发送中止指令。')
      return
    }

    if (text === '/new') {
      const sessionId = await ensureActiveSession(true)
      await channel.reply(
        `✨ 已新建会话（${activeBinding.agentId} @ ${basename(activeBinding.cwd)}）\nID: ${sessionId.slice(0, 12)}`
      )
      return
    }

    if (text === '/clear') {
      const cfg = loadConfig()
      const targetAgent = activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
      const cwd = getAssistantWorkspace()
      const created = await createSession(targetAgent, cwd, { role: 'assistant-main' })
      saveBinding({
        sessionId: created.sessionId,
        primarySessionId: created.sessionId,
        agentId: created.agentId,
        cwd: created.cwd
      })
      emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
      await channel.reply(`🧹 已清空上下文并开启新主会话：${created.sessionId.slice(0, 12)}`)
      return
    }

    if (text.startsWith('/cd ')) {
      const targetDir = text.slice(4).trim()
      if (!targetDir || !existsSync(targetDir)) {
        await channel.reply(`❌ 目录不存在：${targetDir || '(空)'}`)
        return
      }
      saveBinding({ ...activeBinding, cwd: targetDir, sessionId: '' })
      await ensureActiveSession(true)
      await channel.reply(`📁 已切换工作区到：${targetDir}，并创建新会话。`)
      return
    }

    if (text.startsWith('/agent ')) {
      const nextAgent = text.slice(7).trim()
      const available = getAcpConfig().agents.map((a) => a.id)
      if (!available.includes(nextAgent)) {
        await channel.reply(`❌ 未找到 Agent「${nextAgent}」，可用：${available.join(', ')}`)
        return
      }
      saveBinding({ ...activeBinding, agentId: nextAgent, sessionId: '' })
      await ensureActiveSession(true)
      await channel.reply(`🤖 已切换到 Agent：${nextAgent}`)
      return
    }
  }

  // 3. 普通对话：路由到全局唯一 Mir 主会话
  try {
    const sessionId = await ensurePrimarySession()
    channel.beginTyping?.()

    const acpState = getAcpState()
    const currentAgentId =
      acpState.sessions.find((s) => s.sessionId === sessionId)?.agentId || activeBinding.agentId
    const agentInfo = acpState.agents.find((a) => a.agentId === currentAgentId)
    const supportsPromptImages = Boolean(agentInfo?.capabilities?.promptImages)

    const built = buildInboundAttachmentBlocks({
      rawText: text,
      attachments,
      channel: channel.channel,
      supportsPromptImages
    })

    const result = await submitInput(sessionId, built.blocks, 'defer', undefined, {
      source: 'remote',
      channel: channel.channel,
      channelLabel: channel.tag,
      displayText: built.displayText
    })
    const displayTag = `[${channel.tag}] ${built.displayText}`
    if (result.disposition === 'started') {
      emitAcpEvent({
        type: 'session-update',
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: displayTag }
        }
      })
      webConsole.broadcast({ type: 'user', text: channel.tag === 'Web' ? built.displayText : displayTag })
    } else {
      const note = result.note ?? '已收到，Mirai 正在处理手头任务，完成后按顺序处理你的消息。'
      void channel.reply(`⏳ ${note}`).catch((err) => logRemoteSendWarn(channel.tag, err))
      if (channel.tag !== 'Web') {
        webConsole.broadcast({ type: 'notice', text: `⏳ ${note}` })
      }
    }
  } catch (error) {
    channel.stopTyping?.()
    const errMsg = error instanceof Error ? error.message : String(error)
    await channel.reply(`❌ 执行失败：${errMsg}`)
  }
}

async function handleQqInbound(msg: QqInboundMessage): Promise<void> {
  await handleRemoteInbound(
    msg.text,
    {
      tag: 'QQ',
      channel: 'qq',
      reply: (text) => qqBot.sendText(text, msg.peer),
      beginTyping: () => qqBot.beginTyping(msg.peer),
      stopTyping: () => qqBot.stopAllTyping()
    },
    msg.attachments
  )
}

async function handleFeishuInbound(msg: FeishuInboundMessage): Promise<void> {
  await handleRemoteInbound(msg.text, {
    tag: '飞书',
    channel: 'feishu',
    reply: (text) => feishuBot.sendText(text, msg.peer)
  })
}

async function handleWechatInbound(msg: WechatInboundMessage): Promise<void> {
  await handleRemoteInbound(msg.text, {
    tag: '微信',
    channel: 'wechat',
    reply: (text) => wechatClaw.sendText(text, msg.peer)
  })
}

async function handleTelegramInbound(msg: TelegramInboundMessage): Promise<void> {
  await handleRemoteInbound(msg.text, {
    tag: 'Telegram',
    channel: 'telegram',
    reply: (text) => telegramBot.sendText(text, msg.peer),
    beginTyping: () => {
      void telegramBot.sendTyping(msg.peer.chatId)
    }
  })
}

async function handleWebInbound(text: string): Promise<void> {
  await handleRemoteInbound(text, {
    tag: 'Web',
    channel: 'web',
    reply: async (replyText) => {
      webConsole.broadcast({ type: 'notice', text: replyText })
    }
  })
}

function getOrCreateTurnActivity(sessionId: string): SessionTurnActivity {
  let entry = turnActivity.get(sessionId)
  if (!entry) {
    entry = {
      calledTaskDispatch: false,
      hasUserDecision: false,
      toolTitles: new Map()
    }
    turnActivity.set(sessionId, entry)
  }
  return entry
}

function onAcpEvent(event: AcpEvent): void {
  const primarySessionId = activeBinding.primarySessionId || activeBinding.sessionId
  if (!primarySessionId) return

  webConsole.forwardAcpEvent(event, primarySessionId)

  if (event.type === 'prompt-start' && event.sessionId === primarySessionId) {
    bufferedText.delete(event.sessionId)
    turnActivity.set(event.sessionId, {
      calledTaskDispatch: false,
      hasUserDecision: false,
      toolTitles: new Map()
    })
    return
  }

  if (event.type === 'input-delivered' && event.sessionId === primarySessionId) {
    if (event.item?.source === 'remote') {
      const label = event.item.channelLabel
      const deliveredText =
        event.item.channel === 'web'
          ? event.item.text
          : label
            ? `[${label}] ${event.item.text}`
            : event.item.text
      if (deliveredText) {
        webConsole.broadcast({ type: 'user', text: deliveredText })
      }
    }
    return
  }

  if (event.type === 'session-update' && event.sessionId === primarySessionId) {
    const update = event.update
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const prev = bufferedText.get(event.sessionId) ?? ''
      bufferedText.set(event.sessionId, prev + update.content.text)
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const activity = getOrCreateTurnActivity(event.sessionId)
      const toolCallId = update.toolCallId
      let title = typeof update.title === 'string' && update.title.trim() ? update.title : undefined
      if (title) {
        activity.toolTitles.set(toolCallId, title)
      } else {
        title = activity.toolTitles.get(toolCallId)
      }
      if (title && matchesRemoteToolName(title, 'mir_task_dispatch')) {
        activity.calledTaskDispatch = true
      }
      if (title && isUserDecisionToolCall(title, update.rawInput)) {
        activity.hasUserDecision = true
      }
    }
    return
  }

  if (event.type === 'prompt-end' && event.sessionId === primarySessionId) {
    qqBot.stopAllTyping()
    const reply = bufferedText.get(event.sessionId) ?? ''
    bufferedText.delete(event.sessionId)
    const activity = turnActivity.get(event.sessionId)
    turnActivity.delete(event.sessionId)
    const turnCheckActivity = {
      calledTaskDispatch: activity?.calledTaskDispatch,
      hasUserDecision: activity?.hasUserDecision,
      replyText: reply
    }
    if (isInternalWorkerCoordinationTurn(event, turnCheckActivity)) {
      console.debug(
        `[remote] skip pushing internal worker turn to IM channels (source=${event.source}, wakeKind=${event.wakeKind ?? 'none'}, taskId=${event.taskId ?? 'none'}, calledTaskDispatch=${Boolean(activity?.calledTaskDispatch)}, hasUserDecision=${Boolean(activity?.hasUserDecision)}, replyLen=${reply.trim().length})`
      )
      return
    }
    const quoteEnabled = loadConfig().quoteDesktopPromptInIm
    if (event.error) {
      const errText = formatImReplyWithDesktopQuote(`❌ 本轮出错：${event.error}`, event, quoteEnabled)
      void qqBot.sendText(errText).catch((err) => logRemoteSendWarn('QQ', err))
      void feishuBot.sendText(errText).catch((err) => logRemoteSendWarn('飞书', err))
      void wechatClaw.sendText(errText).catch((err) => logRemoteSendWarn('微信', err))
      void telegramBot.sendText(errText).catch((err) => logRemoteSendWarn('Telegram', err))
    } else {
      const cleanedReply = stripExplicitSilentMarkerLines(reply)
      if (!cleanedReply.trim()) {
        console.debug(
          `[remote] skip pushing explicit silent marker reply to IM channels (source=${event.source}, wakeKind=${event.wakeKind ?? 'none'}, hasRemoteInput=${Boolean(event.hasRemoteInput)})`
        )
        return
      }
      const imReply = formatImReplyWithDesktopQuote(cleanedReply, event, quoteEnabled)
      void qqBot.sendText(imReply).catch((err) => logRemoteSendWarn('QQ', err))
      void feishuBot.sendText(imReply).catch((err) => logRemoteSendWarn('飞书', err))
      void wechatClaw.sendText(imReply).catch((err) => logRemoteSendWarn('微信', err))
      void telegramBot.sendText(imReply).catch((err) => logRemoteSendWarn('Telegram', err))
    }
    return
  }

  if (event.type === 'permission-request' && event.request.sessionId === primarySessionId) {
    pendingRemotePermissions.push(event.request)
    const promptText = formatPermissionPrompt(event.request)
    void qqBot.sendText(promptText).catch((err) => logRemoteSendWarn('QQ', err))
    void feishuBot.sendText(promptText).catch((err) => logRemoteSendWarn('飞书', err))
    void wechatClaw.sendText(promptText).catch((err) => logRemoteSendWarn('微信', err))
    void telegramBot.sendText(promptText).catch((err) => logRemoteSendWarn('Telegram', err))
    return
  }

  if (event.type === 'permission-resolved') {
    const idx = pendingRemotePermissions.findIndex((p) => p.requestId === event.requestId)
    if (idx >= 0) pendingRemotePermissions.splice(idx, 1)
  }
}

export function setRemoteEventSink(sink: RemoteEventSink | null): void {
  eventSink = sink
}

export function initRemoteGateway(): void {
  activeBinding = loadBinding()
  if (!disposeAcpListener) {
    disposeAcpListener = addAcpEventListener(onAcpEvent)
  }
  const cfg = loadConfig()
  if (cfg.autoConnect) {
    setTimeout(() => {
      void qqBot.autoStart()
      void feishuBot.autoStart()
      void wechatClaw.autoStart()
      void telegramBot.autoStart()
    }, 1500).unref?.()
  }
}

export function shutdownRemoteGateway(): void {
  disposeAcpListener?.()
  disposeAcpListener = null
  webConsole.stop()
  qqBot.shutdown()
  feishuBot.shutdown()
  wechatClaw.shutdown()
  telegramBot.shutdown()
}

export function getRemoteState(): RemoteStateSnapshot {
  return {
    config: loadConfig(),
    qq: qqBot.statusView(),
    feishu: feishuBot.statusView(),
    wechat: wechatClaw.statusView(),
    telegram: telegramBot.statusView(),
    web: webConsole.statusView()
  }
}

export function setRemoteConfig(patch: Partial<RemoteConfig>): RemoteStateSnapshot {
  const config = saveConfig(patch)
  if (patch.defaultAgentId && !activeBinding.sessionId) {
    saveBinding({ ...activeBinding, agentId: config.defaultAgentId })
  }
  return getRemoteState()
}

export function startQqBotLogin(): Promise<QqBotStatusView> {
  return qqBot.startLogin()
}

export function logoutQqBot(): Promise<QqBotStatusView> {
  return qqBot.logout()
}

export function saveFeishuBotConfig(input: FeishuBotConfigInput): Promise<FeishuBotStatusView> {
  return feishuBot.saveConfig(input)
}

export function startFeishuBot(): Promise<FeishuBotStatusView> {
  return feishuBot.start()
}

export function stopFeishuBot(): FeishuBotStatusView {
  return feishuBot.stop()
}

export function clearFeishuBotConfig(): Promise<FeishuBotStatusView> {
  return feishuBot.clearConfig()
}

export function startFeishuOAuthQr(input?: FeishuOAuthQrInput): Promise<FeishuOAuthQrStartResult> {
  return feishuBot.startOAuthQr(input)
}

export function cancelFeishuOAuthQr(): void {
  feishuBot.cancelOAuthQr()
}

export function startWechatClawQrLogin(options?: {
  baseUrl?: string
  botType?: string
}): Promise<WechatClawStatusView> {
  return wechatClaw.startQrLogin(options)
}

export function saveWechatClawConfig(input: WechatClawCredsInput): Promise<WechatClawStatusView> {
  return wechatClaw.saveManualConfig(input)
}

export function startWechatClaw(): Promise<WechatClawStatusView> {
  return wechatClaw.start()
}

export function stopWechatClaw(): WechatClawStatusView {
  return wechatClaw.stop()
}

export function logoutWechatClaw(): Promise<WechatClawStatusView> {
  return wechatClaw.logout()
}

export function saveTelegramBotConfig(input: TelegramBotConfigInput): Promise<TelegramBotStatusView> {
  return telegramBot.saveConfig(input)
}

export function startTelegramQrPairing(token?: string): Promise<TelegramBotStatusView> {
  return telegramBot.startQrPairing(token)
}

export function startTelegramBot(): Promise<TelegramBotStatusView> {
  return telegramBot.start()
}

export function stopTelegramBot(): TelegramBotStatusView {
  return telegramBot.stop()
}

export function logoutTelegramBot(): Promise<TelegramBotStatusView> {
  return telegramBot.logout()
}

export function ensureRemoteSession(): Promise<string> {
  return ensureActiveSession(false)
}

export function ensurePrimaryAssistantSession(): Promise<string> {
  return ensurePrimarySession()
}

export function createNewRemoteSession(): Promise<string> {
  return ensureActiveSession(true)
}

export async function switchRemoteSession(sessionId: string): Promise<string> {
  const acpState = getAcpState()
  const live = acpState.sessions.find((s) => s.sessionId === sessionId && s.status !== 'closed')
  if (live) {
    saveBinding({
      sessionId: live.sessionId,
      primarySessionId: activeBinding.primarySessionId || live.sessionId,
      agentId: live.agentId,
      cwd: live.cwd
    })
    emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
    return live.sessionId
  }

  const cfg = loadConfig()
  const targetAgent = activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  const history = getAcpHistory().find((h) => h.sessionId === sessionId)
  const agentId = history?.agentId || targetAgent
  const role =
    sessionId === activeBinding.primarySessionId
      ? 'assistant-main'
      : history?.role ?? 'assistant-branch'
  const loaded = await loadSession(agentId, sessionId, history?.cwd, { role })
  saveBinding({
    sessionId: loaded.sessionId,
    primarySessionId: activeBinding.primarySessionId || loaded.sessionId,
    agentId: loaded.agentId,
    cwd: loaded.cwd
  })
  emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
  return loaded.sessionId
}

export function startWebTunnel(): Promise<WebTunnelStatusView> {
  return webConsole.start()
}

export function stopWebTunnel(): WebTunnelStatusView {
  return webConsole.stop()
}

export function rotateWebTunnelToken(): Promise<WebTunnelStatusView> {
  return webConsole.rotateToken()
}

export function installCloudflaredBin(): Promise<WebTunnelStatusView> {
  return webConsole.installCloudflaredBin()
}

export async function archiveRemoteSession(sessionId: string, archived: boolean): Promise<string> {
  const cfg = loadConfig()
  const historyEntry = getAcpHistory().find((h) => h.sessionId === sessionId)
  const agentId = historyEntry?.agentId || activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  archiveSession(agentId, sessionId, archived)

  const wasPrimary = activeBinding.primarySessionId === sessionId
  const wasActive = activeBinding.sessionId === sessionId
  if (archived && (wasActive || wasPrimary)) {
    const nextPrimary = wasPrimary ? '' : activeBinding.primarySessionId
    saveBinding({ sessionId: '', primarySessionId: nextPrimary, agentId, cwd: '' })
    if (nextPrimary) {
      return switchRemoteSession(nextPrimary)
    }
    return ensurePrimarySession()
  }
  return activeBinding.sessionId
}

export async function deleteRemoteSession(sessionId: string): Promise<string> {
  const cfg = loadConfig()
  const historyEntry = getAcpHistory().find((h) => h.sessionId === sessionId)
  const agentId = historyEntry?.agentId || activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  const wasPrimary = activeBinding.primarySessionId === sessionId
  const wasActive = activeBinding.sessionId === sessionId
  const sessionCwd = historyEntry?.cwd || (wasActive ? activeBinding.cwd : '')

  await closeSession(sessionId).catch(() => {})
  await forgetSession(agentId, sessionId)
  if (sessionCwd) {
    tryRemoveIfEmptyDir(sessionCwd)
  }

  if (wasActive || wasPrimary) {
    const nextPrimary = wasPrimary ? '' : activeBinding.primarySessionId
    saveBinding({ sessionId: '', primarySessionId: nextPrimary, agentId, cwd: '' })
    if (nextPrimary) {
      return switchRemoteSession(nextPrimary)
    }
    return ensurePrimarySession()
  }
  return activeBinding.sessionId
}

export function getActiveAssistantSessionId(): string {
  return activeBinding.primarySessionId || activeBinding.sessionId
}

export function getCurrentViewingSessionId(): string | null {
  return activeBinding.sessionId ? activeBinding.sessionId : null
}

export function sendRemoteNotice(text: string): void {
  broadcastToAllChannels(text)
}

export async function sendRemoteMedia(params: {
  channel?: 'qq'
  filePath: string
  mediaType?: QqOutboundMediaType
  caption?: string
}): Promise<{ channel: 'qq' } & QqSendMediaResult> {
  const channel = params.channel ?? 'qq'
  if (channel !== 'qq') {
    throw new Error(`暂不支持通过通道「${channel}」发送媒体/文件，当前仅支持 qq`)
  }
  const status = qqBot.statusView()
  if (!status.loggedIn) {
    throw new Error('QQ 机器人未连接，无法发送图片/文件')
  }
  if (!qqBot.hasActiveTarget()) {
    throw new Error('QQ 机器人暂无活跃对话目标，请先在 QQ 中向机器人发送一条消息')
  }
  const result = await qqBot.sendMedia({
    filePath: params.filePath,
    mediaType: params.mediaType,
    caption: params.caption
  })
  return {
    channel: 'qq',
    ...result
  }
}
