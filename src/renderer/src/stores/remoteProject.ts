/**
 * 远程项目连接状态 store（渲染层）。
 *
 * 只做三件事：
 *   1. 缓存每个 poolKey 的连接状态（供文件树/终端/左栏同步读）；
 *   2. 提供 `connect(project, options)` —— 处理主机指纹确认的两条分支：
 *      首次连接拿到 `host-key-unknown` → 弹一次确认 → 带 `acceptFingerprint` 重连；
 *      指纹变化拿到 `host-key-changed` → 弹一次确认（显示旧指纹 → 新指纹）→ 重连；
 *   3. 监听主进程的 `remote:connection-closed`（意外断开）更新状态。
 *
 * 重要：**激活/重载不自动重连**（照抄 dsh 的策略）。只有「已连接过又意外断开」才由
 * 主进程的退避 supervisor 自动重连。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { RemoteConnectionStatus, RemoteProjectBinding } from '@shared/remoteProject'
import type { Project } from './projects'

export interface RemoteConnectUiResult {
  ok: boolean
  error?: string
  /** 用户拒绝了主机指纹确认 */
  rejected?: boolean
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
    const status = await window.electronAPI.remoteStatus(poolKey, binding)
    setStatus(status)
    return status
  }

  /**
   * 连接一个远程项目。主机指纹首次出现 / 发生变化时，弹一次原生确认框
   * （Electron 的 dialog 由主进程做？不 —— 这里用渲染层的 confirm，最省事且与现有代码风格一致）。
   */
  async function connect(
    project: Project,
    options: { acceptFingerprint?: string; autoRotateHostKey?: boolean } = {}
  ): Promise<RemoteConnectUiResult> {
    const binding = project.remote
    if (!binding) return { ok: false, error: '不是远程项目' }
    const poolKey = binding.poolKey
    if (connecting.value[poolKey]) return { ok: false, error: '正在连接中' }
    connecting.value = { ...connecting.value, [poolKey]: true }
    try {
      let result = await window.electronAPI.remoteConnect(binding, options)
      if (!result.ok && result.hostKey && (result.code === 'host-key-unknown' || result.code === 'host-key-changed')) {
        const { host, fingerprint, previous } = result.hostKey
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
          ...options,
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
