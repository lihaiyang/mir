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
 * 上面 26 条（F6 段）是**回归网**：它们直写旧格式 `acp-chats/*.json`，验证「旧格式读路径永久兼容」。
 *
 * 本次新增 C1–C15（JSONL 存储格式，见 docs/plans/acp-chats-jsonl-store.md §10.1）：
 *   C1  格式往返：定宽 meta 首行 + 一行一 item；含 \n / \r\n / \t / 引号 / 反斜杠 /
 *       U+2028 / U+2029 / emoji / 控制字符的正文仍一行一 item，且读回逐字符相同；
 *   C2  纯追加（Mode A）：追加后原 item 区字节 sha256 不变，itemCount / sizeAtMeta 正确；
 *   C3  preserveHeadCount 四边界（H=0 / 0<H<T / H=T / H>T）与旧公式 disk.slice(0,H) ++ W 逐项一致；
 *   C4  半行恢复：尾部半行读不抛错且不返回半行，下次写入裁掉半行并修正 meta，幂等；
 *   C5  迁移：写路径惰性迁移、rename 后删旧前中断的幂等收尾、损坏新文件回退旧格式、
 *       tmp 写失败时旧 .json 仍在（硬不变量 I4 的自证入口，对应变异 M5）；
 *   C6  尾部倒读正确性：tail ∈ {1,2,7,500,999} / from-to 区间 / completeness ≡ 整份度量；
 *   C7  completeness 自愈：篡改 meta 后全量读路径把它改回真值；
 *   C8  水位漂移自愈：尾部垃圾/半行 + sizeAtMeta 被改小 → 下次写入修复；
 *   C9  多实例保护：活跃外部写者 → 跳过本次保存；静默 >60s → 抢占（原子整写）；
 *   C10 首行定宽变宽路径：手工 4096 宽首行仍能原地 pwrite（不重写 item 区）；
 *   C11 中等规模冒烟（3000 条 / ~2MB）：落盘 + 尾窗 + 搜索命中/未命中；
 *   C12 超长 title 四档（2050/2100/5000/70000）：写不抛错、读得回、搜得到（B1 阻塞项回归网）；
 *   C13 读取侧无 4097 / 64KB 硬上限：手工超长 meta 首行（5KB / 70KB / 200KB）仍可读可搜；
 *   C14 title / agentName / cwd 写入侧按字节截断（不截半字符/代理对，不影响 item）；
 *   C15 中间坏行下 loadChatItemsWindow 的 total/from 口径（N4 已知限制可复现）。
 *   C5-g 写完 tmp 后校验不通过也不得删旧 .json（M19）；C5-h 降级期间旧版写入的新 .json 不得被删（N3）。
 * 另加：jsonl ↔ legacy 双格式搜索等价（同一份 items 两种格式，命中集合与 snippet 逐字符相同）、
 *       超大 JSONL 跨 2MB 分块边界命中、deleteChatItems 清理全部四个路径、
 *       hasNonEmptyChatSnapshot 的 6 个 JSONL 用例。
 *
 * 变异自证（在 /tmp 沙箱里改坏 src/main/acp/chatStore.ts，不得改本仓库；已实跑 8/8 全红）：
 *   M1 追加后不更新 sizeAtMeta          → C2（meta.sizeAtMeta !== 文件大小）
 *   M2 keepEnd = min(H,T) 改成 keepEnd=H → C3 的 H>T 边界（itemCount 落盘即错；注意 meta 必须在
 *                                        loadChatItems 之前断言，否则自愈会掩盖）
 *   M3 completeness 只折叠窗口            → C2 / C8（meta.completeness !== 整份度量）
 *   M4 尾部倒读少读一个换行              → C6 的 tail 条数 + C2/C3/C4/C5-a/C5-e（尾读全链）
 *   M5 迁移先删旧 .json 再写 tmp          → C5-d（惰性迁移）+ C5-f（migrateLegacyChatFile）
 *   M6 搜索文件列举只认 .json             → 双格式搜索等价 + 超大 JSONL 命中 + C11 搜索
 *   M7 读路径对坏行 throw 而非跳过         → C4 / C4-b（中间坏行）
 *   M8 用 split(/\n|\u2028/) 之类切行     → C1 U+2028 往返
 * 返工轮补测（同样在 /tmp 沙箱，5/5 全红）：
 *   M19 writeJsonlFull 后、verifyJsonlFile 前 rmSync(legacyJson) → C5-g
 *   M20 searchJsonlFile 恢复写死的 4097 读取窗口                 → C12 + C13（搜索静默漏命中）
 *   M21 readMetaFromFd 恢复 64KB 硬上限                          → C13 + C12
 *   M22 写入侧去掉 title 截断                                    → C14 + C12
 *   M23 migrateOneSync「情况 1」不比 updatedAt/itemCount          → C5-h
 *
 * 用法：node scripts/acp-chatstore-selftest.mjs（仓库根目录，无需构建）
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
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

function bundle(entry, outFile, userDataDir = userData) {
  const electronStub = join(work, `electron.stub.${userDataDir === userData ? 'main' : 'jsonl'}.cjs`)
  writeFileSync(
    electronStub,
    `module.exports = { app: { getPath: () => ${JSON.stringify(userDataDir)} } }\n`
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

/** 用一份 items 拼出「自建 JSONL 内容」（不依赖被测实现）：定宽 meta 行 + 一行一 item */
function buildJsonlText(sessionId, items, opts = {}) {
  const width = opts.width ?? 2048
  const lines = items.map((item) => JSON.stringify(item))
  const itemsBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
  const base = {
    $mir: 'acp-chat',
    v: 1,
    sessionId,
    agentId: opts.agentId ?? 'mir-harness',
    agentName: opts.agentName ?? 'MIR Harness',
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    createdAt: opts.createdAt ?? 1000,
    updatedAt: opts.updatedAt ?? 1000,
    itemCount: items.length,
    sizeAtMeta: 0,
    completeness: opts.completeness ?? foldCompletenessOf(items),
    instanceId: opts.instanceId ?? 'selftest-writer',
    instancePid: 1111
  }
  let w = Math.max(64, width)
  let metaJson = ''
  for (;;) {
    const draft = { ...base, sizeAtMeta: w + itemsBytes }
    metaJson = JSON.stringify(draft)
    if (Buffer.byteLength(metaJson) <= w - 1) break
    w *= 2
  }
  const head = Buffer.alloc(w, 0x20)
  head.write(metaJson, 0, Buffer.byteLength(metaJson), 'utf8')
  head[w - 1] = 0x0a
  return { text: Buffer.concat([head, Buffer.from(lines.map((l) => l + '\n').join(''), 'utf8')]), width: w }
}

/** 自测侧的 completeness 折叠（与 shared/chatCompleteness 同口径，但独立实现，避免「自己验自己」） */
function foldCompletenessOf(items) {
  let messageCount = 0
  let toolCount = 0
  let totalChars = 0
  for (const item of items) {
    if (!item) continue
    if (item.kind === 'user' || item.kind === 'agent' || item.kind === 'thought') {
      messageCount += 1
      totalChars += item.text?.length ?? 0
    } else if (item.kind === 'tool') {
      toolCount += 1
      const content = item.toolCall?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block &&
            block.type === 'content' &&
            block.content?.type === 'text' &&
            typeof block.content.text === 'string'
          ) {
            totalChars += block.content.text.length
          }
        }
      }
    }
  }
  return { messageCount, toolCount, totalChars }
}

/** 写一个 JSONL 会话快照（自建序列化，不调被测实现） */
function writeChatJsonl(sessionId, items, opts = {}) {
  const dir = opts.dir ?? chatsDir
  const { text, width } = buildJsonlText(sessionId, items, opts)
  writeFileSync(join(dir, `${sessionId}.jsonl`), text)
  return width
}

/** 读一个 JSONL 文件的 meta（按首个 0x0A 切首行，尾部空格填充由 trim 吃掉） */
function readMetaOf(filePath) {
  const buf = readFileSync(filePath)
  const nl = buf.indexOf(0x0a)
  return { meta: JSON.parse(buf.toString('utf8', 0, nl).trim()), width: nl + 1, buf }
}

/** 原地改写 meta 行（宽度不变，靠空格填充吸收长度变化） */
function rewriteMeta(filePath, patch) {
  const { meta, width, buf } = readMetaOf(filePath)
  const next = { ...meta, ...patch }
  const json = JSON.stringify(next)
  const line = Buffer.alloc(width, 0x20)
  line.write(json, 0, Buffer.byteLength(json), 'utf8')
  line[width - 1] = 0x0a
  writeFileSync(filePath, Buffer.concat([line, buf.subarray(width)]))
  return next
}

try {
  /* ------------------------------ F6 chatStore ------------------------------ */
  const chatStore = bundle('src/main/acp/chatStore.ts', join(work, 'chatStore.cjs'))

  // 完整性度量的「真值 oracle」用它算（不调被测实现，也不自造度量口径）
  const completenessMod = bundle('src/shared/chatCompleteness.ts', join(work, 'chatCompleteness.cjs'))
  const measureCompleteness = completenessMod.measureChatCompleteness

  // 第二个 userData：只放 JSONL 孪生文件，用来做「同一份数据、两种格式」的搜索等价对照
  const jsonlUserData = join(work, 'userDataJsonl')
  const jsonlChatsDir = join(jsonlUserData, 'acp-chats')
  mkdirSync(jsonlChatsDir, { recursive: true })
  const chatStoreJ = bundle('src/main/acp/chatStore.ts', join(work, 'chatStoreJ.cjs'), jsonlUserData)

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

  /* ------------------- JSONL ↔ legacy 双格式搜索等价对照 ------------------- */
  // 用 legacy 里已写好的 s-* 文件派生 jsonl 孪生文件（同一份 items，只换格式），
  // 然后逐条查询比对「命中集合」与「snippet 逐字符相同」。
  const twinIds = [
    's-quote',
    's-newline',
    's-cjk',
    's-accents',
    's-backslash',
    's-regex',
    's-emoji',
    's-empty',
    's-tool'
  ]
  for (const sid of twinIds) {
    const legacy = JSON.parse(readFileSync(join(chatsDir, `${sid}.json`), 'utf-8'))
    writeChatJsonl(sid.replace(/^s-/, 'j-'), legacy.items, {
      dir: jsonlChatsDir,
      title: legacy.title,
      cwd: legacy.cwd,
      updatedAt: legacy.updatedAt
    })
  }
  // s-big（>4MB 跨 2MB 块边界）的 JSONL 孪生：同一个巨型 item，走「行对齐分块预筛」路径
  const bigLegacy = JSON.parse(readFileSync(join(chatsDir, 's-big.json'), 'utf-8'))
  writeChatJsonl('j-big', bigLegacy.items, { dir: jsonlChatsDir, updatedAt: 1000 })

  await check('超大 JSONL 文件跨分块边界的关键词能被搜到', async () => {
    const res = await chatStoreJ.searchChatItems(BOUNDARY_MARKER)
    assert.deepEqual(res.map((r) => r.sessionId), ['j-big'])
  })

  for (const q of queries) {
    await check(`JSONL 与 legacy 搜索等价：${JSON.stringify(q)}`, async () => {
      const legacyRes = await chatStore.searchChatItems(q)
      const jsonlRes = await chatStoreJ.searchChatItems(q)
      assert.deepEqual(
        jsonlRes.map((r) => r.sessionId.replace(/^j-/, 's-')).sort(),
        [...expectHits[q]].sort()
      )
      // 命中集合一致 + snippet 逐字符一致
      const legacySnippets = new Map(legacyRes.map((r) => [r.sessionId, r.snippet]))
      for (const hit of jsonlRes) {
        const legacySid = hit.sessionId.replace(/^j-/, 's-')
        assert.equal(hit.snippet, legacySnippets.get(legacySid), `snippet 不一致：${legacySid}`)
      }
      const map = await chatStoreJ.searchChatContentsMap(q)
      assert.deepEqual(
        [...map.keys()].map((k) => k.replace(/^j-/, 's-')).sort(),
        [...expectHits[q]].sort()
      )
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

  /* ------------------------ JSONL 存储格式（C1–C11） ------------------------ */

  const itemsOf = (prefix, n, extra = {}) =>
    Array.from({ length: n }, (_, i) => ({
      kind: i % 2 ? 'agent' : 'user',
      id: `${prefix}-${i}`,
      at: i,
      text: `${prefix} text ${i}`,
      ...(typeof extra === 'function' ? extra(i) : extra)
    }))

  await check('C1 格式往返：定宽 meta + 一行一 item，控制字符/U+2028/emoji 逐字符还原', async () => {
    const texts = [
      'plain',
      'line1\nline2\r\nline3',
      'tab\there',
      'quote " and backslash \\ and slash /',
      'sep \u2028 and \u2029 inside',
      'emoji 😀🎉 中文测试',
      'ctrl \u0000 and \u001f and \u007f'
    ]
    const items = texts.map((text, i) => ({
      kind: i % 2 ? 'agent' : 'user',
      id: `c1-${i}`,
      at: i,
      text
    }))
    chatStore.saveChatItems({ sessionId: 'c1-roundtrip', agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, 'c1-roundtrip.jsonl')
    const buf = readFileSync(p)
    // 行数 = 1 meta + N items；每个 0x0A 都只出现在行尾（正文里的换行已被 JSON 转义）
    let nlCount = 0
    for (const byte of buf) if (byte === 0x0a) nlCount += 1
    assert.equal(nlCount, items.length + 1)
    const text = buf.toString('utf8')
    assert.ok(text.endsWith('\n'))
    const lines = text.slice(0, -1).split('\n')
    assert.equal(lines.length, items.length + 1)
    const meta = JSON.parse(lines[0].trim())
    assert.equal(meta.$mir, 'acp-chat')
    assert.equal(meta.v, 1)
    assert.equal(meta.itemCount, items.length)
    assert.equal(meta.sizeAtMeta, buf.length)
    assert.ok(lines[0].length === 2048 - 1, '首行应按 2048 定宽（去掉结尾换行后 2047 字节）')
    for (let i = 1; i < lines.length; i += 1) JSON.parse(lines[i]) // 每行都是完整 JSON
    const loaded = chatStore.loadChatItems('c1-roundtrip')
    assert.equal(loaded.items.length, items.length)
    for (let i = 0; i < items.length; i += 1) {
      assert.equal(loaded.items[i].text, items[i].text, `第 ${i} 条正文应逐字符相同`)
      assert.equal(lines[i + 1], JSON.stringify(loaded.items[i]), '应为一字段序不变的「一行一 item」')
    }
    // U+2028 / U+2029 原样落盘但绝不含 0x0A 字节（用行分隔符正则切行的实现会在这里被切断）
    assert.ok(buf.includes(Buffer.from([0xe2, 0x80, 0xa8])))
  })

  await check('C2 纯追加（Mode A）：原 item 区字节不变 + itemCount/sizeAtMeta 正确', async () => {
    const sid = 'c2-append'
    const items = itemsOf('c2', 20)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    const buf0 = readFileSync(p)
    const width0 = buf0.indexOf(0x0a) + 1
    const itemZone0 = Buffer.from(buf0.subarray(width0))
    const sha0 = createHash('sha256').update(itemZone0).digest('hex')
    const size0 = buf0.length

    const tail = chatStore.loadChatItemsWindow(sid, { tail: 18 })
    assert.equal(tail.from, 2)
    const winItems = [
      ...tail.items,
      { kind: 'user', id: 'c2-new1', at: 100, text: 'c2 new one' },
      { kind: 'agent', id: 'c2-new2', at: 101, text: 'c2 new two' }
    ]
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: winItems,
      preserveHeadCount: tail.from
    })
    const buf1 = readFileSync(p)
    const width1 = buf1.indexOf(0x0a) + 1
    assert.equal(width1, width0, '首行宽度不应变化')
    assert.ok(buf1.length > size0, '文件应变长')
    const itemZone1 = Buffer.from(buf1.subarray(width1))
    assert.ok(
      itemZone1.subarray(0, itemZone0.length).equals(itemZone0),
      '原 item 区字节必须是新 item 区的前缀（纯追加，未重写头部）'
    )
    assert.equal(createHash('sha256').update(itemZone1.subarray(0, itemZone0.length)).digest('hex'), sha0)
    const { meta: meta1 } = readMetaOf(p)
    assert.equal(meta1.itemCount, 22)
    assert.equal(meta1.sizeAtMeta, buf1.length)
    const all = chatStore.loadChatItems(sid)
    assert.equal(all.items.length, 22)
    assert.equal(all.items[19].id, 'c2-19')
    assert.equal(all.items[20].id, 'c2-new1')
    assert.equal(all.items[21].id, 'c2-new2')
    assert.deepEqual(meta1.completeness, measureCompleteness(all.items))
  })

  await check('C3 preserveHeadCount 四边界与旧公式 disk.slice(0,H) ++ W 逐项一致', async () => {
    const cases = [
      ['H=0', 0, 10, 4],
      ['0<H<T', 4, 10, 5],
      ['H=T', 10, 10, 3],
      ['H>T', 14, 10, 2]
    ]
    for (const [label, H, diskN, winN] of cases) {
      const sid = `c3-${label.replace(/[^a-zA-Z0-9]/g, '')}`
      const disk = itemsOf('d', diskN)
      chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items: disk })
      const W = Array.from({ length: winN }, (_, i) => ({
        kind: 'agent',
        id: `w${i}`,
        at: 100 + i,
        text: `w${i}`
      }))
      // 旧实现的语义：items = disk.slice(0, H) ++ W（slice 自动 clamp，H>T 时与旧实现同样产生重复）
      const expected = [...disk.slice(0, H), ...W]
      chatStore.saveChatItems({
        sessionId: sid,
        agentId: 'a',
        agentName: 'A',
        items: W,
        preserveHeadCount: H
      })
      // 注意：meta 要在「任何读路径」之前断言 —— loadChatItems 的 completeness/itemCount 自愈
      // 会把 meta 改回真值，从而掩盖「写完就没写对」的缺陷（见变异 M2 / M3）
      const { meta } = readMetaOf(join(chatsDir, `${sid}.jsonl`))
      assert.equal(meta.itemCount, expected.length, `${label} itemCount（落盘即真值）`)
      assert.deepEqual(meta.completeness, measureCompleteness(expected), `${label} completeness（落盘即真值）`)
      const got = chatStore.loadChatItems(sid)
      assert.deepEqual(got.items, expected, `${label} 逐项不一致`)
    }
  })

  await check('C4 半行恢复：读不抛错且不返回半行，写后裁掉半行并修正 meta（幂等）', async () => {
    const sid = 'c4-half'
    const items = itemsOf('c4', 6)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    appendFileSync(p, '{"kind":"agent","id":"half"', 'utf8') // 尾部半行（无换行）
    const win = chatStore.loadChatItemsWindow(sid, { tail: 3 })
    assert.equal(win.items.length, 3)
    assert.ok(!win.items.some((i) => i.id === 'half'), '半行不应被返回')
    const full = chatStore.loadChatItems(sid)
    assert.equal(full.items.length, 6)
    // 下一次保存：裁掉半行，meta 水位与 itemCount 修正
    const writeTail = () => {
      const cur = chatStore.loadChatItemsWindow(sid, { tail: 2 })
      chatStore.saveChatItems({
        sessionId: sid,
        agentId: 'a',
        agentName: 'A',
        items: cur.items,
        preserveHeadCount: 4
      })
      return chatStore.loadChatItems(sid)
    }
    const first = writeTail()
    const buf = readFileSync(p)
    assert.equal(buf[buf.length - 1], 0x0a, '尾部半行必须被裁掉（文件以换行结尾）')
    const { meta } = readMetaOf(p)
    assert.equal(meta.sizeAtMeta, buf.length, 'sizeAtMeta 必须等于真实文件大小')
    assert.equal(meta.itemCount, 6, 'itemCount = H(4) + 窗口(2)')
    assert.equal(meta.itemCount, first.items.length)
    assert.equal(first.items.length, 6)
    // 幂等：再存一次，内容与行数不变（只有 updatedAt 变）
    const linesBefore = buf.toString('utf8').split('\n').length
    const second = writeTail()
    const buf2 = readFileSync(p)
    assert.equal(buf2.toString('utf8').split('\n').length, linesBefore, '重复保存不应产生新行')
    assert.deepEqual(second.items, first.items)
    const meta2 = readMetaOf(p).meta
    assert.equal(meta2.sizeAtMeta, buf2.length)
    assert.equal(meta2.itemCount, 6)
  })

  await check('C4-b 中间坏行：读路径一律跳过、不抛错（变异 M7 自证入口）', async () => {
    const sid = 'c4-badline'
    const items = itemsOf('c4b', 6)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    const { buf, width } = readMetaOf(p)
    const body = buf.subarray(width)
    // 在 item 区中间插入一条「完整但无法解析」的行（带换行，repair 不会裁掉它）
    const lines = body.toString('utf8').slice(0, -1).split('\n')
    lines.splice(3, 0, '{not-json-at-all')
    writeFileSync(p, Buffer.concat([buf.subarray(0, width), Buffer.from(lines.join('\n') + '\n', 'utf8')]))
    // 全量读：6 条有效 item 全部拿到，坏行被跳过，不抛错
    const full = chatStore.loadChatItems(sid)
    assert.equal(full.items.length, 6)
    assert.deepEqual(
      full.items.map((i) => i.id),
      items.map((i) => i.id)
    )
    // 窗口读：同样不抛错（坏行落在窗口里时只少一条，下标自洽）
    const win = chatStore.loadChatItemsWindow(sid, { tail: 3 })
    assert.ok(win && win.items.length >= 2, `窗口读不应抛错，实际 ${win?.items?.length}`)
    assert.equal(chatStore.loadChatItemsWindow(sid, { tail: 6 }).items.length, 5)
  })

  await check('C5-a 写路径惰性迁移：只放 legacy .json → 保存后写 JSONL、内容等价、旧文件删除', async () => {
    const sid = 'c5-lazy'
    const legacyItems = itemsOf('c5', 7, (i) => (i === 3 ? { streaming: true } : {}))
    writeChat(sid, legacyItems.map((i) => i.text))
    // 上面 writeChat 生成的是 i0..i6 的简单 items；用真实快照再覆盖一次以带上 streaming 标记
    writeFileSync(
      join(chatsDir, `${sid}.json`),
      JSON.stringify({
        sessionId: sid,
        agentId: 'mir-harness',
        agentName: 'MIR Harness',
        updatedAt: 4321,
        items: legacyItems
      }),
      'utf-8'
    )
    // 渲染进程只回写尾部窗口（preserveHeadCount=4），头部必须来自旧文件
    const W = [
      ...legacyItems.slice(4).map((i) => ({ ...i, streaming: false })),
      { kind: 'user', id: 'c5-new', at: 99, text: 'c5 new item' }
    ]
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      items: W,
      preserveHeadCount: 4
    })
    assert.equal(existsSync(join(chatsDir, `${sid}.json`)), false, '旧 .json 应已被删除')
    assert.equal(existsSync(join(chatsDir, `${sid}.jsonl`)), true, '应生成 .jsonl')
    const loaded = chatStore.loadChatItems(sid)
    const expected = [...legacyItems.slice(0, 4), ...W]
    assert.equal(loaded.items.length, 8)
    assert.deepEqual(
      loaded.items.map((i) => i.id),
      expected.map((i) => i.id)
    )
    // 头部（disk[0,H)）按旧实现语义原样保留字节，窗口部分（本次写的那几条）不应残留 streaming 标记
    assert.ok(
      loaded.items.slice(4).every((i) => i.streaming !== true),
      '本次写入的窗口条目不应残留 streaming 标记'
    )
    const { meta } = readMetaOf(join(chatsDir, `${sid}.jsonl`))
    assert.equal(meta.itemCount, 8)
    assert.equal(meta.sizeAtMeta, statSync(join(chatsDir, `${sid}.jsonl`)).size)
    assert.equal(meta.updatedAt > 4321, true)
    // 再存一次不产生重复行
    const again = chatStore.loadChatItemsWindow(sid, { tail: 8 })
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      items: again.items,
      preserveHeadCount: 0
    })
    assert.equal(chatStore.loadChatItems(sid).items.length, 8)
  })

  await check('C5-b 迁移幂等：rename 后删旧前中断（两格式共存）→ 读优先 .jsonl，再迁移清理旧文件', async () => {
    const sid = 'c5-both'
    const items = itemsOf('c5b', 5)
    writeChat(sid, items.map((i) => i.text)) // legacy
    writeChatJsonl(sid, items) // 合法 .jsonl（模拟 rename 之后、rmSync 之前崩溃）
    const loaded = chatStore.loadChatItems(sid)
    assert.deepEqual(
      loaded.items.map((i) => i.id),
      items.map((i) => i.id),
      '两格式共存时读路径必须优先 .jsonl'
    )
    assert.equal(chatStore.migrateLegacyChatFile(sid), true)
    assert.equal(existsSync(join(chatsDir, `${sid}.json`)), false, '幂等收尾应删掉旧文件')
    assert.equal(existsSync(join(chatsDir, `${sid}.jsonl`)), true)
    // 重复调用无副作用
    assert.equal(chatStore.migrateLegacyChatFile(sid), true)
    assert.equal(existsSync(join(chatsDir, `${sid}.json`)), false)
    assert.equal(chatStore.loadChatItems(sid).items.length, 5)
  })

  await check('C5-c 损坏的新格式回退旧格式（读路径双读兼容）', async () => {
    const sid = 'c5-corrupt-jsonl'
    const items = itemsOf('c5c', 3)
    writeChat(sid, items.map((i) => i.text))
    writeFileSync(join(chatsDir, `${sid}.jsonl`), '{"$mir":"acp-chat","v":1, broken', 'utf-8')
    const loaded = chatStore.loadChatItems(sid)
    assert.equal(loaded?.items.length, 3, '损坏 .jsonl 应回退读 legacy .json')
    const win = chatStore.loadChatItemsWindow(sid, { tail: 2 })
    assert.equal(win?.items.length, 2)
    // 二进制垃圾的新格式（连首行都切不出来）同样回退
    writeFileSync(join(chatsDir, `${sid}.jsonl`), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    assert.equal(chatStore.loadChatItems(sid)?.items.length, 3)
    // 搜索也应能命中 legacy
    const res = await chatStore.searchChatItems('c5c text 1')
    assert.ok(res.some((r) => r.sessionId === sid))
  })

  await check('C5-d 迁移失败时旧 .json 绝不先删（硬不变量 I4 / 变异 M5 自证入口）', async () => {
    const sid = 'c5-blocked'
    writeChat(sid, ['blocked-marker-one', 'blocked-marker-two'])
    const legacyPath = join(chatsDir, `${sid}.json`)
    // 用「同名目录占位」让 <sid>.jsonl.tmp 无法被写入（openSync EISDIR）
    mkdirSync(join(chatsDir, `${sid}.jsonl.tmp`))
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      items: [{ kind: 'user', id: 'blk', at: 1, text: 'blocked-marker-new' }]
    })
    assert.equal(existsSync(legacyPath), true, '旧 .json 必须还在（任何异常分支都不删旧文件）')
    assert.equal(existsSync(join(chatsDir, `${sid}.jsonl`)), false, '迁移失败不应留下 .jsonl')
    // 退回旧格式落盘，本次保存的内容不丢
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf-8'))
    assert.equal(legacy.items.length, 1)
    assert.equal(legacy.items[0].text, 'blocked-marker-new')
    rmSync(join(chatsDir, `${sid}.jsonl.tmp`), { recursive: true, force: true })
  })

  await check('C5-f 迁移器写失败时保留旧 .json（migrateLegacyChatFile / 变异 M5 自证入口）', async () => {
    const sid = 'c5-mig-blocked'
    writeChat(sid, ['mig-blocked-one', 'mig-blocked-two'])
    const legacyPath = join(chatsDir, `${sid}.json`)
    // 目录占位让 <sid>.jsonl.tmp 写不进去 → 迁移失败分支
    mkdirSync(join(chatsDir, `${sid}.jsonl.tmp`))
    assert.equal(chatStore.migrateLegacyChatFile(sid), false, '迁移应失败')
    assert.equal(existsSync(legacyPath), true, '迁移失败后旧 .json 必须还在')
    assert.equal(existsSync(join(chatsDir, `${sid}.jsonl`)), false)
    rmSync(join(chatsDir, `${sid}.jsonl.tmp`), { recursive: true, force: true })
    // 障碍移除后同一文件可正常迁移（失败可重试）
    assert.equal(chatStore.migrateLegacyChatFile(sid), true)
    assert.equal(existsSync(legacyPath), false)
    assert.equal(chatStore.loadChatItems(sid).items.length, 2)
  })

  await check('C5-e 孤儿 .jsonl.tmp 残留不影响读；migrateLegacyChatFiles 报告与跳过热文件', async () => {
    const sid = 'c5-orphan'
    const items = itemsOf('c5e', 4)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    writeFileSync(join(chatsDir, `${sid}.jsonl.tmp`), '{"garbage', 'utf-8')
    assert.equal(chatStore.loadChatItems(sid)?.items.length, 4)
    assert.equal(chatStore.loadChatItemsWindow(sid, { tail: 4 })?.items.length, 4)
    // 迁移器：热文件（mtime 刚刚）跳过；老文件（mtime 很久以前）迁移
    const hotSid = 'c5-hot'
    const coldSid = 'c5-cold'
    writeChat(hotSid, ['hot file content'])
    writeChat(coldSid, ['cold file content'])
    const old = Date.now() - 10 * 60 * 1000
    const { utimesSync } = await import('node:fs')
    utimesSync(join(chatsDir, `${coldSid}.json`), old / 1000, old / 1000)
    const report = await chatStore.migrateLegacyChatFiles({ limitFiles: 50, budgetMs: 5000 })
    assert.ok(report.scanned > 0)
    assert.ok(report.migrated >= 1, `应至少迁移 1 个（cold），实际 ${JSON.stringify(report)}`)
    assert.ok(report.skipped >= 1, '热文件应被跳过')
    assert.equal(existsSync(join(chatsDir, `${coldSid}.jsonl`)), true)
    assert.equal(existsSync(join(chatsDir, `${coldSid}.json`)), false)
    assert.equal(existsSync(join(chatsDir, `${hotSid}.json`)), true, '热文件的旧格式应保留')
    assert.equal(chatStore.loadChatItems(coldSid).items[0].text, 'cold file content')
  })

  await check('C5-g 写完 tmp 后校验不通过时也不得删旧 .json（变异 M19 自证入口）', async () => {
    const sid = 'c5-verify-fail'
    writeChat(sid, ['verify-fail-one', 'verify-fail-two'])
    const legacyPath = join(chatsDir, `${sid}.json`)
    const jsonlPath = join(chatsDir, `${sid}.jsonl`)
    // 让「tmp 完整写完、但校验不通过」：旧 .json 的最后一条是个数组（JSON.stringify 合法，
    // measureChatCompleteness 不抛错，但 parseItemLine 判为非对象 → verifyJsonlFile 的末行校验失败）
    writeFileSync(
      legacyPath,
      JSON.stringify({
        sessionId: sid,
        agentId: 'mir-harness',
        agentName: 'MIR Harness',
        updatedAt: 9999,
        items: [{ kind: 'user', id: 'vf-1', at: 1, text: 'verify-fail-one' }, [1, 2]]
      }),
      'utf-8'
    )
    assert.equal(chatStore.migrateLegacyChatFile(sid), false, '校验不通过时迁移应返回 false')
    assert.equal(existsSync(legacyPath), true, '旧 .json 必须还在（写 tmp 成功、校验失败也不得先删旧文件）')
    assert.equal(existsSync(jsonlPath), false, '未通过校验的 .jsonl 不得发布')
  })

  await check('C5-h 降级期间旧版写入的新 .json 不得被幂等收尾删掉（N3 回归网）', async () => {
    const sid = 'c5-downgrade'
    const oldItems = itemsOf('c5h', 10)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items: oldItems })
    const jsonlPath = join(chatsDir, `${sid}.jsonl`)
    const legacyPath = join(chatsDir, `${sid}.json`)
    // 降级到旧版本：旧代码只读/写 .json，写出 12 条更新的对话
    const newerItems = [
      ...oldItems.map((it) => ({ ...it })),
      { kind: 'user', id: 'c5h-new-1', at: 100, text: 'downgrade-new-item-1' },
      { kind: 'user', id: 'c5h-new-2', at: 101, text: 'downgrade-new-item-2' }
    ]
    writeFileSync(
      legacyPath,
      JSON.stringify({
        sessionId: sid,
        agentId: 'a',
        agentName: 'A',
        updatedAt: Date.now() + 60_000,
        items: newerItems
      }),
      'utf-8'
    )
    assert.equal(chatStore.migrateLegacyChatFile(sid), true, '应走正式迁移（以更新/更多的 .json 为准）')
    assert.equal(existsSync(legacyPath), false, '迁移成功后旧 .json 应删除')
    const loaded = chatStore.loadChatItems(sid)
    assert.equal(loaded.items.length, 12, `迁移后应有 12 条（不得被旧 .jsonl 的 10 条覆盖），实际 ${loaded.items.length}`)
    assert.equal(loaded.items[11].id, 'c5h-new-2')
    assert.equal(chatStore.loadChatItemsWindow(sid, { tail: 2 }).items[1].text, 'downgrade-new-item-2')
    assert.equal(readMetaOf(jsonlPath).meta.itemCount, 12)
    // 旧 .json 只多了条数、updatedAt 更旧 → 同样不得丢数据
    const sid2 = 'c5-downgrade-count'
    chatStore.saveChatItems({ sessionId: sid2, agentId: 'a', agentName: 'A', items: itemsOf('c5h2', 4) })
    writeFileSync(
      join(chatsDir, `${sid2}.json`),
      JSON.stringify({
        sessionId: sid2,
        agentId: 'a',
        agentName: 'A',
        updatedAt: 1,
        items: itemsOf('c5h2', 6)
      }),
      'utf-8'
    )
    assert.equal(chatStore.migrateLegacyChatFile(sid2), true)
    assert.equal(chatStore.loadChatItems(sid2).items.length, 6, '条数更多的旧 .json 必须胜出')
  })

  await check('C6 尾部倒读正确性：tail ∈ {1,2,7,500,999} / 区间 / completeness（I6）', async () => {
    const sid = 'c6-tail'
    const N = 300
    const all = itemsOf('c6', N, (i) => {
      if (i === 150) return { text: '巨型条目 ' + 'X'.repeat(1024 * 1024) }
      if (i % 37 === 0) return { text: `cjk 中文 emoji 😀 段落 ${i}` }
      return {}
    })
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items: all })
    const expectedCompleteness = measureCompleteness(all)
    for (const tail of [1, 2, 7, 500, 999]) {
      const win = chatStore.loadChatItemsWindow(sid, { tail })
      const from = Math.max(0, N - tail)
      assert.equal(win.total, N, `tail=${tail} total`)
      assert.equal(win.from, from, `tail=${tail} from`)
      assert.deepEqual(win.items, all.slice(from), `tail=${tail} items`)
      assert.deepEqual(win.completeness, expectedCompleteness, `tail=${tail} completeness（整份，不是窗口）`)
    }
    const ranges = [
      [0, 10],
      [5, 5],
      [290, 300],
      [0, 300],
      [10, 5],
      [999, 1000]
    ]
    for (const [rawFrom, rawTo] of ranges) {
      const from = Math.min(Math.max(0, rawFrom), N)
      let to = Math.min(Math.max(0, rawTo), N)
      if (to < from) to = from
      const win = chatStore.loadChatItemsWindow(sid, { from: rawFrom, to: rawTo })
      assert.equal(win.from, from, `range(${rawFrom},${rawTo}) from`)
      assert.deepEqual(win.items, all.slice(from, to), `range(${rawFrom},${rawTo}) items`)
      assert.equal(win.items.length, to - from)
      assert.deepEqual(win.completeness, expectedCompleteness, `range(${rawFrom},${rawTo}) completeness`)
    }
    // 全量读与窗口读口径一致
    const full = chatStore.loadChatItems(sid)
    assert.deepEqual(full.items, all)
    assert.deepEqual(measureCompleteness(full.items), expectedCompleteness)
  })

  await check('C7 completeness 自愈：篡改 meta 后全量读路径改回真值', async () => {
    const sid = 'c7-heal'
    const items = itemsOf('c7', 8)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    const truth = measureCompleteness(items)
    const { meta } = readMetaOf(p)
    assert.deepEqual(meta.completeness, truth)
    // 手动把 totalChars 改错（宽度不变，sizeAtMeta 保持不变）
    const tampered = rewriteMeta(p, {
      completeness: { ...truth, totalChars: truth.totalChars + 7 }
    })
    assert.equal(tampered.completeness.totalChars, truth.totalChars + 7)
    assert.equal(statSync(p).size, readMetaOf(p).meta.sizeAtMeta, '篡改后水位仍一致（走自愈而非 repair）')
    const full = chatStore.loadChatItems(sid)
    assert.equal(full.items.length, 8)
    assert.deepEqual(readMetaOf(p).meta.completeness, truth, '全量读路径应把 completeness 改回真值')
    assert.deepEqual(chatStore.loadChatItemsWindow(sid, { tail: 2 }).completeness, truth)
  })

  await check('C8 水位漂移自愈：尾部垃圾/半行 + sizeAtMeta 被改小 → 下次写入修复', async () => {
    const sid = 'c8-drift'
    const items = itemsOf('c8', 6)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    // (a) 追加半行垃圾
    appendFileSync(p, '{"kind":"agent","id":"half', 'utf8')
    // 空窗口 + preserveHeadCount=T：语义上「磁盘原样保留」（旧公式 disk.slice(0,T) ++ [] ）
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [],
      preserveHeadCount: 6
    })
    const buf1 = readFileSync(p)
    assert.equal(buf1[buf1.length - 1], 0x0a)
    assert.equal(buf1.length < statSync(p).size, false)
    const meta1 = readMetaOf(p).meta
    assert.equal(meta1.sizeAtMeta, buf1.length)
    assert.equal(meta1.itemCount, 6)
    // 半行必须已被裁掉（真实大小 == 6 行 + meta 行，而不是 6 行 + meta + 半个 JSON）
    const lineCount = buf1.toString('utf8').split('\n').filter((l) => l.length > 0).length
    assert.equal(lineCount, 7)
    // (b) 手工把 sizeAtMeta 改小 → 触发 repair，写回真实水位
    rewriteMeta(p, { sizeAtMeta: buf1.length - 10 })
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [],
      preserveHeadCount: 6
    })
    const buf2 = readFileSync(p)
    const meta2 = readMetaOf(p).meta
    assert.equal(meta2.sizeAtMeta, buf2.length, 'repair 后 sizeAtMeta 必须等于真实大小')
    assert.equal(meta2.itemCount, 6)
    assert.deepEqual(meta2.completeness, measureCompleteness(items))
    assert.equal(chatStore.loadChatItems(sid).items.length, 6)
  })

  await check('C9 多实例保护：活跃外部写者跳过保存；静默 >60s 抢占（原子整写）', async () => {
    const sid = 'c9-foreign'
    const items = itemsOf('c9', 4)
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const p = join(chatsDir, `${sid}.jsonl`)
    rewriteMeta(p, { instanceId: 'other-instance-uuid', updatedAt: Date.now() })
    const before = readFileSync(p)
    const beforeMeta = readMetaOf(p).meta
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [{ kind: 'user', id: 'c9-skip', at: 9, text: 'should be skipped' }]
    })
    const after = readFileSync(p)
    assert.ok(after.equals(before), '另一个实例是活跃写者时，本次保存必须被跳过（文件字节不变）')
    assert.equal(chatStore.loadChatItems(sid).items.length, 4)
    // 静默超过 60s → 抢占（Mode B2 原子整写，写者归属变成本进程）
    rewriteMeta(p, { instanceId: 'other-instance-uuid', updatedAt: Date.now() - 120_000 })
    const tail = chatStore.loadChatItemsWindow(sid, { tail: 4 })
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [...tail.items, { kind: 'agent', id: 'c9-preempt', at: 10, text: 'preempted' }],
      preserveHeadCount: 0
    })
    const meta2 = readMetaOf(p).meta
    assert.notEqual(meta2.instanceId, 'other-instance-uuid', '抢占后写者归属应换成本进程')
    assert.notEqual(meta2.instanceId, beforeMeta.instanceId)
    const loaded = chatStore.loadChatItems(sid)
    assert.equal(loaded.items.length, 5)
    assert.equal(loaded.items[4].id, 'c9-preempt')
    assert.equal(meta2.sizeAtMeta, statSync(p).size)
  })

  await check('C10 首行定宽变宽路径：手工 4096 宽文件仍能原地 pwrite；title 写入侧按字节截断', async () => {
    const sid = 'c10-wide'
    const items = itemsOf('c10', 4)
    // 首行变宽到 4096 的路径现在只能由「异常大 meta」（如 usage/metrics 膨胀）触发：
    // 用自建 4096 宽 JSONL 文件（不调被测写入）验证后续保存仍能原地 pwrite、不变宽、不重写 item 区。
    // 写者归属用本进程 INSTANCE_ID（先从被测实现落一个探针文件读出），避免被当成「外部活跃写者」跳过
    const probeSid = 'c10-probe'
    chatStore.saveChatItems({
      sessionId: probeSid,
      agentId: 'a',
      agentName: 'A',
      items: itemsOf('c10p', 1)
    })
    const ourInstanceId = readMetaOf(join(chatsDir, `${probeSid}.jsonl`)).meta.instanceId
    writeChatJsonl(sid, items, {
      width: 4096,
      instanceId: ourInstanceId,
      updatedAt: Date.now()
    })
    const p = join(chatsDir, `${sid}.jsonl`)
    const buf0 = readFileSync(p)
    const width0 = buf0.indexOf(0x0a) + 1
    assert.equal(width0, 4096, `首行宽度应为 4096，实际 ${width0}`)
    const itemZone0 = Buffer.from(buf0.subarray(width0))
    const tail = chatStore.loadChatItemsWindow(sid, { tail: 2 })
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [...tail.items, { kind: 'user', id: 'c10-new', at: 7, text: 'c10 appended' }],
      preserveHeadCount: tail.from
    })
    const buf1 = readFileSync(p)
    const width1 = buf1.indexOf(0x0a) + 1
    assert.equal(width1, width0, '后续保存不应改变首行宽度')
    const itemZone1 = Buffer.from(buf1.subarray(width1))
    assert.ok(
      itemZone1.subarray(0, itemZone0.length).equals(itemZone0),
      '4096 宽首行下仍应能原地 pwrite + 追加（原 item 区字节不变）'
    )
    assert.equal(readMetaOf(p).meta.itemCount, 5)
  })

  await check('C12 超长 title 四档（2050/2100/5000/70000）：写不抛错、读得回、搜得到（B1 回归网）', async () => {
    const needles = []
    for (const len of [2050, 2100, 5000, 70000]) {
      const sid = `c12-title-${len}`
      const items = itemsOf('c12', 5, (i) =>
        i === 2 ? { text: `c12-needle-${len} 正文命中` } : {}
      )
      chatStore.saveChatItems({
        sessionId: sid,
        agentId: 'a',
        agentName: 'A',
        title: 'T'.repeat(len),
        items
      })
      const p = join(chatsDir, `${sid}.jsonl`)
      const width = readFileSync(p).indexOf(0x0a) + 1
      assert.ok(width <= 4096, `title=${len} 首行应仍在 4096 内，实际 ${width}`)
      const full = chatStore.loadChatItems(sid)
      assert.equal(full?.items.length, 5, `title=${len} 全量读应得 5 条`)
      assert.deepEqual(full.items[2], items[2], `title=${len} item 正文不得被截断`)
      const win = chatStore.loadChatItemsWindow(sid, { tail: 3 })
      assert.equal(win?.items.length, 3, `title=${len} 尾窗读应得 3 条`)
      assert.deepEqual(win.items[2], items[4])
      assert.equal(await chatStore.hasNonEmptyChatSnapshot(sid), true, `title=${len} 应判非空`)
      const res = await chatStore.searchChatItems(`c12-needle-${len}`)
      assert.ok(
        res.some((r) => r.sessionId === sid),
        `title=${len} 的会话必须能被搜到（旧实现从 4097 起全部漏命中）`
      )
      // 同样的 title 写成「首行宽 meta」的历史/异常文件（绕过写入侧截断）也必须能搜到：
      // 搜索路径不得依赖写死的 4097 读取窗口（变异 M20 自证入口）
      const twinSid = `c12-twin-${len}`
      const twinItems = [
        { kind: 'user', id: 't0', at: 0, text: `c12-twin-needle-${len} 正文命中` }
      ]
      writeChatJsonl(twinSid, twinItems, {
        title: 'T'.repeat(len),
        width: Math.max(4100, len + 1024)
      })
      const twinWidth = readFileSync(join(chatsDir, `${twinSid}.jsonl`)).indexOf(0x0a) + 1
      assert.ok(twinWidth > 4097, `手工宽 meta 首行应 > 4097（实际 ${twinWidth}）`)
      const twinRes = await chatStore.searchChatItems(`c12-twin-needle-${len}`)
      assert.ok(
        twinRes.some((r) => r.sessionId === twinSid),
        `首行 ${twinWidth}B 的会话必须能被搜到（旧实现从 4097 起全部漏命中）`
      )
      needles.push(sid)
    }
    assert.equal(needles.length, 4)
  })

  await check('C13 读取侧无 4097 / 64KB 硬上限：手工超长 meta 首行 .jsonl 仍可读可搜', async () => {
    const cases = [
      { sid: 'c13-5000', width: 5000 },
      { sid: 'c13-70000', width: 70_000 },
      { sid: 'c13-200000', width: 200_000 }
    ]
    for (const { sid, width } of cases) {
      const items = itemsOf('c13', 4, (i) =>
        i === 1 ? { text: `c13-needle-${width}` } : {}
      )
      // 绕过写入侧截断，直接造一个首行很宽的历史/异常文件
      writeChatJsonl(sid, items, { width, title: 'W'.repeat(width - 600) })
      const p = join(chatsDir, `${sid}.jsonl`)
      assert.equal(readFileSync(p).indexOf(0x0a) + 1, width, '手工文件首行宽应等于指定值')
      const full = chatStore.loadChatItems(sid)
      assert.equal(full?.items.length, 4, `首行 ${width}B 的全量读应得 4 条（旧实现 64KB 以上全丢）`)
      assert.deepEqual(full.items[1], items[1])
      const win = chatStore.loadChatItemsWindow(sid, { tail: 2 })
      assert.equal(win?.items.length, 2, `首行 ${width}B 的尾窗读应得 2 条`)
      assert.equal(win.total, 4)
      const res = await chatStore.searchChatItems(`c13-needle-${width}`)
      assert.ok(
        res.some((r) => r.sessionId === sid),
        `首行 ${width}B 的会话必须能被搜到（旧实现 4097 起漏命中）`
      )
      // 写入侧仍能继续保存（不抛错、不丢已有内容）
      chatStore.saveChatItems({
        sessionId: sid,
        agentId: 'a',
        agentName: 'A',
        items: [...items, { kind: 'user', id: 'c13-new', at: 9, text: 'c13 appended' }],
        preserveHeadCount: 0
      })
      assert.equal(chatStore.loadChatItems(sid)?.items.length, 5, '追加后应有 5 条')
    }
  })

  await check('C14 title / agentName / cwd 写入侧按字节截断（不截半字符/代理对，不影响 item）', async () => {
    const sid = 'c14-truncate'
    const items = itemsOf('c14', 3)
    // 多字节 + 代理对：截断点必须落在完整 code point 边界
    const longTitle = '中文😀'.repeat(1000)
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'E'.repeat(5000),
      title: longTitle,
      cwd: '/' + 'c'.repeat(5000),
      items
    })
    const { meta, width } = readMetaOf(join(chatsDir, `${sid}.jsonl`))
    assert.ok(width <= 4096, `首行应仍 ≤ 4096，实际 ${width}`)
    assert.ok(Buffer.byteLength(meta.title, 'utf8') <= 1024, 'title 应被截到 ≤1024B')
    assert.ok(Buffer.byteLength(meta.agentName, 'utf8') <= 1024, 'agentName 应被截到 ≤1024B')
    assert.ok(Buffer.byteLength(meta.cwd, 'utf8') <= 1024, 'cwd 应被截到 ≤1024B')
    assert.ok(meta.title.endsWith('…'), '截断后应带省略号')
    assert.ok(meta.title.isWellFormed(), '截断后不得出现孤立代理项')
    assert.equal(meta.title, longTitle.slice(0, meta.title.length - 1) + '…', '应截在 code point 边界')
    const loaded = chatStore.loadChatItems(sid)
    assert.deepEqual(loaded.items, items, 'item 正文不受 meta 截断影响')
  })

  await check('C15 中间坏行下 loadChatItemsWindow 的 total/from 取自 meta（N4 已知限制可复现）', async () => {
    const sid = 'c15-badline'
    const items = itemsOf('c15', 5)
    const built = buildJsonlText(sid, items)
    // 把第 2 条 item 行换成不可解析内容（中间坏行）；长度保持逐字节相等，
    // 这样 sizeAtMeta 水位仍然成立（不会触发 repair 重算 itemCount），才能复现 N4 的口径差异
    const text = built.text.toString('utf8')
    const parts = text.split('\n')
    parts[2] = 'x'.repeat(Buffer.byteLength(parts[2], 'utf8'))
    writeFileSync(join(chatsDir, `${sid}.jsonl`), Buffer.from(parts.join('\n'), 'utf8'))
    const win = chatStore.loadChatItemsWindow(sid, { tail: 3 })
    assert.equal(win.total, 5, '窗口的 total 取自 meta.itemCount（全量读的自愈会改回 4，所以先读窗口）')
    assert.equal(win.items.length, 3, '窗口返回的条数按实际可解析行数')
    assert.equal(win.from, win.total - win.items.length, 'from = total - items.length 仍成立')
    const full = chatStore.loadChatItems(sid)
    assert.equal(full?.items.length, 4, '全量读跳过坏行并重算 → 4 条')
  })

  await check('C11 中等规模（3000 条 / ~2MB）冒烟：落盘 + 尾窗 + 搜索命中/未命中', async () => {
    const sid = 'c11-smoke'
    const N = 3000
    const items = itemsOf('c11', N, (i) =>
      i === 1234 ? { text: 'c11-needle-marker-here 中文命中' } : {}
    )
    const t0 = Date.now()
    chatStore.saveChatItems({ sessionId: sid, agentId: 'a', agentName: 'A', items })
    const writeMs = Date.now() - t0
    const p = join(chatsDir, `${sid}.jsonl`)
    const size = statSync(p).size
    assert.ok(size > 100_000, `应写出实质数据，实际 ${size}B`)
    const win = chatStore.loadChatItemsWindow(sid, { tail: 500 })
    assert.equal(win.total, N)
    assert.equal(win.from, N - 500)
    assert.equal(win.items.length, 500)
    assert.deepEqual(win.items[0], items[N - 500])
    assert.deepEqual(win.completeness, measureCompleteness(items))
    // 再存一次（窗口 = 磁盘尾部，纯追加 2 条）
    const t1 = Date.now()
    chatStore.saveChatItems({
      sessionId: sid,
      agentId: 'a',
      agentName: 'A',
      items: [...win.items, { kind: 'user', id: 'c11-tail', at: 1, text: 'c11 tail' }],
      preserveHeadCount: win.from
    })
    const appendMs = Date.now() - t1
    assert.equal(chatStore.loadChatItems(sid).items.length, N + 1)
    const hit = await chatStore.searchChatItems('c11-needle-marker-here')
    assert.ok(hit.some((r) => r.sessionId === sid), 'JSONL 大文件应能被搜到')
    const miss = await chatStore.searchChatItems('c11-no-such-marker-zzz')
    assert.ok(!miss.some((r) => r.sessionId === sid), '未命中不应返回该会话')
    console.log(
      `       (C11: ${size}B / ${N} items，首次整写 ${writeMs}ms，尾窗追加 ${appendMs}ms)`
    )
  })

  await check('deleteChatItems 同时清理 .jsonl / .json / .jsonl.tmp / .json.tmp', async () => {
    const sid = 'c-del-all'
    const base = join(chatsDir, sid)
    for (const suffix of ['.jsonl', '.json', '.jsonl.tmp', '.json.tmp']) {
      writeFileSync(`${base}${suffix}`, 'x', 'utf-8')
    }
    chatStore.deleteChatItems(sid)
    for (const suffix of ['.jsonl', '.json', '.jsonl.tmp', '.json.tmp']) {
      assert.equal(existsSync(`${base}${suffix}`), false, `${suffix} 应被删除`)
    }
    const left = readdirSync(chatsDir).filter((f) => f.startsWith(sid))
    assert.deepEqual(left, [])
  })

  await check('hasNonEmptyChatSnapshot 的 6 个 JSONL 用例', async () => {
    const nonEmpty = [{ kind: 'user', id: 'h1', at: 1, text: 'hi' }]
    writeChatJsonl('c-hn-nonempty', nonEmpty)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('c-hn-nonempty'), true)
    writeChatJsonl('c-hn-empty', [])
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('c-hn-empty'), false)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('c-hn-missing'), false)
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('../../etc/passwd'), false)
    // 损坏 meta（首行不是合法 JSON）→ false
    writeFileSync(
      join(chatsDir, 'c-hn-corrupt.jsonl'),
      '{not-json-at-all\n' + JSON.stringify(nonEmpty[0]) + '\n',
      'utf-8'
    )
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('c-hn-corrupt'), false)
    // meta 行宽 > 8KB（异常）→ 走「读足够字节再判」的兜底
    writeChatJsonl('c-hn-wide', nonEmpty, { width: 16 * 1024 })
    assert.equal(await chatStore.hasNonEmptyChatSnapshot('c-hn-wide'), true)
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
