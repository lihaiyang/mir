/**
 * 手机远程控制（QQ 机器人等通道）主进程 ↔ 渲染进程共享契约。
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

export type RemoteSessionStartPolicy = 'latest' | 'new'

export interface RemoteConfig {
  /** 默认对话使用的 ACP Agent ID（默认 mir-harness） */
  defaultAgentId: string
  /** 默认工作目录（为空时取当前打开的第一个项目或主进程默认） */
  defaultCwd: string
  /** 是否在应用启动时自动重连已绑定的 QQ 机器人 */
  autoConnect: boolean
  /** 仅允许扫码绑定的 userOpenid 发送指令 */
  ownerOnly: boolean
  /** 从 Mir 入口进入时的默认会话策略：latest=继续最近会话，new=每次开启新会话 */
  sessionStartPolicy: RemoteSessionStartPolicy
  /** 启动 MIR 时默认进入 Mir 助理 */
  launchIntoMir: boolean
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
  defaultAgentId: 'mir-harness',
  defaultCwd: '',
  autoConnect: true,
  ownerOnly: true,
  sessionStartPolicy: 'latest',
  launchIntoMir: false
}

export interface RemoteStateSnapshot {
  config: RemoteConfig
  qq: QqBotStatusView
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
  | { type: 'web-status'; status: WebTunnelStatusView }
  | { type: 'config-updated'; config: RemoteConfig }
