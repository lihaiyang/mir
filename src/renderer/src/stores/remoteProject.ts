/**
 * 远程项目连接状态 store（渲染层）。
 *
 * 只做四件事：
 *   1. 缓存每个 poolKey 的连接状态（供文件树/终端/左栏同步读）；
 *   2. 提供 `connect(project, options)` —— 处理主机指纹确认的两条分支：
 *      首次连接拿到 `host-key-unknown` → 弹一次确认 → 带 `acceptFingerprint` 重连；
 *      指纹变化拿到 `host-key-changed` → 弹一次确认（显示旧指纹 → 新指纹）→ 重连；
 *      `reason: 'auto'`（按需自动连接）**绝不弹确认框**，而是把 `needsConfirm` 交回调用方；
 *   3. 监听主进程的 `remote:connection-closed`（意外断开）更新状态；
 *   4. **并发去重**：同一 poolKey 的在途连接共享同一个 Promise（不再早退成假失败）。
 *
 * 重要：只有「已连接过又意外断开」才由主进程的退避 supervisor 自动重连；
 * 「未连接就按需连一次」由调用方显式传 `reason: 'auto'`（终端 / 文件树），
 * 失败有预算、绝不绕过主机指纹确认。
 *
 * ⚠️ 铁律：进 IPC 的对象必须先用 `unwrapReactiveDeep(...)` **深度**解包。
 * 调用方传进来的 `project` 通常来自 Pinia 的深 ref（`projects = ref<Project[]>([])`），
 * 读出来的 `project` 与 `project.remote` 都是 Vue 响应式 Proxy，直接 `ipcRenderer.invoke`
 * 会被 structuredClone 拒绝，抛 `DataCloneError`（Electron 文案 `An object could not be cloned.`）。
 * 浅展开 `{ ...obj }` 不够 —— 嵌套对象（如 `binding.source`）读出来仍然是代理。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { unwrapReactiveDeep } from '../utils/reactivePlain'
import type {
  RemoteAuthEvent,
  RemoteAuthHop,
  RemoteAuthRole,
  RemoteConnectionStatus,
  RemoteProjectBinding
} from '@shared/remoteProject'
import type { Project } from './projects'

/** 连接意图：`manual` 是用户点的（可弹指纹确认），`auto` 是按需自动（绝不弹框）。 */
export type RemoteConnectReason = 'auto' | 'manual'

/** 交互式认证里链上的一个节点（面板步骤列表用）。 */
export interface RemoteAuthChainStep {
  index: number
  role: 'jump' | 'target'
  label: string
  status: 'done' | 'active' | 'pending'
  /** 该跳当前处于键盘交互的第几轮（仅 `status === 'active'` 且有 prompts 时有值） */
  round?: number
}

/** 一次交互式认证会话（同一 sessionId）的界面态。 */
export interface RemoteAuthSessionState {
  poolKey: string
  sessionId: string
  /** 已处理的最大 seq（丢弃乱序/过期事件） */
  lastSeq: number
  /** hopIndex → 链上节点信息 */
  hops: Record<number, RemoteAuthHop>
  /** 链上节点总数（跳板机数 + 1；未知为 0） */
  total: number
  /** 已 `hop-up` 的 hopIndex */
  up: number[]
  /** 当前正在认证的 hopIndex */
  active?: number
  /** 当前需要用户应答的事件（`host-key` / `prompts` / `waiting`） */
  pending?: RemoteAuthEvent
  /** 当前挂起事件的本地到期时刻（毫秒；由事件的 `deadlineMs` 时长派生） */
  pendingDeadlineAt?: number
  /**
   * 当前跳的 keyboard-interactive 轮次（事件里不带 round，只能按同一跳的 prompts
   * 出现次数本地计数；跳变了就重新从 1 数）。
   */
  promptRound: number
  /** `promptRound` 属于哪一跳（-1 = 尚未收到过 prompts） */
  roundHop: number
  /** 纯文字提示（banner / 失败原因） */
  hint: string
  /** 会话是否已终止（失败 / 取消 / 全部连上） */
  terminal?: 'failed' | 'cancelled' | 'completed'
}

/** 由会话态派生链上步骤（纯函数，面板与左栏共用同一份口径）。 */
export function chainStepsOf(state: RemoteAuthSessionState | undefined | null): RemoteAuthChainStep[] {
  if (!state) return []
  const known = Object.keys(state.hops)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b)
  if (known.length === 0) return []
  // 已知总跳数就按 0..total-1 排（后续尚未到达的跳显示为未连接，label 留空由界面兑底）；
  // 只知部分跳（`remoteAuthSnapshot` 恢复挂起态）也按 total 补齐，不编造 label。
  const indexes = state.total > 0 ? Array.from({ length: state.total }, (_, i) => i) : known
  const steps: RemoteAuthChainStep[] = []
  for (const i of indexes) {
    const hop = state.hops[i]
    const role = hop?.role ?? (state.total > 0 && i === state.total - 1 ? 'target' : 'jump')
    let status: RemoteAuthChainStep['status'] = 'pending'
    if (state.up.includes(i)) status = 'done'
    else if (state.active === i) status = 'active'
    steps.push({
      index: i,
      role,
      label: hop?.label || hop?.host || '',
      status,
      ...(status === 'active' && state.pending?.kind === 'prompts' && state.promptRound > 0
        ? { round: state.promptRound }
        : {})
    })
  }
  return steps
}

/** 交互式认证的失败码（左栏据此翻译成纯文字文案；store 本身不依赖 i18n）。 */
export type RemoteAuthFailureCode = 'auth-required' | 'auth-cancelled' | 'auth-timeout'

const AUTH_FAILURE_CODES: readonly string[] = ['auth-required', 'auth-cancelled', 'auth-timeout']

export interface RemoteConnectUiResult {
  ok: boolean
  error?: string
  /** 用户拒绝了主机指纹确认 */
  rejected?: boolean
  /**
   * 需要用户确认主机指纹（自动路径不弹框，把这个标记交回调用方去展示入口）。
   */
  needsConfirm?: boolean
  /**
   * `needsConfirm` 时的主机指纹信息。
   *
   * 归属字段（`hopIndex` / `role` / `label`）由主进程 `sshPool` 回报：跳板机的指纹
   * 不是目标机的指纹，入口文案必须能区分开（TOFU 被多跳稀释的防线）。
   */
  hostKey?: RemoteHostKeyInfo
  /** 连接失败分类码（`auth-required` 等，供调用方决定展示哪个纯文字入口） */
  code?: string
}

/** 待确认的主机指纹（含链上归属）。 */
export interface RemoteHostKeyInfo {
  host: string
  fingerprint: string
  /** 指纹变化时的旧指纹 */
  previous?: string
  /** 链上第几跳（0 = 最外层跳板机，`hops.length` = 目标机） */
  hopIndex?: number
  /** 归属：跳板机 / 目标机 */
  role?: RemoteAuthRole
  /** 归属展示名（跳板机 label 或 host） */
  label?: string
}

/** 认证事件订阅只允许存在一份（模块级标记：热重载 / 组件重挂都不会重复绑定）。 */
let authEventBound = false
let offAuthEvent: (() => void) | null = null

export const useRemoteProjectStore = defineStore('remoteProject', () => {
  const statuses = ref<Record<string, RemoteConnectionStatus>>({})
  /** 正在连接中的 poolKey（防止重复点击） */
  const connecting = ref<Record<string, boolean>>({})
  /** 最近一次连接错误（每个 poolKey 一份，供文件树展示） */
  const errors = ref<Record<string, string>>({})
  /**
   * 连接后对 `remote.remotePath` 的目录校验结果（每个 poolKey 一份）。
   * 填错路径时项目依旧能登记，但这里会把「目录不存在」回报给文件树/左栏。
   */
  const dirErrors = ref<Record<string, string>>({})
  /**
   * 最近一次失败分类码（只记交互式认证相关的那几个）：左栏据此显示
   * `需要认证 · 点击连接` / `已取消` / `认证超时，请重试`。
   */
  const failureCodes = ref<Record<string, string>>({})
  /** 交互式认证会话（sessionId → 界面态）。同一 poolKey 同时只保留一个。 */
  const authSessions = ref<Record<string, RemoteAuthSessionState>>({})
  /**
   * 自动路径遇到「待确认主机指纹」的 poolKey → 指纹信息（含链上归属）。
   * 自动路径**绝不弹框**，左栏据此显示一条带归属的纯文字入口。
   */
  const pendingHostKeys = ref<Record<string, RemoteHostKeyInfo>>({})
  /** 当前要展示的那一个会话（sessionId）；`null` = 不展示认证面板。 */
  const activeAuthSessionId = ref<string | null>(null)
  /** `remoteAuthSnapshot` 的在途去重（面板重开 / 激活项目会重复调用） */
  const authRestoring = new Map<string, Promise<void>>()
  /**
   * 在途连接（同一 poolKey 共享同一个 Promise）：取代以前「正在连接中就早退返回假失败」的做法。
   * `reason` 用来判断「自动尝试在途 + 用户手动点击」这种需要重跑的叠合。
   */
  const inflight = new Map<
    string,
    { promise: Promise<RemoteConnectUiResult>; reason: RemoteConnectReason }
  >()

  function dirErrorOf(poolKey: string): string {
    return dirErrors.value[poolKey] ?? ''
  }

  function statusOf(poolKey: string): RemoteConnectionStatus | undefined {
    return statuses.value[poolKey]
  }

  function isConnected(poolKey: string): boolean {
    return statuses.value[poolKey]?.connected === true
  }

  function errorOf(poolKey: string): string {
    return errors.value[poolKey] ?? statuses.value[poolKey]?.lastError ?? ''
  }

  function setStatus(status: RemoteConnectionStatus): void {
    statuses.value = { ...statuses.value, [status.poolKey]: status }
  }

  /** 经哪些跳板机（展示名，外层 → 内层）；直连为空数组。 */
  function viaOf(poolKey: string): string[] {
    return statuses.value[poolKey]?.via ?? []
  }

  /** 主进程侧当前挂起中的交互认证状态（面板关掉重开也能据此恢复提示）。 */
  function authPendingOf(poolKey: string): RemoteConnectionStatus['authPending'] {
    return statuses.value[poolKey]?.authPending
  }

  /** 最近一次失败分类码（仅 `auth-required` / `auth-cancelled` / `auth-timeout` 有值）。 */
  function failureCodeOf(poolKey: string): string {
    return failureCodes.value[poolKey] ?? ''
  }

  /** 该 poolKey 是否处于「需要认证 · 点击连接」态。 */
  function needsAuth(poolKey: string): boolean {
    return failureCodes.value[poolKey] === 'auth-required'
  }

  /** 自动路径待确认的主机指纹（含链上归属）；无则 undefined。 */
  function pendingHostKeyOf(poolKey: string): RemoteHostKeyInfo | undefined {
    return pendingHostKeys.value[poolKey]
  }

  /* ------------------------------ 交互式认证 ------------------------------ */

  /** 按 poolKey 找当前仍在进行的认证会话（左栏副标题读它）。 */
  function authSessionOfPool(poolKey: string): RemoteAuthSessionState | undefined {
    const list = Object.values(authSessions.value)
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const s = list[i]
      if (s.poolKey === poolKey && !s.terminal) return s
    }
    return undefined
  }

  /** 当前展示的认证会话（`activeAuth`）。 */
  const activeAuth = computed<RemoteAuthSessionState | null>(() => {
    const id = activeAuthSessionId.value
    if (!id) return null
    const state = authSessions.value[id]
    if (!state || state.terminal) return null
    return state
  })

  /** 丢弃同一 poolKey 上一次的会话（新会话开始时清干净，避免两个面板并存）。 */
  function dropSessionsOfPool(poolKey: string): void {
    const next: Record<string, RemoteAuthSessionState> = {}
    for (const [id, state] of Object.entries(authSessions.value)) {
      if (state.poolKey !== poolKey) next[id] = state
    }
    authSessions.value = next
  }

  /**
   * 已终止的会话只留着做 `seq` 去重（防止逆序到达的尾巴事件把面板又弹回来），
   * 但不能无限增长：超过上限时把最旧的已终止会话删掉。
   */
  function pruneTerminalSessions(keep = 16): void {
    const terminal = Object.values(authSessions.value).filter((s) => s.terminal)
    if (terminal.length <= keep) return
    const drop = new Set(terminal.slice(0, terminal.length - keep).map((s) => s.sessionId))
    const next: Record<string, RemoteAuthSessionState> = {}
    for (const [id, state] of Object.entries(authSessions.value)) {
      if (!drop.has(id)) next[id] = state
    }
    authSessions.value = next
  }

  function patchSession(sessionId: string, patch: Partial<RemoteAuthSessionState>): void {
    const current = authSessions.value[sessionId]
    if (!current) return
    authSessions.value = { ...authSessions.value, [sessionId]: { ...current, ...patch } }
  }

  /**
   * 应用一条主进程认证事件。
   *
   * **按 `seq` 丢弃过期/乱序事件**：同一 sessionId 内 seq 单调递增，`seq <= lastSeq` 一律忽略。
   * 事件里**永不**有答案（答案只从渲染层流向主进程）。
   */
  function applyAuthEvent(event: RemoteAuthEvent): void {
    if (!event || !event.sessionId) return
    const existing = authSessions.value[event.sessionId]
    if (existing && event.seq <= existing.lastSeq) return
    // 已终止的会话不再接受任何事件（防止尾巴事件把面板又弹回来）。
    if (existing?.terminal) return
    if (event.kind === 'chain-start') {
      dropSessionsOfPool(event.poolKey)
    }
    const base: RemoteAuthSessionState =
      authSessions.value[event.sessionId] ?? {
        poolKey: event.poolKey,
        sessionId: event.sessionId,
        lastSeq: 0,
        hops: {},
        total: 0,
        up: [],
        promptRound: 0,
        roundHop: -1,
        hint: ''
      }
    const next: RemoteAuthSessionState = {
      ...base,
      poolKey: event.poolKey || base.poolKey,
      lastSeq: event.seq
    }
    if (event.hop) {
      next.hops = { ...next.hops, [event.hop.index]: event.hop }
      next.total = Math.max(next.total, event.hop.total)
    }
    switch (event.kind) {
      case 'chain-start':
        next.up = []
        next.active = undefined
        next.pending = undefined
        next.pendingDeadlineAt = undefined
        next.promptRound = 0
        next.roundHop = -1
        next.hint = ''
        next.terminal = undefined
        break
      case 'hop-start':
        next.active = event.hop?.index
        next.pending = undefined
        next.pendingDeadlineAt = undefined
        next.promptRound = 0
        next.roundHop = -1
        next.terminal = undefined
        break
      case 'hop-up':
        if (event.hop && !next.up.includes(event.hop.index)) next.up = [...next.up, event.hop.index]
        if (next.active === event.hop?.index) next.active = undefined
        next.pending = undefined
        next.pendingDeadlineAt = undefined
        if (next.total > 0 && next.up.length >= next.total) next.terminal = 'completed'
        break
      case 'host-key':
      case 'prompts':
      case 'waiting':
        next.active = event.hop?.index ?? next.active
        next.pending = event
        next.pendingDeadlineAt =
          typeof event.deadlineMs === 'number' && event.deadlineMs > 0
            ? Date.now() + event.deadlineMs
            : undefined
        if (event.kind === 'prompts') {
          const hopIndex = event.hop?.index ?? next.active ?? -1
          // 同一跳的多轮逐次递增；换跳就从第 1 轮重新数（主进程的 round 也不跨跳）。
          next.promptRound = base.roundHop === hopIndex ? base.promptRound + 1 : 1
          next.roundHop = hopIndex
        }
        if (event.hint) next.hint = event.hint
        break
      case 'chain-failed':
        next.terminal = 'failed'
        next.pending = undefined
        next.pendingDeadlineAt = undefined
        next.hint = event.hint || next.hint
        break
      case 'chain-cancelled':
        next.terminal = 'cancelled'
        next.pending = undefined
        next.pendingDeadlineAt = undefined
        next.hint = event.hint || next.hint
        break
    }
    authSessions.value = { ...authSessions.value, [event.sessionId]: next }
    // 需要用户应答 / 链还在进行时把面板切到这个会话（全局只显示一个）：
    // 但**不抢**一个正挂着待应答提示的会话（否则同时两个项目认证时输入框会凭空消失）。
    if (!next.terminal) {
      const current = activeAuthSessionId.value
        ? authSessions.value[activeAuthSessionId.value]
        : undefined
      if (
        !current ||
        current.terminal ||
        current.sessionId === event.sessionId ||
        !current.pending
      ) {
        activeAuthSessionId.value = event.sessionId
      }
    } else {
      if (activeAuthSessionId.value === event.sessionId) activeAuthSessionId.value = null
      pruneTerminalSessions()
    }
  }

  /**
   * 提交一次应答（键盘交互答案 / 指纹确认）。
   *
   * 返回 `stale` 时**不报错**（另一处已应答或已过期），静默等下一个事件即可。
   */
  async function answerAuth(
    sessionId: string,
    promptId: string,
    payload: { answers?: string[]; accept?: boolean }
  ): Promise<'ok' | 'stale' | 'error'> {
    const state = authSessions.value[sessionId]
    // 乐观清掉挂起态：避免重复提交同一 promptId（主进程也会以 stale 拒绝）。
    if (state?.pending?.promptId === promptId) {
      patchSession(sessionId, { pending: undefined, pendingDeadlineAt: undefined })
    }
    try {
      const result = await window.electronAPI.remoteAuthAnswer({
        sessionId,
        promptId,
        ...(payload.answers !== undefined ? { answers: payload.answers } : {}),
        ...(payload.accept !== undefined ? { accept: payload.accept } : {})
      })
      if (result?.ok) return 'ok'
      return result?.reason === 'stale' ? 'stale' : 'error'
    } catch {
      return 'error'
    }
  }

  /** 取消一次交互式认证（主进程 abort → 连接以 `auth-cancelled` 结束，**不自动重试**）。 */
  async function cancelAuth(sessionId: string): Promise<void> {
    try {
      await window.electronAPI.remoteAuthCancel(sessionId)
    } catch {
      /* 会话已结束：忽略 */
    }
  }

  /**
   * 恢复某个 poolKey 的挂起认证态（面板重开 / 刷新 / 激活项目时调用）。
   * 同一 poolKey 的在途请求合并成一次，避免 IPC 风暴。
   */
  function restoreAuth(poolKey: string): Promise<void> {
    if (!poolKey) return Promise.resolve()
    const existing = authRestoring.get(poolKey)
    if (existing) return existing
    const task = (async () => {
      try {
        if (typeof window.electronAPI.remoteAuthSnapshot !== 'function') return
        const snapshot = await window.electronAPI.remoteAuthSnapshot(poolKey)
        for (const event of snapshot?.pending ?? []) applyAuthEvent(event)
      } catch {
        /* 主进程不可用 / 无挂起态：忽略 */
      } finally {
        authRestoring.delete(poolKey)
      }
    })()
    authRestoring.set(poolKey, task)
    return task
  }

  /** 关掉某个会话的面板（用户手动关闭 / 连接已结束）。 */
  function dismissAuth(sessionId: string): void {
    if (activeAuthSessionId.value === sessionId) activeAuthSessionId.value = null
  }

  async function refresh(poolKey: string, binding?: RemoteProjectBinding): Promise<RemoteConnectionStatus> {
    // binding 可能来自 store（响应式代理）：进 IPC 前深度解包成纯对象。
    const plainBinding = binding ? unwrapReactiveDeep(binding) : undefined
    const status = await window.electronAPI.remoteStatus(poolKey, plainBinding)
    setStatus(status)
    return status
  }

  /**
   * 连接一个远程项目。
   *
   * - 主机指纹首次出现 / 发生变化时，**手动路径**弹一次原生确认框（渲染层 confirm，
   *   与现有代码风格一致）；`reason: 'auto'` 时**绝不弹框**，直接返回 `needsConfirm`。
   * - **并发去重**：同一 poolKey 的在途连接共享同一个 Promise（不再早退成假失败）；
   *   自动尝试在途时用户手动点击，则等它落地后再走一次手动路径（要弹指纹确认）。
   */
  function connect(
    project: Project,
    options: { acceptFingerprint?: string; autoRotateHostKey?: boolean; reason?: RemoteConnectReason } = {}
  ): Promise<RemoteConnectUiResult> {
    // store 里的 project / project.remote 是响应式代理：进 IPC 前深度解包成纯对象
    // （浅展开不够，嵌套的 binding.source 仍是代理）。
    const binding = project.remote ? unwrapReactiveDeep(project.remote) : undefined
    if (!binding) return Promise.resolve({ ok: false, error: '不是远程项目' })
    const poolKey = binding.poolKey
    const reason: RemoteConnectReason = options.reason ?? 'manual'
    const existing = inflight.get(poolKey)
    if (existing && !(existing.reason === 'auto' && reason === 'manual')) return existing.promise
    const run = (): Promise<RemoteConnectUiResult> => {
      const task = doConnect(binding, options)
      const entry = { promise: task, reason }
      inflight.set(poolKey, entry)
      const done = (): void => {
        if (inflight.get(poolKey) === entry) inflight.delete(poolKey)
      }
      task.then(done, done)
      return task
    }
    if (existing) {
      // 自动尝试在途 + 用户手动点击：等它落地后再走一次手动路径（要弹指纹确认）。
      const chained = existing.promise.then(run, run)
      const entry = { promise: chained, reason }
      inflight.set(poolKey, entry)
      const done = (): void => {
        if (inflight.get(poolKey) === entry) inflight.delete(poolKey)
      }
      chained.then(done, done)
      return chained
    }
    return run()
  }

  async function doConnect(
    binding: RemoteProjectBinding,
    options: { acceptFingerprint?: string; autoRotateHostKey?: boolean; reason?: RemoteConnectReason } = {}
  ): Promise<RemoteConnectUiResult> {
    const poolKey = binding.poolKey
    const reason: RemoteConnectReason = options.reason ?? 'manual'
    // 只透传真正有值的选项：自动路径不带任何指纹相关字段（TOFU 红线在渲染层这一侧）。
    // `interactive`：**只有用户手动连接**才允许交互式认证（指纹确认 / 键盘交互 / 等手机确认）；
    // 自动路径（文件树 / 终端按需连接）一律 false → 主进程用 DenyAuthBridge，
    // 任一跳需要人工立刻返回 `auth-required`，**绝不弹框**。
    const connectOptions = {
      ...(options.acceptFingerprint ? { acceptFingerprint: options.acceptFingerprint } : {}),
      ...(options.autoRotateHostKey === true ? { autoRotateHostKey: true } : {}),
      ...(reason === 'manual' ? { interactive: true } : {})
    }
    connecting.value = { ...connecting.value, [poolKey]: true }
    try {
      let result = await window.electronAPI.remoteConnect(binding, connectOptions)
      if (!result.ok && result.hostKey && (result.code === 'host-key-unknown' || result.code === 'host-key-changed')) {
        const { host, fingerprint, previous, hopIndex, role, label } = result.hostKey
        // 自动路径绝不弹指纹确认框（TOFU 红线）：把待确认状态交回调用方。
        // 归属字段原样透传（跳板机的指纹 ≠ 目标机的指纹）。
        if (reason === 'auto') {
          const pending = result.error ?? '需要确认 SSH 主机指纹'
          errors.value = { ...errors.value, [poolKey]: pending }
          setStatus({ ...result.status, connected: false, lastError: pending })
          const hostKeyInfo: RemoteHostKeyInfo = {
            host,
            fingerprint,
            ...(previous ? { previous } : {}),
            ...(typeof hopIndex === 'number' ? { hopIndex } : {}),
            ...(role ? { role } : {}),
            ...(label ? { label } : {})
          }
          pendingHostKeys.value = { ...pendingHostKeys.value, [poolKey]: hostKeyInfo }
          return {
            ok: false,
            needsConfirm: true,
            hostKey: hostKeyInfo,
            error: pending
          }
        }
        // 归属提示：跳板机的指纹 ≠ 目标机的指纹（TOFU 被多跳稀释的防线）。
        const ownerNote =
          role === 'jump'
            ? `\n注意：这是跳板机「${label || host}」的指纹，不是目标机 ${binding.host} 的。`
            : ''
        const message =
          result.code === 'host-key-changed'
            ? `SSH 主机指纹已变化：\n${host}${ownerNote}\n旧指纹：${previous ?? '（无）'}\n新指纹：${fingerprint}\n\n容器可能被重建。确认信任新指纹并连接？`
            : `首次连接需要确认 SSH 主机指纹：\n${host}${ownerNote}\n指纹：${fingerprint}\n\n确认信任并连接？`
        const accepted = window.confirm(message)
        if (!accepted) {
          errors.value = { ...errors.value, [poolKey]: '已取消主机指纹确认' }
          setStatus({ ...result.status, connected: false, lastError: '已取消主机指纹确认' })
          return { ok: false, rejected: true, error: '已取消主机指纹确认' }
        }
        // 把用户确认的指纹带回主进程：主进程会把它与本次握手实际拿到的指纹做相等比对。
        result = await window.electronAPI.remoteConnect(binding, {
          ...connectOptions,
          acceptFingerprint: fingerprint
        })
      }
      setStatus(result.status)
      if (result.ok) {
        const nextErrors = { ...errors.value }
        delete nextErrors[poolKey]
        errors.value = nextErrors
        const nextCodes = { ...failureCodes.value }
        delete nextCodes[poolKey]
        failureCodes.value = nextCodes
        // 连上了 → 待确认指纹的入口可以消失（下次需要时会重新出现）。
        if (pendingHostKeys.value[poolKey]) {
          const nextPending = { ...pendingHostKeys.value }
          delete nextPending[poolKey]
          pendingHostKeys.value = nextPending
        }
        // 目录校验（主进程在 connect 成功后 stat 一次）：路径填错要让用户看得见。
        const nextDirErrors = { ...dirErrors.value }
        if (result.dirExists === false && result.dirError) nextDirErrors[poolKey] = result.dirError
        else delete nextDirErrors[poolKey]
        dirErrors.value = nextDirErrors
        return { ok: true }
      }
      const code = result.code ?? ''
      if (AUTH_FAILURE_CODES.includes(code)) {
        failureCodes.value = { ...failureCodes.value, [poolKey]: code }
      } else if (code) {
        const nextCodes = { ...failureCodes.value }
        delete nextCodes[poolKey]
        failureCodes.value = nextCodes
      }
      const message = result.error ?? '连接失败'
      errors.value = { ...errors.value, [poolKey]: message }
      return { ok: false, error: message, ...(code ? { code } : {}) }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      errors.value = { ...errors.value, [poolKey]: message }
      return { ok: false, error: message }
    } finally {
      const next = { ...connecting.value }
      delete next[poolKey]
      connecting.value = next
    }
  }

  async function disconnect(poolKey: string): Promise<void> {
    await window.electronAPI.remoteDisconnect(poolKey)
    const status = statuses.value[poolKey]
    if (status) setStatus({ ...status, connected: false, reconnecting: false, attempts: 0 })
    const nextDirErrors = { ...dirErrors.value }
    delete nextDirErrors[poolKey]
    dirErrors.value = nextDirErrors
    const nextCodes = { ...failureCodes.value }
    delete nextCodes[poolKey]
    failureCodes.value = nextCodes
    if (pendingHostKeys.value[poolKey]) {
      const nextPending = { ...pendingHostKeys.value }
      delete nextPending[poolKey]
      pendingHostKeys.value = nextPending
    }
  }

  /** 从主进程同步一次全量状态（app 启动 / 面板打开时调用）。 */
  async function load(): Promise<void> {
    const list = await window.electronAPI.remoteList()
    const next: Record<string, RemoteConnectionStatus> = { ...statuses.value }
    for (const status of list) next[status.poolKey] = status
    statuses.value = next
  }

  /**
   * 订阅主进程事件：意外断开 + 交互式认证。
   *
   * **只订阅一次**：`authEventBound` 是模块级标记，热重载 / 组件重新挂载时不会重复绑定
   * （重复绑定会让同一条认证事件被处理两次，倒计时与步骤列表会错乱）。
   */
  function bindEvents(): () => void {
    const offClosed = window.electronAPI.remoteConnectionClosed((event) => {
      const current = statuses.value[event.poolKey]
      if (!current) return
      setStatus({
        ...current,
        connected: false,
        reconnecting: !event.expected,
        lastError: event.expected ? undefined : event.reason
      })
      if (!event.expected) {
        errors.value = { ...errors.value, [event.poolKey]: event.reason }
      }
    })
    if (!authEventBound && typeof window.electronAPI.remoteAuthEvent === 'function') {
      authEventBound = true
      offAuthEvent = window.electronAPI.remoteAuthEvent((event) => applyAuthEvent(event))
    }
    return () => {
      offClosed()
      if (authEventBound) {
        authEventBound = false
        offAuthEvent?.()
        offAuthEvent = null
      }
    }
  }

  return {
    statuses, connecting, errors, dirErrors, failureCodes,
    authSessions, activeAuthSessionId, activeAuth, pendingHostKeys,
    statusOf, isConnected, errorOf, dirErrorOf, setStatus, refresh, connect, disconnect, load, bindEvents,
    viaOf, authPendingOf, failureCodeOf, needsAuth, pendingHostKeyOf,
    authSessionOfPool, applyAuthEvent, answerAuth, cancelAuth, restoreAuth, dismissAuth
  }
})
