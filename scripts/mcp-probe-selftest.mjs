#!/usr/bin/env node
/**
 * MCP Server 探测（`acp:probe-mcp-server`）的离线自测。
 *
 * 用 esbuild 把 `src/main/acp/mcpProbe.ts` 打成一个临时 ESM 模块，然后在临时目录里生成
 * 一个可参数化的「假 MCP stdio 服务」，覆盖：
 *   - 成功路径：initialize → tools/list，数出工具数
 *   - 工具数上限（MCP_PROBE_MAX_TOOLS）
 *   - stdout 里混日志（非 JSON 行）不影响探测
 *   - 超时路径：到点返回失败
 *   - **kill 生效**：成功 / 超时两条路径结束后子进程必须真的没了（pid 已不存在）
 *   - 崩溃路径：进程提前退出 → 明确 error
 *   - JSON-RPC 错误响应 → 明确 error
 *   - 并发上限：3 个并发探测，同时在跑的绝不超过 EXPECTED_MAX_CONCURRENT(2)
 *   - 缺命令 / 命令不存在 → ok:false（不抛异常）
 *
 * 防挂死：本脚本有一条用例在测「超时后 kill」，若被测实现 kill 失效，泄漏子进程会
 * 拖住 stdio 句柄使脚本永久挂住（验收时已复现）——因此收尾用 `process.exit()`，
 * 另加 WATCHDOG_MS 总超时兜底。
 *
 * 运行：node scripts/mcp-probe-selftest.mjs
 * 退出码 0 = 全过，1 = 有失败。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mcp-probe-selftest-'))
const bundlePath = join(workDir, 'mcpProbe.mjs')
const fakeServerPath = join(workDir, 'fake-mcp-server.mjs')

/**
 * 自测总超时保底（默认 180s，可用 MIR_SELFTEST_WATCHDOG_MS 覆盖）。
 *
 * 必需：本脚本有一条用例在测「超时后子进程被杀」。若被测实现的 kill 失效，
 * 泄漏的子进程会 hold 住 stdio 句柄，导致**脚本自己永久挂住**（已在验收中真实复现）。
 * 收尾统一用 `process.exit()`，另加这个总超时兜底，保证任何情况下都能给出退出码。
 */
const WATCHDOG_MS = Number(process.env.MIR_SELFTEST_WATCHDOG_MS ?? '180000')
const watchdog = setTimeout(() => {
  console.error(
    `✗ 自测总超时（${WATCHDOG_MS}ms）——被测实现可能没有真收掉子进程（kill 失效 → 句柄泄漏）`
  )
  process.exit(1)
}, WATCHDOG_MS)
// 不让兜底定时器自己阻碍进程退出
watchdog.unref?.()

/**
 * 并发上限的**期望值**：故意在脚本里写死，不从被测模块 import。
 * 若与被测模块同源导入，改动常量时断言会跟着变，永远测不出回归。
 */
const EXPECTED_MAX_CONCURRENT = 2

function bundleModule() {
  execFileSync(
    join(root, 'node_modules', '.bin', 'esbuild'),
    [
      join(root, 'src', 'main', 'acp', 'mcpProbe.ts'),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${bundlePath}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
}

/**
 * 假 MCP stdio 服务：newline-delimited JSON-RPC，行为由 MIR_MODE 决定。
 *   ok    —— 正常应答（工具数由 MIR_TOOL_COUNT 控制）
 *   junk  —— 先往 stdout 打几行日志再正常应答
 *   hang  —— 只写 pid 文件，永不应答（验证超时）
 *   crash —— 立刻退出（验证提前退出）
 *   error —— initialize 回 JSON-RPC error
 *   slow  —— 延迟 MIR_DELAY_MS 后应答（验证并发上限）
 */
const FAKE_SERVER_SOURCE = `import { writeFileSync } from 'node:fs'

const mode = process.env.MIR_MODE ?? 'ok'
const pidFile = process.env.MIR_PID_FILE
if (pidFile) writeFileSync(pidFile, String(process.pid))

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}

function replyError(id, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } }) + '\\n')
}

function tools(count) {
  const list = []
  for (let i = 0; i < count; i += 1) list.push({ name: 'tool-' + i, description: 'fake tool ' + i })
  return list
}

function handle(line) {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method === 'initialize') {
    if (mode === 'error') {
      replyError(message.id, 'fake initialize failure')
      return
    }
    reply(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp', version: '0.0.0' }
    })
    return
  }
  if (message.method === 'tools/list') {
    reply(message.id, { tools: tools(Number(process.env.MIR_TOOL_COUNT ?? '3')) })
  }
}

if (mode === 'crash') {
  process.stderr.write('fake crash: exiting before handshake\\n')
  process.exit(3)
}

if (mode === 'junk') {
  process.stdout.write('this is a log line, not json\\n')
  process.stdout.write('{"not":"a jsonrpc response"}\\n')
}

if (mode === 'hang') {
  // 永不响应，但保持进程存活（模拟卡死的 MCP server）
  setInterval(() => {}, 1000)
} else {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (mode === 'slow') setTimeout(() => handle(line), Number(process.env.MIR_DELAY_MS ?? '400'))
      else handle(line)
      index = buffer.indexOf('\\n')
    }
  })
  process.stdin.on('error', () => {})
  process.stdin.resume()
}
`

/* ------------------------------- 断言工具 ------------------------------- */

const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`)
  }
}

/* ------------------------------- 进程工具 ------------------------------- */

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** 轮询等待 pid 对应进程消失（SIGKILL 后需要等父进程 reap）。 */
async function waitPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await sleep(50)
  }
  return !pidAlive(pid)
}

function readPid(file) {
  if (!existsSync(file)) return 0
  const raw = Number(readFileSync(file, 'utf8'))
  return Number.isFinite(raw) ? raw : 0
}

function server(mode, extraEnv = {}) {
  return {
    id: `fake-${mode}`,
    name: `fake-${mode}`,
    command: process.execPath,
    args: [fakeServerPath],
    enabled: true,
    env: { MIR_MODE: mode, ...extraEnv }
  }
}

/* --------------------------------- 用例 --------------------------------- */

async function main() {
  bundleModule()
  writeFileSync(fakeServerPath, FAKE_SERVER_SOURCE)

  const { probeMcpServer, mcpProbeInFlight } = await import(pathToFileURL(bundlePath).href)

  await check('成功路径：initialize → tools/list，返回 toolCount 与工具名', async () => {
    const pidFile = join(workDir, 'ok.pid')
    const result = await probeMcpServer({
      server: server('ok', { MIR_TOOL_COUNT: '3', MIR_PID_FILE: pidFile }),
      timeoutMs: 5000
    })
    assert(result.ok === true, `expected ok, got ${JSON.stringify(result)}`)
    assert(result.toolCount === 3, `toolCount: ${result.toolCount}`)
    assert(
      JSON.stringify(result.tools) === JSON.stringify(['tool-0', 'tool-1', 'tool-2']),
      `tools: ${JSON.stringify(result.tools)}`
    )
    assert(typeof result.durationMs === 'number' && result.durationMs >= 0, `duration: ${result.durationMs}`)
    const pid = readPid(pidFile)
    assert(pid > 0, '假服务没有写出 pid')
    assert(await waitPidGone(pid), `成功后子进程没有退出（pid ${pid} 仍存活）`)
  })

  await check(`工具数上限：${'250'} 个工具只回传前 MCP_PROBE_MAX_TOOLS 个`, async () => {
    const result = await probeMcpServer({
      server: server('ok', { MIR_TOOL_COUNT: '250' }),
      timeoutMs: 5000
    })
    assert(result.ok === true, `expected ok, got ${JSON.stringify(result)}`)
    assert(result.toolCount === 250, `toolCount: ${result.toolCount}`)
    assert(result.tools.length === 200, `tools.length: ${result.tools.length}（应被截断到 200）`)
  })

  await check('stdout 混入日志行：非 JSON 行被忽略，探测仍然成功', async () => {
    const result = await probeMcpServer({ server: server('junk'), timeoutMs: 5000 })
    assert(result.ok === true, `expected ok, got ${JSON.stringify(result)}`)
    assert(result.toolCount === 3, `toolCount: ${result.toolCount}`)
  })

  await check('超时路径：卡死的 server 到点返回失败，且子进程被 kill', async () => {
    const pidFile = join(workDir, 'hang.pid')
    const startedAt = Date.now()
    const result = await probeMcpServer({
      server: server('hang', { MIR_PID_FILE: pidFile }),
      timeoutMs: 1000
    })
    const elapsed = Date.now() - startedAt
    assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
    assert(/超时/.test(result.error ?? ''), `error: ${result.error}`)
    assert(elapsed < 5000, `超时没有被及时中断，耗时 ${elapsed}ms`)
    const pid = readPid(pidFile)
    assert(pid > 0, '假服务没有写出 pid')
    assert(await waitPidGone(pid), `超时后子进程仍在运行（pid ${pid}）—— kill 未生效`)
  })

  await check('崩溃路径：进程提前退出 → ok:false + 退出码与 stderr 提示', async () => {
    const result = await probeMcpServer({ server: server('crash'), timeoutMs: 5000 })
    assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
    assert(/提前退出|无法启动/.test(result.error ?? ''), `error: ${result.error}`)
    assert(/fake crash/.test(result.error ?? ''), `error 未包含 stderr 摘要: ${result.error}`)
  })

  await check('JSON-RPC 错误响应：initialize 失败 → ok:false + 服务端错误文案', async () => {
    const result = await probeMcpServer({ server: server('error'), timeoutMs: 5000 })
    assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
    assert(/初始化失败/.test(result.error ?? ''), `error: ${result.error}`)
    assert(/fake initialize failure/.test(result.error ?? ''), `error: ${result.error}`)
  })

  await check(`并发上限：3 个并发探测同时在跑的 ≤ ${EXPECTED_MAX_CONCURRENT}，且全部成功`, async () => {
    const jobs = [0, 1, 2].map(() =>
      probeMcpServer({
        server: server('slow', { MIR_DELAY_MS: '500' }),
        timeoutMs: 8000
      })
    )
    let peak = 0
    let sampling = true
    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, mcpProbeInFlight())
        await sleep(10)
      }
    })()
    const outcomes = await Promise.all(jobs)
    sampling = false
    await sampler
    for (const [index, outcome] of outcomes.entries()) {
      assert(outcome.ok === true, `job ${index} 失败：${JSON.stringify(outcome)}`)
    }
    assert(
      peak <= EXPECTED_MAX_CONCURRENT,
      `峰值并发 ${peak} 超过上限 ${EXPECTED_MAX_CONCURRENT}`
    )
    assert(peak >= 1, `采样没抓到并发（peak=${peak}）`)
    assert(mcpProbeInFlight() === 0, `结束后仍有探测在跑：${mcpProbeInFlight()}`)
  })

  await check('非法输入：缺配置 / 缺命令 / 命令不存在 都返回 ok:false（不抛异常）', async () => {
    const missing = await probeMcpServer(undefined)
    assert(missing.ok === false && /缺少服务配置/.test(missing.error ?? ''), `missing: ${JSON.stringify(missing)}`)

    const noCommand = await probeMcpServer({ server: { id: 'x', name: 'x', command: '   ' } })
    assert(noCommand.ok === false && /启动命令/.test(noCommand.error ?? ''), `noCommand: ${JSON.stringify(noCommand)}`)

    const notFound = await probeMcpServer({
      server: { id: 'x', name: 'x', command: 'mir-definitely-not-a-real-binary-xyz', args: [] },
      timeoutMs: 3000
    })
    assert(notFound.ok === false, `notFound: ${JSON.stringify(notFound)}`)
    assert(Boolean(notFound.error), '缺少错误信息')
  })

  /* ------------------------------- 汇总 --------------------------------- */
  const failed = results.filter((item) => !item.ok)
  console.log('─'.repeat(60))
  if (failed.length === 0) {
    console.log(`ALL PASS — ${results.length} checks in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`)
  } else {
    console.log(`FAILED — ${failed.length}/${results.length} checks`)
    for (const item of failed) console.log(`  ✗ ${item.name}`)
  }
  return failed.length
}

const startedAt = Date.now()

let exitCode = 1
try {
  const failed = await main()
  exitCode = failed === 0 ? 0 : 1
} catch (error) {
  console.error(error)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  rmSync(workDir, { recursive: true, force: true })
}

// 强制退出：即使被测实现漏杀子进程（测试就是为了抓这个），也不让脚本被句柄拖住。
process.exit(exitCode)
