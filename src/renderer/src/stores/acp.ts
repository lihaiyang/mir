import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import type {
  AcpAgentRuntimeInfo,
  AcpChatSearchResult,
  AcpConfig,
  AcpEvent,
  AcpHistoryEntry,
  AcpInputDisposition,
  AcpInputMode,
  AcpPermissionRequest,
  AcpPersistedChatItem,
  AcpPromptBlock,
  AcpQueueActionResult,
  AcpQueuedInputItem,
  AcpRegistryAgent,
  AcpRemoteSession,
  AcpSessionDetail,
  AcpSessionMetrics,
  AcpSessionSummary,
  AcpStepMetrics,
  AcpTurnMetrics,
  AcpUsageMeta,
  AcpUsageState,
  AgentMonitorEntry,
  AgentRetryNowResult,
  PlanEntry,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate
} from '@shared/acp'
import i18n from '../i18n'
import { useTabStore } from './tabs'
import { useProjectStore, MIR_WORKSPACE_PROJECT_ID, type Project } from './projects'
import { stripExplicitSilentMarkerLines } from '@shared/silentTurn'
import { measureChatCompleteness, type ChatCompleteness } from '@shared/chatCompleteness'
import { unwrapReactiveDeep } from '../utils/reactivePlain'

/* -------------------------------------------------------------------------- */
/* Chat items                                                                   */
/* -------------------------------------------------------------------------- */

export type ChatItemKind = 'user' | 'agent' | 'thought' | 'tool' | 'plan' | 'notice'

/**
 * 本地历史快照首屏只载入尾部这么多条（实测主会话快照 8945 条 / 59.5MB，全量入内存是 1GB 峰值的主因）。
 * 更早的历史走「加载更早消息」按需从磁盘翻页。
 */
export const HISTORY_TAIL_ITEMS = 500
/** 「加载更早消息」每次向前翻的条数 */
export const HISTORY_PAGE_ITEMS = 500

export interface UserChatItem {
  kind: 'user'
  id: string
  at: number
  text: string
  images?: Array<{ data: string; mimeType: string; name?: string }>
  /** 投递 id：主进程 / Agent 用它回报「收到了没、怎么接的」 */
  inputId?: string
  /** pending 发送中 → acked 已收到 → delivered 已送达模型 */
  delivery?: 'pending' | 'acked' | 'delivered'
  /** Agent 决定怎么接这条消息 */
  disposition?: AcpInputDisposition
  /** Agent 的即时回应（不进入主上下文） */
  ackNote?: string
  /** 本轮提示词开始执行的时间戳（收到 prompt-start 时写入） */
  turnStartedAt?: number
  /** 本轮提示词执行结束的时间戳（收到 prompt-end 时写入） */
  turnEndedAt?: number
  /** 本轮提示词从开始等待到结束的总耗时（ms） */
  turnDurationMs?: number
}
export interface AgentChatItem {
  kind: 'agent'
  id: string
  at: number
  endedAt?: number
  durationMs?: number
  text: string
  messageId?: string
  streaming: boolean
  /** 来自 session/load 回放的消息：呈现层不要对它们播放入场动画 */
  replay?: boolean
  /** 模型是否因达到 max_tokens / length 上限而截断本条回复 */
  maxTokensTruncated?: boolean
}
export interface ThoughtChatItem {
  kind: 'thought'
  id: string
  at: number
  endedAt?: number
  durationMs?: number
  text: string
  streaming: boolean
}
export interface ToolChatItem {
  kind: 'tool'
  id: string
  at: number
  endedAt?: number
  durationMs?: number
  toolCall: ToolCall
}
export interface PlanChatItem {
  kind: 'plan'
  id: string
  at: number
  entries: PlanEntry[]
}
export interface NoticeChatItem {
  kind: 'notice'
  id: string
  at: number
  level: 'info' | 'warn' | 'error'
  text: string
  /** 轻量唤醒/系统轮次标记（用于切分独立轮次、独立计时与极简展示） */
  wakeMeta?: {
    kind?: string
    taskId?: string
    summary: string
    detail?: string
  }
  /** 本轮提示词开始执行的时间戳 */
  turnStartedAt?: number
  /** 本轮提示词执行结束的时间戳 */
  turnEndedAt?: number
  /** 本轮提示词从开始等待到结束的总耗时（ms） */
  turnDurationMs?: number
}
export type ChatItem =
  | UserChatItem
  | AgentChatItem
  | ThoughtChatItem
  | ToolChatItem
  | PlanChatItem
  | NoticeChatItem

export interface AcpSessionState {
  session: AcpSessionDetail
  items: ChatItem[]
  /**
   * 已落盘但尚未载入 `items` 的更早历史条数（本地快照尾部窗口裁剪的偏移量）。
   *
   * 0 表示 `items` 已包含本地快照的全部内容；>0 时落盘必须带上 `preserveHeadCount`，
   * 由主进程把旧文件头部原样拼回，否则会把历史截断。
   */
  historyHeadCount: number
  pendingPermissions: AcpPermissionRequest[]
  /** 该会话是否正在跑（可能跨多个 turn）；不代表输入框能不能发消息 */
  promptInFlight: boolean
  /** 已交给 Agent 但还没送达模型的插话条数（可撤回） */
  queuedInputs: number
  /** 排队中等待送达的消息详情列表（在输入框上方队列条展示） */
  queuedItems: AcpQueuedInputItem[]
  /** 该会话是否正在被 session/load 回放 */
  loading: boolean
  /** 当前正在进行的轮次起始时间 */
  currentTurnStartedAt?: number
  /** 本轮实时收到的 usage 分布（来自 usage_update._meta） */
  liveTurnUsage?: {
    stepCount?: number
    uncachedInputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    thinkingTokens?: number
    textOrToolTokens?: number
    lastStep?: AcpStepMetrics
  }
  /** 会话级运行统计：轮次、模型/工具时长、TPS、Token 累计 */
  metrics: AcpSessionMetrics
}

function now(): number {
  return Date.now()
}

function itemId(): string {
  return uuidv4()
}

function textOfUpdate(update: SessionUpdate): string {
  const block = (update as { content?: { type: string; text?: string } }).content
  if (!block) return ''
  if (block.type === 'text') return block.text ?? ''
  if (block.type === 'resource_link') {
    const link = block as unknown as { name?: string; uri?: string }
    return `\n[${link.name ?? link.uri ?? 'resource'}]\n`
  }
  return ''
}

/** ACP 的 tool_call_update 语义：undefined 保留旧值，null 清空。 */
function mergeToolCall(prev: ToolCall, patch: ToolCallUpdate): ToolCall {
  const out: Record<string, unknown> = { ...prev }
  for (const key of ['title', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput']) {
    const value = (patch as Record<string, unknown>)[key]
    if (value === undefined) continue
    if (value === null) delete out[key]
    else out[key] = value
  }
  return out as unknown as ToolCall
}

function summaryOf(detail: AcpSessionDetail): AcpSessionSummary {
  return {
    sessionId: detail.sessionId,
    agentId: detail.agentId,
    agentName: detail.agentName,
    cwd: detail.cwd,
    title: detail.title,
    firstPrompt: detail.firstPrompt,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    status: detail.status,
    supportsLoad: detail.supportsLoad,
    supportsResume: detail.supportsResume
  }
}

/* -------------------------------------------------------------------------- */

export const useAcpStore = defineStore('acp', () => {
  const config = ref<AcpConfig>({
    agents: [],
    autoApprovePermissions: 'ask',
    logTraffic: false,
    smoothStreaming: false,
    autoOpenModifiedFiles: true,
    mcpServers: []
  })
  const agents = ref<AcpAgentRuntimeInfo[]>([])
  const sessions = ref<Record<string, AcpSessionState>>({})
  const monitorEntries = ref<AgentMonitorEntry[]>([])
  const history = ref<AcpHistoryEntry[]>([])
  const registry = ref<AcpRegistryAgent[]>([])
  const initialized = ref(false)
  const initializing = ref<Promise<void> | null>(null)
  /** Agent 写入/修改过的文件路径（path -> timestamp） */
  const agentModifiedFiles = ref<Record<string, number>>({})

  let unsubscribe: (() => void) | null = null
  let unsubscribeMonitor: (() => void) | null = null

  /* ----------------------------- getters ----------------------------- */

  const agentList = computed(() => agents.value)

  const allSessions = computed(() =>
    Object.values(sessions.value)
      .map((s) => s.session)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  )

  function isGlobalAssistantWorkspace(cwd: string | undefined): boolean {
    if (!cwd) return false
    const norm = cwd.replace(/\\/g, '/')
    return /\/\.mir\/(assistant-workspace|workspaces\/mir-[^/]+)\/?$/.test(norm)
  }

  function isAssistantGlobalSession(s: { role?: string; cwd?: string }): boolean {
    if (s.role === 'assistant-main') return true
    if (s.role === 'assistant-branch' && isGlobalAssistantWorkspace(s.cwd)) return true
    return isGlobalAssistantWorkspace(s.cwd)
  }

  function sessionsForAgent(agentId: string): AcpSessionDetail[] {
    return allSessions.value.filter((s) => s.agentId === agentId)
  }

  function projectSessionsForAgent(agentId: string): AcpSessionDetail[] {
    return allSessions.value.filter((s) => s.agentId === agentId && !isAssistantGlobalSession(s))
  }

  const projectHistory = computed(() =>
    history.value.filter((h) => !isAssistantGlobalSession(h))
  )

  /* --------------------- 历史会话列表的过滤范围 --------------------- */

  /**
   * 会话历史列表（工作区会话侧栏 / 列表搜索）的过滤范围：
   * - `all`：全部历史；
   * - `project`：只看某个项目目录（`projectPath` 为空时跟随当前激活项目）。
   *
   * 注：曾有过 `assistant` 档（只看 Mirai 助理工作区会话），已彻底删除：
   * 它只是前端 1 行 filter，无后端 / 索引支撑，结果集是 `all` 的真子集，
   * 「Mirai 本体 vs 分支」语义由 role/origin 与 Mirai 页三分区承担。
   */
  type HistoryScopeMode = 'all' | 'project'

  /** 归一化后按目录前缀判定归属（排除 Mirai 全局助理工作区会话） */
  function historyBelongsToProject(entry: AcpHistoryEntry, projectPath: string | undefined): boolean {
    if (!projectPath) return false
    if (isAssistantGlobalSession(entry)) return false
    const norm = (entry.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')
    const base = projectPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!norm || !base) return false
    return norm === base || norm.startsWith(`${base}/`)
  }

  /** 某项目目录下的历史会话数（工作区顶栏「会话 (N)」角标）
   * `opts.activeOnly` = true 时不计已归档会话（工作区顶栏的「会话 (N)」用这个口径）。 */
  function historyCountForProject(projectPath: string | undefined, opts?: { activeOnly?: boolean }): number {
    return history.value.filter(
      (entry) => historyBelongsToProject(entry, projectPath) && (!opts?.activeOnly || !entry.archived)
    ).length
  }

  /** Mirai 助理工作区（assistant-main / 助理工作区分支）的历史会话数（store 级口径，UI 入口已收敛到 Mirai 页侧栏） */
  function historyCountForMirai(): number {
    return history.value.filter((entry) => isAssistantGlobalSession(entry)).length
  }

  /** 按指定范围筛选历史会话（供侧栏列表 / 列表搜索共用） */
  function historyForScope(
    mode: HistoryScopeMode,
    projectPath?: string | null
  ): AcpHistoryEntry[] {
    if (mode === 'project') {
      const path = projectPath ?? useProjectStore().activeProject?.path ?? null
      return history.value.filter((h) => historyBelongsToProject(h, path ?? undefined))
    }
    return history.value
  }

  function runtimeFor(agentId: string): AcpAgentRuntimeInfo | undefined {
    return agents.value.find((a) => a.agentId === agentId)
  }

  function configuredAgent(agentId: string) {
    return config.value.agents.find((a) => a.id === agentId)
  }

  function getSession(sessionId: string): AcpSessionState | null {
    return sessions.value[sessionId] ?? null
  }

  function pendingPermissionFor(sessionId: string): AcpPermissionRequest | null {
    return sessions.value[sessionId]?.pendingPermissions[0] ?? null
  }

  /* --------------------------- session state -------------------------- */

  function emptyMetrics(): AcpSessionMetrics {
    return {
      turns: 0,
      totalDurationMs: 0,
      totalModelDurationMs: 0,
      totalToolDurationMs: 0,
      totalToolCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0
    }
  }

  function ensureSessionState(detail: AcpSessionDetail): AcpSessionState {
    const existing = sessions.value[detail.sessionId]
    if (existing) {
      existing.session = { ...existing.session, ...detail }
      return existing
    }
    const state: AcpSessionState = {
      session: detail,
      items: [],
      historyHeadCount: 0,
      pendingPermissions: [],
      promptInFlight: false,
      queuedInputs: 0,
      queuedItems: [],
      loading: false,
      metrics: emptyMetrics()
    }
    sessions.value[detail.sessionId] = state
    return state
  }

  function placeholderSession(sessionId: string): AcpSessionState {
    const existing = sessions.value[sessionId]
    if (existing) return existing
    const state: AcpSessionState = {
      session: {
        sessionId,
        agentId: '',
        agentName: '',
        cwd: '',
        createdAt: now(),
        updatedAt: now(),
        status: 'loading',
        supportsLoad: false,
        supportsResume: false
      },
      items: [],
      historyHeadCount: 0,
      pendingPermissions: [],
      promptInFlight: false,
      queuedInputs: 0,
      queuedItems: [],
      loading: true,
      metrics: emptyMetrics()
    }
    sessions.value[sessionId] = state
    return state
  }

  function dropSession(sessionId: string): void {
    // 会话被丢弃前，把流式期间被推迟的落盘冲刷一次（否则本轮输出会留在内存里丢掉）
    flushPendingSavesFor(sessionId)
    delete sessions.value[sessionId]
  }

  /** 关闭与该会话绑定的所有 Tab（会话被删除 / 关闭时） */
  function closeSessionTabs(sessionId: string): void {
    const tabStore = useTabStore()
    const projectStore = useProjectStore()
    for (const project of projectStore.projects) {
      for (const tab of tabStore.getAllTabs(project.id)) {
        if (tab.type === 'acp-chat' && tab.acpSessionId === sessionId) {
          void tabStore.closeTab(project.id, tab.id)
        }
      }
    }
  }

  function syncTabTitle(sessionId: string, title: string | undefined): void {
    if (!title) return
    const tabStore = useTabStore()
    const projectStore = useProjectStore()
    for (const project of projectStore.projects) {
      for (const tab of tabStore.getAllTabs(project.id)) {
        if (tab.type === 'acp-chat' && tab.acpSessionId === sessionId && tab.title !== title) {
          void tabStore.renameTab(project.id, tab.id, title)
        }
      }
    }
  }

  /* ------------------------------ 初始化 ------------------------------ */

  async function init(): Promise<void> {
    if (initialized.value) return
    if (initializing.value) return initializing.value
    initializing.value = (async () => {
      unsubscribe = window.electronAPI.onAcpEvent(handleEvent)
      unsubscribeMonitor = window.electronAPI.onAcpAgentMonitor((entries) => {
        monitorEntries.value = entries
      })
      try {
        const [cfg, snapshot, hist, monitorSnap] = await Promise.all([
          window.electronAPI.acpGetConfig(),
          window.electronAPI.acpGetState(),
          window.electronAPI.acpListHistory(),
          window.electronAPI.acpAgentMonitorList().catch(() => [] as AgentMonitorEntry[])
        ])
        config.value = cfg
        agents.value = snapshot.agents
        history.value = hist
        monitorEntries.value = monitorSnap
        for (const detail of snapshot.sessions) ensureSessionState(detail)
        for (const perm of snapshot.permissions) attachPermission(perm)
      } catch (e) {
        console.error('[acp] init failed', e)
      } finally {
        initialized.value = true
        initializing.value = null
      }
    })()
    return initializing.value
  }

  function dispose(): void {
    unsubscribe?.()
    unsubscribe = null
    unsubscribeMonitor?.()
    unsubscribeMonitor = null
    // 退出/重新初始化前把还没落盘的会话冲刷掉
    flushPendingSaves()
    initialized.value = false
  }

  /* ------------------------------ 事件归约 ---------------------------- */

  function handleEvent(event: AcpEvent): void {
    switch (event.type) {
      case 'agent-status': {
        const idx = agents.value.findIndex((a) => a.agentId === event.info.agentId)
        if (idx >= 0) agents.value[idx] = event.info
        else agents.value.push(event.info)
        break
      }
      case 'session-created': {
        const state = ensureSessionState(event.session)
        if (event.session.status === 'loading') {
          replayingSessions.add(event.session.sessionId)
          state.loading = true
          // 若前端已提前用本地快照预热了历史消息，则把后续 session/load 回放流导向独立缓冲区，
          // 既保留界面已秒出的历史不被清空/重复追加，又能在回放结束时完整比对两份记录。
          if (state.items.length > 0 && !replayBuffers.has(event.session.sessionId)) {
            replayBuffers.set(event.session.sessionId, [])
          }
          // 无论是由前端 loadSession 还是由主进程（如 switchRemoteSession / 助理恢复）触发的 load，
          // 都提前异步读取本地持久化快照，确保回放完成后可比对并保留更完整的一方。
          void ensureReplayLocalSnapshot(event.session.sessionId)
        } else {
          replayingSessions.delete(event.session.sessionId)
          replayBuffers.delete(event.session.sessionId)
          state.loading = false
        }
        break
      }
      case 'session-updated': {
        const state = sessions.value[event.sessionId]
        if (!state) break
        Object.assign(state.session, event.patch)
        if (event.patch.updatedAt) state.session.updatedAt = event.patch.updatedAt
        if (event.patch.title) syncTabTitle(event.sessionId, event.patch.title)
        if (event.patch.status === 'loading' && !replayingSessions.has(event.sessionId)) {
          replayingSessions.add(event.sessionId)
          state.loading = true
          if (state.items.length > 0 && !replayBuffers.has(event.sessionId)) {
            replayBuffers.set(event.sessionId, [])
          }
          void ensureReplayLocalSnapshot(event.sessionId)
        } else if (event.patch.status && event.patch.status !== 'loading') {
          if (replayingSessions.has(event.sessionId)) {
            replayingSessions.delete(event.sessionId)
            state.loading = false
            finishStreaming(state)
            const buffered = replayBuffers.get(event.sessionId)
            replayBuffers.delete(event.sessionId)
            if (buffered) {
              void reconcileBufferedReplayWithLocal(event.sessionId, buffered)
            } else {
              const replayedCount = state.items.length
              void reconcileReplayedItemsWithLocal(event.sessionId, replayedCount)
            }
          } else if (state.loading) {
            state.loading = false
          }
        }
        break
      }
      case 'session-removed': {
        dropSession(event.sessionId)
        // 只有「用户真的关掉了这个会话」才连带关闭聊天 Tab。
        // `load-failed` / `agent-disconnected` 只是内存会话被丢弃，历史与 acp-chats 都还在：
        // Tab 必须保留并回落到「可恢复」空态，否则断开一次 Agent / 重启一次应用，
        // 用户就再也点不回那个会话了（关掉 Tab 等于把唯一入口也删了）。
        if (event.reason === 'closed') closeSessionTabs(event.sessionId)
        break
      }
      case 'session-update': {
        applyUpdate(event.sessionId, event.update)
        break
      }
      case 'permission-request': {
        attachPermission(event.request)
        break
      }
      case 'permission-resolved': {
        for (const state of Object.values(sessions.value)) {
          state.pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== event.requestId)
        }
        break
      }
      case 'prompt-start': {
        const state = sessions.value[event.sessionId]
        if (state) {
          state.promptInFlight = true
          const startedAt = now()
          state.liveTurnUsage = undefined
          if (event.source === 'assistant-wake' || event.source === 'worker-dispatch') {
            state.currentTurnStartedAt = startedAt
            const summary = event.wakeLabel || '后台任务通知 · 已唤醒'
            const last = state.items[state.items.length - 1]
            // 若刚刚已经因 steer/notice 插入过同任务/同文本的系统唤醒分隔，避免重复追加
            const duplicateTail =
              last &&
              last.kind === 'notice' &&
              last.wakeMeta &&
              startedAt - last.at < 2000 &&
              last.wakeMeta.summary === summary
            if (duplicateTail) {
              if (!last.turnStartedAt) last.turnStartedAt = startedAt
              if (event.wakeDetail && last.wakeMeta && !last.wakeMeta.detail) {
                last.wakeMeta.detail = event.wakeDetail
              }
            } else {
              state.items.push({
                kind: 'notice',
                id: itemId(),
                at: startedAt,
                level: 'info',
                text: summary,
                wakeMeta: {
                  kind: event.wakeKind,
                  taskId: event.taskId,
                  summary,
                  ...(event.wakeDetail ? { detail: event.wakeDetail } : {})
                },
                turnStartedAt: startedAt
              })
            }
            scheduleSaveChat(event.sessionId)
          } else {
            let effectiveStart = startedAt
            for (let i = state.items.length - 1; i >= 0; i -= 1) {
              const item = state.items[i]
              if (item.kind === 'user' || (item.kind === 'notice' && item.wakeMeta)) {
                const isEndedTurn = Boolean(item.turnEndedAt) || item.turnDurationMs !== undefined
                const canReuseTurnStart =
                  !isEndedTurn &&
                  (!item.turnStartedAt ||
                    (startedAt - item.turnStartedAt >= 0 && startedAt - item.turnStartedAt < 15_000))
                if (!isEndedTurn) {
                  if (item.turnStartedAt && canReuseTurnStart) {
                    effectiveStart = item.turnStartedAt
                  } else {
                    item.turnStartedAt = startedAt
                  }
                }
                break
              }
            }
            state.currentTurnStartedAt = effectiveStart
          }
        }
        break
      }
      case 'prompt-end': {
        const state = sessions.value[event.sessionId]
        if (state) {
          state.promptInFlight = false
          finishStreaming(state)
          // 剥离本轮已结束流式的 AgentChatItem 中独立成行的显式静默标记（如 `__SILENT__`），
          // 若剥离后为空串则移除该空项，避免持久化到 acp-chats/<sessionId>.jsonl 或在历史回放中出现。
          for (let i = state.items.length - 1; i >= 0; i -= 1) {
            const item = state.items[i]
            if (item.kind === 'user' || (item.kind === 'notice' && item.wakeMeta)) break
            if (item.kind === 'agent' && !item.streaming) {
              const stripped = stripExplicitSilentMarkerLines(item.text)
              if (!stripped) {
                state.items.splice(i, 1)
              } else if (stripped !== item.text) {
                item.text = stripped
              }
            }
          }
          const endedAt = now()
          const startedAt = state.currentTurnStartedAt ?? endedAt
          state.currentTurnStartedAt = undefined
          const durationMs = event.durationMs ?? Math.max(0, endedAt - startedAt)
          for (let i = state.items.length - 1; i >= 0; i -= 1) {
            const item = state.items[i]
            if (item.kind === 'user' || (item.kind === 'notice' && item.wakeMeta)) {
              if (!item.turnStartedAt) item.turnStartedAt = startedAt
              item.turnEndedAt = endedAt
              item.turnDurationMs = durationMs
              break
            }
          }
          // 统计本轮内的工具调用耗时与数量
          let turnToolDurationMs = 0
          let turnToolCount = 0
          for (const item of state.items) {
            if (item.kind === 'tool' && item.at >= startedAt) {
              turnToolCount += 1
              if (item.durationMs) turnToolDurationMs += item.durationMs
            }
          }
          const modelDurationMs = Math.max(0, durationMs - turnToolDurationMs)
          const inputTokens = event.usage?.inputTokens ?? 0
          const outputTokens = event.usage?.outputTokens ?? 0
          const effectiveModelSec = Math.max(0.05, modelDurationMs / 1000)
          const tps = outputTokens > 0 ? Number((outputTokens / effectiveModelSec).toFixed(1)) : 0
          const turnIndex = state.metrics.turns + 1
          const liveTurn = state.liveTurnUsage
          state.liveTurnUsage = undefined
          const usageState = state.session.usage
          const lastStep = liveTurn?.lastStep ?? usageState?.lastStep ?? state.metrics.lastStep
          const turnMetrics: AcpTurnMetrics = {
            turnIndex,
            startedAt,
            endedAt,
            durationMs,
            modelDurationMs,
            toolDurationMs: turnToolDurationMs,
            toolCount: turnToolCount,
            inputTokens,
            outputTokens,
            tps,
            ...(liveTurn?.stepCount !== undefined ? { stepCount: liveTurn.stepCount } : {}),
            ...(liveTurn?.uncachedInputTokens !== undefined ? { uncachedInputTokens: liveTurn.uncachedInputTokens } : {}),
            ...(liveTurn?.cacheReadTokens !== undefined ? { cacheReadTokens: liveTurn.cacheReadTokens } : {}),
            ...(liveTurn?.cacheWriteTokens !== undefined ? { cacheWriteTokens: liveTurn.cacheWriteTokens } : {}),
            ...(liveTurn?.thinkingTokens !== undefined ? { thinkingTokens: liveTurn.thinkingTokens } : {}),
            ...(liveTurn?.textOrToolTokens !== undefined ? { textOrToolTokens: liveTurn.textOrToolTokens } : {}),
            ...(lastStep ? { lastStep } : {})
          }
          state.metrics = {
            turns: turnIndex,
            totalDurationMs: state.metrics.totalDurationMs + durationMs,
            totalModelDurationMs: state.metrics.totalModelDurationMs + modelDurationMs,
            totalToolDurationMs: state.metrics.totalToolDurationMs + turnToolDurationMs,
            totalToolCount: state.metrics.totalToolCount + turnToolCount,
            totalInputTokens: state.metrics.totalInputTokens + inputTokens,
            totalOutputTokens: state.metrics.totalOutputTokens + outputTokens,
            ...(usageState?.totalCalls !== undefined
              ? { totalCalls: usageState.totalCalls }
              : state.metrics.totalCalls !== undefined
                ? { totalCalls: state.metrics.totalCalls }
                : {}),
            ...(usageState?.totalUncachedInputTokens !== undefined
              ? { totalUncachedInputTokens: usageState.totalUncachedInputTokens }
              : state.metrics.totalUncachedInputTokens !== undefined
                ? { totalUncachedInputTokens: state.metrics.totalUncachedInputTokens }
                : {}),
            ...(usageState?.totalCacheReadTokens !== undefined
              ? { totalCacheReadTokens: usageState.totalCacheReadTokens }
              : state.metrics.totalCacheReadTokens !== undefined
                ? { totalCacheReadTokens: state.metrics.totalCacheReadTokens }
                : {}),
            ...(usageState?.totalCacheWriteTokens !== undefined
              ? { totalCacheWriteTokens: usageState.totalCacheWriteTokens }
              : state.metrics.totalCacheWriteTokens !== undefined
                ? { totalCacheWriteTokens: state.metrics.totalCacheWriteTokens }
                : {}),
            ...(usageState?.totalThinkingTokens !== undefined
              ? { totalThinkingTokens: usageState.totalThinkingTokens }
              : state.metrics.totalThinkingTokens !== undefined
                ? { totalThinkingTokens: state.metrics.totalThinkingTokens }
                : {}),
            ...(usageState?.totalTextOrToolTokens !== undefined
              ? { totalTextOrToolTokens: usageState.totalTextOrToolTokens }
              : state.metrics.totalTextOrToolTokens !== undefined
                ? { totalTextOrToolTokens: state.metrics.totalTextOrToolTokens }
                : {}),
            ...(lastStep ? { lastStep } : {}),
            lastTurn: turnMetrics
          }
          if (event.error) pushNotice(state, 'error', event.error)
          else if (event.stopReason === 'max_tokens') {
            let markedAgent = false
            for (let i = state.items.length - 1; i >= 0; i -= 1) {
              const item = state.items[i]
              if (item.kind === 'agent') {
                item.maxTokensTruncated = true
                markedAgent = true
                break
              }
              if (item.kind === 'user') break
            }
            if (!markedAgent) {
              pushNotice(state, 'warn', i18n.global.t('acp.notice.maxTokensTruncated'))
            }
          } else if (event.stopReason && event.stopReason !== 'end_turn') {
            pushNotice(
              state,
              'info',
              event.stopReason === 'cancelled'
                ? i18n.global.t('acp.notice.cancelled')
                : i18n.global.t('acp.notice.turnEnded', { reason: event.stopReason })
            )
          }
          // 稳定态边界：流式期间被推迟的落盘在这里统一冲刷一次，保证本轮输出不丢
          scheduleSaveChat(event.sessionId, { flush: true })
        }
        break
      }
      case 'input-ack': {
        const state = sessions.value[event.sessionId]
        if (!state) break
        const item = findUserItemByInput(state, event.inputId)
        if (item) {
          item.delivery = 'acked'
          item.disposition = event.disposition
          if (event.note) item.ackNote = event.note
        }
        // 硬打断：仅移除当前 preempted 的 inputId，其余排队项由权威 input-queue 快照同步
        if (event.disposition === 'preempted') {
          const qIdx = state.queuedItems.findIndex((q) => q.inputId === event.inputId)
          if (qIdx >= 0) {
            state.queuedItems.splice(qIdx, 1)
            state.queuedInputs = state.queuedItems.length
          }
        }
        break
      }
      case 'input-delivered': {
        const state = sessions.value[event.sessionId]
        if (!state) break
        const queuedIdx = state.queuedItems.findIndex((q) => q.inputId === event.inputId)
        const removedQueued = queuedIdx >= 0 ? state.queuedItems.splice(queuedIdx, 1)[0] : undefined
        state.queuedInputs = Math.max(0, state.queuedItems.length)
        const existing = findUserItemByInput(state, event.inputId)
        if (existing) {
          existing.delivery = 'delivered'
        } else {
          const delivered = event.item ?? removedQueued
          if (delivered && (delivered.source === 'user' || delivered.source === 'remote')) {
            const displayText = formatDeliveredText(delivered)
            if (displayText || (delivered.images && delivered.images.length > 0)) {
              const turnStartedAt =
                state.promptInFlight &&
                state.currentTurnStartedAt &&
                Math.abs(now() - state.currentTurnStartedAt) < 15_000
                  ? state.currentTurnStartedAt
                  : undefined
              state.items.push({
                kind: 'user',
                id: itemId(),
                at: turnStartedAt ?? (delivered.at || now()),
                text: displayText,
                images: delivered.images?.length ? delivered.images : undefined,
                inputId: delivered.inputId,
                delivery: 'delivered',
                disposition: delivered.disposition,
                ...(turnStartedAt !== undefined ? { turnStartedAt } : {})
              })
              if (state.items.filter((i) => i.kind === 'user').length === 1) {
                state.session.firstPrompt = displayText || '[Image]'
              }
              scheduleSaveChat(event.sessionId)
            }
          }
        }
        break
      }
      case 'input-queue': {
        const state = sessions.value[event.sessionId]
        if (state) {
          state.queuedInputs = event.pending
          if (Array.isArray(event.items)) {
            state.queuedItems = event.items
          } else if (event.pending === 0) {
            state.queuedItems = []
          }
        }
        break
      }
      case 'auth-required': {
        pushNoticeForAgent(event.agentId, event.methods)
        break
      }
      case 'file-written': {
        handleFileWritten(event.path)
        break
      }
      case 'agent-stderr': {
        const idx = agents.value.findIndex((a) => a.agentId === event.agentId)
        if (idx >= 0) {
          agents.value[idx] = {
            ...agents.value[idx],
            stderrTail: ((agents.value[idx].stderrTail ?? '') + event.chunk).slice(-8000)
          }
        }
        break
      }
      case 'notice': {
        const state = event.sessionId ? sessions.value[event.sessionId] : null
        if (state) {
          const ts = now()
          state.items.push({
            kind: 'notice',
            id: itemId(),
            at: ts,
            level: event.level,
            text: event.message,
            wakeMeta: {
              summary: event.message,
              ...(event.wakeDetail ? { detail: event.wakeDetail } : {})
            }
          })
          scheduleSaveChat(event.sessionId!)
        }
        break
      }
      case 'history-updated': {
        void refreshHistory()
        break
      }
    }
  }

  function handleFileWritten(filePath: string): void {
    agentModifiedFiles.value[filePath] = now()
    window.dispatchEvent(new CustomEvent('mir-file-written', { detail: { path: filePath } }))

    if (config.value.autoOpenModifiedFiles === false) return
    const projectStore = useProjectStore()
    const tabStore = useTabStore()
    const matchedProject =
      projectStore.projects.find((p) => filePath.startsWith(p.path + '/') || filePath === p.path) ??
      projectStore.activeProject ??
      projectStore.projects[0]
    if (!matchedProject) return

    const alreadyOpen = tabStore
      .getAllTabs(matchedProject.id)
      .some((t) => t.type === 'file' && t.filePath === filePath)
    if (!alreadyOpen) {
      const name = filePath.split('/').pop() || filePath
      void tabStore.addTab(matchedProject.id, 'file', {
        title: name,
        filePath
      })
    }
  }

  function isFileModified(filePath: string): boolean {
    return filePath in agentModifiedFiles.value
  }

  function hasModifiedDescendant(dirPath: string): boolean {
    const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`
    return Object.keys(agentModifiedFiles.value).some((p) => p.startsWith(prefix))
  }

  function clearModifiedFiles(): void {
    agentModifiedFiles.value = {}
  }

  /** 消息落盘去抖间隔（原 400ms）。整包 items 序列化 + 写入是 59MB 级的操作，秒级去抖即可。 */
  const SAVE_DEBOUNCE_MS = 2000
  /**
   * 流式输出期间的兜底落盘间隔。
   * 流式期间默认不落盘（改在 prompt-end 统一冲刷），这里只做一个上界，
   * 保证进程被强杀/崩溃时最多只丢这么多输出。
   */
  const STREAM_SAVE_SAFETY_INTERVAL_MS = 15_000

  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 流式期间被推迟保存（脏）的会话 */
  const dirtySaveSessions = new Set<string>()
  /** 流式期间的安全阀定时器（排程后不被后续事件重置，保证倒计时真的会走完） */
  const streamSafetyTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * 真正落盘一次。
   *
   * 之前用 `JSON.parse(JSON.stringify(state.items))` 做整包深拷贝：在 8945 条 / 59.5MB 的主会话上，
   * 每落一次盘就在渲染进程里多出一次全量 stringify + parse（约 120MB 瞬时分配），
   * 而进 IPC 时仍要再被结构化克隆一次。
   *
   * 现在改用 `unwrapReactiveDeep(...)`（见 utils/reactivePlain）：只做一次遍历解包代理，
   * 只有真的碰到残留代理时才分配新容器，省掉渲染进程整包 JSON 往返。
   */
  function performSaveChat(sessionId: string): void {
    dirtySaveSessions.delete(sessionId)
    const safety = streamSafetyTimers.get(sessionId)
    if (safety) {
      clearTimeout(safety)
      streamSafetyTimers.delete(sessionId)
    }
    // 会话仍在 session/load 回放或本地快照对齐期间，绝不把半成品回放覆盖到本地 acp-chats 全文
    if (replayingSessions.has(sessionId) || reconcilingReplaySessions.has(sessionId)) return
    const state = sessions.value[sessionId]
    if (!state || state.items.length === 0) return
    void window.electronAPI.acpSaveChatItems({
      sessionId,
      agentId: state.session.agentId,
      agentName: state.session.agentName,
      title: state.session.role === 'assistant-main' ? undefined : state.session.title,
      cwd: state.session.cwd,
      items: unwrapReactiveDeep(state.items) as unknown as AcpPersistedChatItem[],
      // 尾部窗口裁剪过本地快照时，让主进程把旧文件头部原样拼回去，避免截断历史
      ...(state.historyHeadCount > 0 ? { preserveHeadCount: state.historyHeadCount } : {}),
      ...(state.session.usage
        ? { usage: unwrapReactiveDeep(state.session.usage) as unknown as AcpUsageState }
        : {}),
      ...(state.metrics.turns > 0 || state.metrics.lastStep || (state.metrics.totalCalls ?? 0) > 0
        ? { metrics: unwrapReactiveDeep(state.metrics) as unknown as AcpSessionMetrics }
        : {})
    })
  }

  /** 流式输出期间只标脏 + 挂一个不重置的安全阀定时器，不再每次增量都重写整包 */
  function markStreamingSaveDirty(sessionId: string): void {
    dirtySaveSessions.add(sessionId)
    if (streamSafetyTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      streamSafetyTimers.delete(sessionId)
      const state = sessions.value[sessionId]
      if (!state) {
        dirtySaveSessions.delete(sessionId)
        return
      }
      const stillStreaming = state.promptInFlight
      performSaveChat(sessionId)
      // 仍在流式中：重新标脏并挂下一轮安全阀，保证长轮次也能周期性兜底
      if (stillStreaming) markStreamingSaveDirty(sessionId)
    }, STREAM_SAVE_SAFETY_INTERVAL_MS)
    streamSafetyTimers.set(sessionId, timer)
  }

  /**
   * 安排一次消息落盘。
   *
   * - 非流式（稳定态）：去抖 `SAVE_DEBOUNCE_MS` 后落盘；
   * - 流式输出期间（`promptInFlight`）：默认**不落盘**，只标脏，等 `prompt-end` 的 flush 统一落一次；
   *   同时用一个 15s 安全阀做上界，避免异常退出时把一整轮输出全丢掉；
   * - `flush: true`：立刻（下一个宏任务）落盘，用于 `prompt-end` 等「稳定态边界」兜底。
   */
  function scheduleSaveChat(sessionId: string, options: { flush?: boolean } = {}): void {
    // 会话仍在 session/load 回放或本地快照对齐期间，绝不把半成品回放覆盖到本地 acp-chats 全文
    if (replayingSessions.has(sessionId) || reconcilingReplaySessions.has(sessionId)) return
    if (!options.flush && sessions.value[sessionId]?.promptInFlight) {
      markStreamingSaveDirty(sessionId)
      return
    }
    const existing = saveTimers.get(sessionId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(
      () => {
        saveTimers.delete(sessionId)
        performSaveChat(sessionId)
      },
      options.flush ? 0 : SAVE_DEBOUNCE_MS
    )
    saveTimers.set(sessionId, timer)
  }

  /** 冲刷单个会话的待落盘状态（会话被关闭/丢弃前用） */
  function flushPendingSavesFor(sessionId: string): void {
    const pending = saveTimers.get(sessionId)
    if (pending) {
      clearTimeout(pending)
      saveTimers.delete(sessionId)
    }
    const safety = streamSafetyTimers.get(sessionId)
    if (safety) {
      clearTimeout(safety)
      streamSafetyTimers.delete(sessionId)
    }
    // 「挂着 pending 的 debounce 定时器」本身就意味着有一份已安排、还没落盘的改动。
    // 不能只判脏标记：clearTimeout 之后直接 return 会把这份改动丢掉
    // （相对旧实现——timer 到点仍会写——是新引入的丢失）。
    if (!pending && !dirtySaveSessions.has(sessionId)) return
    performSaveChat(sessionId)
  }

  /** 把因流式期间被推迟的落盘全部冲刷（销毁会话、应用退出前用） */
  function flushPendingSaves(): void {
    for (const sessionId of [...dirtySaveSessions, ...saveTimers.keys()]) {
      flushPendingSavesFor(sessionId)
    }
  }

  function attachPermission(request: AcpPermissionRequest): void {
    const state = sessions.value[request.sessionId]
    if (!state) {
      placeholderSession(request.sessionId)
    }
    const target = sessions.value[request.sessionId]
    if (!target.pendingPermissions.some((p) => p.requestId === request.requestId)) {
      target.pendingPermissions.push(request)
    }
  }

  function pushNoticeForAgent(agentId: string, methods: { id: string; name: string }[]): void {
    const agentName = configuredAgent(agentId)?.name ?? agentId
    const text = methods.length
      ? i18n.global.t('acp.notice.authRequiredWithMethods', {
          agent: agentName,
          methods: methods.map((m) => m.name).join(' / ')
        })
      : i18n.global.t('acp.notice.authRequired', { agent: agentName })
    for (const state of Object.values(sessions.value)) {
      if (state.session.agentId === agentId) pushNotice(state, 'warn', text)
    }
  }

  function findUserItemByInput(state: AcpSessionState, inputId: string): UserChatItem | null {
    for (let i = state.items.length - 1; i >= 0; i -= 1) {
      const item = state.items[i]
      if (item.kind === 'user' && item.inputId === inputId) return item
    }
    return null
  }

  function pushNotice(state: AcpSessionState, level: 'info' | 'warn' | 'error', text: string): void {
    state.items.push({ kind: 'notice', id: itemId(), at: now(), level, text })
  }

  function finishStreaming(state: AcpSessionState): void {
    const ts = now()
    for (const item of state.items) {
      if ((item.kind === 'agent' || item.kind === 'thought') && item.streaming) {
        item.streaming = false
        if (!item.endedAt) {
          item.endedAt = ts
          item.durationMs = Math.max(0, ts - item.at)
        }
      }
    }
  }

  function finishStreamingThoughts(state: AcpSessionState): void {
    const ts = now()
    for (const item of state.items) {
      if (item.kind === 'thought' && item.streaming) {
        item.streaming = false
        if (!item.endedAt) {
          item.endedAt = ts
          item.durationMs = Math.max(0, ts - item.at)
        }
      }
    }
  }

  function finishStreamingAgents(state: AcpSessionState): void {
    const ts = now()
    for (const item of state.items) {
      if (item.kind === 'agent' && item.streaming) {
        item.streaming = false
        if (!item.endedAt) {
          item.endedAt = ts
          item.durationMs = Math.max(0, ts - item.at)
        }
      }
    }
  }

  function parseSystemWakeReplay(rawText: string): NoticeChatItem['wakeMeta'] | null {
    const trimmed = rawText.trim()
    if (!trimmed) return null
    const prefixes: Array<{ prefix: string; kind: string; fallback: string }> = [
      { prefix: '[Worker 空闲通知]', kind: 'worker_idle', fallback: '子任务已完成' },
      { prefix: '[Worker 已取消]', kind: 'worker_cancelled', fallback: '子任务已取消' },
      { prefix: '[Worker 已关闭]', kind: 'worker_closed', fallback: '子任务会话已关闭' },
      { prefix: '[依赖就绪通知]', kind: 'queue_wake', fallback: '前置依赖已就绪' },
      { prefix: '[依赖阻塞通知]', kind: 'queue_blocked', fallback: '前置依赖异常' },
      { prefix: '[派发超时告警]', kind: 'dispatch_unconfirmed', fallback: '子任务派发超时' },
      { prefix: '[派发失败]', kind: 'dispatch_failed', fallback: '子任务派发失败' },
      { prefix: '[系统重启恢复]', kind: 'startup_recovery', fallback: '系统重启恢复' }
    ]
    const matched = prefixes.find((p) => trimmed.startsWith(p.prefix))
    if (!matched) return null

    const goalMatch = trimmed.match(/任务目标：([^\n]+)/) || trimmed.match(/\|\s*goal=([^\n|]+)/)
    const taskIdMatch = trimmed.match(/taskId=([a-zA-Z0-9_-]+)/)
    const goalText = goalMatch?.[1]?.trim()
    const summary = goalText
      ? `${matched.fallback}：${goalText.slice(0, 60)}${goalText.length > 60 ? '…' : ''}`
      : matched.fallback
    return {
      kind: matched.kind,
      ...(taskIdMatch?.[1] ? { taskId: taskIdMatch[1] } : {}),
      summary,
      detail: trimmed
    }
  }

  function normalizeReplayedItems(list: ChatItem[]): ChatItem[] {
    return list.map((item) => {
      if (item.kind === 'user' && item.text) {
        const wakeMeta = parseSystemWakeReplay(item.text)
        if (wakeMeta) {
          return {
            kind: 'notice',
            id: item.id,
            at: item.at,
            level: 'info',
            text: wakeMeta.summary,
            wakeMeta,
            turnStartedAt: item.turnStartedAt,
            turnEndedAt: item.turnEndedAt,
            turnDurationMs: item.turnDurationMs
          } satisfies NoticeChatItem
        }
      }
      return item
    })
  }

  /** 正在做 session/load 回放的会话；回放产生的消息会打上 replay 标记 */
  const replayingSessions = new Set<string>()
  /** 回放期间已通过本地快照预热展示的会话：回放流先写入独立缓冲区，避免混入/清空已预热的本地历史 */
  const replayBuffers = new Map<string, ChatItem[]>()
  /** 回放已结束、但正在等待本地快照对齐的会话（期间禁止 scheduleSaveChat 写盘） */
  const reconcilingReplaySessions = new Set<string>()
  /** 正在/刚完成回放的会话对应的本地快照探针 Promise（覆盖主进程直接触发 loadSession 的路径） */
  const replayLocalSnapshots = new Map<string, Promise<LocalSnapshotProbe | null>>()
  /** 正在预加载本地快照的去重 Promise 表（避免 activate / init 并发重复读盘） */
  const preloadingSnapshots = new Map<string, Promise<boolean>>()
  /**
   * 重启后「把历史 Tab 重新挂回会话」的防重入记录：
   * 同一个 sessionId 只尝试一次 loadSession，失败也不再自动重试（改由用户点「恢复此会话」）。
   */
  const restoreAttempted = new Set<string>()
  /** 正在进行中的恢复（并发调用共享同一个 Promise，避免一次拉起多个 Agent 进程） */
  const restoreInFlight = new Map<string, Promise<AcpSessionDetail | null>>()

  /**
   * 本地快照探针：只带尾部窗口 + 整份快照的度量。
   *
   * 历史会话的本地快照动辄 8900+ 条 / 59.5MB，全量灌进 `state.items` 会把渲染进程内存拉到 1GB 级。
   * 所以统一只拿尾部 `HISTORY_TAIL_ITEMS` 条，早期的靠 `loadEarlierHistory()` 按需从磁盘翻页。
   * 但「本地快照是否比 Agent 回放更完整」的比较仍然基于**整份**快照的度量（由主进程在同一趟读盘里算好）。
   */
  interface LocalSnapshotProbe {
    /** 整份本地快照的完整性度量 */
    completeness: ChatCompleteness
    /** 整份本地快照的总条数 */
    itemCount: number
    /** 尾部窗口（已 normalize，已打 replay 标记） */
    tail: ChatItem[]
    /** 尾部窗口之前还有多少条未载入内存（= 文件下标偏移） */
    headCount: number
  }

  /**
   * 判断是否应优先保留本地 acp-chats 快照，避免用截断/残缺的 Agent 回放覆盖更完整的本地记录。
   * 规则（与改造前一致）：本地快照非空，且工具数、消息数均未少于回放，且总字符数 >= 回放总字符数时，
   * 优先保留本地全文。
   *
   * 注意：`localCompleteness` 必须是**整份**本地快照的度量（由主进程在读盘的同一趟里算好），
   * 绝不能用内存里的尾部窗口度量代替：窗口只有 HISTORY_TAIL_ITEMS 条，会系统性低估完整度，
   * 误判「回放更完整」→ 用回放覆盖 items 并把 historyHeadCount 归零 → 下次落盘就把头部历史截断。
   */
  function shouldPreferLocalSnapshot(
    localCompleteness: ChatCompleteness,
    localItemCount: number,
    replayedItems: ChatItem[]
  ): boolean {
    if (localItemCount === 0) return false
    if (replayedItems.length === 0) return true
    const local = localCompleteness
    const replayed = measureChatCompleteness(replayedItems)
    if (local.toolCount > replayed.toolCount && local.messageCount >= replayed.messageCount) {
      return true
    }
    return (
      local.messageCount >= replayed.messageCount &&
      local.toolCount >= replayed.toolCount &&
      local.totalChars >= replayed.totalChars
    )
  }

  /**
   * 把探针里的尾部窗口写进会话（幂等，覆盖旧行为里「整份快照灌进 items」）。
   * `liveSuffix` 为对齐期间新追加的消息，接在窗口后面。
   */
  function applyLocalSnapshotProbe(
    state: AcpSessionState,
    probe: LocalSnapshotProbe,
    liveSuffix: ChatItem[] = []
  ): void {
    state.items = liveSuffix.length > 0 ? [...probe.tail, ...liveSuffix] : [...probe.tail]
    state.historyHeadCount = probe.headCount
  }

  function ensureReplayLocalSnapshot(sessionId: string): Promise<LocalSnapshotProbe | null> {
    const existing = replayLocalSnapshots.get(sessionId)
    if (existing) return existing
    const promise = (async (): Promise<LocalSnapshotProbe | null> => {
      try {
        const saved = await window.electronAPI.acpLoadChatItemsWindow(sessionId, {
          tail: HISTORY_TAIL_ITEMS
        })
        if (saved && Array.isArray(saved.items) && saved.items.length > 0) {
          return {
            completeness: saved.completeness,
            itemCount: saved.total,
            tail: normalizeReplayedItems(
              saved.items.map((item) => ({
                ...(item as unknown as ChatItem),
                replay: true
              }))
            ),
            headCount: saved.from
          }
        }
      } catch {
        // 读不到就按 Agent 回放为准
      }
      return null
    })()
    replayLocalSnapshots.set(sessionId, promise)
    return promise
  }

  async function reconcileReplayedItemsWithLocal(sessionId: string, replayedCount: number): Promise<void> {
    const snapshotPromise = replayLocalSnapshots.get(sessionId) ?? ensureReplayLocalSnapshot(sessionId)
    reconcilingReplaySessions.add(sessionId)
    try {
      const localProbe = await snapshotPromise
      const state = sessions.value[sessionId]
      if (!state) return
      // 只把回放结束时已存在的回放前缀与本地快照比对，保留回放结束后新追加的非回放消息
      const boundary = Math.min(replayedCount, state.items.length)
      const replayedPrefix = state.items.slice(0, boundary)
      const liveSuffix = state.items.slice(boundary)
      if (
        localProbe &&
        shouldPreferLocalSnapshot(localProbe.completeness, localProbe.itemCount, replayedPrefix)
      ) {
        applyLocalSnapshotProbe(state, localProbe, liveSuffix)
        finishStreaming(state)
      }
    } finally {
      reconcilingReplaySessions.delete(sessionId)
      if (replayLocalSnapshots.get(sessionId) === snapshotPromise) {
        replayLocalSnapshots.delete(sessionId)
      }
      // 若对齐期间已有新消息产生，对齐完成后补一次持久化
      const state = sessions.value[sessionId]
      if (state && state.items.length > replayedCount) {
        scheduleSaveChat(sessionId)
      }
    }
  }

  async function reconcileBufferedReplayWithLocal(
    sessionId: string,
    replayedItems: ChatItem[]
  ): Promise<void> {
    const state = sessions.value[sessionId]
    if (!state) return
    // 收尾缓冲区里的流式标记，保证 measure 与展示状态一致
    const ts = now()
    for (const item of replayedItems) {
      if ((item.kind === 'agent' || item.kind === 'thought') && item.streaming) {
        item.streaming = false
        if (!item.endedAt) {
          item.endedAt = ts
          item.durationMs = Math.max(0, ts - item.at)
        }
      }
    }
    const snapshotPromise = replayLocalSnapshots.get(sessionId) ?? ensureReplayLocalSnapshot(sessionId)
    reconcilingReplaySessions.add(sessionId)
    try {
      // 读不到快照（文件不存在 / 解不开 / IPC 失败）= 没拿到整份快照度量。
      // 这里不再退回「用内存窗口度量」：窗口只有尾部 500 条，口径与整份快照不一致，
      // 一旦低估完整度就会误判回放更完整 → historyHeadCount 归零 → 下次落盘截断头部。
      const localProbe = await snapshotPromise
      const current = sessions.value[sessionId]
      if (!current) return
      // 探针缺失且内存里还挂着未知的磁盘头部时，宁可不替换（保留窗口 + 头部偏移），
      // 也不用回放去覆盖一份我们无法度量、且确定还有更早历史的本地记录。
      const headUnverifiable = !localProbe && current.historyHeadCount > 0
      // 仅当 Agent 回放明确比本地快照更完整时，才用回放替换；否则保留已预热的本地尾部窗口
      if (
        replayedItems.length > 0 &&
        !headUnverifiable &&
        (!localProbe ||
          !shouldPreferLocalSnapshot(localProbe.completeness, localProbe.itemCount, replayedItems))
      ) {
        current.items = replayedItems
        current.historyHeadCount = 0
        finishStreaming(current)
      }
    } finally {
      reconcilingReplaySessions.delete(sessionId)
      if (replayLocalSnapshots.get(sessionId) === snapshotPromise) {
        replayLocalSnapshots.delete(sessionId)
      }
    }
  }

  /**
   * 从本地 `acp-chats/<sessionId>.jsonl` 秒开预加载会话历史：
   * - 若前端尚无该 session，先创建 `status: 'loading'` 的占位态并立即填入历史消息；
   * - 若已有该 session 且已有消息，不覆盖也不清空；
   * - 供主会话启动/切回时与后台 `remoteEnsureSession()` 并行，让历史在 <300ms 内首屏可见。
   */
  async function preloadLocalSnapshot(
    sessionId: string,
    meta?: {
      agentId?: string
      agentName?: string
      cwd?: string
      role?: AcpSessionDetail['role']
      title?: string
      firstPrompt?: string
      createdAt?: number
      updatedAt?: number
    }
  ): Promise<boolean> {
    if (!sessionId) return false
    const existing = sessions.value[sessionId]
    if (existing && existing.items.length > 0) return true

    const inflight = preloadingSnapshots.get(sessionId)
    if (inflight) return inflight

    const task = (async (): Promise<boolean> => {
      // 先创建或复用 loading 占位会话，避免视图层落入空态
      const state = existing ?? placeholderSession(sessionId)
      if (meta) {
        if (meta.agentId && !state.session.agentId) state.session.agentId = meta.agentId
        if (meta.agentName && !state.session.agentName) state.session.agentName = meta.agentName
        if (meta.cwd && !state.session.cwd) state.session.cwd = meta.cwd
        if (meta.role && !state.session.role) state.session.role = meta.role
        if (meta.title && !state.session.title && meta.role !== 'assistant-main') {
          state.session.title = meta.title
        }
        if (meta.firstPrompt && !state.session.firstPrompt) state.session.firstPrompt = meta.firstPrompt
        if (meta.createdAt) state.session.createdAt = meta.createdAt
        if (meta.updatedAt) state.session.updatedAt = meta.updatedAt
      }

      try {
        // 只拿尾部窗口（+ 整份快照的度量），避免把 8900+ 条历史全量灌进内存
        const saved = await window.electronAPI.acpLoadChatItemsWindow(sessionId, {
          tail: HISTORY_TAIL_ITEMS
        })
        const current = sessions.value[sessionId]
        if (!current) return false
        if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) {
          return current.items.length > 0
        }

        // 用快照里更完整的元信息补齐占位态，不覆盖已由主进程下发的字段
        if (!current.session.agentId && saved.agentId) current.session.agentId = saved.agentId
        if (!current.session.agentName) {
          current.session.agentName =
            saved.agentName ||
            configuredAgent(current.session.agentId)?.name ||
            current.session.agentId
        }
        if (!current.session.cwd && saved.cwd) current.session.cwd = saved.cwd
        if (!current.session.title && saved.title && current.session.role !== 'assistant-main') {
          current.session.title = saved.title
        }
        if (saved.updatedAt && saved.updatedAt > current.session.updatedAt) {
          current.session.updatedAt = saved.updatedAt
        }
        if (saved.usage && !current.session.usage) {
          current.session.usage = saved.usage
        }
        if (saved.metrics && current.metrics.turns === 0 && !current.metrics.lastStep) {
          current.metrics = saved.metrics
        }

        const normalized = normalizeReplayedItems(
          saved.items.map((item) => ({
            ...(item as unknown as ChatItem),
            replay: true
          }))
        )
        const probe: LocalSnapshotProbe = {
          completeness: saved.completeness,
          itemCount: saved.total,
          tail: normalized,
          headCount: saved.from
        }
        // 同步填充到 replayLocalSnapshots，避免紧接着到来的 session/load 再读一次盘
        replayLocalSnapshots.set(sessionId, Promise.resolve(probe))

        if (current.items.length === 0) {
          applyLocalSnapshotProbe(current, probe)
          finishStreaming(current)
          // 如果此时已经进入 session/load 回放但还没开缓冲，立即切入缓冲，避免后续 chunk 叠在快照后面
          if (replayingSessions.has(sessionId) && !replayBuffers.has(sessionId)) {
            replayBuffers.set(sessionId, [])
          }
        }
        return true
      } catch {
        return false
      } finally {
        preloadingSnapshots.delete(sessionId)
      }
    })()

    preloadingSnapshots.set(sessionId, task)
    return task
  }

  function applyUpdate(sessionId: string, update: SessionUpdate): void {
    const state = sessions.value[sessionId] ?? placeholderSession(sessionId)
    const isReplaying = replayingSessions.has(sessionId)
    const bufferedReplay = isReplaying ? replayBuffers.get(sessionId) : undefined
    const targetItems = bufferedReplay ?? state.items

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (!isReplaying && !state.currentTurnStartedAt) {
          state.currentTurnStartedAt = now()
        }
        const text = textOfUpdate(update)
        if (!text) return
        // 正文开始输出说明之前的思考阶段已经结束
        if (!bufferedReplay) finishStreamingThoughts(state)
        const last = targetItems[targetItems.length - 1]
        const messageId = (update as { messageId?: string | null }).messageId ?? undefined
        if (last && last.kind === 'agent' && last.streaming && (last.messageId ?? undefined) === messageId) {
          last.text += text
        } else {
          if (last && last.kind === 'agent') {
            last.streaming = false
            if (!last.endedAt) {
              last.endedAt = now()
              last.durationMs = Math.max(0, last.endedAt - last.at)
            }
          }
          targetItems.push({
            kind: 'agent',
            id: itemId(),
            at: now(),
            text,
            messageId,
            streaming: true,
            replay: isReplaying || undefined
          })
        }
        break
      }
      case 'agent_thought_chunk': {
        if (!isReplaying && !state.currentTurnStartedAt) {
          state.currentTurnStartedAt = now()
        }
        const text = textOfUpdate(update)
        if (!text) return
        if (!bufferedReplay) finishStreamingAgents(state)
        const last = targetItems[targetItems.length - 1]
        if (last && last.kind === 'thought' && last.streaming) {
          last.text += text
        } else {
          targetItems.push({ kind: 'thought', id: itemId(), at: now(), text, streaming: true })
        }
        break
      }
      case 'user_message_chunk': {
        // 出现在 session/load 回放或远程通道（QQ/飞书等）首条消息上屏时
        const text = textOfUpdate(update)
        if (!text) return
        const last = targetItems[targetItems.length - 1]
        if (last && last.kind === 'user') {
          last.text += text
        } else if (last && last.kind === 'notice' && last.wakeMeta?.detail !== undefined) {
          last.wakeMeta.detail += text
          const parsed = parseSystemWakeReplay(last.wakeMeta.detail)
          if (parsed) {
            last.text = parsed.summary
            last.wakeMeta = parsed
          }
        } else {
          const activeTurnStartedAt =
            !isReplaying &&
            state.promptInFlight &&
            state.currentTurnStartedAt &&
            Math.abs(now() - state.currentTurnStartedAt) < 15_000
              ? state.currentTurnStartedAt
              : undefined
          const itemAt = activeTurnStartedAt ?? now()
          const wakeMeta = parseSystemWakeReplay(text)
          if (wakeMeta) {
            targetItems.push({
              kind: 'notice',
              id: itemId(),
              at: itemAt,
              level: 'info',
              text: wakeMeta.summary,
              wakeMeta,
              ...(activeTurnStartedAt !== undefined ? { turnStartedAt: activeTurnStartedAt } : {})
            })
          } else {
            targetItems.push({
              kind: 'user',
              id: itemId(),
              at: itemAt,
              text,
              ...(activeTurnStartedAt !== undefined ? { turnStartedAt: activeTurnStartedAt } : {})
            })
          }
        }
        break
      }
      case 'tool_call': {
        if (!isReplaying && !state.currentTurnStartedAt) {
          state.currentTurnStartedAt = now()
        }
        // 工具开始调用时，先结束之前的思考和流式文本
        if (!bufferedReplay) {
          finishStreamingThoughts(state)
          finishStreamingAgents(state)
        }
        const existing = targetItems.find(
          (i): i is ToolChatItem => i.kind === 'tool' && i.toolCall.toolCallId === update.toolCallId
        )
        if (existing) {
          existing.toolCall = mergeToolCall(existing.toolCall, update)
          if ((existing.toolCall.status === 'completed' || existing.toolCall.status === 'failed') && !existing.endedAt) {
            existing.endedAt = now()
            existing.durationMs = Math.max(0, existing.endedAt - existing.at)
          }
        } else {
          const toolCall = { ...update } as ToolCall & { sessionUpdate?: string }
          delete (toolCall as { sessionUpdate?: string }).sessionUpdate
          const ts = now()
          const endedAt = (toolCall.status === 'completed' || toolCall.status === 'failed') ? ts : undefined
          targetItems.push({
            kind: 'tool',
            id: itemId(),
            at: ts,
            endedAt,
            durationMs: endedAt ? 0 : undefined,
            toolCall
          })
        }
        break
      }
      case 'tool_call_update': {
        const existing = targetItems.find(
          (i): i is ToolChatItem => i.kind === 'tool' && i.toolCall.toolCallId === update.toolCallId
        )
        if (existing) {
          existing.toolCall = mergeToolCall(existing.toolCall, update)
          if ((existing.toolCall.status === 'completed' || existing.toolCall.status === 'failed') && !existing.endedAt) {
            existing.endedAt = now()
            existing.durationMs = Math.max(0, existing.endedAt - existing.at)
          }
        } else {
          if (!isReplaying && !state.currentTurnStartedAt) {
            state.currentTurnStartedAt = now()
          }
          if (!bufferedReplay) {
            finishStreamingThoughts(state)
            finishStreamingAgents(state)
          }
          const toolCall = { ...update } as ToolCall & { sessionUpdate?: string }
          delete (toolCall as { sessionUpdate?: string }).sessionUpdate
          const ts = now()
          const endedAt = (toolCall.status === 'completed' || toolCall.status === 'failed') ? ts : undefined
          targetItems.push({
            kind: 'tool',
            id: itemId(),
            at: ts,
            endedAt,
            durationMs: endedAt ? 0 : undefined,
            toolCall
          })
        }
        break
      }
      case 'plan': {
        if (!isReplaying && !state.currentTurnStartedAt) {
          state.currentTurnStartedAt = now()
        }
        if (!bufferedReplay) {
          finishStreamingThoughts(state)
          finishStreamingAgents(state)
        }
        targetItems.push({ kind: 'plan', id: itemId(), at: now(), entries: update.entries })
        break
      }
      case 'available_commands_update': {
        state.session.availableCommands = update.availableCommands
        break
      }
      case 'current_mode_update': {
        const modes = state.session.modes
        if (modes) state.session.modes = { ...modes, currentModeId: update.currentModeId }
        break
      }
      case 'config_option_update': {
        state.session.configOptions = update.configOptions
        break
      }
      case 'session_info_update': {
        const info = update as { title?: string | null; updatedAt?: string | null }
        const isMain = state.session.role === 'assistant-main'
        if (!isMain && info.title !== undefined) state.session.title = info.title ?? undefined
        state.session.updatedAt = now()
        if (!isMain && info.title) syncTabTitle(sessionId, info.title)
        break
      }
      case 'usage_update': {
        const meta = (update._meta ?? null) as Record<string, unknown> | null
        const prev = state.session.usage
        const nonNegInt = (v: unknown): number | undefined =>
          typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined

        const totalInputTokens = nonNegInt(meta?.totalInputTokens) ?? prev?.totalInputTokens
        const totalOutputTokens = nonNegInt(meta?.totalOutputTokens) ?? prev?.totalOutputTokens
        const totalTokens =
          nonNegInt(meta?.totalTokens) ??
          (totalInputTokens !== undefined || totalOutputTokens !== undefined
            ? (totalInputTokens ?? 0) + (totalOutputTokens ?? 0)
            : prev?.totalTokens)
        const totalCalls = nonNegInt(meta?.totalCalls) ?? prev?.totalCalls
        const totalUncachedInputTokens =
          nonNegInt(meta?.totalUncachedInputTokens) ?? prev?.totalUncachedInputTokens
        const totalCacheReadTokens =
          nonNegInt(meta?.totalCacheReadTokens) ?? prev?.totalCacheReadTokens
        const totalCacheWriteTokens =
          nonNegInt(meta?.totalCacheWriteTokens) ?? prev?.totalCacheWriteTokens
        const totalThinkingTokens =
          nonNegInt(meta?.totalThinkingTokens) ?? prev?.totalThinkingTokens
        const totalTextOrToolTokens =
          nonNegInt(meta?.totalTextOrToolTokens) ?? prev?.totalTextOrToolTokens
        const lastStep =
          meta?.lastStep && typeof meta.lastStep === 'object' && !Array.isArray(meta.lastStep)
            ? (meta.lastStep as AcpStepMetrics)
            : prev?.lastStep

        state.session.usage = {
          used: update.used,
          size: update.size,
          cost: update.cost,
          ...(meta ? { _meta: meta as AcpUsageMeta } : prev?._meta ? { _meta: prev._meta } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
          ...(totalOutputTokens !== undefined ? { totalOutputTokens } : {}),
          ...(totalCalls !== undefined ? { totalCalls } : {}),
          ...(totalUncachedInputTokens !== undefined ? { totalUncachedInputTokens } : {}),
          ...(totalCacheReadTokens !== undefined ? { totalCacheReadTokens } : {}),
          ...(totalCacheWriteTokens !== undefined ? { totalCacheWriteTokens } : {}),
          ...(totalThinkingTokens !== undefined ? { totalThinkingTokens } : {}),
          ...(totalTextOrToolTokens !== undefined ? { totalTextOrToolTokens } : {}),
          ...(lastStep ? { lastStep } : {})
        }

        const turnStepCount = nonNegInt(meta?.turnStepCount)
        const turnUncachedInputTokens = nonNegInt(meta?.turnUncachedInputTokens)
        const turnCacheReadTokens = nonNegInt(meta?.turnCacheReadTokens)
        const turnCacheWriteTokens = nonNegInt(meta?.turnCacheWriteTokens)
        const turnThinkingTokens = nonNegInt(meta?.turnThinkingTokens)
        const turnTextOrToolTokens = nonNegInt(meta?.turnTextOrToolTokens)
        if (
          turnStepCount !== undefined ||
          turnUncachedInputTokens !== undefined ||
          turnCacheReadTokens !== undefined ||
          turnCacheWriteTokens !== undefined ||
          lastStep
        ) {
          state.liveTurnUsage = {
            ...(turnStepCount !== undefined ? { stepCount: turnStepCount } : {}),
            ...(turnUncachedInputTokens !== undefined ? { uncachedInputTokens: turnUncachedInputTokens } : {}),
            ...(turnCacheReadTokens !== undefined ? { cacheReadTokens: turnCacheReadTokens } : {}),
            ...(turnCacheWriteTokens !== undefined ? { cacheWriteTokens: turnCacheWriteTokens } : {}),
            ...(turnThinkingTokens !== undefined ? { thinkingTokens: turnThinkingTokens } : {}),
            ...(turnTextOrToolTokens !== undefined ? { textOrToolTokens: turnTextOrToolTokens } : {}),
            ...(lastStep ? { lastStep } : {})
          }
        }

        state.metrics = {
          ...state.metrics,
          ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
          ...(totalOutputTokens !== undefined ? { totalOutputTokens } : {}),
          ...(totalCalls !== undefined ? { totalCalls } : {}),
          ...(totalUncachedInputTokens !== undefined ? { totalUncachedInputTokens } : {}),
          ...(totalCacheReadTokens !== undefined ? { totalCacheReadTokens } : {}),
          ...(totalCacheWriteTokens !== undefined ? { totalCacheWriteTokens } : {}),
          ...(totalThinkingTokens !== undefined ? { totalThinkingTokens } : {}),
          ...(totalTextOrToolTokens !== undefined ? { totalTextOrToolTokens } : {}),
          ...(lastStep ? { lastStep } : {})
        }
        break
      }
    }
    if (!replayingSessions.has(sessionId)) {
      scheduleSaveChat(sessionId)
    }
  }

  /* ------------------------------ 数据加载 ---------------------------- */

  async function refreshConfig(): Promise<void> {
    config.value = await window.electronAPI.acpGetConfig()
  }

  async function saveConfig(patch: Partial<AcpConfig>): Promise<void> {
    config.value = await window.electronAPI.acpSetConfig(patch)
    await refreshAgents()
  }

  async function restoreDefaultAgents(): Promise<void> {
    config.value = await window.electronAPI.acpRestoreDefaultAgents()
    await refreshAgents()
  }

  async function refreshAgents(): Promise<void> {
    agents.value = await window.electronAPI.acpGetAgents()
  }

  async function refreshHistory(): Promise<void> {
    history.value = await window.electronAPI.acpListHistory()
  }

  async function fetchRegistry(): Promise<AcpRegistryAgent[]> {
    registry.value = await window.electronAPI.acpGetRegistry()
    return registry.value
  }

  async function listRemoteSessions(agentId: string, cwd?: string): Promise<AcpRemoteSession[]> {
    try {
      return await window.electronAPI.acpListSessions(agentId, cwd)
    } catch {
      return []
    }
  }

  /* ------------------------------ 会话操作 ---------------------------- */

  function defaultCwd(): string | undefined {
    if (config.value.defaultWorkingDirectory) return config.value.defaultWorkingDirectory
    return useProjectStore().activeProject?.path
  }

  async function createSession(
    agentId: string,
    cwd?: string,
    targetGroupId?: string,
    targetProjectId?: string,
    options?: { reuseTab?: boolean }
  ): Promise<AcpSessionDetail> {
    const detail = await window.electronAPI.acpCreateSession(agentId, cwd ?? defaultCwd())
    ensureSessionState(detail)
    await refreshAgents()
    void refreshHistory()
    // Mir 工作区（mir-workspace）视为单例 Agent 面板：默认复用已有 acp-chat tab 就地改绑新会话。
    // forkSession 显式传 reuseTab:false，保住源会话的视图不被抢走。
    const reuseTab = options?.reuseTab !== false
    if (!(reuseTab && (await reuseMirWorkspaceChatTab(detail.sessionId, targetGroupId, targetProjectId)))) {
      await openChatTab(detail.sessionId, targetGroupId, targetProjectId)
    }
    return detail
  }

  /** 解析首选/默认启用的 Agent ID */
  function resolveDefaultAgentId(): string | null {
    if (!config.value.agents.length) return null
    const enabled = config.value.agents.filter((a) => a.enabled)
    const pool = enabled.length > 0 ? enabled : config.value.agents
    const preferred =
      pool.find((a) => runtimeFor(a.id)?.status === 'ready') ??
      pool.find((a) => a.id === 'mir-harness') ??
      pool[0]
    return preferred?.id ?? null
  }

  /** 在指定目录（默认当前激活项目）一键用默认 Agent 新建会话并打开聊天 Tab */
  async function startQuickSession(
    cwd?: string,
    targetGroupId?: string,
    targetProjectId?: string
  ): Promise<AcpSessionDetail | null> {
    if (!initialized.value) await init()
    const agentId = resolveDefaultAgentId()
    if (!agentId) return null
    return createSession(agentId, cwd, targetGroupId, targetProjectId)
  }

  async function loadSession(
    agentId: string,
    sessionId: string,
    cwd?: string,
    options?: { activate?: boolean; projectId?: string }
  ): Promise<AcpSessionDetail> {
    const placeholder = placeholderSession(sessionId)
    placeholder.loading = true
    replayingSessions.add(sessionId)
    // 本地聊天记录可能比 Agent 回放更完整（老会话无工具卡片、或历史曾被截断），先留一份快照探针
    const localProbe = await ensureReplayLocalSnapshot(sessionId)
    // projectId 必须透传：占位会话的 cwd 此刻还是空串，openChatTab 只能靠 cwd 最长前缀匹配，
    // 嵌套项目 / 非激活项目重开时会匹配到别的项目 → 另建一个同 sessionId 的重复 Tab。
    const tab = await openChatTab(sessionId, undefined, options?.projectId, options)
    try {
      const detail = await window.electronAPI.acpLoadSession(agentId, sessionId, cwd ?? defaultCwd())
      ensureSessionState(detail)
      placeholder.loading = false
      // 回放出来的消息不会收到 prompt-end，这里补一次收尾，避免最后一个气泡一直停在「输出中」
      finishStreaming(placeholder)
      // 本地全文不逊于回放结果时优先保留本地全文，绝不用更短的回放覆盖本地记录
      if (
        localProbe &&
        shouldPreferLocalSnapshot(localProbe.completeness, localProbe.itemCount, placeholder.items)
      ) {
        applyLocalSnapshotProbe(placeholder, localProbe)
        finishStreaming(placeholder)
      }
      if (tab) void useTabStore().renameTab(tab.projectId, tab.id, detail.title || detail.agentName || 'ACP')
      void refreshHistory()
      return detail
    } catch (e) {
      placeholder.loading = false
      // 加载失败：会话没挂上，状态回退为 closed，让视图层显示「已断开」而不是永远转圈；
      // Tab 本身必须保留（历史 / 本地快照还在，用户还能浏览记录并手动重试）。
      placeholder.session = { ...placeholder.session, status: 'closed' }
      // Agent 起不来 / 不支持 load 时，至少把本地完整记录（含工具卡片）摆出来
      if (localProbe) {
        applyLocalSnapshotProbe(placeholder, localProbe)
        finishStreaming(placeholder)
        pushNotice(placeholder, 'warn', i18n.global.t('acp.notice.loadFailed', { error: (e as Error).message }))
        return placeholder.session
      }
      pushNotice(placeholder, 'error', i18n.global.t('acp.notice.loadFailed', { error: (e as Error).message }))
      throw e
    } finally {
      replayingSessions.delete(sessionId)
      replayLocalSnapshots.delete(sessionId)
    }
  }

  async function resumeSession(agentId: string, sessionId: string, cwd?: string): Promise<AcpSessionDetail> {
    const detail = await window.electronAPI.acpResumeSession(agentId, sessionId, cwd ?? defaultCwd())
    ensureSessionState(detail)
    await openChatTab(detail.sessionId)
    return detail
  }

  async function closeSession(sessionId: string): Promise<void> {
    await window.electronAPI.acpCloseSession(sessionId)
    dropSession(sessionId)
    closeSessionTabs(sessionId)
  }

  async function disconnectAgent(agentId: string): Promise<void> {
    await window.electronAPI.acpDisconnectAgent(agentId)
    for (const [id, state] of Object.entries(sessions.value)) {
      if (state.session.agentId === agentId) {
        // 断连只丢弃内存会话，**不关 Tab**：会话历史还在，Tab 回落「可恢复」空态，
        // 用户可以重新连上 Agent 后点「恢复此会话」接着聊。
        dropSession(id)
      }
    }
    await refreshAgents()
  }

  /* ---------------------- 重启后恢复历史 Tab ---------------------- */

  /**
   * 反查一个会话的恢复元信息（agentId / cwd / role / title…）。
   *
   * 主进程重启后 `sessionManager.sessions` 是空的，渲染器只剩一个「带着 sessionId 的 Tab」，
   * 所以只能靠 acp-history 把 agentId / cwd 反查回来；历史里没有（被裁掉 / 从没写过）时
   * 兜底用 Tab 所属项目的目录 + 当前默认启用的 Agent。
   */
  function restoreMetaFor(sessionId: string, projectId?: string) {
    const entry = history.value.find((h) => h.sessionId === sessionId)
    const projectStore = useProjectStore()
    const project =
      (projectId ? projectStore.projects.find((p) => p.id === projectId) : undefined) ??
      projectStore.activeProject ??
      projectStore.projects[0]
    const agentId = entry?.agentId || resolveDefaultAgentId() || ''
    const cwd = entry?.cwd || project?.path || defaultCwd() || ''
    return {
      sessionId,
      agentId,
      agentName: configuredAgent(agentId)?.name ?? agentId,
      cwd,
      role: entry?.role,
      title: entry?.title,
      firstPrompt: entry?.firstPrompt,
      createdAt: entry?.createdAt,
      updatedAt: entry?.lastActiveAt,
      /** true 表示 agentId / cwd 确实是从 acp-history 反查到的（而非兑底推算） */
      fromHistory: Boolean(entry)
    }
  }

  /** 该 Tab 此刻是否「看得见」：属于当前激活项目，且是所在分屏的激活 Tab */
  function isTabVisibleForRestore(tabId: string, projectId: string): boolean {
    const tabStore = useTabStore()
    const projectStore = useProjectStore()
    if (projectStore.activeProjectId !== projectId) return false
    const groups = tabStore.tabGroups[projectId] ?? {}
    for (const group of Object.values(groups)) {
      if (group.activeTabId === tabId) return true
    }
    return false
  }

  /**
   * 把单个「历史遗留的 acp-chat Tab」重新挂回会话（懒挂载入口，幂等）。
   *
   * 1. 先 `preloadLocalSnapshot()` 秒开本地快照（<300ms 出历史，不拉起任何 Agent 进程）；
   * 2. 再让主进程真正 `loadSession()`（不抢焦点）；
   * 3. 失败时**保留 Tab**并回落本地快照只读浏览，且同一 sessionId 不再自动重试。
   */
  async function restoreTabSession(
    sessionId: string,
    options?: { projectId?: string; activate?: boolean }
  ): Promise<AcpSessionDetail | null> {
    if (!sessionId) return null
    const inflight = restoreInFlight.get(sessionId)
    if (inflight) return inflight
    if (restoreAttempted.has(sessionId)) return null
    const existing = sessions.value[sessionId]
    // 已经挂在活着的 Agent 上（active / idle / interrupted）就不重复 load；
    // 只有 loading（占位 / 本地快照）与 closed（上次失败或未挂载）才需要恢复。
    if (existing && existing.session.status !== 'loading' && existing.session.status !== 'closed') {
      return existing.session
    }
    const meta = restoreMetaFor(sessionId, options?.projectId)
    if (!meta.agentId) {
      // 一个可用的 Agent 都没有：绝不能把 Tab 的占位永久停在 loading 转圈。
      // 收敛为「可恢复空态」并记入 restoreAttempted，避免每次可见性变化都反复尝试。
      restoreAttempted.add(sessionId)
      // 本地快照可能已在飞（restoreTabs 里预热的那个）：等它落盘完再决定收敛成哪种空态
      await preloadLocalSnapshot(sessionId, meta)
      const state = sessions.value[sessionId]
      if (state && state.items.length > 0) {
        // 本地快照已经秒开出来了：保留只读浏览，状态回落 closed（可手动重试）
        state.loading = false
        state.session = { ...state.session, status: 'closed' }
        pushNotice(state, 'warn', i18n.global.t('acp.noAgentConfigured'))
      } else {
        // 没有任何可浏览内容：撤掉 loading 占位，让视图回落「可恢复空态」（带「恢复此会话」）
        dropSession(sessionId)
      }
      return null
    }
    const task = (async (): Promise<AcpSessionDetail | null> => {
      await preloadLocalSnapshot(sessionId, meta)
      try {
        return await loadSession(meta.agentId, sessionId, meta.cwd, {
          activate: options?.activate === true,
          // Tab 已知所属项目：嵌套项目时不能只靠 cwd 最长前缀去猜（会命中父/兄弟项目）
          projectId: options?.projectId
        })
      } catch {
        // 恢复失败：绝不关 Tab（loadSession 内部已回落本地快照并置为 closed）
        return null
      }
    })()
    restoreInFlight.set(sessionId, task)
    try {
      return await task
    } finally {
      restoreInFlight.delete(sessionId)
      restoreAttempted.add(sessionId)
    }
  }

  /**
   * 重启后把「历史遗留的 acp-chat Tab」批量重新挂回会话。
   *
   * 策略：
   * - 所有 Tab 先秒开本地快照（历史 <300ms 可见，**不拉起任何 Agent 进程**）；
   * - 只有「当前激活项目里当前可见的那个 Tab」立即 loadSession，
   *   其余在用户点开（Tab 变为可见）时由 `restoreTabSession()` 懒挂载；
   * - 同一 sessionId 只尝试一次，防重入。
   */
  async function restoreTabs(): Promise<{ total: number; restored: number }> {
    if (!initialized.value) await init()
    const tabStore = useTabStore()
    const projectStore = useProjectStore()
    if (!history.value.length) {
      try {
        await refreshHistory()
      } catch {
        /* 历史拿不到时走项目目录 + 默认 Agent 兑底 */
      }
    }
    const pending: Array<{ sessionId: string; projectId: string; visible: boolean }> = []
    const seen = new Set<string>()
    for (const project of projectStore.projects) {
      for (const tab of tabStore.getAllTabs(project.id)) {
        if (tab.type !== 'acp-chat' || !tab.acpSessionId) continue
        const sid = tab.acpSessionId
        if (seen.has(sid)) continue
        seen.add(sid)
        // 主进程里还活着的会话（init 快照已带回来）无需恢复
        if (sessions.value[sid]) continue
        pending.push({
          sessionId: sid,
          projectId: project.id,
          visible: isTabVisibleForRestore(tab.id, project.id)
        })
      }
    }
    // a) 全部先秒开本地快照（纯读盘，不启动 Agent）
    for (const item of pending) {
      void preloadLocalSnapshot(item.sessionId, restoreMetaFor(item.sessionId, item.projectId))
    }
    // b) 只对当前可见的那一个真正 loadSession
    let restored = 0
    for (const item of pending) {
      if (!item.visible) continue
      const detail = await restoreTabSession(item.sessionId, {
        projectId: item.projectId,
        activate: false
      })
      if (detail) restored += 1
    }
    return { total: pending.length, restored }
  }

  async function forgetSession(agentId: string, sessionId: string): Promise<void> {
    await window.electronAPI.acpForgetSession(agentId, sessionId)
    await refreshHistory()
  }

  /** 归档 / 取消归档一条历史会话（归档后仍保留在历史里，只是不计入「活跃会话数」） */
  async function archiveSession(agentId: string, sessionId: string, archived: boolean): Promise<void> {
    await window.electronAPI.acpArchiveSession(agentId, sessionId, archived)
    await refreshHistory()
  }

  async function authenticate(agentId: string, methodId: string): Promise<void> {
    await window.electronAPI.acpAuthenticate(agentId, methodId)
  }

  /* ------------------------------ 对话操作 ---------------------------- */

  function formatDeliveredText(delivered: AcpQueuedInputItem): string {
    const raw = delivered.text ?? ''
    if (delivered.channel === 'desktop' || delivered.channel === 'system') {
      return raw
    }
    const label =
      delivered.channelLabel ||
      (delivered.channel === 'qq'
        ? 'QQ'
        : delivered.channel === 'feishu'
          ? '飞书'
          : delivered.channel === 'wechat'
            ? '微信'
            : delivered.channel === 'telegram'
              ? 'Telegram'
              : delivered.channel === 'web'
                ? 'Web'
                : '')
    return label ? (raw ? `[${label}] ${raw}` : `[${label}]`) : raw
  }

  function removeUserItemByInput(state: AcpSessionState, inputId: string): UserChatItem | undefined {
    const idx = state.items.findIndex((i) => i.kind === 'user' && i.inputId === inputId)
    if (idx < 0) return undefined
    const [removed] = state.items.splice(idx, 1)
    return removed as UserChatItem
  }

  /**
   * 发一条消息。任何时候都能发：
   * - 空闲时即时上屏（若竞态下后端返回非 started，则撤回并转入队列条）；
   * - 忙碌时不提前插入对话流，先放入输入框上方队列条，待真正出队送达后再插入对话流。
   */
  async function sendPrompt(
    sessionId: string,
    text: string,
    attachments: { uri: string; name: string; mimeType?: string }[] = [],
    images: { data: string; mimeType: string; name?: string }[] = [],
    mode: AcpInputMode = 'auto'
  ): Promise<void> {
    const state = sessions.value[sessionId]
    const trimmed = text.trim()
    if (!state) return
    if (!trimmed && attachments.length === 0 && images.length === 0) return

    const blocks: AcpPromptBlock[] = []
    if (trimmed) blocks.push({ type: 'text', text: trimmed })
    for (const a of attachments) {
      blocks.push({ type: 'resource_link', uri: a.uri, name: a.name, mimeType: a.mimeType })
    }
    for (const img of images) {
      blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType, name: img.name })
    }

    const inputId = itemId()
    const sentAt = now()
    const wasBusy = state.promptInFlight

    if (!wasBusy) {
      state.items.push({
        kind: 'user',
        id: itemId(),
        at: sentAt,
        text: trimmed,
        images: images.length ? images : undefined,
        inputId,
        delivery: 'pending',
        turnStartedAt: sentAt
      })
      state.promptInFlight = true
      state.currentTurnStartedAt = sentAt
      if (state.items.filter((i) => i.kind === 'user').length === 1) {
        state.session.firstPrompt = trimmed || '[Image]'
      }
      scheduleSaveChat(sessionId)
    } else {
      state.queuedItems.push({
        inputId,
        text: trimmed,
        images: images.length ? images : undefined,
        source: 'user',
        channel: 'desktop',
        disposition: mode === 'preempt' ? 'preempted' : 'deferred',
        at: sentAt
      })
      state.queuedInputs = state.queuedItems.length
    }

    try {
      const result = await window.electronAPI.acpSubmitInput(sessionId, blocks, mode, inputId)
      if (!wasBusy) {
        if (result.disposition === 'started') {
          const item = findUserItemByInput(state, inputId)
          if (item) {
            item.delivery = item.delivery === 'delivered' ? 'delivered' : 'acked'
            item.disposition = result.disposition
            if (result.note) item.ackNote = result.note
          }
          scheduleSaveChat(sessionId)
        } else {
          // 竞态：发送瞬间会话变忙；仅当原气泡仍在且未送达且非硬打断时，才撤回并转入队列条
          const existing = findUserItemByInput(state, inputId)
          if (existing && existing.delivery !== 'delivered' && result.disposition !== 'preempted') {
            removeUserItemByInput(state, inputId)
            if (state.currentTurnStartedAt === sentAt) {
              state.promptInFlight = false
              state.currentTurnStartedAt = undefined
            }
            if (!state.queuedItems.some((q) => q.inputId === inputId)) {
              state.queuedItems.push({
                inputId,
                text: trimmed,
                images: images.length ? images : undefined,
                source: 'user',
                channel: 'desktop',
                disposition: result.disposition,
                at: sentAt
              })
              state.queuedInputs = state.queuedItems.length
            }
          }
          scheduleSaveChat(sessionId)
        }
      } else {
        if (result.disposition === 'started') {
          // 竞态：发送瞬间会话刚空闲，从队列条移出并上屏
          const qIdx = state.queuedItems.findIndex((q) => q.inputId === inputId)
          if (qIdx >= 0) state.queuedItems.splice(qIdx, 1)
          state.queuedInputs = state.queuedItems.length
          if (!findUserItemByInput(state, inputId)) {
            state.items.push({
              kind: 'user',
              id: itemId(),
              at: sentAt,
              text: trimmed,
              images: images.length ? images : undefined,
              inputId,
              delivery: 'acked',
              disposition: result.disposition,
              ...(result.note ? { ackNote: result.note } : {})
            })
            if (state.items.filter((i) => i.kind === 'user').length === 1) {
              state.session.firstPrompt = trimmed || '[Image]'
            }
          }
          scheduleSaveChat(sessionId)
        } else if (result.disposition === 'preempted') {
          // 硬打断：仅移除当前 preempted 条目，其余排队项保留并由权威 input-queue 快照同步
          state.queuedItems = state.queuedItems.filter((q) => q.inputId !== inputId)
          state.queuedInputs = state.queuedItems.length
        } else {
          const queuedEntry = state.queuedItems.find((q) => q.inputId === inputId)
          if (queuedEntry) queuedEntry.disposition = result.disposition
          state.queuedInputs = Math.max(state.queuedItems.length, state.queuedInputs)
        }
      }
    } catch (e) {
      if (!wasBusy) {
        const item = findUserItemByInput(state, inputId)
        if (item) {
          item.delivery = 'acked'
          if (item.turnStartedAt === sentAt) item.turnStartedAt = undefined
        }
        if (state.currentTurnStartedAt === sentAt) {
          state.promptInFlight = false
          state.currentTurnStartedAt = undefined
        }
      } else {
        const qIdx = state.queuedItems.findIndex((q) => q.inputId === inputId)
        if (qIdx >= 0) state.queuedItems.splice(qIdx, 1)
        state.queuedInputs = state.queuedItems.length
      }
      pushNotice(state, 'error', i18n.global.t('acp.notice.sendFailed', { error: (e as Error).message }))
      scheduleSaveChat(sessionId)
    }
  }

  /** 撤回还没送达模型的插话 */
  async function withdrawInputs(sessionId: string): Promise<void> {
    const state = sessions.value[sessionId]
    if (!state) return
    try {
      const { withdrawn } = await window.electronAPI.acpWithdrawInputs(sessionId)
      state.queuedInputs = 0
      state.queuedItems = []
      for (let i = state.items.length - 1; i >= 0; i -= 1) {
        const item = state.items[i]
        if (
          item.kind === 'user' &&
          item.delivery !== 'delivered' &&
          withdrawn.some((text) => text && item.text.includes(text))
        ) {
          item.ackNote = i18n.global.t('acp.composer.withdrawn', '已撤回')
          item.disposition = undefined
        }
      }
      scheduleSaveChat(sessionId)
    } catch (e) {
      pushNotice(state, 'error', i18n.global.t('acp.notice.sendFailed', { error: (e as Error).message }))
    }
  }

  /** 移除单条排队消息 */
  async function removeQueuedInput(sessionId: string, inputId: string): Promise<AcpQueueActionResult> {
    try {
      return await window.electronAPI.acpRemoveQueuedInput(sessionId, inputId)
    } catch {
      return { ok: false, reason: 'session_missing' }
    }
  }

  /** 更新单条排队消息文本 */
  async function updateQueuedInput(
    sessionId: string,
    inputId: string,
    text: string
  ): Promise<AcpQueueActionResult> {
    try {
      return await window.electronAPI.acpUpdateQueuedInput(sessionId, inputId, text)
    } catch {
      return { ok: false, reason: 'session_missing' }
    }
  }

  /** 重排排队消息顺序 */
  async function reorderQueuedInputs(
    sessionId: string,
    orderedInputIds: string[]
  ): Promise<AcpQueueActionResult> {
    try {
      return await window.electronAPI.acpReorderQueuedInputs(sessionId, orderedInputIds)
    } catch {
      return { ok: false, reason: 'session_missing' }
    }
  }

  /** 原子插队立即发送指定排队消息 */
  async function promoteQueuedInput(
    sessionId: string,
    inputId: string
  ): Promise<AcpQueueActionResult> {
    try {
      return await window.electronAPI.acpPromoteQueuedInput(sessionId, inputId)
    } catch {
      return { ok: false, reason: 'session_missing' }
    }
  }

  /** 设置/释放排队消息的原地编辑锁 */
  async function setQueuedInputEditing(
    sessionId: string,
    inputId: string,
    editing: boolean
  ): Promise<AcpQueueActionResult> {
    try {
      return await window.electronAPI.acpSetQueuedInputEditing(sessionId, inputId, editing)
    } catch {
      return { ok: false, reason: 'session_missing' }
    }
  }

  async function openLocalHistory(entry: {
    sessionId: string
    agentId: string
    agentName?: string
    title?: string
    cwd?: string
    createdAt?: number
    lastActiveAt?: number
    /** Tab 已知所属项目：透传给 openChatTab，避免嵌套项目按 cwd 匹配出重复 Tab */
    projectId?: string
  }): Promise<boolean> {
    // 与 preloadLocalSnapshot 一致：只取尾部窗口，更早历史由「加载更早消息」按需翻页
    const saved = await window.electronAPI.acpLoadChatItemsWindow(entry.sessionId, {
      tail: HISTORY_TAIL_ITEMS
    })
    if (!saved || saved.items.length === 0) return false
    const detail: AcpSessionDetail = {
      sessionId: entry.sessionId,
      agentId: entry.agentId || saved.agentId,
      agentName: entry.agentName || saved.agentName || entry.agentId,
      cwd: entry.cwd || saved.cwd || '',
      title: entry.title || saved.title,
      createdAt: entry.createdAt ?? saved.updatedAt,
      updatedAt: entry.lastActiveAt ?? saved.updatedAt,
      status: 'closed',
      supportsLoad: Boolean(runtimeFor(entry.agentId)?.capabilities?.loadSession),
      supportsResume: Boolean(runtimeFor(entry.agentId)?.capabilities?.resumeSession),
      ...(saved.usage ? { usage: saved.usage } : {})
    }
    const state = ensureSessionState(detail)
    if (saved.usage && !state.session.usage) {
      state.session.usage = saved.usage
    }
    if (saved.metrics) {
      state.metrics = saved.metrics
    }
    state.items = normalizeReplayedItems(
      saved.items.map((item) => ({
        ...(item as unknown as ChatItem),
        replay: true
      }))
    )
    state.historyHeadCount = saved.from
    await openChatTab(entry.sessionId, undefined, entry.projectId)
    return true
  }

  /**
   * 向前加载更早的本地历史（聊天页「加载更早消息」按需调用）。
   * 从磁盘只读 [from, to) 区间并 prepend 到 `state.items` 头部，返回本次新增条数。
   */
  async function loadEarlierHistory(
    sessionId: string,
    limit: number = HISTORY_PAGE_ITEMS
  ): Promise<number> {
    const state = sessions.value[sessionId]
    if (!state) return 0
    // 回放/对齐期间历史正在被覆盖，不做翻页
    if (replayingSessions.has(sessionId) || reconcilingReplaySessions.has(sessionId)) return 0
    const headCount = state.historyHeadCount
    if (headCount <= 0) return 0
    const want = Math.max(1, Math.min(Math.floor(limit) || HISTORY_PAGE_ITEMS, headCount))
    const from = headCount - want
    const to = headCount
    try {
      const win = await window.electronAPI.acpLoadChatItemsWindow(sessionId, { from, to })
      if (!win || win.items.length === 0) {
        // 快照被删/变短：没有更多可载入的历史了，收敛偏移量避免无限翻页
        state.historyHeadCount = 0
        return 0
      }
      const current = sessions.value[sessionId]
      if (!current) return 0
      const older = normalizeReplayedItems(
        win.items.map((item) => ({
          ...(item as unknown as ChatItem),
          replay: true
        }))
      )
      current.items = [...older, ...current.items]
      // 已载入的窗口往前扩到 from；剩下的偏移仍然是 from
      current.historyHeadCount = from
      return older.length
    } catch {
      return 0
    }
  }

  async function searchChats(query: string): Promise<AcpChatSearchResult[]> {
    return window.electronAPI.acpSearchChats(query)
  }

  /** 基于当前会话上下文创建分支会话 */
  async function forkSession(sessionId: string): Promise<AcpSessionDetail | null> {
    const source = sessions.value[sessionId]
    if (!source) return null
    const detail = await createSession(source.session.agentId, source.session.cwd || defaultCwd(), undefined, undefined, { reuseTab: false })
    const recentSummary = source.items
      .filter((i): i is UserChatItem | AgentChatItem => i.kind === 'user' || i.kind === 'agent')
      .slice(-8)
      .map((i) => `[${i.kind === 'user' ? 'User' : 'Assistant'}]: ${i.text.slice(0, 300)}`)
      .join('\n\n')
    const target = sessions.value[detail.sessionId]
    if (target && recentSummary) {
      pushNotice(
        target,
        'info',
        i18n.global.t('acp.notice.branchedFrom', {
          title: source.session.title || source.session.sessionId.slice(0, 8)
        })
      )
      await sendPrompt(
        detail.sessionId,
        `这是从上一个会话分支出来的新会话。以下是之前对话的上下文摘要，请了解后等待我的进一步指令：\n\n${recentSummary}`
      )
    }
    return detail
  }

  async function cancelPrompt(sessionId: string): Promise<void> {
    await window.electronAPI.acpCancelPrompt(sessionId)
  }

  async function refreshAgentMonitor(): Promise<AgentMonitorEntry[]> {
    const entries = await window.electronAPI.acpAgentMonitorList()
    monitorEntries.value = entries
    return entries
  }

  async function retryAgentNow(sessionId: string): Promise<AgentRetryNowResult> {
    const res = await window.electronAPI.acpAgentRetryNow(sessionId)
    void refreshAgentMonitor().catch(() => undefined)
    return res
  }

  async function respondPermission(requestId: string, optionId: string | null): Promise<void> {
    await window.electronAPI.acpRespondPermission(requestId, optionId)
    for (const state of Object.values(sessions.value)) {
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== requestId)
    }
  }

  async function setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<void> {
    const options = await window.electronAPI.acpSetConfigOption(sessionId, configId, value)
    const state = sessions.value[sessionId]
    if (state) state.session.configOptions = options
  }

  async function setMode(sessionId: string, modeId: string): Promise<void> {
    await window.electronAPI.acpSetMode(sessionId, modeId)
    const state = sessions.value[sessionId]
    if (state?.session.modes) {
      state.session.modes = { currentModeId: modeId, availableModes: state.session.modes.availableModes }
    }
  }

  /**
   * 从主进程重新同步单个会话的详情（模式 / 模型 / 推理强度）。
   *
   * 某些路径下渲染进程手里的会话是占位或旧快照（例如 tab 恢复、事件乱序），
   * header 就会因为缺 modes / configOptions 而不显示任何控件；这里直接回主进程取最新的一份。
   */
  async function refreshSession(sessionId: string): Promise<void> {
    const state = sessions.value[sessionId]
    if (!state) return
    try {
      const snapshot = await window.electronAPI.acpGetState()
      const detail = snapshot.sessions.find((s) => s.sessionId === sessionId)
      if (!detail) return
      state.session = { ...state.session, ...detail }
    } catch {
      // 同步失败就保持现状：控件不显示比显示错值好
    }
  }

  async function setModel(sessionId: string, modelId: string): Promise<void> {
    await window.electronAPI.acpSetModel(sessionId, modelId)
  }

  /* ------------------------------ Tab 关联 ---------------------------- */

  /** 解析聊天 Tab 归属项目：显式 targetProjectId 优先，其次按 session cwd 最长前缀，再回落激活项目 / 首个项目。 */
  function resolveChatProject(sessionId: string, targetProjectId?: string): Project | null {
    const projectStore = useProjectStore()
    const state = sessions.value[sessionId]
    const sessionCwd = state?.session.cwd
    const matchedByCwd = sessionCwd
      ? [...projectStore.projects]
          .sort((a, b) => b.path.length - a.path.length)
          .find((p) => sessionCwd === p.path || sessionCwd.startsWith(`${p.path}/`))
      : undefined
    return (
      (targetProjectId ? projectStore.projects.find((p) => p.id === targetProjectId) : undefined) ??
      matchedByCwd ??
      projectStore.activeProject ??
      projectStore.projects[0] ??
      null
    )
  }

  /**
   * Mir 工作区（mir-workspace）单例 Agent 面板：复用该工作区已有的 acp-chat 标签，
   * 把它的 acpSessionId / 标题就地改绑到新会话并激活。
   *
   * - 只对 `MIR_WORKSPACE_PROJECT_ID` 生效；普通项目返回 false，保持「一会话一 tab」不变；
   * - 工作区里还没有 acp-chat 标签时返回 false，由调用方走 openChatTab 正常新建；
   * - 优先复用当前激活的 acp-chat 标签，否则取 lastAccessedAt 最大的一个。
   */
  async function reuseMirWorkspaceChatTab(
    sessionId: string,
    targetGroupId?: string,
    targetProjectId?: string
  ): Promise<boolean> {
    const project = resolveChatProject(sessionId, targetProjectId)
    if (!project || project.id !== MIR_WORKSPACE_PROJECT_ID) return false
    const tabStore = useTabStore()
    const chatTabs = tabStore.getAllTabs(project.id).filter((tab) => tab.type === 'acp-chat')
    if (chatTabs.length === 0) return false
    const activeTab = tabStore.getActiveTab(project.id)
    const target =
      (activeTab && activeTab.type === 'acp-chat' ? activeTab : null) ??
      [...chatTabs].sort((a, b) => (b.lastAccessedAt ?? 0) - (a.lastAccessedAt ?? 0))[0]
    if (!target) return false
    const detail = sessions.value[sessionId]?.session
    if (targetGroupId) tabStore.focusPane(project.id, targetGroupId)
    await tabStore.updateTab(project.id, target.id, {
      acpSessionId: sessionId,
      title: detail?.agentName || detail?.agentId || 'ACP'
    })
    await tabStore.setActiveTab(project.id, target.id)
    return true
  }

  /** 打开（或激活）某会话对应的聊天 Tab。返回被打开的 Tab。 */
  async function openChatTab(
    sessionId: string,
    targetGroupId?: string,
    targetProjectId?: string,
    options?: { activate?: boolean }
  ) {
    const tabStore = useTabStore()
    // 重启恢复路径传 activate:false：只把 Tab 找出来/建出来，不抢用户当前焦点
    const activate = options?.activate !== false
    const state = sessions.value[sessionId]
    const project = resolveChatProject(sessionId, targetProjectId)
    if (!project) return null

    for (const tab of tabStore.getAllTabs(project.id)) {
      if (tab.type === 'acp-chat' && tab.acpSessionId === sessionId) {
        if (activate) void tabStore.setActiveTab(project.id, tab.id)
        return tab
      }
    }

    const agentId = state?.session.agentId
    const agent = agentId ? config.value.agents.find((a) => a.id === agentId) : undefined
    if (targetGroupId) tabStore.focusPane(project.id, targetGroupId)
    const tab = await tabStore.addTab(
      project.id,
      'acp-chat',
      {
        acpSessionId: sessionId,
        title: state?.session.title || agent?.name || 'ACP'
      }
    )
    return tab
  }

  /** 会话对应的 Tab 是否已存在 */
  function hasChatTab(sessionId: string): boolean {
    const tabStore = useTabStore()
    const projectStore = useProjectStore()
    for (const project of projectStore.projects) {
      for (const tab of tabStore.getAllTabs(project.id)) {
        if (tab.type === 'acp-chat' && tab.acpSessionId === sessionId) return true
      }
    }
    return false
  }

  return {
    // state
    config,
    agents,
    sessions,
    monitorEntries,
    history,
    projectHistory,
    historyForScope,
    historyBelongsToProject,
    historyCountForProject,
    historyCountForMirai,
    registry,
    initialized,
    agentModifiedFiles,
    // getters
    agentList,
    allSessions,
    sessionsForAgent,
    projectSessionsForAgent,
    runtimeFor,
    configuredAgent,
    getSession,
    pendingPermissionFor,
    isFileModified,
    hasModifiedDescendant,
    clearModifiedFiles,
    // lifecycle
    init,
    dispose,
    handleEvent,
    // data
    refreshConfig,
    saveConfig,
    restoreDefaultAgents,
    refreshAgents,
    refreshHistory,
    refreshAgentMonitor,
    fetchRegistry,
    listRemoteSessions,
    // sessions
    resolveDefaultAgentId,
    startQuickSession,
    createSession,
    loadSession,
    resumeSession,
    closeSession,
    disconnectAgent,
    forgetSession,
    archiveSession,
    authenticate,
    preloadLocalSnapshot,
    openLocalHistory,
    restoreTabs,
    restoreTabSession,
    restoreMetaFor,
    loadEarlierHistory,
    flushPendingSaves,
    searchChats,
    forkSession,
    // chat
    sendPrompt,
    withdrawInputs,
    removeQueuedInput,
    updateQueuedInput,
    reorderQueuedInputs,
    promoteQueuedInput,
    setQueuedInputEditing,
    cancelPrompt,
    retryAgentNow,
    respondPermission,
    setConfigOption,
    setMode,
    setModel,
    refreshSession,
    // tabs
    openChatTab,
    hasChatTab,
    // helpers re-exported for components
    summaryOf
  }
})
