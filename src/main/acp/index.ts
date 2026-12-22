/**
 * ACP 主进程入口：IPC 注册 + 事件广播 + 退出时清理。
 *
 * 由 src/main/ipc.ts 在 setupIpcHandlers() 末尾调用 registerAcpIpc()，
 * 由 src/main/index.ts 在 app.on('before-quit') 调用 shutdownAcp()。
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AcpAgentRuntimeInfo,
  AcpAuthMethod,
  AcpChatSearchResult,
  AcpConfig,
  AcpEvent,
  AcpHistoryEntry,
  AcpInputMode,
  AcpPermissionRequest,
  AcpPersistedChatItem,
  AcpPromptBlock,
  AcpPromptMeta,
  AcpQueueActionResult,
  AcpRegistryAgent,
  AcpRemoteSession,
  AcpSessionDetail,
  AcpSessionMetrics,
  AcpStateSnapshot,
  AcpStepMetrics,
  AcpSubmitInputResult,
  AcpTokenStatsSummary,
  AcpTrafficEntry,
  AcpUnreadSnapshot,
  AcpUsageMeta,
  AcpUsageState,
  AgentMonitorEntry,
  AgentProbePayload,
  AgentProbeResult,
  AgentRetryNowResult,
  SessionConfigOption
} from '../../shared/acp'
import { shouldClearUnreadOnSessionRemoved, unreadTurnFromEvent } from '../../shared/acpUnread'
import type { UsageDashboardQuery, UsageDashboardSummary, UsageDimension } from '../../shared/usage'
import type { HarnessConfigSnapshot } from '../../shared/harness'
import type { HarnessModelDiscoveryResult } from '../../shared/harnessModels'
import { discoverHarnessModels } from '../../shared/harnessModels'
import type {
  HarnessEndpointTestPayload,
  HarnessEndpointTestResult,
  McpServerProbePayload,
  McpServerProbeResult
} from '../../shared/mcpProbe'
import { testHarnessEndpoint } from './harnessProbe'
import { probeMcpServer } from './mcpProbe'
import { probeAgentCommand } from './agentProbe'
import {
  deleteChatItems,
  loadChatItems,
  loadChatItemsWindow,
  saveChatItems,
  searchChatItems,
  setChatStoreHooks
} from './chatStore'
import {
  closeTranscriptIndex,
  initTranscriptIndex,
  notifyTranscriptChanged,
  notifyTranscriptDeleted,
  scheduleTranscriptBackfill
} from './transcriptIndex'
import { clearTokenStats, flushTokenStats, getTokenStatsSummary } from './tokenStats'
import {
  clearUsageLedger,
  disposeUsageLedger,
  flushUsageLedger,
  getUsageDashboard,
  initUsageLedger,
  setUsageLabelResolvers,
  setUsageSessionMetaResolver,
  setUsageTaskResolver
} from './usageLedger'
import { getAcpConfig, restoreDefaultAgents, setAcpConfig } from './config'
import { readHarnessConfig, saveHarnessConfig } from './harnessConfig'
import { getTraffic } from './connection'
import { addAcpEventListener, setAcpEventSink } from './events'
import {
  addUnreadListener,
  bumpUnread,
  flushUnread,
  forgetUnreadSession,
  getUnreadSnapshot,
  markAllRead,
  markRead,
  setUnreadHistoryReader,
  setUnreadMetaResolver
} from './unread'
import { getTaskGoalLabel, resolveUsageTaskBySession } from '../assistant/taskCoordinator'
import { getPendingPermissions, respondPermission as settlePermission } from './handlers/permission'
import { getRegistry } from './registry'
import {
  addAgentMonitorListener,
  authenticate,
  cancelPrompt,
  closeSession,
  createSession,
  disconnectAgent,
  forgetSession,
  archiveSession,
  renameSession,
  getAgentMonitorSnapshot,
  getAgents,
  getHistory,
  getSessionDetail,
  getState,
  listSessions,
  loadSession,
  resumeSession,
  retrySessionNow,
  sendPrompt,
  submitInput,
  withdrawInputs,
  removeQueuedInput,
  updateQueuedInput,
  reorderQueuedInputs,
  promoteQueuedInput,
  refreshHarnessSessionConfig,
  setQueuedInputEditing,
  setConfigOption,
  setMode,
  setModel,
  shutdownAcpState
} from './sessionManager'

// 存量 acp-chats 旧格式（.json → .jsonl）后台迁移入口：由 src/main/index.ts 在窗口创建完成后调用
// （内部自带 20s 延迟 + 单飞 + 节流，避开首屏恢复）。这里只是转出去，不改变 ACP 的任何行为。
export { startChatStoreMigration } from './chatStore'
export { getTranscriptIndexStatus } from './transcriptIndex'

let registered = false
let disposeMonitorListener: (() => void) | null = null
let disposeUnreadListener: (() => void) | null = null
let disposeUnreadEventBridge: (() => void) | null = null

/** 把事件推给所有窗口；窗口销毁 / 关闭中直接跳过 */
function broadcast(event: AcpEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (contents.isDestroyed()) continue
    contents.send('acp:event', event)
  }
}

function broadcastAgentMonitor(snapshot: AgentMonitorEntry[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (contents.isDestroyed()) continue
    contents.send('acp:agent-monitor', snapshot)
  }
}

/** 未读快照同样用「遍历所有窗口」广播，多窗口天然一致 */
function broadcastUnread(snapshot: AcpUnreadSnapshot): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (contents.isDestroyed()) continue
    contents.send('acp:unread', snapshot)
  }
}

/**
 * 未读计数的事件桥：只消费 `prompt-end`（一轮结束）与 `session-removed`（会话没了）。
 * `unreadTurnFromEvent` 对其他事件（尤其是 `session-update`）一律返回 null，
 * 这是「不按 chunk 计未读」这条硬约束的落点。
 */
function handleAcpEventForUnread(event: AcpEvent): void {
  if (event.type === 'session-removed') {
    // 只有「用户真的关掉了这个会话」才清未读；`disconnectAgent` 断开 Agent 时
    // 会一次性丢弃全部内存会话，但历史里的会话还在，未读必须保留。
    if (shouldClearUnreadOnSessionRemoved(event.reason)) forgetUnreadSession(event.sessionId)
    return
  }
  const turn = unreadTurnFromEvent(event)
  if (!turn) return
  // 竞态兜底：会话已从内存里消失（刚被关掉 / Agent 刚断连）后迟到的 prompt-end，
  // 不新建未读记录，避免留下清不掉的幽灵角标。
  bumpUnread(turn, {}, { sessionAlive: Boolean(getSessionDetail(turn.sessionId)) })
}

/** 未读表只存 sessionId，展示要用的 cwd / agentId / role / origin 现查（内存会话 → 历史 → 放弃） */
function resolveUnreadMeta(
  sessionId: string
):
  | { cwd?: string; agentId?: string; role?: AcpHistoryEntry['role']; origin?: AcpHistoryEntry['origin'] }
  | undefined {
  const detail = getSessionDetail(sessionId)
  if (detail) {
    return { cwd: detail.cwd, agentId: detail.agentId, role: detail.role, origin: detail.origin }
  }
  const entry = getHistory().find((item) => item.sessionId === sessionId)
  if (entry) {
    return { cwd: entry.cwd, agentId: entry.agentId, role: entry.role, origin: entry.origin }
  }
  return undefined
}

/**
 * 用量看板：会话元信息解析器（agentId / agentName / modelId / cwd / role / origin）。
 *
 * 与未读表的 `resolveUnreadMeta` 同一套路：内存会话优先，其次历史，都没有返回 undefined
 * （此时记录里 agentId 落 `unknown`，但轮次与耗时仍然计入）。
 * `modelId` 取会话 configOptions 里 category==='model' 的当前值（与 tokenStats 同口径，
 * 见 sessionManager.ts:1347-1350）。
 */
function resolveUsageSessionMeta(sessionId: string) {
  const detail = getSessionDetail(sessionId)
  if (detail) {
    const modelOption = detail.configOptions?.find(
      (o) => o.type === 'select' && o.category === 'model'
    ) as { currentValue?: string } | undefined
    return {
      agentId: detail.agentId,
      agentName: detail.agentName,
      modelId: modelOption?.currentValue || undefined,
      cwd: detail.cwd,
      role: detail.role,
      origin: detail.origin
    }
  }
  const entry = getHistory().find((item) => item.sessionId === sessionId)
  if (entry) {
    return {
      agentId: entry.agentId,
      cwd: entry.cwd,
      role: entry.role,
      origin: entry.origin
    }
  }
  return undefined
}

const USAGE_DIMENSIONS: readonly UsageDimension[] = ['session', 'task', 'agent', 'model']

/**
 * 归一化看板查询入参：只接受白名单字段与数值/枚举值（渲染进程可传任意 JSON）。
 * 非法 / 越界一律落回默认值（绝不抛错 —— 看板是只读视图）。
 */
function sanitizeUsageQuery(raw?: UsageDashboardQuery): UsageDashboardQuery | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: UsageDashboardQuery = {}
  const days = Number(raw.days)
  if (Number.isFinite(days)) out.days = Math.min(365, Math.max(1, Math.floor(days)))
  const topN = Number(raw.topN)
  if (Number.isFinite(topN)) out.topN = Math.min(500, Math.max(1, Math.floor(topN)))
  const focus = raw.focus
  if (focus && typeof focus === 'object') {
    const dimension = String(focus.dimension ?? '')
    const key = String(focus.key ?? '')
    if ((USAGE_DIMENSIONS as readonly string[]).includes(dimension) && key) {
      out.focus = { dimension: dimension as UsageDimension, key: key.slice(0, 200) }
    }
  }
  return out
}

function requireAgentId(params: { agentId?: string } | undefined): string {
  const agentId = params?.agentId
  if (!agentId) throw new Error('缺少 agentId')
  return agentId
}

function requireSessionId(params: { sessionId?: string } | undefined): string {
  const sessionId = params?.sessionId
  if (!sessionId) throw new Error('缺少 sessionId')
  return sessionId
}

export function registerAcpIpc(): void {
  if (registered) return
  registered = true

  setAcpEventSink(broadcast)
  disposeMonitorListener?.()
  disposeMonitorListener = addAgentMonitorListener(broadcastAgentMonitor)
  // 未读表：事件桥（prompt-end / session-removed）+ 广播 + 会话元信息解析器
  setUnreadMetaResolver(resolveUnreadMeta)
  // 启动回填 / 裁剪要用到历史全量（老数据缺 origin 时从这里补）
  setUnreadHistoryReader(getHistory)
  disposeUnreadListener?.()
  disposeUnreadListener = addUnreadListener(broadcastUnread)
  disposeUnreadEventBridge?.()
  disposeUnreadEventBridge = addAcpEventListener(handleAcpEventForUnread)

  // 用量账本：主进程侧独立采集（覆盖渲染进程没打开过的后台会话 / Worker 会话）
  setUsageSessionMetaResolver(resolveUsageSessionMeta)
  setUsageTaskResolver(resolveUsageTaskBySession)
  setUsageLabelResolvers({
    session: (id) => {
      const detail = getSessionDetail(id)
      if (detail?.title) return detail.title
      const entry = getHistory().find((item) => item.sessionId === id)
      return entry?.title
    },
    task: getTaskGoalLabel
  })
  initUsageLedger()

  // 会话记录（acp-chats/*.jsonl）SQLite 全文索引：
  // - 写路径钩子（去抖 + 异步）保持索引与落盘同步；
  // - 后台低优先级回填存量（延后启动 + 按时间预算切片，不阻塞启动）；
  // - 索引不可用 / 损坏 / 禁用（MIR_TRANSCRIPT_INDEX=0）时查询自动回退文件扫描。
  initTranscriptIndex({ chatsDir: join(app.getPath('userData'), 'acp-chats') })
  setChatStoreHooks({
    onSaved: notifyTranscriptChanged,
    onDeleted: notifyTranscriptDeleted
  })
  scheduleTranscriptBackfill()

  /* ---------------------------- 配置 / 状态 ---------------------------- */

  ipcMain.handle('acp:get-config', (): AcpConfig => getAcpConfig())
  ipcMain.handle('acp:set-config', (_event, patch: Partial<AcpConfig>): AcpConfig =>
    setAcpConfig(patch ?? {})
  )
  ipcMain.handle('acp:restore-default-agents', (): AcpConfig => restoreDefaultAgents())
  ipcMain.handle('acp:get-state', (): AcpStateSnapshot => getState())
  ipcMain.handle('acp:get-agents', (): AcpAgentRuntimeInfo[] => getAgents())
  ipcMain.handle('acp:get-registry', (): Promise<AcpRegistryAgent[]> => getRegistry())

  /* ------------------------ 内置 Agent（MIR Harness）配置 ------------------------ */

  ipcMain.handle('acp:get-harness-config', (): HarnessConfigSnapshot => readHarnessConfig())
  ipcMain.handle('acp:set-harness-config', (_event, raw: unknown): HarnessConfigSnapshot => {
    const snapshot = saveHarnessConfig(raw)
    // 保存成功后异步通知运行中的 mir-harness 重读配置并推新 configOptions（不 await，不拖慢保存响应）
    void refreshHarnessSessionConfig()
    return snapshot
  })
  // 设置界面填完接口地址后「从接口拉取模型」：主进程发请求，渲染器只负责合并列表。
  ipcMain.handle(
    'acp:discover-harness-models',
    async (
      _event,
      params: { apiBase?: unknown; apiKey?: unknown } | undefined
    ): Promise<HarnessModelDiscoveryResult> => {
      const apiBase = typeof params?.apiBase === 'string' ? params.apiBase : ''
      const apiKey = typeof params?.apiKey === 'string' && params.apiKey.trim() ? params.apiKey.trim() : undefined
      return discoverHarnessModels({ apiBase, apiKey })
    }
  )

  /* ---------------- Phase 2：接口连通性测试 / MCP 探测（工作流 A） ---------------- */

  ipcMain.handle(
    'acp:test-harness-endpoint',
    async (
      _event,
      payload: HarnessEndpointTestPayload | undefined
    ): Promise<HarnessEndpointTestResult> => {
      try {
        return await testHarnessEndpoint(payload)
      } catch (error) {
        // 兜底：探测层已自行收敛错误，这里只防「连兜底都抛」把 IPC 变成未处理 rejection。
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  ipcMain.handle(
    'acp:probe-mcp-server',
    async (_event, payload: McpServerProbePayload | undefined): Promise<McpServerProbeResult> => {
      try {
        return await probeMcpServer(payload)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  ipcMain.handle(
    'acp:probe-agent',
    (_event, payload: AgentProbePayload | undefined): AgentProbeResult => {
      try {
        return probeAgentCommand(payload)
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  /* ---------------------------- 会话生命周期 ---------------------------- */

  ipcMain.handle(
    'acp:create-session',
    (_event, params: { agentId?: string, cwd?: string } | undefined): Promise<AcpSessionDetail> =>
      createSession(requireAgentId(params), params?.cwd, { origin: 'user' })
  )

  ipcMain.handle(
    'acp:load-session',
    (
      _event,
      params: { agentId?: string, sessionId?: string, cwd?: string } | undefined
    ): Promise<AcpSessionDetail> =>
      loadSession(requireAgentId(params), requireSessionId(params), params?.cwd)
  )

  ipcMain.handle(
    'acp:resume-session',
    (
      _event,
      params: { agentId?: string, sessionId?: string, cwd?: string } | undefined
    ): Promise<AcpSessionDetail> =>
      resumeSession(requireAgentId(params), requireSessionId(params), params?.cwd)
  )

  ipcMain.handle('acp:close-session', (_event, sessionId: string): Promise<void> =>
    closeSession(sessionId)
  )

  ipcMain.handle('acp:disconnect-agent', (_event, agentId: string): Promise<void> =>
    disconnectAgent(agentId)
  )

  /* ------------------------------ 提示词 ------------------------------ */

  ipcMain.handle(
    'acp:send-prompt',
    (
      _event,
      params: { sessionId?: string; blocks?: AcpPromptBlock[]; meta?: AcpPromptMeta } | undefined
    ): Promise<{ stopReason: string }> =>
      sendPrompt(requireSessionId(params), params?.blocks ?? [], {
        source: 'user',
        ...params?.meta
      })
  )

  ipcMain.handle('acp:cancel-prompt', (_event, sessionId: string): Promise<void> =>
    cancelPrompt(sessionId)
  )

  /* ---------------------------- 对话中插话 ---------------------------- */

  // 渲染进程不再判断「忙不忙」：任何时候都能投一条消息进来，由 Agent 自己决定怎么接
  ipcMain.handle(
    'acp:submit-input',
    (
      _event,
      params:
        | { sessionId?: string; blocks?: AcpPromptBlock[]; mode?: AcpInputMode; inputId?: string; meta?: AcpPromptMeta }
        | undefined
    ): Promise<AcpSubmitInputResult> =>
      submitInput(
        requireSessionId(params),
        params?.blocks ?? [],
        params?.mode ?? 'auto',
        params?.inputId,
        {
          source: 'user',
          ...params?.meta
        }
      )
  )

  ipcMain.handle(
    'acp:withdraw-inputs',
    (_event, sessionId: string): Promise<{ withdrawn: string[] }> => withdrawInputs(sessionId)
  )

  ipcMain.handle(
    'acp:remove-queued-input',
    (
      _event,
      params: { sessionId?: string; inputId?: string } | undefined
    ): AcpQueueActionResult => {
      const sessionId = requireSessionId(params)
      const inputId = typeof params?.inputId === 'string' ? params.inputId : ''
      if (!inputId) return { ok: false, reason: 'not_found' }
      return removeQueuedInput(sessionId, inputId)
    }
  )

  ipcMain.handle(
    'acp:update-queued-input',
    (
      _event,
      params: { sessionId?: string; inputId?: string; text?: string } | undefined
    ): AcpQueueActionResult => {
      const sessionId = requireSessionId(params)
      const inputId = typeof params?.inputId === 'string' ? params.inputId : ''
      const text = typeof params?.text === 'string' ? params.text : ''
      if (!inputId) return { ok: false, reason: 'not_found' }
      return updateQueuedInput(sessionId, inputId, text)
    }
  )

  ipcMain.handle(
    'acp:reorder-queued-inputs',
    (
      _event,
      params: { sessionId?: string; orderedInputIds?: string[] } | undefined
    ): AcpQueueActionResult => {
      const sessionId = requireSessionId(params)
      const orderedInputIds = Array.isArray(params?.orderedInputIds)
        ? params.orderedInputIds.filter((id): id is string => typeof id === 'string')
        : []
      return reorderQueuedInputs(sessionId, orderedInputIds)
    }
  )

  ipcMain.handle(
    'acp:promote-queued-input',
    (
      _event,
      params: { sessionId?: string; inputId?: string } | undefined
    ): Promise<AcpQueueActionResult> => {
      const sessionId = requireSessionId(params)
      const inputId = typeof params?.inputId === 'string' ? params.inputId : ''
      if (!inputId) return Promise.resolve({ ok: false, reason: 'not_found' })
      return promoteQueuedInput(sessionId, inputId)
    }
  )

  ipcMain.handle(
    'acp:set-queued-input-editing',
    (
      _event,
      params: { sessionId?: string; inputId?: string; editing?: boolean } | undefined
    ): AcpQueueActionResult => {
      const sessionId = requireSessionId(params)
      const inputId = typeof params?.inputId === 'string' ? params.inputId : ''
      return setQueuedInputEditing(sessionId, inputId, Boolean(params?.editing))
    }
  )

  /* ---------------------------- 会话配置项 ---------------------------- */

  ipcMain.handle(
    'acp:set-config-option',
    (
      _event,
      params: { sessionId?: string, configId?: string, value?: string | boolean } | undefined
    ): Promise<SessionConfigOption[]> => {
      const sessionId = requireSessionId(params)
      const configId = params?.configId
      if (!configId) throw new Error('缺少 configId')
      const value = params?.value
      if (typeof value !== 'string' && typeof value !== 'boolean') throw new Error('缺少 value')
      return setConfigOption(sessionId, configId, value)
    }
  )

  ipcMain.handle(
    'acp:set-mode',
    (_event, params: { sessionId?: string, modeId?: string } | undefined): Promise<void> => {
      const sessionId = requireSessionId(params)
      const modeId = params?.modeId
      if (!modeId) throw new Error('缺少 modeId')
      return setMode(sessionId, modeId)
    }
  )

  ipcMain.handle(
    'acp:set-model',
    (_event, params: { sessionId?: string, modelId?: string } | undefined): Promise<void> => {
      const sessionId = requireSessionId(params)
      const modelId = params?.modelId
      if (!modelId) throw new Error('缺少 modelId')
      return setModel(sessionId, modelId)
    }
  )

  /* ---------------------------- 列表 / 历史 ---------------------------- */

  ipcMain.handle(
    'acp:list-sessions',
    (
      _event,
      params: { agentId?: string, cwd?: string } | undefined
    ): Promise<AcpRemoteSession[]> => listSessions(requireAgentId(params), params?.cwd)
  )

  ipcMain.handle('acp:list-history', (): AcpHistoryEntry[] => getHistory())

  ipcMain.handle(
    'acp:forget-session',
    (_event, params: { agentId?: string, sessionId?: string } | undefined): Promise<void> =>
      forgetSession(requireAgentId(params), requireSessionId(params))
  )

  ipcMain.handle(
    'acp:archive-session',
    (
      _event,
      params: { agentId?: string, sessionId?: string, archived?: boolean } | undefined
    ): AcpHistoryEntry | undefined =>
      archiveSession(requireAgentId(params), requireSessionId(params), params?.archived !== false)
  )

  ipcMain.handle(
    'acp:rename-session',
    (
      _event,
      params: { agentId?: string; sessionId?: string; title?: string } | undefined
    ): AcpHistoryEntry | undefined => {
      const title = typeof params?.title === 'string' ? params.title : ''
      if (!title.trim()) throw new Error('缺少会话标题')
      return renameSession(requireAgentId(params), requireSessionId(params), title)
    }
  )

  /* ------------------------------ 认证 ------------------------------- */

  ipcMain.handle(
    'acp:authenticate',
    (
      _event,
      params: { agentId?: string, methodId?: string } | undefined
    ): Promise<AcpAuthMethod[]> => {
      const agentId = requireAgentId(params)
      const methodId = params?.methodId
      if (!methodId) throw new Error('缺少 methodId')
      return authenticate(agentId, methodId)
    }
  )

  /* ---------------------------- 权限 / 诊断 ---------------------------- */

  ipcMain.handle(
    'acp:respond-permission',
    (_event, params: { requestId?: string, optionId?: string | null } | undefined): void => {
      const requestId = params?.requestId
      if (!requestId) throw new Error('缺少 requestId')
      settlePermission(requestId, params?.optionId ?? null)
    }
  )

  ipcMain.handle('acp:get-permissions', (): AcpPermissionRequest[] => getPendingPermissions())

  ipcMain.handle('acp:get-traffic', (): AcpTrafficEntry[] => getTraffic())

  /* ------------------------- 左栏会话未读数字角标 ------------------------- */

  // 未读表在主进程（后台会话的 prompt-end 渲染器根本收不到），这里只读写快照
  ipcMain.handle('acp:get-unread', (): AcpUnreadSnapshot => getUnreadSnapshot())
  ipcMain.handle('acp:mark-read', (_event, sessionId: string): AcpUnreadSnapshot => {
    if (typeof sessionId === 'string' && sessionId) markRead(sessionId)
    return getUnreadSnapshot()
  })
  ipcMain.handle('acp:mark-all-read', (_event, cwd?: string): AcpUnreadSnapshot => {
    markAllRead(typeof cwd === 'string' && cwd ? cwd : undefined)
    return getUnreadSnapshot()
  })

  /* -------------------------- 聊天消息持久化 -------------------------- */

  ipcMain.handle(
    'acp:save-chat-items',
    (
      _event,
      params: {
        sessionId: string
        agentId: string
        agentName: string
        title?: string
        cwd?: string
        items: AcpPersistedChatItem[]
        usage?: AcpUsageState
        metrics?: AcpSessionMetrics
        preserveHeadCount?: number
      }
    ): void => {
      if (params?.sessionId) saveChatItems(params)
    }
  )

  ipcMain.handle('acp:load-chat-items', (_event, sessionId: string) =>
    sessionId ? loadChatItems(sessionId) : null
  )

  ipcMain.handle(
    'acp:load-chat-items-window',
    (_event, sessionId: string, options?: { tail?: number; from?: number; to?: number }) =>
      sessionId ? loadChatItemsWindow(sessionId, options) : null
  )

  ipcMain.handle('acp:delete-chat-items', (_event, sessionId: string): void => {
    if (sessionId) deleteChatItems(sessionId)
  })

  ipcMain.handle('acp:search-chats', (_event, query: string): Promise<AcpChatSearchResult[]> =>
    typeof query === 'string' ? searchChatItems(query) : Promise.resolve([])
  )

  ipcMain.handle('acp:get-token-stats', (): AcpTokenStatsSummary => getTokenStatsSummary())
  ipcMain.handle('acp:clear-token-stats', (): void => clearTokenStats())

  /* ------------------------- 成本与用量看板 ------------------------- */
  // 只读视图 + 唯一写通道（清空）。入参只有 days/topN/focus（数值与枚举），不做任何路径拼接。
  ipcMain.handle('acp:usage-dashboard', (_event, query?: UsageDashboardQuery): UsageDashboardSummary =>
    getUsageDashboard(sanitizeUsageQuery(query))
  )
  ipcMain.handle('acp:usage-clear', (): void => clearUsageLedger())

  /* ---------------------------- Agent 监控 ---------------------------- */

  ipcMain.handle('acp:agent-monitor-list', (): AgentMonitorEntry[] => getAgentMonitorSnapshot())
  ipcMain.handle(
    'acp:agent-retry-now',
    (_event, sessionId: string): Promise<AgentRetryNowResult> => retrySessionNow(sessionId)
  )

  /* ----------------------- 项目级 .mir/agents.json ----------------------- */

  ipcMain.handle(
    'acp:read-project-agents',
    (_event, projectPath: string): { agents?: unknown[]; mcpServers?: unknown[] } | null => {
      if (!projectPath || typeof projectPath !== 'string') return null
      const filePath = join(projectPath, '.mir', 'agents.json')
      if (!existsSync(filePath)) return null
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as {
          agents?: unknown[]
          mcpServers?: unknown[]
        }
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }
  )
}

export function shutdownAcp(): void {
  // 先摘掉事件出口：退出过程中渲染进程可能已经在销毁，避免 send 到已销毁窗口
  setAcpEventSink(null)
  disposeMonitorListener?.()
  disposeMonitorListener = null
  disposeUnreadListener?.()
  disposeUnreadListener = null
  disposeUnreadEventBridge?.()
  disposeUnreadEventBridge = null
  setUnreadMetaResolver(null)
  // token 统计是去抖落盘（1s），退出前必须同步刷一次，避免丢掉最后一个窗口内的用量
  flushTokenStats()
  // 会话未读同样是去抖落盘，退出前刷一次，避免丢掉最后一个去抖窗口内的未读
  flushUnread()
  // 用量账本同样是去抖落盘（1.5s），退出前同步刷一次并摘掉事件监听
  flushUsageLedger()
  disposeUsageLedger()
  setUsageSessionMetaResolver(null)
  setUsageTaskResolver(null)
  setUsageLabelResolvers({ session: null, task: null })
  closeTranscriptIndex()
  shutdownAcpState()
}
