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
import { ref } from 'vue'
import { unwrapReactiveDeep } from '../utils/reactivePlain'
import type { RemoteConnectionStatus, RemoteProjectBinding } from '@shared/remoteProject'
import type { Project } from './projects'

/** 连接意图：`manual` 是用户点的（可弹指纹确认），`auto` 是按需自动（绝不弹框）。 */
export type RemoteConnectReason = 'auto' | 'manual'

export interface RemoteConnectUiResult {
  ok: boolean
  error?: string
  /** 用户拒绝了主机指纹确认 */
  rejected?: boolean
  /**
   * 需要用户确认主机指纹（自动路径不弹框，把这个标记交回调用方去展示入口）。
   */
  needsConfirm?: boolean
  /** `needsConfirm` 时的主机指纹信息 */
  hostKey?: { host: string; fingerprint: string; previous?: string }
}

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
    const connectOptions = {
      ...(options.acceptFingerprint ? { acceptFingerprint: options.acceptFingerprint } : {}),
      ...(options.autoRotateHostKey === true ? { autoRotateHostKey: true } : {})
    }
    connecting.value = { ...connecting.value, [poolKey]: true }
    try {
      let result = await window.electronAPI.remoteConnect(binding, connectOptions)
      if (!result.ok && result.hostKey && (result.code === 'host-key-unknown' || result.code === 'host-key-changed')) {
        const { host, fingerprint, previous } = result.hostKey
        // 自动路径绝不弹指纹确认框（TOFU 红线）：把待确认状态交回调用方。
        if (reason === 'auto') {
          const pending = result.error ?? '需要确认 SSH 主机指纹'
          errors.value = { ...errors.value, [poolKey]: pending }
          setStatus({ ...result.status, connected: false, lastError: pending })
          return {
            ok: false,
            needsConfirm: true,
            hostKey: { host, fingerprint, ...(previous ? { previous } : {}) },
            error: pending
          }
        }
        const message =
          result.code === 'host-key-changed'
            ? `SSH 主机指纹已变化：\n${host}\n旧指纹：${previous ?? '（无）'}\n新指纹：${fingerprint}\n\n容器可能被重建。确认信任新指纹并连接？`
            : `首次连接需要确认 SSH 主机指纹：\n${host}\n指纹：${fingerprint}\n\n确认信任并连接？`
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
        // 目录校验（主进程在 connect 成功后 stat 一次）：路径填错要让用户看得见。
        const nextDirErrors = { ...dirErrors.value }
        if (result.dirExists === false && result.dirError) nextDirErrors[poolKey] = result.dirError
        else delete nextDirErrors[poolKey]
        dirErrors.value = nextDirErrors
        return { ok: true }
      }
      errors.value = { ...errors.value, [poolKey]: result.error ?? '连接失败' }
      return { ok: false, error: result.error }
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
  }

  /** 从主进程同步一次全量状态（app 启动 / 面板打开时调用）。 */
  async function load(): Promise<void> {
    const list = await window.electronAPI.remoteList()
    const next: Record<string, RemoteConnectionStatus> = { ...statuses.value }
    for (const status of list) next[status.poolKey] = status
    statuses.value = next
  }

  /** 订阅意外断开事件（主进程的 close 监听 → 这里更新状态）。 */
  function bindEvents(): () => void {
    return window.electronAPI.remoteConnectionClosed((event) => {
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
  }

  return {
    statuses, connecting, errors, dirErrors,
    statusOf, isConnected, errorOf, dirErrorOf, setStatus, refresh, connect, disconnect, load, bindEvents
  }
})
