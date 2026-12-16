#!/usr/bin/env node
/**
 * MIR — acp-chats 会话正文存储性能对照（legacy 单行 JSON vs JSONL + 尾部倒读）。
 *
 * 对应设计：docs/plans/acp-chats-jsonl-store.md §11。
 *
 * 安全约束（务必保持）：
 * - 一切读写都在 `mkdtempSync(tmpdir(), 'mir-chats-perf-')` 沙箱里，脚本开头断言所有 userData
 *   路径前缀都在沙箱内 —— **绝不**读写用户真实 `~/Library/Application Support/mir/acp-chats`；
 * - 纯 node 进程（esbuild 打包 chatStore.ts + stub electron.app.getPath），**不启动 Electron**、
 *   不抢焦点、不弹窗；
 * - 跑完删沙箱。
 *
 * 用法：node scripts/acp-chatstore-perf.mjs [--items=10023] [--keep]
 * 退出码 0 = 全部门限通过；1 = 有门限超标。
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const ITEM_COUNT = Number(argOf('items', '10023'))
const KEEP = args.includes('--keep')

const sandbox = mkdtempSync(join(tmpdir(), 'mir-chats-perf-'))
const assertInSandbox = (p) => {
  if (!p.startsWith(sandbox)) {
    throw new Error(`[perf] refusing to touch a path outside the sandbox: ${p}`)
  }
  return p
}

const EXIT = { failures: [] }
function gate(label, value, limit, unit = 'ms') {
  const ok = value <= limit
  console.log(
    `  ${ok ? 'ok  ' : 'FAIL'} ${label}: ${value.toFixed(1)}${unit} (门限 ≤ ${limit}${unit})`
  )
  if (!ok) EXIT.failures.push(`${label}: ${value.toFixed(1)}${unit} > ${limit}${unit}`)
  return ok
}

function bundleStore(outFile, userDataKey) {
  // stub 通过 globalThis 共享状态：esbuild 会把 alias 指向的模块**内联**进 bundle，
  // 直接用模块级变量会变成各自一份（拿不到外面设置的值）。
  // 每个 bundle 用自己的 userData 键：legacy / jsonl / migration 三份数据集**完全独立**
  // （否则两轮搜索共享同一个 indexCache，miss 取样会互相干扰）。
  const stub = join(sandbox, `electron.stub.${userDataKey}.cjs`)
  writeFileSync(
    stub,
    `module.exports = {\n` +
      `  app: { getPath: () => {\n` +
      `    const dir = globalThis[${JSON.stringify(userDataKey)}]\n` +
      `    if (!dir) throw new Error('perf stub: userData not set')\n` +
      `    return dir\n` +
      `  } }\n` +
      `}\n`
  )
  execFileSync(
    esbuild,
    [
      join(repoRoot, 'src/main/acp/chatStore.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`,
      `--alias:electron=${stub}`
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )
  return require(outFile)
}

/* ------------------------------ 0. 造数据 ------------------------------ */

function makeItems(count) {
  const words = ['性能优化', 'session snapshot', '工具调用', 'tail window', '😀 emoji', 'a"b\\c']
  const items = []
  for (let i = 0; i < count; i += 1) {
    const kind = i % 7 === 0 ? 'tool' : i % 2 ? 'agent' : 'user'
    if (kind === 'tool') {
      items.push({
        kind: 'tool',
        id: `i${i}`,
        at: 1750000000000 + i,
        toolCall: {
          toolCallId: `call-${i}`,
          name: 'read',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: `${words[i % words.length]} 工具输出 ${'o'.repeat(1200)}` }
            }
          ]
        }
      })
      continue
    }
    // 约 6KB 一条 → 10,023 条 ≈ 60MB（与主会话同量级）
    const body = `${words[i % words.length]} #${i} ${'正文内容 '.repeat(480)}` +
      (i % 97 === 0 ? `\n${'换行后内容 '.repeat(120)}` : '')
    items.push({
      kind,
      id: `i${i}`,
      at: 1750000000000 + i,
      text: body
    })
  }
  // 单条巨型条目（模拟带 base64 图片的消息）
  items[Math.floor(count / 2)].text += ' ' + 'A'.repeat(1024 * 1024)
  return items
}

const baseMeta = (sessionId, items, updatedAt = 1750000000000) => ({
  sessionId,
  agentId: 'mir-harness',
  agentName: 'MIR Harness',
  title: '性能对照会话',
  cwd: '/tmp/perf-proj',
  updatedAt,
  items
})

/** 旧实现（v0.3.135）的落盘路径：整份 JSON.stringify + tmp + rename */
function legacySave(items, headCount, userDataDir, sessionId) {
  const chatsDir = assertInSandbox(join(userDataDir, 'acp-chats'))
  mkdirSync(chatsDir, { recursive: true })
  const filePath = join(chatsDir, `${sessionId}.json`)
  const windowItems = items.map((i) => (i.streaming ? { ...i, streaming: false } : i))
  let merged = windowItems
  if (headCount > 0) {
    const head = (JSON.parse(readFileSync(filePath, 'utf-8')).items ?? []).slice(0, headCount)
    if (head.length > 0) merged = [...head, ...windowItems]
  }
  const record = baseMeta(sessionId, merged)
  const tmpPath = `${filePath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(record), 'utf-8')
  renameSync(tmpPath, filePath)
}

function writeLegacyFile(items, headCount, userDataDir, sessionId) {
  const chatsDir = assertInSandbox(join(userDataDir, 'acp-chats'))
  mkdirSync(chatsDir, { recursive: true })
  const filePath = join(chatsDir, `${sessionId}.json`)
  const record = baseMeta(sessionId, items)
  const tmpPath = `${filePath}.tmp`
  writeFileSync(tmpPath, JSON.stringify(record), 'utf-8')
  renameSync(tmpPath, filePath)
  return filePath
}

function timeSync(fn) {
  const t0 = process.hrtime.bigint()
  const value = fn()
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  return { ms, value }
}

async function timeAsync(fn) {
  const t0 = process.hrtime.bigint()
  const value = await fn()
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  return { ms, value }
}

async function main() {
  const items = makeItems(ITEM_COUNT)
  const legacyUserData = assertInSandbox(join(sandbox, 'userDataLegacy'))
  const jsonlUserData = assertInSandbox(join(sandbox, 'userDataJsonl'))
  const migUserData = assertInSandbox(join(sandbox, 'userDataMig'))
  mkdirSync(join(legacyUserData, 'acp-chats'), { recursive: true })
  mkdirSync(join(jsonlUserData, 'acp-chats'), { recursive: true })
  mkdirSync(join(migUserData, 'acp-chats'), { recursive: true })

  const store = bundleStore(join(sandbox, 'chatStore.jsonl.cjs'), '__MIR_PERF_UD_JSONL__')
  const legacyStore = bundleStore(join(sandbox, 'chatStore.legacy.cjs'), '__MIR_PERF_UD_LEGACY__')
  const migStore = bundleStore(join(sandbox, 'chatStore.mig.cjs'), '__MIR_PERF_UD_MIG__')
  // 三份数据集各自独立的 userData 目录 + 各自独立的模块实例（indexCache 不共享）
  globalThis.__MIR_PERF_UD_LEGACY__ = assertInSandbox(legacyUserData)
  globalThis.__MIR_PERF_UD_JSONL__ = assertInSandbox(jsonlUserData)
  globalThis.__MIR_PERF_UD_MIG__ = assertInSandbox(migUserData)
  // 保留一个 no-op 开关：三份 bundle 各自绑定到固定的 userData 键，不再运行时切换
  const setUserData = () => {}

  console.log('[perf] 沙箱:', sandbox)
  console.log(`[perf] items=${items.length}`)

  /* --------------------- 1. legacy 基准（v0.3.135 行为） --------------------- */
  console.log('\n=== 阶段 1：legacy（单行 JSON，整文件重写） ===')
  const legacyFile = writeLegacyFile(items, 0, legacyUserData, 'perf-main')
  const legacySize = statSync(legacyFile).size
  console.log(
    `  legacy 文件: ${(legacySize / 1024 / 1024).toFixed(1)}MB / ${items.length} items`
  )
  const tailWindow = items.slice(items.length - 500)
  const legacySave1 = timeSync(() => legacySave(tailWindow, items.length - 500, legacyUserData, 'perf-main'))
  gate('legacy 落盘（preserveHeadCount=500）', legacySave1.ms, 100_000)

  setUserData(legacyUserData)
  const legacyTail = timeSync(() => legacyStore.loadChatItemsWindow('perf-main', { tail: 500 }))
  console.log(
    `  legacy loadChatItemsWindow(tail=500): ${legacyTail.ms.toFixed(1)}ms (items=${legacyTail.value?.items?.length})`
  )
  const legacyFull = timeSync(() => legacyStore.loadChatItems('perf-main'))
  console.log(
    `  legacy loadChatItems: ${legacyFull.ms.toFixed(1)}ms (items=${legacyFull.value?.items?.length})`
  )
  // 预热一次再取 5 次最小值（避免 JIT / GC 抖动误判劣化；2 次取样太容易抖）
  const bestOf = async (runs, fn) => {
    let best = Infinity
    let last = null
    for (let i = 0; i < runs; i += 1) {
      const r = await timeAsync(fn)
      if (r.ms < best) best = r.ms
      last = r
    }
    return { ms: best, value: last?.value }
  }
  const BEST_OF_RUNS = 5
  await legacyStore.searchChatItems('perf-warmup-no-such-marker')
  await legacyStore.searchChatItems('#4243 正文内容')
  const legacyMiss = await bestOf(BEST_OF_RUNS, () =>
    legacyStore.searchChatItems('perf-no-such-marker-zzz')
  )
  const legacyHit = await bestOf(BEST_OF_RUNS, () => legacyStore.searchChatItems('#4243 正文内容'))
  console.log(
    `  legacy search miss: ${legacyMiss.ms.toFixed(1)}ms / hit: ${legacyHit.ms.toFixed(1)}ms (hits=${legacyHit.value.length})`
  )
  // 再测一次 hit（走 indexCache）
  const legacyHitCached = await timeAsync(() => legacyStore.searchChatItems('#4243 正文内容'))
  console.log(`  legacy search hit (cached): ${legacyHitCached.ms.toFixed(1)}ms`)

  /* --------------------------- 2. JSONL 基准 --------------------------- */
  console.log('\n=== 阶段 2：JSONL（定宽 meta + 一行一 item + 尾部倒读） ===')
  setUserData(jsonlUserData)
  const jsonlSaveFirst = timeSync(() =>
    store.saveChatItems({ ...baseMeta('perf-main', items, Date.now()), items })
  )
  const jsonlFile = assertInSandbox(join(jsonlUserData, 'acp-chats', 'perf-main.jsonl'))
  const jsonlSize = statSync(jsonlFile).size
  console.log(
    `  jsonl 文件: ${(jsonlSize / 1024 / 1024).toFixed(1)}MB（首次整写 ${jsonlSaveFirst.ms.toFixed(1)}ms）`
  )

  const jsonlTail = timeSync(() => store.loadChatItemsWindow('perf-main', { tail: 500 }))
  gate('jsonl loadChatItemsWindow(tail=500)', jsonlTail.ms, 80)
  if (jsonlTail.value?.items?.length !== 500) EXIT.failures.push('jsonl tail 窗口条数不对')

  const jsonlRange = timeSync(() => store.loadChatItemsWindow('perf-main', { from: 4000, to: 4500 }))
  console.log(`  jsonl loadChatItemsWindow(from=4000,to=4500): ${jsonlRange.ms.toFixed(1)}ms`)
  gate('jsonl 区间读 500 条（单趟正向流式扫描）', jsonlRange.ms, 400)

  // 纯追加（窗口 == 磁盘尾部 + 1 条新消息）
  const appendItems = [
    ...tailWindow,
    { kind: 'agent', id: 'perf-new', at: Date.now(), text: 'perf appended item' }
  ]
  const jsonlAppend = timeSync(() =>
    store.saveChatItems({
      ...baseMeta('perf-main', appendItems, Date.now()),
      items: appendItems,
      preserveHeadCount: items.length - 500
    })
  )
  gate('jsonl 落盘（Mode A 追加 + meta pwrite）', jsonlAppend.ms, 80)

  // 无改动（窗口与磁盘尾部逐字一致）→ 只 pwrite meta
  const itemZoneBefore = statSync(jsonlFile).size
  const noopItems = [...tailWindow, appendItems[appendItems.length - 1]]
  const jsonlNoop = timeSync(() =>
    store.saveChatItems({
      ...baseMeta('perf-main', noopItems, Date.now()),
      items: noopItems,
      preserveHeadCount: items.length - 500
    })
  )
  gate('jsonl 落盘（无改动：不重写任何 item 字节）', jsonlNoop.ms, 80)
  if (statSync(jsonlFile).size !== itemZoneBefore) {
    EXIT.failures.push('无改动保存却改变了文件大小')
  }

  // 尾部分歧（窗口里第一条被改写）→ Mode B1
  const diverged = noopItems.map((item, i) =>
    i === 0 ? { ...item, text: `${item.text} tail-rewritten` } : item
  )
  const jsonlB1 = timeSync(() =>
    store.saveChatItems({
      ...baseMeta('perf-main', diverged, Date.now()),
      items: diverged,
      preserveHeadCount: items.length - 500
    })
  )
  gate('jsonl 落盘（Mode B1 尾部分歧：clone + truncate + append + rename）', jsonlB1.ms, 150)

  const jsonlFull = timeSync(() => store.loadChatItems('perf-main'))
  console.log(
    `  jsonl loadChatItems: ${jsonlFull.ms.toFixed(1)}ms (items=${jsonlFull.value?.items?.length})`
  )
  if (jsonlFull.ms > legacyFull.ms * 1.15 + 5) {
    EXIT.failures.push(
      `jsonl 全量读 ${jsonlFull.ms.toFixed(1)}ms 劣化超过 legacy+15%（legacy ${legacyFull.ms.toFixed(1)}ms）`
    )
  } else {
    console.log(
      `  ok   jsonl 全量读不劣化（legacy ${legacyFull.ms.toFixed(1)}ms → jsonl ${jsonlFull.ms.toFixed(1)}ms）`
    )
  }

  await store.searchChatItems('perf-warmup-no-such-marker')
  await store.searchChatItems('#4243 正文内容')
  const jsonlMiss = await bestOf(BEST_OF_RUNS, () =>
    store.searchChatItems('perf-no-such-marker-zzz')
  )
  const jsonlHit = await bestOf(BEST_OF_RUNS, () => store.searchChatItems('#4243 正文内容'))
  console.log(
    `  jsonl search miss: ${jsonlMiss.ms.toFixed(1)}ms / hit: ${jsonlHit.ms.toFixed(1)}ms (hits=${jsonlHit.value.length})`
  )
  // miss 门限：只记录 + 超 ±25% 告警（不判退出码 1）—— 小文件目录扫描是 I/O 噪声主导，
  // 硬门限会随机抖动；真值性能看 hit 与尾窗读。
  const missRatio = legacyMiss.ms > 0 ? jsonlMiss.ms / legacyMiss.ms : 1
  const missDeltaPct = (missRatio - 1) * 100
  if (Math.abs(missDeltaPct) > 25) {
    console.log(
      `  WARN jsonl search miss ${jsonlMiss.ms.toFixed(1)}ms vs legacy ${legacyMiss.ms.toFixed(1)}ms ` +
        `(${missDeltaPct >= 0 ? '+' : ''}${missDeltaPct.toFixed(0)}%，超 ±25% 仅告警、不判失败)`
    )
  } else {
    console.log(
      `  ok   jsonl search miss 与 legacy 持平（${missRatio.toFixed(2)}x，±25% 内）`
    )
  }
  if (jsonlHit.ms > legacyHit.ms + 5) {
    EXIT.failures.push(`jsonl search hit 劣化：${jsonlHit.ms.toFixed(1)}ms vs legacy ${legacyHit.ms.toFixed(1)}ms`)
  }
  if (jsonlHit.value.length !== 1) EXIT.failures.push('jsonl search hit 命中数应为 1')

  /* --------------------------- 3. 迁移一次性成本 --------------------------- */
  console.log('\n=== 阶段 3：单文件迁移（旧 .json → 新 .jsonl，一次性） ===')
  const migSrc = writeLegacyFile(items, 0, migUserData, 'perf-mig')
  copyFileSync(legacyFile, migSrc)
  setUserData(migUserData)
  const mig = timeSync(() => migStore.migrateLegacyChatFile('perf-mig'))
  console.log(`  migrateLegacyChatFile(60MB): ${mig.ms.toFixed(1)}ms ok=${mig.value}`)
  if (!mig.value) EXIT.failures.push('单文件迁移失败')
  const migTail = timeSync(() => migStore.loadChatItemsWindow('perf-mig', { tail: 500 }))
  console.log(`  迁移后尾窗读: ${migTail.ms.toFixed(1)}ms (items=${migTail.value?.items?.length})`)
  if (migTail.value?.items?.length !== 500) EXIT.failures.push('迁移后尾窗条数不对')

  /* ---------------------------- 汇总 ---------------------------- */
  console.log('\n=== 汇总（ms） ===')
  const rows = [
    ['legacy 落盘 (preserveHeadCount=500)', legacySave1.ms, '—'],
    ['jsonl 落盘 (Mode A 追加)', jsonlAppend.ms, '≤80'],
    ['jsonl 落盘 (无改动)', jsonlNoop.ms, '≤80'],
    ['jsonl 落盘 (Mode B1)', jsonlB1.ms, '≤150'],
    ['legacy loadChatItemsWindow(tail=500)', legacyTail.ms, '—'],
    ['jsonl loadChatItemsWindow(tail=500)', jsonlTail.ms, '≤80'],
    ['legacy loadChatItems (全量)', legacyFull.ms, '—'],
    ['jsonl loadChatItems (全量)', jsonlFull.ms, '≤legacy+15%'],
    ['legacy search miss', legacyMiss.ms, '—'],
    ['jsonl search miss', jsonlMiss.ms, '仅记录（±25% 告警）'],
    ['legacy search hit', legacyHit.ms, '—'],
    ['jsonl search hit', jsonlHit.ms, '≤legacy'],
    ['迁移 单文件 60MB', mig.ms, '记账']
  ]
  for (const [label, ms, limit] of rows) {
    console.log(`  ${label.padEnd(42)} ${ms.toFixed(1).padStart(8)}  ${limit}`)
  }

  if (EXIT.failures.length > 0) {
    console.error('\n门限未通过：')
    for (const f of EXIT.failures) console.error(`  - ${f}`)
    return 1
  }
  console.log('\n全部门限通过 ✓')
  return 0
}

let code = 1
try {
  code = await main()
} catch (err) {
  console.error('[perf] 失败:', err)
  code = 1
} finally {
  if (!KEEP) rmSync(sandbox, { recursive: true, force: true })
  else console.log(`[perf] 保留沙箱（--keep）：${sandbox}`)
}
process.exit(code)
