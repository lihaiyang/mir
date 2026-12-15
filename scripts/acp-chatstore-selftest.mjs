#!/usr/bin/env node
/**
 * MIR — ACP 主进程持久化层自测（性能改造回归）。
 *
 * 覆盖三项主进程侧性能改动，确保语义不回退：
 *   F4 `src/main/acp/history.ts`：firstPrompt 只存摘要（≤200 字符 + 尾部省略号），
 *      存量长 prompt 读取即收敛、新写入即截断、截断幂等、落库体积大幅下降；
 *   F5 `src/main/acp/tokenStats.ts`：内存缓存（首加载后不再读盘）、写入去抖、
 *      紧凑 JSON、flushTokenStats 立即刷盘、clearTokenStats 不被去抖写回；
 *   F6 `src/main/acp/chatStore.ts`：异步 + 有界并发搜索的结果与旧实现等价
 *      （含 JSON 转义查询、CJK、带大小写的非 ASCII、超大文件跨分块边界命中）、
 *      索引按 mtime/size 失效重扫、hasNonEmptyChatSnapshot 头部探测与整文件解析等价。
 *
 * 用法：node scripts/acp-chatstore-selftest.mjs（仓库根目录，无需构建）
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')

const work = mkdtempSync(join(tmpdir(), 'mir-acp-chatstore-selftest-'))
const userData = join(work, 'userData')
const chatsDir = join(userData, 'acp-chats')
mkdirSync(chatsDir, { recursive: true })

let checks = 0
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    checks += 1
    console.log(`  ok  ${label}`)
  } catch (err) {
    failures += 1
    console.error(`  FAIL ${label}`)
    console.error(`       ${err?.stack ?? err}`)
  }
}

function bundle(entry, outFile) {
  const electronStub = join(work, 'electron.stub.cjs')
  writeFileSync(
    electronStub,
    `module.exports = { app: { getPath: () => ${JSON.stringify(userData)} } }\n`
  )
  const storeStub = join(work, 'electron-store.stub.cjs')
  // 通过 globalThis 共享状态：stub 会被 esbuild 分别内联进各个 bundle，直接用模块级变量会变成多份
  writeFileSync(
    storeStub,
    `const data = (globalThis.__MIR_TEST_STORE_DATA__ ??= new Map())\n` +
      `const writes = (globalThis.__MIR_TEST_STORE_WRITES__ ??= [])\n` +
      `class Store {\n` +
      `  get(k) { return data.get(k) }\n` +
      `  set(k, v) { writes.push({ key: k, bytes: JSON.stringify(v).length, value: v }); data.set(k, v) }\n` +
      `}\n` +
      `Store.__data = data\n` +
      `Store.__writes = writes\n` +
      `module.exports = Store\n`
  )
  execFileSync(
    esbuild,
    [
      join(repoRoot, entry),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`,
      `--alias:electron=${electronStub}`,
      `--alias:electron-store=${storeStub}`
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )
  return require(outFile)
}

/** 写一个 acp-chats 会话快照文件 */
function writeChat(sessionId, items, meta = {}) {
  writeFileSync(
    join(chatsDir, `${sessionId}.json`),
    JSON.stringify({
      sessionId,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      updatedAt: 1000,
      items: items.map((text, i) => ({
        kind: i % 2 ? 'agent' : 'user',
        id: `i${i}`,
        at: 1,
        text
      })),
      ...meta
    }),
    'utf-8'
  )
}

try {
  /* ------------------------------ F6 chatStore ------------------------------ */
  const chatStore = bundle('src/main/acp/chatStore.ts', join(work, 'chatStore.cjs'))

  writeChat('s-quote', ['please say "hello world" now', 'ok'])
  writeChat('s-newline', ['line1\nline2\ttab', 'reply'])
  writeChat('s-cjk', ['性能优化体检报告：会话历史太大', '中文回复'])
  writeChat('s-accents', ['CAFÉ Ünicode ДОБРЫЙ ДЕНЬ', 'x'])
  writeChat('s-backslash', ['C:\\Users\\foo\\bar.txt', 'x'])
  writeChat('s-regex', ['cost is $100 [a.b] (x+y)*', 'x'])
  writeChat('s-emoji', ['hello 😀 world', 'x'])
  writeChat('s-empty', [])
  // 工具消息里的命中不算正文命中（与原实现一致）
  writeFileSync(
    join(chatsDir, 's-tool.json'),
    JSON.stringify({
      sessionId: 's-tool',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      updatedAt: 1000,
      items: [{ kind: 'tool', id: 't1', at: 1, text: 'secret-tool-marker' }]
    }),
    'utf-8'
  )
  // 超大文件（> STREAM_PREFILTER_MIN_BYTES=4MB），关键词精确跨越 2MB 分块边界
  const CHUNK = 2 * 1024 * 1024
  const PREFIX =
    '{"sessionId":"s-big","agentId":"mir-harness","agentName":"MIR Harness","updatedAt":1000,"items":[{"kind":"user","id":"x","at":1,"text":"'
  const BOUNDARY_MARKER = 'CROSS-BOUNDARY-MARKER-42'
  const fillLen = CHUNK - PREFIX.length - 6
  writeFileSync(
    join(chatsDir, 's-big.json'),
    PREFIX + 'a'.repeat(fillLen) + BOUNDARY_MARKER + 'b'.repeat(4 * 1024 * 1024) + '"}]}',
    'utf-8'
  )
  await check('超大文件跨分块边界的关键词能被搜到', async () => {
    const res = await chatStore.searchChatItems(BOUNDARY_MARKER)
    assert.deepEqual(res.map((r) => r.sessionId), ['s-big'])
  })

  const queries = [
    '"hello world"',
    'line1\nline2',
    '性能',
    'café',
    'CAFÉ',
    'добрый',
    'C:\\Users',
    '$100',
    '[a.b]',
    '😀',
    'secret-tool-marker',
    'no-such-string-xyz'
  ]
  const expectHits = {
    '"hello world"': ['s-quote'],
    'line1\nline2': ['s-newline'],
    性能: ['s-cjk'],
    café: ['s-accents'],
    CAFÉ: ['s-accents'],
    добрый: ['s-accents'],
    'C:\\Users': ['s-backslash'],
    '$100': ['s-regex'],
    '[a.b]': ['s-regex'],
    '😀': ['s-emoji'],
    'secret-tool-marker': [],
    'no-such-string-xyz': []
  }
  for (const q of queries) {
    await check(`searchChatItems(${JSON.stringify(q)}) 命中集合正确`, async () => {
      const res = await chatStore.searchChatItems(q)
      assert.deepEqual(res.map((r) => r.sessionId).sort(), [...expectHits[q]].sort())
    })
    await check(`searchChatContentsMap(${JSON.stringify(q)}) 与 searchChatItems 一致`, async () => {
      const map = await chatStore.searchChatContentsMap(q)
      assert.deepEqual([...map.keys()].sort(), [...expectHits[q]].sort())
    })
  }

  await check('snippet 规则不变（前 30 后 50 + 省略号）', async () => {
    const pad = 'x'.repeat(80)
    writeChat('s-snippet', [`${pad}NEEDLE${pad}`, 'ok'])
    const res = await chatStore.searchChatItems('needle')
    assert.deepEqual(res.map((r) => r.sessionId), ['s-snippet'])
    assert.equal(res[0].snippet, '…' + 'x'.repeat(30) + 'NEEDLE' + 'x'.repeat(50) + '…')
  })

  await check('结果按 updatedAt 降序且截断到 30 条', async () => {
    for (let i = 0; i < 34; i++) {
      writeFileSync(
        join(chatsDir, `s-order-${i}.json`),
        JSON.stringify({
          sessionId: `s-order-${i}`,
          agentId: 'mir-harness',
          agentName: 'MIR Harness',
          updatedAt: 5000 + i,
          items: [{ kind: 'user', id: 'i0', at: 1, text: 'order-marker' }]
        }),
        'utf-8'
      )
    }
    const res = await chatStore.searchChatItems('order-marker')
    assert.equal(res.length, 30)
    assert.equal(res[0].sessionId, 's-order-33')
    for (let i = 1; i < res.length; i++) {
      assert.ok(res[i - 1].updatedAt >= res[i].updatedAt)
    }
  })

  await check('标题命中也算命中（snippet 回落为标题）', async () => {
    writeChat('s-title', ['正文不含关键词'], { title: 'title-marker 会话' })
    const res = await chatStore.searchChatItems('title-marker')
    assert.deepEqual(res.map((r) => r.sessionId), ['s-title'])
    assert.equal(res[0].snippet, 'title-marker 会话')
  })

  await check('索引按 mtime/size 失效：改文件后能搜到新内容', async () => {
    writeChat('s-quote', ['brand-new-content-zzz', 'ok'])
    const res = await chatStore.searchChatItems('brand-new-content-zzz')
    assert.deepEqual(res.map((r) => r.sessionId), ['s-quote'])
    const old = await chatStore.searchChatItems('"hello world"')
    assert.deepEqual(old, [])
  })

  await check('saveChatItems 后索引失效、搜索可见新内容', async () => {
    chatStore.saveChatItems({
      sessionId: 's-saved',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      items: [{ kind: 'user', id: 'u1', at: 1, text: 'fresh-marker-777' }]
    })
    const res = await chatStore.searchChatItems('fresh-marker-777')
    assert.deepEqual(res.map((r) => r.sessionId), ['s-saved'])
  })

  await check('deleteChatItems 后索引失效、不再命中', async () => {
    chatStore.deleteChatItems('s-saved')
    const res = await chatStore.searchChatItems('fresh-marker-777')
    assert.deepEqual(res, [])
  })

  await check('searchChatContentsMap 支持指定 sessionIds 子集', async () => {
    const map = await chatStore.searchChatContentsMap('性能', ['s-cjk', 's-quote', '不存在的会话'])
    assert.deepEqual([...map.keys()], ['s-cjk'])
  })

  await check('空查询返回空结果', async () => {
    assert.deepEqual(await chatStore.searchChatItems('   '), [])
    assert.equal((await chatStore.searchChatContentsMap('')).size, 0)
  })

  await check('hasNonEmptyChatSnapshot 与整文件解析等价', async () => {
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('s-quote'), true)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('s-big'), true)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('s-empty'), false)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('missing-session'), false)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('../../etc/passwd'), false)
  })

  await check('损坏文件被跳过而不抛错', async () => {
    writeFileSync(join(chatsDir, 's-corrupt.json'), '{not json at all', 'utf-8')
    const res = await chatStore.searchChatItems('性能')
    assert.deepEqual(res.map((r) => r.sessionId), ['s-cjk'])
  })

  /* ------------------------------- F4 history ------------------------------- */
  const history = bundle('src/main/acp/history.ts', join(work, 'history.cjs'))
  const storeData = (globalThis.__MIR_TEST_STORE_DATA__ ??= new Map())
  const storeWrites = (globalThis.__MIR_TEST_STORE_WRITES__ ??= [])
  const longPrompt = 'MIR性能体检报告：'.repeat(2000)
  assert.ok(longPrompt.length > 10000)

  storeData.set('acp-history', [
    {
      agentId: 'mir-harness',
      sessionId: 'legacy-1',
      cwd: '/tmp/x',
      role: 'assistant-branch',
      title: 't',
      createdAt: 1,
      lastActiveAt: 2,
      firstPrompt: longPrompt
    },
    { agentId: 'pi', sessionId: 'short-1', cwd: '/tmp/y', createdAt: 1, lastActiveAt: 3, firstPrompt: 'short' }
  ])

  await check('存量长 prompt 读取即收敛为 200 字符 + 省略号', async () => {
    const legacy = history.listHistory().find((e) => e.sessionId === 'legacy-1')
    assert.equal(legacy.firstPrompt.length, history.FIRST_PROMPT_MAX_CHARS + 1)
    assert.ok(legacy.firstPrompt.endsWith('…'))
  })

  await check('短 prompt 原样保留', async () => {
    const short = history.listHistory().find((e) => e.sessionId === 'short-1')
    assert.equal(short.firstPrompt, 'short')
  })

  await check('新增/局部更新写入即截断', async () => {
    const up = history.upsertHistory({
      agentId: 'mir-harness',
      sessionId: 'new-1',
      cwd: '/tmp/z',
      role: 'worker',
      createdAt: 5,
      lastActiveAt: 6,
      firstPrompt: longPrompt
    })
    assert.equal(up.firstPrompt.length, history.FIRST_PROMPT_MAX_CHARS + 1)
    const patched = history.patchHistory('mir-harness', 'new-1', { firstPrompt: longPrompt + 'x' })
    assert.equal(patched.firstPrompt.length, history.FIRST_PROMPT_MAX_CHARS + 1)
  })

  await check('截断幂等（重复收敛不再变化）', async () => {
    const legacy = history.listHistory().find((e) => e.sessionId === 'legacy-1')
    assert.equal(history.summarizeFirstPrompt(legacy.firstPrompt), legacy.firstPrompt)
  })

  await check('按 code point 截断：emoji 不被劈成孤立代理项', async () => {
    const emojiPrompt = '😀'.repeat(150) + '中文标题' + '🎉'.repeat(200)
    const out = history.summarizeFirstPrompt(emojiPrompt)
    assert.equal(Array.from(out).length, history.FIRST_PROMPT_MAX_CHARS + 1, '应为 200 个 code point + 省略号')
    assert.ok(out.endsWith('…'))
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), false, '不应出现孤立高代理项')
    assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false, '不应出现孤立低代理项')
    assert.equal(history.summarizeFirstPrompt(out), out, '截断后应幂等')
  })

  await check('落库内容全部是摘要（无超长 firstPrompt）', async () => {
    // 重新触发一次保存，检查最近一次写入的落库内容
    const writesBefore = storeWrites.length
    history.clearHistory('不存在的 agent')
    assert.ok(storeWrites.length > writesBefore, '应触发一次落库')
    const stored = storeWrites[storeWrites.length - 1].value
    assert.ok(Array.isArray(stored))
    for (const entry of stored) {
      if (entry.firstPrompt) {
        assert.ok(entry.firstPrompt.length <= history.FIRST_PROMPT_MAX_CHARS + 1)
      }
    }
  })

  /* ------------------------------ F5 tokenStats ----------------------------- */
  const tokenStats = bundle('src/main/acp/tokenStats.ts', join(work, 'tokenStats.cjs'))
  const statsFile = join(userData, 'acp-token-stats.json')

  // 预置 pretty-print 旧格式文件，验证向后兼容读取
  const legacyStats = { records: [] }
  for (let i = 0; i < 600; i++) {
    legacyStats.records.push({
      date: `2025-01-0${(i % 9) + 1}`,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: `m${i % 5}`,
      sessionId: `sess-${i}`,
      sessionTitle: `会话标题 ${i}`,
      turns: 3,
      inputTokens: 1000 + i,
      outputTokens: 200 + i,
      durationMs: 1234,
      updatedAt: Date.now() - i * 1000
    })
  }
  writeFileSync(statsFile, JSON.stringify(legacyStats, null, 2), 'utf-8')
  const legacyBytes = readFileSync(statsFile, 'utf-8').length

  await check('兼容读取旧的 pretty-print 统计文件', async () => {
    const summary = tokenStats.getTokenStatsSummary()
    assert.equal(summary.records.length, 200)
    assert.ok(summary.totalInputTokens > 0)
  })

  await check('首次加载后驻留内存（删掉文件仍能出统计）', async () => {
    const before = tokenStats.getTokenStatsSummary().totalInputTokens
    rmSync(statsFile)
    assert.equal(tokenStats.getTokenStatsSummary().totalInputTokens, before)
  })

  await check('去抖窗口内（含 300ms 后）不落盘，内存态同步累加', async () => {
    for (let i = 0; i < 5; i++) {
      tokenStats.recordTokenUsage({
        agentId: 'mir-harness',
        agentName: 'MIR Harness',
        modelId: 'm1',
        sessionId: 'debounce-1',
        inputTokens: 100,
        outputTokens: 50,
        durationMs: 10
      })
    }
    assert.equal(existsSync(statsFile), false, '刚 record 完不应立刻落盘')
    // 关键：真的等一段时间再断言。若把 SAVE_DEBOUNCE_MS 改成 0 / 很小的值，这里会 FAIL
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(existsSync(statsFile), false, '300ms 内不应落盘（SAVE_DEBOUNCE_MS 必须显著大于 300）')
    const rec = tokenStats.getTokenStatsSummary().records.find((r) => r.sessionId === 'debounce-1')
    assert.equal(rec.turns, 5)
    assert.equal(rec.inputTokens, 500)
  })

  await check('去抖约 1s 后落盘为紧凑 JSON 且数据完整', async () => {
    // 上一条已等 300ms，这里再等到累计 > 1000ms
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(existsSync(statsFile), true)
    const raw = readFileSync(statsFile, 'utf-8')
    assert.equal(raw.includes('\n'), false, '应为紧凑 JSON')
    assert.ok(raw.includes('"records":['))
    assert.equal(JSON.parse(raw).records.length, 601)
    assert.ok(raw.length < legacyBytes, `紧凑 JSON (${raw.length}) 应小于 pretty 旧格式 (${legacyBytes})`)
  })

  await check('flushTokenStats 立即刷盘且幂等', async () => {
    tokenStats.recordTokenUsage({
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm2',
      sessionId: 'flush-1',
      inputTokens: 7,
      outputTokens: 3,
      durationMs: 1
    })
    const before = readFileSync(statsFile, 'utf-8')
    tokenStats.flushTokenStats()
    const after = readFileSync(statsFile, 'utf-8')
    assert.notEqual(before, after)
    assert.ok(JSON.parse(after).records.some((r) => r.sessionId === 'flush-1'))
    tokenStats.flushTokenStats()
    assert.equal(readFileSync(statsFile, 'utf-8'), after)
  })

  await check('多实例：外部改写过文件时，落盘前先归并再写（不默默覆盖对方记录）', async () => {
    // 模拟双开 MIR 的另一个进程：读走当前文件、追加自己的记录、并把 debounce-1 抬高后写回
    const snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'))
    snapshot.records.push({
      date: snapshot.records[0].date,
      agentId: 'other-instance',
      agentName: 'Other Instance',
      modelId: 'm9',
      sessionId: 'other-instance-session',
      turns: 4,
      inputTokens: 4000,
      outputTokens: 400,
      durationMs: 40,
      updatedAt: Date.now()
    })
    const shared = snapshot.records.find((r) => r.sessionId === 'debounce-1')
    shared.turns = 9
    shared.inputTokens = 900
    writeFileSync(statsFile, JSON.stringify(snapshot), 'utf-8')

    // 本实例继续累加并落盘（此时内存态已与磁盘不一致）
    tokenStats.recordTokenUsage({
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm1',
      sessionId: 'debounce-1',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 10
    })
    tokenStats.recordTokenUsage({
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm1',
      sessionId: 'local-after-external',
      inputTokens: 5,
      outputTokens: 5,
      durationMs: 1
    })
    tokenStats.flushTokenStats()

    const after = JSON.parse(readFileSync(statsFile, 'utf-8')).records
    assert.ok(
      after.some((r) => r.sessionId === 'other-instance-session'),
      '另一个实例写入的记录必须被保留（不能被本实例的陈旧快照覆盖）'
    )
    assert.ok(after.some((r) => r.sessionId === 'local-after-external'), '本实例的新记录必须写入')
    const merged = after.find((r) => r.sessionId === 'debounce-1')
    assert.equal(merged.turns, 9, '同键冲突逐字段取大值（对方 9 > 本地 6）')
    assert.equal(merged.inputTokens, 900, '同键冲突逐字段取大值（对方 900 > 本地 600）')
    assert.equal(
      after.filter((r) => r.sessionId.startsWith('sess-')).length,
      600,
      '原有 600 条历史记录不得丢失'
    )
    // 归并后内存态也要与磁盘一致，后续写入不应回退
    const summary = tokenStats.getTokenStatsSummary()
    assert.ok(summary.totalInputTokens > 0)
  })

  await check('clearTokenStats 立即落盘且不被去抖定时器写回', async () => {
    tokenStats.recordTokenUsage({
      agentId: 'a',
      agentName: 'A',
      modelId: 'm',
      sessionId: 'clear-me',
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1
    })
    tokenStats.clearTokenStats()
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf-8')).records.length, 0)
    await new Promise((resolve) => setTimeout(resolve, 1300))
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf-8')).records.length, 0)
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\nFAILED — ${failures} 项失败 / 共 ${checks + failures} 项`)
  process.exit(1)
}
console.log(`\nALL PASS — ${checks} 项检查全部通过`)
