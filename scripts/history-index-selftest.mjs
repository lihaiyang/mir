#!/usr/bin/env node
/**
 * MIR — 会话记录 SQLite 全文索引 + harness 历史检索/handoff 离线自测。
 *
 * 覆盖：
 *   T1  纯函数：toFtsText / buildFtsQuery / extractItemText（tool 正文在 toolCall.content）/ snippetAt
 *   T2  建索引 → FTS 命中（CJK 2 字、英文子串 hash∈rehash、tool 正文与标题）、kind 过滤、msg_index 口径
 *   T3  queryHistory 走索引 vs 走文件扫描：同一 query 的命中集合与 snippet 逐字符一致
 *   T4  幂等：重复索引不重复计数（action=unchanged，msg_count 不变）
 *   T5  增量：追加新行后只索引新增字节，旧命中仍在、新命中出现
 *   T6  原地重写检测：整写变短 → 全量重建（旧命中消失），无重复 msg_index
 *   T7  删除同步：notifyTranscriptDeleted 后三表清空、检索无残留
 *   T8  回退：禁用索引 / 库损坏 / 查询无法用 FTS 表达（纯标点）→ 结果与旧扫描一致
 *   T9  readAgentSpill：fromIndex/toIndex 新分支 + tool 正文兜底（不动旧分支语义）
 *   T10 injectCallerSessionId / stripCallerSessionId 纯函数
 *   T11 mir_handoff：normalizeHandoffInput / buildHandoffSeed / buildHandoffPlan / createHandoffTool 登记
 *
 * 运行：node scripts/history-index-selftest.mjs（无需先 build；纯 Node，node:sqlite 内置）
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')

const work = mkdtempSync(join(tmpdir(), 'mir-history-index-selftest-'))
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

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${label ?? 'eq'}: got ${a} expected ${b}`)
}

function bundle(entry, outFile, extraArgs = []) {
  execFileSync(
    esbuild,
    [
      join(repoRoot, entry),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`,
      '--log-level=warning',
      ...extraArgs
    ],
    { cwd: repoRoot, stdio: 'inherit' }
  )
  return require(outFile)
}

/* ------------------------------ 造 JSONL / JSON ------------------------------ */

function foldCompletenessOf(items) {
  let messageCount = 0
  let toolCount = 0
  let totalChars = 0
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'agent') {
      messageCount += 1
      totalChars += typeof item.text === 'string' ? item.text.length : 0
    } else if (item.kind === 'tool') {
      toolCount += 1
    }
  }
  return { messageCount, toolCount, totalChars }
}

/** 自建 JSONL 内容（定宽 meta 行 + 一行一 item），不依赖被测实现 */
function buildJsonl(sessionId, items, opts = {}) {
  const width = opts.width ?? 2048
  const lines = items.map((item) => JSON.stringify(item))
  const itemsBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
  const base = {
    $mir: 'acp-chat',
    v: 1,
    sessionId,
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    createdAt: 1000,
    updatedAt: 1000,
    itemCount: items.length,
    sizeAtMeta: 0,
    completeness: foldCompletenessOf(items),
    instanceId: 'selftest',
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
  const body = lines.map((l) => `${l}\n`).join('')
  return { text: Buffer.concat([head, Buffer.from(body, 'utf8')]), width: w }
}

function writeJsonl(sessionId, items, opts = {}) {
  const { text } = buildJsonl(sessionId, items, opts)
  writeFileSync(join(chatsDir, `${sessionId}.jsonl`), text)
  return text
}

function appendItemLine(sessionId, item) {
  appendFileSync(join(chatsDir, `${sessionId}.jsonl`), `${JSON.stringify(item)}\n`)
}

const toolItem = (id, at, title, text) => ({
  kind: 'tool',
  id,
  at,
  toolCall: {
    toolCallId: `tc-${id}`,
    title,
    kind: 'read',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text } }]
  }
})

const s1Items = [
  { kind: 'user', id: 'u1', at: 100, text: '帮我看下 harness 缓存机制与 handoff 方案' },
  { kind: 'agent', id: 'a1', at: 200, text: '结论：rehash 与 握手流程 都在这份文档里' },
  { kind: 'thought', id: 't1', at: 250, text: 'thought-only-unique-token 缓存' },
  toolItem('tool1', 300, 'read · docs/handoff.md', 'file content mentions HANDOFF_TOKEN_ALPHA and 缓存机制细节'),
  { kind: 'agent', id: 'a2', at: 400, text: '补充：tool 输出里的 HANDOFF_TOKEN_ALPHA 已确认' }
]

const s2Items = [
  { kind: 'user', id: 'u2', at: 500, text: 'legacy json 会话 缓存 测试' },
  { kind: 'agent', id: 'a2', at: 600, text: 'legacy 结论：握手流程 OK' }
]

writeJsonl('s1', s1Items)
// 旧格式 .json（不建索引，走回退扫描）
writeFileSync(
  join(chatsDir, 's2.json'),
  JSON.stringify({
    sessionId: 's2',
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    updatedAt: 1000,
    items: s2Items
  })
)

// 含坏行 + 尾部半行（未以 \n 结束）的 JSONL
{
  const { text } = buildJsonl('s3', [
    { kind: 'user', id: 'u3', at: 700, text: '坏行会话 缓存 命中' }
  ])
  const withBad = Buffer.concat([text, Buffer.from('{not-json}\n', 'utf8'), Buffer.from('{"kind":"agent","id":"half","text":"尾部半行 缓存', 'utf8')])
  writeFileSync(join(chatsDir, 's3.jsonl'), withBad)
}

/* ---------------------------------- 打包模块 ---------------------------------- */

const electronStub = join(work, 'electron.stub.cjs')
writeFileSync(electronStub, `module.exports = { app: { getPath: () => ${JSON.stringify(userData)} } }\n`)
const storeStub = join(work, 'electron-store.stub.cjs')
writeFileSync(
  storeStub,
  `class Store { constructor() {} get() { return undefined } set() {} }\nmodule.exports = Store\n`
)

const indexMod = bundle('src/main/acp/transcriptIndex.ts', join(work, 'index.cjs'))
const formatMod = bundle('src/main/acp/transcriptFormat.ts', join(work, 'format.cjs'))
const chatStoreMod = bundle('src/main/acp/chatStore.ts', join(work, 'chatStore.cjs'), [
  `--alias:electron=${electronStub}`,
  `--alias:electron-store=${storeStub}`
])
const spillMod = bundle('src/main/assistant/readAgentSpill.ts', join(work, 'spill.cjs'))
const historyArgsMod = bundle('src/agent/historyArgs.ts', join(work, 'historyArgs.cjs'))
const handoffMod = bundle('src/agent/handoffTool.ts', join(work, 'handoffTool.cjs'))

const {
  initTranscriptIndex,
  closeTranscriptIndex,
  getTranscriptIndexStatus,
  indexSessionNow,
  notifyTranscriptDeleted,
  searchTranscriptSessions,
  searchChatContentsMapIndexed
} = indexMod
const { toFtsText, buildFtsQuery, extractItemText, snippetAt, parseItemLine } = formatMod
const { searchChatContentsMap, loadChatItems, saveChatItems, deleteChatItems } = chatStoreMod
const { sliceAgentConversationMessages } = spillMod
const { injectCallerSessionId, stripCallerSessionId, HISTORY_TOOL_NAMES } = historyArgsMod
const { createHandoffTool, normalizeHandoffInput, buildHandoffSeed, buildHandoffPlan } = handoffMod

async function main() {
  console.log('\n[T1] 纯函数')
  await check('toFtsText 字符空格化 + 截断', () => {
    const r = toFtsText('ab缓', 3)
    eq(r, { text: 'a b 缓', indexedChars: 3 }, 'toFtsText')
    eq(toFtsText('', 10), { text: '', indexedChars: 0 }, 'empty')
  })
  await check('buildFtsQuery：CJK / ASCII / 纯标点返回 null / 超长返回 null', () => {
    assert(buildFtsQuery('缓存') === '"缓 存"', 'cjk phrase')
    assert(buildFtsQuery('hash') === '"h a s h"', 'ascii phrase')
    assert(buildFtsQuery('!!!') === null, 'punct -> null')
    assert(buildFtsQuery('') === null, 'empty -> null')
    assert(buildFtsQuery('a'.repeat(600)) === null, 'too long -> null')
  })
  await check('extractItemText：user/agent 取 text；tool 取 title+toolCall.content', () => {
    eq(extractItemText({ kind: 'user', text: 'hi' }), 'hi', 'user')
    const tool = parseItemLine(JSON.stringify(toolItem('x', 1, 'read · a.md', 'BODY_TEXT')))
    assert(tool, 'parse tool')
    const text = extractItemText(tool)
    assert(text.includes('read · a.md') && text.includes('BODY_TEXT'), `tool text: ${text}`)
  })
  await check('snippetAt：前 30 / 后 50 + 省略号', () => {
    const text = `${'x'.repeat(40)}NEEDLE${'y'.repeat(80)}`
    const snip = snippetAt(text, 40, 6)
    assert(snip.startsWith('…'), 'leading ellipsis')
    assert(snip.endsWith('…'), 'trailing ellipsis')
    assert(snip.includes('NEEDLE'), 'needle')
    eq(snippetAt('abc NEEDLE def', 4, 6), 'abc NEEDLE def', 'short text no ellipsis')
  })

  console.log('\n[T2] 建索引 + 检索')
  const status0 = initTranscriptIndex({ chatsDir, dbPath: join(userData, 'acp-chats-index', 'transcript.db') })
  await check('init 返回 idle 状态', () => {
    eq(status0.state, 'idle', 'state')
    eq(status0.schemaVersion, 1, 'schema')
  })
  await check('indexSessionNow：s1 rebuild 完成、s3 忽略坏行与半行、s2 旧格式占位', async () => {
    const r1 = await indexSessionNow('s1')
    eq(r1.action, 'rebuild', 's1 action')
    assert(r1.finished, 's1 finished')
    const r3 = await indexSessionNow('s3')
    eq(r3.action, 'rebuild', 's3 action')
    const r2 = await indexSessionNow('s2')
    eq(r2.action, 'legacy', 's2 legacy')
  })
  await check('状态：filesIndexed / itemsIndexed 合理', () => {
    const st = getTranscriptIndexStatus()
    assert(st.filesIndexed >= 2, `filesIndexed=${st.filesIndexed}`)
    assert(st.itemsIndexed >= 5, `itemsIndexed=${st.itemsIndexed}`)
  })
  await check('FTS 命中：CJK 2 字「缓存」命中 user + tool（含 toolCall.content 正文）', async () => {
    const res = await searchTranscriptSessions(['s1'], '缓存')
    eq(res.used, 'fts', 'used')
    const kinds = res.matches.map((m) => m.kind)
    assert(kinds.includes('user'), 'user hit')
    assert(kinds.includes('tool'), 'tool hit')
    assert(res.matches.every((m) => m.snippet.includes('缓存')), 'snippet contains query')
  })
  await check('FTS 命中：CJK 4 字「握手流程」命中 agent', async () => {
    const res = await searchTranscriptSessions(['s1'], '握手流程', { kinds: ['agent'] })
    eq(res.used, 'fts', 'used')
    eq(res.matches.length, 1, 'one agent hit')
    eq(res.matches[0].kind, 'agent', 'kind agent')
    eq(res.matches[0].index, 1, 'msg_index=1')
  })
  await check('FTS 命中：英文子串 hash ∈ rehash（保持 includes 语义）', async () => {
    const res = await searchTranscriptSessions(['s1'], 'hash')
    assert(res.matches.length >= 1, 'hash hit')
    assert(res.matches.some((m) => m.snippet.includes('rehash')), 'rehash snippet')
  })
  await check('tool 正文在 toolCall.content 里也能被搜到（HANDOFF_TOKEN_ALPHA）', async () => {
    const res = await searchTranscriptSessions(['s1'], 'HANDOFF_TOKEN_ALPHA')
    assert(res.matches.length >= 1, 'hit')
    assert(res.matches.some((m) => m.kind === 'tool'), 'tool kind hit')
    const toolHit = res.matches.find((m) => m.kind === 'tool')
    assert(toolHit.toolTitle && toolHit.toolTitle.includes('handoff.md'), `toolTitle=${toolHit.toolTitle}`)
  })
  await check('kind 过滤：kinds=[agent] 只返回 agent（HANDOFF_TOKEN_ALPHA 同时命中 tool 与 agent）', async () => {
    const all = await searchTranscriptSessions(['s1'], 'HANDOFF_TOKEN_ALPHA')
    assert(all.matches.some((m) => m.kind === 'tool'), 'all kinds include tool')
    assert(all.matches.some((m) => m.kind === 'agent'), 'all kinds include agent')
    const onlyAgent = await searchTranscriptSessions(['s1'], 'HANDOFF_TOKEN_ALPHA', { kinds: ['agent'] })
    assert(onlyAgent.matches.length > 0, 'has hits')
    assert(onlyAgent.matches.every((m) => m.kind === 'agent'), `kinds=${onlyAgent.matches.map((m) => m.kind)}`)
  })
  await check('msg_index 口径与 readAgentSpill 过滤序列一致', async () => {
    const res = await searchTranscriptSessions(['s1'], 'HANDOFF_TOKEN_ALPHA')
    const persisted = loadChatItems('s1')
    const { messages } = sliceAgentConversationMessages(persisted.items)
    for (const hit of res.matches) {
      const msg = messages.find((m) => m.index === hit.index)
      assert(msg, `no message at index ${hit.index}`)
      eq(msg.kind, hit.kind, `kind at index ${hit.index}`)
    }
  })
  await check('thought 不进索引（thought-only-unique-token 搜不到）', async () => {
    const res = await searchTranscriptSessions(['s1'], 'thought-only-unique-token')
    eq(res.matches.length, 0, 'thought not indexed')
  })

  console.log('\n[T3] 索引 vs 文件扫描 parity')
  for (const q of ['缓存', '握手流程', 'rehash', 'HANDOFF_TOKEN_ALPHA', 'harness', '不存在词']) {
    await check(`queryHistory 内容命中一致：${q}`, async () => {
      const indexed = await searchChatContentsMapIndexed(q, ['s1', 's2', 's3'], searchChatContentsMap)
      const scanned = await searchChatContentsMap(q, ['s1', 's2', 's3'])
      const norm = (m) => Object.fromEntries([...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.snippet]))
      eq(norm(indexed), norm(scanned), `snippet map for ${q}`)
    })
  }
  await check('旧格式 .json（s2）走回退扫描也能命中', async () => {
    const indexed = await searchChatContentsMapIndexed('legacy', ['s2'], searchChatContentsMap)
    assert(indexed.has('s2'), 's2 hit')
  })

  console.log('\n[T4] 幂等')
  await check('重复 indexSessionNow 不重复计数', async () => {
    const before = getTranscriptIndexStatus()
    const r = await indexSessionNow('s1')
    eq(r.action, 'unchanged', 'action')
    const after = getTranscriptIndexStatus()
    eq(after.itemsIndexed, before.itemsIndexed, 'itemsIndexed unchanged')
  })

  console.log('\n[T5] 增量')
  await check('追加新行 → 只索引新增字节、新命中出现、旧命中仍在', async () => {
    const before = getTranscriptIndexStatus()
    appendItemLine('s1', { kind: 'agent', id: 'a3', at: 900, text: '增量新增 INCREMENTAL_TOKEN_BETA 内容' })
    const r = await indexSessionNow('s1')
    eq(r.action, 'incremental', 'action')
    eq(r.indexedItems, 1, 'indexedItems')
    assert(r.bytesProcessed > 0, 'bytesProcessed')
    const after = getTranscriptIndexStatus()
    eq(after.itemsIndexed, before.itemsIndexed + 1, 'itemsIndexed +1')
    const hitNew = await searchTranscriptSessions(['s1'], 'INCREMENTAL_TOKEN_BETA')
    eq(hitNew.matches.length, 1, 'new token hit')
    const hitOld = await searchTranscriptSessions(['s1'], '缓存')
    assert(hitOld.matches.length >= 2, `old hits remain (${hitOld.matches.length})`)
  })

  console.log('\n[T6] 原地重写检测')
  await check('整写变短（Mode B2）→ 全量重建，旧命中消失且无重复 msg_index', async () => {
    const r = await indexSessionNow('s1')
    // 先确保是 ready 状态
    assert(r.action === 'unchanged' || r.action === 'incremental', `pre action=${r.action}`)
    writeJsonl('s1', [
      { kind: 'user', id: 'u9', at: 1, text: '重写后的会话 REWRITTEN_TOKEN_GAMMA' }
    ])
    const rebuild = await indexSessionNow('s1')
    eq(rebuild.action, 'rebuild', 'action')
    const hitOld = await searchTranscriptSessions(['s1'], 'INCREMENTAL_TOKEN_BETA')
    eq(hitOld.matches.length, 0, 'old token gone')
    const hitNew = await searchTranscriptSessions(['s1'], 'REWRITTEN_TOKEN_GAMMA')
    eq(hitNew.matches.length, 1, 'new token hit')
    // 同一会话内 msg_index 不重复
    const all = await searchTranscriptSessions(['s1'], 'REWRITTEN_TOKEN_GAMMA', { kinds: ['user', 'agent', 'tool'] })
    const idxs = all.matches.map((m) => m.index)
    eq(new Set(idxs).size, idxs.length, 'unique msg_index')
  })

  console.log('\n[T7] 删除同步')
  await check('notifyTranscriptDeleted 清掉索引行；文件仍在 → 自动回退扫描仍可搜到', async () => {
    const before = getTranscriptIndexStatus()
    notifyTranscriptDeleted('s1')
    const after = getTranscriptIndexStatus()
    eq(after.filesTotal, before.filesTotal - 1, 'session row removed')
    eq(after.itemsIndexed, before.itemsIndexed - 1, 'indexed item removed')
    const res = await searchTranscriptSessions(['s1'], 'REWRITTEN_TOKEN_GAMMA')
    eq(res.used, 'scan', 'falls back to scan after index row deleted')
    eq(res.matches.length, 1, 'file still searchable via scan')
    // 再建索引后恢复走 FTS
    const reindexed = await indexSessionNow('s1')
    eq(reindexed.action, 'rebuild', 'rebuilt after delete')
    const again = await searchTranscriptSessions(['s1'], 'REWRITTEN_TOKEN_GAMMA')
    eq(again.used, 'fts', 'fts after rebuild')
  })

  console.log('\n[T8] 回退 / 容错')
  await check('禁用开关 MIR_TRANSCRIPT_INDEX=0 → 状态 disabled，查询回退扫描', async () => {
    process.env.MIR_TRANSCRIPT_INDEX = '0'
    const st = initTranscriptIndex({ chatsDir, dbPath: join(userData, 'acp-chats-index', 'transcript.db') })
    eq(st.state, 'disabled', 'state')
    const res = await searchTranscriptSessions(['s3'], '缓存')
    eq(res.used, 'scan', 'used scan')
    assert(res.matches.length >= 1, 'scan hit')
    const map = await searchChatContentsMapIndexed('缓存', ['s3'], searchChatContentsMap)
    assert(map.has('s3'), 'fallback map hit')
    delete process.env.MIR_TRANSCRIPT_INDEX
  })
  await check('纯标点 query 无法用 FTS 表达 → 自动回退扫描', async () => {
    initTranscriptIndex({ chatsDir, dbPath: join(userData, 'acp-chats-index', 'transcript.db') })
    await indexSessionNow('s3')
    const res = await searchTranscriptSessions(['s3'], '！！')
    eq(res.used, 'scan', 'used scan')
  })
  await check('库文件损坏 → init 改名 .corrupt-* 并重建', async () => {
    closeTranscriptIndex()
    const dbPath = join(userData, 'acp-chats-index', 'transcript.db')
    writeFileSync(dbPath, 'this is not a sqlite database at all')
    const st = initTranscriptIndex({ chatsDir, dbPath })
    assert(st.state === 'idle' || st.state === 'ready', `state=${st.state}`)
    const rebuilt = await indexSessionNow('s3')
    eq(rebuilt.action, 'rebuild', 'rebuilt after corrupt')
  })

  console.log('\n[T9] readAgentSpill fromIndex/toIndex + tool 正文兜底')
  await check('fromIndex/toIndex 区间读取 + 旧分支语义不变', () => {
    writeJsonl('s9', s1Items)
    const persisted = loadChatItems('s9')
    const all = sliceAgentConversationMessages(persisted.items, { limit: 10 })
    // s1Items 过滤序列：user(0) agent(1) tool(2) agent(3)
    eq(all.pagination.totalMessages, 4, 'totalMessages')
    const range = sliceAgentConversationMessages(persisted.items, { fromIndex: 1, toIndex: 3 })
    eq(range.messages.map((m) => m.index), [1, 2], 'range indexes')
    const fromLimit = sliceAgentConversationMessages(persisted.items, { fromIndex: 2, limit: 5 })
    eq(fromLimit.messages.map((m) => m.index), [2, 3], 'fromIndex + limit')
    const legacyDefault = sliceAgentConversationMessages(persisted.items, { limit: 2 })
    eq(legacyDefault.messages.map((m) => m.index), [2, 3], 'legacy tail window')
    const one = sliceAgentConversationMessages(persisted.items, { messageIndex: 2 })
    eq(one.messages.map((m) => m.index), [2], 'messageIndex')
    const before = sliceAgentConversationMessages(persisted.items, { beforeIndex: 2, limit: 1 })
    eq(before.messages.map((m) => m.index), [1], 'beforeIndex')
  })
  await check('tool 消息正文从 toolCall.content 兜底提取', () => {
    writeJsonl('s9', s1Items)
    const persisted = loadChatItems('s9')
    const { messages } = sliceAgentConversationMessages(persisted.items, { messageIndex: 2 })
    const toolMsg = messages[0]
    assert(toolMsg && toolMsg.kind === 'tool', 'tool message')
    assert(typeof toolMsg.text === 'string' && toolMsg.text.includes('HANDOFF_TOKEN_ALPHA'), `text=${toolMsg.text}`)
    assert(toolMsg.toolTitle && toolMsg.toolTitle.includes('handoff.md'), 'toolTitle kept')
  })

  console.log('\n[T10] callerSessionId 注入 / 剥离纯函数')
  await check('injectCallerSessionId 只对历史工具注入', () => {
    assert(HISTORY_TOOL_NAMES.has('mir_history_search') && HISTORY_TOOL_NAMES.has('mir_history_read'), 'tool set')
    const injected = injectCallerSessionId('mir_history_search', { query: 'x' }, 'sess-1')
    eq(injected, { query: 'x', __callerSessionId: 'sess-1' }, 'injected')
    const other = injectCallerSessionId('mir_read_agent', { sessionId: 'sess-2' }, 'sess-1')
    eq(other, { sessionId: 'sess-2' }, 'other tool untouched')
    eq(injectCallerSessionId('mir_history_read', { limit: 3 }, ''), { limit: 3 }, 'empty session untouched')
  })
  await check('stripCallerSessionId 剥离注入键并返回调用者 id', () => {
    const stripped = stripCallerSessionId({ query: 'x', __callerSessionId: 'sess-1' })
    eq(stripped.callerSessionId, 'sess-1', 'caller')
    eq(stripped.args, { query: 'x' }, 'args')
    assert(!('__callerSessionId' in stripped.args), 'key removed')
    const plain = stripCallerSessionId({ a: 1 })
    eq(plain.callerSessionId, '', 'no caller')
    eq(plain.args, { a: 1 }, 'plain args')
  })

  console.log('\n[T11] mir_handoff 纯函数 + 工具登记')
  await check('normalizeHandoffInput：缺 note / 超长 / 正常', () => {
    assert(normalizeHandoffInput({}).ok === false, 'missing note')
    assert(normalizeHandoffInput({ note: '   ' }).ok === false, 'blank note')
    assert(normalizeHandoffInput({ note: 'x'.repeat(9000) }).ok === false, 'too long')
    const ok = normalizeHandoffInput({ note: ' 目标 X ', reason: ' phase-change ' })
    assert(ok.ok, 'valid')
    eq(ok.request, { note: '目标 X', reason: 'phase-change' }, 'normalized')
  })
  await check('buildHandoffSeed 含 note、原因与历史检索提示', () => {
    const seed = buildHandoffSeed('目标 X', 'context-long')
    assert(seed.includes('目标 X'), 'note')
    assert(seed.includes('context-long'), 'reason')
    assert(seed.includes('mir_history_search'), 'hint')
  })
  await check('buildHandoffPlan 替换消息并记录丢弃条数', () => {
    const plan = buildHandoffPlan([{ role: 'user' }, { role: 'assistant' }, { role: 'tool' }], '目标 Y')
    eq(plan.droppedMessages, 3, 'dropped')
    eq(plan.messages.length, 1, 'one seed')
    eq(plan.messages[0].role, 'user', 'seed role')
    assert(plan.messages[0].content.includes('目标 Y'), 'seed content')
    eq(buildHandoffPlan(undefined, 'z').droppedMessages, 0, 'undefined messages')
  })
  await check('createHandoffTool：登记 pendingHandoff（deferred），参数校验生效', async () => {
    const tool = createHandoffTool({
      onHandoff: (req) => ({ accepted: true, message: `pending:${req.note}` })
    })
    eq(tool.name, 'mir_handoff', 'name')
    const bad = await tool.execute('c1', { note: '' })
    assert(bad.isError === true, 'empty note rejected')
    const good = await tool.execute('c2', { note: '交接说明 A' })
    assert(!good.isError, 'accepted')
    assert(String(good.content?.[0]?.text ?? '').includes('pending:交接说明 A'), 'callback result')
  })

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}  history-index-selftest: ${checks} checks, ${failures} failed`)
  closeTranscriptIndex()
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (failures > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  closeTranscriptIndex()
  process.exit(1)
})
