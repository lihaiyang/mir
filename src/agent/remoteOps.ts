/**
 * Agent 侧的远程执行面（Pi SDK 的 6 组 `operations` 接口的远程实现）。
 *
 * 全部走 ACP 的 `extMethod('mir/remote/*')` 打到主进程，由主进程用现有的
 * `RemoteSshPool` / `RemoteFileSystem` 执行（连接池与主机指纹存储只有一份，见
 * src/shared/remoteAgent.ts 的设计说明）。
 *
 * 路径语义（**单一真源在主进程**）：Pi 传进来的绝对路径是「锚点下的本地路径」，
 * 这里**原样转发**，主进程统一用 `toRemotePath(anchorPath, remotePath, p)` 换算并过
 * `assertRemotePath` 校验。Agent 侧不再算一次，避免两端算出不同结果。
 *
 * 关于「相对路径」：Pi 内置工具在进 operations 之前已经各自调过 `resolveToCwd(path, ctx?.cwd || cwd)`
 * （read / write / edit / ls / find 的 searchPath、bash 的 spawn cwd 全部是绝对路径），
 * 所以这里的入参必然是绝对路径。**唯一的例外是自写的远程 grep**（见 remoteGrep.ts，
 * 它不经过 Pi 内置的解析，因此自己调 `resolveRemoteGrepPath` 后再发）。
 *
 * 未连接 / 非远程会话时主进程会直接抛错，这里原样上抛 —— **绝不回退本机执行**。
 */
import { REMOTE_EXT, REMOTE_EXT_NOTIFY, REMOTE_PUSH } from '../shared/remoteAgent'
import type {
  RemoteExtExecData,
  RemoteExtExecExit,
  RemoteExtGrepResult,
  RemoteExtLsResult,
  RemoteExtReadResult,
  RemoteExtStatResult
} from '../shared/remoteAgent'

/** Agent → 主进程的 ACP 扩展调用桥（HarnessAgent 的 connection 实现它）。 */
export interface RemoteRpc {
  call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>
  notify(method: string, params: Record<string, unknown>): Promise<void>
}

export interface RemoteSessionInfo {
  poolKey: string
  remotePath: string
  anchorPath: string
}

/* -------------------------------------------------------------------------- */
/* 流式 exec 的 execId 注册表                                                  */
/* -------------------------------------------------------------------------- */

interface PendingExec {
  onData: (stream: 'stdout' | 'stderr', chunk: Buffer) => void
  resolve: (exit: RemoteExtExecExit) => void
}

/**
 * `execId → 回调` 的注册表。
 *
 * 为什么要注册表：`mir/remote/exec` 只立刻返回 `{execId}`，输出与退出是主进程
 * 通过 extNotification 推回来的（agent 的 stdout 是 ACP 协议通道，不能直接写）。
 */
export class RemoteExecRegistry {
  private readonly pending = new Map<string, PendingExec>()

  /** 登记一次 exec（必须在发出请求**之前**登记，避免首屏输出先到被丢）。 */
  register(execId: string, entry: PendingExec): void {
    this.pending.set(execId, entry)
  }

  has(execId: string): boolean {
    return this.pending.has(execId)
  }

  get size(): number {
    return this.pending.size
  }

  /**
   * 处理主进程推来的 `mir/remote/exec-data` / `mir/remote/exec-exit` 通知。
   * 返回 true 表示已消费（调用方不必再走其它通知分支）。
   */
  handleNotification(method: string, params: Record<string, unknown>): boolean {
    if (method === REMOTE_PUSH.execData) {
      const payload = params as unknown as RemoteExtExecData
      const entry = this.pending.get(payload.execId)
      if (!entry) return true
      const chunk = Buffer.from(String(payload.data ?? ''), 'base64')
      entry.onData(payload.stream === 'stderr' ? 'stderr' : 'stdout', chunk)
      return true
    }
    if (method === REMOTE_PUSH.execExit) {
      const payload = params as unknown as RemoteExtExecExit
      const entry = this.pending.get(payload.execId)
      if (!entry) return true
      this.pending.delete(payload.execId)
      entry.resolve(payload)
      return true
    }
    return false
  }

  /** 连接断开时把所有挂起的 exec 以错误收尾，避免 Promise 永久悬空。 */
  failAll(message: string): void {
    for (const [execId, entry] of [...this.pending.entries()]) {
      this.pending.delete(execId)
      entry.resolve({
        execId,
        exitCode: null,
        truncated: false,
        timedOut: false,
        aborted: false,
        error: message
      })
    }
  }
}

/** 进程级注册表：HarnessAgent.extNotification 把推送转进来。 */
export const remoteExecRegistry = new RemoteExecRegistry()

/* -------------------------------------------------------------------------- */
/* 图片 MIME 探测（按扩展名，避免为了探类型把大文件整份拉回来）                    */
/* -------------------------------------------------------------------------- */

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}

/** 按扩展名判图片 MIME；不是图片返回 null。 */
export function detectRemoteImageMimeType(filePath: string): string | null {
  const lower = String(filePath ?? '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot === -1) return null
  return IMAGE_MIME_BY_EXT[lower.slice(dot)] ?? null
}

/* -------------------------------------------------------------------------- */
/* operations 工厂                                                             */
/* -------------------------------------------------------------------------- */

export interface RemoteOperationsOptions {
  /** 会话 ID：主进程靠它找到远程绑定 */
  sessionId: string
  rpc: RemoteRpc
  /** exec 推送注册表（缺省用进程级单例） */
  registry?: RemoteExecRegistry
}

/** 把 Pi 期望的 `{ isDirectory: () => boolean }` 形态包出来（Pi 的 ls 工具会直接调它）。 */
function statShape(stat: RemoteExtStatResult): { isDirectory: () => boolean; size: number } {
  return { isDirectory: () => stat.isDirectory, size: stat.size }
}

/** 「目标不存在」类错误（区别于连接 / 权限 / 参数类错误）。 */
const NOT_FOUND_RE = /(no such file|not found|does not exist|ENOENT|不存在)/i

function isNotFoundError(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '')
  if (code === 'ENOENT' || code === 'FS_NOT_FOUND') return true
  return NOT_FOUND_RE.test(String((error as Error)?.message ?? error))
}

/**
 * 造一整套远程 `operations`（read / write / edit / ls / find / bash）。
 *
 * 注意 grep 不在这里：Pi 的 `GrepOperations` 只有 `isDirectory`，grep 本体仍会在本地
 * spawn ripgrep —— 远程 grep 必须自己写一个同名 ToolDefinition（见 remoteGrep.ts）。
 */
export function createRemoteOperations(options: RemoteOperationsOptions) {
  const { sessionId, rpc } = options
  const registry = options.registry ?? remoteExecRegistry
  const base = { sessionId }

  const stat = async (path: string): Promise<RemoteExtStatResult> =>
    (await rpc.call(REMOTE_EXT.stat, { ...base, path })) as unknown as RemoteExtStatResult

  const readBase64 = async (path: string): Promise<Buffer> => {
    const res = (await rpc.call(REMOTE_EXT.read, {
      ...base,
      path,
      encoding: 'base64'
    })) as unknown as RemoteExtReadResult
    return Buffer.from(String(res.base64 ?? ''), 'base64')
  }

  const exists = async (path: string): Promise<boolean> => {
    try {
      await stat(path)
      return true
    } catch (error) {
      // 只有「确实不存在」才返回 false。连接类 / 未绑定 / 非法路径等错误必须上抛，
      // 否则 Pi 的 ls / find 会把它报成「Path not found」，掩盖真正的「远程容器未连接」。
      if (isNotFoundError(error)) return false
      throw error
    }
  }

  const access = async (path: string): Promise<void> => {
    const info = await stat(path)
    if (!info.isFile && !info.isDirectory) throw new Error(`远程路径不可读：${path}`)
  }

  const mkdir = async (dir: string): Promise<void> => {
    if (!dir) return
    await rpc.call(REMOTE_EXT.mkdir, { ...base, path: dir })
  }

  const writeText = async (path: string, content: string): Promise<void> => {
    await rpc.call(REMOTE_EXT.write, { ...base, path, content })
  }

  /** ReadOperations / EditOperations 共用的读文件（Buffer 语义，图片与文本都能用）。 */
  const readFile = async (absolutePath: string): Promise<Buffer> => readBase64(absolutePath)

  const readOps = {
    readFile,
    access,
    detectImageMimeType: async (absolutePath: string): Promise<string | null> =>
      detectRemoteImageMimeType(absolutePath)
  }

  const writeOps = {
    writeFile: writeText,
    mkdir
  }

  const editOps = {
    readFile,
    writeFile: writeText,
    access
  }

  const lsOps = {
    exists,
    stat: async (absolutePath: string) => statShape(await stat(absolutePath)),
    readdir: async (absolutePath: string): Promise<string[]> => {
      const res = (await rpc.call(REMOTE_EXT.ls, {
        ...base,
        path: absolutePath
      })) as unknown as RemoteExtLsResult
      return (res.entries ?? []).map((entry) => entry.name)
    }
  }

  const findOps = {
    exists,
    glob: async (
      pattern: string,
      cwd: string,
      opts: { ignore: string[]; limit: number }
    ): Promise<string[]> => {
      const res = (await rpc.call(REMOTE_EXT.find, {
        ...base,
        path: cwd,
        pattern,
        ignore: opts?.ignore ?? [],
        limit: opts?.limit
      })) as unknown as { files?: string[] }
      return res.files ?? []
    }
  }

  const bashOps = {
    /**
     * 远程执行一条命令并流式回传输出。
     *
     * 约定（照 Pi 的 `BashOperations`）：
     *   - `timeout` 单位是**秒**（Pi 传的就是 schema 里的秒数），这里换算成毫秒；
     *   - 返回 `{ exitCode }`，被信号杀掉时按 shell 惯例给 `128 + signum`；
     *   - `signal` 触发时先发 `mir/remote/exec-signal`（主进程 INT + close），再以 `aborted` 拒绝。
     */
    exec: async (
      command: string,
      cwd: string,
      execOptions: {
        onData: (data: Buffer) => void
        signal?: AbortSignal
        timeout?: number
        env?: NodeJS.ProcessEnv
      }
    ): Promise<{ exitCode: number | null }> => {
      if (execOptions.signal?.aborted) throw new Error('aborted')
      const timeoutSecs = execOptions.timeout
      const timeoutMs =
        typeof timeoutSecs === 'number' && Number.isFinite(timeoutSecs) && timeoutSecs > 0
          ? Math.round(timeoutSecs * 1000)
          : undefined
      // execId 由 agent 侧生成并先登记：主进程立刻返回 {execId} 后可能马上就推首屏输出，
      // 若等响应回来再登记，首屏 chunk 会丢。
      const execId = `exec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
      let resolveExit: (exit: RemoteExtExecExit) => void = () => {}
      const exitPromise = new Promise<RemoteExtExecExit>((resolve) => {
        resolveExit = resolve
      })
      registry.register(execId, {
        onData: (_stream, chunk) => execOptions.onData(chunk),
        resolve: (exit) => resolveExit(exit)
      })

      const onAbort = (): void => {
        void rpc
          .notify(REMOTE_EXT_NOTIFY.execSignal, { sessionId, execId })
          .catch(() => undefined)
      }
      execOptions.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const started = (await rpc.call(REMOTE_EXT.exec, {
          ...base,
          execId,
          command,
          cwd,
          ...(timeoutMs ? { timeoutMs } : {})
        })) as unknown as { execId?: string }
        // 主进程可能回一个自己生成的 execId（正常情况下会用我们传的那个）
        const remoteExecId = typeof started?.execId === 'string' ? started.execId : execId
        if (remoteExecId !== execId) {
          const entry = { onData: (_s: 'stdout' | 'stderr', chunk: Buffer) => execOptions.onData(chunk), resolve: resolveExit }
          registry.register(remoteExecId, entry)
        }
        const exit = await exitPromise
        if (execOptions.signal?.aborted || exit.aborted) throw new Error('aborted')
        if (exit.error) throw new Error(exit.error)
        if (exit.timedOut) {
          throw new Error(`timeout:${timeoutSecs ?? Math.round((timeoutMs ?? 0) / 1000)}`)
        }
        return { exitCode: exit.exitCode ?? exitCodeFromSignal(exit.signal) }
      } finally {
        execOptions.signal?.removeEventListener('abort', onAbort)
      }
    }
  }

  return { readOps, writeOps, editOps, lsOps, findOps, bashOps, stat }
}

/** 被信号杀掉时按 shell 惯例给 `128 + signum`（未知信号退回 1，避免被当成成功）。 */
export function exitCodeFromSignal(signal?: string): number {
  const map: Record<string, number> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGKILL: 9,
    SIGTERM: 15
  }
  if (!signal) return 1
  const num = map[signal]
  return typeof num === 'number' ? 128 + num : 1
}

/** 远程 grep 的调用封装（供 remoteGrep.ts 用，便于单测单独打桩）。 */
export async function callRemoteGrep(
  rpc: RemoteRpc,
  sessionId: string,
  params: {
    pattern: string
    path: string
    glob?: string
    ignoreCase?: boolean
    literal?: boolean
    context?: number
    limit?: number
  }
): Promise<RemoteExtGrepResult> {
  const res = (await rpc.call(REMOTE_EXT.grep, {
    sessionId,
    pattern: params.pattern,
    path: params.path,
    ...(params.glob ? { glob: params.glob } : {}),
    ...(params.ignoreCase ? { ignoreCase: true } : {}),
    ...(params.literal ? { literal: true } : {}),
    ...(params.context ? { context: params.context } : {}),
    ...(params.limit ? { limit: params.limit } : {})
  })) as unknown as RemoteExtGrepResult
  return {
    matches: Array.isArray(res?.matches) ? res.matches : [],
    limitReached: res?.limitReached === true,
    fallback: res?.fallback === true
  }
}
