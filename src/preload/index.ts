import { contextBridge, ipcRenderer } from 'electron'
import type { BrowserDownloadEvent, BrowserDownloadItem } from '@shared/browserDownloads'
import type {
  LoadedPluginTheme,
  PluginChangedPayload,
  PluginInstallResult,
  PluginInstallSourceInfo,
  PluginManifest,
  PluginMarketEntry,
  PluginMarketListResult,
  PluginMarketSource,
  PluginReloadResult,
  PluginVersionEntry
} from '@shared/plugins'
import type { DocumentPreviewResult } from '@shared/docPreview'
import type { WebviewThrottleReport } from '@shared/webviewThrottle'
import type {
  SearchCompleteInfo,
  SearchFilesOptions,
  SearchFilesResult,
  SearchMatch,
  SearchOptions,
  SearchReplaceRequest,
  SearchReplaceResult
} from '@shared/search'
import type { UpdaterEvent } from '../main/updater'
import type { ResourcesSnapshot } from '../main/resources/monitor'
import type { StorageProgress, StorageScanResult } from '../main/resources/storage'
import type { CacheCleanResult, CacheCleanTargetsResult } from '../shared/resources'
import type { TabLabelEntry } from '@shared/resources'
import type {
  AcpChatSearchResult,
  AcpConfig,
  AcpEvent,
  AcpHistoryEntry,
  AcpInputMode,
  AcpPermissionRequest,
  AcpPersistedChatItem,
  AcpPromptBlock,
  AcpQueueActionResult,
  AcpRemoteSession,
  AcpRegistryAgent,
  AcpSessionDetail,
  AcpSessionMetrics,
  AcpSessionSummary,
  AcpStateSnapshot,
  AcpSubmitInputResult,
  AcpTokenStatsSummary,
  AcpTrafficEntry,
  AcpUnreadSnapshot,
  AcpUsageState,
  AcpAgentRuntimeInfo,
  AcpAuthMethod,
  AgentMonitorEntry,
  AgentProbePayload,
  AgentProbeResult,
  AgentRetryNowResult,
  SessionConfigOption
} from '@shared/acp'
import type { UsageDashboardQuery, UsageDashboardSummary } from '@shared/usage'
import type { HarnessConfig, HarnessConfigSnapshot } from '@shared/harness'
import type { HarnessModelDiscoveryResult } from '@shared/harnessModels'
import type {
  HarnessEndpointTestPayload,
  HarnessEndpointTestResult,
  McpServerProbePayload,
  McpServerProbeResult
} from '@shared/mcpProbe'
import type {
  UserScriptBackupEntry,
  UserScriptDetail,
  UserScriptSummary
} from '@shared/userscripts'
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
} from '@shared/remote'
import type { AssistantCommandRequest, AssistantCommandResult } from '@shared/assistant'
import type {
  AssistantTasksSnapshot,
  AssistantTaskUiAction,
  AssistantTaskUiActionOptions,
  AssistantTaskView
} from '@shared/assistantTasks'
import type {
  ScheduleCreateInput,
  ScheduleJob,
  ScheduleRunRecord,
  ScheduleUpdateInput,
  ScheduleWebhookInfo
} from '@shared/schedules'
import type { ListPathMentionsParams, PathMentionEntry } from '../main/pathMention'
import type { NetworkProxyConfig } from '@shared/proxy'
import type { ProxyTestResult } from '../main/proxy'
import type {
  RemoteAuthAnswer,
  RemoteAuthAnswerResult,
  RemoteAuthEvent,
  RemoteAuthSnapshot,
  RemoteConnectOptions,
  RemoteConnectResult,
  RemoteConnectionStatus,
  RemoteDirEntry,
  RemoteFileContent,
  RemoteJumpHop,
  RemoteProjectBinding,
  RemoteStat,
  RemoteWriteResult
} from '@shared/remoteProject'

contextBridge.exposeInMainWorld('electronAPI', {
  // Store
  storeGet: (key: string) => ipcRenderer.invoke('store:get', key),
  storeSet: (key: string, value: unknown) => ipcRenderer.invoke('store:set', key, value),
  storeDelete: (key: string) => ipcRenderer.invoke('store:delete', key),

  // webview 节流（可见性 × 「不休眠」开关，主进程裁决，fire-and-forget）
  reportWebviewThrottle: (report: WebviewThrottleReport) => ipcRenderer.send('webview:throttle', report),

  // 站点 favicon 兜底抓取：只取站点自身 origin 的 /favicon.ico（主进程带磁盘缓存 + 失败抑制）
  fetchSiteFavicon: (url: string) => ipcRenderer.invoke('site:fetchFavicon', url),

  // Network proxy
  testNetworkProxy: (config: NetworkProxyConfig): Promise<ProxyTestResult> =>
    ipcRenderer.invoke('proxy:test', config),

  // Dialog
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  openFolderAt: (defaultPath: string) => ipcRenderer.invoke('dialog:openFolderAt', defaultPath),
  showSaveDialog: () => ipcRenderer.invoke('dialog:showSaveDialog'),

  // File system
  readdir: (p: string) => ipcRenderer.invoke('fs:readdir', p),
  readFile: (p: string, encoding?: string) => ipcRenderer.invoke('fs:readFile', p, encoding),
  writeFile: (p: string, content: string, encoding?: string) => ipcRenderer.invoke('fs:writeFile', p, content, encoding),
  exists: (p: string) => ipcRenderer.invoke('fs:exists', p),
  mkdir: (p: string) => ipcRenderer.invoke('fs:mkdir', p),
  rename: (oldPath: string, newPath: string) => ipcRenderer.invoke('fs:rename', oldPath, newPath),
  deleteFile: (p: string) => ipcRenderer.invoke('fs:delete', p),
  stat: (p: string) => ipcRenderer.invoke('fs:stat', p),
  realpath: (p: string) => ipcRenderer.invoke('fs:realpath', p),
  listPathMentions: (params: ListPathMentionsParams): Promise<PathMentionEntry[]> =>
    ipcRenderer.invoke('fs:listPathMentions', params),
  previewDocument: (filePath: string): Promise<DocumentPreviewResult> =>
    ipcRenderer.invoke('fs:previewDocument', filePath),
  showItemInFolder: (p: string) => ipcRenderer.invoke('shell:showItemInFolder', p),
  openPath: (p: string) => ipcRenderer.invoke('shell:openPath', p),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),

  // PTY
  ptyCreate: (id: string, cwd: string, shell?: string) => ipcRenderer.invoke('pty:create', id, cwd, shell),
  ptyWrite: (id: string, data: string) => ipcRenderer.send('pty:write', id, data),
  ptyResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke('pty:resize', id, cols, rows),
  ptyClose: (id: string) => ipcRenderer.invoke('pty:close', id),
  onPtyData: (id: string, cb: (data: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: string) => cb(data)
    ipcRenderer.on(`pty:data:${id}`, listener)
    return () => ipcRenderer.removeListener(`pty:data:${id}`, listener)
  },
  onPtyExit: (id: string, cb: (code: number) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, code: number) => cb(code)
    ipcRenderer.on(`pty:exit:${id}`, listener)
    return () => ipcRenderer.removeListener(`pty:exit:${id}`, listener)
  },

  // 远程终端：数据流仍走上面的 pty:data / pty:write / pty:resize，只是创建入口不同
  ptyCreateRemote: (
    id: string,
    params: { poolKey: string; remotePath: string; anchorPath?: string; cols?: number; rows?: number }
  ) => ipcRenderer.invoke('pty:create-remote', id, params),

  // -------------------------------------------------------------------------
  // 真·远程项目（SSH 远程主机 / 容器内的目录）— see src/shared/remoteProject.ts
  // -------------------------------------------------------------------------
  remoteProjectAdd: (input: {
    host: string
    port?: number
    user?: string
    remotePath: string
    hops?: RemoteJumpHop[]
  }): Promise<{ anchorPath: string; created: boolean }> =>
    ipcRenderer.invoke('remote:project-add', input),
  remoteConnect: (binding: RemoteProjectBinding, options?: RemoteConnectOptions): Promise<RemoteConnectResult> =>
    ipcRenderer.invoke('remote:connect', binding, options),
  /**
   * 交互式认证：把用户在认证面板里输入的内容交回主进程。
   * 错配（sessionId / promptId 对不上、已应答、已过期）一律返回 `{ ok: false, reason: 'stale' }`。
   */
  remoteAuthAnswer: (answer: RemoteAuthAnswer): Promise<RemoteAuthAnswerResult> =>
    ipcRenderer.invoke('remote:auth-answer', answer),
  /** 取消本次交互式认证（abort → 连接以 auth-cancelled 结束，**不自动重试**）。 */
  remoteAuthCancel: (sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke('remote:auth-cancel', sessionId),
  /** 面板重开时恢复当前挂起态（按 poolKey 返回尚未应答的事件）。 */
  remoteAuthSnapshot: (poolKey: string): Promise<RemoteAuthSnapshot> =>
    ipcRenderer.invoke('remote:auth-snapshot', poolKey),
  /** 订阅交互式认证事件（事件里**永不含答案**）。返回取消订阅函数。 */
  remoteAuthEvent: (cb: (event: RemoteAuthEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: RemoteAuthEvent) => cb(event)
    ipcRenderer.on('remote:auth-event', listener)
    return () => ipcRenderer.removeListener('remote:auth-event', listener)
  },
  remoteDisconnect: (poolKey: string): Promise<boolean> => ipcRenderer.invoke('remote:disconnect', poolKey),
  remoteStatus: (poolKey: string, binding?: RemoteProjectBinding): Promise<RemoteConnectionStatus> =>
    ipcRenderer.invoke('remote:status', poolKey, binding),
  remoteList: (): Promise<RemoteConnectionStatus[]> => ipcRenderer.invoke('remote:list'),
  /**
   * 锚点兜底解析：项目记录里没有 `remote` 时，按锚点目录自描述现算一份绑定（拿不到返回 null）。
   * 只读查询，不改写任何持久化数据。
   */
  remoteResolveAnchor: (anchorPath: string): Promise<RemoteProjectBinding | null> =>
    ipcRenderer.invoke('remote:resolve-anchor', anchorPath),
  remotePing: (poolKey: string): Promise<boolean> => ipcRenderer.invoke('remote:ping', poolKey),
  remoteConnectionClosed: (cb: (event: { poolKey: string; expected: boolean; reason: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: { poolKey: string; expected: boolean; reason: string }) => cb(event)
    ipcRenderer.on('remote:connection-closed', listener)
    return () => ipcRenderer.removeListener('remote:connection-closed', listener)
  },
  remoteReaddir: (poolKey: string, remotePath: string): Promise<RemoteDirEntry[]> =>
    ipcRenderer.invoke('remote:fs-readdir', poolKey, remotePath),
  remoteStat: (poolKey: string, remotePath: string): Promise<RemoteStat | null> =>
    ipcRenderer.invoke('remote:fs-stat', poolKey, remotePath),
  remoteReadFile: (poolKey: string, remotePath: string): Promise<RemoteFileContent> =>
    ipcRenderer.invoke('remote:fs-readfile', poolKey, remotePath),
  remoteWriteFile: (poolKey: string, remotePath: string, content: string, revision: string): Promise<RemoteWriteResult> =>
    ipcRenderer.invoke('remote:fs-writefile', poolKey, remotePath, content, revision),
  remoteCreateFile: (poolKey: string, remotePath: string): Promise<RemoteWriteResult> =>
    ipcRenderer.invoke('remote:fs-createfile', poolKey, remotePath),
  remoteMkdir: (poolKey: string, remotePath: string): Promise<boolean> =>
    ipcRenderer.invoke('remote:fs-mkdir', poolKey, remotePath),
  remoteUnlink: (poolKey: string, remotePath: string): Promise<boolean> =>
    ipcRenderer.invoke('remote:fs-unlink', poolKey, remotePath),
  remoteRename: (poolKey: string, oldRemotePath: string, newRemotePath: string): Promise<boolean> =>
    ipcRenderer.invoke('remote:fs-rename', poolKey, oldRemotePath, newRemotePath),

  // Git
  gitStatus: (cwd: string) => ipcRenderer.invoke('git:status', cwd),
  gitLog: (cwd: string) => ipcRenderer.invoke('git:log', cwd),
  gitDiff: (cwd: string, file?: string) => ipcRenderer.invoke('git:diff', cwd, file),
  gitDiffStaged: (cwd: string, file?: string) => ipcRenderer.invoke('git:diffStaged', cwd, file),
  gitStage: (cwd: string, file: string) => ipcRenderer.invoke('git:stage', cwd, file),
  gitStageAll: (cwd: string) => ipcRenderer.invoke('git:stageAll', cwd),
  gitUnstage: (cwd: string, file: string) => ipcRenderer.invoke('git:unstage', cwd, file),
  gitCommit: (cwd: string, message: string) => ipcRenderer.invoke('git:commit', cwd, message),
  gitPull: (cwd: string) => ipcRenderer.invoke('git:pull', cwd),
  gitPush: (cwd: string) => ipcRenderer.invoke('git:push', cwd),
  gitFetch: (cwd: string) => ipcRenderer.invoke('git:fetch', cwd),
  gitBranches: (cwd: string) => ipcRenderer.invoke('git:branches', cwd),
  gitCheckout: (cwd: string, branch: string) => ipcRenderer.invoke('git:checkout', cwd, branch),
  gitCreateBranch: (cwd: string, name: string) => ipcRenderer.invoke('git:createBranch', cwd, name),
  gitStashPush: (cwd: string, message: string) => ipcRenderer.invoke('git:stashPush', cwd, message),
  gitStashPop: (cwd: string) => ipcRenderer.invoke('git:stashPop', cwd),
  gitCheckoutDiscard: (cwd: string) => ipcRenderer.invoke('git:checkoutDiscard', cwd),
  gitShowFile: (cwd: string, ref: string, file: string) => ipcRenderer.invoke('git:showFile', cwd, ref, file),
  gitUnstageAll: (cwd: string) => ipcRenderer.invoke('git:unstageAll', cwd),
  gitDiscardFiles: (cwd: string, paths: string[]) => ipcRenderer.invoke('git:discardFiles', cwd, paths),
  gitResolveConflict: (cwd: string, filePath: string, choice: 'ours' | 'theirs' | 'both' | { content: string }) =>
    ipcRenderer.invoke('git:resolveConflict', cwd, filePath, choice),
  gitCommitAmend: (cwd: string, message: string) => ipcRenderer.invoke('git:commitAmend', cwd, message),
  gitUndoLastCommit: (cwd: string) => ipcRenderer.invoke('git:undoLastCommit', cwd),
  gitPullRebase: (cwd: string) => ipcRenderer.invoke('git:pullRebase', cwd),
  gitPushSetUpstream: (cwd: string, branch?: string) => ipcRenderer.invoke('git:pushSetUpstream', cwd, branch),
  gitDeleteBranch: (cwd: string, name: string, force?: boolean) => ipcRenderer.invoke('git:deleteBranch', cwd, name, force),
  gitRenameBranch: (cwd: string, oldName: string, newName: string) => ipcRenderer.invoke('git:renameBranch', cwd, oldName, newName),
  gitMergeBranch: (cwd: string, name: string) => ipcRenderer.invoke('git:mergeBranch', cwd, name),
  gitMergeAbort: (cwd: string) => ipcRenderer.invoke('git:mergeAbort', cwd),
  gitRebaseContinue: (cwd: string) => ipcRenderer.invoke('git:rebaseContinue', cwd),
  gitRebaseAbort: (cwd: string) => ipcRenderer.invoke('git:rebaseAbort', cwd),
  gitCherryPick: (cwd: string, hash: string) => ipcRenderer.invoke('git:cherryPick', cwd, hash),
  gitRevertCommit: (cwd: string, hash: string) => ipcRenderer.invoke('git:revertCommit', cwd, hash),
  gitCreateBranchAt: (cwd: string, name: string, startPoint: string) => ipcRenderer.invoke('git:createBranchAt', cwd, name, startPoint),
  gitStashList: (cwd: string) => ipcRenderer.invoke('git:stashList', cwd),
  gitStashSave: (cwd: string, message: string, includeUntracked?: boolean) =>
    ipcRenderer.invoke('git:stashSave', cwd, message, includeUntracked),
  gitStashApply: (cwd: string, index: number) => ipcRenderer.invoke('git:stashApply', cwd, index),
  gitStashPopIndex: (cwd: string, index: number) => ipcRenderer.invoke('git:stashPopIndex', cwd, index),
  gitStashDrop: (cwd: string, index: number) => ipcRenderer.invoke('git:stashDrop', cwd, index),
  gitLogGraph: (cwd: string, query?: import('@shared/git').GitGraphQuery) => ipcRenderer.invoke('git:logGraph', cwd, query),
  gitCommitFiles: (cwd: string, hash: string) => ipcRenderer.invoke('git:commitFiles', cwd, hash),

  // Search (streaming + replace + file listing)
  searchStart: (id: string, opts: SearchOptions) => ipcRenderer.send('search:start', id, opts),
  searchCancel: (id: string) => ipcRenderer.send('search:cancel', id),
  searchReplace: (req: SearchReplaceRequest): Promise<SearchReplaceResult> =>
    ipcRenderer.invoke('search:replace', req),
  searchFiles: (opts: SearchFilesOptions): Promise<SearchFilesResult> =>
    ipcRenderer.invoke('search:files', opts),
  onSearchResults: (cb: (id: string, matches: SearchMatch[]) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: { id: string; matches: SearchMatch[] }) => cb(data.id, data.matches)
    ipcRenderer.on('search:results', listener)
    return () => ipcRenderer.removeListener('search:results', listener)
  },
  onSearchComplete: (
    cb: (id: string, filesProcessed: number, totalMatches: number, meta?: { truncated?: boolean; engine?: 'rg' | 'node' }) => void
  ) => {
    const listener = (_e: Electron.IpcRendererEvent, data: SearchCompleteInfo) =>
      cb(data.id, data.filesProcessed, data.totalMatches, { truncated: data.truncated, engine: data.engine })
    ipcRenderer.on('search:complete', listener)
    return () => ipcRenderer.removeListener('search:complete', listener)
  },
  onSearchError: (cb: (id: string, message: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: { id: string; message: string }) => cb(data.id, data.message)
    ipcRenderer.on('search:error', listener)
    return () => ipcRenderer.removeListener('search:error', listener)
  },

  // App
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  getHotRuntimeInfo: () => ipcRenderer.invoke('app:getHotRuntimeInfo'),
  getUpdaterInfo: () => ipcRenderer.invoke('updater:getInfo'),
  getPath: (name: string) => ipcRenderer.invoke('app:getPath', name),
  isDefaultBrowser: () => ipcRenderer.invoke('app:isDefaultBrowser'),
  setAsDefaultBrowser: () => ipcRenderer.invoke('app:setAsDefaultBrowser'),
  setBadgeCount: (count: number) => ipcRenderer.send('app:setBadgeCount', count),
  onOpenExternalUrl: (cb: (url: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on('app:open-url', listener)
    return () => ipcRenderer.removeListener('app:open-url', listener)
  },
  onReloadBrowser: (cb: () => void) => {
    const listener = () => cb()
    ipcRenderer.on('shortcut:reload-browser', listener)
    return () => ipcRenderer.removeListener('shortcut:reload-browser', listener)
  },
  onBrowserAction: (cb: (payload: { action: string; index?: number }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: { action: string; index?: number }) => cb(payload)
    ipcRenderer.on('shortcut:browser-action', listener)
    return () => ipcRenderer.removeListener('shortcut:browser-action', listener)
  },
  onWebviewNewWindow: (cb: (url: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on('webview:new-window', listener)
    return () => ipcRenderer.removeListener('webview:new-window', listener)
  },

  // Updater (macOS: auto-check/download from GitHub Releases, open dmg to drag-install)
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  applyUpdate: () => ipcRenderer.invoke('updater:apply'),
  setAutoUpdate: (enabled: boolean) => ipcRenderer.invoke('updater:setAutoUpdate', enabled),
  onUpdaterEvent: (cb: (event: UpdaterEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: UpdaterEvent) => cb(event)
    ipcRenderer.on('updater:event', listener)
    return () => ipcRenderer.removeListener('updater:event', listener)
  },

  // Plugins
  pluginSetSharedKeys: (moduleName: string, keys: string[]) => ipcRenderer.invoke('plugin:set-shared-keys', moduleName, keys),
  pluginList: (): Promise<Array<{
    manifest: PluginManifest
    enabled: boolean
    source?: PluginInstallSourceInfo
    versionCount: number
    themes?: LoadedPluginTheme[]
  }>> => ipcRenderer.invoke('plugin:list'),
  pluginEnable: (id: string) => ipcRenderer.invoke('plugin:enable', id),
  pluginDisable: (id: string) => ipcRenderer.invoke('plugin:disable', id),
  pluginInstall: (srcDir: string) => ipcRenderer.invoke('plugin:install', srcDir),
  pluginInstallGit: (gitUrl: string, subPath: string, branch?: string) => ipcRenderer.invoke('plugin:install-git', gitUrl, subPath, branch),
  pluginUninstall: (id: string) => ipcRenderer.invoke('plugin:uninstall', id),
  pluginPluginsDir: () => ipcRenderer.invoke('plugin:plugins-dir'),
  pluginVersions: (pluginId: string): Promise<PluginVersionEntry[]> =>
    ipcRenderer.invoke('plugin:versions', pluginId),
  pluginSwitchVersion: (pluginId: string, versionKey: string): Promise<{ success: boolean; error?: string; pluginId?: string; version?: string }> =>
    ipcRenderer.invoke('plugin:switch-version', pluginId, versionKey),
  pluginDeleteVersion: (pluginId: string, versionKey: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('plugin:delete-version', pluginId, versionKey),
  pluginReload: (pluginId: string): Promise<PluginReloadResult> =>
    ipcRenderer.invoke('plugin:reload', pluginId),
  pluginMarketList: (options?: { forceRefresh?: boolean; query?: string; tag?: string }): Promise<PluginMarketListResult> =>
    ipcRenderer.invoke('plugins:marketList', options),
  pluginMarketSourcesGet: (): Promise<PluginMarketSource[]> =>
    ipcRenderer.invoke('plugins:marketSourcesGet'),
  pluginMarketSourcesSave: (sources: PluginMarketSource[]): Promise<PluginMarketSource[]> =>
    ipcRenderer.invoke('plugins:marketSourcesSave', sources),
  pluginMarketSourcesReset: (): Promise<PluginMarketSource[]> =>
    ipcRenderer.invoke('plugins:marketSourcesReset'),
  pluginMarketInstall: (target: string | PluginMarketEntry): Promise<PluginInstallResult> =>
    ipcRenderer.invoke('plugins:marketInstall', target),
  onPluginChanged: (cb: (payload?: PluginChangedPayload) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload?: PluginChangedPayload) => cb(payload)
    ipcRenderer.on('plugin:changed', listener)
    return () => ipcRenderer.removeListener('plugin:changed', listener)
  },
  pluginInvoke: (pluginId: string, channel: string, ...args: unknown[]) => ipcRenderer.invoke(`plugin:${pluginId}:${channel}`, ...args),
  pluginSend: (pluginId: string, channel: string, ...args: unknown[]) => ipcRenderer.send(`plugin:${pluginId}:${channel}`, ...args),
  pluginOn: (pluginId: string, channel: string, cb: (...args: unknown[]) => void) => {
    const fullChannel = `plugin:${pluginId}:${channel}`
    const listener = (_e: Electron.IpcRendererEvent, ...args: unknown[]) => cb(...args)
    ipcRenderer.on(fullChannel, listener)
    return () => ipcRenderer.removeListener(fullChannel, listener)
  },

  // -------------------------------------------------------------------------
  // ACP (Agent Client Protocol)
  // -------------------------------------------------------------------------
  acpGetConfig: (): Promise<AcpConfig> => ipcRenderer.invoke('acp:get-config'),
  acpSetConfig: (patch: Partial<AcpConfig>): Promise<AcpConfig> => ipcRenderer.invoke('acp:set-config', patch),
  acpRestoreDefaultAgents: (): Promise<AcpConfig> => ipcRenderer.invoke('acp:restore-default-agents'),
  acpGetState: (): Promise<AcpStateSnapshot> => ipcRenderer.invoke('acp:get-state'),
  acpGetAgents: (): Promise<AcpAgentRuntimeInfo[]> => ipcRenderer.invoke('acp:get-agents'),
  acpGetRegistry: (): Promise<AcpRegistryAgent[]> => ipcRenderer.invoke('acp:get-registry'),
  acpCreateSession: (agentId: string, cwd?: string): Promise<AcpSessionDetail> =>
    ipcRenderer.invoke('acp:create-session', { agentId, cwd }),
  acpLoadSession: (agentId: string, sessionId: string, cwd?: string): Promise<AcpSessionDetail> =>
    ipcRenderer.invoke('acp:load-session', { agentId, sessionId, cwd }),
  acpResumeSession: (agentId: string, sessionId: string, cwd?: string): Promise<AcpSessionDetail> =>
    ipcRenderer.invoke('acp:resume-session', { agentId, sessionId, cwd }),
  acpCloseSession: (sessionId: string): Promise<void> => ipcRenderer.invoke('acp:close-session', sessionId),
  acpDisconnectAgent: (agentId: string): Promise<void> => ipcRenderer.invoke('acp:disconnect-agent', agentId),
  acpSendPrompt: (sessionId: string, blocks: AcpPromptBlock[]): Promise<{ stopReason: string }> =>
    ipcRenderer.invoke('acp:send-prompt', { sessionId, blocks }),
  acpCancelPrompt: (sessionId: string): Promise<void> => ipcRenderer.invoke('acp:cancel-prompt', sessionId),
  acpSubmitInput: (
    sessionId: string,
    blocks: AcpPromptBlock[],
    mode: AcpInputMode = 'auto',
    inputId?: string
  ): Promise<AcpSubmitInputResult> =>
    ipcRenderer.invoke('acp:submit-input', { sessionId, blocks, mode, inputId }),
  acpWithdrawInputs: (sessionId: string): Promise<{ withdrawn: string[] }> =>
    ipcRenderer.invoke('acp:withdraw-inputs', sessionId),
  acpRemoveQueuedInput: (sessionId: string, inputId: string): Promise<AcpQueueActionResult> =>
    ipcRenderer.invoke('acp:remove-queued-input', { sessionId, inputId }),
  acpUpdateQueuedInput: (
    sessionId: string,
    inputId: string,
    text: string
  ): Promise<AcpQueueActionResult> =>
    ipcRenderer.invoke('acp:update-queued-input', { sessionId, inputId, text }),
  acpReorderQueuedInputs: (
    sessionId: string,
    orderedInputIds: string[]
  ): Promise<AcpQueueActionResult> =>
    ipcRenderer.invoke('acp:reorder-queued-inputs', { sessionId, orderedInputIds }),
  acpPromoteQueuedInput: (sessionId: string, inputId: string): Promise<AcpQueueActionResult> =>
    ipcRenderer.invoke('acp:promote-queued-input', { sessionId, inputId }),
  acpSetQueuedInputEditing: (
    sessionId: string,
    inputId: string,
    editing: boolean
  ): Promise<AcpQueueActionResult> =>
    ipcRenderer.invoke('acp:set-queued-input-editing', { sessionId, inputId, editing }),
  acpSetConfigOption: (sessionId: string, configId: string, value: string | boolean): Promise<SessionConfigOption[]> =>
    ipcRenderer.invoke('acp:set-config-option', { sessionId, configId, value }),
  acpSetMode: (sessionId: string, modeId: string): Promise<void> =>
    ipcRenderer.invoke('acp:set-mode', { sessionId, modeId }),
  acpSetModel: (sessionId: string, modelId: string): Promise<void> =>
    ipcRenderer.invoke('acp:set-model', { sessionId, modelId }),
  acpListSessions: (agentId: string, cwd?: string): Promise<AcpRemoteSession[]> =>
    ipcRenderer.invoke('acp:list-sessions', { agentId, cwd }),
  acpListHistory: (): Promise<AcpHistoryEntry[]> => ipcRenderer.invoke('acp:list-history'),
  acpForgetSession: (agentId: string, sessionId: string): Promise<void> =>
    ipcRenderer.invoke('acp:forget-session', { agentId, sessionId }),
  acpArchiveSession: (agentId: string, sessionId: string, archived: boolean): Promise<AcpHistoryEntry | undefined> =>
    ipcRenderer.invoke('acp:archive-session', { agentId, sessionId, archived }),
  acpRenameSession: (agentId: string, sessionId: string, title: string): Promise<AcpHistoryEntry | undefined> =>
    ipcRenderer.invoke('acp:rename-session', { agentId, sessionId, title }),
  acpAuthenticate: (agentId: string, methodId: string): Promise<AcpAuthMethod[]> =>
    ipcRenderer.invoke('acp:authenticate', { agentId, methodId }),
  acpRespondPermission: (requestId: string, optionId: string | null): Promise<void> =>
    ipcRenderer.invoke('acp:respond-permission', { requestId, optionId }),
  acpGetHarnessConfig: (): Promise<HarnessConfigSnapshot> => ipcRenderer.invoke('acp:get-harness-config'),
  acpSetHarnessConfig: (config: HarnessConfig): Promise<HarnessConfigSnapshot> =>
    ipcRenderer.invoke('acp:set-harness-config', config),
  acpDiscoverHarnessModels: (params: {
    apiBase: string
    apiKey?: string
  }): Promise<HarnessModelDiscoveryResult> => ipcRenderer.invoke('acp:discover-harness-models', params),
  // Phase 2 P0：IPC 契约先行（真实实现由工作流 A 补齐，当前主进程返回 not implemented）
  acpTestHarnessEndpoint: (payload: HarnessEndpointTestPayload): Promise<HarnessEndpointTestResult> =>
    ipcRenderer.invoke('acp:test-harness-endpoint', payload),
  acpProbeMcpServer: (payload: McpServerProbePayload): Promise<McpServerProbeResult> =>
    ipcRenderer.invoke('acp:probe-mcp-server', payload),
  acpProbeAgent: (payload: AgentProbePayload): Promise<AgentProbeResult> =>
    ipcRenderer.invoke('acp:probe-agent', payload),
  acpGetTraffic: (): Promise<AcpTrafficEntry[]> => ipcRenderer.invoke('acp:get-traffic'),
  acpGetPermissions: (): Promise<AcpPermissionRequest[]> => ipcRenderer.invoke('acp:get-permissions'),
  acpSaveChatItems: (params: {
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    items: AcpPersistedChatItem[]
    usage?: AcpUsageState
    metrics?: AcpSessionMetrics
    preserveHeadCount?: number
  }): Promise<void> => ipcRenderer.invoke('acp:save-chat-items', params),
  acpLoadChatItems: (sessionId: string): Promise<{
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    updatedAt: number
    items: AcpPersistedChatItem[]
    usage?: AcpUsageState
    metrics?: AcpSessionMetrics
  } | null> => ipcRenderer.invoke('acp:load-chat-items', sessionId),
  /**
   * 只取本地聊天快照的一个窗口（尾部 N 条 / [from,to) 区间）以及整份快照的完整性度量，
   * 避免把 8900+ 条全量读进渲染进程内存。
   */
  acpLoadChatItemsWindow: (
    sessionId: string,
    options?: { tail?: number; from?: number; to?: number }
  ): Promise<{
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    updatedAt: number
    items: AcpPersistedChatItem[]
    usage?: AcpUsageState
    metrics?: AcpSessionMetrics
    total: number
    from: number
    completeness: { messageCount: number; toolCount: number; totalChars: number }
  } | null> => ipcRenderer.invoke('acp:load-chat-items-window', sessionId, options),
  acpDeleteChatItems: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('acp:delete-chat-items', sessionId),
  acpSearchChats: (query: string): Promise<AcpChatSearchResult[]> =>
    ipcRenderer.invoke('acp:search-chats', query),
  acpGetTokenStats: (): Promise<AcpTokenStatsSummary> =>
    ipcRenderer.invoke('acp:get-token-stats'),
  acpClearTokenStats: (): Promise<void> =>
    ipcRenderer.invoke('acp:clear-token-stats'),
  // 成本与用量看板（主进程 acp/usageLedger.ts 聚合；只读视图 + 唯一写通道清空）
  acpUsageDashboard: (query?: UsageDashboardQuery): Promise<UsageDashboardSummary> =>
    ipcRenderer.invoke('acp:usage-dashboard', query),
  acpUsageClear: (): Promise<void> => ipcRenderer.invoke('acp:usage-clear'),
  acpReadProjectAgents: (projectPath: string): Promise<{ agents?: unknown[]; mcpServers?: unknown[] } | null> =>
    ipcRenderer.invoke('acp:read-project-agents', projectPath),
  acpAgentMonitorList: (): Promise<AgentMonitorEntry[]> =>
    ipcRenderer.invoke('acp:agent-monitor-list'),
  acpAgentRetryNow: (sessionId: string): Promise<AgentRetryNowResult> =>
    ipcRenderer.invoke('acp:agent-retry-now', sessionId),
  onAcpAgentMonitor: (cb: (entries: AgentMonitorEntry[]) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, entries: AgentMonitorEntry[]) => cb(entries)
    ipcRenderer.on('acp:agent-monitor', listener)
    return () => ipcRenderer.removeListener('acp:agent-monitor', listener)
  },
  onAcpEvent: (cb: (event: AcpEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: AcpEvent) => cb(event)
    ipcRenderer.on('acp:event', listener)
    return () => ipcRenderer.removeListener('acp:event', listener)
  },

  // 左栏会话未读数字角标（未读表在主进程，见 src/main/acp/unread.ts）
  acpGetUnread: (): Promise<AcpUnreadSnapshot> => ipcRenderer.invoke('acp:get-unread'),
  acpMarkRead: (sessionId: string): Promise<AcpUnreadSnapshot> =>
    ipcRenderer.invoke('acp:mark-read', sessionId),
  acpMarkAllRead: (cwd?: string): Promise<AcpUnreadSnapshot> =>
    ipcRenderer.invoke('acp:mark-all-read', cwd),
  onAcpUnread: (cb: (snapshot: AcpUnreadSnapshot) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snapshot: AcpUnreadSnapshot) => cb(snapshot)
    ipcRenderer.on('acp:unread', listener)
    return () => ipcRenderer.removeListener('acp:unread', listener)
  },

  // -------------------------------------------------------------------------
  // Userscripts（油猴脚本）— see src/shared/userscripts.ts
  // -------------------------------------------------------------------------
  userscriptsList: (): Promise<UserScriptSummary[]> => ipcRenderer.invoke('userscripts:list'),
  userscriptsDetail: (id: string): Promise<UserScriptDetail | null> =>
    ipcRenderer.invoke('userscripts:detail', id),
  userscriptsInstall: (source: string): Promise<UserScriptSummary> =>
    ipcRenderer.invoke('userscripts:install', { source }),
  userscriptsInstallFromFile: (): Promise<UserScriptSummary[]> =>
    ipcRenderer.invoke('userscripts:install-from-file'),
  userscriptsSave: (id: string, source: string): Promise<UserScriptSummary> =>
    ipcRenderer.invoke('userscripts:save', { id, source }),
  userscriptsRemove: (id: string): Promise<void> => ipcRenderer.invoke('userscripts:remove', id),
  userscriptsSetEnabled: (id: string, enabled: boolean): Promise<UserScriptSummary> =>
    ipcRenderer.invoke('userscripts:set-enabled', { id, enabled }),
  userscriptsOpenDir: (): Promise<void> => ipcRenderer.invoke('userscripts:open-dir'),
  userscriptsRescan: (): Promise<UserScriptSummary[]> => ipcRenderer.invoke('userscripts:rescan'),
  userscriptsRefreshCache: (id: string): Promise<UserScriptSummary> =>
    ipcRenderer.invoke('userscripts:refresh-cache', id),
  userscriptsBackup: (id?: string): Promise<UserScriptBackupEntry[]> =>
    ipcRenderer.invoke('userscripts:backup', id),
  userscriptsListBackups: (id?: string): Promise<UserScriptBackupEntry[]> =>
    ipcRenderer.invoke('userscripts:list-backups', id),
  userscriptsRestoreBackup: (backupId: string): Promise<UserScriptSummary> =>
    ipcRenderer.invoke('userscripts:restore-backup', backupId),
  userscriptsDeleteBackup: (backupId: string): Promise<void> =>
    ipcRenderer.invoke('userscripts:delete-backup', backupId),
  userscriptsBackupDetail: (backupId: string): Promise<{ backup: UserScriptBackupEntry; source: string } | null> =>
    ipcRenderer.invoke('userscripts:backup-detail', backupId),

  // -------------------------------------------------------------------------
  // Remote Control（手机远程控制 / QQ / 飞书 / 微信 Claw / Web 控制台）— see src/shared/remote.ts
  // -------------------------------------------------------------------------
  remoteGetState: (): Promise<RemoteStateSnapshot> => ipcRenderer.invoke('remote:get-state'),
  remoteSetConfig: (patch: Partial<RemoteConfig>): Promise<RemoteStateSnapshot> =>
    ipcRenderer.invoke('remote:set-config', patch),
  remoteQqLogin: (): Promise<QqBotStatusView> => ipcRenderer.invoke('remote:qq-login'),
  remoteQqLogout: (): Promise<QqBotStatusView> => ipcRenderer.invoke('remote:qq-logout'),
  remoteFeishuSave: (input: FeishuBotConfigInput): Promise<FeishuBotStatusView> =>
    ipcRenderer.invoke('remote:feishu-save', input),
  remoteFeishuStart: (): Promise<FeishuBotStatusView> => ipcRenderer.invoke('remote:feishu-start'),
  remoteFeishuStop: (): Promise<FeishuBotStatusView> => ipcRenderer.invoke('remote:feishu-stop'),
  remoteFeishuClear: (): Promise<FeishuBotStatusView> => ipcRenderer.invoke('remote:feishu-clear'),
  remoteFeishuOAuthQrStart: (input?: FeishuOAuthQrInput): Promise<FeishuOAuthQrStartResult> =>
    ipcRenderer.invoke('remote:feishu-oauth-qr-start', input),
  remoteFeishuOAuthQrCancel: (): Promise<void> =>
    ipcRenderer.invoke('remote:feishu-oauth-qr-cancel'),
  remoteWechatQrLogin: (opts?: { baseUrl?: string; botType?: string }): Promise<WechatClawStatusView> =>
    ipcRenderer.invoke('remote:wechat-qr-login', opts),
  remoteWechatSave: (input: WechatClawCredsInput): Promise<WechatClawStatusView> =>
    ipcRenderer.invoke('remote:wechat-save', input),
  remoteWechatStart: (): Promise<WechatClawStatusView> => ipcRenderer.invoke('remote:wechat-start'),
  remoteWechatStop: (): Promise<WechatClawStatusView> => ipcRenderer.invoke('remote:wechat-stop'),
  remoteWechatLogout: (): Promise<WechatClawStatusView> => ipcRenderer.invoke('remote:wechat-logout'),
  remoteTelegramSave: (input: TelegramBotConfigInput): Promise<TelegramBotStatusView> =>
    ipcRenderer.invoke('remote:telegram-save', input),
  remoteTelegramQrPair: (token?: string): Promise<TelegramBotStatusView> =>
    ipcRenderer.invoke('remote:telegram-qr-pair', token),
  remoteTelegramStart: (): Promise<TelegramBotStatusView> => ipcRenderer.invoke('remote:telegram-start'),
  remoteTelegramStop: (): Promise<TelegramBotStatusView> => ipcRenderer.invoke('remote:telegram-stop'),
  remoteTelegramLogout: (): Promise<TelegramBotStatusView> => ipcRenderer.invoke('remote:telegram-logout'),
  remoteEnsureSession: (): Promise<string> => ipcRenderer.invoke('remote:ensure-session'),
  remoteNewSession: (): Promise<string> => ipcRenderer.invoke('remote:new-session'),
  remoteSwitchSession: (sessionId: string): Promise<string> =>
    ipcRenderer.invoke('remote:switch-session', sessionId),
  remoteArchiveSession: (sessionId: string, archived: boolean): Promise<string> =>
    ipcRenderer.invoke('remote:archive-session', sessionId, archived),
  remoteDeleteSession: (sessionId: string): Promise<string> =>
    ipcRenderer.invoke('remote:delete-session', sessionId),
  remoteWebStart: (): Promise<WebTunnelStatusView> => ipcRenderer.invoke('remote:web-start'),
  remoteWebStop: (): Promise<WebTunnelStatusView> => ipcRenderer.invoke('remote:web-stop'),
  remoteWebRotateToken: (): Promise<WebTunnelStatusView> => ipcRenderer.invoke('remote:web-rotate-token'),
  onRemoteEvent: (cb: (event: RemoteEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: RemoteEvent) => cb(event)
    ipcRenderer.on('remote:event', listener)
    return () => ipcRenderer.removeListener('remote:event', listener)
  },

  // -------------------------------------------------------------------------
  // Mir Assistant Control Bridge — see src/shared/assistant.ts
  // -------------------------------------------------------------------------
  onAssistantCommand: (cb: (req: AssistantCommandRequest) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, req: AssistantCommandRequest) => cb(req)
    ipcRenderer.on('assistant:command', listener)
    return () => ipcRenderer.removeListener('assistant:command', listener)
  },
  sendAssistantResult: (result: AssistantCommandResult): Promise<void> =>
    ipcRenderer.invoke('assistant:result', result),
  assistantTabRegister: (target: {
    no?: number | null
    webContentsId: number
    tabId?: string
    projectId?: string
    /** 标签归属（硬隔离）：assistant = Mirai 经 mir_open_web 自建；缺省按 user 处理 */
    origin?: 'assistant' | 'user'
    /** true 时登记成功后立刻 CDP 附着（主进程等 Network.enable 就绪后才返回，用于首屏抓包） */
    attach?: boolean
  }): Promise<{
    no: number | null
    ok: boolean
    /** 失败原因码（如 'not-webview' / 'webcontents-unavailable'），ok:true 时无 */
    error?: 'invalid-no' | 'invalid-webcontents-id' | 'webcontents-unavailable' | 'not-webview'
    /** 给人看的失败说明，ok:true 时无 */
    message?: string
    /** 带 attach 标记时：CDP 是否已附着就绪 */
    attached?: boolean
    /** 带 attach 标记但附着失败时的原因 */
    attachError?: string
  }> =>
    ipcRenderer.invoke('assistant:tab-register', target),
  assistantTabUnregister: (no: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('assistant:tab-unregister', no),
  assistantMemoryGet: (): Promise<{ path: string; content: string; count: number }> =>
    ipcRenderer.invoke('assistant:memory-get'),
  assistantMemorySave: (content: string): Promise<{ path: string; content: string; count: number }> =>
    ipcRenderer.invoke('assistant:memory-save', content),
  assistantMemoryOpenFile: (): Promise<string> => ipcRenderer.invoke('assistant:memory-open-file'),
  assistantProjectMemoryGet: (path: string): Promise<{ path: string; content: string; count: number }> =>
    ipcRenderer.invoke('assistant:project-memory-get', { path }),
  assistantProjectMemorySave: (
    path: string,
    content: string
  ): Promise<{ path: string; content: string; count: number }> =>
    ipcRenderer.invoke('assistant:project-memory-save', { path, content }),
  assistantProjectMemoryOpenFile: (path: string): Promise<string> =>
    ipcRenderer.invoke('assistant:project-memory-open-file', { path }),
  // 跨会话长期知识库（索引 / 归档 CRUD / 条目级操作）
  assistantMemoryLibraryIndex: (): Promise<import('@shared/memoryDoc').MemoryLibraryIndex> =>
    ipcRenderer.invoke('assistant:memory-library-index'),
  assistantMemoryArchiveRead: (slug: string): Promise<import('@shared/memoryDoc').MemoryArchiveDoc> =>
    ipcRenderer.invoke('assistant:memory-archive-read', { slug }),
  assistantMemoryArchiveWrite: (
    slug: string,
    content: string,
    revision?: string
  ): Promise<import('@shared/memoryDoc').MemoryDocWriteResult> =>
    ipcRenderer.invoke('assistant:memory-archive-write', { slug, content, revision }),
  assistantMemoryArchiveDelete: (slug: string): Promise<{ ok: boolean; slug: string; path: string }> =>
    ipcRenderer.invoke('assistant:memory-archive-delete', { slug }),
  assistantMemoryEntryApply: (
    req: import('@shared/memoryDoc').MemoryEntryApplyRequest
  ): Promise<import('@shared/memoryDoc').MemoryDocWriteResult> =>
    ipcRenderer.invoke('assistant:memory-entry-apply', req),
  assistantMemoryReveal: (req: {
    scope: import('@shared/memoryDoc').MemoryLibraryScope
    slug?: string
    projectKey?: string
  }): Promise<{ ok: boolean; path: string }> =>
    ipcRenderer.invoke('assistant:memory-reveal', req),
  assistantTasksList: (): Promise<AssistantTasksSnapshot> => ipcRenderer.invoke('assistant:tasks-list'),
  assistantTasksHistory: (opts?: {
    query?: string
    limit?: number
    offset?: number
  }): Promise<{ total: number; hasMore: boolean; tasks: AssistantTaskView[] }> =>
    ipcRenderer.invoke('assistant:tasks-history', opts),
  assistantTaskAction: (
    taskId: string,
    action: AssistantTaskUiAction,
    opts?: AssistantTaskUiActionOptions
  ): Promise<AssistantTasksSnapshot> =>
    ipcRenderer.invoke('assistant:task-action', taskId, action, opts),
  onAssistantTasksUpdated: (cb: (snap: AssistantTasksSnapshot) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snap: AssistantTasksSnapshot) => cb(snap)
    ipcRenderer.on('assistant:tasks-updated', listener)
    return () => ipcRenderer.removeListener('assistant:tasks-updated', listener)
  },
  onAssistantToast: (cb: (payload: { text: string; level: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: { text: string; level: string }) => cb(payload)
    ipcRenderer.on('assistant:toast', listener)
    return () => ipcRenderer.removeListener('assistant:toast', listener)
  },

  // -------------------------------------------------------------------------
  // Assistant Schedules & Webhooks — see src/shared/schedules.ts
  // -------------------------------------------------------------------------
  scheduleList: (): Promise<ScheduleJob[]> => ipcRenderer.invoke('schedules:list'),
  scheduleCreate: (input: ScheduleCreateInput): Promise<ScheduleJob> =>
    ipcRenderer.invoke('schedules:create', input),
  scheduleUpdate: (id: string, patch: ScheduleUpdateInput): Promise<ScheduleJob> =>
    ipcRenderer.invoke('schedules:update', id, patch),
  scheduleDelete: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('schedules:delete', id),
  scheduleTrigger: (id: string, payload?: unknown): Promise<{ ok: boolean; run?: ScheduleRunRecord }> =>
    ipcRenderer.invoke('schedules:trigger', id, payload),
  scheduleWebhookInfo: (): Promise<ScheduleWebhookInfo> =>
    ipcRenderer.invoke('schedules:webhookInfo'),
  onSchedulesUpdated: (cb: () => void) => {
    const listener = () => cb()
    ipcRenderer.on('schedules:updated', listener)
    return () => ipcRenderer.removeListener('schedules:updated', listener)
  },

  // -------------------------------------------------------------------------
  // Browser Downloads
  // -------------------------------------------------------------------------
  browserDownloadList: (): Promise<BrowserDownloadItem[]> =>
    ipcRenderer.invoke('browser-download:list'),
  browserDownloadPause: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:pause', id),
  browserDownloadResume: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:resume', id),
  browserDownloadCancel: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:cancel', id),
  browserDownloadRetry: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:retry', id),
  browserDownloadOpen: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:open', id),
  browserDownloadShowInFolder: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:show-in-folder', id),
  browserDownloadRemove: (id: string): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:remove', id),
  browserDownloadClearCompleted: (): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:clear-completed'),
  browserDownloadOpenFolder: (): Promise<boolean> =>
    ipcRenderer.invoke('browser-download:open-folder'),
  onBrowserDownloadEvent: (cb: (event: BrowserDownloadEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: BrowserDownloadEvent) => cb(event)
    ipcRenderer.on('browser-download:event', listener)
    return () => ipcRenderer.removeListener('browser-download:event', listener)
  },

  // 进程与存储管理器（只读）
  resourcesSnapshot: (): Promise<ResourcesSnapshot> => ipcRenderer.invoke('resources:snapshot'),
  resourcesSubscribe: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('resources:subscribe'),
  resourcesUnsubscribe: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('resources:unsubscribe'),
  resourcesPushTabLabels: (labels: Record<string, TabLabelEntry>): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('resources:tab-labels', labels),
  resourcesStorageScan: (force?: boolean): Promise<StorageScanResult> =>
    ipcRenderer.invoke('resources:storage-scan', Boolean(force)),
  resourcesCacheTargets: (): Promise<CacheCleanTargetsResult> =>
    ipcRenderer.invoke('resources:cache-targets'),
  resourcesCacheClean: (ids: string[]): Promise<CacheCleanResult> =>
    ipcRenderer.invoke('resources:cache-clean', ids),
  onResourcesEvent: (cb: (snapshot: ResourcesSnapshot) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snapshot: ResourcesSnapshot) => cb(snapshot)
    ipcRenderer.on('resources:event', listener)
    return () => ipcRenderer.removeListener('resources:event', listener)
  },
  onResourcesStorageProgress: (cb: (progress: StorageProgress) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, progress: StorageProgress) => cb(progress)
    ipcRenderer.on('resources:storage-progress', listener)
    return () => ipcRenderer.removeListener('resources:storage-progress', listener)
  }
})
