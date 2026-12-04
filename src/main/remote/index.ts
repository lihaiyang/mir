/**
 * 远程控制模块主进程入口：注册 IPC 并管理生命周期。
 */
import { BrowserWindow, ipcMain } from 'electron'
import type {
  QqBotStatusView,
  RemoteConfig,
  RemoteEvent,
  RemoteStateSnapshot,
  WebTunnelStatusView
} from '../../shared/remote'
import {
  archiveRemoteSession,
  createNewRemoteSession,
  deleteRemoteSession,
  ensureRemoteSession,
  getRemoteState,
  initRemoteGateway,
  installCloudflaredBin,
  logoutQqBot,
  rotateWebTunnelToken,
  setRemoteConfig,
  setRemoteEventSink,
  shutdownRemoteGateway,
  startQqBotLogin,
  startWebTunnel,
  stopWebTunnel,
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
