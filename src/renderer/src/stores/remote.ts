import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { AcpHistoryEntry } from '@shared/acp'
import {
  DEFAULT_REMOTE_CONFIG,
  type QqBotStatusView,
  type RemoteConfig,
  type RemoteSessionStartPolicy,
  type WebTunnelStatusView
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
  const qqStatus = ref<QqBotStatusView>({
    loggedIn: false,
    ready: false,
    appId: '',
    userOpenid: '',
    startedAt: '',
    error: '',
    activeSessionId: '',
    activeAgentId: 'mir-harness',
    activeCwd: '',
    login: { phase: 'idle', message: '' }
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

  function isAssistantGlobalHistory(h: AcpHistoryEntry): boolean {
    if (h.role === 'assistant-main') return true
    const norm = (h.cwd || '').replace(/\\/g, '/')
    return /\/\.mir\/(assistant-workspace|workspaces\/mir-[^/]+)\/?$/.test(norm)
  }

  async function refreshHistory(): Promise<void> {
    try {
      const list = await window.electronAPI.acpListHistory()
      const agentId = config.value.defaultAgentId || 'mir-harness'
      history.value = list
        .filter((h) => h.agentId === agentId && isAssistantGlobalHistory(h))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    } catch {
      // ignore
    }
  }

  function init(): void {
    if (initialized) return
    initialized = true
    void window.electronAPI
      .remoteGetState()
      .then((snap) => {
        config.value = snap.config
        qqStatus.value = snap.qq
        webStatus.value = snap.web
      })
      .catch(() => {})
    void refreshHistory()
    disposeListener = window.electronAPI.onRemoteEvent((event) => {
      if (event.type === 'qq-status') {
        qqStatus.value = event.status
        if (event.status.activeSessionId) {
          sessionId.value = event.status.activeSessionId
        }
      } else if (event.type === 'web-status') {
        webStatus.value = event.status
      } else if (event.type === 'config-updated') {
        config.value = event.config
      }
    })
  }

  function dispose(): void {
    disposeListener?.()
    disposeListener = null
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
    try {
      const sid = await window.electronAPI.remoteSwitchSession(targetSessionId)
      sessionId.value = sid
      void refreshHistory()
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
    void refreshHistory()
    // 每次激活 Mir 时校验并确保对应会话已加载（按 sessionStartPolicy 恢复最近会话或新建）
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
    activeHistory,
    archivedHistory,
    primarySessionId,
    primaryEntry,
    activeBranchHistory,
    archivedBranchHistory,
    isInBranch,
    currentCwd,
    qqStatus,
    webStatus,
    remoteTab,
    init,
    dispose,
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
