/**
 * 手机远程控制（QQ 机器人 / 飞书机器人 / 微信 Claw / Web 隧道）主进程 ↔ 渲染进程共享契约。
 */

export type RemoteLoginPhase =
  | 'idle'
  | 'connecting'
  | 'waiting'
  | 'starting'
  | 'success'
  | 'error'

export interface RemoteLoginState {
  phase: RemoteLoginPhase
  message: string
  /** base64 data:image/png;base64,... */
  qr?: string
}

export interface QqBotStatusView {
  loggedIn: boolean
  ready: boolean
  appId: string
  userOpenid: string
  startedAt: string
  error: string
  activeSessionId: string
  /** 全局唯一 Mir 主会话 ID（始终作为任务唤醒与远程消息锚点） */
  primarySessionId?: string
  activeAgentId: string
  activeCwd: string
  login: RemoteLoginState
}

export type FeishuDomain = 'feishu' | 'lark'

export type FeishuPhase = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface FeishuBotConfigInput {
  enabled?: boolean
  appId: string
  appSecret: string
  domain: FeishuDomain
  /** 白名单用户 open_id 或群 chat_id（逗号/换行分隔或数组，留空不限制） */
  allowFrom: string[]
  /** 群聊是否必须 @ 机器人才响应，默认 true */
  requireMentionInGroup: boolean
}

export interface FeishuOAuthQrInput {
  appId?: string
  appSecret?: string
  domain?: FeishuDomain
}

export interface FeishuOAuthQrStartResult {
  qr: string
  authorizeUrl: string
  redirectUri: string
  state: string
  expiresInMs: number
}

export interface FeishuOAuthResult {
  ok: boolean
  openId?: string
  name?: string
  error?: string
}

export interface FeishuBotStatusView {
  enabled: boolean
  configured: boolean
  running: boolean
  ready: boolean
  phase: FeishuPhase
  domain: FeishuDomain
  appId: string
  hasSecret: boolean
  botName: string
  botOpenId: string
  allowFrom: string[]
  requireMentionInGroup: boolean
  startedAt: string
  error: string
  message: string
}

export type WechatPhase =
  | 'idle'
  | 'qr_loading'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'connecting'
  | 'connected'
  | 'error'

export interface WechatClawCredsInput {
  token: string
  baseUrl?: string
  botType?: string
  accountId?: string
  userId?: string
  allowFrom?: string[]
}

export interface WechatClawStatusView {
  enabled: boolean
  loggedIn: boolean
  ready: boolean
  phase: WechatPhase
  baseUrl: string
  botType: string
  accountId: string
  userId: string
  allowFrom: string[]
  startedAt: string
  error: string
  message: string
  qr: string
  qrUrl: string
}

export type TelegramPhase =
  | 'idle'
  | 'qr_loading'
  | 'qr_waiting'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'

export interface TelegramBotConfigInput {
  enabled?: boolean
  token?: string
  allowFrom?: string[]
  ownerOnly?: boolean
}

export interface TelegramBotStatusView {
  enabled: boolean
  configured: boolean
  loggedIn: boolean
  ready: boolean
  phase: TelegramPhase
  botUsername: string
  botName: string
  boundChatId: string
  boundUserId: string
  boundUsername: string
  allowFrom: string[]
  ownerOnly: boolean
  qrDataUrl: string
  deepLink: string
  pairingExpiresAt: number
  startedAt: string
  lastError: string
  lastMessageAt: number
  message: string
}

export type RemoteSessionStartPolicy = 'latest' | 'new'

export interface RemoteConfig {
  /** 默认对话使用的 ACP Agent ID（默认 mir-harness） */
  defaultAgentId: string
  /** 默认工作目录（为空时取当前打开的第一个项目或主进程默认） */
  defaultCwd: string
  /** 是否在应用启动时自动重连已绑定的远程通道（QQ / 飞书 / 微信 Claw） */
  autoConnect: boolean
  /** 仅允许扫码绑定的主人账号发送指令 */
  ownerOnly: boolean
  /** 从 Mir 入口进入时的默认会话策略：latest=继续最近会话，new=每次开启新会话 */
  sessionStartPolicy: RemoteSessionStartPolicy
  /** 启动 MIR 时默认进入 Mir 助理 */
  launchIntoMir: boolean
  /** 在 QQ / 飞书 / 微信等 IM 通道回复开头引用桌面端用户消息 */
  quoteDesktopPromptInIm: boolean
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
  defaultAgentId: 'mir-harness',
  defaultCwd: '',
  autoConnect: true,
  ownerOnly: true,
  sessionStartPolicy: 'latest',
  launchIntoMir: false,
  quoteDesktopPromptInIm: true
}

export interface RemoteStateSnapshot {
  config: RemoteConfig
  qq: QqBotStatusView
  feishu: FeishuBotStatusView
  wechat: WechatClawStatusView
  telegram: TelegramBotStatusView
  web: WebTunnelStatusView
}

export type WebTunnelPhase = 'idle' | 'starting' | 'running' | 'error'

export interface WebTunnelStatusView {
  running: boolean
  phase: WebTunnelPhase
  port: number
  localUrl: string
  publicUrl: string
  /** 扫码直达链接（优先 publicUrl，无隧道时回退 localUrl） */
  qr: string
  token: string
  error: string
  cloudflaredInstalled: boolean
  cloudflaredSource: 'system' | 'mir' | 'none'
  installingCloudflared: boolean
  installProgress: string
  connectedClients: number
}

export type RemoteEvent =
  | { type: 'qq-status'; status: QqBotStatusView }
  | { type: 'feishu-status'; status: FeishuBotStatusView }
  | { type: 'feishu-oauth-result'; result: FeishuOAuthResult }
  | { type: 'wechat-status'; status: WechatClawStatusView }
  | { type: 'telegram-status'; status: TelegramBotStatusView }
  | { type: 'web-status'; status: WebTunnelStatusView }
  | { type: 'config-updated'; config: RemoteConfig }
