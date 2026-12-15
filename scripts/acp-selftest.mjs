#!/usr/bin/env node
/**
 * MIR — ACP client smoke test.
 *
 * Spawns `scripts/acp-mock-agent.mjs` as a real child process, drives it with
 * the real `ClientSideConnection` from @agentclientprotocol/sdk over stdio, and
 * asserts that every part of the ACP surface the MIR client depends on works:
 * initialize, session setup, prompt streaming, permissions, cancellation,
 * session listing / loading and config options.
 *
 * Usage (from the repo root, no build step required):
 *
 *   node scripts/acp-selftest.mjs
 *
 * Exits 0 when every check passes, 1 otherwise. No network, no login, no deps
 * beyond the ACP SDK and Node builtins.
 */

import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const startedAt = Date.now()

/** Repo root, derived from this file so the test works from any cwd. */
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Overall safety net: never hang a manual run. */
const WATCHDOG_MS = 45_000

// ---------------------------------------------------------------- test harness

let passes = 0
let failures = 0
const failureLabels = []

function ok(label, condition, detail) {
  if (condition) {
    passes += 1
    console.log(`PASS  ${label}`)
    return true
  }
  failures += 1
  failureLabels.push(label)
  console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  return false
}

/** Run one assertion group; a thrown error becomes a single FAIL line. */
async function step(name, fn) {
  try {
    await fn()
  } catch (err) {
    failures += 1
    failureLabels.push(name)
    console.log(`FAIL  ${name} threw: ${err?.stack ?? err}`)
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Await `promise` but never longer than `ms`; resolves `undefined` on timeout. */
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Poll `predicate` until it is truthy, giving up after `ms`. Needed because
 * notifications are delivered asynchronously relative to the response of the
 * request that triggered them.
 */
async function waitFor(predicate, ms = 2_000, interval = 20) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = predicate()
    if (value || Date.now() >= deadline) return value
    await sleep(Math.min(interval, Math.max(1, deadline - Date.now())))
  }
}

function updateKinds(updates) {
  const counts = new Map()
  for (const update of updates) {
    counts.set(update.sessionUpdate, (counts.get(update.sessionUpdate) ?? 0) + 1)
  }
  return counts
}

function agentText(updates) {
  return updates
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => (update.content?.type === 'text' ? update.content.text : ''))
    .join('')
}

// ------------------------------------------------------------------- the client

class RecordingClient {
  constructor(agent) {
    /** Agent-side connection proxy, for symmetry with real clients. */
    this.agent = agent
    /** Every `session/update` notification, in arrival order. */
    this.updates = []
    /** Every `session/request_permission` request. */
    this.permissionRequests = []
    this.readFileRequests = []
    this.writeFileRequests = []
  }

  async sessionUpdate(params) {
    this.updates.push({ at: Date.now(), update: params.update })
  }

  async requestPermission(params) {
    this.permissionRequests.push(params)
    const allow = (params?.options ?? []).find(
      (option) => typeof option.kind === 'string' && option.kind.startsWith('allow')
    )
    return allow
      ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  async readTextFile(params) {
    this.readFileRequests.push(params)
    return { content: `mock read of ${params?.path}\n` }
  }

  async writeTextFile(params) {
    this.writeFileRequests.push(params)
    return {}
  }
}

// --------------------------------------------------------------------- the run

async function main() {
  const agentPath = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url))
  const child = spawn(process.execPath, [agentPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: repoRoot
  })

  const stderrChunks = []
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString()))
  child.stderr.on('error', () => {})
  child.on('error', (err) => {
    failures += 1
    console.log(`FAIL  spawn mock agent — ${err?.message ?? err}`)
  })

  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
  let client
  const conn = new ClientSideConnection((agent) => {
    client = new RecordingClient(agent)
    return client
  }, stream)

  /** Wait for the child to exit; returns `{ code, signal }`. */
  async function waitForExit(ms) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { code: child.exitCode, signal: child.signalCode }
    }
    const exit = await withTimeout(
      new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      ms
    )
    if (exit) return exit
    child.kill('SIGKILL')
    return { code: child.exitCode, signal: child.signalCode }
  }

  let session = null
  let init = null
  let childExit = null
  const watchdog = setTimeout(() => {
    console.log(`\nFAIL  selftest timed out after ${WATCHDOG_MS}ms`)
    child.kill('SIGKILL')
    process.exit(1)
  }, WATCHDOG_MS)
  watchdog.unref?.()

  try {
    // 1 ---------------------------------------------------------------- initialize
    await step('initialize', async () => {
      init = await conn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        clientInfo: { name: 'mir-selftest', title: 'MIR ACP selftest', version: '0.0.0' }
      })
      ok(
        'initialize returns PROTOCOL_VERSION',
        init?.protocolVersion === PROTOCOL_VERSION,
        `got ${init?.protocolVersion}`
      )
      ok('initialize returns agentCapabilities', Boolean(init?.agentCapabilities))
      ok(
        'initialize advertises loadSession + session list/resume',
        init?.agentCapabilities?.loadSession === true &&
          Boolean(init?.agentCapabilities?.sessionCapabilities?.list) &&
          Boolean(init?.agentCapabilities?.sessionCapabilities?.resume)
      )
      ok(
        'initialize advertises promptCapabilities',
        typeof init?.agentCapabilities?.promptCapabilities?.embeddedContext === 'boolean'
      )
      ok(
        'initialize returns one auth method',
        Array.isArray(init?.authMethods) && init.authMethods.length === 1,
        JSON.stringify(init?.authMethods)
      )
      if (init?.authMethods?.length) {
        const auth = await conn.authenticate({ methodId: init.authMethods[0].id })
        ok('authenticate("mock-login") resolves', auth !== undefined)
      }
    })

    // 2 ---------------------------------------------------------------- newSession
    await step('newSession', async () => {
      session = await conn.newSession({ cwd: repoRoot, mcpServers: [] })
      ok(
        'newSession returns a sessionId',
        typeof session?.sessionId === 'string' && session.sessionId.length > 0,
        JSON.stringify(session?.sessionId)
      )
      ok(
        'newSession returns modes (ask/code)',
        session?.modes?.currentModeId === 'ask' &&
          Array.isArray(session?.modes?.availableModes) &&
          session.modes.availableModes.length === 2,
        JSON.stringify(session?.modes)
      )
      ok(
        'newSession returns 2 configOptions',
        Array.isArray(session?.configOptions) && session.configOptions.length === 2,
        JSON.stringify(session?.configOptions?.map((option) => option.id))
      )
      ok(
        'configOptions carry model + thought_level select values',
        session?.configOptions?.find((option) => option.id === 'model')?.currentValue === 'mock-fast' &&
          session?.configOptions?.find((option) => option.id === 'thought_level')?.currentValue === 'medium'
      )
      const kinds = updateKinds(client.updates.map((entry) => entry.update))
      // The agent defers this notification past the `session/new` response on
      // purpose (clients map updates by sessionId), so wait for it to land.
      await waitFor(
        () =>
          client.updates.some(
            (entry) =>
              entry.update.sessionUpdate === 'session_info_update' &&
              typeof entry.update.title === 'string'
          ),
        2_000
      )
      ok(
        'newSession sends session_info_update with a title',
        client.updates.some(
          (entry) =>
            entry.update.sessionUpdate === 'session_info_update' && typeof entry.update.title === 'string'
        ),
        `saw: ${[...kinds.keys()].join(', ') || 'no updates'}`
      )
    })

    // 3 -------------------------------------------------------------------- prompt
    await step('prompt hello', async () => {
      const before = client.updates.length
      const response = await conn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello there' }]
      })
      const updates = client.updates.slice(before).map((entry) => entry.update)
      ok('prompt("hello") returns end_turn', response?.stopReason === 'end_turn', response?.stopReason)

      const kinds = updateKinds(updates)
      const required = [
        'agent_thought_chunk',
        'available_commands_update',
        'tool_call',
        'tool_call_update',
        'plan',
        'agent_message_chunk',
        'usage_update'
      ]
      for (const kind of required) {
        ok(`prompt streams ${kind}`, kinds.has(kind), `saw: ${[...kinds.keys()].join(', ')}`)
      }

      const toolCall = updates.find((update) => update.sessionUpdate === 'tool_call')
      ok(
        'tool_call carries id/title/locations',
        Boolean(toolCall?.toolCallId) &&
          typeof toolCall?.title === 'string' &&
          Array.isArray(toolCall?.locations) &&
          toolCall.locations.length > 0,
        JSON.stringify(toolCall)
      )
      const plan = updates.find((update) => update.sessionUpdate === 'plan')
      ok('plan carries 3 entries with statuses', plan?.entries?.length === 3, JSON.stringify(plan?.entries))
      const usage = updates.find((update) => update.sessionUpdate === 'usage_update')
      ok(
        'usage_update carries used=1234 size=200000',
        usage?.used === 1234 && usage?.size === 200000,
        JSON.stringify(usage)
      )
      const messageChunks = kinds.get('agent_message_chunk') ?? 0
      ok('markdown answer streams in >=10 chunks', messageChunks >= 10, `${messageChunks} chunks`)
      const text = agentText(updates)
      ok(
        'markdown answer contains a fence, a link and a heading',
        text.includes('```') && text.includes('https://agentclientprotocol.com') && text.includes('# Mock answer')
      )
    })

    // 4 ---------------------------------------------------------------- permission
    await step('permission flow', async () => {
      const before = client.updates.length
      const requestsBefore = client.permissionRequests.length
      const response = await conn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'please ask for permission to write a file' }]
      })
      ok(
        'prompt("…permission…") triggers one requestPermission',
        client.permissionRequests.length === requestsBefore + 1,
        `${client.permissionRequests.length - requestsBefore} requests`
      )
      const request = client.permissionRequests.at(-1)
      ok(
        'requestPermission offers allow/reject options',
        Array.isArray(request?.options) &&
          request.options.some((option) => option.kind === 'allow_once') &&
          request.options.some((option) => option.kind === 'allow_always') &&
          request.options.some((option) => option.kind === 'reject_once'),
        JSON.stringify(request?.options?.map((option) => option.kind))
      )
      ok(
        'requestPermission targets a toolCall',
        typeof request?.toolCall?.toolCallId === 'string' && typeof request?.toolCall?.title === 'string'
      )
      ok('permission turn still ends with end_turn', response?.stopReason === 'end_turn', response?.stopReason)
      const text = agentText(client.updates.slice(before).map((entry) => entry.update))
      ok('agent reports the outcome as selected:allow', text.includes('selected:allow'), JSON.stringify(text))
    })

    // 5 -------------------------------------------------------------------- cancel
    await step('cancel', async () => {
      const promptStartedAt = Date.now()
      const pending = conn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'go slow so I can press stop' }]
      })
      // Avoid an unhandled rejection if the turn blows up while we wait.
      pending.catch(() => {})

      await sleep(300)
      await conn.cancel({ sessionId: session.sessionId })

      const response = await withTimeout(pending, 3000)
      const elapsed = Date.now() - promptStartedAt
      ok('cancel resolves the in-flight prompt', response !== undefined, 'still pending after 3s')
      ok('cancelled prompt returns stopReason=cancelled', response?.stopReason === 'cancelled', response?.stopReason)
      ok('cancel takes effect within ~3s', elapsed < 3000, `${elapsed}ms`)
    })

    // 6 ---------------------------------------------------------- list/load session
    await step('listSessions + loadSession', async () => {
      const list = await conn.listSessions({ cwd: repoRoot })
      ok(
        'listSessions returns >=1 session',
        Array.isArray(list?.sessions) && list.sessions.length >= 1,
        `${list?.sessions?.length} sessions`
      )
      ok(
        'listSessions includes titled and untitled sessions',
        list.sessions.some((entry) => typeof entry.title === 'string' && entry.title.length > 0) &&
          list.sessions.some((entry) => entry.title === null || entry.title === undefined)
      )
      ok('listSessions reports nextCursor=null', list?.nextCursor === null, JSON.stringify(list?.nextCursor))

      const target = list.sessions[0]
      const before = client.updates.length
      const loaded = await conn.loadSession({
        sessionId: target.sessionId,
        cwd: target.cwd,
        mcpServers: []
      })
      const replayedUpdates = client.updates.slice(before).map((entry) => entry.update)
      const replayed = new Set(replayedUpdates.map((update) => update.sessionUpdate))
      ok(
        'loadSession replays user_message_chunk',
        replayed.has('user_message_chunk'),
        [...replayed].join(', ')
      )
      ok(
        'loadSession replays agent_message_chunk',
        replayed.has('agent_message_chunk'),
        [...replayed].join(', ')
      )
      const replayedAgentText = agentText(replayedUpdates)
      ok(
        'loadSession preserves long (>800 chars) replayed agent message without truncation',
        replayedAgentText.length > 1200 && replayedAgentText.includes('L'.repeat(1200)),
        `length=${replayedAgentText.length}`
      )
      ok('loadSession replays a tool_call', replayed.has('tool_call'), [...replayed].join(', '))
      ok(
        'loadSession returns modes + configOptions',
        (loaded?.modes?.availableModes?.length ?? 0) > 0 &&
          Array.isArray(loaded?.configOptions) &&
          loaded.configOptions.length === 2
      )
    })

    // 6.5 --------------------------------------------------------- max_tokens stopReason
    await step('max_tokens stopReason', async () => {
      const before = client.updates.length
      const response = await conn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'trigger max_tokens truncation' }]
      })
      ok(
        'prompt("…max_tokens…") returns stopReason=max_tokens',
        response?.stopReason === 'max_tokens',
        response?.stopReason
      )
      const text = agentText(client.updates.slice(before).map((entry) => entry.update))
      ok('max_tokens turn still streams partial agent text', text.includes('Partial answer'), JSON.stringify(text))
    })

    // 7 ------------------------------------------------------- session config/modes
    await step('setSessionConfigOption + setSessionMode', async () => {
      const updated = await conn.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: 'model',
        value: 'mock-deep'
      })
      const model = updated?.configOptions?.find((option) => option.id === 'model')
      ok(
        'setSessionConfigOption returns model.currentValue=mock-deep',
        model?.currentValue === 'mock-deep',
        JSON.stringify(model)
      )
      ok(
        'setSessionConfigOption keeps the other options intact',
        updated?.configOptions?.length === 2 &&
          updated.configOptions.find((option) => option.id === 'thought_level')?.currentValue === 'medium'
      )
      const mode = await conn.setSessionMode({ sessionId: session.sessionId, modeId: 'code' })
      ok('setSessionMode resolves', mode !== undefined && mode !== null, JSON.stringify(mode))
    })

    // 8 --------------------------------------------------------- title normalization
    await step('normalizeGeneratedTitle rejects dirty JSON and extracts valid title', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'mir-title-gen-test-'))
      try {
        const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')
        const out = join(workDir, 'titleGenerator.mjs')
        execFileSync(
          esbuild,
          [
            join(repoRoot, 'src/main/acp/titleGenerator.ts'),
            '--bundle',
            '--format=esm',
            '--platform=node',
            '--target=node20',
            `--outfile=${out}`,
            '--log-level=warning'
          ],
          { stdio: 'pipe' }
        )
        const {
          normalizeGeneratedTitle,
          isCorruptedJsonTitle,
          isLowQualityGeneratedTitle,
          cleanTextForTitlePrompt
        } = await import(pathToFileURL(out).href)

        const extracted = normalizeGeneratedTitle('{"isNewTopic":true,"title":"排查日志"}')
        ok(
          'normalizeGeneratedTitle extracts title from JSON object',
          extracted === '排查日志',
          `got=${JSON.stringify(extracted)}`
        )

        const rejected = normalizeGeneratedTitle('{"isNewTopic":false}')
        ok(
          'normalizeGeneratedTitle rejects JSON without title field',
          rejected === '',
          `got=${JSON.stringify(rejected)}`
        )

        const fencedExtracted = normalizeGeneratedTitle('```json\n{"isNewTopic":true,"title":"优化侧栏拖拽"}\n```')
        ok(
          'normalizeGeneratedTitle extracts title from markdown json code fence',
          fencedExtracted === '优化侧栏拖拽',
          `got=${JSON.stringify(fencedExtracted)}`
        )

        const fencedRejected = normalizeGeneratedTitle('```json\n{"isNewTopic":false}\n```')
        ok(
          'normalizeGeneratedTitle rejects markdown json code fence without title',
          fencedRejected === '',
          `got=${JSON.stringify(fencedRejected)}`
        )

        const truncatedRejected = normalizeGeneratedTitle('{"isNewTopic":tr')
        ok(
          'normalizeGeneratedTitle rejects truncated JSON fragment',
          truncatedRejected === '',
          `got=${JSON.stringify(truncatedRejected)}`
        )

        ok(
          'normalizeGeneratedTitle rejects conversational / meta-comment replies',
          normalizeGeneratedTitle('您发送的内容看起来像是一段被截断的文本') === '' &&
            normalizeGeneratedTitle('已了解您当前的 MIR 版本信息') === '' &&
            normalizeGeneratedTitle('好的，我明白了') === '' &&
            normalizeGeneratedTitle('Sure, I understand your request') === '' &&
            normalizeGeneratedTitle('这是一个非常长且明显是一整段完整句子而不是简短会话主题标题的回复内容说明') === '' &&
            normalizeGeneratedTitle('已完成排查。下一步需要继续验证。') === ''
        )

        ok(
          'normalizeGeneratedTitle keeps valid short Chinese/English titles',
          normalizeGeneratedTitle('查询 MIR 当前版本号') === '查询 MIR 当前版本号' &&
            normalizeGeneratedTitle('修复主会话标题生成逻辑') === '修复主会话标题生成逻辑' &&
            normalizeGeneratedTitle('标题：「Fix ACP Title」') === 'Fix ACP Title'
        )

        ok(
          'isCorruptedJsonTitle and isLowQualityGeneratedTitle flag polluted titles',
          isCorruptedJsonTitle('{"isNewTopic":tr') === true &&
            isCorruptedJsonTitle('{"isNewTopic":fa') === true &&
            isCorruptedJsonTitle('排查登录异常') === false &&
            isLowQualityGeneratedTitle('{"isNewTopic":tr') === true &&
            isLowQualityGeneratedTitle('您发送的内容看起来像是一段被截断') === true &&
            isLowQualityGeneratedTitle('已了解您当前的 MIR 版本信息') === true &&
            isLowQualityGeneratedTitle('查询 MIR 当前版本号') === false
        )

        const longPrompt =
          '<system-reminder>ignore me</system-reminder> 请帮我排查一下 /Users/alice/projects/mir/src/main/acp/titleGenerator.ts 中首轮对话自动生成会话标题时总是把超过四十个字的提问提前截断成残句导致模型误判输入不完整并回复对话废话的问题，同时把 Worker 会话改成直接沿用任务目标命名，不需要额外调用轻量模型总结。'
        const cleaned = cleanTextForTitlePrompt(longPrompt, 300)
        ok(
          'cleanTextForTitlePrompt preserves 100+ chars without 40-char truncation ellipsis',
          Array.from(cleaned).length >= 100 &&
            !cleaned.endsWith('…') &&
            !cleaned.includes('system-reminder') &&
            !cleaned.includes('/Users/alice/'),
          `len=${Array.from(cleaned).length} cleaned=${JSON.stringify(cleaned)}`
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })

    // 8.5 ------------------------------------------------------ assistant-main has no title
    await step('assistant-main never stores or inherits a title while branch/worker keep titles', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'mir-main-title-test-'))
      try {
        const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')
        const mockStorePath = join(workDir, 'mockStore.mjs')
        const patchedHistorySrc = join(workDir, 'history-src.ts')
        const out = join(workDir, 'history.mjs')
        const assistantWs = join(homedir(), '.mir', 'assistant-workspace')

        writeFileSync(
          mockStorePath,
          `
const data = new Map();
export function __setRawStore(key, value) { data.set(key, value); }
export function __getRawStore(key) { return data.get(key); }
export function getStore() {
  return {
    get: (key) => data.get(key),
    set: (key, value) => { data.set(key, value); }
  };
}
`
        )

        const historyRaw = readFileSync(join(repoRoot, 'src/main/acp/history.ts'), 'utf8')
        writeFileSync(
          patchedHistorySrc,
          historyRaw
            .replace("from '../store'", `from ${JSON.stringify(mockStorePath)}`)
            .replace("from '../../shared/acp'", `from ${JSON.stringify(join(repoRoot, 'src/shared/acp'))}`)
        )

        execFileSync(
          esbuild,
          [
            patchedHistorySrc,
            '--bundle',
            '--format=esm',
            '--platform=node',
            '--target=node20',
            `--external:${mockStorePath}`,
            `--outfile=${out}`,
            '--log-level=warning'
          ],
          { stdio: 'pipe' }
        )

        const mockStore = await import(pathToFileURL(mockStorePath).href)
        mockStore.__setRawStore('acp-history', [
          {
            agentId: 'mir-harness',
            sessionId: 'legacy-main-1',
            cwd: assistantWs,
            role: 'assistant-main',
            title: '历史遗留主会话标题',
            titleCustomized: true,
            firstPrompt: '帮我查一下今天的日志',
            createdAt: 1000,
            lastActiveAt: 2000
          },
          {
            agentId: 'mir-harness',
            sessionId: 'legacy-branch-1',
            cwd: '/tmp/project-a',
            role: 'assistant-branch',
            title: '分支会话标题',
            titleCustomized: true,
            createdAt: 1000,
            lastActiveAt: 1500
          },
          {
            agentId: 'claude-code',
            sessionId: 'legacy-worker-1',
            cwd: '/tmp/project-b',
            role: 'worker',
            title: '普通项目会话标题',
            createdAt: 1000,
            lastActiveAt: 1200
          }
        ])

        const history = await import(pathToFileURL(out).href)
        const initial = history.listHistory()
        const legacyMain = initial.find((e) => e.sessionId === 'legacy-main-1')
        const legacyBranch = initial.find((e) => e.sessionId === 'legacy-branch-1')
        const legacyWorker = initial.find((e) => e.sessionId === 'legacy-worker-1')

        ok(
          'normalizeEntry strips legacy title and titleCustomized from assistant-main',
          legacyMain && legacyMain.title === undefined && legacyMain.titleCustomized === undefined,
          JSON.stringify(legacyMain)
        )
        ok(
          'normalizeEntry preserves title on assistant-branch and worker',
          legacyBranch?.title === '分支会话标题' &&
            legacyBranch?.titleCustomized === true &&
            legacyWorker?.title === '普通项目会话标题',
          JSON.stringify({ legacyBranch, legacyWorker })
        )

        const upsertedMain = history.upsertHistory({
          agentId: 'mir-harness',
          sessionId: 'main-new-1',
          cwd: assistantWs,
          role: 'assistant-main',
          title: '不应被写入的标题',
          titleCustomized: true,
          createdAt: 3000,
          lastActiveAt: 3000
        })
        ok(
          'upsertHistory refuses to store title/titleCustomized for assistant-main',
          upsertedMain.title === undefined && upsertedMain.titleCustomized === undefined,
          JSON.stringify(upsertedMain)
        )

        const patchedMain = history.patchHistory('mir-harness', 'main-new-1', {
          title: '补丁标题',
          titleCustomized: true,
          firstPrompt: '主会话第一条消息'
        })
        ok(
          'patchHistory strips title/titleCustomized for assistant-main while keeping firstPrompt',
          patchedMain?.title === undefined &&
            patchedMain?.titleCustomized === undefined &&
            patchedMain?.firstPrompt === '主会话第一条消息',
          JSON.stringify(patchedMain)
        )

        const reconciled = history.reconcile('mir-harness', [
          {
            sessionId: 'main-new-1',
            cwd: assistantWs,
            title: '远端同步的主会话标题',
            updatedAt: 4000
          },
          {
            sessionId: 'remote-main-2',
            cwd: assistantWs,
            title: '新建远端主会话标题',
            updatedAt: 4100
          },
          {
            sessionId: 'remote-branch-2',
            cwd: '/tmp/project-c',
            title: '远端分支会话标题',
            updatedAt: 4200
          }
        ])
        const recMainExisting = reconciled.find((e) => e.sessionId === 'main-new-1')
        const recMainNew = reconciled.find((e) => e.sessionId === 'remote-main-2')
        const recBranchNew = reconciled.find((e) => e.sessionId === 'remote-branch-2')
        ok(
          'reconcile never sets title on assistant-main (existing or new)',
          recMainExisting?.title === undefined && recMainNew?.title === undefined,
          JSON.stringify({ recMainExisting, recMainNew })
        )
        ok(
          'reconcile still sets title on assistant-branch',
          recBranchNew?.role === 'assistant-branch' && recBranchNew?.title === '远端分支会话标题',
          JSON.stringify(recBranchNew)
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })

    // 8.6 ------------------------------------------------------ session load perf helpers
    await step('commandPath non-blocking getShellPath + chatStore hasNonEmptyChatSnapshot', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'mir-perf-helpers-test-'))
      try {
        const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')
        const cmdOut = join(workDir, 'commandPath.mjs')
        execFileSync(
          esbuild,
          [
            join(repoRoot, 'src/shared/commandPath.ts'),
            '--bundle',
            '--format=esm',
            '--platform=node',
            '--target=node20',
            `--outfile=${cmdOut}`,
            '--log-level=warning'
          ],
          { stdio: 'pipe' }
        )

        const cmdMod = await import(pathToFileURL(cmdOut).href)
        const t0 = Date.now()
        const syncPath = cmdMod.getShellPath()
        const syncElapsed = Date.now() - t0
        ok(
          'getShellPath() returns immediately without blocking main thread (<150ms)',
          syncElapsed < 150 && (process.platform === 'win32' || (typeof syncPath === 'string' && syncPath.length > 0)),
          `elapsed=${syncElapsed}ms, len=${syncPath?.length ?? 0}`
        )
        ok(
          'warmupShellPath() is exported and resolves cleanly',
          typeof cmdMod.warmupShellPath === 'function',
          typeof cmdMod.warmupShellPath
        )
        await withTimeout(cmdMod.warmupShellPath(), 4000)

        // chatStore.hasNonEmptyChatSnapshot
        const mockElectronPath = join(workDir, 'mockElectron.mjs')
        const patchedChatStoreSrc = join(workDir, 'chatStore-src.ts')
        const chatOut = join(workDir, 'chatStore.mjs')
        writeFileSync(
          mockElectronPath,
          `export const app = { getPath: () => ${JSON.stringify(workDir)} };\n`
        )
        const chatStoreRaw = readFileSync(join(repoRoot, 'src/main/acp/chatStore.ts'), 'utf8')
        writeFileSync(
          patchedChatStoreSrc,
          chatStoreRaw
            .replace("from 'electron'", `from ${JSON.stringify(mockElectronPath)}`)
            .replace("from '../../shared/acp'", `from ${JSON.stringify(join(repoRoot, 'src/shared/acp'))}`)
            .replace(
              "from '../../shared/chatCompleteness'",
              `from ${JSON.stringify(join(repoRoot, 'src/shared/chatCompleteness'))}`
            )
        )
        execFileSync(
          esbuild,
          [
            patchedChatStoreSrc,
            '--bundle',
            '--format=esm',
            '--platform=node',
            '--target=node20',
            `--external:${mockElectronPath}`,
            `--outfile=${chatOut}`,
            '--log-level=warning'
          ],
          { stdio: 'pipe' }
        )
        const chatStore = await import(pathToFileURL(chatOut).href)
        ok(
          'hasNonEmptyChatSnapshot returns false when snapshot missing',
          (await chatStore.hasNonEmptyChatSnapshot('missing-session')) === false
        )
        chatStore.saveChatItems({
          sessionId: 'empty-session',
          agentId: 'mir-harness',
          agentName: 'MIR',
          items: []
        })
        ok(
          'hasNonEmptyChatSnapshot returns false for empty items array',
          (await chatStore.hasNonEmptyChatSnapshot('empty-session')) === false
        )
        chatStore.saveChatItems({
          sessionId: 'nonempty-session',
          agentId: 'mir-harness',
          agentName: 'MIR',
          items: [{ id: '1', kind: 'user', text: 'hi', at: 1 }]
        })
        ok(
          'hasNonEmptyChatSnapshot returns true for non-empty snapshot',
          (await chatStore.hasNonEmptyChatSnapshot('nonempty-session')) === true
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })

    // 8.7 ------------------------------------------------------ fast resume fallback & loading monitor throttle
    await step('sessionManager fast-resume path, fallback to loadSession, and loading monitor throttle', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'mir-load-fastpath-test-'))
      try {
        const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')
        const out = join(workDir, 'mcp.mjs')
        execFileSync(
          esbuild,
          [
            join(repoRoot, 'src/agent/mcp.ts'),
            '--bundle',
            '--format=esm',
            '--platform=node',
            '--target=node20',
            `--outfile=${out}`,
            '--log-level=warning'
          ],
          { stdio: 'pipe' }
        )
        const { SessionMcpRegistry } = await import(pathToFileURL(out).href)

        // 构造一个带延迟的假 stdio MCP server：server-slow 延迟 250ms，server-fast 延迟 10ms，
        // server-bad 立刻退出报错；验证并发启动（总耗时显著小于串行 250+250）且注册顺序严格按配置顺序 [slow, fast]。
        const mockMcpScript = join(workDir, 'mock-mcp.mjs')
        writeFileSync(
          mockMcpScript,
          `
import readline from 'node:readline';
const delayMs = Number(process.argv[2] || '0');
const toolName = process.argv[3] || 'ping';
const failMode = process.argv[4] === 'fail';
if (failMode) {
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: toolName, version: '0.0.1' } } }) + '\\n');
    }, delayMs);
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: toolName, description: 'mock tool', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  }
});
`
        )

        const registry = new SessionMcpRegistry()
        const tStart = Date.now()
        await registry.init(
          [
            { name: 'slowA', command: process.execPath, args: [mockMcpScript, '250', 'tool_a'], env: [] },
            { name: 'badB', command: process.execPath, args: [mockMcpScript, '0', 'tool_b', 'fail'], env: [] },
            { name: 'slowC', command: process.execPath, args: [mockMcpScript, '250', 'tool_c'], env: [] },
            { name: 'fastD', command: process.execPath, args: [mockMcpScript, '10', 'tool_d'], env: [] }
          ],
          workDir
        )
        const elapsedMs = Date.now() - tStart
        const specNames = registry.getSpecs().map((s) => s.name)
        registry.dispose()

        ok(
          'SessionMcpRegistry.init connects servers concurrently (two 250ms servers finish in <480ms)',
          elapsedMs < 480,
          `elapsed=${elapsedMs}ms`
        )
        ok(
          'SessionMcpRegistry.init preserves original config order despite completion order and isolates failures',
          JSON.stringify(specNames) === JSON.stringify(['mcp__slowA__tool_a', 'mcp__slowC__tool_c', 'mcp__fastD__tool_d']),
          JSON.stringify(specNames)
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })

    // 9 --------------------------------------------------------- clean shutdown path
    child.stdin.end()
    childExit = await waitForExit(2000)
    ok(
      'mock agent exits 0 when stdin closes',
      childExit?.code === 0,
      `code=${childExit?.code} signal=${childExit?.signal}`
    )
  } catch (err) {
    failures += 1
    failureLabels.push('unexpected error')
    console.log(`FAIL  unexpected error: ${err?.stack ?? err}`)
  } finally {
    clearTimeout(watchdog)
    if (!childExit && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }

  // -------------------------------------------------------------- final report

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2)

  if (failures > 0) {
    const stderr = stderrChunks.join('').trim()
    if (stderr) {
      console.log('\n--- mock agent stderr ---')
      console.log(stderr)
      console.log('--- end mock agent stderr ---')
    }
  }

  console.log('')
  if (failures === 0) {
    console.log(`ALL PASS — ${passes} checks in ${elapsed}s`)
  } else {
    console.log(`FAILED — ${passes} passed, ${failures} failed in ${elapsed}s`)
    console.log(`Failed checks: ${failureLabels.join('; ')}`)
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('selftest crashed:', err)
  process.exit(1)
})
