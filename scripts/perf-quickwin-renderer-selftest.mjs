#!/usr/bin/env node
/**
 * perf-quickwin-renderer:selftest — 「性能快赢·渲染侧」4 项改动的回归自测。
 *
 * 覆盖：
 *   F1 AcpChatTab 100ms 心跳 → 全局单例 500ms 心跳 + LiveStepDuration 小组件（源码守卫 + composable 行为）
 *   F2 消息保存写放大：toRaw 取代 JSON 深拷贝（序列化等价 + 结构化克隆安全）、400ms→2000ms 去抖、
 *      流式期间不落盘 + prompt-end 兜底 flush
 *   F3 历史消息尾部窗口：preloadLocalSnapshot 只载入尾部 500 条、loadEarlierHistory 向前翻页、
 *      落盘带 preserveHeadCount 由主进程拼回旧文件头部（不截断历史）
 *   F7 CenterPane 去掉对 webPages 数组的 deep watch，改为 id:url:title 特征串浅比较
 *
 * 全部在纯 Node 里跑，不启动 Electron：
 *   - 渲染进程 store 用 Vite SSR 加载；
 *   - 主进程 chatStore 用 esbuild 打包（electron 依赖打桩）后动态 import。
 *
 * 运行：node scripts/perf-quickwin-renderer-selftest.mjs
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, reactive, toRaw } from 'vue'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
let totalChecks = 0

function check(name, ok, detail = '') {
  totalChecks += 1
  if (ok) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ F1 ---- */

/** 把改造前内联的 formatDuration 原样抄一遍，用于比对格式完全一致 */
function legacyFormatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

async function testLiveClock(load) {
  console.log('\n[F1] useLiveClock 全局心跳 + formatDuration')
  const { formatDuration } = await load('/src/renderer/src/utils/duration.ts')
  const samples = [0, 1, 7.4, 500, 999, 1000, 1234, 59999, 60000]
  check(
    'formatDuration 与改造前内联实现逐样本一致',
    samples.every((ms) => formatDuration(ms) === legacyFormatDuration(ms)),
    JSON.stringify(samples.map((ms) => [formatDuration(ms), legacyFormatDuration(ms)]))
  )

  const { useLiveNow, liveClockListenerCount, isLiveClockRunning } = await load(
    '/src/renderer/src/composables/useLiveClock.ts'
  )
  const active = reactive({ on: true })
  const scope = effectScope()
  const liveNow = scope.run(() => useLiveNow(() => active.on))
  const first = liveNow.value
  check(
    'active=true 时订阅成功（1 个订阅者 + 定时器在跑）',
    liveClockListenerCount() === 1 && isLiveClockRunning() === true,
    `count=${liveClockListenerCount()} running=${isLiveClockRunning()}`
  )
  await sleep(700)
  check('心跳能推进 liveNow（500ms 一跳）', liveNow.value > first, `${first} -> ${liveNow.value}`)

  active.on = false
  await sleep(20)
  check(
    'active=false 后立即退订并停表（无泄漏）',
    liveClockListenerCount() === 0 && isLiveClockRunning() === false,
    `count=${liveClockListenerCount()} running=${isLiveClockRunning()}`
  )
  const frozen = liveNow.value
  await sleep(700)
  check('退订后 liveNow 不再变化', liveNow.value === frozen)

  active.on = true
  await sleep(20)
  check('重新 active 后恢复订阅', liveClockListenerCount() === 1)
  scope.stop()
  await sleep(20)
  check(
    '作用域销毁（≈组件卸载）后自动退订',
    liveClockListenerCount() === 0 && isLiveClockRunning() === false,
    `count=${liveClockListenerCount()} running=${isLiveClockRunning()}`
  )
}

function testAcpChatTabSourceGuards() {
  console.log('\n[F1] AcpChatTab.vue 源码守卫')
  const src = readFileSync(join(ROOT, 'src/renderer/src/components/center/AcpChatTab.vue'), 'utf8')
  check('不再有 100ms setInterval 心跳', !/setInterval\([\s\S]{0,120}?,\s*100\s*\)/.test(src))
  check(
    '父组件不再持有 liveNow 响应式值 / 不读 liveNow.value',
    !/const\s+liveNow\b/.test(src) && !/liveNow\.value/.test(src)
  )
  check('模板使用 LiveStepDuration 小组件', (src.match(/<LiveStepDuration/g) || []).length >= 3)
  check(
    'stepRenderRows 按 block 对象缓存（WeakMap + locale 失效）',
    /WeakMap<object, StepRenderRow\[\]>/.test(src) && /watch\(locale,/.test(src)
  )
  check(
    '耗时显示仍走 LiveStepDuration 的 active/startedAt/baseMs 口径',
    /:active="block\.active"[\s\S]{0,80}:started-at="block\.startedAt"[\s\S]{0,80}:base-ms="block\.durationMs"/.test(
      src
    )
  )
  check('showsBlockDuration 为纯函数（不读当前时间）', /function showsBlockDuration\(/.test(src))
}

/* ------------------------------------------------------------------ F7 ---- */

function testCenterPaneSourceGuards() {
  console.log('\n[F7] CenterPane.vue 源码守卫')
  const src = readFileSync(join(ROOT, 'src/renderer/src/components/center/CenterPane.vue'), 'utf8')
  check('webPages 不再 deep watch（代码里已无 deep: true 选项）', !/[,{]\s*deep:\s*true/.test(src))
  check(
    '改为监听 id/url/title 特征串',
    /const webPagesSignature = computed\(/.test(src) && /watch\(webPagesSignature,/.test(src)
  )
  check('回调体仍然读 webPageStore.webPages', /const pages = webPageStore\.webPages/.test(src))
}

/* ------------------------------------------------------------------ F2/F3 - */

function makeStoreState(sessionId, overrides = {}) {
  const ts = Date.now() - 5000
  return {
    session: {
      sessionId,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      cwd: '/tmp/project',
      title: 'test',
      createdAt: ts,
      updatedAt: ts,
      status: 'active',
      supportsLoad: true,
      supportsResume: true
    },
    items: [
      { kind: 'user', id: 'u1', at: ts, text: 'hello' },
      {
        kind: 'tool',
        id: 't1',
        at: ts + 100,
        toolCall: {
          toolCallId: 'c1',
          title: 'grep',
          kind: 'search',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'tool-out' } }]
        },
        durationMs: 120
      },
      { kind: 'agent', id: 'a1', at: ts + 500, text: 'world', streaming: false, endedAt: ts + 900 }
    ],
    historyHeadCount: 0,
    pendingPermissions: [],
    promptInFlight: false,
    queuedInputs: 0,
    queuedItems: [],
    loading: false,
    metrics: {
      turns: 0,
      totalDurationMs: 0,
      totalModelDurationMs: 0,
      totalToolDurationMs: 0,
      totalToolCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0
    },
    ...overrides
  }
}

async function testSavePath(load) {
  console.log('\n[F2] 消息落盘：去抖 2s + 流式不落盘 + prompt-end flush + 序列化等价')
  const saves = []
  const windowCalls = []
  let windowPayload = null

  globalThis.window = {
    electronAPI: {
      acpSaveChatItems: async (payload) => {
        saves.push({ ...payload, at: Date.now() })
      },
      acpLoadChatItems: async () => null,
      acpLoadChatItemsWindow: async (sessionId, options) => {
        windowCalls.push({ sessionId, options })
        return typeof windowPayload === 'function' ? windowPayload(sessionId, options) : windowPayload
      },
      acpSubmitInput: async () => ({ inputId: 'mock', disposition: 'started' }),
      onAcpEvent: () => () => {},
      onAcpAgentMonitor: () => () => {}
    }
  }

  const { useAcpStore } = await load('/src/renderer/src/stores/acp.ts')
  setActivePinia(createPinia())
  const store = useAcpStore()

  // ---- 2.1 非流式：去抖从 400ms 拉到 2000ms
  const s1 = 'test-save-debounce'
  store.sessions[s1] = makeStoreState(s1)
  store.handleEvent({
    type: 'session-update',
    sessionId: s1,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '!' } }
  })
  await sleep(600)
  check('去抖已大于旧的 400ms（600ms 内未落盘）', saves.length === 0, `saves=${saves.length}`)
  await sleep(1900)
  check('2s 去抖到点后落盘一次', saves.length === 1, `saves=${saves.length}`)

  // ---- 2.2 序列化等价：新载荷与旧 JSON 深拷贝结果逐字节一致，且能过结构化克隆
  const payload = saves[0]
  const legacy = JSON.parse(JSON.stringify(store.sessions[s1].items))
  check('载荷 items 与改造前 JSON 深拷贝结果 JSON 等价', JSON.stringify(payload.items) === JSON.stringify(legacy))
  let cloneOk = false
  let cloneJson = ''
  try {
    cloneJson = JSON.stringify(structuredClone(payload.items))
    cloneOk = true
  } catch (e) {
    cloneJson = String(e)
  }
  check('载荷 items 可被结构化克隆（IPC 安全，无 Vue 代理残留）', cloneOk, cloneJson)
  check(
    '载荷仍带 agentId/agentName/cwd 等元信息',
    payload.agentId === 'mir-harness' && payload.agentName === 'MIR Harness' && payload.cwd === '/tmp/project'
  )

  check('只有 toRaw 不够：mergeToolCall 式“摊平后赋回”会残留嵌套代理（复现用例）', nestedProxyLeakReproduced(store, s1))

  // 关键回归：即使原始对象图里残留嵌套代理，发给 IPC 的载荷依然必须是纯对象
  saves.length = 0
  store.sessions[s1].items[1].toolCall = { ...store.sessions[s1].items[1].toolCall }
  store.handleEvent({
    type: 'session-update',
    sessionId: s1,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '?' } }
  })
  await sleep(2300)
  const leaked = saves[0]
  check(
    '残留嵌套代理时载荷仍可结构化克隆（不会 DataCloneError）',
    Boolean(leaked) && structuredCloneOk(leaked.items),
    leaked ? 'clone ok' : 'no save'
  )
  check(
    '解包后的载荷与旧 JSON 深拷贝结果仍逐字节一致',
    Boolean(leaked) &&
      JSON.stringify(leaked.items) === JSON.stringify(JSON.parse(JSON.stringify(store.sessions[s1].items))),
    leaked ? JSON.stringify(leaked.items).slice(0, 120) : 'no save'
  )

  // ---- 2.3 流式输出期间不落盘
  saves.length = 0
  const s2 = 'test-save-streaming'
  store.sessions[s2] = makeStoreState(s2, { promptInFlight: true, currentTurnStartedAt: Date.now() })
  for (let i = 0; i < 5; i += 1) {
    store.handleEvent({
      type: 'session-update',
      sessionId: s2,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `c${i}` } }
    })
  }
  await sleep(700)
  check('流式期间（promptInFlight）不落盘', saves.length === 0, `saves=${saves.length}`)

  // ---- 2.4 prompt-end 一定触发一次保存（兜底，不丢本轮）
  store.handleEvent({ type: 'prompt-end', sessionId: s2, stopReason: 'end_turn' })
  await sleep(120)
  check('prompt-end 立刻兜底落盘一次', saves.length === 1, `saves=${saves.length}`)
  if (saves[0]) {
    const streamedText = saves[0].items.filter((i) => i.kind === 'agent').map((i) => i.text).join('')
    check('落盘内容包含本轮流式输出', streamedText.includes('c0') && streamedText.includes('c4'), streamedText)
  }

  // ---- 2.5 B2 回归：非 dirty、但挂着 pending debounce 定时器 → flush 必须落盘（不能只 clearTimeout）
  saves.length = 0
  const s5 = 'test-flush-pending-timer'
  store.sessions[s5] = makeStoreState(s5)
  store.handleEvent({
    type: 'session-update',
    sessionId: s5,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pending' } }
  })
  await sleep(60)
  check('去抖 pending 期间尚未落盘', saves.length === 0, `saves=${saves.length}`)
  store.dispose() // 内部会走 flushPendingSaves() → flushPendingSavesFor()
  await sleep(60)
  check(
    '非 dirty 但挂着 pending 定时器时，flush 也会把这份改动落盘（不因 clearTimeout 而丢）',
    saves.length === 1,
    `saves=${saves.length}`
  )
  await sleep(2200)
  check(
    'flush 之后原 debounce 定时器已被清掉（不会重复落盘）',
    saves.length === 1,
    `saves=${saves.length}`
  )

  return { store, load, saves, windowCalls, setWindowPayload: (v) => (windowPayload = v) }
}

/** 复现 mergeToolCall 那类写法导致的嵌套代理残留，并验证 toRaw 一层解包不够 */
function nestedProxyLeakReproduced(store, sessionId) {
  const state = store.sessions[sessionId]
  state.items[1].toolCall = { ...state.items[1].toolCall }
  const rawItem = toRaw(toRaw(state).items[1])
  let rawCloneOk = true
  try {
    structuredClone(toRaw(state.items))
  } catch {
    rawCloneOk = false
  }
  return !rawCloneOk && Array.isArray(rawItem.toolCall?.content)
}

function structuredCloneOk(value) {
  try {
    structuredClone(value)
    return true
  } catch {
    return false
  }
}

async function testHistoryWindow(load, store, setWindowPayload) {
  console.log('\n[F3] 历史快照尾部窗口 + 按需翻页 + 落盘保留头部')

  // 造一份 1200 条的“磁盘快照”
  const all = []
  for (let i = 0; i < 1200; i += 1) {
    all.push({
      kind: i % 2 === 0 ? 'user' : 'agent',
      id: `h${i}`,
      at: 1000 + i,
      text: `msg-${i}`
    })
  }
  let windowOptions = null
  setWindowPayload((_sessionId, options) => {
    windowOptions = options
    const total = all.length
    let from
    let to
    if (typeof options?.tail === 'number') {
      from = Math.max(0, total - options.tail)
      to = total
    } else {
      from = Math.max(0, Math.min(options?.from ?? 0, total))
      to = Math.max(from, Math.min(options?.to ?? total, total))
    }
    return {
      sessionId: 'x',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      updatedAt: Date.now(),
      items: all.slice(from, to),
      total,
      from,
      completeness: { messageCount: total, toolCount: 0, totalChars: total * 8 }
    }
  })

  const s3 = 'test-history-window'
  const okPreload = await store.preloadLocalSnapshot(s3, { agentId: 'mir-harness', agentName: 'MIR Harness' })
  const state = store.sessions[s3]
  check('preloadLocalSnapshot 成功', okPreload === true)
  check('只载入尾部 500 条（不再全量 1200 条进内存）', state.items.length === 500, `len=${state.items.length}`)
  check('historyHeadCount = 700（更早历史的偏移量）', state.historyHeadCount === 700, `head=${state.historyHeadCount}`)
  check('首屏第一条是尾部窗口的起点 h700', state.items[0].id === 'h700', state.items[0]?.id)
  check('preload 走的是 tail 窗口 API', windowOptions?.tail === 500, JSON.stringify(windowOptions))

  // 向前翻页
  const added = await store.loadEarlierHistory(s3)
  check('loadEarlierHistory 向前加载一页', added === 500 && state.items.length === 1000, `added=${added} len=${state.items.length}`)
  check('翻页后 historyHeadCount 收敛到 200', state.historyHeadCount === 200, `head=${state.historyHeadCount}`)
  check('新加载的更早消息在头部且顺序正确', state.items[0].id === 'h200' && state.items[500].id === 'h700')

  // 落盘必须带 preserveHeadCount，交给主进程拼回头部
  const savesBefore = []
  const origSave = globalThis.window.electronAPI.acpSaveChatItems
  globalThis.window.electronAPI.acpSaveChatItems = async (payload) => {
    savesBefore.push(payload)
  }
  store.sessions[s3].promptInFlight = false
  store.handleEvent({
    type: 'session-update',
    sessionId: s3,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' } }
  })
  await sleep(2300)
  globalThis.window.electronAPI.acpSaveChatItems = origSave
  check('窗口态会话落盘一次', savesBefore.length === 1, `saves=${savesBefore.length}`)
  check(
    '落盘载荷带 preserveHeadCount=200（主进程据此保留更早历史）',
    savesBefore[0]?.preserveHeadCount === 200,
    String(savesBefore[0]?.preserveHeadCount)
  )
  // 正常（未裁剪）会话不应带该字段
  const s4 = 'test-no-head'
  store.sessions[s4] = makeStoreState(s4)
  const normalPayloads = []
  globalThis.window.electronAPI.acpSaveChatItems = async (payload) => normalPayloads.push(payload)
  store.handleEvent({
    type: 'session-update',
    sessionId: s4,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'z' } }
  })
  await sleep(2300)
  globalThis.window.electronAPI.acpSaveChatItems = origSave
  check(
    'historyHeadCount=0 时不带 preserveHeadCount（与旧行为一致）',
    normalPayloads.length === 1 && !('preserveHeadCount' in normalPayloads[0]),
    JSON.stringify(Object.keys(normalPayloads[0] || {}))
  )
}

/**
 * S1 不变量：`shouldPreferLocalSnapshot` 的本地度量必须是**整份**快照的度量。
 *
 * 若改成用内存里的尾部窗口度量（measureChatCompleteness(probe.tail)），
 * 「整份 3000 条、窗口 500 条、回放 800 条」这种场景会被误判成「回放更完整」，
 * 于是用回放覆盖 items 并把 historyHeadCount 归零 → 下次落盘就把头部历史截断。
 * 这里用「源码守卫 + 动态断言」双保险，任一口径被改小都会 FAIL。
 */
async function testCompletenessScopeGuard(store, setWindowPayload) {
  console.log('\n[F3] 完整性比对口径守卫（整份快照 vs 尾部窗口）')

  const src = readFileSync(join(ROOT, 'src/renderer/src/stores/acp.ts'), 'utf8')
  // 只取**调用点**（排除函数声明本身：声明跨多行且不含 localProbe.completeness）
  const callSites = (src.match(/(?<!function )shouldPreferLocalSnapshot\([^)]*\)/g) || []).filter(
    (call) => !call.includes('\n')
  )
  check(
    '所有 shouldPreferLocalSnapshot 调用点都传整份快照度量（localProbe.completeness）',
    callSites.length >= 3 && callSites.every((call) => call.includes('localProbe.completeness')),
    callSites.join(' | ')
  )
  check(
    '不存在「用尾部窗口度量当完整度」的写法',
    !/measureChatCompleteness\(\s*\w+\.tail\s*\)/.test(src) &&
      !/completeness:\s*measureChatCompleteness\(/.test(src) &&
      !/probeFromStateItems/.test(src)
  )

  const total = 3000
  const all = Array.from({ length: total }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'agent',
    id: `c${i}`,
    at: 10_000 + i,
    text: `local-${i}`
  }))
  setWindowPayload((_sessionId, options) => {
    const from = Math.max(0, total - (typeof options?.tail === 'number' ? options.tail : total))
    return {
      sessionId: 'x',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      updatedAt: Date.now(),
      items: all.slice(from, total),
      total,
      from,
      // 主进程按**整份**快照算好的度量
      completeness: { messageCount: total, toolCount: 0, totalChars: total * 8 }
    }
  })

  const sid = 'test-completeness-scope'
  await store.preloadLocalSnapshot(sid, { agentId: 'mir-harness', agentName: 'MIR Harness' })
  const state = store.sessions[sid]
  check(
    '预加载后只持有 500 条尾部窗口 + historyHeadCount=2500',
    state.items.length === 500 && state.historyHeadCount === 2500,
    `len=${state.items.length} head=${state.historyHeadCount}`
  )

  // 模拟 session/load 回放：进入 replaying + 缓冲，写入 800 条（比窗口多、比整份少）
  store.handleEvent({ type: 'session-created', session: { ...state.session, status: 'loading' } })
  for (let i = 0; i < 800; i += 1) {
    store.handleEvent({
      type: 'session-update',
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: `r${i}`,
        content: { type: 'text', text: 'm' }
      }
    })
  }
  // 回放结束 → 触发 reconcileBufferedReplayWithLocal
  store.handleEvent({ type: 'session-updated', sessionId: sid, patch: { status: 'active' } })
  await sleep(80)

  check(
    '整份 3000 条 vs 回放 800 条：保留本地尾部窗口（未被 800 条回放替换）',
    state.items.length === 500 && state.items[0]?.id === 'c2500',
    `len=${state.items.length} first=${state.items[0]?.id}`
  )
  check(
    'historyHeadCount 仍为 2500（不会归零 → 下次落盘不截断头部）',
    state.historyHeadCount === 2500,
    `head=${state.historyHeadCount}`
  )

  // S3：读不到快照（探针为 null）且内存里还挂着未知磁盘头部时，宁可不替换，
  // 也不能用窗口度量/回放去覆盖一份确定还有更早历史的本地记录。
  const sid2 = 'test-unverifiable-head'
  store.sessions[sid2] = makeStoreState(sid2, { historyHeadCount: 700 })
  store.sessions[sid2].items = all.slice(0, 500)
  setWindowPayload(() => {
    throw new Error('simulated snapshot read failure')
  })
  store.handleEvent({
    type: 'session-created',
    session: { ...store.sessions[sid2].session, status: 'loading' }
  })
  for (let i = 0; i < 800; i += 1) {
    store.handleEvent({
      type: 'session-update',
      sessionId: sid2,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: `q${i}`,
        content: { type: 'text', text: 'm' }
      }
    })
  }
  store.handleEvent({ type: 'session-updated', sessionId: sid2, patch: { status: 'active' } })
  await sleep(80)
  check(
    '快照读不到但 historyHeadCount>0：不回退窗口度量、不被回放覆盖（保留窗口 + 头部偏移）',
    store.sessions[sid2].items.length === 500 && store.sessions[sid2].historyHeadCount === 700,
    `len=${store.sessions[sid2].items.length} head=${store.sessions[sid2].historyHeadCount}`
  )
}

async function testMainChatStore() {
  console.log('\n[F3] 主进程 chatStore：窗口读取 + preserveHeadCount 拼回头部')
  const workDir = mkdtempSync(join(tmpdir(), 'mir-perf-quickwin-'))
  try {
    const esbuild = join(ROOT, 'node_modules', '.bin', 'esbuild')
    const mockElectronPath = join(workDir, 'mockElectron.mjs')
    const out = join(workDir, 'chatStore.mjs')
    writeFileSync(mockElectronPath, `export const app = { getPath: () => ${JSON.stringify(workDir)} };\n`)
    // 直接把被测源文件交给 esbuild，用 --alias:electron 指向 stub。
    // （旧做法是用字符串 .replace() 重写 chatStore 里的 3 个 import —— 那对「新增相对 import」零容忍：
    //  一旦 chatStore 里多了一个相对 import，esbuild 就 Could not resolve 让整条 step FAIL。）
    execFileSync(
      esbuild,
      [
        join(ROOT, 'src/main/acp/chatStore.ts'),
        '--bundle',
        '--format=esm',
        '--platform=node',
        '--target=node20',
        `--alias:electron=${mockElectronPath}`,
        `--outfile=${out}`,
        '--log-level=warning'
      ],
      { stdio: 'pipe' }
    )
    const chatStore = await import(pathToFileURL(out).href)

    const items = Array.from({ length: 10 }, (_, i) => ({
      kind: i % 2 === 0 ? 'user' : 'agent',
      id: `i${i}`,
      at: i,
      text: `t${i}`
    }))
    chatStore.saveChatItems({ sessionId: 'main-store', agentId: 'a', agentName: 'A', items })

    // 存储格式：`.jsonl`（首行定宽 meta + 一行一条 item），不再产生旧格式 `.json`
    const chatFilesDir = join(workDir, 'acp-chats')
    const chatFiles = readdirSync(chatFilesDir)
    check(
      '落盘文件是 main-store.jsonl（且没有旧格式 main-store.json）',
      chatFiles.includes('main-store.jsonl') && !chatFiles.includes('main-store.json'),
      chatFiles.join(',')
    )
    const jsonlLines = readFileSync(join(chatFilesDir, 'main-store.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
    check('10 条 item → 11 行（1 行定宽 meta + 10 行 item）', jsonlLines.length === 11, `lines=${jsonlLines.length}`)

    const win = chatStore.loadChatItemsWindow('main-store', { tail: 4 })
    check('loadChatItemsWindow tail 窗口正确', win?.total === 10 && win.from === 6 && win.items.length === 4)
    check('窗口首条为 i6', win?.items[0]?.id === 'i6', win?.items?.[0]?.id)
    check(
      'completeness 基于整份快照（不是窗口）',
      win?.completeness?.messageCount === 10 && win.completeness.totalChars === 10 * 2,
      JSON.stringify(win?.completeness)
    )

    const range = chatStore.loadChatItemsWindow('main-store', { from: 2, to: 6 })
    check('区间读取正确', range?.items.map((i) => i.id).join(',') === 'i2,i3,i4,i5', range?.items.map((i) => i.id).join(','))

    // 渲染进程只持有尾部窗口时落盘：必须把头部拼回去
    const windowItems = win.items.map((i) => (i.id === 'i9' ? { ...i, text: 't9-new' } : i))
    chatStore.saveChatItems({
      sessionId: 'main-store',
      agentId: 'a',
      agentName: 'A',
      items: windowItems,
      preserveHeadCount: win.from
    })
    const mergedLines = readFileSync(join(chatFilesDir, 'main-store.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
    check(
      'preserveHeadCount 落盘后文件行数仍为 11（头部未被重复追加）',
      mergedLines.length === 11,
      `lines=${mergedLines.length}`
    )
    const merged = chatStore.loadChatItems('main-store')
    check(
      'preserveHeadCount 落盘后历史未被截断（10 条全在）',
      merged?.items.length === 10,
      `len=${merged?.items.length}`
    )
    check(
      '头部条目原样保留、尾部窗口更新生效',
      merged?.items[0]?.id === 'i0' && merged?.items[9]?.text === 't9-new' && merged?.items[9]?.id === 'i9'
    )

    // 不带 preserveHeadCount 时保持旧行为（整份覆盖）
    chatStore.saveChatItems({ sessionId: 'main-store', agentId: 'a', agentName: 'A', items: windowItems })
    const overwritten = chatStore.loadChatItems('main-store')
    check('不传 preserveHeadCount 时保持旧的整份覆盖行为', overwritten?.items.length === 4)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/* ------------------------------------------------------------------ main -- */

async function main() {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: {
      alias: {
        '@': join(ROOT, 'src/renderer/src'),
        '@shared': join(ROOT, 'src/shared')
      }
    },
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false }
  })
  const load = (id) => server.ssrLoadModule(id)

  try {
    console.log('perf-quickwin-renderer:selftest')
    await testLiveClock(load)
    testAcpChatTabSourceGuards()
    testCenterPaneSourceGuards()
    const ctx = await testSavePath(load)
    await testHistoryWindow(load, ctx.store, ctx.setWindowPayload)
    await testCompletenessScopeGuard(ctx.store, ctx.setWindowPayload)
    await testMainChatStore()
  } finally {
    await server.close()
  }

  console.log('')
  if (failures.length > 0) {
    console.error(`失败 ${failures.length} / ${totalChecks} 项断言:\n- ${failures.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`全部通过！(${totalChecks} 项断言)`)
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
