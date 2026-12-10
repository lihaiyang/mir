/**
 * MCP Server 状态 / 工具数探测（Phase 2 工作流 A）。
 *
 * 设置界面「MCP 服务」页的「探测状态与工具」按钮走这里：
 *   renderer → preload.acpProbeMcpServer → ipcMain 'acp:probe-mcp-server' → 本文件
 *
 * 做法：以 stdio 方式真的把服务拉起来，走一遍最小 MCP 握手
 * （`initialize` → `notifications/initialized` → `tools/list`），数出工具数量后立刻收工。
 *
 * 硬性约束（每一条都对应一个真实事故场景）：
 * 1. **强制超时**：默认 {@link MCP_PROBE_DEFAULT_TIMEOUT_MS}，到点无论卡在哪一步都返回失败。
 * 2. **一定 kill**：成功、失败、超时三条路径统一走 `finish()`，其中 `child.kill('SIGKILL')`
 *    兜底。MCP server 是长驻进程（很多是 `npx` 拉起的 node），漏杀会一直挂在后台，
 *    用户下次探测又起一个，很快就堆一堆。
 * 3. **并发上限**：同一时刻最多 {@link MCP_PROBE_MAX_CONCURRENT} 个探测，其余排队。
 *    用户在列表里连点几次「探测」不应该把主进程的进程表打爆。
 * 4. **工具数上限**：最多回传 {@link MCP_PROBE_MAX_TOOLS} 个工具名，防止超大 server 打爆 IPC。
 * 5. **绝不抛异常**：所有错误收敛成 `{ ok:false, error }`，IPC handler 直接返回。
 * 6. 纯 Node 实现（child_process），不 import electron，方便
 *    `scripts/mcp-probe-selftest.mjs` 用 esbuild 单独打包做离线自测。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AcpMcpServerConfig } from '../../shared/acp'
import {
  MCP_PROBE_DEFAULT_TIMEOUT_MS,
  MCP_PROBE_MAX_TOOLS,
  type McpServerProbePayload,
  type McpServerProbeResult
} from '../../shared/mcpProbe'

/** 同一时刻最多跑几个探测（其余排队等待）。 */
export const MCP_PROBE_MAX_CONCURRENT = 2

const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000
/** 单行 JSON-RPC 消息上限，超过就判定为「对端在乱喷」并结束探测。 */
const MAX_LINE_BYTES = 200_000
/** stderr 只留最后一小段用于报错提示。 */
const MAX_STDERR_CHARS = 2_000
/** MCP stdio 传输使用的协议版本（与 ACP SDK 的默认实现保持一致）。 */
const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'mir-mcp-probe', version: '1.0.0' }
/** SIGKILL 后等子进程真退出的上限（兜底，不让收尾悬挂）。 */
const KILL_WAIT_MS = 1_000

/* ------------------------------- 并发闸门 -------------------------------- */

let inFlight = 0
const waiters: Array<() => void> = []

/** 当前正在执行的探测数量（自测脚本用它验证并发上限）。 */
export function mcpProbeInFlight(): number {
  return inFlight
}

async function acquireSlot(): Promise<() => void> {
  if (inFlight >= MCP_PROBE_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiters.push(resolve))
  }
  inFlight += 1
  let released = false
  return () => {
    if (released) return
    released = true
    inFlight -= 1
    const next = waiters.shift()
    if (next) next()
  }
}

/* --------------------------------- 工具 --------------------------------- */

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : String(error)
}

function normalizeTimeout(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)))
  }
  return MCP_PROBE_DEFAULT_TIMEOUT_MS
}

function stderrTail(buffer: string): string {
  const tail = buffer.trim()
  if (!tail) return ''
  return `\n${tail.length > MAX_STDERR_CHARS ? tail.slice(-MAX_STDERR_CHARS) : tail}`
}

/**
 * 等子进程真的退出（`exit` / `error` 事件，或 `KILL_WAIT_MS` 超时兜底）。
 *
 * 只 `kill()` 不等退出的问题：调用方拿到结果时子进程可能还挂在进程表里，
 * 「是否真的收掉了」也无从判定（同一 server 连点探测时进程会短暂堆叠）。
 */
function waitChildExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((done) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', finish)
      child.off('error', finish)
      done()
    }
    const timer = setTimeout(finish, timeoutMs)
    // 兜底定时器不该阻止进程退出（主进程不该因为一次探测多活 1 秒）
    timer.unref?.()
    child.once('exit', finish)
    child.once('error', finish)
  })
}

interface RpcError {
  code?: number
  message?: string
}

/**
 * 在子进程上跑一遍最小 MCP 握手。
 *
 * 注意：这里刻意不用 `@agentclientprotocol/sdk` 的 MCP 客户端 —— 探测只需要
 * 两个请求，手写 ndjson 读循环更可控（可以精确控制 buffer 上限与 kill 时机）。
 */
function runProbe(server: AcpMcpServerConfig, timeoutMs: number): Promise<McpServerProbeResult> {
  return new Promise<McpServerProbeResult>((resolve) => {
    const startedAt = Date.now()
    const command = server.command.trim()
    const args = Array.isArray(server.args) ? server.args.filter((arg) => typeof arg === 'string') : []
    const env: NodeJS.ProcessEnv = { ...process.env, ...(server.env ?? {}) }

    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(command, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Windows 上 npx / npm 是 .cmd 包装，需要 shell 才能拉起。
        shell: process.platform === 'win32',
        windowsHide: true
      })
    } catch (error) {
      resolve({ ok: false, error: `无法启动命令「${command}」：${errorText(error)}`, durationMs: 0 })
      return
    }

    let settled = false
    let stdoutBuffer = ''
    let stderrBuffer = ''
    let nextId = 1
    let timer: NodeJS.Timeout | undefined
    const pending = new Map<number, (payload: { result?: unknown; error?: RpcError }) => void>()

    const settlePending = (): void => {
      for (const [id, settle] of pending) {
        pending.delete(id)
        settle({ error: { message: '探测已结束' } })
      }
    }

    const finish = (result: McpServerProbeResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      settlePending()
      void teardown(result)
    }

    /**
     * 收尾：SIGKILL → 关管道 → **等子进程真的退出**（最多 {@link KILL_WAIT_MS}）后再 resolve。
     * 成功 / 失败 / 超时三条路径统一走这里，绝不把 MCP server 留在后台。
     */
    const teardown = async (result: McpServerProbeResult): Promise<void> => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程已经退出，忽略
      }
      try {
        child.stdin?.destroy()
      } catch {
        // ignore
      }
      await waitChildExit(child, KILL_WAIT_MS)
      resolve({
        ...result,
        durationMs:
          typeof result.durationMs === 'number' ? result.durationMs : Date.now() - startedAt
      })
    }

    timer = setTimeout(() => {
      finish({ ok: false, error: `探测超时（${timeoutMs}ms），已结束该进程` })
    }, timeoutMs)

    // 子进程写 stdin 时对端可能已经退出 → EPIPE，必须吞掉，否则会冒成未捕获异常。
    child.stdin.on('error', () => {})
    child.stdout.on('error', () => {})
    child.stderr.on('error', () => {})

    child.on('error', (error) => {
      finish({ ok: false, error: `无法启动命令「${command}」：${errorText(error)}` })
    })

    child.on('exit', (code, signal) => {
      if (settled) return
      finish({
        ok: false,
        error: `进程提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${stderrTail(stderrBuffer)}`
      })
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk
      if (stderrBuffer.length > MAX_STDERR_CHARS * 2) {
        stderrBuffer = stderrBuffer.slice(-MAX_STDERR_CHARS)
      }
    })

    function send(message: Record<string, unknown>): void {
      if (settled) return
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        finish({ ok: false, error: `写入 MCP 进程失败：${errorText(error)}` })
      }
    }

    function request(method: string, params: Record<string, unknown>): Promise<{
      result?: unknown
      error?: RpcError
    }> {
      const id = nextId++
      return new Promise((settle) => {
        pending.set(id, settle)
        send({ jsonrpc: '2.0', id, method, params })
      })
    }

    function handleMessage(raw: string): void {
      const line = raw.trim()
      if (!line) return
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        // 有些 server 会往 stdout 打日志；不是 JSON 就忽略，不能因此判失败。
        return
      }
      if (typeof message !== 'object' || message === null) return
      const record = message as { id?: unknown; result?: unknown; error?: RpcError }
      if (typeof record.id !== 'number') return
      const settle = pending.get(record.id)
      if (!settle) return
      pending.delete(record.id)
      settle({ result: record.result, error: record.error })
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      let index = stdoutBuffer.indexOf('\n')
      while (index >= 0) {
        const line = stdoutBuffer.slice(0, index)
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        handleMessage(line)
        index = stdoutBuffer.indexOf('\n')
      }
      if (stdoutBuffer.length > MAX_LINE_BYTES) {
        finish({ ok: false, error: 'MCP 进程返回了超长单行响应，已中止探测' })
      }
    })

    void (async () => {
      const initialized = await request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO
      })
      if (settled) return
      if (initialized.error) {
        finish({ ok: false, error: `MCP 初始化失败：${initialized.error.message ?? '未知错误'}` })
        return
      }

      send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

      const listed = await request('tools/list', {})
      if (settled) return
      if (listed.error) {
        finish({ ok: false, error: `获取工具列表失败：${listed.error.message ?? '未知错误'}` })
        return
      }

      const payload = listed.result as { tools?: unknown } | undefined
      const rawTools = Array.isArray(payload?.tools) ? payload.tools : []
      const names: string[] = []
      for (const tool of rawTools) {
        if (typeof tool !== 'object' || tool === null) continue
        const name = (tool as { name?: unknown }).name
        if (typeof name === 'string' && name.trim()) names.push(name.trim())
      }

      finish({
        ok: true,
        toolCount: names.length,
        tools: names.slice(0, MCP_PROBE_MAX_TOOLS)
      })
    })()
  })
}

/**
 * 探测一个 MCP server：拉起 → 握手 → 数工具 → kill。
 * 任何情况下都不抛异常。
 */
export async function probeMcpServer(
  payload: McpServerProbePayload | undefined
): Promise<McpServerProbeResult> {
  const server = payload?.server
  if (!server || typeof server !== 'object') return { ok: false, error: '缺少服务配置' }
  if (typeof server.command !== 'string' || !server.command.trim()) {
    return { ok: false, error: '服务缺少启动命令（command）' }
  }

  const timeoutMs = normalizeTimeout(payload?.timeoutMs)
  const release = await acquireSlot()
  try {
    return await runProbe(server, timeoutMs)
  } catch (error) {
    return { ok: false, error: errorText(error) }
  } finally {
    release()
  }
}
