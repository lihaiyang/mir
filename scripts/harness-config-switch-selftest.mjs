#!/usr/bin/env node
/**
 * MIR Harness「会话中途切换 模型 / 模式 / 推理强度」回归自测（离线，不依赖真实模型）。
 *
 * 修的 bug：用户一开始会话就看不到、也改不了模式 / 模型 / 思考档位。
 * 根因有两层：
 * 1. 渲染层拿不到 modes / configOptions（主进程 loadSession 只下发了 status/updatedAt）；
 * 2. 更要命的是——旧引擎在「模型或模式变了」时会**整个重建 Pi session**，
 *    连内核里的 transcript 一起丢掉，用户换个模型 / 换个模式就失忆。
 *
 * 这里锁住第 2 条（协议层能直接观测），以及第 1 条在协议层的对应表现：
 * - session/new、session/load、session/resume 都要返回 modes + configOptions；
 * - 中途 setSessionConfigOption(model) / setSessionMode 之后，**下一轮请求必须仍然带着之前的对话**
 *   （断言假 LLM 收到的 messages 里仍有更早的 user / assistant 内容）；
 * - 切换后的模式要真的进到 system prompt（readonly / full 的措辞不同）；
 * - 切模型后请求体里的 model 字段确实变了。
 *
 * 运行方式：
 *   npm run build
 *   node scripts/harness-config-switch-selftest.mjs
 *
 * 退出码：全部通过 0，否则 1。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

/** 把一次请求里所有消息（含 system）拍平成一段可检索的文本 */
function flattenRequest(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  return messages.map((message) => `${message?.role ?? '?'}: ${messageText(message)}`).join('\n')
}

/** 取 system prompt 的全文（Pi 可能发成多条 system，或 content 是数组） */
function systemText(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  return messages
    .filter((message) => message?.role === 'system')
    .map((message) => messageText(message))
    .join('\n')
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
      system: systemText(payload),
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

  text() {
    return this.ofKind('agent_message_chunk')
      .map((entry) => entry.update?.content?.text ?? '')
      .join('')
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

/** 找出 configOptions 里某个 id 的当前值 */
function optionValue(configOptions, id) {
  const option = (configOptions ?? []).find((entry) => entry?.id === id)
  return option?.currentValue
}

/* --------------------------------- 主流程 --------------------------------- */

async function main() {
  const startedAt = Date.now()
  process.stdout.write(`MIR Harness 配置切换回归自测\n仓库：${repoRoot}\n入口：${agentEntry}\n`)

  if (!existsSync(agentEntry)) {
    process.stderr.write(`\n找不到 ${agentEntry}\n请先执行 \`npm run build\` 再跑本脚本。\n`)
    process.exit(1)
  }

  const watchdog = setTimeout(() => {
    process.stdout.write(`\nFAIL  自测整体超时（>${WATCHDOG_MS}ms），强制退出\n`)
    process.exit(1)
  }, WATCHDOG_MS)

  const tempDir = mkdtempSync(join(tmpdir(), 'mir-harness-config-'))
  const homeDir = join(tempDir, 'home')
  mkdirSync(homeDir, { recursive: true })

  const fakeLlm = await startFakeLlmServer()
  const configPath = join(tempDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        apiBase: `${fakeLlm.baseUrl}/v1`,
        apiKey: 'test-key',
        model: 'fake-model-a',
        models: [
          {
            id: 'fake-model-a',
            name: 'Fake Model A',
            reasoningEffort: 'max',
            supportsImages: true,
            contextWindow: 1000000,
            maxTokens: 256
          },
          {
            id: 'fake-model-b',
            name: 'Fake Model B',
            reasoningEffort: 'high',
            supportsImages: true,
            contextWindow: 1000000,
            maxTokens: 256
          }
        ],
        systemPrompt: 'You are a test agent. Reply briefly.',
        maxTurns: 4
      },
      null,
      2
    )
  )

  let agent = null
  let sessionId = null

  try {
    agent = new AgentHandle('config', configPath, homeDir)

    await withTimeout(
      agent.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        clientInfo: { name: 'mir-config-selftest', title: 'MIR Config Selftest', version: '0.0.0' }
      }),
      15_000,
      'initialize'
    )

    /* --------------------- 1. session/new 就要给出控件 --------------------- */
    section('1. session/new 立即返回模式 / 模型 / 推理强度')
    const session = await withTimeout(
      agent.connection.newSession({ cwd: repoRoot, mcpServers: [] }),
      15_000,
      'session/new'
    )
    sessionId = session?.sessionId
    check('session/new 返回非空 sessionId', typeof sessionId === 'string' && sessionId.length > 0)
    check(
      'session/new 返回 modes（3 档）',
      Array.isArray(session?.modes?.availableModes) && session.modes.availableModes.length === 3,
      JSON.stringify(session?.modes)
    )
    check(
      'session/new 返回 configOptions（model + thought_level）',
      Array.isArray(session?.configOptions) &&
        session.configOptions.some((option) => option.id === 'model') &&
        session.configOptions.some((option) => option.id === 'thought_level'),
      JSON.stringify(session?.configOptions?.map((option) => option.id))
    )
    checkEqual('初始模型是配置里的默认模型', optionValue(session?.configOptions, 'model'), 'fake-model-a')
    check(
      '模型下拉里有第二个模型可选',
      JSON.stringify(session?.configOptions?.find((option) => option.id === 'model')?.options ?? []).includes(
        'fake-model-b'
      )
    )

    /* ------------------- 2. 先聊一轮，建立可验证的上下文 ------------------- */
    section('2. 建立上下文')
    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'FIRST-MARKER hello' }] }),
      20_000,
      'prompt #1'
    )
    const firstReq = fakeLlm.requests.at(-1)
    check('第 1 轮请求已发出', Boolean(firstReq), `requests=${fakeLlm.requests.length}`)
    check('第 1 轮请求带 FIRST-MARKER', Boolean(firstReq?.flat.includes('FIRST-MARKER')), firstReq?.flat)
    checkEqual('第 1 轮用的是模型 A', firstReq?.model, 'fake-model-a')

    /* ------------- 3. 中途切模型：下一轮必须还带着之前的对话 ------------- */
    section('3. 中途切换模型（上下文不能丢）')
    const modelResult = await withTimeout(
      agent.connection.setSessionConfigOption({ sessionId, configId: 'model', value: 'fake-model-b' }),
      15_000,
      'setSessionConfigOption(model)'
    )
    checkEqual(
      'setSessionConfigOption 返回的 currentValue === fake-model-b',
      optionValue(modelResult?.configOptions, 'model'),
      'fake-model-b'
    )
    const configUpdate = await waitFor(() => agent.client.ofKind('config_option_update').length > 0, 3000)
    check('收到 config_option_update 通知（渲染层据此刷新下拉）', configUpdate)

    agent.client.reset()
    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'SECOND-MARKER after switch' }] }),
      20_000,
      'prompt #2'
    )
    const secondReq = fakeLlm.requests.at(-1)
    checkEqual('切模型后第 2 轮确实用的是模型 B', secondReq?.model, 'fake-model-b')
    check(
      '切模型后第 2 轮仍带着第 1 轮的用户消息（没有失忆）',
      Boolean(secondReq?.flat.includes('FIRST-MARKER')),
      `第 2 轮 messages:\n${secondReq?.flat ?? '(空)'}`
    )
    check(
      '切模型后第 2 轮仍带着第 1 轮的助手回复',
      Boolean(secondReq?.flat.includes('ok')),
      `第 2 轮 messages:\n${secondReq?.flat ?? '(空)'}`
    )
    check(
      '切模型后第 2 轮包含本轮新消息',
      Boolean(secondReq?.flat.includes('SECOND-MARKER')),
      secondReq?.flat
    )

    /* ------------- 4. 中途切模式：system prompt 立刻变，上下文保留 ------------- */
    section('4. 中途切换模式（system prompt 生效 + 上下文保留）')
    agent.client.reset()
    await withTimeout(agent.connection.setSessionMode({ sessionId, modeId: 'readonly' }), 10_000, 'setSessionMode')
    const modeUpdate = await waitFor(() => agent.client.ofKind('current_mode_update').length > 0, 3000)
    check('setSessionMode 后收到 current_mode_update', modeUpdate)
    checkEqual(
      'current_mode_update.currentModeId === "readonly"',
      agent.client.ofKind('current_mode_update')[0]?.update?.currentModeId,
      'readonly'
    )

    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'THIRD-MARKER in readonly' }] }),
      20_000,
      'prompt #3'
    )
    const thirdReq = fakeLlm.requests.at(-1)
    check(
      '切到 readonly 后 system prompt 写明只读模式',
      Boolean(thirdReq?.system.includes('仅可查看') || thirdReq?.system.includes('只读')),
      `system:\n${thirdReq?.system ?? '(空)'}`
    )
    check(
      '切模式后第 3 轮仍带着前面所有对话（FIRST / SECOND）',
      Boolean(thirdReq?.flat.includes('FIRST-MARKER') && thirdReq?.flat.includes('SECOND-MARKER')),
      `第 3 轮 messages:\n${thirdReq?.flat ?? '(空)'}`
    )
    checkEqual('切模式不影响已选模型（仍是模型 B）', thirdReq?.model, 'fake-model-b')

    /* ------------- 5. 中途切推理强度：不丢上下文，且真的传下去 ------------- */
    section('5. 中途切换推理强度')
    const thoughtResult = await withTimeout(
      agent.connection.setSessionConfigOption({ sessionId, configId: 'thought_level', value: 'high' }),
      10_000,
      'setSessionConfigOption(thought_level)'
    )
    checkEqual(
      'thought_level.currentValue === "high"',
      optionValue(thoughtResult?.configOptions, 'thought_level'),
      'high'
    )
    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'FOURTH-MARKER effort high' }] }),
      20_000,
      'prompt #4'
    )
    const fourthReq = fakeLlm.requests.at(-1)
    check(
      '切推理强度后第 4 轮仍带着前面所有对话',
      Boolean(
        fourthReq?.flat.includes('FIRST-MARKER') &&
          fourthReq?.flat.includes('SECOND-MARKER') &&
          fourthReq?.flat.includes('THIRD-MARKER')
      ),
      `第 4 轮 messages:\n${fourthReq?.flat ?? '(空)'}`
    )

    /* ------------- 6. session/load 与 session/resume 也要给出控件 ------------- */
    section('6. 重新加载会话后控件数据齐全')
    agent.client.reset()
    const loaded = await withTimeout(
      agent.connection.loadSession({ sessionId, cwd: repoRoot, mcpServers: [] }),
      15_000,
      'loadSession'
    )
    check(
      'session/load 返回 modes',
      Array.isArray(loaded?.modes?.availableModes) && loaded.modes.availableModes.length === 3,
      JSON.stringify(loaded?.modes)
    )
    check(
      'session/load 返回 configOptions（model + thought_level）',
      Array.isArray(loaded?.configOptions) &&
        loaded.configOptions.some((option) => option.id === 'model') &&
        loaded.configOptions.some((option) => option.id === 'thought_level'),
      JSON.stringify(loaded?.configOptions?.map((option) => option.id))
    )
    checkEqual(
      'session/load 后模型仍是切换后的 B',
      optionValue(loaded?.configOptions, 'model'),
      'fake-model-b'
    )
    checkEqual(
      'session/load 后模式仍是切换后的 readonly',
      loaded?.modes?.currentModeId,
      'readonly'
    )

    // load 之后继续聊：上下文必须还在（重启 / 恢复不能失忆）
    await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'FIFTH-MARKER after load' }] }),
      20_000,
      'prompt #5'
    )
    const fifthReq = fakeLlm.requests.at(-1)
    check(
      'session/load 后仍带着完整历史',
      Boolean(
        fifthReq?.flat.includes('FIRST-MARKER') &&
          fifthReq?.flat.includes('SECOND-MARKER') &&
          fifthReq?.flat.includes('THIRD-MARKER') &&
          fifthReq?.flat.includes('FOURTH-MARKER')
      ),
      `第 5 轮 messages:\n${fifthReq?.flat ?? '(空)'}`
    )

    check('自测结束后 agent 进程仍存活', agent.alive)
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
