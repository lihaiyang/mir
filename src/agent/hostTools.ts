/**
 * `host_*` 逃生命名空间：**在 MIR 宿主机（用户本机）** 执行的一组显式工具。
 *
 * 为什么需要它：远程项目会话里，`read` / `write` / `edit` / `bash` / `glob` / `grep`
 * 全部落在远程容器（见 remoteOps.ts）。但有些事只能在宿主机做 —— 上传/下载本地文件、
 * 使用只有本机才有的工具（如本地打包脚本、`open` 命令）。
 *
 * 三条硬约束：
 *   1. **名字强制 `host_` 前缀**，且描述第一句必须写清「在 MIR 宿主机执行，**不在**远程容器内」；
 *   2. **会改动宿主机状态的 `host_*` 必须过权限审批**（`wrapWithPermission`）：
 *      `host_bash`（本机任意命令）、`host_write`（写本机任意绝对路径）、
 *      `host_download`（往本机落盘）—— 风险比容器内高一个量级，且权限模型要与
 *      本地会话的 write / edit / bash 对称；`host_read`（只读本机）与
 *      `host_upload`（读本机 → 写远程）不弹确认，避免纯噪声；
 *   3. 只在远程会话里注册（本地会话不需要，注册了只会让模型困惑）。
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { REMOTE_EXT } from '../shared/remoteAgent'
import type { RemoteRpc } from './remoteOps'

/** 每个 `host_*` 工具描述的第一句（强制写明执行位置）。 */
export const HOST_TOOL_PREAMBLE = '在 MIR 宿主机执行，不在远程容器内。'

/** host_bash 的输出上限（与远程 exec 的 8 MiB 对齐，防止把内存拉爆）。 */
export const HOST_BASH_MAX_BYTES = 8 * 1024 * 1024
/** host_read 的默认读取上限（4 MiB，与远程 readFile 一致）。 */
export const HOST_READ_MAX_BYTES = 4 * 1024 * 1024

const HOST_BASH_PARAMETERS = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'Shell command to execute on the MIR host (not the container)' },
    cwd: { type: 'string', description: 'Working directory on the host (default: the host home directory)' },
    timeout: { type: 'number', description: 'Timeout in seconds (optional)' }
  },
  required: ['command']
} as const

const HOST_READ_PARAMETERS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Absolute path of the host file to read' },
    offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
    limit: { type: 'number', description: 'Maximum number of lines to read' }
  },
  required: ['path']
} as const

const HOST_WRITE_PARAMETERS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Absolute path of the host file to write' },
    content: { type: 'string', description: 'Content to write to the host file' }
  },
  required: ['path', 'content']
} as const

const HOST_UPLOAD_PARAMETERS = {
  type: 'object',
  properties: {
    localPath: { type: 'string', description: 'Absolute path of the file on the MIR host to upload' },
    remotePath: { type: 'string', description: 'Destination path in the remote container' }
  },
  required: ['localPath', 'remotePath']
} as const

const HOST_DOWNLOAD_PARAMETERS = {
  type: 'object',
  properties: {
    remotePath: { type: 'string', description: 'Path of the file in the remote container to download' },
    localPath: { type: 'string', description: 'Destination path on the MIR host' }
  },
  required: ['remotePath', 'localPath']
} as const

export interface HostBashResult {
  stdout: string
  stderr: string
  exitCode: number | null
  truncated: boolean
  timedOut: boolean
}

/**
 * 在宿主机执行一条命令（**agent 进程本身就在宿主机上**，所以直接 spawn 即可）。
 * 流式输出回调给 `onData`，超限置 `truncated`，超时先 SIGINT 再 SIGKILL。
 */
export function execHostBash(
  command: string,
  options: {
    cwd?: string
    timeoutMs?: number
    maxBytes?: number
    signal?: AbortSignal
    onData?: (chunk: Buffer) => void
  } = {}
): Promise<HostBashResult> {
  const maxBytes = options.maxBytes ?? HOST_BASH_MAX_BYTES
  return new Promise<HostBashResult>((resolve, reject) => {
    if (!command.trim()) {
      reject(new Error('宿主机命令不能为空'))
      return
    }
    const child = spawn('/bin/bash', ['-lc', command], {
      cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let total = 0
    let truncated = false
    let timedOut = false
    let settled = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const kill = (): void => {
      try {
        child.kill('SIGINT')
      } catch {
        /* 已退出 */
      }
      const hard = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* 已退出 */
        }
      }, 2_000)
      ;(hard as { unref?: () => void })?.unref?.()
    }
    const onAbort = (): void => kill()
    const accept = (target: Buffer[], chunk: Buffer): void => {
      const remaining = maxBytes - total
      if (remaining <= 0) {
        truncated = true
        kill()
        return
      }
      const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      target.push(kept)
      total += kept.length
      options.onData?.(kept)
      if (chunk.length > remaining) {
        truncated = true
        kill()
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => accept(outChunks, Buffer.from(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => accept(errChunks, Buffer.from(chunk)))
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      finish(() =>
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf-8'),
          stderr: Buffer.concat(errChunks).toString('utf-8'),
          exitCode: typeof code === 'number' ? code : null,
          truncated,
          timedOut
        })
      )
    })
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        kill()
      }, options.timeoutMs)
      ;(timeoutTimer as { unref?: () => void })?.unref?.()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface HostToolsOptions {
  sessionId: string
  rpc: RemoteRpc
  /** 权限审批钩子（会改动宿主机状态的 host_* 必须过它） */
  wrapWithPermission: <T>(def: T) => T
}

/**
 * 造 5 个 `host_*` 工具定义（`host_bash` / `host_read` / `host_write` / `host_upload` / `host_download`）。
 *
 * 顺序固定，便于测试断言「名字都是 host_ 前缀」。
 */
export function createHostTools(options: HostToolsOptions): ToolDefinition[] {
  const { sessionId, rpc, wrapWithPermission } = options

  const hostBash: ToolDefinition = {
    name: 'host_bash',
    label: 'host_bash',
    description:
      `${HOST_TOOL_PREAMBLE}在 MIR 宿主机（用户本机）用 bash 执行命令，用于「必须在宿主机做」的事` +
      `（例如操作本机文件、运行仅宿主机可用的工具）。默认每次执行都会请求用户确认。` +
      `远程容器内的命令请用 bash 工具。`,
    promptSnippet: `${HOST_TOOL_PREAMBLE}执行本机 shell 命令（需用户确认）`,
    parameters: HOST_BASH_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(
      _toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd?: string } | undefined
    ) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const command = typeof args.command === 'string' ? args.command : ''
      if (!command.trim()) throw new Error('宿主机命令不能为空')
      const timeoutSecs = typeof args.timeout === 'number' && args.timeout > 0 ? args.timeout : undefined
      const result = await execHostBash(command, {
        cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : (ctx?.cwd as string) || undefined,
        timeoutMs: timeoutSecs ? Math.round(timeoutSecs * 1000) : undefined,
        signal
      })
      const parts: string[] = []
      if (result.stdout) parts.push(result.stdout)
      if (result.stderr) parts.push(result.stderr)
      let text = parts.join('\n').trim() || '(no output)'
      const notices: string[] = []
      if (result.timedOut) notices.push('宿主机命令超时')
      if (result.truncated) notices.push('输出超过 8 MiB 上限，已截断')
      if (notices.length > 0) text += `\n\n[${notices.join('. ')}]`
      const failed = result.exitCode !== 0
      return {
        content: [{ type: 'text' as const, text }],
        details: { exitCode: result.exitCode } as never,
        ...(failed ? { isError: true } : {})
      }
    }
  } as unknown as ToolDefinition

  const hostRead: ToolDefinition = {
    name: 'host_read',
    label: 'host_read',
    description:
      `${HOST_TOOL_PREAMBLE}读取 MIR 宿主机（用户本机）上的文本文件。` +
      `读取远程容器里的文件请用 read 工具。`,
    promptSnippet: `${HOST_TOOL_PREAMBLE}读取本机文本文件`,
    parameters: HOST_READ_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const filePath = typeof args.path === 'string' ? args.path.trim() : ''
      if (!filePath) throw new Error('宿主机路径不能为空')
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) throw new Error('宿主机路径不是普通文件')
      if (stat.size > HOST_READ_MAX_BYTES) throw new Error('仅支持读取 4 MiB 以内的本机文本文件')
      const buffer = await fs.promises.readFile(filePath)
      if (buffer.includes(0)) throw new Error('不能读取二进制文件')
      const allLines = buffer.toString('utf-8').split('\n')
      const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 1
      const limit = typeof args.limit === 'number' && args.limit >= 0 ? Math.floor(args.limit) : undefined
      const start = offset - 1
      const slice = limit === undefined ? allLines.slice(start) : allLines.slice(start, start + limit)
      return {
        content: [{ type: 'text' as const, text: slice.join('\n') }],
        details: { totalLines: allLines.length } as never
      }
    }
  } as unknown as ToolDefinition

  const hostWrite: ToolDefinition = {
    name: 'host_write',
    label: 'host_write',
    description:
      `${HOST_TOOL_PREAMBLE}写入 MIR 宿主机（用户本机）上的文件（父目录自动创建，已存在则覆盖）。` +
      `写远程容器里的文件请用 write 工具。`,
    promptSnippet: `${HOST_TOOL_PREAMBLE}写入本机文件`,
    parameters: HOST_WRITE_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const filePath = typeof args.path === 'string' ? args.path.trim() : ''
      if (!filePath) throw new Error('宿主机路径不能为空')
      const content = typeof args.content === 'string' ? args.content : ''
      const parent = path.dirname(filePath)
      if (parent && parent !== filePath) await fs.promises.mkdir(parent, { recursive: true })
      await fs.promises.writeFile(filePath, content, 'utf-8')
      return {
        content: [{ type: 'text' as const, text: `已写入宿主机文件：${filePath}` }],
        details: undefined as never
      }
    }
  } as unknown as ToolDefinition

  const hostUpload: ToolDefinition = {
    name: 'host_upload',
    label: 'host_upload',
    description:
      `${HOST_TOOL_PREAMBLE}把 MIR 宿主机（用户本机）上的文件上传到远程容器。` +
      `仅支持 UTF-8 文本文件（4 MiB 以内）。`,
    promptSnippet: `${HOST_TOOL_PREAMBLE}把本机文件上传到远程容器`,
    parameters: HOST_UPLOAD_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
      const remotePath = typeof args.remotePath === 'string' ? args.remotePath.trim() : ''
      if (!localPath || !remotePath) throw new Error('本机路径与远程路径都不能为空')
      const res = await rpc.call(REMOTE_EXT.upload, { sessionId, localPath, remotePath })
      const revision = typeof res.revision === 'string' ? res.revision : ''
      return {
        content: [
          {
            type: 'text' as const,
            text: `已上传 ${localPath} → ${remotePath}${revision ? `（revision ${revision.slice(0, 12)}…）` : ''}`
          }
        ],
        details: { remotePath, revision } as never
      }
    }
  } as unknown as ToolDefinition

  const hostDownload: ToolDefinition = {
    name: 'host_download',
    label: 'host_download',
    description:
      `${HOST_TOOL_PREAMBLE}把远程容器里的文件下载到 MIR 宿主机（用户本机）。` +
      `仅支持 UTF-8 文本文件（4 MiB 以内）。`,
    promptSnippet: `${HOST_TOOL_PREAMBLE}把远程容器文件下载到本机`,
    parameters: HOST_DOWNLOAD_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const remotePath = typeof args.remotePath === 'string' ? args.remotePath.trim() : ''
      const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
      if (!remotePath || !localPath) throw new Error('远程路径与本机路径都不能为空')
      const res = await rpc.call(REMOTE_EXT.download, { sessionId, remotePath, localPath })
      const size = typeof res.size === 'number' ? res.size : 0
      return {
        content: [
          {
            type: 'text' as const,
            text: `已下载 ${remotePath} → ${localPath}（${size} 字节）`
          }
        ],
        details: { localPath, size } as never
      }
    }
  } as unknown as ToolDefinition

  // 会改动宿主机状态的三个工具（执行命令 / 写文件 / 往本机落盘）→ 强制走权限审批包装。
  // host_read（只读本机）与 host_upload（读本机 → 写远程）不包，避免纯噪声。
  return [
    wrapWithPermission(hostBash),
    hostRead,
    wrapWithPermission(hostWrite),
    hostUpload,
    wrapWithPermission(hostDownload)
  ]
}

/** 远程会话的 system prompt 注入（中英双语，按会话语言）。 */
export const REMOTE_SESSION_PROMPT_ZH = [
  '【远程容器执行约定】当前会话绑定的是远程容器项目（不是本机目录）。',
  '默认一切文件与命令操作都在远程容器内执行。仅当明确需要访问宿主机资源（例如上传/下载本地文件、使用仅宿主机可用的工具）时才使用 `host_*` 工具。',
  '`host_*` 工具（host_bash / host_read / host_write / host_upload / host_download）在 MIR 宿主机执行，**不在**远程容器内。',
  '远程操作失败时不要回退到本机执行（不要用 host_* 或本地路径绕过），应如实报告错误并让用户先修复连接。'
].join('\n')

export const REMOTE_SESSION_PROMPT_EN = [
  '[Remote container execution] This session is bound to a remote container project (not a local directory).',
  'By default ALL file and command operations run inside the remote container. Use the `host_*` tools ONLY when you explicitly need host (local machine) resources, e.g. uploading/downloading local files or using tools that exist only on the host.',
  'The `host_*` tools (host_bash / host_read / host_write / host_upload / host_download) run on the MIR host, NOT inside the remote container.',
  'Never fall back to local execution after a remote error (do not use host_* or local paths to work around it); report the error and ask the user to fix the connection.'
].join('\n')

/**
 * 拼远程会话的 system prompt 片段（中英双语一起给，避免判错会话语言时模型看不到约定）。
 * 直接双语并列：这是行为约束，宁可重复也不能漏。
 */
export function remoteSessionPromptSection(): string {
  return `${REMOTE_SESSION_PROMPT_ZH}\n\n${REMOTE_SESSION_PROMPT_EN}`
}
