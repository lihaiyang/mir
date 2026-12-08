/**
 * 远程控制网关（Remote Gateway）：
 *
 * 将手机端（QQ 机器人等）消息路由到 MIR 的 ACP 会话（默认使用 mir-harness），
 * 聚合流式输出并同步推送权限审批请求到手机。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import os from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { AcpEvent, AcpPermissionRequest } from '../../shared/acp'
import {
  DEFAULT_REMOTE_CONFIG,
  type QqBotStatusView,
  type RemoteConfig,
  type RemoteEvent,
  type RemoteStateSnapshot,
  type WebTunnelStatusView
} from '../../shared/remote'
import { getStore } from '../store'
import { loadChatItems } from '../acp/chatStore'
import { getAcpConfig } from '../acp/config'
import { addAcpEventListener, emitAcpEvent } from '../acp/events'
import { getMirControlMcpServer } from '../assistant'
import {
  archiveSession,
  cancelPrompt,
  closeSession,
  createSession,
  forgetSession,
  getHistory as getAcpHistory,
  getState as getAcpState,
  loadSession,
  respondPermission,
  submitInput
} from '../acp/sessionManager'
import { QqBotService, type QqBotCreds, type QqInboundMessage } from './qqBot'
import { WebConsoleService } from './webConsole'

const STORE_CONFIG_KEY = 'remote.config'
const STORE_QQ_CREDS_KEY = 'remote.qqCreds'
const STORE_BINDING_KEY = 'remote.binding'
const STORE_WEB_TOKEN_KEY = 'remote.webToken'

type RemoteEventSink = (event: RemoteEvent) => void

interface ActiveBinding {
  sessionId: string
  agentId: string
  cwd: string
}

let eventSink: RemoteEventSink | null = null
let disposeAcpListener: (() => void) | null = null
let activeBinding: ActiveBinding = {
  sessionId: '',
  agentId: 'mir-harness',
  cwd: ''
}

/** 正在通过远程触发或已绑定会话的流式文本缓冲 */
const bufferedText = new Map<string, string>()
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
    launchIntoMir: typeof raw?.launchIntoMir === 'boolean' ? raw.launchIntoMir : DEFAULT_REMOTE_CONFIG.launchIntoMir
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
    launchIntoMir: typeof patch.launchIntoMir === 'boolean' ? patch.launchIntoMir : current.launchIntoMir
  }
  getStore().set(STORE_CONFIG_KEY, next)
  emitRemoteEvent({ type: 'config-updated', config: next })
  return next
}

function loadBinding(): ActiveBinding {
  const raw = getStore().get(STORE_BINDING_KEY) as Partial<ActiveBinding> | undefined
  const cfg = loadConfig()
  return {
    sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId : '',
    agentId: typeof raw?.agentId === 'string' && raw.agentId ? raw.agentId : cfg.defaultAgentId,
    cwd: typeof raw?.cwd === 'string' ? raw.cwd : ''
  }
}

function saveBinding(binding: ActiveBinding): void {
  activeBinding = { ...binding }
  getStore().set(STORE_BINDING_KEY, activeBinding)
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

function pruneEmptyMirWorkspaces(keepDirs: Set<string>): void {
  const root = getMirWorkspacesRoot()
  if (!existsSync(root)) return
  try {
    for (const name of readdirSync(root)) {
      const full = resolve(join(root, name))
      if (keepDirs.has(full)) continue
      tryRemoveIfEmptyDir(full)
    }
  } catch {
    // ignore
  }
}

function createIsolatedMirWorkspace(): string {
  const root = getMirWorkspacesRoot()
  const referenced = new Set<string>(
    getAcpHistory()
      .map((h) => (h.cwd ? resolve(h.cwd) : ''))
      .filter(Boolean)
  )
  if (activeBinding.cwd) referenced.add(resolve(activeBinding.cwd))
  pruneEmptyMirWorkspaces(referenced)

  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('')
  const suffix = randomBytes(2).toString('hex')
  const dir = join(root, `mir-${stamp}-${suffix}`)
  mkdirSync(dir, { recursive: true })
  return dir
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
  getSessionMeta: () => ({ ...activeBinding }),
  onStatusChange: (status) => {
    emitRemoteEvent({ type: 'qq-status', status })
  },
  onInboundMessage: async (msg) => {
    await handleQqInbound(msg)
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

async function ensureActiveSession(forceNew = false): Promise<string> {
  const cfg = loadConfig()
  const targetAgent = activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  const acpState = getAcpState()
  const mirMcp = await getMirControlMcpServer()

  if (activeBinding.sessionId) {
    const existing = acpState.sessions.find((s) => s.sessionId === activeBinding.sessionId)
    if (existing && existing.status !== 'closed') {
      // 非强制新建时直接复用；强制新建但当前会话尚未有任何对话且已在独立空目录中，也直接复用避免产生大量空目录
      if (!forceNew || (isManagedMirWorkspace(existing.cwd) && isSessionEmpty(existing.sessionId))) {
        return existing.sessionId
      }
    }
  }

  // 若默认策略为「继续最近会话」，优先按 lastActiveAt 取真正最近的一条未归档历史会话并恢复
  if (!forceNew && cfg.sessionStartPolicy === 'latest') {
    const history = getAcpHistory()
      .filter((h) => h.agentId === targetAgent && !h.archived)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    const latest = history[0]
    if (latest) {
      try {
        const loaded = await loadSession(targetAgent, latest.sessionId, latest.cwd, {
          extraMcpServers: [mirMcp]
        })
        saveBinding({ sessionId: loaded.sessionId, agentId: loaded.agentId, cwd: loaded.cwd })
        emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
        return loaded.sessionId
      } catch {
        // 历史文件若已不可用，回退创建新会话
      }
    }
  }

  // Mir 助理独立会话：每次新建会话同步创建独立空工作目录，避免污染上下文
  const cwd = createIsolatedMirWorkspace()
  const created = await createSession(targetAgent, cwd, { extraMcpServers: [mirMcp] })
  saveBinding({ sessionId: created.sessionId, agentId: created.agentId, cwd: created.cwd })
  emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
  return created.sessionId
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

function tryResolvePermissionFromText(text: string): boolean {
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
  void qqBot.sendText(`✅ 已选择：${chosen.name}`)
  return true
}

async function handleQqInbound(msg: QqInboundMessage): Promise<void> {
  const text = msg.text.trim()

  // 1. 优先检查是否有挂起的权限请求等待确认
  if (tryResolvePermissionFromText(text)) return

  // 2. 内置远程控制指令
  if (text === '/help' || text === '/?') {
    await qqBot.sendText(
      [
        '🤖 MIR 远程控制指令：',
        '/status - 查看当前会话与工作区',
        '/new - 新建会话',
        '/stop - 中止当前执行',
        '/cd <路径> - 切换工作区目录并新建会话',
        '/agent <id> - 切换 Agent（默认 mir-harness）',
        '直接发送文字即可与 mir-harness 对话。'
      ].join('\n'),
      msg.peer
    )
    return
  }

  if (text === '/status') {
    const cfg = loadConfig()
    const cwd = activeBinding.cwd || '(待新建)'
    await qqBot.sendText(
      [
        `📡 Agent：${activeBinding.agentId || cfg.defaultAgentId}`,
        `📁 工作区：${cwd}`,
        `💬 会话：${activeBinding.sessionId || '未创建（发消息自动创建）'}`,
        `⏳ 待确认权限：${pendingRemotePermissions.length}`
      ].join('\n'),
      msg.peer
    )
    return
  }

  if (text === '/stop') {
    if (!activeBinding.sessionId) {
      await qqBot.sendText('当前没有运行中的会话。', msg.peer)
      return
    }
    await cancelPrompt(activeBinding.sessionId)
    qqBot.stopAllTyping()
    await qqBot.sendText('⏹ 已发送中止指令。', msg.peer)
    return
  }

  if (text === '/new') {
    const sessionId = await ensureActiveSession(true)
    await qqBot.sendText(
      `✨ 已新建会话（${activeBinding.agentId} @ ${basename(activeBinding.cwd)}）\nID: ${sessionId.slice(0, 12)}`,
      msg.peer
    )
    return
  }

  if (text.startsWith('/cd ')) {
    const targetDir = text.slice(4).trim()
    if (!targetDir || !existsSync(targetDir)) {
      await qqBot.sendText(`❌ 目录不存在：${targetDir || '(空)'}`, msg.peer)
      return
    }
    saveBinding({ ...activeBinding, cwd: targetDir, sessionId: '' })
    await ensureActiveSession(true)
    await qqBot.sendText(`📁 已切换工作区到：${targetDir}，并创建新会话。`, msg.peer)
    return
  }

  if (text.startsWith('/agent ')) {
    const nextAgent = text.slice(7).trim()
    const available = getAcpConfig().agents.map((a) => a.id)
    if (!available.includes(nextAgent)) {
      await qqBot.sendText(`❌ 未找到 Agent「${nextAgent}」，可用：${available.join(', ')}`, msg.peer)
      return
    }
    saveBinding({ ...activeBinding, agentId: nextAgent, sessionId: '' })
    await ensureActiveSession(true)
    await qqBot.sendText(`🤖 已切换到 Agent：${nextAgent}`, msg.peer)
    return
  }

  // 3. 普通对话：路由到默认 mir-harness 会话
  try {
    const sessionId = await ensureActiveSession(false)
    bufferedText.set(sessionId, '')
    emitAcpEvent({
      type: 'session-update',
      sessionId,
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: `[QQ] ${text}` }
      }
    })
    webConsole.broadcast({ type: 'user', text: `[QQ] ${text}` })
    qqBot.beginTyping(msg.peer)
    // 手机端同样可以随时插话：Agent 忙时不会拒绝，而是自己决定打断 / 插话 / 排队
    const result = await submitInput(sessionId, [{ type: 'text', text }], 'auto')
    if (result.disposition !== 'started') {
      const note = result.note ?? '已收到'
      void qqBot.sendText(`↩️ ${note}`, msg.peer)
      webConsole.broadcast({ type: 'notice', text: `↩️ ${note}` })
    }
  } catch (error) {
    qqBot.stopAllTyping()
    const errMsg = error instanceof Error ? error.message : String(error)
    await qqBot.sendText(`❌ 执行失败：${errMsg}`, msg.peer)
  }
}

async function handleWebInbound(text: string): Promise<void> {
  if (tryResolvePermissionFromText(text)) return

  if (text === '/help' || text === '/?') {
    webConsole.broadcast({
      type: 'notice',
      text: '指令：/status | /new | /stop | /cd <路径> | /agent <id>，直接发文字即可与 mir-harness 对话。'
    })
    return
  }

  if (text === '/status') {
    const cfg = loadConfig()
    const cwd = activeBinding.cwd || '(待新建)'
    webConsole.broadcast({
      type: 'notice',
      text: `Agent：${activeBinding.agentId || cfg.defaultAgentId} | 工作区：${cwd} | 待确认权限：${pendingRemotePermissions.length}`
    })
    return
  }

  if (text === '/stop') {
    if (!activeBinding.sessionId) {
      webConsole.broadcast({ type: 'notice', text: '当前没有运行中的会话。' })
      return
    }
    await cancelPrompt(activeBinding.sessionId)
    webConsole.broadcast({ type: 'notice', text: '⏹ 已发送中止指令。' })
    return
  }

  if (text === '/new') {
    const sessionId = await ensureActiveSession(true)
    webConsole.broadcast({
      type: 'notice',
      text: `✨ 已新建会话（${activeBinding.agentId} @ ${basename(activeBinding.cwd)}）[${sessionId.slice(0, 12)}]`
    })
    return
  }

  if (text.startsWith('/cd ')) {
    const targetDir = text.slice(4).trim()
    if (!targetDir || !existsSync(targetDir)) {
      webConsole.broadcast({ type: 'notice', text: `❌ 目录不存在：${targetDir || '(空)'}` })
      return
    }
    saveBinding({ ...activeBinding, cwd: targetDir, sessionId: '' })
    await ensureActiveSession(true)
    webConsole.broadcast({ type: 'notice', text: `📁 已切换工作区到：${targetDir}` })
    return
  }

  if (text.startsWith('/agent ')) {
    const nextAgent = text.slice(7).trim()
    const available = getAcpConfig().agents.map((a) => a.id)
    if (!available.includes(nextAgent)) {
      webConsole.broadcast({ type: 'notice', text: `❌ 未找到 Agent「${nextAgent}」` })
      return
    }
    saveBinding({ ...activeBinding, agentId: nextAgent, sessionId: '' })
    await ensureActiveSession(true)
    webConsole.broadcast({ type: 'notice', text: `🤖 已切换到 Agent：${nextAgent}` })
    return
  }

  const sessionId = await ensureActiveSession(false)
  bufferedText.set(sessionId, '')
  emitAcpEvent({
    type: 'session-update',
    sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: `[Web] ${text}` }
    }
  })
  webConsole.broadcast({ type: 'user', text })
  const result = await submitInput(sessionId, [{ type: 'text', text }], 'auto')
  if (result.disposition !== 'started') {
    webConsole.broadcast({ type: 'notice', text: `↩️ ${result.note ?? '已收到'}` })
  }
}

function onAcpEvent(event: AcpEvent): void {
  if (!activeBinding.sessionId) return
  webConsole.forwardAcpEvent(event, activeBinding.sessionId)

  if (event.type === 'session-update' && event.sessionId === activeBinding.sessionId) {
    const update = event.update
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const prev = bufferedText.get(event.sessionId) ?? ''
      bufferedText.set(event.sessionId, prev + update.content.text)
    }
    return
  }

  if (event.type === 'prompt-end' && event.sessionId === activeBinding.sessionId) {
    qqBot.stopAllTyping()
    const reply = bufferedText.get(event.sessionId) ?? ''
    bufferedText.delete(event.sessionId)
    if (event.error) {
      void qqBot.sendText(`❌ 本轮出错：${event.error}`)
    } else if (reply.trim()) {
      void qqBot.sendText(reply)
    }
    return
  }

  if (event.type === 'permission-request' && event.request.sessionId === activeBinding.sessionId) {
    pendingRemotePermissions.push(event.request)
    void qqBot.sendText(formatPermissionPrompt(event.request))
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
    }, 1500).unref?.()
  }
}

export function shutdownRemoteGateway(): void {
  disposeAcpListener?.()
  disposeAcpListener = null
  webConsole.stop()
  qqBot.shutdown()
}

export function getRemoteState(): RemoteStateSnapshot {
  return {
    config: loadConfig(),
    qq: qqBot.statusView(),
    web: webConsole.statusView()
  }
}

export function setRemoteConfig(patch: Partial<RemoteConfig>): RemoteStateSnapshot {
  const config = saveConfig(patch)
  if (patch.defaultAgentId && !activeBinding.sessionId) {
    saveBinding({ ...activeBinding, agentId: config.defaultAgentId })
  }
  return { config, qq: qqBot.statusView(), web: webConsole.statusView() }
}

export function startQqBotLogin(): Promise<QqBotStatusView> {
  return qqBot.startLogin()
}

export function logoutQqBot(): Promise<QqBotStatusView> {
  return qqBot.logout()
}

export function ensureRemoteSession(): Promise<string> {
  return ensureActiveSession(false)
}

export function createNewRemoteSession(): Promise<string> {
  return ensureActiveSession(true)
}

export async function switchRemoteSession(sessionId: string): Promise<string> {
  const acpState = getAcpState()
  const live = acpState.sessions.find((s) => s.sessionId === sessionId && s.status !== 'closed')
  if (live) {
    saveBinding({ sessionId: live.sessionId, agentId: live.agentId, cwd: live.cwd })
    emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
    return live.sessionId
  }

  const cfg = loadConfig()
  const targetAgent = activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  const history = getAcpHistory().find((h) => h.sessionId === sessionId)
  const agentId = history?.agentId || targetAgent
  const mirMcp = await getMirControlMcpServer()
  const loaded = await loadSession(agentId, sessionId, history?.cwd, { extraMcpServers: [mirMcp] })
  saveBinding({ sessionId: loaded.sessionId, agentId: loaded.agentId, cwd: loaded.cwd })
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

  if (archived && activeBinding.sessionId === sessionId) {
    saveBinding({ sessionId: '', agentId, cwd: '' })
    const next = getAcpHistory()
      .filter((h) => h.agentId === agentId && !h.archived && h.sessionId !== sessionId)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]
    if (next) {
      return switchRemoteSession(next.sessionId)
    }
    emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
    return ''
  }
  return activeBinding.sessionId
}

export async function deleteRemoteSession(sessionId: string): Promise<string> {
  const cfg = loadConfig()
  const historyEntry = getAcpHistory().find((h) => h.sessionId === sessionId)
  const agentId = historyEntry?.agentId || activeBinding.agentId || cfg.defaultAgentId || 'mir-harness'
  const wasActive = activeBinding.sessionId === sessionId
  const sessionCwd = historyEntry?.cwd || (wasActive ? activeBinding.cwd : '')

  await closeSession(sessionId).catch(() => {})
  await forgetSession(agentId, sessionId)
  if (sessionCwd) {
    tryRemoveIfEmptyDir(sessionCwd)
  }

  if (wasActive) {
    saveBinding({ sessionId: '', agentId, cwd: '' })
    const next = getAcpHistory()
      .filter((h) => h.agentId === agentId && !h.archived && h.sessionId !== sessionId)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]
    if (next) {
      return switchRemoteSession(next.sessionId)
    }
    emitRemoteEvent({ type: 'qq-status', status: qqBot.statusView() })
    return ''
  }
  return activeBinding.sessionId
}

export function getActiveAssistantSessionId(): string {
  return activeBinding.sessionId
}

export function sendRemoteNotice(text: string): void {
  const clean = text.trim()
  if (!clean) return
  void qqBot.sendText(clean).catch(() => {})
  webConsole.broadcast({ type: 'notice', text: clean })
}
