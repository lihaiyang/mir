/**
 * MIR Harness 轻量 MCP Client（stdio JSON-RPC 2.0）。
 *
 * 无外部依赖：直接通过 `node:child_process` 启动 ACP `mcpServers` 中声明的 stdio MCP server，
 * 完成 `initialize` → `notifications/initialized` → `tools/list`，并将工具包装成 `ToolDefinition`
 * 供 `HarnessAgent` 在会话中调用。
 */
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { dirname } from 'node:path'
import type { McpServer } from '@agentclientprotocol/sdk'
import { buildAugmentedPathEnv, resolveExecutable } from '../shared/commandPath'
import { TOOL_OUTPUT_LIMIT } from './types'
import type { ToolContext, ToolDefinition, ToolResult, ToolSpec } from './types'

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface McpToolDescriptor {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const RPC_TIMEOUT_MS = 30_000

function sanitizeName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function truncateOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_LIMIT) return text
  return `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n\n... [output truncated at ${TOOL_OUTPUT_LIMIT} chars]`
}

function resolveMcpLaunch(
  rawCommand: string,
  args: string[],
  mergedEnv: NodeJS.ProcessEnv
): { command: string; args: string[]; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } {
  const trimmed = rawCommand.trim()
  const env: NodeJS.ProcessEnv = { ...mergedEnv }
  const augmentedPath = buildAugmentedPathEnv(env)
  if (augmentedPath) env.PATH = augmentedPath

  // 先尝试按 env.PATH + process.env.PATH + 常见 bin 目录（homebrew / nvm / fnm / volta / .local/bin）查找
  const resolved = resolveExecutable(trimmed, env)
  if (resolved) {
    // 若解析出的命令位于某个不在 env.PATH 首部的目录（例如 nvm bin），把该 bin 目录加到 PATH 前面，
    // 让 MCP server 内部再次 spawn `node` / `npm` / `python` 时也能找到同源二进制。
    const binDir = dirname(resolved)
    const sep = process.platform === 'win32' ? ';' : ':'
    const currentParts = (env.PATH ?? '').split(sep).filter(Boolean)
    if (!currentParts.includes(binDir)) {
      env.PATH = [binDir, ...currentParts].join(sep)
    }
    return { command: resolved, args, env }
  }

  // 若是裸命令 `node` / `node.exe` 且系统中未安装外部 Node（常见于 macOS/Windows GUI 启动或纯用户环境），
  // mir-harness 本身就是由 Electron 以 ELECTRON_RUN_AS_NODE=1 启动的 Node 运行时，可直接回退到 process.execPath。
  const normalizedName = trimmed.toLowerCase()
  if (normalizedName === 'node' || (process.platform === 'win32' && normalizedName === 'node.exe')) {
    env.ELECTRON_RUN_AS_NODE = '1'
    return { command: process.execPath, args, env }
  }

  // 未能预解析时仍交回 spawn，保留完整异常上下文
  return { command: trimmed, args, env }
}

class StdioMcpConnection {
  readonly serverName: string
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private buffer = ''
  private closed = false

  constructor(private readonly spec: { name: string; command: string; args: string[]; env: Record<string, string> }) {
    this.serverName = spec.name
  }

  async connect(cwd: string): Promise<McpToolDescriptor[]> {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...this.spec.env }
    const launch = resolveMcpLaunch(this.spec.command, this.spec.args, mergedEnv)
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(launch.command)
    const spawnCommand = isWinCmd ? `"${launch.command}"` : launch.command
    const proc = spawn(spawnCommand, launch.args, {
      cwd,
      env: launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(isWinCmd ? { shell: true } : {}),
      windowsHide: true
    })
    this.proc = proc

    proc.stdout.setEncoding('utf-8')
    proc.stdout.on('data', (chunk: string) => this.onData(chunk))
    proc.stderr.setEncoding('utf-8')
    proc.stderr.on('data', (chunk: string) => {
      process.stderr.write(`[mcp:${this.serverName}] ${chunk}`)
    })
    proc.on('error', (err) => this.failAll(err))
    proc.on('close', (code) => {
      this.closed = true
      this.failAll(new Error(`MCP server "${this.serverName}" exited (${code ?? 'null'})`))
    })

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mir-harness', version: '0.1.0' }
    })
    this.notify('notifications/initialized', {})

    const listRes = (await this.request('tools/list', {})) as { tools?: McpToolDescriptor[] } | undefined
    return Array.isArray(listRes?.tools) ? listRes.tools : []
  }

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    if (signal.aborted) {
      const err = new Error('操作已中止')
      err.name = 'AbortError'
      throw err
    }

    const abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        const err = new Error('操作已中止')
        err.name = 'AbortError'
        reject(err)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })

    const res = (await Promise.race([
      this.request('tools/call', { name, arguments: args }),
      abortPromise
    ])) as {
      content?: Array<{ type?: string; text?: string }>
      isError?: boolean
    } | undefined

    const parts: string[] = []
    for (const block of res?.content ?? []) {
      if (block && typeof block.text === 'string') parts.push(block.text)
      else if (block) parts.push(JSON.stringify(block))
    }
    const text = truncateOutput(parts.join('\n') || '(empty)')
    return {
      text,
      isError: Boolean(res?.isError),
      title: `MCP: ${this.serverName}/${name}`,
      kind: 'fetch'
    }
  }

  dispose(): void {
    this.closed = true
    this.failAll(new Error('MCP connection disposed'))
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
    this.proc = null
  }

  private notify(method: string, params: unknown): void {
    if (this.closed || !this.proc?.stdin.writable) return
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed || !this.proc?.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not connected`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request "${method}" timed out after ${RPC_TIMEOUT_MS}ms`))
      }, RPC_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let idx = this.buffer.indexOf('\n')
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.handleLine(line)
      idx = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let msg: JsonRpcResponse
    try {
      msg = JSON.parse(line) as JsonRpcResponse
    } catch {
      return
    }
    if (msg.id === undefined || msg.id === null) return
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id)
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (msg.error) {
      entry.reject(new Error(msg.error.message || `MCP error (${msg.error.code ?? -1})`))
    } else {
      entry.resolve(msg.result)
    }
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }
}

export class SessionMcpRegistry {
  private connections: StdioMcpConnection[] = []
  private tools = new Map<string, ToolDefinition>()

  async init(servers: McpServer[] | undefined, cwd: string): Promise<void> {
    if (!servers || servers.length === 0) return

    // 按原始配置顺序准备候选连接（仅 stdio 形态直接带 command/args），并发执行冷启动，
    // 最后仍严格按原配置顺序登记连接与工具，避免破坏 prompt cache 的工具序列稳定性。
    const tasks: Array<{
      server: McpServer & { command: string }
      conn: StdioMcpConnection
      promise: Promise<McpToolDescriptor[]>
    }> = []

    for (const server of servers) {
      if (!('command' in server) || typeof server.command !== 'string' || !server.command.trim()) {
        continue
      }
      const env: Record<string, string> = {}
      if (Array.isArray(server.env)) {
        for (const item of server.env) {
          if (item && typeof item.name === 'string' && typeof item.value === 'string') {
            env[item.name] = item.value
          }
        }
      }
      const conn = new StdioMcpConnection({
        name: server.name || server.command,
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        env
      })
      tasks.push({
        server,
        conn,
        promise: conn.connect(cwd)
      })
    }

    if (tasks.length === 0) return

    const results = await Promise.allSettled(tasks.map((t) => t.promise))

    for (let i = 0; i < results.length; i += 1) {
      const outcome = results[i]
      const { server, conn } = tasks[i]
      if (outcome.status === 'rejected') {
        const err = outcome.reason
        process.stderr.write(
          `[mir-harness] Failed to connect MCP "${server.name}": ${err instanceof Error ? err.message : String(err)}\n`
        )
        conn.dispose()
        continue
      }

      const descriptors = outcome.value
      this.connections.push(conn)
      const serverSlug = sanitizeName(conn.serverName)
      for (const desc of descriptors) {
        if (!desc?.name) continue
        const fullName = `mcp__${serverSlug}__${sanitizeName(desc.name)}`
        const parameters: Record<string, unknown> =
          desc.inputSchema && typeof desc.inputSchema === 'object'
            ? desc.inputSchema
            : { type: 'object', properties: {} }
        const def: ToolDefinition = {
          spec: {
            name: fullName,
            description: `[MCP ${conn.serverName}] ${desc.description || desc.name}`,
            parameters
          },
          run: async (_call, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
            const title = `MCP: ${conn.serverName}/${desc.name}`
            const allowanceKey = `mcp:${conn.serverName}`
            if (ctx.mode === 'readonly') {
              return {
                title: `MCP · ${server.name}/${desc.name}`,
                kind: 'other',
                text: '当前处于只读模式，禁止调用外部 MCP 工具。',
                isError: true
              }
            }
            if (ctx.mode === 'workspace' && !ctx.hasAllowance(allowanceKey)) {
              const outcomePerm = await ctx.requestPermission({
                title: `运行 MCP 工具 ${conn.serverName}/${desc.name}`,
                kind: 'fetch',
                rawInput: args
              })
              if (outcomePerm === 'reject') {
                return { title, kind: 'fetch', text: '用户拒绝执行该 MCP 工具', isError: true }
              }
              if (outcomePerm === 'allow_always') {
                ctx.rememberAllowance(allowanceKey)
              }
            }
            try {
              return await conn.callTool(desc.name, args, ctx.signal)
            } catch (err) {
              return {
                title,
                kind: 'fetch',
                text: `MCP 工具执行失败：${err instanceof Error ? err.message : String(err)}`,
                isError: true
              }
            }
          }
        }
        this.tools.set(fullName, def)
      }
    }
  }

  getSpecs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec)
  }

  findTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  dispose(): void {
    for (const conn of this.connections) conn.dispose()
    this.connections = []
    this.tools.clear()
  }
}
