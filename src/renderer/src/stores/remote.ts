import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { BUILTIN_HARNESS_AGENT_ID } from '@shared/acp'
import type { AcpHistoryEntry } from '@shared/acp'
import type { AssistantTaskView, AssistantTasksSnapshot } from '@shared/assistantTasks'
import {
  DEFAULT_REMOTE_CONFIG,
  type FeishuBotStatusView,
  type QqBotStatusView,
  type RemoteConfig,
  type RemoteSessionStartPolicy,
  type TelegramBotStatusView,
  type WebTunnelStatusView,
  type WechatClawStatusView
} from '@shared/remote'
import type { Tab } from './tabs'
import { useAcpStore } from './acp'

export const REMOTE_PROJECT_ID = '__remote__'

export const useRemoteStore = defineStore('remote', () => {
  const active = ref(false)
  const mounted = ref(false)
  const opening = ref(false)
  const sessionId = ref('')
  const config = ref<RemoteConfig>({ ...DEFAULT_REMOTE_CONFIG })
  const history = ref<AcpHistoryEntry[]>([])
  const tasksSnapshot = ref<AssistantTasksSnapshot>({
    tasks: [],
    archivedCount: 0,
    knownSessionIds: [],
    outbox: { pending: 0, failed: 0, delivered: 0, total: 0 },
    updatedAt: 0
  })
  const coldTasks = ref<AssistantTaskView[]>([])
  const coldTasksTotal = ref(0)
  const coldTasksHasMore = ref(false)
  const coldTasksLoading = ref(false)
  const selectedTaskId = ref<string | null>(null)
  /**
   * 任务编排 DAG 视图是否打开。放 store 而非组件局部 state，是为了
   * 「DAG 点节点 → 详情 → 返回」往返时不丢状态（详情与图在主区是互斥分支）。
   */
  const taskDagOpen = ref(false)
  const returnToTaskId = ref<string | null>(null)
  const qqStatus = ref<QqBotStatusView>({
    loggedIn: false,
    ready: false,
    appId: '',
    userOpenid: '',
    startedAt: '',
    error: '',
    activeSessionId: '',
    activeAgentId: BUILTIN_HARNESS_AGENT_ID,
    activeCwd: '',
    login: { phase: 'idle', message: '' }
  })
  const feishuStatus = ref<FeishuBotStatusView>({
    enabled: false,
    configured: false,
    running: false,
    ready: false,
    phase: 'idle',
    domain: 'feishu',
    appId: '',
    hasSecret: false,
    botName: '',
    botOpenId: '',
    allowFrom: [],
    requireMentionInGroup: true,
    startedAt: '',
    error: '',
    message: ''
  })
  const wechatStatus = ref<WechatClawStatusView>({
    enabled: false,
    loggedIn: false,
    ready: false,
    phase: 'idle',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    botType: '3',
    accountId: '',
    userId: '',
    allowFrom: [],
    startedAt: '',
    error: '',
    message: '',
    qr: '',
    qrUrl: ''
  })
  const telegramStatus = ref<TelegramBotStatusView>({
    enabled: false,
    configured: false,
    loggedIn: false,
    ready: false,
    phase: 'idle',
    botUsername: '',
    botName: '',
    boundChatId: '',
    boundUserId: '',
    boundUsername: '',
    allowFrom: [],
    ownerOnly: true,
    qrDataUrl: '',
    deepLink: '',
    pairingExpiresAt: 0,
    startedAt: '',
    lastError: '',
    lastMessageAt: 0,
    message: ''
  })
  const webStatus = ref<WebTunnelStatusView>({
    running: false,
    phase: 'idle',
    port: 0,
    localUrl: '',
    publicUrl: '',
    qr: '',
    token: '',
    error: '',
    cloudflaredInstalled: false,
    cloudflaredSource: 'none',
    installingCloudflared: false,
    installProgress: '',
    connectedClients: 0
  })

  let initialized = false
  let disposeListener: (() => void) | null = null
  let disposeTasksListener: (() => void) | null = null
  let disposeAcpListener: (() => void) | null = null
  let initialStatePromise: Promise<void> | null = null
  let refreshHistoryDebounceTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleRefreshHistory(delayMs = 350): void {
    if (refreshHistoryDebounceTimer) clearTimeout(refreshHistoryDebounceTimer)
    refreshHistoryDebounceTimer = setTimeout(() => {
      refreshHistoryDebounceTimer = null
      void refreshHistory()
    }, delayMs)
  }

  const taskSessionIds = computed(() => {
    const ids = new Set<string>()
    for (const id of tasksSnapshot.value.knownSessionIds ?? []) {
      if (id) ids.add(id)
    }
    for (const t of tasksSnapshot.value.tasks) {
      if (t.executorSessionId) ids.add(t.executorSessionId)
    }
    return ids
  })

  const latestTaskBySessionId = computed(() => {
    const map = new Map<string, AssistantTaskView>()
    for (const t of tasksSnapshot.value.tasks) {
      if (!t.executorSessionId) continue
      const existing = map.get(t.executorSessionId)
      if (!existing || t.updatedAt > existing.updatedAt) {
        map.set(t.executorSessionId, t)
      }
    }
    return map
  })

  function isAssistantGlobalWorkspace(cwd: string | undefined): boolean {
    if (!cwd) return false
    const norm = cwd.replace(/\\/g, '/')
    return /\/\.mir\/(assistant-workspace|workspaces\/mir-[^/]+)\/?$/.test(norm)
  }

  function isAssistantBranchOrWorkerEntry(entry: {
    sessionId: string
    agentId?: string
    role?: string
    cwd?: string
  }): boolean {
    if (entry.role === 'assistant-main') return true
    if (taskSessionIds.value.has(entry.sessionId)) return true
    // 主会话固定内置引擎
    if (entry.agentId === BUILTIN_HARNESS_AGENT_ID && isAssistantGlobalWorkspace(entry.cwd)) return true
    return false
  }

  const selectedTask = computed<AssistantTaskView | null>(() => {
    if (!selectedTaskId.value) return null
    return (
      tasksSnapshot.value.tasks.find((t) => t.taskId === selectedTaskId.value) ??
      coldTasks.value.find((t) => t.taskId === selectedTaskId.value) ??
      null
    )
  })

  function selectTask(taskId: string | null): void {
    selectedTaskId.value = taskId
  }

  function setTaskDagOpen(open: boolean): void {
    taskDagOpen.value = open
  }

  function setReturnToTaskId(taskId: string | null): void {
    returnToTaskId.value = taskId
  }

  function clearReturnToTaskId(): void {
    returnToTaskId.value = null
  }

  function applyTasksSnapshot(snap: AssistantTasksSnapshot): void {
    tasksSnapshot.value = snap
  }

  async function refreshTasks(): Promise<void> {
    try {
      const snap = await window.electronAPI.assistantTasksList()
      tasksSnapshot.value = snap
    } catch {
      // ignore
    }
  }

  async function loadColdTasks(opts?: {
    query?: string
    limit?: number
    offset?: number
    append?: boolean
  }): Promise<void> {
    coldTasksLoading.value = true
    try {
      const limit = opts?.limit ?? 50
      const offset = opts?.offset ?? (opts?.append ? coldTasks.value.length : 0)
      const res = await window.electronAPI.assistantTasksHistory({
        query: opts?.query || undefined,
        limit,
        offset
      })
      coldTasksTotal.value = res.total
      coldTasksHasMore.value = res.hasMore
      if (opts?.append) {
        const seen = new Set(coldTasks.value.map((t) => t.taskId))
        const next = [...coldTasks.value]
        for (const t of res.tasks) {
          if (!seen.has(t.taskId)) {
            seen.add(t.taskId)
            next.push(t)
          }
        }
        coldTasks.value = next
      } else {
        coldTasks.value = res.tasks
      }
    } catch {
      // ignore
    } finally {
      coldTasksLoading.value = false
    }
  }

  const allMergedTasks = computed<AssistantTaskView[]>(() => {
    const map = new Map<string, AssistantTaskView>()
    for (const t of coldTasks.value) {
      map.set(t.taskId, t)
    }
    for (const t of tasksSnapshot.value.tasks) {
      map.set(t.taskId, t)
    }
    return [...map.values()]
  })

  async function refreshHistory(): Promise<void> {
    try {
      const [list, snap] = await Promise.all([
        window.electronAPI.acpListHistory(),
        window.electronAPI.assistantTasksList().catch(() => null)
      ])
      if (snap) {
        tasksSnapshot.value = snap
      }

      const acpStore = useAcpStore()
      const merged = new Map<string, AcpHistoryEntry>()

      for (const h of list) {
        if (isAssistantBranchOrWorkerEntry(h)) {
          merged.set(h.sessionId, h)
        }
      }

      // 合并内存中尚未进 history（或更新时间戳）的活跃分支 / Worker 会话
      for (const s of acpStore.allSessions) {
        if (s.status === 'closed') continue
        if (!isAssistantBranchOrWorkerEntry(s)) continue
        const existing = merged.get(s.sessionId)
        if (existing) {
          merged.set(s.sessionId, {
            ...existing,
            title: existing.title || s.title,
            firstPrompt: existing.firstPrompt || s.firstPrompt,
            lastActiveAt: Math.max(existing.lastActiveAt, s.updatedAt)
          })
        } else {
          merged.set(s.sessionId, {
            agentId: s.agentId,
            sessionId: s.sessionId,
            cwd: s.cwd,
            role: s.role,
            title: s.title,
            firstPrompt: s.firstPrompt,
            createdAt: s.createdAt,
            lastActiveAt: s.updatedAt
          })
        }
      }

      history.value = [...merged.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    } catch {
      // ignore
    }
  }

  /**
   * 若已知主会话（或当前活跃会话）ID，立即设为 `sessionId` 并从本地快照预加载历史，
   * 让主会话聊天内容在 <300ms 内秒出，无需苦等 `remoteEnsureSession()` 启动 Agent/MCP。
   */
  function prewarmPrimarySession(preferredSid?: string): void {
    const candidate =
      preferredSid ||
      sessionId.value ||
      qqStatus.value.activeSessionId ||
      qqStatus.value.primarySessionId ||
      primarySessionId.value
    if (!candidate) return

    if (!sessionId.value) {
      sessionId.value = candidate
    }
    const acpStore = useAcpStore()
    const entry = history.value.find((h) => h.sessionId === candidate)
    const isPrimary =
      candidate === qqStatus.value.primarySessionId ||
      candidate === primarySessionId.value ||
      entry?.role === 'assistant-main'
    void acpStore.preloadLocalSnapshot(candidate, {
      agentId: entry?.agentId || qqStatus.value.activeAgentId || BUILTIN_HARNESS_AGENT_ID,
      cwd: entry?.cwd || qqStatus.value.activeCwd || '',
      role: entry?.role ?? (isPrimary ? 'assistant-main' : undefined),
      title: entry?.role === 'assistant-main' ? undefined : entry?.title,
      firstPrompt: entry?.firstPrompt,
      createdAt: entry?.createdAt,
      updatedAt: entry?.lastActiveAt
    })
  }

  function init(): void {
    if (initialized) return
    initialized = true
    initialStatePromise = window.electronAPI
      .remoteGetState()
      .then((snap) => {
        config.value = snap.config
        qqStatus.value = snap.qq
        feishuStatus.value = snap.feishu
        wechatStatus.value = snap.wechat
        telegramStatus.value = snap.telegram
        webStatus.value = snap.web
        const fastSid = snap.qq.activeSessionId || snap.qq.primarySessionId
        if (fastSid && (active.value || mounted.value)) {
          prewarmPrimarySession(fastSid)
        }
      })
      .catch(() => {})
    void refreshHistory().then(() => {
      if (!sessionId.value && (active.value || mounted.value) && primarySessionId.value) {
        prewarmPrimarySession(primarySessionId.value)
      }
    })
    disposeListener = window.electronAPI.onRemoteEvent((event) => {
      if (event.type === 'qq-status') {
        qqStatus.value = event.status
        const targetSid = event.status.activeSessionId || event.status.primarySessionId
        if (event.status.activeSessionId) {
          sessionId.value = event.status.activeSessionId
        } else if (!sessionId.value && event.status.primarySessionId && (active.value || mounted.value)) {
          sessionId.value = event.status.primarySessionId
        }
        if (targetSid && (active.value || mounted.value)) {
          prewarmPrimarySession(targetSid)
        }
      } else if (event.type === 'feishu-status') {
        feishuStatus.value = event.status
      } else if (event.type === 'wechat-status') {
        wechatStatus.value = event.status
      } else if (event.type === 'telegram-status') {
        telegramStatus.value = event.status
      } else if (event.type === 'web-status') {
        webStatus.value = event.status
      } else if (event.type === 'config-updated') {
        config.value = event.config
      }
    })
    disposeTasksListener = window.electronAPI.onAssistantTasksUpdated((snap) => {
      tasksSnapshot.value = snap
      scheduleRefreshHistory(350)
    })
    disposeAcpListener = window.electronAPI.onAcpEvent((event) => {
      if (
        event.type === 'session-created' ||
        event.type === 'session-updated' ||
        event.type === 'session-removed' ||
        event.type === 'history-updated'
      ) {
        void refreshHistory()
      }
    })
  }

  function dispose(): void {
    if (refreshHistoryDebounceTimer) {
      clearTimeout(refreshHistoryDebounceTimer)
      refreshHistoryDebounceTimer = null
    }
    disposeListener?.()
    disposeListener = null
    disposeTasksListener?.()
    disposeTasksListener = null
    disposeAcpListener?.()
    disposeAcpListener = null
    initialStatePromise = null
    initialized = false
  }

  async function ensureSession(): Promise<string> {
    if (opening.value) return sessionId.value
    opening.value = true
    try {
      const sid = await window.electronAPI.remoteEnsureSession()
      sessionId.value = sid
      void refreshHistory()
      return sid
    } finally {
      opening.value = false
    }
  }

  async function newSession(): Promise<string> {
    if (opening.value) return sessionId.value
    clearReturnToTaskId()
    opening.value = true
    try {
      const sid = await window.electronAPI.remoteNewSession()
      sessionId.value = sid
      void refreshHistory()
      return sid
    } finally {
      opening.value = false
    }
  }

  async function switchSession(targetSessionId: string): Promise<string> {
    if (opening.value) return sessionId.value
    opening.value = true
    // 先把目标会话设成当前显示态并预加载本地快照，不等后端 session/load 完毕即可秒看历史
    sessionId.value = targetSessionId
    prewarmPrimarySession(targetSessionId)
    try {
      const sid = await window.electronAPI.remoteSwitchSession(targetSessionId)
      sessionId.value = sid
      await refreshHistory()
      return sid
    } finally {
      opening.value = false
    }
  }

  async function setSessionStartPolicy(policy: RemoteSessionStartPolicy): Promise<void> {
    const snap = await window.electronAPI.remoteSetConfig({ sessionStartPolicy: policy })
    config.value = snap.config
  }

  async function archiveSession(targetSessionId: string, archived: boolean): Promise<void> {
    const nextSid = await window.electronAPI.remoteArchiveSession(targetSessionId, archived)
    sessionId.value = nextSid
    await refreshHistory()
  }

  async function deleteSession(targetSessionId: string): Promise<void> {
    const nextSid = await window.electronAPI.remoteDeleteSession(targetSessionId)
    sessionId.value = nextSid
    await refreshHistory()
  }

  const activeHistory = computed(() => history.value.filter((h) => !h.archived))
  const archivedHistory = computed(() => history.value.filter((h) => Boolean(h.archived)))
  const primarySessionId = computed(() => {
    if (qqStatus.value.primarySessionId) return qqStatus.value.primarySessionId
    return history.value.find((h) => h.role === 'assistant-main' && !h.archived)?.sessionId || ''
  })
  const primaryEntry = computed<AcpHistoryEntry | null>(() => {
    const pid = primarySessionId.value
    if (pid) {
      const found = history.value.find((h) => h.sessionId === pid)
      if (found) return found
    }
    return history.value.find((h) => h.role === 'assistant-main' && !h.archived) ?? null
  })
  const activeBranchHistory = computed(() => {
    const pid = primarySessionId.value
    return activeHistory.value.filter((h) => h.sessionId !== pid)
  })
  const archivedBranchHistory = computed(() => {
    const pid = primarySessionId.value
    return archivedHistory.value.filter((h) => h.sessionId !== pid)
  })
  const isInBranch = computed(
    () => Boolean(sessionId.value && primarySessionId.value && sessionId.value !== primarySessionId.value)
  )
  const currentCwd = computed(() => {
    const acpStore = useAcpStore()
    const live = acpStore.sessions[sessionId.value]
    if (live?.session.cwd) return live.session.cwd
    const cur = history.value.find((h) => h.sessionId === sessionId.value)
    return cur?.cwd || qqStatus.value.activeCwd || ''
  })

  async function backToPrimary(): Promise<void> {
    clearReturnToTaskId()
    if (primarySessionId.value) {
      await switchSession(primarySessionId.value)
    } else {
      await ensureSession()
    }
  }

  function activate(): void {
    init()
    mounted.value = true
    active.value = true
    // 1. 立即尝试用已拿到的 primarySessionId / activeSessionId 预加载本地快照秒开历史
    prewarmPrimarySession()
    // 若 remoteGetState() 尚未返回，等它一返回也立刻预热（不阻塞下方 ensureSession 并行启动）
    if (!sessionId.value && initialStatePromise) {
      void initialStatePromise.then(() => {
        if (!sessionId.value) prewarmPrimarySession()
      })
    }
    void refreshHistory().then(() => {
      if (!sessionId.value && primarySessionId.value) {
        prewarmPrimarySession(primarySessionId.value)
      }
    })
    // 2. 后台并行执行 remoteEnsureSession()，就绪后自动切为 active 并解锁输入框
    void ensureSession()
  }

  function deactivate(): void {
    active.value = false
  }

  async function startLogin(): Promise<void> {
    init()
    qqStatus.value = await window.electronAPI.remoteQqLogin()
  }

  async function startWebTunnel(): Promise<void> {
    init()
    webStatus.value = await window.electronAPI.remoteWebStart()
    if (webStatus.value.running && !sessionId.value) {
      void ensureSession()
    }
  }

  async function stopWebTunnel(): Promise<void> {
    webStatus.value = await window.electronAPI.remoteWebStop()
  }

  async function rotateWebToken(): Promise<void> {
    webStatus.value = await window.electronAPI.remoteWebRotateToken()
  }

  const remoteTab = computed<Tab>(() => ({
    id: 'remote-qq-chat',
    projectId: REMOTE_PROJECT_ID,
    type: 'acp-chat',
    title: 'Mir',
    acpSessionId: sessionId.value
  }))

  return {
    active,
    mounted,
    opening,
    sessionId,
    config,
    history,
    tasksSnapshot,
    coldTasks,
    coldTasksTotal,
    coldTasksHasMore,
    coldTasksLoading,
    allMergedTasks,
    selectedTaskId,
    selectedTask,
    taskDagOpen,
    returnToTaskId,
    taskSessionIds,
    latestTaskBySessionId,
    activeHistory,
    archivedHistory,
    primarySessionId,
    primaryEntry,
    activeBranchHistory,
    archivedBranchHistory,
    isInBranch,
    currentCwd,
    qqStatus,
    feishuStatus,
    wechatStatus,
    telegramStatus,
    webStatus,
    remoteTab,
    init,
    dispose,
    selectTask,
    setTaskDagOpen,
    setReturnToTaskId,
    clearReturnToTaskId,
    applyTasksSnapshot,
    refreshTasks,
    loadColdTasks,
    refreshHistory,
    ensureSession,
    newSession,
    switchSession,
    backToPrimary,
    archiveSession,
    deleteSession,
    setSessionStartPolicy,
    activate,
    deactivate,
    startLogin,
    startWebTunnel,
    stopWebTunnel,
    rotateWebToken
  }
})
