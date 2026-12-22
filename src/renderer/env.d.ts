/// <reference types="vite/client" />

declare module '*?worker' {
  const workerConstructor: {
    new (): Worker
  }
  export default workerConstructor
}

interface MonacoEnvironment {
  getWorker(_: unknown, label: string): Worker
}

declare var self: Window & { MonacoEnvironment?: MonacoEnvironment }

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent
  export default component
}

interface ElectronAPI {
  storeGet: (key: string) => Promise<unknown>
  storeSet: (key: string, value: unknown) => Promise<void>
  storeDelete: (key: string) => Promise<void>
  /** webview 节流状态上报（可见性 × 「不休眠」开关） */
  reportWebviewThrottle: (report: import('@shared/webviewThrottle').WebviewThrottleReport) => void
  /** 站点 favicon 兜底抓取：传 URL 或 origin，主进程只访问该站点自身 origin 的 /favicon.ico */
  fetchSiteFavicon: (url: string) => Promise<string | null>
  testNetworkProxy: (config: import('@shared/proxy').NetworkProxyConfig) => Promise<{
    ok: boolean
    tcpOk: boolean
    latencyMs?: number
    status?: number
    error?: string
  }>
  openFolder: () => Promise<string | null>
  openFolderAt: (defaultPath: string) => Promise<string | null>
  showSaveDialog: () => Promise<string | null>
  readdir: (p: string) => Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]>
  readFile: (p: string, encoding?: string) => Promise<{ content: string; encoding: string }>
  writeFile: (p: string, content: string, encoding?: string) => Promise<void>
  exists: (p: string) => Promise<boolean>
  mkdir: (p: string) => Promise<void>
  rename: (oldPath: string, newPath: string) => Promise<void>
  deleteFile: (p: string) => Promise<void>
  stat: (p: string) => Promise<{ mtime: number; size: number; isDirectory: boolean } | null>
  /** main 侧 fs:realpath：解符号链接（含 macOS 的 /tmp → /private/tmp）；路径不存在 / 参数非法时返回 null。 */
  realpath: (p: string) => Promise<string | null>
  listPathMentions: (params: {
    cwd?: string
    query?: string
    limit?: number
  }) => Promise<PathMentionEntry[]>
  previewDocument: (filePath: string) => Promise<DocumentPreviewResult>
  showItemInFolder: (p: string) => Promise<void>
  openPath: (p: string) => Promise<void>
  openExternal: (url: string) => Promise<void>
  ptyCreate: (id: string, cwd: string, shell?: string) => Promise<void>
  ptyCreateRemote: (
    id: string,
    params: { poolKey: string; remotePath: string; anchorPath?: string; cols?: number; rows?: number }
  ) => Promise<void>
  remoteProjectAdd: (input: {
    host: string
    port?: number
    user?: string
    remotePath: string
    hops?: import('@shared/remoteProject').RemoteJumpHop[]
  }) => Promise<{ anchorPath: string; created: boolean }>
  remoteConnect: (
    binding: import('@shared/remoteProject').RemoteProjectBinding,
    options?: import('@shared/remoteProject').RemoteConnectOptions
  ) => Promise<import('@shared/remoteProject').RemoteConnectResult>
  /** 交互式认证：答案交回主进程（错配一律返回 stale） */
  remoteAuthAnswer: (
    answer: import('@shared/remoteProject').RemoteAuthAnswer
  ) => Promise<import('@shared/remoteProject').RemoteAuthAnswerResult>
  /** 取消交互式认证（不自动重试） */
  remoteAuthCancel: (sessionId: string) => Promise<boolean>
  /** 面板重开时恢复挂起态（按 poolKey） */
  remoteAuthSnapshot: (
    poolKey: string
  ) => Promise<import('@shared/remoteProject').RemoteAuthSnapshot>
  /** 订阅交互式认证事件（永不含答案）；返回取消订阅函数 */
  remoteAuthEvent: (
    cb: (event: import('@shared/remoteProject').RemoteAuthEvent) => void
  ) => () => void
  remoteDisconnect: (poolKey: string) => Promise<boolean>
  remoteStatus: (
    poolKey: string,
    binding?: import('@shared/remoteProject').RemoteProjectBinding
  ) => Promise<import('@shared/remoteProject').RemoteConnectionStatus>
  remoteList: () => Promise<import('@shared/remoteProject').RemoteConnectionStatus[]>
  remoteResolveAnchor: (
    anchorPath: string
  ) => Promise<import('@shared/remoteProject').RemoteProjectBinding | null>
  remotePing: (poolKey: string) => Promise<boolean>
  remoteConnectionClosed: (
    cb: (event: { poolKey: string; expected: boolean; reason: string }) => void
  ) => () => void
  remoteReaddir: (
    poolKey: string,
    remotePath: string
  ) => Promise<import('@shared/remoteProject').RemoteDirEntry[]>
  remoteStat: (
    poolKey: string,
    remotePath: string
  ) => Promise<import('@shared/remoteProject').RemoteStat | null>
  remoteReadFile: (
    poolKey: string,
    remotePath: string
  ) => Promise<import('@shared/remoteProject').RemoteFileContent>
  remoteWriteFile: (
    poolKey: string,
    remotePath: string,
    content: string,
    revision: string
  ) => Promise<import('@shared/remoteProject').RemoteWriteResult>
  remoteCreateFile: (
    poolKey: string,
    remotePath: string
  ) => Promise<import('@shared/remoteProject').RemoteWriteResult>
  remoteMkdir: (poolKey: string, remotePath: string) => Promise<boolean>
  remoteUnlink: (poolKey: string, remotePath: string) => Promise<boolean>
  remoteRename: (poolKey: string, oldRemotePath: string, newRemotePath: string) => Promise<boolean>
  ptyWrite: (id: string, data: string) => void
  ptyResize: (id: string, cols: number, rows: number) => Promise<void>
  ptyClose: (id: string) => Promise<void>
  onPtyData: (id: string, cb: (data: string) => void) => () => void
  onPtyExit: (id: string, cb: (code: number) => void) => () => void
  gitStatus: (cwd: string) => Promise<GitStatus | null>
  gitLog: (cwd: string) => Promise<GitCommit[]>
  gitDiff: (cwd: string, file?: string) => Promise<string>
  gitDiffStaged: (cwd: string, file?: string) => Promise<string>
  gitStage: (cwd: string, file: string) => Promise<void>
  gitStageAll: (cwd: string) => Promise<void>
  gitUnstage: (cwd: string, file: string) => Promise<void>
  gitCommit: (cwd: string, message: string) => Promise<void>
  gitPull: (cwd: string) => Promise<unknown>
  gitPush: (cwd: string) => Promise<unknown>
  gitFetch: (cwd: string) => Promise<void>
  gitBranches: (cwd: string) => Promise<{ current: string; all: string[] }>
  gitCheckout: (cwd: string, branch: string) => Promise<void>
  gitCreateBranch: (cwd: string, name: string) => Promise<void>
  gitStashPush: (cwd: string, message: string) => Promise<void>
  gitStashPop: (cwd: string) => Promise<void>
  gitCheckoutDiscard: (cwd: string) => Promise<void>
  gitShowFile: (cwd: string, ref: string, file: string) => Promise<string>
  gitUnstageAll: (cwd: string) => Promise<boolean>
  gitDiscardFiles: (cwd: string, paths: string[]) => Promise<boolean>
  gitResolveConflict: (
    cwd: string,
    filePath: string,
    choice: import('@shared/git').GitConflictChoice | { content: string }
  ) => Promise<boolean>
  gitCommitAmend: (cwd: string, message: string) => Promise<boolean>
  gitUndoLastCommit: (cwd: string) => Promise<boolean>
  gitPullRebase: (cwd: string) => Promise<unknown>
  gitPushSetUpstream: (cwd: string, branch?: string) => Promise<unknown>
  gitDeleteBranch: (cwd: string, name: string, force?: boolean) => Promise<boolean>
  gitRenameBranch: (cwd: string, oldName: string, newName: string) => Promise<boolean>
  gitMergeBranch: (cwd: string, name: string) => Promise<unknown>
  gitMergeAbort: (cwd: string) => Promise<boolean>
  gitRebaseContinue: (cwd: string) => Promise<unknown>
  gitRebaseAbort: (cwd: string) => Promise<boolean>
  gitCherryPick: (cwd: string, hash: string) => Promise<unknown>
  gitRevertCommit: (cwd: string, hash: string) => Promise<unknown>
  gitCreateBranchAt: (cwd: string, name: string, startPoint: string) => Promise<boolean>
  gitStashList: (cwd: string) => Promise<import('@shared/git').GitStashEntry[]>
  gitStashSave: (cwd: string, message: string, includeUntracked?: boolean) => Promise<boolean>
  gitStashApply: (cwd: string, index: number) => Promise<boolean>
  gitStashPopIndex: (cwd: string, index: number) => Promise<boolean>
  gitStashDrop: (cwd: string, index: number) => Promise<boolean>
  gitLogGraph: (cwd: string, query?: import('@shared/git').GitGraphQuery) => Promise<import('@shared/git').GitGraphCommit[]>
  gitCommitFiles: (cwd: string, hash: string) => Promise<import('@shared/git').GitCommitFile[]>
  searchStart: (id: string, opts: import('@shared/search').SearchOptions) => void
  searchCancel: (id: string) => void
  searchReplace: (req: import('@shared/search').SearchReplaceRequest) => Promise<import('@shared/search').SearchReplaceResult>
  searchFiles: (opts: import('@shared/search').SearchFilesOptions) => Promise<import('@shared/search').SearchFilesResult>
  onSearchResults: (cb: (id: string, matches: import('@shared/search').SearchMatch[]) => void) => () => void
  onSearchComplete: (
    cb: (
      id: string,
      filesProcessed: number,
      totalMatches: number,
      meta?: { truncated?: boolean; engine?: 'rg' | 'node' }
    ) => void
  ) => () => void
  onSearchError: (cb: (id: string, message: string) => void) => () => void
  getVersion: () => Promise<string>
  getHotRuntimeInfo: () => Promise<import('@shared/hotUpdate').HotRuntimeInfo>
  getUpdaterInfo: () => Promise<{
    version: string
    shellVersion: string
    isHotUpdated: boolean
    runtimeHash: string
    channel: 'dev' | 'release'
    isPackaged: boolean
    autoUpdateEnabled: boolean
    hasPendingUpdate: boolean
    downloadedVersion: string | null
    pendingMode: import('@shared/hotUpdate').UpdaterMode | null
    pendingDownloadBytes: number | null
    busy: boolean
  }>
  getPath: (name: string) => Promise<string>
  isDefaultBrowser: () => Promise<boolean>
  setAsDefaultBrowser: () => Promise<{ ok: boolean; isDefault: boolean }>
  setBadgeCount: (count: number) => void
  onOpenExternalUrl: (cb: (url: string) => void) => () => void
  onReloadBrowser: (cb: () => void) => () => void
  onBrowserAction: (cb: (payload: { action: string; index?: number }) => void) => () => void
  onWebviewNewWindow: (cb: (url: string) => void) => () => void
  checkForUpdates: () => Promise<void>
  applyUpdate: () => Promise<void>
  setAutoUpdate: (enabled: boolean) => Promise<void>
  onUpdaterEvent: (cb: (event: UpdaterEvent) => void) => () => void

  // Plugins
  pluginSetSharedKeys: (moduleName: string, keys: string[]) => Promise<void>
  pluginList: () => Promise<{
    manifest: import('@shared/plugins').PluginManifest
    enabled: boolean
    source?: import('@shared/plugins').PluginInstallSourceInfo
    versionCount: number
    themes?: import('@shared/plugins').LoadedPluginTheme[]
  }[]>
  pluginEnable: (id: string) => Promise<void>
  pluginDisable: (id: string) => Promise<void>
  pluginInstall: (srcDir: string) => Promise<PluginInstallResult>
  pluginInstallGit: (gitUrl: string, subPath: string, branch?: string) => Promise<PluginInstallResult>
  pluginUninstall: (id: string) => Promise<PluginInstallResult>
  pluginPluginsDir: () => Promise<string>
  pluginVersions: (pluginId: string) => Promise<import('@shared/plugins').PluginVersionEntry[]>
  pluginSwitchVersion: (pluginId: string, versionKey: string) => Promise<{ success: boolean; error?: string; pluginId?: string; version?: string }>
  pluginDeleteVersion: (pluginId: string, versionKey: string) => Promise<{ success: boolean; error?: string }>
  pluginReload: (pluginId: string) => Promise<import('@shared/plugins').PluginReloadResult>
  pluginMarketList: (options?: { forceRefresh?: boolean; query?: string; tag?: string }) => Promise<import('@shared/plugins').PluginMarketListResult>
  pluginMarketSourcesGet: () => Promise<import('@shared/plugins').PluginMarketSource[]>
  pluginMarketSourcesSave: (sources: import('@shared/plugins').PluginMarketSource[]) => Promise<import('@shared/plugins').PluginMarketSource[]>
  pluginMarketSourcesReset: () => Promise<import('@shared/plugins').PluginMarketSource[]>
  pluginMarketInstall: (target: string | import('@shared/plugins').PluginMarketEntry) => Promise<PluginInstallResult>
  onPluginChanged: (cb: (payload?: import('@shared/plugins').PluginChangedPayload) => void) => () => void
  pluginInvoke: (pluginId: string, channel: string, ...args: unknown[]) => Promise<unknown>
  pluginSend: (pluginId: string, channel: string, ...args: unknown[]) => void
  pluginOn: (pluginId: string, channel: string, cb: (...args: unknown[]) => void) => () => void

  // ACP (Agent Client Protocol) — see src/shared/acp.ts
  acpGetConfig: () => Promise<import('@shared/acp').AcpConfig>
  acpSetConfig: (patch: Partial<import('@shared/acp').AcpConfig>) => Promise<import('@shared/acp').AcpConfig>
  acpRestoreDefaultAgents: () => Promise<import('@shared/acp').AcpConfig>
  acpGetState: () => Promise<import('@shared/acp').AcpStateSnapshot>
  acpGetAgents: () => Promise<import('@shared/acp').AcpAgentRuntimeInfo[]>
  acpGetRegistry: () => Promise<import('@shared/acp').AcpRegistryAgent[]>
  acpCreateSession: (agentId: string, cwd?: string) => Promise<import('@shared/acp').AcpSessionDetail>
  acpLoadSession: (agentId: string, sessionId: string, cwd?: string) => Promise<import('@shared/acp').AcpSessionDetail>
  acpResumeSession: (agentId: string, sessionId: string, cwd?: string) => Promise<import('@shared/acp').AcpSessionDetail>
  acpCloseSession: (sessionId: string) => Promise<void>
  acpDisconnectAgent: (agentId: string) => Promise<void>
  acpSendPrompt: (sessionId: string, blocks: import('@shared/acp').AcpPromptBlock[]) => Promise<{ stopReason: string }>
  acpCancelPrompt: (sessionId: string) => Promise<void>
  acpSubmitInput: (
    sessionId: string,
    blocks: import('@shared/acp').AcpPromptBlock[],
    mode?: import('@shared/acp').AcpInputMode,
    inputId?: string
  ) => Promise<import('@shared/acp').AcpSubmitInputResult>
  acpWithdrawInputs: (sessionId: string) => Promise<{ withdrawn: string[] }>
  acpRemoveQueuedInput: (sessionId: string, inputId: string) => Promise<import('@shared/acp').AcpQueueActionResult>
  acpUpdateQueuedInput: (
    sessionId: string,
    inputId: string,
    text: string
  ) => Promise<import('@shared/acp').AcpQueueActionResult>
  acpReorderQueuedInputs: (
    sessionId: string,
    orderedInputIds: string[]
  ) => Promise<import('@shared/acp').AcpQueueActionResult>
  acpPromoteQueuedInput: (sessionId: string, inputId: string) => Promise<import('@shared/acp').AcpQueueActionResult>
  acpSetQueuedInputEditing: (
    sessionId: string,
    inputId: string,
    editing: boolean
  ) => Promise<import('@shared/acp').AcpQueueActionResult>
  acpSetConfigOption: (sessionId: string, configId: string, value: string | boolean) => Promise<import('@shared/acp').SessionConfigOption[]>
  acpSetMode: (sessionId: string, modeId: string) => Promise<void>
  acpSetModel: (sessionId: string, modelId: string) => Promise<void>
  acpListSessions: (agentId: string, cwd?: string) => Promise<import('@shared/acp').AcpRemoteSession[]>
  acpListHistory: () => Promise<import('@shared/acp').AcpHistoryEntry[]>
  acpForgetSession: (agentId: string, sessionId: string) => Promise<void>
  acpArchiveSession: (agentId: string, sessionId: string, archived: boolean) => Promise<import('@shared/acp').AcpHistoryEntry | undefined>
  acpRenameSession: (agentId: string, sessionId: string, title: string) => Promise<import('@shared/acp').AcpHistoryEntry | undefined>
  acpAuthenticate: (agentId: string, methodId: string) => Promise<import('@shared/acp').AcpAuthMethod[]>
  acpRespondPermission: (requestId: string, optionId: string | null) => Promise<void>
  acpGetHarnessConfig: () => Promise<import('@shared/harness').HarnessConfigSnapshot>
  acpSetHarnessConfig: (
    config: import('@shared/harness').HarnessConfig
  ) => Promise<import('@shared/harness').HarnessConfigSnapshot>
  acpDiscoverHarnessModels: (params: {
    apiBase: string
    apiKey?: string
  }) => Promise<import('@shared/harnessModels').HarnessModelDiscoveryResult>
  acpTestHarnessEndpoint: (
    payload: import('@shared/mcpProbe').HarnessEndpointTestPayload
  ) => Promise<import('@shared/mcpProbe').HarnessEndpointTestResult>
  acpProbeMcpServer: (
    payload: import('@shared/mcpProbe').McpServerProbePayload
  ) => Promise<import('@shared/mcpProbe').McpServerProbeResult>
  acpProbeAgent: (
    payload: import('@shared/acp').AgentProbePayload
  ) => Promise<import('@shared/acp').AgentProbeResult>
  acpGetTraffic: () => Promise<import('@shared/acp').AcpTrafficEntry[]>
  acpGetPermissions: () => Promise<import('@shared/acp').AcpPermissionRequest[]>
  acpSaveChatItems: (params: {
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    items: import('@shared/acp').AcpPersistedChatItem[]
    usage?: import('@shared/acp').AcpUsageState
    metrics?: import('@shared/acp').AcpSessionMetrics
    preserveHeadCount?: number
  }) => Promise<void>
  acpLoadChatItems: (sessionId: string) => Promise<{
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    updatedAt: number
    items: import('@shared/acp').AcpPersistedChatItem[]
    usage?: import('@shared/acp').AcpUsageState
    metrics?: import('@shared/acp').AcpSessionMetrics
  } | null>
  /** 只读本地聊天快照的尾部窗口 / 区间，并回传整份快照的完整性度量 */
  acpLoadChatItemsWindow: (
    sessionId: string,
    options?: { tail?: number; from?: number; to?: number }
  ) => Promise<{
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    cwd?: string
    updatedAt: number
    items: import('@shared/acp').AcpPersistedChatItem[]
    usage?: import('@shared/acp').AcpUsageState
    metrics?: import('@shared/acp').AcpSessionMetrics
    total: number
    from: number
    completeness: import('@shared/chatCompleteness').ChatCompleteness
  } | null>
  acpDeleteChatItems: (sessionId: string) => Promise<void>
  acpSearchChats: (query: string) => Promise<import('@shared/acp').AcpChatSearchResult[]>
  acpGetTokenStats: () => Promise<import('@shared/acp').AcpTokenStatsSummary>
  acpClearTokenStats: () => Promise<void>
  acpUsageDashboard: (
    query?: import('@shared/usage').UsageDashboardQuery
  ) => Promise<import('@shared/usage').UsageDashboardSummary>
  acpUsageClear: () => Promise<void>
  acpReadProjectAgents: (projectPath: string) => Promise<{ agents?: unknown[]; mcpServers?: unknown[] } | null>
  acpAgentMonitorList: () => Promise<import('@shared/acp').AgentMonitorEntry[]>
  acpAgentRetryNow: (sessionId: string) => Promise<import('@shared/acp').AgentRetryNowResult>
  onAcpAgentMonitor: (cb: (entries: import('@shared/acp').AgentMonitorEntry[]) => void) => () => void
  onAcpEvent: (cb: (event: import('@shared/acp').AcpEvent) => void) => () => void
  /** 左栏会话未读数字角标：快照拉取 / 单个清零 / 按 cwd（或全部）清零 / 主进程广播订阅 */
  acpGetUnread: () => Promise<import('@shared/acp').AcpUnreadSnapshot>
  acpMarkRead: (sessionId: string) => Promise<import('@shared/acp').AcpUnreadSnapshot>
  acpMarkAllRead: (cwd?: string) => Promise<import('@shared/acp').AcpUnreadSnapshot>
  onAcpUnread: (cb: (snapshot: import('@shared/acp').AcpUnreadSnapshot) => void) => () => void

  // Userscripts（油猴脚本）— see src/shared/userscripts.ts
  userscriptsList: () => Promise<import('@shared/userscripts').UserScriptSummary[]>
  userscriptsDetail: (id: string) => Promise<import('@shared/userscripts').UserScriptDetail | null>
  userscriptsInstall: (source: string) => Promise<import('@shared/userscripts').UserScriptSummary>
  userscriptsInstallFromFile: () => Promise<import('@shared/userscripts').UserScriptSummary[]>
  userscriptsSave: (id: string, source: string) => Promise<import('@shared/userscripts').UserScriptSummary>
  userscriptsRemove: (id: string) => Promise<void>
  userscriptsSetEnabled: (id: string, enabled: boolean) => Promise<import('@shared/userscripts').UserScriptSummary>
  userscriptsOpenDir: () => Promise<void>
  userscriptsRescan: () => Promise<import('@shared/userscripts').UserScriptSummary[]>
  userscriptsRefreshCache: (id: string) => Promise<import('@shared/userscripts').UserScriptSummary>
  userscriptsBackup: (id?: string) => Promise<import('@shared/userscripts').UserScriptBackupEntry[]>
  userscriptsListBackups: (id?: string) => Promise<import('@shared/userscripts').UserScriptBackupEntry[]>
  userscriptsRestoreBackup: (backupId: string) => Promise<import('@shared/userscripts').UserScriptSummary>
  userscriptsDeleteBackup: (backupId: string) => Promise<void>
  userscriptsBackupDetail: (backupId: string) => Promise<{ backup: import('@shared/userscripts').UserScriptBackupEntry; source: string } | null>

  // Remote Control（手机远程控制 / QQ / 飞书 / 微信 Claw / Web 控制台）
  remoteGetState: () => Promise<import('@shared/remote').RemoteStateSnapshot>
  remoteSetConfig: (patch: Partial<import('@shared/remote').RemoteConfig>) => Promise<import('@shared/remote').RemoteStateSnapshot>
  remoteQqLogin: () => Promise<import('@shared/remote').QqBotStatusView>
  remoteQqLogout: () => Promise<import('@shared/remote').QqBotStatusView>
  remoteFeishuSave: (input: import('@shared/remote').FeishuBotConfigInput) => Promise<import('@shared/remote').FeishuBotStatusView>
  remoteFeishuStart: () => Promise<import('@shared/remote').FeishuBotStatusView>
  remoteFeishuStop: () => Promise<import('@shared/remote').FeishuBotStatusView>
  remoteFeishuClear: () => Promise<import('@shared/remote').FeishuBotStatusView>
  remoteFeishuOAuthQrStart: (input?: import('@shared/remote').FeishuOAuthQrInput) => Promise<import('@shared/remote').FeishuOAuthQrStartResult>
  remoteFeishuOAuthQrCancel: () => Promise<void>
  remoteWechatQrLogin: (opts?: { baseUrl?: string; botType?: string }) => Promise<import('@shared/remote').WechatClawStatusView>
  remoteWechatSave: (input: import('@shared/remote').WechatClawCredsInput) => Promise<import('@shared/remote').WechatClawStatusView>
  remoteWechatStart: () => Promise<import('@shared/remote').WechatClawStatusView>
  remoteWechatStop: () => Promise<import('@shared/remote').WechatClawStatusView>
  remoteWechatLogout: () => Promise<import('@shared/remote').WechatClawStatusView>
  remoteTelegramSave: (input: import('@shared/remote').TelegramBotConfigInput) => Promise<import('@shared/remote').TelegramBotStatusView>
  remoteTelegramQrPair: (token?: string) => Promise<import('@shared/remote').TelegramBotStatusView>
  remoteTelegramStart: () => Promise<import('@shared/remote').TelegramBotStatusView>
  remoteTelegramStop: () => Promise<import('@shared/remote').TelegramBotStatusView>
  remoteTelegramLogout: () => Promise<import('@shared/remote').TelegramBotStatusView>
  remoteEnsureSession: () => Promise<string>
  remoteNewSession: () => Promise<string>
  remoteSwitchSession: (sessionId: string) => Promise<string>
  remoteArchiveSession: (sessionId: string, archived: boolean) => Promise<string>
  remoteDeleteSession: (sessionId: string) => Promise<string>
  remoteWebStart: () => Promise<import('@shared/remote').WebTunnelStatusView>
  remoteWebStop: () => Promise<import('@shared/remote').WebTunnelStatusView>
  remoteWebRotateToken: () => Promise<import('@shared/remote').WebTunnelStatusView>
  onRemoteEvent: (cb: (event: import('@shared/remote').RemoteEvent) => void) => () => void

  // Mir Assistant Control Bridge
  onAssistantCommand: (cb: (req: import('@shared/assistant').AssistantCommandRequest) => void) => () => void
  sendAssistantResult: (result: import('@shared/assistant').AssistantCommandResult) => Promise<void>
  assistantTabRegister: (target: {
    no?: number | null
    webContentsId: number
    tabId?: string
    projectId?: string
    /** 标签归属（硬隔离）：assistant = Mirai 经 mir_open_web 自建；缺省按 user 处理 */
    origin?: 'assistant' | 'user'
    attach?: boolean
  }) => Promise<{
    no: number | null
    ok: boolean
    error?: 'invalid-no' | 'invalid-webcontents-id' | 'webcontents-unavailable' | 'not-webview'
    message?: string
    attached?: boolean
    attachError?: string
  }>
  assistantTabUnregister: (no: number) => Promise<{ ok: boolean }>
  assistantMemoryGet: () => Promise<{
    path: string
    content: string
    count: number
    stats?: import('@shared/memoryDoc').MemoryDocStats
  }>
  assistantMemorySave: (content: string) => Promise<{ path: string; content: string; count: number }>
  assistantMemoryOpenFile: () => Promise<string>
  assistantProjectMemoryGet: (path: string) => Promise<{
    path: string
    content: string
    count: number
    stats?: import('@shared/memoryDoc').MemoryDocStats
  }>
  assistantProjectMemorySave: (
    path: string,
    content: string
  ) => Promise<{ path: string; content: string; count: number }>
  assistantProjectMemoryOpenFile: (path: string) => Promise<string>
  // 跨会话长期知识库（索引 / 归档 CRUD / 条目级操作）
  assistantMemoryLibraryIndex: () => Promise<import('@shared/memoryDoc').MemoryLibraryIndex>
  assistantMemoryArchiveRead: (slug: string) => Promise<import('@shared/memoryDoc').MemoryArchiveDoc>
  assistantMemoryArchiveWrite: (
    slug: string,
    content: string,
    revision?: string
  ) => Promise<import('@shared/memoryDoc').MemoryDocWriteResult>
  assistantMemoryArchiveDelete: (
    slug: string
  ) => Promise<{ ok: boolean; slug: string; path: string }>
  assistantMemoryEntryApply: (
    req: import('@shared/memoryDoc').MemoryEntryApplyRequest
  ) => Promise<import('@shared/memoryDoc').MemoryDocWriteResult>
  assistantMemoryReveal: (req: {
    scope: import('@shared/memoryDoc').MemoryLibraryScope
    slug?: string
    projectKey?: string
  }) => Promise<{ ok: boolean; path: string }>
  assistantTasksList: () => Promise<import('@shared/assistantTasks').AssistantTasksSnapshot>
  assistantTasksHistory: (opts?: {
    query?: string
    limit?: number
    offset?: number
  }) => Promise<{
    total: number
    hasMore: boolean
    tasks: import('@shared/assistantTasks').AssistantTaskView[]
  }>
  assistantTaskAction: (
    taskId: string,
    action: import('@shared/assistantTasks').AssistantTaskUiAction,
    opts?: import('@shared/assistantTasks').AssistantTaskUiActionOptions
  ) => Promise<import('@shared/assistantTasks').AssistantTasksSnapshot>
  onAssistantTasksUpdated: (
    cb: (snap: import('@shared/assistantTasks').AssistantTasksSnapshot) => void
  ) => () => void
  onAssistantToast: (cb: (payload: { text: string; level: string }) => void) => () => void

  // Schedules & Webhooks
  scheduleList: () => Promise<import('./src/stores/schedules').ScheduleJob[]>
  scheduleCreate: (
    input: import('./src/stores/schedules').ScheduleCreateInput
  ) => Promise<import('./src/stores/schedules').ScheduleJob>
  scheduleUpdate: (
    id: string,
    patch: import('./src/stores/schedules').ScheduleUpdateInput
  ) => Promise<import('./src/stores/schedules').ScheduleJob>
  scheduleDelete: (id: string) => Promise<{ ok: boolean }>
  scheduleTrigger: (
    id: string,
    payload?: unknown
  ) => Promise<{ ok: boolean; run?: import('./src/stores/schedules').ScheduleRunRecord }>
  scheduleWebhookInfo: () => Promise<import('./src/stores/schedules').ScheduleWebhookInfo>
  onSchedulesUpdated: (cb: () => void) => () => void

  // Browser Downloads
  browserDownloadList: () => Promise<import('@shared/browserDownloads').BrowserDownloadItem[]>
  browserDownloadPause: (id: string) => Promise<boolean>
  browserDownloadResume: (id: string) => Promise<boolean>
  browserDownloadCancel: (id: string) => Promise<boolean>
  browserDownloadRetry: (id: string) => Promise<boolean>
  browserDownloadOpen: (id: string) => Promise<boolean>
  browserDownloadShowInFolder: (id: string) => Promise<boolean>
  browserDownloadRemove: (id: string) => Promise<boolean>
  browserDownloadClearCompleted: () => Promise<boolean>
  browserDownloadOpenFolder: () => Promise<boolean>
  onBrowserDownloadEvent: (
    cb: (event: import('@shared/browserDownloads').BrowserDownloadEvent) => void
  ) => () => void

  // 进程与存储管理器（只读）
  resourcesSnapshot: () => Promise<import('@shared/resources').ResourcesSnapshot>
  resourcesSubscribe: () => Promise<{ ok: boolean }>
  resourcesUnsubscribe: () => Promise<{ ok: boolean }>
  resourcesPushTabLabels: (
    labels: Record<string, import('@shared/resources').TabLabelEntry>
  ) => Promise<{ ok: boolean }>
  resourcesStorageScan: (force?: boolean) => Promise<import('@shared/resources').StorageScanResult>
  resourcesCacheTargets: () => Promise<import('@shared/resources').CacheCleanTargetsResult>
  resourcesCacheClean: (ids: string[]) => Promise<import('@shared/resources').CacheCleanResult>
  onResourcesEvent: (
    cb: (snapshot: import('@shared/resources').ResourcesSnapshot) => void
  ) => () => void
  onResourcesStorageProgress: (
    cb: (progress: import('@shared/resources').StorageProgress) => void
  ) => () => void
}

interface PathMentionEntry {
  name: string
  insertPath: string
  hint: string
  kind: 'directory' | 'file'
}

// Single declaration lives in @shared/docPreview (main + preload + renderer).
type DocumentPreviewResult = import('@shared/docPreview').DocumentPreviewResult

interface PluginManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  kind?: import('@shared/plugins').PluginKind
  main?: string
  mainMain?: string
  engines?: { mir?: string }
  themes?: import('@shared/plugins').PluginThemeContribution[]
  mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string>; enabled?: boolean }>
  skills?: string[]
  rules?: string[]
}

interface PluginInstallResult {
  success: boolean
  error?: string
  pluginId?: string
}

type GitRepoState = import('@shared/git').GitRepoState
type GitStatus = import('@shared/git').GitStatus
type GitCommit = import('@shared/git').GitCommit
type GitStashEntry = import('@shared/git').GitStashEntry
type GitGraphCommit = import('@shared/git').GitGraphCommit
type GitGraphQuery = import('@shared/git').GitGraphQuery
type GitCommitFile = import('@shared/git').GitCommitFile
type GitConflictChoice = import('@shared/git').GitConflictChoice

type SearchMatch = import('@shared/search').SearchMatch

type UpdaterStatus = 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'extracting' | 'ready' | 'error'

interface UpdaterEvent {
  status: UpdaterStatus
  version?: string
  progress?: number
  message?: string
  manual?: boolean
  mode?: import('@shared/hotUpdate').UpdaterMode
  downloadBytes?: number
}

declare interface Window {
  electronAPI: ElectronAPI
}
