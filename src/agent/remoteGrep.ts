/**
 * 远程 grep 的 ToolDefinition（**必须自写**）。
 *
 * 为什么不能复用 Pi 内置的 `createGrepToolDefinition(cwd, { operations })`：
 * 它的 `GrepOperations` 只有 `isDirectory`，ripgrep 本体仍在**本地** spawn ——
 * 远程会话里那样会把容器里的搜索需求落到宿主机文件系统上（静默回退本机，绝不允许）。
 *
 * 所以这里写一个同名 `grep` 的 ToolDefinition：
 *   - 参数 schema 与 Pi 内置 grep 完全一致（`pattern` / `path` / `glob` / `ignoreCase` /
 *     `literal` / `context` / `limit`），模型侧无感知；
 *   - 执行走 `mir/remote/grep`（主进程用远程 `rg --json`，无 rg 时回退 `grep -rn`）；
 *   - 输出格式与 Pi 内置保持一致：`path:line: text`、上下文行 `path-line- text`，并带截断提示。
 */
import * as path from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { RemoteExtGrepResult } from '../shared/remoteAgent'
import { callRemoteGrep, type RemoteRpc } from './remoteOps'

/** 与 Pi 内置 grep 的常量保持一致（见 pi-coding-agent/core/tools/truncate.ts）。 */
export const GREP_DEFAULT_LIMIT = 100
export const GREP_MAX_LINE_LENGTH = 500
export const GREP_MAX_BYTES = 50 * 1024

/** 参数 schema：与 Pi 内置 grep 逐字对齐（用 plain JSON Schema，不引第三方依赖）。 */
export const REMOTE_GREP_PARAMETERS = {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: 'Search pattern (regex or literal string)' },
    path: { type: 'string', description: 'Directory or file to search (default: current directory)' },
    glob: {
      type: 'string',
      description:
        "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth"
    },
    ignoreCase: { type: 'boolean', description: 'Case-insensitive search (default: false)' },
    literal: {
      type: 'boolean',
      description: 'Treat pattern as literal string instead of regex (default: false)'
    },
    context: {
      type: 'number',
      description: 'Number of lines to show before and after each match (default: 0)'
    },
    limit: { type: 'number', description: 'Maximum number of matches to return (default: 100)' }
  },
  required: ['pattern']
} as const

/** 单行截断（与 Pi 的 truncateLine 同语义：超长行截断并加省略标记）。 */
export function truncateGrepLine(line: string, maxChars: number = GREP_MAX_LINE_LENGTH): {
  text: string
  wasTruncated: boolean
} {
  if (line.length <= maxChars) return { text: line, wasTruncated: false }
  return { text: line.slice(0, maxChars), wasTruncated: true }
}

export interface FormattedGrepOutput {
  text: string
  linesTruncated: boolean
  truncated: boolean
  matchLimitReached: boolean
}

/**
 * 把远程返回的结构化匹配格式化成与 Pi 内置 grep 一致的文本。
 * 纯函数，便于单测。
 */
export function formatRemoteGrepOutput(
  result: RemoteExtGrepResult,
  effectiveLimit: number
): FormattedGrepOutput {
  const lines: string[] = []
  let linesTruncated = false
  let bytes = 0
  let truncated = false
  for (const match of result.matches) {
    const { text: lineText, wasTruncated } = truncateGrepLine(String(match.text ?? ''))
    if (wasTruncated) linesTruncated = true
    const line = match.isMatch
      ? `${match.path}:${match.line}: ${lineText}`
      : `${match.path}-${match.line}- ${lineText}`
    const size = Buffer.byteLength(line, 'utf-8') + 1
    if (bytes + size > GREP_MAX_BYTES) {
      truncated = true
      break
    }
    bytes += size
    lines.push(line)
  }
  if (result.matches.length === 0) {
    return { text: 'No matches found', linesTruncated: false, truncated: false, matchLimitReached: false }
  }
  const notices: string[] = []
  if (result.limitReached) {
    notices.push(
      `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`
    )
  }
  if (truncated) notices.push(`${Math.round(GREP_MAX_BYTES / 1024)}KB limit reached`)
  if (linesTruncated) {
    notices.push(
      `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`
    )
  }
  let text = lines.join('\n')
  if (notices.length > 0) text += `\n\n[${notices.join('. ')}]`
  return { text, linesTruncated, truncated, matchLimitReached: result.limitReached }
}

/**
 * 把模型传来的 `path` 参数解析成绝对路径（与 Pi 内置 grep 的 `resolveToCwd` 同语义）。
 *
 * 为什么要自己算：主进程的 `resolveRemotePath` 只接受绝对路径（锚点本地绝对路径或远程绝对路径）。
 * Pi 内置工具是自己调 `resolveToCwd(...)` 之后才进 operations 的，而我们自写了 grep 的
 * ToolDefinition，就接过了这份责任 —— 不解析的话，模型按内置 grep 的习惯传 `path: "src"` /
 * `"."` 会在主进程直接报「远程路径必须是有效的绝对路径」，只有省略 path 才走得通。
 *
 * `baseCwd` 是会话 cwd（本地锚点目录，形如 `~/.mir/remote-projects/<hash>`）：
 * `path.resolve` 对绝对路径原样返回，所以远程绝对路径（`/root/projects/demo/src`）也照常可用。
 */
export function resolveRemoteGrepPath(rawPath: unknown, baseCwd: string): string {
  const base = typeof baseCwd === 'string' && baseCwd ? baseCwd : '.'
  const raw = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!raw) return base
  return path.resolve(base, raw)
}

export interface RemoteGrepToolOptions {
  /** 会话 cwd（Pi 传进来的相对路径按它解析，与内置工具一致） */
  cwd: string
  sessionId: string
  rpc: RemoteRpc
}

/**
 * 造远程 `grep` 工具定义（同名覆盖 Pi 内置 grep）。
 *
 * `noTools: 'builtin'` + `customTools` 是唯一工具来源，所以这里注册的 grep 就是模型看到的 grep，
 * 本地版根本不会出现（结构上杜绝回退）。
 */
export function createRemoteGrepToolDefinition(options: RemoteGrepToolOptions): ToolDefinition {
  const { cwd, sessionId, rpc } = options
  return {
    name: 'grep',
    label: 'grep',
    description:
      `Search file contents for a pattern in the REMOTE container. Returns matching lines with file paths and line numbers. ` +
      `Respects .gitignore. Output is truncated to ${GREP_DEFAULT_LIMIT} matches or ${GREP_MAX_BYTES / 1024}KB (whichever is hit first). ` +
      `Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
    promptSnippet: 'Search file contents for patterns in the remote container (respects .gitignore)',
    parameters: REMOTE_GREP_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(
      _toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd?: string } | undefined
    ) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      if (signal?.aborted) throw new Error('Operation aborted')
      const pattern = typeof args.pattern === 'string' ? args.pattern : ''
      if (!pattern) throw new Error('搜索模式不能为空')
      // 相对路径必须按会话 cwd 解析成绝对路径后再发给主进程（与 Pi 内置 grep 的 resolveToCwd 一致）。
      const baseCwd = (ctx?.cwd as string) || cwd
      const searchPath = resolveRemoteGrepPath(args.path, baseCwd)
      const limitRaw = typeof args.limit === 'number' ? args.limit : GREP_DEFAULT_LIMIT
      const effectiveLimit = Math.max(1, Math.floor(limitRaw))
      const contextRaw = typeof args.context === 'number' ? args.context : 0
      const context = contextRaw > 0 ? Math.floor(contextRaw) : 0

      const result = await callRemoteGrep(rpc, sessionId, {
        pattern,
        path: searchPath,
        glob: typeof args.glob === 'string' && args.glob ? args.glob : undefined,
        ignoreCase: args.ignoreCase === true,
        literal: args.literal === true,
        context,
        limit: effectiveLimit
      })
      if (signal?.aborted) throw new Error('Operation aborted')

      const formatted = formatRemoteGrepOutput(result, effectiveLimit)
      const details: Record<string, unknown> = {}
      if (formatted.matchLimitReached) details.matchLimitReached = effectiveLimit
      if (formatted.truncated) details.truncation = { truncated: true }
      if (formatted.linesTruncated) details.linesTruncated = true
      return {
        content: [{ type: 'text' as const, text: formatted.text }],
        details: Object.keys(details).length > 0 ? (details as never) : (undefined as never)
      }
    }
  } as unknown as ToolDefinition
}
