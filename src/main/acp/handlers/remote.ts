/**
 * Agent 远程执行面的主进程侧 ACP handler（`mir/remote/*` 服务端分发）。
 *
 * 职责：把 Agent 子进程发来的远程操作请求，转成对**现有** `RemoteSshPool` / `RemoteFileSystem`
 * 的调用（连接池与主机指纹存储保持唯一一份，见 src/shared/remoteAgent.ts 的设计说明）。
 *
 * 三条铁律：
 *   1. **未连接先按需自动连一次，仍不行就报错**，绝不静默回退本地 —— 错误文本要告诉用户去点「连接」；
 *      自动连接由调用方注入（`ensureConnected`），**不绕过主机指纹确认**；
 *   2. **路径换算在这一次做**（`toRemotePath` + `assertRemotePath`），agent 只传原样路径；
 *   3. **会话必须已登记远程绑定**（`bindSessionRemote`），否则任何 `mir/remote/*` 都拒绝，
 *      避免本地项目 / assistant-main 会话误走远程。
 *
 * 本模块**不 import electron**（pool / fs 由调用方注入），便于纯 Node 单测。
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { toLocalPath, toRemotePath } from '../../../shared/pathMap'
import {
  REMOTE_EXT,
  REMOTE_EXT_NOTIFY,
  REMOTE_PUSH,
  type RemoteExtExecData,
  type RemoteExtExecExit,
  type RemoteExtGrepResult,
  type RemoteExtLsResult,
  type RemoteExtReadResult,
  type RemoteExtStatResult,
  type RemoteExtWriteResult
} from '../../../shared/remoteAgent'
import { MAX_FILE_BYTES, assertRemotePath, type RemoteFileSystem } from '../../remote/remoteFs'
import type { RemoteSshPool, RemoteExecResult } from '../../remote/sshPool'

/** 会话的远程绑定（主进程登记，handler 消费）。 */
export interface SessionRemoteBinding {
  /** 连接池键（`host:port:user:remotePath`） */
  poolKey: string
  remotePath: string
  anchorPath: string
}

/** 主进程 → Agent 的推送通道（由 AcpClient 注入）。 */
export interface RemotePushChannel {
  notify: (method: string, params: Record<string, unknown>) => void
}

export interface RemoteHandlerDeps {
  pool: RemoteSshPool
  files: RemoteFileSystem
  /** 主进程 → Agent 的 extNotification 通道（按 agentId 绑定的那个连接） */
  push: RemotePushChannel
  /**
   * 按需自动连接（未连接时由主进程尝试连一次，**不绕过主机指纹确认**）。
   * 可选：单测 / 没有自动连接能力的宿主可以不给，此时未连接就按原文案报错。
   */
  ensureConnected?: (poolKey: string) => Promise<void>
}

/** 运行中的远程 exec（用于 agent 侧 abort → INT/close）。 */
interface RunningExec {
  abort: () => void
}

const bindings = new Map<string, SessionRemoteBinding>()
const running = new Map<string, RunningExec>()

/** 登记会话的远程绑定（`session/new` / `session/load` / `session/resume` 时调用）。 */
export function bindSessionRemote(sessionId: string, binding: SessionRemoteBinding): void {
  if (!sessionId) return
  if (!binding?.poolKey || !binding.remotePath?.startsWith('/') || !binding.anchorPath) return
  bindings.set(sessionId, {
    poolKey: binding.poolKey,
    remotePath: binding.remotePath,
    anchorPath: binding.anchorPath
  })
}

/** 注销会话的远程绑定（会话关闭 / 失败回滚时调用）。 */
export function unbindSessionRemote(sessionId: string): void {
  bindings.delete(sessionId)
}

/** 当前会话是否绑定了远程项目（单测 / 诊断用）。 */
export function getSessionRemoteBinding(sessionId: string): SessionRemoteBinding | undefined {
  return bindings.get(sessionId)
}

/** 清空所有登记（模块卸载 / 测试重置）。 */
export function resetRemoteBindings(): void {
  bindings.clear()
  running.clear()
}

/** 当前正在跑的远程 exec 数量（诊断用）。 */
export function runningExecCount(): number {
  return running.size
}

function requireSessionId(params: Record<string, unknown>): string {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
  if (!sessionId) throw new Error('缺少会话 ID')
  return sessionId
}

/**
 * 取会话的远程绑定；未绑定 / 未连接直接报错（**绝不回退本地**）。
 */
function requireBinding(sessionId: string): SessionRemoteBinding {
  const binding = bindings.get(sessionId)
  if (!binding) {
    throw new Error('当前会话不是远程项目会话，远程操作不可用')
  }
  return binding
}

/**
 * 确认远程连接可用：已连接直接放行，未连接就按需自动连一次（有预算、可失败、
 * **绝不绕过主机指纹确认**）；仍不成立就按原文案报错（不会回退到本机执行）。
 */
async function requireConnected(deps: RemoteHandlerDeps, binding: SessionRemoteBinding): Promise<void> {
  if (deps.pool.has(binding.poolKey)) return
  if (deps.ensureConnected) {
    try {
      await deps.ensureConnected(binding.poolKey)
    } catch {
      /* 自动连接失败：按原文案报错，不泄露内部细节 */
    }
  }
  if (!deps.pool.has(binding.poolKey)) {
    throw new Error(
      '远程容器未连接，请先在项目里点「连接」再重试（不会回退到本机执行）'
    )
  }
}

/**
 * 路径换算：入参可能是锚点下的本地绝对路径，也可能是远程绝对路径。
 * 落在锚点内 → 改写成 `remotePath/<相对路径>`；否则原样保留并过 `assertRemotePath`。
 */
export function resolveRemotePath(binding: SessionRemoteBinding, raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) throw new Error('远程路径不能为空')
  const mapped = toRemotePath(binding.anchorPath, binding.remotePath, value)
  return assertRemotePath(mapped)
}

/** 本地路径是否落在锚点内（`host_upload` 的 remotePath 允许传锚点路径）。 */
function looksLikeAnchorPath(binding: SessionRemoteBinding, value: string): boolean {
  const norm = value.replace(/\\/g, '/')
  const anchor = binding.anchorPath.replace(/\\/g, '/')
  return norm === anchor || norm.startsWith(anchor + '/')
}

/* -------------------------------------------------------------------------- */
/* 各 op 的实现                                                                */
/* -------------------------------------------------------------------------- */

async function opStat(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<RemoteExtStatResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const stat = await deps.files.stat(binding.poolKey, remote)
  return { isDirectory: stat.isDirectory, isFile: stat.isFile, size: stat.size, mtime: stat.mtime }
}

async function opRead(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<RemoteExtReadResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const encoding = params.encoding === 'base64' ? 'base64' : 'utf8'
  if (encoding === 'base64') {
    const maxBytes = typeof params.maxBytes === 'number' ? params.maxBytes : MAX_FILE_BYTES
    const { buffer, size } = await deps.files.readBytes(binding.poolKey, remote, maxBytes)
    return { base64: buffer.toString('base64'), size, revision: sha256Hex(buffer) }
  }
  const file = await deps.files.readFile(binding.poolKey, remote)
  return { content: file.content, size: Buffer.byteLength(file.content, 'utf-8'), revision: file.revision }
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

async function opWrite(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<RemoteExtWriteResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const rawContent = params.content
  const rawBase64 = params.contentBase64
  let content: string
  if (typeof rawBase64 === 'string') {
    content = Buffer.from(rawBase64, 'base64').toString('utf-8')
  } else if (typeof rawContent === 'string') {
    content = rawContent
  } else {
    throw new Error('写入内容缺失')
  }
  // revision 传了就走编辑器那套乐观锁；没传（Agent 的 write/edit 工具）走覆盖写。
  if (typeof params.revision === 'string' && params.revision) {
    return deps.files.writeFile(binding.poolKey, remote, content, params.revision)
  }
  return deps.files.putFile(binding.poolKey, remote, content)
}

async function opMkdir(deps: RemoteHandlerDeps, params: Record<string, unknown>): Promise<{ ok: true }> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  await deps.files.mkdirRecursive(binding.poolKey, remote)
  return { ok: true }
}

async function opLs(deps: RemoteHandlerDeps, params: Record<string, unknown>): Promise<RemoteExtLsResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const entries = await deps.files.readdir(binding.poolKey, remote)
  return {
    entries: entries.map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory,
      size: entry.size ?? 0,
      mtime: entry.mtime ?? 0
    }))
  }
}

async function opFind(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<{ files: string[] }> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const pattern = typeof params.pattern === 'string' ? params.pattern : ''
  if (!pattern.trim()) throw new Error('查找模式不能为空')
  const ignore = Array.isArray(params.ignore)
    ? params.ignore.filter((v): v is string => typeof v === 'string')
    : undefined
  const limit = typeof params.limit === 'number' ? params.limit : undefined
  const files = await deps.files.glob(binding.poolKey, remote, pattern, { ignore, limit })
  // 远程 glob 返回的是容器内的绝对路径；回给 Agent 前换算回**锚点本地路径**，
  // 这样 Pi 的 find 工具用 path.relative(searchPath, p) 才能算出干净相对路径。
  return {
    files: files.map((file) => toLocalPath(binding.anchorPath, binding.remotePath, file))
  }
}

async function opGrep(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<RemoteExtGrepResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remote = resolveRemotePath(binding, params.path)
  const pattern = typeof params.pattern === 'string' ? params.pattern : ''
  if (!pattern) throw new Error('搜索模式不能为空')
  const result = await deps.files.grep(binding.poolKey, remote, pattern, {
    glob: typeof params.glob === 'string' && params.glob ? params.glob : undefined,
    ignoreCase: params.ignoreCase === true,
    literal: params.literal === true,
    context: typeof params.context === 'number' ? params.context : undefined,
    limit: typeof params.limit === 'number' ? params.limit : undefined
  })
  return result
}

/**
 * 启动一条流式远程 exec：立刻返回 `{ execId }`，输出与退出通过 extNotification 推回 agent。
 *
 * 这里刻意「不 await 命令跑完」——`extMethod` 是要立刻回包的，否则 Agent 的 bash 工具
 * 会等到超时。输出与退出走 `mir/remote/exec-data` / `mir/remote/exec-exit`。
 */
async function opExec(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<{ execId: string }> {
  const notify = deps.push.notify
  const binding = requireBinding(requireSessionId(params))
  // 未连接时先按需自动连一次（异步），确认连接可用后再启动流式 exec。
  await requireConnected(deps, binding)
  const command = typeof params.command === 'string' ? params.command : ''
  if (!command.trim()) throw new Error('远程命令不能为空')
  const rawCwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : undefined
  const cwd = rawCwd ? resolveRemotePath(binding, rawCwd) : binding.remotePath
  const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined
  const maxBytes = typeof params.maxBytes === 'number' ? params.maxBytes : undefined

  const execId = typeof params.execId === 'string' && params.execId ? params.execId : `exec_${randomUUID()}`
  const controller = new AbortController()
  running.set(execId, { abort: () => controller.abort() })

  void (async () => {
    try {
      const result: RemoteExecResult = await deps.pool.exec(binding.poolKey, command, {
        cwd,
        timeoutMs,
        maxBytes,
        signal: controller.signal,
        onData: (stream, chunk) => {
          const payload: RemoteExtExecData = {
            execId,
            stream,
            data: chunk.toString('base64')
          }
          notify(REMOTE_PUSH.execData, payload as unknown as Record<string, unknown>)
        }
      })
      const exit: RemoteExtExecExit = {
        execId,
        exitCode: result.exitCode,
        ...(result.signal ? { signal: result.signal } : {}),
        truncated: result.truncated,
        timedOut: result.timedOut,
        aborted: result.aborted
      }
      notify(REMOTE_PUSH.execExit, exit as unknown as Record<string, unknown>)
    } catch (error) {
      const exit: RemoteExtExecExit = {
        execId,
        exitCode: null,
        truncated: false,
        timedOut: false,
        aborted: false,
        error: String((error as Error)?.message ?? error)
      }
      notify(REMOTE_PUSH.execExit, exit as unknown as Record<string, unknown>)
    } finally {
      running.delete(execId)
    }
  })()

  return { execId }
}

/** `mir/remote/exec-signal`：Agent 侧 abort → 主进程发 INT/close。 */
export function handleExecSignal(params: Record<string, unknown>): void {
  const execId = typeof params.execId === 'string' ? params.execId : ''
  if (!execId) return
  running.get(execId)?.abort()
}

/**
 * `host_upload` 用：本机文件 → 容器。
 *
 * 与 `mir/remote/write` 的区别是**字节语义**：上传的是本地二进制文件，不能按 UTF-8 文本传输。
 * 这里直接读本地文件（`localPath` 是宿主机路径，不参与锚点换算），再以文本（UTF-8）写入远程。
 * 非 UTF-8 的二进制文件会被拒绝（远程写入走文本协议），并在错误里说清楚。
 */
async function opUpload(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<RemoteExtWriteResult> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const localPath = typeof params.localPath === 'string' ? params.localPath.trim() : ''
  if (!localPath) throw new Error('本机路径不能为空')
  const remoteArg = typeof params.remotePath === 'string' ? params.remotePath.trim() : ''
  if (!remoteArg) throw new Error('远程路径不能为空')
  const remote = looksLikeAnchorPath(binding, remoteArg)
    ? resolveRemotePath(binding, remoteArg)
    : assertRemotePath(remoteArg)

  const stat = await fs.promises.stat(localPath)
  if (!stat.isFile()) throw new Error('本机路径不是普通文件')
  if (stat.size > MAX_FILE_BYTES) throw new Error('仅支持上传 4 MiB 以内的文本文件')
  const buffer = await fs.promises.readFile(localPath)
  if (buffer.includes(0)) throw new Error('不能上传二进制文件（含 NUL 字节）')
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error('仅支持上传 UTF-8 文本文件')
  }
  return deps.files.putFile(binding.poolKey, remote, content)
}

/**
 * `host_download` 用：容器 → 本机。
 *
 * 远程文件按 UTF-8 文本读回（二进制读不了，与上传对称），写到宿主机 `localPath`
 * （`localPath` 为宿主机路径，不参与锚点换算；父目录自动创建）。
 */
async function opDownload(
  deps: RemoteHandlerDeps,
  params: Record<string, unknown>
): Promise<{ localPath: string; size: number }> {
  const binding = requireBinding(requireSessionId(params))
  await requireConnected(deps, binding)
  const remoteArg = typeof params.remotePath === 'string' ? params.remotePath.trim() : ''
  if (!remoteArg) throw new Error('远程路径不能为空')
  const localPath = typeof params.localPath === 'string' ? params.localPath.trim() : ''
  if (!localPath) throw new Error('本机路径不能为空')
  const remote = looksLikeAnchorPath(binding, remoteArg)
    ? resolveRemotePath(binding, remoteArg)
    : assertRemotePath(remoteArg)
  const file = await deps.files.readFile(binding.poolKey, remote)
  const parent = path.dirname(localPath)
  if (parent && parent !== localPath) await fs.promises.mkdir(parent, { recursive: true })
  await fs.promises.writeFile(localPath, file.content, 'utf-8')
  return { localPath, size: Buffer.byteLength(file.content, 'utf-8') }
}

/* -------------------------------------------------------------------------- */
/* 分发入口                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * `mir/remote/*` 的 extMethod 分发入口（由 AcpClient 调用）。
 * 未知方法抛错，让 Agent 侧拿到明确的 JSON-RPC error 而不是空对象。
 */
export async function handleRemoteExtMethod(
  method: string,
  params: Record<string, unknown>,
  deps: RemoteHandlerDeps
): Promise<Record<string, unknown>> {
  const safeParams = params && typeof params === 'object' ? params : {}
  switch (method) {
    case REMOTE_EXT.stat:
      return (await opStat(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.read:
      return (await opRead(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.write:
      return (await opWrite(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.mkdir:
      return (await opMkdir(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.ls:
      return (await opLs(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.find:
      return (await opFind(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.grep:
      return (await opGrep(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.exec:
      return (await opExec(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.upload:
      return (await opUpload(deps, safeParams)) as unknown as Record<string, unknown>
    case REMOTE_EXT.download:
      return (await opDownload(deps, safeParams)) as unknown as Record<string, unknown>
    default:
      throw new Error(`未知的远程扩展方法：${method}`)
  }
}

/** `mir/remote/exec-signal` 的分发入口（extNotification 用）。 */
export function handleRemoteExtNotification(
  method: string,
  params: Record<string, unknown>
): void {
  if (method === REMOTE_EXT_NOTIFY.execSignal) handleExecSignal(params ?? {})
}
