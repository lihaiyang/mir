#!/usr/bin/env node
/**
 * MIR Harness「设置里改完模型后，模型列表不刷新必须重启」回归自测（离线，不依赖真实模型）。
 *
 * 修的 bug：`configOptions` 是会话级快照，`acp:set-harness-config` 只写盘不通知
 * Agent，已在运行的会话下拉里永远停留在旧模型列表（除非新建 / 重开会话或重启）。
 *
 * 方案 A：保存配置后主进程向 mir-harness 会话发 `mir/config/reload` 扩展通知，
 * Agent 重读磁盘配置，收敛失效模型并把新的 configOptions 推回来。
 *
 * 这里锁住协议层能直接观测的行为：
 * 1. session/new 的 model options 与临时 config 一致；
 * 2. 改写 config（加模型 / 改默认）后发 mir/config/reload → 收到 config_option_update，
 *    options 含新模型，仍有效的当前模型不被覆盖；
 * 3. 删掉当前会话正在用的模型后 reload → currentValue 收敛为新默认模型（不得为空白 / 未知值），
 *    且写盘持久化，下一轮 prompt 假 LLM 收到的 model 就是新默认模型；
 * 4. 连续两次 reload 幂等：值不变不写盘，无异常；
 * 5. reload 后 session/new 的 options 集合与刷新后旧会话一致；
 * 6. 主进程侧静态守卫：只在保存成功且仅针对 mir-harness 触发刷新，逐条静默失败，带防抖。
 *
 * 运行方式：
 *   npm run harness:config-refresh-selftest
 *   （构建产物 out/main/agent/index.js 缺失时脚本会自动先跑一次 `npm run build`）
 *
 * 退出码：全部通过 0，否则 1。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'

/* --------------------------------- 环境常量 -------------------------------- */

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agentEntry = join(repoRoot, 'out/main/agent/index.js')
const WATCHDOG_MS = 90_000
const STRIPPED_ENV_KEYS = [
  'MIR_HARNESS_CONFIG',
  'MIR_HARNESS_API_BASE',
  'MIR_HARNESS_API_KEY',
  'MIR_HARNESS_MODEL',
  'MIR_HARNESS_DEBUG'
]
const VERBOSE = process.argv.includes('--verbose')

/* --------------------------------- 断言记录器 -------------------------------- */

let checkCount = 0
const failures = []

function section(title) {
  process.stdout.write(`\n— ${title} —\n`)
}

function pass(label) {
  checkCount += 1
  process.stdout.write(`PASS  ${label}\n`)
}

function fail(label, detail) {
  checkCount += 1
  const suffix =
    detail === undefined || detail === '' ? '' : `\n        ${String(detail).replaceAll('\n', '\n        ')}`
  failures.push({ label, detail })
  process.stdout.write(`FAIL  ${label}${suffix}\n`)
}

function check(label, condition, detail) {
  if (condition) {
    pass(label)
    return true
  }
  fail(label, detail)
  return false
}

function checkEqual(label, actual, expected) {
  return check(
    label,
    Object.is(actual, expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  )
}

/* --------------------------------- 小工具 --------------------------------- */

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function describeError(error) {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

async function withTimeout(promise, timeoutMs, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${timeoutMs}ms）`)), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(intervalMs)
  }
  return predicate()
}

function messageText(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) return message.content.map((part) => part?.text ?? '').join(' ')
  return ''
}

/** 把一次请求里所有消息拍平成一段可检索的文本 */
function flattenRequest(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  return messages.map((message) => `${message?.role ?? '?'}: ${messageText(message)}`).join('\n')
}

/** 找出 configOptions 里某个 id 的当前值 */
function optionValue(configOptions, id) {
  const option = (configOptions ?? []).find((entry) => entry?.id === id)
  return option?.currentValue
}

/** 取某个 id 的下拉选项 value 集合（排序后用于集合比较） */
function optionValues(configOptions, id) {
  const option = (configOptions ?? []).find((entry) => entry?.id === id)
  const options = Array.isArray(option?.options) ? option.options : []
  return options.map((item) => item?.value).filter((value) => typeof value === 'string').sort()
}

/* ------------------------------- 假 LLM 服务 ------------------------------- */

function createSseWriter(response) {
  let closed = false
  response.on('close', () => {
    closed = true
  })

  return {
    get closed() {
      return closed || response.writableEnded
    },
    async frame(payload, delayMs = 10) {
      if (delayMs > 0) await sleep(delayMs)
      if (this.closed) return false
      response.write(`data: ${JSON.stringify(payload)}\n\n`)
      return true
    },
    finish() {
      if (this.closed) return
      response.write('data: [DONE]\n\n')
      response.end()
    }
  }
}

function chunkFrame(delta, finishReason = null) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }] }
}

async function startFakeLlmServer() {
  const requests = []
  const server = createServer((request, response) => {
    handleRequest(request, response).catch(() => {
      if (!response.writableEnded) response.destroy()
    })
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  async function handleRequest(request, response) {
    const url = request.url ?? ''
    if (request.method !== 'POST' || !url.endsWith('/chat/completions')) {
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: `unknown path ${url}` } }))
      return
    }

    let body = ''
    request.setEncoding('utf8')
    for await (const chunk of request) body += chunk

    let payload = null
    try {
      payload = JSON.parse(body)
    } catch {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'invalid JSON body' } }))
      return
    }

    const messages = Array.isArray(payload?.messages) ? payload.messages : []
    requests.push({
      model: payload?.model ?? null,
      messages,
      flat: flattenRequest(payload),
      at: Date.now()
    })
    if (VERBOSE) process.stderr.write(`[fake-llm] model=${payload?.model} messages=${messages.length}\n`)

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })
    const writer = createSseWriter(response)
    try {
      await writer.frame(chunkFrame({ content: 'ok' }))
      await writer.frame(chunkFrame({}, 'stop'))
    } catch {
      // 客户端断开是预期路径
    } finally {
      writer.finish()
    }
  }

  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    requests,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      })
  }
}

/* --------------------------------- 客户端 --------------------------------- */

class RecordingClient {
  constructor() {
    this.updates = []
    this.permissionRequests = []
  }

  reset() {
    this.updates.length = 0
    this.permissionRequests.length = 0
  }

  async sessionUpdate(params) {
    this.updates.push({
      kind: params?.update?.sessionUpdate ?? 'unknown',
      update: params?.update,
      at: Date.now()
    })
  }

  async requestPermission(params) {
    this.permissionRequests.push(params)
    const options = Array.isArray(params?.options) ? params.options : []
    const allowed = options.find(
      (option) => typeof option?.kind === 'string' && option.kind.startsWith('allow')
    )
    if (!allowed) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: allowed.optionId } }
  }

  ofKind(kind) {
    return this.updates.filter((entry) => entry.kind === kind)
  }
}

class AgentHandle {
  constructor(label, configPath, homeDir) {
    this.label = label
    this.stderr = ''
    this.child = spawn(process.execPath, [agentEntry], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildAgentEnv(configPath, homeDir),
      windowsHide: true
    })

    this.child.stdin.on('error', () => {
      // 子进程先退出时写 stdin 会 EPIPE
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk
      if (this.stderr.length > 40_000) this.stderr = this.stderr.slice(-40_000)
      if (VERBOSE) process.stderr.write(`[${label}] ${chunk}`)
    })

    this.exit = new Promise((resolveExit) => {
      this.child.on('exit', (code, signal) => resolveExit({ code, signal }))
    })

    this.client = new RecordingClient()
    const stream = ndJsonStream(Writable.toWeb(this.child.stdin), Readable.toWeb(this.child.stdout))
    this.connection = new ClientSideConnection(() => this.client, stream)
  }

  get alive() {
    return this.child.exitCode === null && this.child.signalCode === null
  }

  async stop() {
    if (!this.alive) return
    this.child.kill('SIGTERM')
    const exited = await Promise.race([this.exit, sleep(3000).then(() => null)])
    if (!exited) this.child.kill('SIGKILL')
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
  }
}

function buildAgentEnv(configPath, homeDir) {
  const env = { ...process.env }
  for (const key of STRIPPED_ENV_KEYS) delete env[key]
  env.HOME = homeDir
  env.MIR_HARNESS_CONFIG = configPath
  return env
}

/* --------------------------------- 配置构造 -------------------------------- */

const MODEL_DEFS = {
  'fake-model-a': { name: 'Fake Model A' },
  'fake-model-b': { name: 'Fake Model B' },
  'fake-model-c': { name: 'Fake Model C' }
}

function writeHarnessConfig(configPath, fakeLlm, { model, modelIds }) {
  const config = {
    apiBase: `${fakeLlm.baseUrl}/v1`,
    apiKey: 'test-key',
    model,
    models: modelIds.map((id) => ({
      id,
      ...(MODEL_DEFS[id] ?? { name: id }),
      reasoningEffort: 'max',
      supportsImages: true,
      contextWindow: 1000000,
      maxTokens: 256
    })),
    systemPrompt: 'You are a test agent. Reply briefly.',
    maxTurns: 4
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2))
}

function readPersistedSession(homeDir, sessionId) {
  const file = join(homeDir, '.mir-harness', 'sessions', `${sessionId}.json`)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/* ------------------------------ 主进程侧静态守卫 ----------------------------- */

function checkMainProcessGuards() {
  section('6. 主进程侧静态守卫（保存后通知、仅 mir-harness、静默失败、防抖）')
  const managerPath = join(repoRoot, 'src/main/acp/sessionManager.ts')
  const indexSrc = readFileSync(join(repoRoot, 'src/main/acp/index.ts'), 'utf8')
  const managerSrc = readFileSync(managerPath, 'utf8')
  const rendererSrc = readFileSync(join(repoRoot, 'src/renderer/src/stores/acp.ts'), 'utf8')
  const agentSrc = readFileSync(join(repoRoot, 'src/agent/agent.ts'), 'utf8')

  check(
    'Agent 与主进程使用同一个扩展通知名 mir/config/reload',
    agentSrc.includes("'mir/config/reload'") && managerSrc.includes("'mir/config/reload'")
  )
  check(
    'sessionManager 导出 refreshHarnessSessionConfig',
    /export function refreshHarnessSessionConfig\s*\(/.test(managerSrc)
  )
  check(
    '刷新只面向 mir-harness（不广播给其它 Agent）',
    managerSrc.includes("HARNESS_AGENT_ID = 'mir-harness'") &&
      managerSrc.includes('session.agentId !== HARNESS_AGENT_ID')
  )
  check(
    'extNotification 逐条 try/catch 静默失败（向前兼容旧 Agent）',
    /try\s*\{[^}]*extNotification\(EXT_CONFIG_RELOAD[\s\S]{0,400}?\}\s*catch/.test(managerSrc)
  )
  check(
    '刷新请求带防抖合并（setTimeout + clearTimeout + inFlight）',
    managerSrc.includes('HARNESS_CONFIG_REFRESH_DEBOUNCE_MS') &&
      managerSrc.includes('clearTimeout(harnessConfigRefresh.timer)') &&
      managerSrc.includes('inFlight')
  )
  check(
    'acp:set-harness-config 保存成功后触发刷新且不 await（不拖慢保存响应）',
    /'acp:set-harness-config'[\s\S]{0,400}?saveHarnessConfig\(raw\)[\s\S]{0,400}?void refreshHarnessSessionConfig\(\)/.test(
      indexSrc
    )
  )
  check(
    '渲染器消费 config_option_update 更新 configOptions（无需改动但链路已通）',
    rendererSrc.includes("case 'config_option_update':") &&
      rendererSrc.includes('state.session.configOptions = update.configOptions')
  )
}

/* --------------------------------- 主流程 --------------------------------- */

/**
 * 自测跑的是构建产物 out/main/agent/index.js（与 harness 其它自测一致）。
 * 但本脚本挂在 `npm run selftest` 链上，而 CI 的 Selftest 步骤在 Build 之前跑，
 * 所以产物缺失时这里自己补一次构建，保证这条链在任何执行顺序下都可用。
 */
function ensureAgentBundle() {
  if (existsSync(agentEntry)) return true
  process.stdout.write(`\n未找到 ${agentEntry}，先执行 \`npm run build\` 生成构建产物…\n`)
  const built = spawnSync('npm', ['run', '--silent', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env
  })
  if (built.status !== 0 || !existsSync(agentEntry)) {
    process.stderr.write(
      `\n构建失败（status=${built.status ?? 'null'}），无法运行本自测。\n` +
        `可先手动执行 \`npm run build\` 排查。\n`
    )
    return false
  }
  return true
}

async function main() {
  const startedAt = Date.now()
  process.stdout.write(`MIR Harness 配置热刷新回归自测\n仓库：${repoRoot}\n入口：${agentEntry}\n`)

  if (!ensureAgentBundle()) {
    process.exit(1)
  }

  const watchdog = setTimeout(() => {
    process.stdout.write(`\nFAIL  自测整体超时（>${WATCHDOG_MS}ms），强制退出\n`)
    process.exit(1)
  }, WATCHDOG_MS)

  const tempDir = mkdtempSync(join(tmpdir(), 'mir-harness-config-refresh-'))
  const homeDir = join(tempDir, 'home')
  mkdirSync(homeDir, { recursive: true })

  const fakeLlm = await startFakeLlmServer()
  const configPath = join(tempDir, 'config.json')
  writeHarnessConfig(configPath, fakeLlm, {
    model: 'fake-model-a',
    modelIds: ['fake-model-a', 'fake-model-b']
  })

  let agent = null
  let sessionId = null

  try {
    agent = new AgentHandle('refresh', configPath, homeDir)

    await withTimeout(
      agent.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        clientInfo: { name: 'mir-config-refresh-selftest', title: 'MIR Config Refresh Selftest', version: '0.0.0' }
      }),
      15_000,
      'initialize'
    )

    /* ------------------------- 1. session/new 初始一致 ------------------------ */
    section('1. session/new 的 model options 与临时 config 一致')
    const session = await withTimeout(
      agent.connection.newSession({ cwd: repoRoot, mcpServers: [] }),
      15_000,
      'session/new'
    )
    sessionId = session?.sessionId
    check('session/new 返回非空 sessionId', typeof sessionId === 'string' && sessionId.length > 0)
    checkEqual(
      '初始模型下拉选项与临时 config 一致',
      JSON.stringify(optionValues(session?.configOptions, 'model')),
      JSON.stringify(['fake-model-a', 'fake-model-b'])
    )
    checkEqual('初始 currentValue 是配置默认模型 A', optionValue(session?.configOptions, 'model'), 'fake-model-a')

    /* ---------------- 2. 改 config（加模型 / 改默认）后 reload ---------------- */
    section('2. 加模型 + 改默认模型后 mir/config/reload 推新 configOptions')
    writeHarnessConfig(configPath, fakeLlm, {
      model: 'fake-model-c',
      modelIds: ['fake-model-a', 'fake-model-b', 'fake-model-c']
    })
    agent.client.reset()
    await withTimeout(
      agent.connection.extNotification('mir/config/reload', { sessionId }),
      10_000,
      'extNotification(mir/config/reload #1)'
    )
    const gotFirstUpdate = await waitFor(() => agent.client.ofKind('config_option_update').length >= 1, 4000)
    check('reload 后收到 config_option_update 通知', gotFirstUpdate)
    const firstUpdate = agent.client.ofKind('config_option_update').at(-1)?.update
    checkEqual(
      '刷新后的 model options 含新加入的 fake-model-c',
      JSON.stringify(optionValues(firstUpdate?.configOptions, 'model')),
      JSON.stringify(['fake-model-a', 'fake-model-b', 'fake-model-c'])
    )
    checkEqual(
      '当前会话模型 A 仍有效时不被默认模型覆盖（currentValue 保持 A）',
      optionValue(firstUpdate?.configOptions, 'model'),
      'fake-model-a'
    )

    /* ------------- 3. 删掉正在用的模型后 reload：收敛到新默认模型 ------------- */
    section('3. 删掉当前会话模型后 reload 收敛到新默认模型，且下一轮请求生效')
    writeHarnessConfig(configPath, fakeLlm, {
      model: 'fake-model-c',
      modelIds: ['fake-model-b', 'fake-model-c']
    })
    agent.client.reset()
    await withTimeout(
      agent.connection.extNotification('mir/config/reload', { sessionId }),
      10_000,
      'extNotification(mir/config/reload #2)'
    )
    const gotSecondUpdate = await waitFor(() => agent.client.ofKind('config_option_update').length >= 1, 4000)
    check('删模型后 reload 收到 config_option_update', gotSecondUpdate)
    const secondUpdate = agent.client.ofKind('config_option_update').at(-1)?.update
    checkEqual(
      '被删除的模型不再出现在 options 中',
      JSON.stringify(optionValues(secondUpdate?.configOptions, 'model')),
      JSON.stringify(['fake-model-b', 'fake-model-c'])
    )
    checkEqual(
      '失效的 currentValue 收敛为新默认模型 fake-model-c（不是空白 / 未知值）',
      optionValue(secondUpdate?.configOptions, 'model'),
      'fake-model-c'
    )
    await waitFor(() => {
      const persisted = readPersistedSession(homeDir, sessionId)
      return persisted?.config?.model === 'fake-model-c'
    }, 2000)
    const persistedAfterConverge = readPersistedSession(homeDir, sessionId)
    checkEqual(
      '失效模型收敛已写盘持久化',
      persistedAfterConverge?.config?.model,
      'fake-model-c'
    )

    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'AFTER-CONVERGE hello' }] }),
      20_000,
      'prompt after reload'
    )
    const requestAfterConverge = fakeLlm.requests.at(-1)
    checkEqual(
      '下一轮 prompt 假 LLM 收到的 model 是新默认模型 fake-model-c',
      requestAfterConverge?.model,
      'fake-model-c'
    )

    /* ------------------------- 4. 连续两次 reload 幂等 ------------------------ */
    section('4. 连续两次 reload 幂等、不重复写盘、无异常')
    const sessionFile = join(homeDir, '.mir-harness', 'sessions', `${sessionId}.json`)
    const mtimeBefore = statSync(sessionFile).mtimeMs
    const contentBefore = readFileSync(sessionFile, 'utf8')
    agent.client.reset()
    await withTimeout(
      Promise.all([
        agent.connection.extNotification('mir/config/reload', { sessionId }),
        agent.connection.extNotification('mir/config/reload', { sessionId })
      ]),
      10_000,
      '双发 mir/config/reload'
    )
    const gotBothUpdates = await waitFor(() => agent.client.ofKind('config_option_update').length >= 2, 4000)
    check('连续两次 reload 都收到 config_option_update', gotBothUpdates)
    const lastIdempotent = agent.client.ofKind('config_option_update').at(-1)?.update
    checkEqual(
      '幂等 reload 后 currentValue 仍是 fake-model-c',
      optionValue(lastIdempotent?.configOptions, 'model'),
      'fake-model-c'
    )
    checkEqual(
      '幂等 reload 后 options 仍是 [fake-model-b, fake-model-c]',
      JSON.stringify(optionValues(lastIdempotent?.configOptions, 'model')),
      JSON.stringify(['fake-model-b', 'fake-model-c'])
    )
    checkEqual('值不变时 reload 不重复写盘（session 文件 mtime 不变）', statSync(sessionFile).mtimeMs, mtimeBefore)
    checkEqual('值不变时 reload 不改写 session 文件内容', readFileSync(sessionFile, 'utf8'), contentBefore)
    check('连续 reload 后 agent 进程仍存活', agent.alive)

    /* ---------------- 5. reload 后 session/new 与旧会话一致集合 ---------------- */
    section('5. reload 后新建会话的 options 集合与刷新后旧会话一致')
    const newSession = await withTimeout(
      agent.connection.newSession({ cwd: repoRoot, mcpServers: [] }),
      15_000,
      'session/new after reload'
    )
    checkEqual(
      '新会话 model options 集合与刷新后的旧会话一致',
      JSON.stringify(optionValues(newSession?.configOptions, 'model')),
      JSON.stringify(optionValues(lastIdempotent?.configOptions, 'model'))
    )
    checkEqual(
      '新会话 currentValue 是新默认模型 fake-model-c',
      optionValue(newSession?.configOptions, 'model'),
      'fake-model-c'
    )

    /* ----------------------------- 6. 主进程静态守卫 --------------------------- */
    checkMainProcessGuards()
  } catch (error) {
    fail('自测流程未中断', `${describeError(error)}\n${error instanceof Error ? (error.stack ?? '') : ''}`)
  } finally {
    await agent?.stop()
    await fakeLlm.close()
    rmSync(tempDir, { recursive: true, force: true })
    clearTimeout(watchdog)
  }

  /* --------------------------------- 汇总 --------------------------------- */

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2)
  process.stdout.write('\n' + '─'.repeat(60) + '\n')
  if (failures.length === 0) {
    process.stdout.write(`ALL PASS — ${checkCount} checks in ${elapsed}s\n`)
  } else {
    process.stdout.write(`FAILED ${failures.length}/${checkCount} checks in ${elapsed}s\n`)
    for (const failure of failures) process.stdout.write(`  · ${failure.label}\n`)
    const stderr = (agent?.stderr ?? '').trim()
    if (stderr) process.stdout.write(`\nagent stderr（末尾 4000 字）：\n${stderr.slice(-4000)}\n`)
  }

  await new Promise((resolveFlush) => process.stdout.write('', resolveFlush))
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  process.stderr.write(`自测启动失败：${describeError(error)}\n${error instanceof Error ? (error.stack ?? '') : ''}\n`)
  process.exit(1)
})
