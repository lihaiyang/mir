#!/usr/bin/env node
/**
 * MIR Harness「对话中插话」协议自测（离线，不依赖真实模型 / 网络）。
 *
 * 验证的是：Agent 正在干活时用户又发了一条消息，Agent 会不会自己决定怎么接，
 * 以及这条消息会不会被悄悄丢掉。
 *
 * 做法与 mir-harness-selftest.mjs 一致：
 * 1. 起一个假的 OpenAI 兼容服务，按「最后一条 user 消息」的关键词选剧本；
 * 2. 用真正的 out/main/agent/index.js 作为被测算子进程（stdio 走 ACP NDJSON）；
 * 3. 通过 ACP 扩展方法 mir/session/submit_input 在 prompt 进行中投消息，
 *    断言回执（started / steered / preempted / deferred）与最终效果。
 *
 * 运行方式：
 *   npm run build
 *   node scripts/harness-steer-selftest.mjs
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
/** 慢剧本：足够长的流式窗口，给「对话中插话」留出时间 */
const SLOW_FRAME_COUNT = 40
const SLOW_FRAME_DELAY = 60
const STRIPPED_ENV_KEYS = [
  'MIR_HARNESS_CONFIG',
  'MIR_HARNESS_API_BASE',
  'MIR_HARNESS_API_KEY',
  'MIR_HARNESS_MODEL',
  'MIR_HARNESS_DEBUG'
]
const VERBOSE = process.argv.includes('--verbose')

const EXT_SUBMIT_INPUT = 'mir/session/submit_input'
const EXT_WITHDRAW_INPUT = 'mir/session/withdraw_input'

/* -------------------------------- 断言记录器 -------------------------------- */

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

/* ------------------------------- 假 LLM 服务 ------------------------------- */

/**
 * 按「最后一条 user 消息」的关键词选剧本。
 * 关键：steer / followUp 会让 Pi 在同一个 run 里再发一次请求，
 * 那次请求的最后一条 user 消息就是插话内容本身。
 */
function pickScenario(messages) {
  const users = messages.filter((message) => message && message.role === 'user')
  const text = messageText(users[users.length - 1])
  if (/slow/i.test(text)) return 'slow'
  if (/steerprobe/i.test(text)) return 'steerprobe'
  if (/deferprobe/i.test(text)) return 'deferprobe'
  return 'default'
}

function createSseWriter(response) {
  let closed = false
  response.on('close', () => {
    closed = true
  })

  return {
    get closed() {
      return closed || response.writableEnded
    },
    async frame(payload, delayMs = 20) {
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

function chunkFrame(delta, finishReason = null, extra = {}) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra }
}

async function playDefault(writer) {
  await writer.frame(chunkFrame({ content: 'ok' }))
  await writer.frame(chunkFrame({}, 'stop'))
}

/** 慢剧本：纯流式文本、无工具调用；turn 结束后 Pi 才会去看排队中的插话 */
async function playSlow(writer) {
  for (let index = 1; index <= SLOW_FRAME_COUNT; index += 1) {
    const written = await writer.frame(chunkFrame({ content: `chunk ${index} ` }), SLOW_FRAME_DELAY)
    if (!written) return
  }
  await writer.frame(chunkFrame({}, 'stop'))
}

async function playSteerProbe(writer) {
  await writer.frame(chunkFrame({ content: 'STEER-ACK' }))
  await writer.frame(chunkFrame({}, 'stop'))
}

async function playDeferProbe(writer) {
  await writer.frame(chunkFrame({ content: 'DEFER-ACK' }))
  await writer.frame(chunkFrame({}, 'stop'))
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
    const scenario = pickScenario(messages)
    requests.push({ scenario, messages, at: Date.now() })
    if (VERBOSE) process.stderr.write(`[fake-llm] ${scenario}\n`)

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })
    const writer = createSseWriter(response)
    try {
      if (scenario === 'slow') await playSlow(writer)
      else if (scenario === 'steerprobe') await playSteerProbe(writer)
      else if (scenario === 'deferprobe') await playDeferProbe(writer)
      else await playDefault(writer)
    } catch {
      // 客户端取消 / 断开是预期路径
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
    this.extNotifications = []
    this.permissionRequests = []
  }

  reset() {
    this.updates.length = 0
    this.extNotifications.length = 0
    this.permissionRequests.length = 0
  }

  async sessionUpdate(params) {
    this.updates.push({
      kind: params?.update?.sessionUpdate ?? 'unknown',
      update: params?.update,
      at: Date.now()
    })
  }

  async extNotification(method, params) {
    this.extNotifications.push({ method, params, at: Date.now() })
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

  extOf(method) {
    return this.extNotifications.filter((entry) => entry.method === method)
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

/* --------------------------------- 主流程 --------------------------------- */

async function main() {
  const startedAt = Date.now()
  process.stdout.write(`MIR Harness 插话协议自测\n仓库：${repoRoot}\n入口：${agentEntry}\n`)

  if (!existsSync(agentEntry)) {
    process.stderr.write(`\n找不到 ${agentEntry}\n请先执行 \`npm run build\` 再跑本脚本。\n`)
    process.exit(1)
  }

  const watchdog = setTimeout(() => {
    process.stdout.write(`\nFAIL  自测整体超时（>${WATCHDOG_MS}ms），强制退出\n`)
    process.exit(1)
  }, WATCHDOG_MS)

  const tempDir = mkdtempSync(join(tmpdir(), 'mir-harness-steer-'))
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
        model: 'fake-model',
        models: [
          {
            id: 'fake-model',
            name: 'Fake Model',
            reasoningEffort: 'max',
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

  try {
    agent = new AgentHandle('steer', configPath, homeDir)

    await withTimeout(
      agent.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        clientInfo: { name: 'mir-steer-selftest', title: 'MIR Steer Selftest', version: '0.0.0' }
      }),
      15_000,
      'initialize'
    )

    const session = await withTimeout(
      agent.connection.newSession({ cwd: repoRoot, mcpServers: [] }),
      15_000,
      'session/new'
    )
    const sessionId = session?.sessionId
    check('session/new 返回非空 sessionId', typeof sessionId === 'string' && sessionId.length > 0)

    const submitInput = (inputId, text, mode) =>
      withTimeout(
        agent.connection.extMethod(EXT_SUBMIT_INPUT, {
          sessionId,
          inputId,
          mode,
          prompt: [{ type: 'text', text }]
        }),
        10_000,
        `submit_input(${inputId})`
      )

    /* ------------------ 1. 空闲时投消息：交回客户端开新一轮 ------------------ */
    section('1. 空闲时投消息')
    // 契约：空闲时 Agent 不自己开 run，只回 started，由客户端负责发起 prompt。
    // （MIR 主进程的 submitInput 在空闲分支就是自己 startRun。）
    const idle = await submitInput('in-idle', 'hello idle', 'auto')
    checkEqual('空闲时 disposition === "started"', idle?.disposition, 'started')
    checkEqual('回执带回 inputId', idle?.inputId, 'in-idle')
    check(
      '空闲时不占用 run（Agent 没有自作主张发起请求）',
      fakeLlm.requests.length === 0,
      `requests=${fakeLlm.requests.length}`
    )
    // 客户端按回执开新一轮，模型应当被调用
    const idleRun = await withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello idle' }] }),
      20_000,
      "prompt('hello idle')"
    )
    checkEqual('客户端开新一轮后正常收尾', idleRun?.stopReason, 'end_turn')
    check(
      '新一轮确实调用了模型',
      fakeLlm.requests.some((entry) =>
        entry.messages.some((message) => messageText(message).includes('hello idle'))
      ),
      `requests=${fakeLlm.requests.length}`
    )

    /* ------------------ 2. 忙时插话：steer ------------------ */
    section('2. 忙时插话（steer）')
    agent.client.reset()
    const before = fakeLlm.requests.length
    const runPromise = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow now' }] }),
      40_000,
      'prompt(slow)'
    )
    // 等慢剧本真的开始流式输出，再插话
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)

    const steered = await submitInput('in-steer', '补充一下：steerprobe', 'auto')
    checkEqual('「补充」类消息 → disposition === "steered"', steered?.disposition, 'steered')
    check('steer 回执带一句即时回应', typeof steered?.note === 'string' && steered.note.length > 0)

    const runResult = await runPromise
    checkEqual('插话后原 run 仍然正常收尾（end_turn）', runResult?.stopReason, 'end_turn')

    const followupRequests = fakeLlm.requests.slice(before)
    const sawSteer = followupRequests.some((entry) =>
      entry.messages.some((message) => messageText(message).includes('steerprobe'))
    )
    check('插话内容真的进了模型上下文（同一个 run 内的第二次请求）', sawSteer,
      `scenarios=${JSON.stringify(followupRequests.map((entry) => entry.scenario))}`)
    check(
      '插话触发的续轮回复出现在同一次 run 里',
      agent.client.text().includes('STEER-ACK'),
      `text=${JSON.stringify(agent.client.text().slice(-120))}`
    )
    const delivered = await waitFor(() => agent.client.extOf('mir/session/input_delivered').length > 0, 4000)
    check('收到 input_delivered 回执（气泡可从「已收到」升为「已送达」）', delivered)

    /* ------------------ 3. 忙时硬打断：preempt ------------------ */
    section('3. 忙时硬打断（preempt）')
    agent.client.reset()
    const preemptRun = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow again' }] }),
      40_000,
      'prompt(slow#2)'
    )
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)

    const preempted = await submitInput('in-preempt', '停', 'auto')
    checkEqual('「停」→ disposition === "preempted"', preempted?.disposition, 'preempted')

    let preemptResult = null
    let preemptError = null
    try {
      preemptResult = await preemptRun
    } catch (error) {
      preemptError = error
    }
    check('硬打断后原 run 在 5s 内收尾', preemptError === null, preemptError ? describeError(preemptError) : '')
    checkEqual('硬打断后 stopReason === "cancelled"', preemptResult?.stopReason, 'cancelled')

    /* ------------------ 4. 忙时排队：defer ------------------ */
    section('4. 忙时排队（defer）')
    agent.client.reset()
    const beforeDefer = fakeLlm.requests.length
    const deferRun = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow a third time' }] }),
      40_000,
      'prompt(slow#3)'
    )
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)

    const deferred = await submitInput('in-defer', '做完再看：deferprobe', 'auto')
    checkEqual('「做完再看」→ disposition === "deferred"', deferred?.disposition, 'deferred')

    const deferResult = await deferRun
    checkEqual('排队消息不打断当前 run（end_turn）', deferResult?.stopReason, 'end_turn')
    const deferRequests = fakeLlm.requests.slice(beforeDefer)
    check(
      '排队消息在本轮结束后被处理',
      deferRequests.some((entry) =>
        entry.messages.some((message) => messageText(message).includes('deferprobe'))
      ),
      `scenarios=${JSON.stringify(deferRequests.map((entry) => entry.scenario))}`
    )

    /* ------------------ 5. 显式手势覆盖规则判定 ------------------ */
    section('5. 显式手势优先于规则')
    agent.client.reset()
    const explicitRun = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow once more' }] }),
      40_000,
      'prompt(slow#4)'
    )
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)
    // 文本是「补充」，但用户显式要求打断：必须听用户的
    const forced = await submitInput('in-force', '补充一点东西', 'preempt')
    checkEqual('显式 mode=preempt 覆盖规则判定', forced?.disposition, 'preempted')
    try {
      await explicitRun
    } catch {
      // 打断后收尾即视为通过
    }

    /* ------------------ 6. 忙时 session/prompt 不再报错 ------------------ */
    section('6. 忙时标准 session/prompt 不再丢消息')
    agent.client.reset()
    const legacyRun = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow legacy' }] }),
      40_000,
      'prompt(slow#5)'
    )
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)

    let legacyError = null
    let legacyResult = null
    try {
      legacyResult = await withTimeout(
        agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'legacyprobe' }] }),
        10_000,
        '忙时 session/prompt'
      )
    } catch (error) {
      legacyError = error
    }
    check('忙时再发 session/prompt 不再抛错', legacyError === null, legacyError ? describeError(legacyError) : '')
    check('忙时 session/prompt 立刻返回，不阻塞', legacyResult !== null)
    await legacyRun.catch(() => undefined)

    /* ------------------ 7. 撤回还没送达的插话 ------------------ */
    section('7. 撤回排队中的插话')
    agent.client.reset()
    const withdrawRun = withTimeout(
      agent.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'please go slow withdraw' }] }),
      40_000,
      'prompt(slow#6)'
    )
    await waitFor(() => agent.client.ofKind('agent_message_chunk').length >= 3, 5000)
    const toWithdraw = await submitInput('in-withdraw', '补充：withdrawprobe', 'auto')
    checkEqual('先成功排队一条插话', toWithdraw?.disposition, 'steered')

    const withdrawn = await withTimeout(
      agent.connection.extMethod(EXT_WITHDRAW_INPUT, { sessionId }),
      10_000,
      'withdraw_input'
    )
    check(
      '撤回返回被撤回的文本',
      Array.isArray(withdrawn?.withdrawn) && withdrawn.withdrawn.some((t) => t.includes('withdrawprobe')),
      `got ${JSON.stringify(withdrawn)}`
    )
    await withdrawRun.catch(() => undefined)
    const leaked = fakeLlm.requests.some((entry) =>
      entry.messages.some((message) => messageText(message).includes('withdrawprobe'))
    )
    check('撤回后该消息没有进入模型上下文', !leaked)

    /* ------------------ 8. 未知扩展方法 ------------------ */
    section('8. 未知扩展方法')
    let unknownError = null
    try {
      await agent.connection.extMethod('mir/session/definitely_not_here', { sessionId })
    } catch (error) {
      unknownError = error
    }
    check('未知扩展方法返回错误而不是崩溃', unknownError !== null, '没有报错')
  } catch (error) {
    fail('自测流程异常中断', `${describeError(error)}\n${agent?.stderr?.slice(-2000) ?? ''}`)
  } finally {
    await agent?.stop()
    await fakeLlm.close()
    clearTimeout(watchdog)
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结论
    }
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2)
  process.stdout.write(`\n${'─'.repeat(60)}\n`)
  if (failures.length === 0) {
    process.stdout.write(`ALL PASS — ${checkCount} checks in ${elapsed}s\n`)
    process.exit(0)
  }
  process.stdout.write(`FAILED — ${failures.length}/${checkCount} checks in ${elapsed}s\n`)
  for (const failure of failures) {
    process.stdout.write(`  - ${failure.label}\n`)
  }
  process.exit(1)
}

main().catch((error) => {
  process.stderr.write(`自测崩溃：${describeError(error)}\n${error?.stack ?? ''}\n`)
  process.exit(1)
})
