/**
 * 远程控制模块主进程入口：注册 IPC 并管理生命周期。
 */
import { BrowserWindow, ipcMain } from 'electron'
import type {
  FeishuBotConfigInput,
  FeishuBotStatusView,
  FeishuOAuthQrInput,
  FeishuOAuthQrStartResult,
  QqBotStatusView,
  RemoteConfig,
  RemoteEvent,
  RemoteStateSnapshot,
  TelegramBotConfigInput,
  TelegramBotStatusView,
  WebTunnelStatusView,
  WechatClawCredsInput,
  WechatClawStatusView
} from '../../shared/remote'
import {
  archiveRemoteSession,
  cancelFeishuOAuthQr,
  clearFeishuBotConfig,
  createNewRemoteSession,
  deleteRemoteSession,
  ensureRemoteSession,
  getRemoteState,
  initRemoteGateway,
  installCloudflaredBin,
  logoutQqBot,
  logoutTelegramBot,
  logoutWechatClaw,
  rotateWebTunnelToken,
  saveFeishuBotConfig,
  saveTelegramBotConfig,
  saveWechatClawConfig,
  setRemoteConfig,
  setRemoteEventSink,
  shutdownRemoteGateway,
  startFeishuBot,
  startFeishuOAuthQr,
  startQqBotLogin,
  startTelegramBot,
  startTelegramQrPairing,
  startWebTunnel,
  startWechatClaw,
  startWechatClawQrLogin,
  stopFeishuBot,
  stopTelegramBot,
  stopWebTunnel,
  stopWechatClaw,
  switchRemoteSession
} from './gateway'

let registered = false

function broadcast(event: RemoteEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (contents.isDestroyed()) continue
    contents.send('remote:event', event)
  }
}

export function registerRemoteIpc(): void {
  if (registered) return
  registered = true

  setRemoteEventSink(broadcast)
  initRemoteGateway()

  ipcMain.handle('remote:get-state', (): RemoteStateSnapshot => getRemoteState())
  ipcMain.handle('remote:set-config', (_e, patch: Partial<RemoteConfig>): RemoteStateSnapshot =>
    setRemoteConfig(patch ?? {})
  )
  ipcMain.handle('remote:qq-login', (): Promise<QqBotStatusView> => startQqBotLogin())
  ipcMain.handle('remote:qq-logout', (): Promise<QqBotStatusView> => logoutQqBot())
  ipcMain.handle('remote:feishu-save', (_e, input: FeishuBotConfigInput): Promise<FeishuBotStatusView> =>
    saveFeishuBotConfig(input)
  )
  ipcMain.handle('remote:feishu-start', (): Promise<FeishuBotStatusView> => startFeishuBot())
  ipcMain.handle('remote:feishu-stop', (): FeishuBotStatusView => stopFeishuBot())
  ipcMain.handle('remote:feishu-clear', (): Promise<FeishuBotStatusView> => clearFeishuBotConfig())
  ipcMain.handle(
    'remote:feishu-oauth-qr-start',
    (_e, input?: FeishuOAuthQrInput): Promise<FeishuOAuthQrStartResult> => startFeishuOAuthQr(input)
  )
  ipcMain.handle('remote:feishu-oauth-qr-cancel', (): void => cancelFeishuOAuthQr())
  ipcMain.handle(
    'remote:wechat-qr-login',
    (_e, opts?: { baseUrl?: string; botType?: string }): Promise<WechatClawStatusView> =>
      startWechatClawQrLogin(opts)
  )
  ipcMain.handle('remote:wechat-save', (_e, input: WechatClawCredsInput): Promise<WechatClawStatusView> =>
    saveWechatClawConfig(input)
  )
  ipcMain.handle('remote:wechat-start', (): Promise<WechatClawStatusView> => startWechatClaw())
  ipcMain.handle('remote:wechat-stop', (): WechatClawStatusView => stopWechatClaw())
  ipcMain.handle('remote:wechat-logout', (): Promise<WechatClawStatusView> => logoutWechatClaw())
  ipcMain.handle(
    'remote:telegram-save',
    (_e, input: TelegramBotConfigInput): Promise<TelegramBotStatusView> => saveTelegramBotConfig(input)
  )
  ipcMain.handle(
    'remote:telegram-qr-pair',
    (_e, token?: string): Promise<TelegramBotStatusView> => startTelegramQrPairing(token)
  )
  ipcMain.handle('remote:telegram-start', (): Promise<TelegramBotStatusView> => startTelegramBot())
  ipcMain.handle('remote:telegram-stop', (): TelegramBotStatusView => stopTelegramBot())
  ipcMain.handle('remote:telegram-logout', (): Promise<TelegramBotStatusView> => logoutTelegramBot())
  ipcMain.handle('remote:ensure-session', (): Promise<string> => ensureRemoteSession())
  ipcMain.handle('remote:new-session', (): Promise<string> => createNewRemoteSession())
  ipcMain.handle('remote:switch-session', (_e, sessionId: string): Promise<string> =>
    switchRemoteSession(sessionId)
  )
  ipcMain.handle(
    'remote:archive-session',
    (_e, sessionId: string, archived: boolean): Promise<string> => archiveRemoteSession(sessionId, archived)
  )
  ipcMain.handle('remote:delete-session', (_e, sessionId: string): Promise<string> =>
    deleteRemoteSession(sessionId)
  )
  ipcMain.handle('remote:web-start', (): Promise<WebTunnelStatusView> => startWebTunnel())
  ipcMain.handle('remote:web-stop', (): WebTunnelStatusView => stopWebTunnel())
  ipcMain.handle('remote:web-rotate-token', (): Promise<WebTunnelStatusView> => rotateWebTunnelToken())
  ipcMain.handle('remote:install-cloudflared', (): Promise<WebTunnelStatusView> => installCloudflaredBin())
}

export function shutdownRemote(): void {
  shutdownRemoteGateway()
}
