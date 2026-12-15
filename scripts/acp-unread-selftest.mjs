#!/usr/bin/env node
/**
 * acp-unread:selftest — 左栏「会话未读数字角标」回归自测。
 *
 * 五层，全部在纯 Node 里跑，不启动 Electron：
 *   1. 纯函数层（esbuild 打包 src/shared/acpUnread.ts）：
 *      - unreadTurnFromEvent：只认 `prompt-end`；`session-update`（agent_message_chunk
 *        就是它的载荷）必须返回 null —— 「按 chunk 计未读」会让这条变红；
 *      - shouldCountUnreadTurn 的判定优先级：hasRemoteInput 强制计 → silent 不计 →
 *        error 计 → stopReason='cancelled' 不计 → assistant-wake 后台噪声不计；
 *      - applyUnreadBump：一轮记 1、封顶、**新 cwd 为空时回退上一条记录的 cwd（N1）**；
 *      - pruneUnreadState / normalizeCwdKey / totalUnreadForCwd / unreadBadgeLabel；
 *      - shouldClearUnreadOnSessionRemoved（N8：只有 'closed' 才清）。
 *   2. 主进程层（esbuild 打包 src/main/acp/unread.ts + electron-store stub）：
 *      - 去抖落盘（N4）：bump 后 store 还没写 → flushUnread 才写，且幂等；
 *      - 解析器失联后 cwd 不被抹成 ''（N1 的主进程级复现）；
 *      - 会话已移除时迟到的 prompt-end 不新建记录（N7 竞态）；
 *      - markRead / markAllRead(cwd) / markAllRead() / forgetUnreadSession / pruneUnread；
 *      - 换一份 bundle 重新加载后未读仍在（重启不丢）。
 *   3. history 链路（行为级）：`history.upsertHistory()` → `history.save()` → `pruneUnread`
 *      真的裁掉了历史里已经不存在的会话未读（不是 grep 源码）。
 *   4. 渲染器 store 层（esbuild 打包 stores/acpUnread.ts + pinia）：
 *      - N5 乐观清零失败后 focus 能重发（pendingAck）；
 *      - N6 totalForMirai 只算 assistant-main / assistant-branch；
 *      - totalForCwd 按 cwd 聚合、labelOf 复用 unreadBadgeLabel。
 *   5. 源码结构守卫：事件桥只消费 prompt-end、广播 / IPC / 左栏 UI / 清零触发点齐全。
 *
 * 运行：node scripts/acp-unread-selftest.mjs（或 npm run acp-unread:selftest）
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import Module, { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 渲染器 store 的 bundle 里 vue / pinia 是 external，需要能从仓库的 node_modules 解析
process.env.NODE_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'node_modules')
Module._initPaths?.()

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-acp-unread-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name} -> ${err?.message || err}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name} -> ${err?.message || err}`)
  }
}

/** 打包仓库内的相对入口（src/...） */
function bundle(entry, outFile, extraArgs = []) {
  execFileSync(
    esbuild,
    [
      join(root, entry),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`,
      ...extraArgs
    ],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

/** 打包一个临时入口（入口文件由调用方写好，用绝对路径 import 仓库内的模块，用于测跨模块链路） */
function bundleEntry(entryFile, outFile, extraArgs = []) {
  execFileSync(
    esbuild,
    [entryFile, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, ...extraArgs],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

/* --------------------------- electron-store stub --------------------------- */
// 通过 globalThis 共享：stub 会被 esbuild 分别内联进各个 bundle，模块级变量会变成多份。
// get/set 都做 JSON 往返，模拟真实落盘（同时验证「重启后从盘里读回来」）。
const storeStub = join(work, 'electron-store.stub.cjs')
writeFileSync(
  storeStub,
  `const data = (globalThis.__MIR_UNREAD_STORE__ ??= new Map())\n` +
    `const writes = (globalThis.__MIR_UNREAD_WRITES__ ??= [])\n` +
    `class Store {\n` +
    `  get(k) { const v = data.get(k); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }\n` +
    `  set(k, v) { writes.push(k); data.set(k, JSON.parse(JSON.stringify(v))) }\n` +
    `}\n` +
    `Store.__data = data\n` +
    `Store.__writes = writes\n` +
    `module.exports = Store\n`
)
// stub 的 globalThis 容器在 selftest 里就先建好（stub 被 bundle 加载时是同一份）
globalThis.__MIR_UNREAD_STORE__ ??= new Map()
globalThis.__MIR_UNREAD_WRITES__ ??= []
const storeAliases = [`--alias:electron-store=${storeStub}`]
const mainUnreadOut = (name) => join(work, name)

/* --------------------------- 假 window（渲染器 store 用） --------------------------- */
function makeWindow(api) {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn()
    },
    electronAPI: api
  }
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0))

try {
  /* ========================= 1. 纯函数层 ========================= */
  const pure = bundle('src/shared/acpUnread.ts', join(work, 'acpUnread.cjs'))
  const {
    applyUnreadBump,
    normalizeCwdKey,
    pruneUnreadState,
    shouldClearUnreadOnSessionRemoved,
    shouldCountUnreadTurn,
    totalUnread,
    totalUnreadForCwd,
    unreadBadgeLabel,
    unreadTurnFromEvent,
    UNREAD_BADGE_MAX,
    UNREAD_COUNT_MAX
  } = pure

  check('unreadTurnFromEvent: prompt-end 才计入，session-update 一律 null（防「按 chunk 计未读」）', () => {
    const turn = unreadTurnFromEvent({
      type: 'prompt-end',
      sessionId: 's1',
      source: 'user',
      silent: false,
      stopReason: 'end_turn',
      hasRemoteInput: true
    })
    assert.deepEqual(turn, {
      sessionId: 's1',
      source: 'user',
      silent: false,
      stopReason: 'end_turn',
      hasRemoteInput: true
    })

    // agent_message_chunk 就是 session-update 的载荷：每个 chunk 来一条，绝不能计未读
    assert.equal(
      unreadTurnFromEvent({
        type: 'session-update',
        sessionId: 's1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
      }),
      null
    )
    assert.equal(unreadTurnFromEvent({ type: 'session-removed', sessionId: 's1' }), null)
    assert.equal(unreadTurnFromEvent({ type: 'prompt-start', sessionId: 's1' }), null)
    assert.equal(unreadTurnFromEvent({ type: 'prompt-end', sessionId: '' }), null)
    assert.equal(unreadTurnFromEvent(null), null)
    assert.equal(unreadTurnFromEvent(undefined), null)
    // hasRemoteInput 只有显式 true 才带上（不能把 undefined / false 写成字段）
    assert.equal('hasRemoteInput' in unreadTurnFromEvent({ type: 'prompt-end', sessionId: 's1' }), false)
  })

  check('shouldCountUnreadTurn: silent 轮次不计（防「silent 也计」）', () => {
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', silent: true }), false)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', silent: false }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1' }), true)
    assert.equal(shouldCountUnreadTurn(null), false)
    assert.equal(shouldCountUnreadTurn({ sessionId: '' }), false)
  })

  check('shouldCountUnreadTurn: hasRemoteInput 强制计（最高优先级，压过 silent / cancelled）', () => {
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', hasRemoteInput: true, silent: true }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', hasRemoteInput: true, stopReason: 'cancelled' }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', hasRemoteInput: true, source: 'assistant-wake', wakeKind: 'ui_resume' }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', hasRemoteInput: false, silent: true }), false)
  })

  check('shouldCountUnreadTurn: stopReason=cancelled 不计，但 error 优先于 cancelled', () => {
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', stopReason: 'cancelled' }), false)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', stopReason: 'cancelled', silent: true }), false)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', stopReason: 'end_turn' }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', stopReason: 'max_tokens' }), true)
    // 取消动作本身以 error 收尾的路径不该被静音
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', stopReason: 'cancelled', error: 'boom' }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', error: 'boom' }), true)
  })

  check('shouldCountUnreadTurn: R8 自动唤醒噪声不计，但 watchdog_alert / 用户可见唤醒仍计', () => {
    // 纯后台管道唤醒：不计
    for (const wakeKind of ['startup_recovery', 'ui_resume', 'queue_wake']) {
      assert.equal(
        shouldCountUnreadTurn({ sessionId: 's1', source: 'assistant-wake', wakeKind }),
        false,
        `${wakeKind} 应视为后台噪声`
      )
    }
    // watchdog_alert 是 outboxBatch 的 URGENT_WAKE_KINDS，turnFilter 也不会静音它 → 必须计（N2）
    for (const wakeKind of ['watchdog_alert', 'worker_idle', 'permission_request', 'worker_error', 'schedule_trigger', 'ingress_event']) {
      assert.equal(
        shouldCountUnreadTurn({ sessionId: 's1', source: 'assistant-wake', wakeKind }),
        true,
        `${wakeKind} 应计入未读`
      )
    }
    // 自动唤醒失败必须让用户看见
    assert.equal(
      shouldCountUnreadTurn({
        sessionId: 's1',
        source: 'assistant-wake',
        wakeKind: 'startup_recovery',
        error: 'boom'
      }),
      true
    )
    // 非 assistant-wake 来源不受噪声规则影响
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', source: 'user', wakeKind: 'ui_resume' }), true)
    assert.equal(shouldCountUnreadTurn({ sessionId: 's1', source: 'worker-dispatch' }), true)
  })

  check('applyUnreadBump: 一轮记 1、封顶、保住 cwd/agentId/role、不动别的会话', () => {
    let state = {}
    state = applyUnreadBump(state, { sessionId: 'a' }, { cwd: '/repo/', agentId: 'mir-harness', role: 'worker' }, 1000)
    assert.equal(state.a.count, 1)
    assert.equal(state.a.cwd, '/repo')
    assert.equal(state.a.agentId, 'mir-harness')
    assert.equal(state.a.role, 'worker')
    assert.equal(state.a.lastTurnEndAt, 1000)

    // 第二轮：+1，时间刷新，元信息沿用上一轮（本轮没给 meta 也不丢 cwd）
    state = applyUnreadBump(state, { sessionId: 'a' }, {}, 2000)
    assert.equal(state.a.count, 2)
    assert.equal(state.a.cwd, '/repo')
    assert.equal(state.a.lastTurnEndAt, 2000)

    // N1：本轮 meta.cwd 是空串 / 空白时**不能**把上一条记录的 cwd 抹掉
    const blankCwd = applyUnreadBump(state, { sessionId: 'a' }, { cwd: '' }, 2500)
    assert.equal(blankCwd.a.cwd, '/repo')
    assert.equal(blankCwd.a.count, 3)
    const spaceCwd = applyUnreadBump(state, { sessionId: 'a' }, { cwd: '   ' }, 2600)
    assert.equal(spaceCwd.a.cwd, '/repo')

    // 另一个会话独立计数
    state = applyUnreadBump(state, { sessionId: 'b' }, { cwd: '/other' }, 3000)
    assert.equal(state.b.count, 1)
    assert.equal(state.a.count, 2)

    // silent：返回 null（调用方不落盘、不广播）
    assert.equal(applyUnreadBump(state, { sessionId: 'a', silent: true }, {}, 4000), null)
    // 用户手动取消：返回 null
    assert.equal(applyUnreadBump(state, { sessionId: 'a', stopReason: 'cancelled' }, {}, 4000), null)
    // 自动唤醒噪声同理
    assert.equal(
      applyUnreadBump(state, { sessionId: 'a', source: 'assistant-wake', wakeKind: 'startup_recovery' }, {}, 4000),
      null
    )

    // 封顶
    let capped = { a: { sessionId: 'a', count: UNREAD_COUNT_MAX, lastTurnEndAt: 1, cwd: '' } }
    capped = applyUnreadBump(capped, { sessionId: 'a' }, {}, 5)
    assert.equal(capped.a.count, UNREAD_COUNT_MAX)
  })

  check('pruneUnreadState: 只保留 validIds（防「不 prune」），无变化时返回 null', () => {
    const state = {
      a: { sessionId: 'a', count: 2, lastTurnEndAt: 1, cwd: '/x' },
      b: { sessionId: 'b', count: 1, lastTurnEndAt: 2, cwd: '/y' }
    }
    const pruned = pruneUnreadState(state, ['a'])
    assert.deepEqual(Object.keys(pruned), ['a'])
    assert.equal(pruned.a.count, 2)
    // 全被裁掉 → 空对象（不是 null）
    assert.deepEqual(pruneUnreadState(state, []), {})
    // 没有可裁的 → null（调用方据此跳过落盘/广播）
    assert.equal(pruneUnreadState(state, ['a', 'b']), null)
    assert.equal(pruneUnreadState({}, ['a']), null)
    // 传 Set 也行
    assert.deepEqual(Object.keys(pruneUnreadState(state, new Set(['b']))), ['b'])
  })

  check('shouldClearUnreadOnSessionRemoved: 只有真关闭（closed）才清未读（N8）', () => {
    assert.equal(shouldClearUnreadOnSessionRemoved('closed'), true)
    // 断开 Agent / load 失败：历史里的会话还在，未读必须保留
    assert.equal(shouldClearUnreadOnSessionRemoved('agent-disconnected'), false)
    assert.equal(shouldClearUnreadOnSessionRemoved('load-failed'), false)
    // 未知来源按「不清」处理：少清一次最多留角标，多清一次会默默吞通知
    assert.equal(shouldClearUnreadOnSessionRemoved(undefined), false)
    assert.equal(shouldClearUnreadOnSessionRemoved(null), false)
    assert.equal(shouldClearUnreadOnSessionRemoved(''), false)
  })

  check('normalizeCwdKey: 反斜杠 / 末尾斜杠 / 重复斜杠 归一', () => {
    assert.equal(normalizeCwdKey('C:\\repo\\app\\'), 'C:/repo/app')
    assert.equal(normalizeCwdKey('/repo/app/'), '/repo/app')
    assert.equal(normalizeCwdKey('/repo//app'), '/repo/app')
    assert.equal(normalizeCwdKey('  /repo/app  '), '/repo/app')
    assert.equal(normalizeCwdKey('/'), '/')
    assert.equal(normalizeCwdKey(''), '')
    assert.equal(normalizeCwdKey(null), '')
    assert.equal(normalizeCwdKey(undefined), '')
  })

  check('totalUnreadForCwd: 按 cwd 聚合（两侧归一），空 cwd 不匹配任何项目', () => {
    const entries = [
      { sessionId: 'a', count: 2, lastTurnEndAt: 1, cwd: '/repo/app' },
      { sessionId: 'b', count: 3, lastTurnEndAt: 2, cwd: '/repo/app' },
      { sessionId: 'c', count: 5, lastTurnEndAt: 3, cwd: 'C:\\repo\\win' },
      { sessionId: 'd', count: 7, lastTurnEndAt: 4, cwd: '' }
    ]
    assert.equal(totalUnreadForCwd(entries, '/repo/app/'), 5)
    assert.equal(totalUnreadForCwd(entries, '/repo/app'), 5)
    assert.equal(totalUnreadForCwd(entries, 'C:/repo/win/'), 5)
    assert.equal(totalUnreadForCwd(entries, '/repo'), 0)
    assert.equal(totalUnreadForCwd(entries, ''), 0)
    assert.equal(totalUnreadForCwd(entries, null), 0)
    // 全局汇总把空 cwd 的孤儿也算上（宁多勿漏）
    assert.equal(totalUnread(entries), 17)
  })

  check('unreadBadgeLabel: >99 截断成 99+，<=0 返回空串', () => {
    assert.equal(UNREAD_BADGE_MAX, 99)
    assert.equal(unreadBadgeLabel(0), '')
    assert.equal(unreadBadgeLabel(-3), '')
    assert.equal(unreadBadgeLabel(Number.NaN), '')
    assert.equal(unreadBadgeLabel(1), '1')
    assert.equal(unreadBadgeLabel(99), '99')
    assert.equal(unreadBadgeLabel(100), '99+')
    assert.equal(unreadBadgeLabel(4321), '99+')
    assert.equal(unreadBadgeLabel(3.9), '3')
  })

  /* ========================= 2. 主进程层 ========================= */
  const unreadModPath = 'src/main/acp/unread.ts'

  check('主进程：bumpUnread 即时进内存 / 广播，但**不立即落盘**；flushUnread 才写且幂等（N4）', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    globalThis.__MIR_UNREAD_WRITES__.length = 0
    const m = bundle(unreadModPath, mainUnreadOut('unreadA.cjs'), storeAliases)
    m.setUnreadMetaResolver((sessionId) =>
      sessionId === 'sess-main'
        ? { cwd: '/repo/app', agentId: 'mir-harness', role: 'assistant-main' }
        : undefined
    )
    const seen = []
    m.addUnreadListener((snapshot) => seen.push(snapshot))

    assert.equal(m.bumpUnread({ sessionId: 'sess-main', source: 'user' }), true)
    assert.equal(m.bumpUnread({ sessionId: 'sess-main', source: 'user' }), true)
    // 快照 / 广播即时（不等落盘）
    assert.equal(seen.length, 2)
    assert.equal(seen[seen.length - 1].total, 2)
    assert.equal(m.getUnreadSnapshot().entries[0].count, 2)
    // 去抖：此时还一次都没写盘（否则每个 prompt-end 都会全量重写 mir-state.json）
    assert.equal(globalThis.__MIR_UNREAD_WRITES__.length, 0, 'bump 不应立即落盘')

    // silent 不计，也不广播
    assert.equal(m.bumpUnread({ sessionId: 'sess-main', silent: true }), false)
    assert.equal(seen.length, 2)

    m.flushUnread()
    assert.deepEqual(globalThis.__MIR_UNREAD_WRITES__, ['acp-unread'])
    assert.ok(globalThis.__MIR_UNREAD_STORE__.get('acp-unread'))
    // 幂等：没有待写变更时再 flush 不产生额外写
    m.flushUnread()
    assert.equal(globalThis.__MIR_UNREAD_WRITES__.length, 1)
  })

  check('主进程：resolver 失联后 cwd 不被抹成空串（N1 复现），role/agentId 同样保住', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    const m = bundle(unreadModPath, mainUnreadOut('unreadN1.cjs'), storeAliases)
    m.setUnreadMetaResolver((sessionId) =>
      sessionId === 'sess-cwd'
        ? { cwd: '/repo/app', agentId: 'mir-harness', role: 'assistant-main' }
        : undefined
    )
    m.bumpUnread({ sessionId: 'sess-cwd' })
    assert.equal(m.getUnreadSnapshot().entries[0].cwd, '/repo/app')

    // 解析器失联（会话已移出内存 + 历史查不到）→ 第二次 bump 不能把 cwd 抹成 ''
    m.setUnreadMetaResolver(() => undefined)
    m.bumpUnread({ sessionId: 'sess-cwd' })
    const entry = m.getUnreadSnapshot().entries[0]
    assert.equal(entry.cwd, '/repo/app', 'cwd 不能被抹成空串')
    assert.equal(entry.count, 2)
    assert.equal(entry.agentId, 'mir-harness')
    assert.equal(entry.role, 'assistant-main')
    // 项目行聚合依然命中（这就是验收里「数字从项目行跑到 Mirai 行 / Dock」的复现点）
    assert.equal(totalUnreadForCwd(m.getUnreadSnapshot().entries, '/repo/app'), 2)
  })

  check('主进程：会话已移除时迟到的 prompt-end 不新建记录（N7 竞态）', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    const m = bundle(unreadModPath, mainUnreadOut('unreadRace.cjs'), storeAliases)
    m.setUnreadMetaResolver(() => ({ cwd: '/repo/app', agentId: 'mir-harness', role: 'worker' }))
    // sessionAlive=false（会话已不在内存）→ 不新建、也不累加
    assert.equal(m.bumpUnread({ sessionId: 'ghost' }, {}, { sessionAlive: false }), false)
    assert.equal(m.getUnreadSnapshot().entries.length, 0)
    // 已有记录的会话被关掉后再来迟到的 prompt-end：同样不再累加（判断在 bump 最前面）
    m.bumpUnread({ sessionId: 'ghost' })
    assert.equal(m.getUnreadSnapshot().entries[0].count, 1)
    assert.equal(m.bumpUnread({ sessionId: 'ghost' }, {}, { sessionAlive: false }), false)
    assert.equal(m.getUnreadSnapshot().entries[0].count, 1)
    // 不传 sessionAlive（未知）时按存活处理，不误杀后台会话
    assert.equal(m.bumpUnread({ sessionId: 'bg' }), true)
  })

  check('主进程：换一份 bundle 重新加载（模拟重启）后未读仍在（重启不丢）', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    const a = bundle(unreadModPath, mainUnreadOut('unreadR1.cjs'), storeAliases)
    a.setUnreadMetaResolver(() => ({ cwd: '/repo/app', agentId: 'mir-harness', role: 'assistant-main' }))
    a.bumpUnread({ sessionId: 'sess-main' })
    a.bumpUnread({ sessionId: 'sess-main' })
    a.flushUnread()

    const b = bundle(unreadModPath, mainUnreadOut('unreadR2.cjs'), storeAliases)
    const snapshot = b.getUnreadSnapshot()
    assert.equal(snapshot.entries.length, 1)
    assert.equal(snapshot.entries[0].sessionId, 'sess-main')
    assert.equal(snapshot.entries[0].count, 2)
    assert.equal(snapshot.entries[0].cwd, '/repo/app')
    assert.equal(snapshot.total, 2)
  })

  check('主进程：markRead / markAllRead(cwd) / markAllRead() / forget / prune', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    const m = bundle(unreadModPath, mainUnreadOut('unreadC.cjs'), storeAliases)
    m.setUnreadMetaResolver((sessionId) => {
      const map = {
        a1: { cwd: '/repo/app', agentId: 'mir-harness', role: 'worker' },
        a2: { cwd: '/repo/app/', agentId: 'mir-harness', role: 'assistant-branch' },
        b1: { cwd: '/repo/other', agentId: 'mir-harness', role: 'worker' }
      }
      return map[sessionId]
    })
    m.bumpUnread({ sessionId: 'a1' })
    m.bumpUnread({ sessionId: 'a1' })
    m.bumpUnread({ sessionId: 'a2' })
    m.bumpUnread({ sessionId: 'b1' })
    assert.equal(m.getUnreadSnapshot().total, 4)

    // markRead 单个
    assert.equal(m.markRead('a1'), true)
    assert.equal(m.markRead('a1'), false) // 再清一次是 no-op
    assert.equal(m.getUnreadSnapshot().total, 2)

    // markAllRead(cwd)：只清该项目下的（a2 的 cwd 带尾斜杠，也必须命中）
    assert.equal(m.markAllRead('/repo/app'), 1)
    assert.deepEqual(
      m.getUnreadSnapshot().entries.map((e) => e.sessionId),
      ['b1']
    )

    // forgetUnreadSession（session-removed，仅真关闭时调用）
    m.bumpUnread({ sessionId: 'a2' })
    assert.equal(m.forgetUnreadSession('a2'), true)
    assert.equal(m.forgetUnreadSession('a2'), false)
    assert.equal(m.getUnreadSnapshot().entries.some((e) => e.sessionId === 'a2'), false)

    // pruneUnread（history trim 后）：只留历史里还在的
    m.bumpUnread({ sessionId: 'a2' })
    assert.equal(m.pruneUnread(['b1']), 1)
    assert.equal(m.getUnreadSnapshot().entries.length, 1)
    assert.equal(m.pruneUnread(['b1']), 0)

    // markAllRead()：全清
    assert.equal(m.markAllRead(), 1)
    assert.equal(m.getUnreadSnapshot().total, 0)
    assert.equal(m.markAllRead(), 0)
  })

  check('主进程：脏数据（count<=0 / 非对象）读取时被丢弃', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    globalThis.__MIR_UNREAD_STORE__.set('acp-unread', {
      ok: { count: 3, lastTurnEndAt: 10, cwd: '/repo/app' },
      zero: { count: 0, lastTurnEndAt: 10, cwd: '/repo/app' },
      junk: 'not-an-object'
    })
    const m = bundle(unreadModPath, mainUnreadOut('unreadD.cjs'), storeAliases)
    const snapshot = m.getUnreadSnapshot()
    assert.deepEqual(
      snapshot.entries.map((e) => e.sessionId),
      ['ok']
    )
    assert.equal(snapshot.total, 3)
  })

  /* ================= 3. history.save() → pruneUnread（行为级） ================= */
  check('history 链路：history.save() 之后历史里已不存在的会话未读被真裁掉（行为级，非 grep）', () => {
    globalThis.__MIR_UNREAD_STORE__.clear()
    const entry = join(work, 'history-unread-entry.ts')
    writeFileSync(
      entry,
      `export * as history from ${JSON.stringify(join(root, 'src/main/acp/history.ts'))}\n` +
        `export * as unread from ${JSON.stringify(join(root, 'src/main/acp/unread.ts'))}\n`,
      'utf-8'
    )
    const bundleMod = bundleEntry(entry, join(work, 'history-unread.cjs'), storeAliases)
    const { history, unread } = bundleMod

    unread.setUnreadMetaResolver(() => ({ cwd: '/repo/a', agentId: 'mir-harness', role: 'worker' }))
    unread.bumpUnread({ sessionId: 's-keep' })
    unread.bumpUnread({ sessionId: 's-gone' })
    assert.equal(unread.getUnreadSnapshot().entries.length, 2)

    // 历史里只写 s-keep（s-gone 被 trim / 从未入库）→ save() 内部的 pruneUnread 应裁掉 s-gone
    history.upsertHistory({
      agentId: 'mir-harness',
      sessionId: 's-keep',
      cwd: '/repo/a',
      role: 'worker',
      createdAt: 1,
      lastActiveAt: 2
    })
    const after = unread.getUnreadSnapshot().entries.map((e) => e.sessionId)
    assert.deepEqual(after, ['s-keep'], `期望只剩 s-keep，实际 ${JSON.stringify(after)}`)

    // 反向验证：历史里存在的会话不会被误裁
    history.patchHistory('mir-harness', 's-keep', { lastActiveAt: 3 })
    assert.deepEqual(
      unread.getUnreadSnapshot().entries.map((e) => e.sessionId),
      ['s-keep']
    )
  })

  /* ================= 4. 渲染器 store 行为层 ================= */
  const storeBundle = join(work, 'acpUnreadStore.cjs')
  const { useAcpUnreadStore } = bundle('src/renderer/src/stores/acpUnread.ts', storeBundle, [
    '--alias:@shared=' + join(root, 'src/shared'),
    '--external:vue',
    '--external:pinia'
  ])
  const { createPinia, setActivePinia } = require('pinia')

  const entryOf = (sessionId, count, cwd, role) => ({
    sessionId,
    count,
    lastTurnEndAt: 1,
    cwd,
    ...(role ? { role } : {}),
    agentId: 'mir-harness'
  })
  const snapshotOf = (entries) => ({
    entries,
    total: entries.reduce((n, e) => n + e.count, 0),
    updatedAt: 1
  })

  await checkAsync('渲染器 store：totalForMirai 只算主会话 + 分支会话，worker 归项目行（N6）', async () => {
    setActivePinia(createPinia())
    const snap = snapshotOf([
      entryOf('m', 2, '/home/u/.mir/assistant-workspace', 'assistant-main'),
      entryOf('br', 1, '/home/u/.mir/workspaces/mir-1', 'assistant-branch'),
      entryOf('w', 5, '/repo/app', 'worker')
    ])
    globalThis.window = makeWindow({
      onAcpUnread: () => () => {},
      acpGetUnread: async () => snap,
      acpMarkRead: async () => snap,
      acpMarkAllRead: async () => snap
    })
    const store = useAcpUnreadStore()
    await store.init()
    assert.equal(store.total, 8)
    // N6：worker(5) 不进 Mirai 入口行
    assert.equal(store.totalForMirai(), 3)
    // worker 归它 cwd 对应的项目行
    assert.equal(store.totalForCwd('/repo/app/'), 5)
    assert.equal(store.totalForCwd('/home/u/.mir/assistant-workspace'), 2)
    // N9：角标文案只有一处实现
    assert.equal(store.labelOf(store.total), '8')
    assert.equal(store.labelOf(150), '99+')
    assert.equal(store.labelOf(0), '')
    store.dispose()
  })

  await checkAsync('渲染器 store：乐观清零失败后 focus 能重发（pendingAck，N5）', async () => {
    setActivePinia(createPinia())
    const snap = snapshotOf([entryOf('s1', 2, '/repo/app', 'worker')])
    const calls = []
    let failNext = true
    globalThis.window = makeWindow({
      onAcpUnread: () => () => {},
      acpGetUnread: async () => snap,
      acpMarkRead: async (sessionId) => {
        calls.push(sessionId)
        if (failNext) {
          failNext = false
          throw new Error('ipc failed')
        }
        return snapshotOf([])
      },
      acpMarkAllRead: async () => snapshotOf([])
    })
    const store = useAcpUnreadStore()
    await store.init()
    assert.equal(store.countOf('s1'), 2)

    // 第一次清零：IPC 失败 → 本地乐观清掉了，但主进程没受理
    await store.markRead('s1')
    assert.deepEqual(calls, ['s1'])
    assert.equal(store.countOf('s1'), 0)

    // 修复点：focus 时必须**强制重发**（修之前 counts 已被乐观删掉，重试会短路成 no-op）
    globalThis.window.emit('focus')
    await flushMicrotasks()
    assert.deepEqual(calls, ['s1', 's1'], 'focus 必须重发上一次没被确认的清零')

    // 主进程已确认后，pendingAck 清空：再 focus 不再重复发 IPC
    globalThis.window.emit('focus')
    await flushMicrotasks()
    assert.deepEqual(calls, ['s1', 's1'])
    store.dispose()
  })

  await checkAsync('渲染器 store：可读会话（setReadable）在 focus 时也会被清零', async () => {
    setActivePinia(createPinia())
    let current = snapshotOf([entryOf('s2', 1, '/repo/app', 'worker')])
    const cleared = []
    globalThis.window = makeWindow({
      onAcpUnread: () => () => {},
      acpGetUnread: async () => current,
      acpMarkRead: async (sessionId) => {
        cleared.push(sessionId)
        current = snapshotOf([])
        return current
      },
      acpMarkAllRead: async () => current
    })
    const store = useAcpUnreadStore()
    await store.init()
    store.setReadable('s2', true)
    await flushMicrotasks()
    assert.deepEqual(cleared, ['s2'])
    assert.equal(store.countOf('s2'), 0)
    store.dispose()
  })

  /* ========================= 5. 源码结构守卫 ========================= */
  const read = (rel) => readFileSync(join(root, rel), 'utf-8')
  /** 去掉注释后的源码：守卫只看真实代码，注释里提到某个字符串不算违规 */
  const stripComments = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

  check('守卫：主进程未读桥只消费 prompt-end / session-removed，且注册了广播与 3 个 IPC', () => {
    const index = read('src/main/acp/index.ts')
    assert.match(index, /addAcpEventListener\(handleAcpEventForUnread\)/, '必须用 addAcpEventListener 挂事件桥')
    assert.match(index, /unreadTurnFromEvent\(event\)/, '必须经 unreadTurnFromEvent 过滤事件类型')
    assert.match(index, /event\.type === 'session-removed'/)
    assert.match(index, /contents\.send\('acp:unread', snapshot\)/, '未读快照要广播给所有窗口')
    assert.match(index, /ipcMain\.handle\('acp:get-unread'/)
    assert.match(index, /ipcMain\.handle\('acp:mark-read'/)
    assert.match(index, /ipcMain\.handle\('acp:mark-all-read'/)
    // 未读桥里不得出现按 session-update 计数的分支
    const bridge = index.slice(index.indexOf('function handleAcpEventForUnread'), index.indexOf('function resolveUnreadMeta'))
    assert.equal(/session-update/.test(bridge), false, '未读桥里不能出现 session-update')
    assert.equal(
      /session-update/.test(stripComments(read('src/main/acp/unread.ts'))),
      false,
      'unread.ts 里不能出现 session-update（注释除外）'
    )
    assert.equal(
      /session-update/.test(stripComments(read('src/shared/acpUnread.ts')).replace(/event\.type !== 'prompt-end'/g, '')),
      false,
      'shared/acpUnread.ts 里不能按 session-update 计数'
    )
  })

  check('守卫：未读表持久化在 acp-unread 键 + 去抖落盘 + 退出前 flush（N4）', () => {
    const mod = read('src/main/acp/unread.ts')
    assert.match(mod, /const STORE_KEY = 'acp-unread'/)
    assert.match(mod, /getStore\(\)\.set\(STORE_KEY, cache\)/)
    assert.match(mod, /getStore\(\)\.get\(STORE_KEY\)/)
    assert.match(mod, /const SAVE_DEBOUNCE_MS = \d+/)
    assert.match(mod, /export function flushUnread\(\): void/)
    // bump 路径不能再同步全量写盘
    const bumpFn = mod.slice(mod.indexOf('export function bumpUnread'), mod.indexOf('/** 清零单个会话'))
    assert.equal(/getStore\(\)\.set/.test(bumpFn), false, 'bumpUnread 里不能直接全量写盘')
    // 退出前必须刷盘
    assert.match(read('src/main/acp/index.ts'), /flushUnread\(\)/, 'shutdownAcp 必须 flushUnread()')
  })

  check('守卫：session-removed 区分真关闭与 Agent 断连（N8）', () => {
    const sm = read('src/main/acp/sessionManager.ts')
    assert.match(sm, /type: 'session-removed', sessionId, reason: 'closed' \}\)/, 'closeSession 必须带 reason: closed')
    assert.match(sm, /reason: 'agent-disconnected' \}\)/, 'disconnectAgent 必须带 reason: agent-disconnected')
    assert.match(sm, /reason: 'load-failed' \}\)/, 'load/resume 失败回滚必须带 reason: load-failed')
    // 4 个 emit 点全都要带 reason
    const emits = sm.match(/type: 'session-removed'[^\n]*/g) ?? []
    assert.equal(emits.length, 4)
    for (const line of emits) assert.match(line, /reason: '/, `缺少 reason：${line}`)
    // 事件桥按 reason 决定要不要清未读
    assert.match(read('src/main/acp/index.ts'), /if \(shouldClearUnreadOnSessionRemoved\(event\.reason\)\) forgetUnreadSession/)
  })

  check('守卫：shared/acpUnread.ts 不 import node:path / electron（渲染进程也要用）', () => {
    const shared = read('src/shared/acpUnread.ts')
    assert.equal(/from 'node:path'|from "node:path"/.test(shared), false)
    assert.equal(/from 'electron'/.test(shared), false)
  })

  check('守卫：左栏项目行按 cwd 聚合未读并复用 .item-unread 红 pill，99+ 只有一处实现（N9）', () => {
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    assert.match(pane, /if \(item\.type === 'project'\) \{[\s\S]*?acpUnreadStore\.totalForCwd\(p\.path\)/)
    // 模板顺序：tab 数 → 行尾动作组 → 未读角标（角标是行内最后一个元素）。
    // 角标必须留在最末：它的右缘 = 行右内边距，全左栏才天然同列（不需要任何固定预留）。
    const unreadIdx = pane.indexOf('class="item-unread"')
    const tabCountIdx = pane.indexOf('class="item-tab-count"')
    const actionsIdx = pane.indexOf('class="item-actions"')
    assert.ok(unreadIdx > 0 && tabCountIdx > 0, '未读 pill / tab 数都得渲染')
    assert.ok(tabCountIdx < actionsIdx, 'tab 数（「N 个标签」灰 pill）必须排在动作组左侧')
    assert.ok(actionsIdx < unreadIdx, '动作按钮必须紧邻未读角标左侧，角标是行内最后一个元素')
    // N9：LeftPane 不再自己写一套 99+ 规则
    assert.match(pane, /function unreadLabel\(item: OrderedItem\): string \{\s*return unreadBadgeLabel\(unreadOf\(item\)\)/)
    assert.equal(/n > 99 \? '99\+'/.test(pane), false, 'LeftPane 不能再有第二份 99+ 实现')
    assert.match(pane, /import \{ unreadBadgeLabel \} from '@shared\/acpUnread'/)
    assert.match(read('src/renderer/src/stores/acpUnread.ts'), /unreadBadgeLabel/)
  })

  check('守卫：Mirai 入口行有独立的红色未读 pill，且与蓝 pill 区分', () => {
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    assert.match(pane, /class="item-unread remote-unread"/)
    assert.match(pane, /miraiUnreadCount = computed\(\(\) => acpUnreadStore\.totalForMirai\(\)\)/)
    // 红色来自 .item-unread（--text-danger），不是既有蓝 pill 的 --accent
    const style = pane.slice(pane.indexOf('.item-unread {'))
    assert.match(style.slice(0, 400), /background: var\(--text-danger/)
    assert.match(pane, /\.remote-unread \{/)
    // 两枚角标必须长得一样：.remote-unread 不得再单独改尺寸（改过 15px / 8px，
    // 于是 Mirai 的角标比列表行的矮 1px，垂直中心也差了半个像素）
    const remoteBlock = ruleBlock(pane, '.remote-unread')
    for (const prop of ['height', 'min-width', 'padding', 'font-size']) {
      assert.equal(decl(remoteBlock, prop), null, `.remote-unread 不允许覆盖 ${prop}（会与列表行角标不同尺寸）`)
    }
  })

  /**
   * 取某个选择器的声明块。支持选择器组（`.a,\n.b { … }`）与前面的注释：
   * 先把 <template> 切掉、注释抹掉，再按「选择器{声明}」扫一遍。LeftPane 的样式块无嵌套。
   */
  function ruleBlock(css, selector) {
    const styleAt = css.lastIndexOf('<style')
    const body = styleAt >= 0 ? css.slice(css.indexOf('>', styleAt) + 1) : css
    const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (m[1].split(',').map((s) => s.trim()).includes(selector)) return m[2]
    }
    assert.ok(false, `缺少 ${selector} 规则`)
  }

  /** 取声明值（带 !important 也一并返回） */
  function decl(block, prop) {
    const m = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(block)
    return m ? m[1].trim() : null
  }

  /** `5px 10px` / `1px solid x` 这类缩写里取第 n 个长度（0-based，不足则回退到最后一个） */
  function lenN(value, n) {
    const lengths = String(value ?? '').match(/-?[\d.]+px/g) ?? []
    assert.ok(lengths.length > 0, `解析不出长度：${value}`)
    return parseFloat(lengths[Math.min(n, lengths.length - 1)])
  }

  check('守卫：未读角标右缘 = 行右内边距（角标是行内最后一个元素，零预留，无角标零占位）', () => {
    // 口径（v0.3.127 用户纠错后）：**消除空白 > 角标对齐**。
    // v0.3.126 用 `--unread-tail-w: 49px` 给每行预留尾组宽度、把角标钉在距行右边框 68px，
    // 代价是「没有角标的行也白丢 49px」。实测（左栏 260px，Electron 隐藏窗口）：
    //   副标题宽度 / 可见字符数：日历行 73.16→100.16 (12→17 字符)、DeepSeek 行
    //   62.03→89.03 (11→15)、无齿轮全局视图行 99→148 (16→25)、网页行 63.03→92.03
    //   (11→16)；副标题到下一个元素的间隙一律 9px；角标右缘一律 242 = 行右边框 252 - 10。
    // 现在唯一的对齐机制是「角标是行的最后一个元素 + 三行右内边距相等」。
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    const mainCss = read('src/renderer/src/assets/main.css')
    const styleCode = pane.slice(pane.lastIndexOf('<style')).replace(/\/\*[\s\S]*?\*\//g, '')

    // 1) 不许再出现「固定预留」：既没有预留变量，尾组也不许写死宽度
    assert.equal(
      /--unread-tail-w/.test(styleCode),
      false,
      '--unread-tail-w 固定预留变量必须删除（没有角标的行会白丢 49px）'
    )
    for (const sel of ['.item-actions', '.left-remote-actions', '.left-global-actions']) {
      const block = ruleBlock(pane, sel)
      assert.equal(decl(block, 'width'), null, `${sel} 不许写死宽度（没有角标的行会被白占位）`)
      assert.equal(decl(block, 'min-width'), null, `${sel} 不许写死 min-width`)
      assert.equal(decl(block, 'flex-shrink'), '0', `${sel} 不允许收缩（角标位数一变图标组会被挤动）`)
    }

    // 2) 角标右缘算式 = 行右内边距（border + padding-right），三行必须相等
    const item = ruleBlock(pane, '.left-item')
    const mirai = ruleBlock(pane, '.left-remote-wrap')
    const globalItem = ruleBlock(pane, '.left-global-item')
    const colItem = lenN(decl(item, 'padding'), 1)
    const colMirai = lenN(decl(mirai, 'border'), 0) + lenN(decl(mirai, 'padding'), 1)
    const colGlobal = lenN(decl(globalItem, 'border'), 0) + lenN(decl(globalItem, 'padding'), 1)
    assert.equal(colItem, 10, `列表行角标距行右边框应为 10px（当前 ${colItem}px）`)
    assert.equal(
      colMirai,
      colItem,
      `Mirai 行角标必须落在同一列（Mirai ${colMirai}px vs 列表行 ${colItem}px）：1px 边框要用 padding-right 补偿`
    )
    assert.equal(
      colGlobal,
      colItem,
      `全局视图行角标必须落在同一列（全局 ${colGlobal}px vs 列表行 ${colItem}px）：1px 边框要用 padding-right 补偿`
    )

    // 3) 行内 gap 必须一律 9px → 副标题到角标 / 动作按钮的间隙 = 一个 gap（实测 Δ=0）
    const gapSels = ['.left-item', '.left-remote-wrap', '.left-global-item', '.item-actions', '.left-remote-actions', '.left-global-actions']
    const gaps = gapSels.map((sel) => lenN(decl(ruleBlock(pane, sel), 'gap'), 0))
    assert.deepEqual(gaps, [9, 9, 9, 9, 9, 9], `行内 gap 必须一律 9px（当前 ${gaps.join('/')}）：Mirai 尾组不许再压成 4px`)

    // 4) 副标题 / URL 必须撑满到角标（或动作按钮），中间零空白
    for (const sel of ['.item-subtitle', '.left-global-sub', '.remote-name']) {
      const block = ruleBlock(pane, sel)
      assert.match(String(decl(block, 'flex')), /^1/, `${sel} 必须 flex:1 撑满（否则右侧留空白）`)
      assert.equal(decl(block, 'min-width'), '0', `${sel} 必须 min-width:0（否则省略号不生效）`)
      assert.equal(decl(block, 'text-overflow'), 'ellipsis', `${sel} 必须省略号截断`)
    }

    // 5) 角标自身：min-width + flex 居中 → 1/2/3 位与 99+ 只向左长，右缘锚点不变
    const unread = ruleBlock(pane, '.item-unread')
    assert.match(unread, /min-width: 16px/)
    assert.equal(decl(unread, 'justify-content'), 'center')
    assert.equal(decl(unread, 'flex-shrink'), '0')
    assert.ok(!/(?:^|[;{\s])width\s*:/.test(unread), '角标不能写死 width（否则 99+ 会把行内容挤死 / 锚点飘）')

    // 6) 列表溢出时滚动条会把行挤窄 6px → 预留槽位 + 行的右边距同步减掉 6px，
    //    否则一有滚动条两枚角标就差 6px（实测改前差 28px，改后差 0）
    const gutter = parseFloat(/::-webkit-scrollbar \{ width: ([\d.]+)px/.exec(mainCss)?.[1] ?? 'NaN')
    assert.equal(gutter, 6, 'main.css 的滚动条宽度变了，下面这条补偿算式要跟着改')
    assert.equal(decl(ruleBlock(pane, '.item-list'), 'scrollbar-gutter'), 'stable')
    const itemMarginRight = lenN(decl(ruleBlock(pane, '.left-item'), 'margin'), 1)
    const miraiMarginRight = lenN(decl(mirai, 'margin'), 1)
    assert.equal(
      itemMarginRight + gutter,
      miraiMarginRight,
      `列表行的右边距(${itemMarginRight}) + 滚动条槽(${gutter}) 必须等于 Mirai 行的右边距(${miraiMarginRight})`
    )
  })

  check('守卫：角标是行内最后一个元素（Mirai / 全局视图 / 列表行），无角标时零占位', () => {
    // 三行的模板结构都必须满足：动作组（pin / layers / gear）→ 角标（最末子元素）。
    // 这是「角标右缘同列」的唯一机制，也是「没有角标的行零占位」的前提。
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    const rows = [
      { name: 'Mirai 入口行', badge: 'class="item-unread remote-unread"', actions: 'class="left-remote-actions"' },
      { name: '全局视图行', badge: 'class="left-global-badge"', actions: 'class="left-global-actions"' },
      { name: '列表行', badge: 'class="item-unread"', actions: 'class="item-actions"' }
    ]
    for (const r of rows) {
      const badgeIdx = pane.indexOf(r.badge)
      const actionsIdx = pane.indexOf(r.actions)
      assert.ok(badgeIdx > 0 && actionsIdx > 0, `${r.name}：角标与动作组都得渲染`)
      assert.ok(actionsIdx < badgeIdx, `${r.name}：动作按钮必须排在角标左侧紧邻`)
      // 角标之后到行结束不许再出现任何元素（否则角标右缘会被顶离行右内边距）
      const afterBadge = pane.slice(badgeIdx)
      const badgeClose = afterBadge.indexOf('</span>')
      assert.ok(badgeClose > 0, `${r.name}：角标元素结构异常`)
      const tail = afterBadge.slice(badgeClose + '</span>'.length)
      const rowEndIdx = tail.indexOf('</div>')
      assert.ok(rowEndIdx >= 0, `${r.name}：找不到行结束标签`)
      assert.equal(
        /<(span|button|input|div|img|svg)\b/.test(tail.slice(0, rowEndIdx)),
        false,
        `${r.name}：角标必须是行内最后一个元素（后面还有元素会把角标右缘顶走）`
      )
      // 无角标零占位：角标节点带 v-if（未读=0 时不渲染节点，也就不占宽度）
      const tagStart = pane.lastIndexOf('<span', badgeIdx)
      const openTag = pane.slice(tagStart, pane.indexOf('>', badgeIdx) + 1)
      assert.match(openTag, /\sv-if="/, `${r.name}：角标必须 v-if 条件渲染（未读=0 时零占位）`)
    }
  })

  check('守卫：全局视图行的角标留在尾组之外（齿轮在角标左侧），红/灰 pill 样式不混', () => {
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    const badgeIdx = pane.indexOf('class="left-global-badge"')
    const actionsIdx = pane.indexOf('class="left-global-actions"')
    assert.ok(badgeIdx > 0 && actionsIdx > 0, '角标与齿轮尾组都得渲染')
    assert.ok(actionsIdx < badgeIdx, '角标必须留在 .left-global-actions 之后（组外、行尾）')
    const wrapper = pane.slice(actionsIdx, badgeIdx)
    assert.match(wrapper, /class="left-global-gear"/, '齿轮必须在这个尾组里')
    assert.match(wrapper, /v-if="gv\.onSettings"/, '齿轮仍然只在插件给了 onSettings 时渲染')
    assert.match(wrapper, /@click\.stop="gv\.onSettings\?\.\(\)"/, '齿轮的行为/事件不能被改动')
    assert.equal(/left-global-badge/.test(wrapper), false, '角标不得进尾组（齿轮还在它右边，右缘会跑偏）')
    // 空容器也会多贡献一个 flex gap：容器必须跟着齿轮一起条件渲染，
    // 否则「无齿轮 + 有角标」行的「副标题 → 角标」间隙实测 18px（应为 9px = 一个 gap）
    const tagStart = pane.lastIndexOf('<span', actionsIdx)
    const openTag = pane.slice(tagStart, pane.indexOf('>', actionsIdx) + 1)
    assert.match(
      openTag,
      /\sv-if="gv\.onSettings"/,
      '.left-global-actions 必须 v-if="gv.onSettings"：空容器会让无齿轮行的 sub→角标间隙多出 9px'
    )
    // 既有 pill 样式不得被改色/改尺寸（默认灰「N 个标签」pill 与 is-danger 红 pill 分开守卫）
    const badgeBase = ruleBlock(pane, '.left-global-badge')
    assert.equal(decl(badgeBase, 'padding'), '1px 6px', '默认 pill 的尺寸不许改')
    assert.equal(decl(badgeBase, 'background'), 'var(--bg-tertiary)', '默认 pill 的颜色不许改')
    const badgeDanger = ruleBlock(pane, '.left-global-badge.is-danger')
    assert.match(badgeDanger, /min-width: 16px/)
    assert.match(badgeDanger, /height: 16px/)
    assert.match(badgeDanger, /background: var\(--text-danger/)
    assert.equal(decl(badgeDanger, 'background'), 'var(--text-danger, #f53f3f)', '红 pill 必须是原色红（不降饱和、不改色相）')
  })

  check('守卫：Mirai 行的角标在行尾（图标组右侧），不得内联夹回文字与图标之间', () => {
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    const badgeIdx = pane.indexOf('class="item-unread remote-unread"')
    const actionsIdx = pane.indexOf('class="left-remote-actions"')
    assert.ok(badgeIdx > 0 && actionsIdx > 0, '角标与图标组都得渲染')
    assert.ok(actionsIdx < badgeIdx, '角标必须在图标组之后（行尾），否则它会把图标组顶到右边')
    // 两个图标按钮必须在同一层里，角标不得夹进它们中间当「第三个按钮」
    const wrapper = pane.slice(actionsIdx, badgeIdx)
    assert.match(wrapper, /class="left-remote-action"/)
    assert.match(wrapper, /class="left-remote-gear"/)
    assert.equal(/class="item-unread/.test(wrapper.replace(/<!--[\s\S]*?-->/g, '')), false, '角标不得夹进图标组里当第三个按钮')
    // 列表行的行尾按钮同理必须在 .item-actions 里（角标不在这一层）
    const itemActionsIdx = pane.indexOf('class="item-actions"')
    const itemWrapper = pane.slice(itemActionsIdx, pane.indexOf('class="item-unread"'))
    assert.match(itemWrapper, /class="item-pin-btn"/)
    assert.match(itemWrapper, /class="item-agent-btn"/)
    assert.equal(/class="item-unread/.test(itemWrapper.replace(/<!--[\s\S]*?-->/g, '')), false, '角标不得进 .item-actions（那会把它钉在 pin 左侧）')
  })

  check('守卫：左栏右键菜单提供「全部已读」（项目行按 cwd、Mirai 行全局）', () => {
    const pane = read('src/renderer/src/components/left/LeftPane.vue')
    assert.match(pane, /contextMenu\.markAllAsRead/)
    assert.match(pane, /acpUnreadStore\.markAllRead\(project\.path\)/)
    assert.match(pane, /showMiraiMenu/)
    assert.match(pane, /acpUnreadStore\.markAllRead\(\)/)
  })

  check('守卫：折叠态黄点并入会话未读', () => {
    const titleBar = read('src/renderer/src/components/TitleBar.vue')
    assert.match(titleBar, /acpUnreadStore\.total > 0/)
    assert.match(titleBar, /hasUnreadWebPage/)
  })

  check('守卫：清零触发点齐全（滚到底+可见 / 切会话+激活态 / 窗口 focus）', () => {
    const chatTab = read('src/renderer/src/components/center/AcpChatTab.vue')
    assert.match(chatTab, /isViewVisible\.value && stick\.value \? sessionId\.value : ''/, 'AcpChatTab 需要「可见 + 滚到底」判定')
    assert.match(chatTab, /acpUnreadStore\.setReadable\(readableId, true\)/)
    // 换会话 / 滚走时要注销上一个会话，否则 focus 会误清没人看的会话
    assert.match(chatTab, /acpUnreadStore\.setReadable\(previousId, false\)/)
    assert.match(chatTab, /acpUnreadStore\.markRead\(sessionId\.value\)/)

    const remote = read('src/renderer/src/components/center/RemotePanel.vue')
    assert.match(remote, /\[remoteStore\.sessionId, remoteStore\.active\]/)
    assert.match(remote, /if \(active && sessionId\) void acpUnreadStore\.markRead\(sessionId\)/)

    const store = read('src/renderer/src/stores/acpUnread.ts')
    assert.match(store, /window\.addEventListener\('focus', onWindowFocus\)/)
    assert.match(store, /function onWindowFocus\(\)/)
    // 未读表为主进程权威：渲染器只拉快照 + 订阅广播
    assert.match(store, /window\.electronAPI\.acpGetUnread\(\)/)
    assert.match(store, /window\.electronAPI\.onAcpUnread\(/)
  })

  check('守卫：preload 暴露 3 个方法 + onAcpUnread 订阅，且不含写死的绝对路径/域名', () => {
    const preload = read('src/preload/index.ts')
    assert.match(preload, /acpGetUnread: \(\): Promise<AcpUnreadSnapshot> => ipcRenderer\.invoke\('acp:get-unread'\)/)
    assert.match(preload, /acpMarkRead: \(sessionId: string\)/)
    assert.match(preload, /acpMarkAllRead: \(cwd\?: string\)/)
    assert.match(preload, /onAcpUnread: \(cb: \(snapshot: AcpUnreadSnapshot\) => void\)/)
    assert.match(preload, /ipcRenderer\.on\('acp:unread', listener\)/)

    for (const rel of ['src/main/acp/unread.ts', 'src/shared/acpUnread.ts', 'src/renderer/src/stores/acpUnread.ts']) {
      const src = read(rel)
      assert.equal(/\/Users\/|\/tmp\/|https?:\/\//.test(src), false, `${rel} 不应写死绝对路径或域名`)
    }
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nacp-unread:selftest — ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
