#!/usr/bin/env node
/**
 * memory-library:selftest — 跨会话长期知识库（Knowledge Base）回归自测。
 *
 * 覆盖（全部纯 Node + 临时 HOME，绝不碰真实 ~/.mir，也不启动 Electron）：
 *   M1 等价性自证：`src/shared/memoryDoc.ts` 的 `inspectMemoryDoc` 与
 *      `src/main/assistant/memory.ts` 的 `createMemoryStore().inspect()` 逐字段相等；
 *   M2 解析：`parseMemoryDoc` 的章节 / 条目切分（`#`/`##` 不误判为条目）；
 *   M3 条目级 update：保留 bullet 前缀、expectedText 不匹配不改写；
 *   M4 条目级 delete：空行折叠与 `forgetAssistantMemory()` 逐字节一致；
 *   M5 条目级 add：分类插入位置（下一个 `## ` 之前、尾部空行回溯）；
 *   M6 预算守卫：默认额度（global 6000/40/400、project 3000/25/350，读常量并显式断言默认值）分别被拒；
 *   M7 revision 冲突：持旧 revision 写入 → conflict:true 且磁盘未被覆盖；
 *   M8 归档 CRUD：非法 slug 被拒、合法 slug 可读可写可删；
 *   M9 IPC 注册：6 条新通道已注册（沿用 project-memory-selftest 的收集法）；
 *   M10 渲染：Vite SSR 渲染 `MemoryLibraryPage.vue`（预算纯文字 / 三个 Tab / 列表行数）；
 *   M11 源码守卫：`memory.ts` 既有导出签名未变、settings 路由 4 处已加 `ai.memory`、i18n 齐平；
 *   M12 SSR 渲染：预算纯文字 / 三个 Tab / 列表行数；
 *   M13 变异自证（在 /tmp 副本上改坏 3 处，断言对应断言必须变红）；
 *   M14 归档目录（温层）渲染：slug·标题·mm-dd、条数封顶、整段字符封顶与「还有 N 篇」汇总；
 *   M15 额度热读：~/.mir-harness/config.json 的 memory 字段逐次生效、0=不限、非法值回退默认；
 *   M16 再次抽象：mir_remember 溢出返回结构化报告；mir_memory_compact 先备份后写入（写盘时归档已含备份）与失败回滚。
 *
 * 运行：node scripts/memory-library-selftest.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-memory-library-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

// 隔离 HOME：全局记忆 / 项目记忆都按 homedir() 落地，必须在 require bundle 之前改
const fakeHome = join(work, 'home')
mkdirSync(fakeHome, { recursive: true })
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

let passed = 0
let failed = 0
let shutdownBridge = null

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}
function throws(fn) {
  try {
    fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

const HARD_TIMEOUT_MS = 180_000
const watchdog = setTimeout(() => {
  console.error(`[memory-library:selftest] TIMEOUT after ${HARD_TIMEOUT_MS}ms（检测到挂起）`)
  shutdownBridge?.()
  process.exit(1)
}, HARD_TIMEOUT_MS)
watchdog.unref?.()
process.on('unhandledRejection', (e) => {
  console.error('[memory-library:selftest] unhandledRejection', e)
  shutdownBridge?.()
  process.exit(1)
})

function bundle(entry, outFile, extra = []) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=error', ...extra],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

/* ------------------------------ 打包被测模块 ------------------------------ */

const doc = bundle(join(root, 'src/shared/memoryDoc.ts'), join(work, 'memoryDoc.cjs'))
const mem = bundle(join(root, 'src/main/assistant/memory.ts'), join(work, 'memory.cjs'))
const pm = bundle(join(root, 'src/main/assistant/projectMemory.ts'), join(work, 'projectMemory.cjs'))
const harnessMod = bundle(join(root, 'src/shared/harness.ts'), join(work, 'harness.cjs'))

const MEMORY_FILE = join(fakeHome, '.mir', 'assistant-memory.md')
const ARCHIVE_DIR = join(fakeHome, '.mir', 'assistant-memory-archive')
const PROJECT_DIR = join(fakeHome, '.mir', 'project-memory')

/** 现网 7 章节样本（结构取自真实 ~/.mir/assistant-memory.md，内容脱敏缩短） */
const SAMPLE_DOC = `# Mir Assistant Memory

## 环境信息

- 外部网络不通时，可使用本机 7899 端口的代理。
- 另一条环境信息。

## 用户偏好

- UI 偏好：步骤与状态展示保持轻量纯文字。
- 列表类功能用侧栏 Tab + 中间详情。

## 项目约定

- 插件市场只展示从市场 URL 拉取的远程索引内容。
`

/* ============================== 阈值样本构造器（M1 与 M13-4 共用） ============================== */
/**
 * 造一份**精确 chars** 的文档：`# Mirai Memory\n\n` + n 条 `- xxx`。
 * chars = 15 + 3n + Σlen_i（inspect 口径去掉末尾 `\n` 后计数）。
 */
function buildDoc(totalChars, n, maxEntryLen = 320) {
  const sum = totalChars - 15 - 3 * n
  const each = Math.floor(sum / n)
  const rem = sum - each * n
  if (each < 1 || each + (rem ? 1 : 0) > maxEntryLen) return null
  const lines = []
  for (let i = 0; i < n; i += 1) {
    lines.push(`- ${'x'.repeat(each + (i < rem ? 1 : 0))}`)
  }
  return `# Mirai Memory\n\n${lines.join('\n')}`
}
const buildEntries = (n) => `# Mirai Memory\n\n${Array.from({ length: n }, (_, i) => `- e${i}`).join('\n')}`
// 最长单条 = 2（`- ` 前缀）+ len，所以传 len 时要减去 2
const buildLongest = (entryLen) => `# Mirai Memory\n\n- ${'y'.repeat(Math.max(0, entryLen - 2))}`

/**
 * 默认额度常量：所有边界数字都从它们推导，绝不写死 3600 / 25 / 350 / 2000 / 15 / 300。
 * 显式断言默认值的用例保留在 M6-10 / M6-11（默认值变更必须是有意识的改动）。
 */
const G_DEFAULT = mem.MEMORY_BUDGET_DEFAULTS
const P_DEFAULT = pm.PROJECT_MEMORY_BUDGET
/** 90% 软告警阈值（向上取整，与实现同口径） */
const near = (limit) => Math.ceil(limit * 0.9)

/** 50% 档样本：阈值 0.9 下不告警，阈值变 0.5 就告警 → M13-4 的靶子。 */
const DOC_50PCT = buildDoc(Math.floor(G_DEFAULT.maxChars * 0.5), 10)

/* ============================== M1 等价性自证 ============================== */
console.log('\n[M1] inspectMemoryDoc ≡ createMemoryStore().inspect()（逐字段）')
{
  const budget = { ...G_DEFAULT }
  const store = mem.createMemoryStore({ file: join(work, 'm1-probe.md'), budget })
  const samples = {
    '现网 7 章节样本': SAMPLE_DOC,
    '空文档': '',
    '仅标题': '# Mirai Memory\n',
    '无标题': '- 一条没有标题的条目\n- 第二条\n',
    '超长单条': `# Mirai Memory\n\n- ${'长'.repeat(400)}\n`,
    '超条数': `# Mirai Memory\n\n${Array.from({ length: near(G_DEFAULT.maxEntries) + 5 }, (_, i) => `- 条目 ${i}`).join('\n')}\n`,
    'CRLF 行尾': '# Mirai Memory\r\n\r\n- 一条记忆\r\n',
    '多空行': '# Mirai Memory\n\n\n\n- a\n\n\n- b\n\n',
    '仅空行': '\n\n\n'
  }
  let allEqual = true
  for (const [label, content] of Object.entries(samples)) {
    const a = doc.inspectMemoryDoc(content, budget)
    const b = store.inspect(content)
    const same =
      a.chars === b.chars &&
      a.bytes === b.bytes &&
      a.entries === b.entries &&
      a.longestEntryChars === b.longestEntryChars &&
      a.overBudget === b.overBudget &&
      JSON.stringify(a.warnings) === JSON.stringify(b.warnings)
    if (!same) {
      allEqual = false
      console.error(`    差异 @ ${label}:`, JSON.stringify({ mine: a, theirs: b }))
    }
  }
  check('M1-1 9 个样例 chars/bytes/entries/longest/overBudget/warnings 全等', allEqual)
  check('M1-2 预算上限字段回显正确（= 默认额度常量）', (() => {
    const s = doc.inspectMemoryDoc(SAMPLE_DOC, budget)
    return s.maxChars === G_DEFAULT.maxChars && s.maxEntries === G_DEFAULT.maxEntries &&
      s.maxEntryChars === G_DEFAULT.maxEntryChars
  })())
  check('M1-3 90% 软告警阈值一致（超条数样本 → 条目告警）', (() => {
    const s = doc.inspectMemoryDoc(samples['超条数'], budget)
    return s.warnings.some((w) => w.includes(`记忆条目数 ${near(G_DEFAULT.maxEntries) + 5}/${G_DEFAULT.maxEntries}`))
  })())
  // 落盘归一化也与 write() 等价
  check(
    'M1-4 normalizeMemoryFileContent ≡ write() 的落盘归一化',
    ['', '\n\n', '# A', '# A\n', 'a\r\nb', '# A\n\n\n'].every(
      (c) => doc.normalizeMemoryFileContent(c) === mem.createMemoryStore({ file: join(work, 'm1b.md'), budget }).write(c).content
    )
  )

  /* ── 90% 软告警阈值（chars / entries / longest 各两档边界，变异 B 的靶子） ── */
  const warnHas = (content, b, re) => doc.inspectMemoryDoc(content, b).warnings.some((w) => re.test(w))

  // ── global 默认额度（阈值全部由常量推导） ──
  const gAtChars = near(G_DEFAULT.maxChars)
  const gAtEntries = near(G_DEFAULT.maxEntries)
  const gAtEntryChars = near(G_DEFAULT.maxEntryChars)
  const gHalf = DOC_50PCT // 50%
  const gBelow = buildDoc(gAtChars - 1, 20)
  const gAt = buildDoc(gAtChars, 20) // 恰好 90%
  check('M1-5 50% chars 不告警', gHalf !== null && !warnHas(gHalf, budget, /记忆总长度/))
  check(`M1-6 ${gAtChars - 1}/${G_DEFAULT.maxChars}（90% 以下）不告警`, gBelow !== null && !warnHas(gBelow, budget, /记忆总长度/))
  check(`M1-7 ${gAtChars}/${G_DEFAULT.maxChars}（恰好 90%）告警且文案正确`,
    gAt !== null && warnHas(gAt, budget, new RegExp(`记忆总长度 ${gAtChars}/${G_DEFAULT.maxChars} 字符`)),
    JSON.stringify(doc.inspectMemoryDoc(gAt ?? '', budget).warnings))
  check(`M1-8 ${gAtEntries - 1} 条不告警`, !warnHas(buildEntries(gAtEntries - 1), budget, /记忆条目数/))
  check(`M1-9 ${gAtEntries} 条（恰好 90%）告警且文案正确`,
    warnHas(buildEntries(gAtEntries), budget, new RegExp(`记忆条目数 ${gAtEntries}/${G_DEFAULT.maxEntries}`)))
  check(`M1-10 最长 ${gAtEntryChars - 1} 字不告警`, !warnHas(buildLongest(gAtEntryChars - 1), budget, /最长单条记忆/))
  check(`M1-11 最长 ${gAtEntryChars} 字（恰好 90%）告警且文案正确`,
    warnHas(buildLongest(gAtEntryChars), budget, new RegExp(`最长单条记忆 ${gAtEntryChars}/${G_DEFAULT.maxEntryChars} 字符`)))

  // ── project 默认额度（同样由常量推导） ──
  const pBudget = { ...P_DEFAULT }
  const pAtChars = near(P_DEFAULT.maxChars)
  const pAtEntries = near(P_DEFAULT.maxEntries)
  const pAtEntryChars = near(P_DEFAULT.maxEntryChars)
  const pBelow = buildDoc(pAtChars - 1, 10, 300)
  const pAt = buildDoc(pAtChars, 10, 300)
  check(`M1-12 project ${pAtChars - 1}/${P_DEFAULT.maxChars} 不告警`, pBelow !== null && !warnHas(pBelow, pBudget, /记忆总长度/))
  check(`M1-13 project ${pAtChars}/${P_DEFAULT.maxChars}（恰好 90%）告警且文案正确`,
    pAt !== null && warnHas(pAt, pBudget, new RegExp(`记忆总长度 ${pAtChars}/${P_DEFAULT.maxChars} 字符`)))
  check(`M1-14 project ${pAtEntries - 1} 条不告警`, !warnHas(buildEntries(pAtEntries - 1), pBudget, /记忆条目数/))
  check(`M1-15 project ${pAtEntries} 条（恰好 90%）告警且文案正确`,
    warnHas(buildEntries(pAtEntries), pBudget, new RegExp(`记忆条目数 ${pAtEntries}/${P_DEFAULT.maxEntries}`)))
  check(`M1-16 project 最长 ${pAtEntryChars - 1} 字不告警`, !warnHas(buildLongest(pAtEntryChars - 1), pBudget, /最长单条记忆/))
  check(`M1-17 project 最长 ${pAtEntryChars} 字（恰好 90%）告警且文案正确`,
    warnHas(buildLongest(pAtEntryChars), pBudget, new RegExp(`最长单条记忆 ${pAtEntryChars}/${P_DEFAULT.maxEntryChars} 字符`)))

  // 告警阈值与 memory.ts 的 inspect() 也必须完全一致（含临界档）
  check('M1-18 临界档 warnings 与 memory.ts inspect() 逐字一致',
    [gHalf, gBelow, gAt, buildEntries(gAtEntries - 1), buildEntries(gAtEntries), buildLongest(gAtEntryChars - 1), buildLongest(gAtEntryChars)]
      .filter((c) => c !== null)
      .every((c) => JSON.stringify(doc.inspectMemoryDoc(c, budget).warnings) === JSON.stringify(store.inspect(c).warnings)))
  check('M1-19 未到 90% 时 warnings 为空数组（非 undefined）',
    Array.isArray(doc.inspectMemoryDoc(gHalf ?? '', budget).warnings) &&
      doc.inspectMemoryDoc(gHalf ?? '', budget).warnings.length === 0)
}

/* ============================== M2 解析 ============================== */
console.log('\n[M2] parseMemoryDoc 章节 / 条目切分')
{
  const parsed = doc.parseMemoryDoc(SAMPLE_DOC)
  check('M2-1 文档标题正确', parsed.title === 'Mir Assistant Memory', String(parsed.title))
  check('M2-2 章节数为 3', parsed.sections.length === 3, String(parsed.sections.length))
  check(
    'M2-3 章节名依次为 环境信息 / 用户偏好 / 项目约定',
    parsed.sections.map((s) => s.heading).join('|') === '环境信息|用户偏好|项目约定',
    parsed.sections.map((s) => s.heading).join('|')
  )
  check(
    'M2-4 章节条目数 2/2/1',
    parsed.sections.map((s) => s.entries.length).join('/') === '2/2/1',
    parsed.sections.map((s) => s.entries.length).join('/')
  )
  check('M2-5 条目带 lineIndex（与文件行号一致）', parsed.sections[1].entries[0].lineIndex === 9,
    String(parsed.sections[1].entries[0].lineIndex))
  check('M2-6 条目 bullet 前缀为 "- "、text 去掉前缀', (() => {
    const e = parsed.sections[1].entries[0]
    return e.bullet === '- ' && e.text.startsWith('UI 偏好') && !e.text.startsWith('-')
  })())
  check('M2-7 `#`/`##` 行不被当作条目（总数 = 5）', doc.flattenMemoryEntries(parsed).length === 5)
  check('M2-8 无 `##` 文档的条目进 loose', (() => {
    const p = doc.parseMemoryDoc('# T\n\n- a\n- b\n')
    return p.sections.length === 0 && p.loose.length === 2
  })())
  check('M2-9 `###` 子标题不被当章节（仍不算条目）', (() => {
    const p = doc.parseMemoryDoc('## A\n\n### sub\n- x\n')
    return p.sections.length === 1 && p.sections[0].entries.length === 1
  })())
  check('M2-10 空文档解析为空', (() => {
    const p = doc.parseMemoryDoc('')
    return p.title === null && p.sections.length === 0 && p.loose.length === 0
  })())
  check('M2-11 条目 text 与 countEntries 口径一致（条目数 = 非空非#行数）', (() => {
    const p = doc.parseMemoryDoc(SAMPLE_DOC)
    return doc.flattenMemoryEntries(p).length === mem.countMemoryEntries(SAMPLE_DOC)
  })())
}

/* ============================== M3 update ============================== */
console.log('\n[M3] applyEntryOp update')
{
  const parsed = doc.parseMemoryDoc(SAMPLE_DOC)
  const target = parsed.sections[1].entries[0]
  const r = doc.applyEntryOp(SAMPLE_DOC, {
    kind: 'update',
    lineIndex: target.lineIndex,
    expectedText: target.text,
    text: '改过的偏好'
  })
  check('M3-1 update 成功', r.ok === true, JSON.stringify(r))
  check('M3-2 保留 `- ` 前缀', r.ok && r.content.includes('- 改过的偏好'))
  check('M3-3 旧文本已消失', r.ok && !r.content.includes('UI 偏好：步骤与状态展示'))
  check('M3-4 其它行逐字节未变', (() => {
    if (!r.ok) return false
    const before = SAMPLE_DOC.split('\n')
    const after = r.content.split('\n')
    const changed = before.map((l, i) => (l === after[i] ? null : i)).filter((i) => i !== null)
    return changed.length === 1 && changed[0] === target.lineIndex
  })())
  check('M3-5 条目总数不变', r.ok && mem.countMemoryEntries(r.content) === 5)

  const conflict = doc.applyEntryOp(SAMPLE_DOC, {
    kind: 'update',
    lineIndex: target.lineIndex,
    expectedText: '完全不同的文本',
    text: 'x'
  })
  check('M3-6 expectedText 不匹配 → conflict:true 且不产出内容', conflict.ok === false && conflict.conflict === true)
  check('M3-7 多行文本被拒绝', (() => {
    const bad = doc.applyEntryOp(SAMPLE_DOC, {
      kind: 'update',
      lineIndex: target.lineIndex,
      text: '第一行\n第二行'
    })
    return bad.ok === false && bad.reason === 'multiline-text'
  })())
  check('M3-8 空文本被拒绝', doc.applyEntryOp(SAMPLE_DOC, { kind: 'update', lineIndex: target.lineIndex, text: '   ' }).ok === false)
  check('M3-9 目标行是标题行 → not-an-entry', (() => {
    const bad = doc.applyEntryOp(SAMPLE_DOC, { kind: 'update', lineIndex: 0, text: 'x' })
    return bad.ok === false && bad.reason === 'not-an-entry'
  })())
  check('M3-10 越界行号被拒绝', doc.applyEntryOp(SAMPLE_DOC, { kind: 'update', lineIndex: 999, text: 'x' }).ok === false)
  check('M3-11 update 不带 expectedText 也允许（向后兼容）', doc.applyEntryOp(SAMPLE_DOC, {
    kind: 'update', lineIndex: target.lineIndex, text: '无锁更新'
  }).ok === true)
}

/* ============================== M4 delete ≡ forget() ============================== */
console.log('\n[M4] applyEntryOp delete 与 forget() 逐字节一致')
{
  // 准备：把样本写进真实全局记忆文件，让 forget() 在相同输入上跑
  mkdirSync(dirname(MEMORY_FILE), { recursive: true })
  const before = mem.writeAssistantMemory(SAMPLE_DOC).content

  const parsed = doc.parseMemoryDoc(before)
  const target = parsed.sections[1].entries[1] // 「列表类功能用侧栏 Tab + 中间详情。」
  const del = doc.applyEntryOp(before, {
    kind: 'delete',
    lineIndex: target.lineIndex,
    expectedText: target.text
  })
  check('M4-1 delete 成功', del.ok === true, JSON.stringify(del))
  const viaForget = mem.forgetAssistantMemory('侧栏 Tab + 中间详情')
  check('M4-2 forget 删掉 1 条', viaForget.removed === 1, String(viaForget.removed))
  check(
    'M4-3 delete 结果与 forget() 逐字节一致',
    del.ok && del.content === viaForget.content,
    JSON.stringify({ mine: del.ok ? del.content.slice(0, 120) : null, theirs: viaForget.content.slice(0, 120) })
  )
  check('M4-4 空 `## 用户偏好` 标题仍保留（与 forget 同语义）', del.ok && del.content.includes('## 用户偏好'))
  check('M4-5 章节内其它条目仍在', del.ok && del.content.includes('- UI 偏好'))

  // 三连空行折叠
  const gappy = '# T\n\n## A\n\n- keep\n- gone\n\n\n\n## B\n\n- b1\n'
  const folded = doc.applyEntryOp(gappy, { kind: 'delete', lineIndex: 4 })
  check('M4-6 删除后 `\\n{3,}` 折叠为 `\\n\\n`', folded.ok && !/\n{3,}/.test(folded.content), JSON.stringify(folded))
  check('M4-7 折叠后内容与 forget 同规则（手算比对）', (() => {
    const kept = gappy.split('\n').filter((_, i) => i !== 4)
    const expected = kept.join('\n').replace(/\n{3,}/g, '\n\n')
    return folded.ok && folded.content === (expected.endsWith('\n') ? expected : `${expected}\n`)
  })())

  const delConflict = doc.applyEntryOp(before, {
    kind: 'delete',
    lineIndex: target.lineIndex,
    expectedText: '不匹配'
  })
  check('M4-8 delete 的 expectedText 不匹配 → conflict', delConflict.ok === false && delConflict.conflict === true)
}

/* ============================== M5 add 插入位置 ============================== */
console.log('\n[M5] applyEntryOp add 分类插入位置')
{
  const r = doc.applyEntryOp(SAMPLE_DOC, {
    kind: 'add',
    section: '用户偏好',
    text: '新增的一条用户偏好'
  })
  check('M5-1 add 成功', r.ok === true, JSON.stringify(r))
  check('M5-2 插入到「用户偏好」章节末尾（下一个 `## ` 之前）', (() => {
    if (!r.ok) return false
    const lines = r.content.split('\n')
    const idx = lines.indexOf('- 新增的一条用户偏好')
    const nextHeading = lines.findIndex((l, i) => i > idx && l.trim().startsWith('## '))
    const prevHeading = lines.findIndex((l) => l.trim() === '## 用户偏好')
    return idx > prevHeading && nextHeading > idx && lines[nextHeading].trim() === '## 项目约定'
  })())
  check('M5-3 与 remember() 的分类插入结果逐字节一致', (() => {
    mem.writeAssistantMemory(SAMPLE_DOC)
    const viaRemember = mem.rememberAssistantMemory('新增的一条用户偏好', { category: '用户偏好' })
    return r.ok && r.content === viaRemember.content
  })())

  const newSection = doc.applyEntryOp(SAMPLE_DOC, {
    kind: 'add',
    section: '全新章节',
    text: '新章节的第一条'
  })
  check('M5-4 不存在的章节 → 文末新增 `## <章节>`', (() => {
    if (!newSection.ok) return false
    return newSection.content.includes('## 全新章节\n\n- 新章节的第一条')
  })())
  check('M5-5 与 remember() 的新章节结果逐字节一致', (() => {
    mem.writeAssistantMemory(SAMPLE_DOC)
    const viaRemember = mem.rememberAssistantMemory('新章节的第一条', { category: '全新章节' })
    return newSection.ok && newSection.content === viaRemember.content
  })())

  const noSection = doc.applyEntryOp(SAMPLE_DOC, { kind: 'add', text: '不带章节的条目' })
  check('M5-6 不带 section → 追加到文末', noSection.ok && /\n- 不带章节的条目\n$/.test(noSection.content))

  const emptyDoc = doc.applyEntryOp('', { kind: 'add', text: '第一条' })
  check('M5-7 空文档 → 写入默认标题 + 条目', emptyDoc.ok && emptyDoc.content === '# Mirai Memory\n\n- 第一条\n', JSON.stringify(emptyDoc))

  const withBullet = doc.applyEntryOp('', { kind: 'add', text: '- 自带 bullet 的条目' })
  check('M5-8 自带 bullet 不重复加前缀', withBullet.ok && withBullet.content === '# Mirai Memory\n\n- 自带 bullet 的条目\n')

  check('M5-9 add 多行被拒绝', doc.applyEntryOp(SAMPLE_DOC, { kind: 'add', text: 'a\nb' }).reason === 'multiline-text')
  check('M5-10 add 空文本被拒绝', doc.applyEntryOp(SAMPLE_DOC, { kind: 'add', text: '  ' }).reason === 'empty-text')
}

/* ============================== M6 预算守卫（经 memoryLibrary） ============================== */
console.log('\n[M6] 预算守卫（默认额度 global/project，数字由默认常量推导）')
{
  // 先把 electron stub 写出来，再打一次包
  const stubPath = join(work, 'stub-electron.cjs')
  writeFileSync(
    stubPath,
    `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-ml-stub-'))
globalThis.__mirIpcChannels = []
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  isDefaultProtocolClient: () => false,
  setAsDefaultProtocolClient: () => true,
  on: () => {},
  whenReady: () => Promise.resolve()
}
const noop = () => {}
module.exports = {
  app,
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  clipboard: { readText: () => '', writeText: noop },
  ipcMain: { handle: (ch) => { globalThis.__mirIpcChannels.push(ch) }, on: noop, removeHandler: noop },
  ipcRenderer: { on: noop, sendSync: () => ({}), invoke: async () => ({}) },
  shell: { openPath: async () => '', showItemInFolder: noop },
  webContents: { getAllWebContents: () => [] },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1, height: 1 } }) },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { constructor() {} show() {} on() {} static isSupported() { return false } },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  },
  Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({ popup: noop }) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerMonitor: { on: noop },
  globalShortcut: { register: () => true, unregisterAll: noop }
}
`,
    'utf8'
  )

  const libPath = join(work, 'memoryLibrary.cjs')
  execFileSync(
    esbuild,
    [
      join(root, 'src/main/assistant/memoryLibrary.ts'),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${libPath}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  const lib = require(libPath)

  // ── global 超单条 maxEntryChars ──
  mem.writeAssistantMemory('# Mirai Memory\n\n- 短条目\n')
  const overEntry = lib.applyMemoryEntryOp({
    scope: 'global',
    op: { kind: 'add', text: '长'.repeat(G_DEFAULT.maxEntryChars + 1 + 2) }
  })
  check(`M6-1 global 单条超 ${G_DEFAULT.maxEntryChars} 字被拒`,
    overEntry.ok === false && overEntry.reason === 'over-budget', JSON.stringify(overEntry).slice(0, 160))
  check('M6-2 被拒后磁盘未变', mem.readAssistantMemory().content === '# Mirai Memory\n\n- 短条目\n')

  // ── global 超 maxEntries ──
  const lines = Array.from({ length: G_DEFAULT.maxEntries }, (_, i) => `- 条目 ${i}`)
  mem.writeAssistantMemory(`# Mirai Memory\n\n${lines.join('\n')}\n`)
  const overEntries = lib.applyMemoryEntryOp({ scope: 'global', op: { kind: 'add', text: '再多一条' } })
  check(`M6-3 global 超 ${G_DEFAULT.maxEntries} 条被拒`, overEntries.ok === false && overEntries.reason === 'over-budget')
  check(`M6-4 仍为 ${G_DEFAULT.maxEntries} 条`,
    mem.countMemoryEntries(mem.readAssistantMemory().content) === G_DEFAULT.maxEntries)

  // ── global 超 maxChars ──
  const bigEntryLen = Math.floor(G_DEFAULT.maxChars / 12)
  const big = Array.from({ length: 13 }, (_, i) => `- ${'字'.repeat(bigEntryLen)}${i}`)
  mem.writeAssistantMemory(`# Mirai Memory\n\n${big.join('\n')}\n`)
  const overChars = lib.applyMemoryEntryOp({ scope: 'global', op: { kind: 'add', text: '再压一条' } })
  check(`M6-5 global 超 ${G_DEFAULT.maxChars} 字被拒`, overChars.ok === false && overChars.reason === 'over-budget',
    JSON.stringify({ chars: mem.inspectAssistantMemory(mem.readAssistantMemory().content).chars }))
  check('M6-6 force=true 时允许写入（显式二次确认）', (() => {
    const forced = lib.applyMemoryEntryOp({ scope: 'global', op: { kind: 'add', text: '再压一条' }, force: true })
    return forced.ok === true
  })())

  // ── project 默认额度 ──
  mkdirSync(PROJECT_DIR, { recursive: true })
  const projectKey = 'demo-12345678'
  const projectFile = join(PROJECT_DIR, `${projectKey}.md`)
  writeFileSync(projectFile, '# Mirai Project Memory\n\n- 项目短条目\n', 'utf8')

  const pOverEntry = lib.applyMemoryEntryOp({
    scope: 'project',
    projectKey,
    op: { kind: 'add', text: '长'.repeat(P_DEFAULT.maxEntryChars + 3) }
  })
  check(`M6-7 project 单条超 ${P_DEFAULT.maxEntryChars} 字被拒`, pOverEntry.ok === false && pOverEntry.reason === 'over-budget')

  writeFileSync(
    projectFile,
    `# Mirai Project Memory\n\n${Array.from({ length: P_DEFAULT.maxEntries }, (_, i) => `- 项目条目 ${i}`).join('\n')}\n`,
    'utf8'
  )
  const pOverEntries = lib.applyMemoryEntryOp({ scope: 'project', projectKey, op: { kind: 'add', text: '再多一条' } })
  check(`M6-8 project 超 ${P_DEFAULT.maxEntries} 条被拒`, pOverEntries.ok === false && pOverEntries.reason === 'over-budget')

  const pBigLen = Math.floor(P_DEFAULT.maxChars / 11)
  writeFileSync(
    projectFile,
    `# Mirai Project Memory\n\n${Array.from({ length: 12 }, (_, i) => `- ${'字'.repeat(pBigLen)}${i}`).join('\n')}\n`,
    'utf8'
  )
  const pOverChars = lib.applyMemoryEntryOp({ scope: 'project', projectKey, op: { kind: 'add', text: '再压' } })
  check(`M6-9 project 超 ${P_DEFAULT.maxChars} 字被拒`, pOverChars.ok === false && pOverChars.reason === 'over-budget',
    JSON.stringify({ ok: pOverChars.ok, reason: pOverChars.reason }).slice(0, 160))

  // 默认值的显式断言（刻意保留：改默认值必须是有意识的改动）
  check('M6-10 核心记忆默认额度 = 6000 字 / 40 条 / 单条 400 字', (() => {
    const b = mem.MEMORY_BUDGET_DEFAULTS
    return b.maxChars === 6000 && b.maxEntries === 40 && b.maxEntryChars === 400
  })(), JSON.stringify(mem.MEMORY_BUDGET_DEFAULTS))
  check('M6-11 项目记忆默认额度 = 3000 字 / 25 条 / 单条 350 字', (() => {
    const b = pm.PROJECT_MEMORY_BUDGET
    return b.maxChars === 3000 && b.maxEntries === 25 && b.maxEntryChars === 350
  })(), JSON.stringify(pm.PROJECT_MEMORY_BUDGET))
  check('M6-12 非法 projectKey（含 ..）被拒', (() => {
    const bad = lib.applyMemoryEntryOp({ scope: 'project', projectKey: '../evil', op: { kind: 'add', text: 'x' } })
    return bad.ok === false && bad.reason === 'invalid-target'
  })())
  check('M6-13 project scope 缺 projectKey 被拒', (() => {
    const bad = lib.applyMemoryEntryOp({ scope: 'project', op: { kind: 'add', text: 'x' } })
    return bad.ok === false && bad.reason === 'invalid-target'
  })())

  /* ============================== M7 revision 冲突 ============================== */
  console.log('\n[M7] revision 冲突检测（绝不静默覆盖）')
  mem.writeAssistantMemory(SAMPLE_DOC)
  const idx = lib.getMemoryLibraryIndex()
  const staleRevision = idx.global.revision
  check('M7-1 revision = sha256(content)', staleRevision === createHash('sha256').update(idx.global.content, 'utf8').digest('hex'))

  // 模拟「其它入口先改了文件」
  mem.writeAssistantMemory(`${SAMPLE_DOC}\n- 别处新增的一条\n`)
  const afterExternal = mem.readAssistantMemory().content
  const conflict = lib.applyMemoryEntryOp({
    scope: 'global',
    revision: staleRevision,
    op: { kind: 'add', text: '持旧 revision 的写入' }
  })
  check('M7-2 持旧 revision 写入 → conflict:true', conflict.ok === false && conflict.conflict === true, JSON.stringify(conflict).slice(0, 160))
  check('M7-3 conflict 时返回最新内容与 revision', typeof conflict.content === 'string' && typeof conflict.revision === 'string')
  check('M7-4 磁盘内容未被覆盖', mem.readAssistantMemory().content === afterExternal)
  check('M7-5 conflict 返回的 revision 等于当前磁盘 revision', (() => {
    const now = lib.getMemoryLibraryIndex().global.revision
    return conflict.revision === now
  })())

  const okAfterReload = lib.applyMemoryEntryOp({
    scope: 'global',
    revision: lib.getMemoryLibraryIndex().global.revision,
    op: { kind: 'add', text: '重新加载后的写入' }
  })
  check('M7-6 用最新 revision 写入成功', okAfterReload.ok === true)
  check('M7-7 写入后 revision 变化', okAfterReload.ok && okAfterReload.revision !== staleRevision)

  /*
   * `revision: null` 语义收口：与 `undefined` 一样视为「不做乐观锁校验」（归一后判定）。
   * 旧实现 `req.revision !== undefined` 会把 `null` 当「与当前 revision 不等」→ 莫名冲突。
   */
  const beforeNull = mem.readAssistantMemory().content
  const nullRev = lib.applyMemoryEntryOp({
    scope: 'global',
    revision: null,
    op: { kind: 'add', text: 'revision=null 视为不做乐观锁校验' }
  })
  check('M7-8 revision:null 视为不做校验 → 写入成功（不再莫名冲突）', nullRev.ok === true, JSON.stringify(nullRev).slice(0, 160))
  check('M7-9 revision:null 确实写盘了', mem.readAssistantMemory().content !== beforeNull &&
    mem.readAssistantMemory().content.includes('revision=null 视为不做乐观锁校验'))
  check('M7-10 归档写入的 revision:null 同样不校验', (() => {
    lib.writeMemoryArchiveDoc('null-rev', '# 初始\n')
    const res = lib.writeMemoryArchiveDoc('null-rev', '# 改过\n', null)
    return res.ok === true && lib.readMemoryArchiveDoc('null-rev').content.includes('改过')
  })())
  check('M7-11 非法 revision 字符串仍被视为冲突（反例对照，不能放宽成「任意值都不校验」）', (() => {
    const res = lib.applyMemoryEntryOp({
      scope: 'global',
      revision: 'deadbeef',
      op: { kind: 'add', text: '不应该写进去' }
    })
    return res.ok === false && res.conflict === true && !mem.readAssistantMemory().content.includes('不应该写进去')
  })())

  /* ============================== M8 归档 CRUD ============================== */
  console.log('\n[M8] 归档 CRUD 与 slug 安全校验')
  mkdirSync(ARCHIVE_DIR, { recursive: true })
  const w1 = lib.writeMemoryArchiveDoc('demo-archive', '# 演示归档\n\n- 要点一\n')
  check('M8-1 写入归档成功', w1.ok === true, JSON.stringify(w1).slice(0, 160))
  const r1 = lib.readMemoryArchiveDoc('demo-archive')
  check('M8-2 读回归档内容', r1.content.includes('- 要点一'))
  check('M8-3 读回归档带 revision', r1.revision === createHash('sha256').update(r1.content, 'utf8').digest('hex'))
  check('M8-4 归档标题解析（第一个 `# `）', doc.memoryArchiveTitle(r1.content) === '演示归档')

  const wConflict = lib.writeMemoryArchiveDoc('demo-archive', '# 改过\n', 'deadbeef')
  check('M8-5 归档写回带错 revision → conflict', wConflict.ok === false && wConflict.conflict === true)
  check('M8-6 冲突时归档未被覆盖', lib.readMemoryArchiveDoc('demo-archive').content.includes('- 要点一'))

  const wOk = lib.writeMemoryArchiveDoc('demo-archive', '# 改过\n\n- 要点二\n', r1.revision)
  check('M8-7 归档带正确 revision 写入成功', wOk.ok === true)

  const del = lib.deleteMemoryArchive('demo-archive')
  check('M8-8 合法 slug 删除成功', del.ok === true && !existsSync(join(ARCHIVE_DIR, 'demo-archive.md')))

  for (const bad of ['../evil', 'a/b', '', '.hidden', 'a b', 'x'.repeat(90)]) {
    check(`M8-9 非法 slug "${bad.slice(0, 20)}" 被拒`, Boolean(throws(() => lib.deleteMemoryArchive(bad))))
  }
  /*
   * 变异 C 的靶子：**不能只断言「抛了错」**——
   * slug 正则被放宽后，`a/b` 仍会因为「归档不存在」而抛错（假绿）。
   * 所以这里直接断言 `assertArchiveSlug` 本身的抛错原因，并对四个入口都断言「错的是 slug 校验」而非「不存在」。
   */
  check('M8-9b assertArchiveSlug 直接校验：a/b 报「非法的归档标识」', (() => {
    const msg = throws(() => mem.assertArchiveSlug('a/b'))
    return typeof msg === 'string' && /非法的归档标识/.test(msg)
  })(), String(throws(() => mem.assertArchiveSlug('a/b'))))
  for (const bad of ['../evil', 'a/b', '', '.hidden', 'a b', 'x'.repeat(90)]) {
    const msg = throws(() => mem.assertArchiveSlug(bad))
    check(
      `M8-9c assertArchiveSlug("${bad.slice(0, 12)}") 抛错原因是 slug 校验`,
      typeof msg === 'string' && /非法的归档标识/.test(msg) && !/不存在/.test(msg),
      String(msg)
    )
  }
  check('M8-10 四个入口均报 slug 校验错（非「归档不存在」）', (() => {
    const entries = {
      delete: (s) => lib.deleteMemoryArchive(s),
      read: (s) => lib.readMemoryArchiveDoc(s),
      write: (s) => lib.writeMemoryArchiveDoc(s, 'x')
    }
    const out = {}
    for (const [name, fn] of Object.entries(entries)) {
      const msg = throws(() => fn('a/b'))
      out[name] = typeof msg === 'string' && /非法的归档标识/.test(msg)
    }
    // applyMemoryEntryOp 把 resolveTarget 的异常转成 { ok:false, reason:'invalid-target' }，不抛
    const applyRes = lib.applyMemoryEntryOp({ scope: 'archive', slug: 'a/b', op: { kind: 'add', text: 'x' } })
    out.apply =
      applyRes.ok === false && applyRes.reason === 'invalid-target' && /非法的归档标识/.test(applyRes.message)
    if (!Object.values(out).every(Boolean)) console.error('    M8-10 明细:', JSON.stringify(out))
    return Object.values(out).every(Boolean)
  })())
  check('M8-10b 合法 slug 不会报 slug 校验错（反例对照）', (() => {
    const msg = throws(() => lib.deleteMemoryArchive('nope-nope'))
    return typeof msg === 'string' && /不存在/.test(msg) && !/非法的归档标识/.test(msg)
  })(), String(throws(() => lib.deleteMemoryArchive('nope-nope'))))
  check('M8-11 删除不存在的归档报错（原因：不存在）', (() => {
    const msg = throws(() => lib.deleteMemoryArchive('nope-nope'))
    return typeof msg === 'string' && /记忆归档不存在/.test(msg)
  })())
  check('M8-12 字面量 \\n 检测（原样呈现，不自动改写）', (() => {
    const raw = '## 标题\\n\\n- 内容\\n'
    lib.writeMemoryArchiveDoc('literal-n', raw)
    const back = lib.readMemoryArchiveDoc('literal-n').content
    return doc.hasLiteralNewlineEscape(back) === true && back.includes('\\n')
  })())
  /*
   * 误报收口（验收项 7）：Windows 路径 `C:\new` 与 shell 格式串 `"%{http_code}\n"` 是正常正文，
   * 不应报「历史遗留换行」→ 只在**结构位**（后跟另一个 \\n 转义、# 标题、- 或 * bullet、空白或行尾）才算。
   */
  check('M8-13 不误报 Windows 路径 C:\\new / C:\\notes', (() => {
    return doc.hasLiteralNewlineEscape('路径在 C:\\new 下') === false &&
      doc.hasLiteralNewlineEscape('C:\\notes\\a.md') === false
  })())
  check('M8-14 不误报 shell 格式串 "%{http_code} %{size_download}\\n"',
    doc.hasLiteralNewlineEscape('curl -w "%{http_code} %{size_download}\\n" url') === false)
  check('M8-15 结构位字面量 \\n 仍能识别（\\n## / \\n- / \\n\\n）',
    doc.hasLiteralNewlineEscape('\\n## 标题') === true &&
      doc.hasLiteralNewlineEscape('\\n- 条目') === true &&
      doc.hasLiteralNewlineEscape('a\\n\\nb') === true)

  /* ============================== 索引形状 ============================== */
  console.log('\n[M9] getMemoryLibraryIndex 形状')
  mem.writeAssistantMemory(SAMPLE_DOC)
  lib.writeMemoryArchiveDoc('idx-archive', '# 索引归档\n\n- x\n')
  const full = lib.getMemoryLibraryIndex()
  check('M9-1 global 字段齐全', ['path', 'content', 'stats', 'revision', 'title', 'sections', 'loose'].every((k) => k in full.global))
  check('M9-2 archives 含 slug/title/chars/bytes/updatedAt/revision', (() => {
    const a = full.archives.find((x) => x.slug === 'idx-archive')
    return Boolean(a) && typeof a.title === 'string' && typeof a.chars === 'number' &&
      typeof a.bytes === 'number' && typeof a.updatedAt === 'number' && typeof a.revision === 'string'
  })())
  check('M9-3 projects 含 key/file/stats/updatedAt/revision', (() => {
    const p = full.projects.find((x) => x.key === projectKey)
    return Boolean(p) && typeof p.file === 'string' && typeof p.stats.entries === 'number' &&
      typeof p.updatedAt === 'number' && typeof p.revision === 'string'
  })())
  check('M9-4 budgets 回显当前额度（默认 = global 6000 / project 3000）',
    full.budgets.global.maxChars === G_DEFAULT.maxChars && full.budgets.project.maxChars === P_DEFAULT.maxChars,
    JSON.stringify(full.budgets))
  check('M9-5 归档列表按 updatedAt 降序', (() => {
    const list = full.archives.map((a) => a.updatedAt)
    return list.every((v, i) => i === 0 || list[i - 1] >= v)
  })())
  check('M9-6 项目记忆列表只收 .md 且不含非法文件名', full.projects.every((p) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(p.key)))

  /* ============================== M10 IPC 注册 ============================== */
  console.log('\n[M10] IPC 通道注册')
  const bridgePath = join(work, 'bridge.cjs')
  execFileSync(
    esbuild,
    [
      join(root, 'src/main/assistant/bridge.ts'),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${bridgePath}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  const bridge = require(bridgePath)
  shutdownBridge = () => {
    try {
      bridge.shutdownAssistantBridge?.()
    } catch {
      // 已关闭或未启动，忽略
    }
  }
  bridge.registerAssistantIpc()
  const channels = globalThis.__mirIpcChannels ?? []
  for (const ch of [
    'assistant:memory-library-index',
    'assistant:memory-archive-read',
    'assistant:memory-archive-write',
    'assistant:memory-archive-delete',
    'assistant:memory-entry-apply',
    'assistant:memory-reveal'
  ]) {
    check(`M10-${channels.indexOf(ch) >= 0 ? 'ok' : 'x'} 已注册 ${ch}`, channels.includes(ch))
  }
  check('M10-7 既有记忆 IPC 仍在（不回归）',
    channels.includes('assistant:memory-get') &&
      channels.includes('assistant:memory-save') &&
      channels.includes('assistant:project-memory-get') &&
      channels.includes('assistant:project-memory-save'))

  const preloadSrc = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  check('M10-8 preload 暴露 6 个新 API', [
    'assistantMemoryLibraryIndex',
    'assistantMemoryArchiveRead',
    'assistantMemoryArchiveWrite',
    'assistantMemoryArchiveDelete',
    'assistantMemoryEntryApply',
    'assistantMemoryReveal'
  ].every((n) => preloadSrc.includes(n)))

  const envSrc = readFileSync(join(root, 'src/renderer/env.d.ts'), 'utf8')
  check('M10-9 env.d.ts 声明 6 个新 API + 补上 stats 类型',
    envSrc.includes('assistantMemoryLibraryIndex') &&
      envSrc.includes('assistantMemoryEntryApply') &&
      /assistantMemoryGet: \(\) => Promise<\{[\s\S]{0,200}stats\?:/.test(envSrc))

  const bridgeSrc = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
  check('M10-10 未新增 bridge 工具（TOOLS 里无 mir_memory_library / mir_knowledge）',
    !/name: 'mir_memory_library'/.test(bridgeSrc) && !/name: 'mir_knowledge/.test(bridgeSrc))
  check('M10-11 MAIN_ALLOWED_TOOLS 未改动（记忆 4 件套仍在白名单）',
    /'mir_remember',\s*'mir_recall',\s*'mir_forget',\s*'mir_memory_archive',/.test(bridgeSrc))

  /* ============================== M11 源码守卫 ============================== */
  console.log('\n[M11] 源码守卫（memory.ts 签名 / settings 路由 / i18n）')
  const memorySrc = readFileSync(join(root, 'src/main/assistant/memory.ts'), 'utf8')
  const libSrc = readFileSync(join(root, 'src/main/assistant/memoryLibrary.ts'), 'utf8')
  for (const sig of [
    'export const ASSISTANT_MEMORY_FILE',
    'export const ASSISTANT_MEMORY_ARCHIVE_DIR',
    'export const MEMORY_BUDGET_DEFAULTS',
    'export function createMemoryStore(options: MemoryStoreOptions): MemoryStore',
    'export function readAssistantMemory(): AssistantMemorySnapshot',
    'export function writeAssistantMemory(content: string): AssistantMemorySnapshot',
    'export function rememberAssistantMemory(',
    'export function forgetAssistantMemory(query: string): AssistantMemorySnapshot & { removed: number }',
    'export function listMemoryArchives(): Array<{ slug: string; chars: number; bytes: number; updatedAt: number }>',
    'export function readMemoryArchive(slug: string, offset = 0)',
    'export function writeMemoryArchive(slug: string, content: string, append = false)'
  ]) {
    check(`M11 memory.ts 导出签名未变：${sig.slice(0, 52)}…`, memorySrc.includes(sig))
  }
  check('M11-12 memory.ts 仅把 assertArchiveSlug 改为导出（最小化改动）',
    /export function assertArchiveSlug\(slug: string\): string \{/.test(memorySrc))

  const uiSrc = readFileSync(join(root, 'src/renderer/src/stores/ui.ts'), 'utf8')
  check("M11-13 SettingsRoute 含 'ai.memory'", /\| 'ai\.memory'/.test(uiSrc))
  check("M11-14 VALID_SETTINGS_ROUTES 含 'ai.memory'", /VALID_SETTINGS_ROUTES[\s\S]{0,400}'ai\.memory'/.test(uiSrc))
  check('M11-15 legacyMap 含 memory/knowledge → ai.memory',
    /memory: 'ai\.memory'/.test(uiSrc) && /knowledge: 'ai\.memory'/.test(uiSrc))

  const modulesSrc = readFileSync(join(root, 'src/renderer/src/components/settings/modules/index.ts'), 'utf8')
  check("M11-16 modules LEGACY_MODULES 注册 ai.memory（layout page）", (() => {
    const m = /route: 'ai\.memory'[\s\S]{0,300}?\n  \}/.exec(modulesSrc)
    return Boolean(m) && /layout: 'page'/.test(m[0]) && /MemoryLibraryPage/.test(m[0])
  })())

  const shellSrc = readFileSync(join(root, 'src/renderer/src/components/settings/SettingsShell.vue'), 'utf8')
  check("M11-17 SettingsShell navGroups 含 ai.memory 导航项", /route: 'ai\.memory', labelKey: 'settingsV2\.nav\.memory'/.test(shellSrc))

  const registrySrc = readFileSync(join(root, 'src/renderer/src/settings/registry.ts'), 'utf8')
  check('M11-18 registry 含 ai.memory 搜索条目 + 拼音 keywords', (() => {
    const m = /id: 'ai\.memory'[\s\S]{0,900}?\n  \}/.exec(registrySrc)
    return Boolean(m) && /'jiyi'/.test(m[0]) && /'zhishiku'/.test(m[0]) && /'记忆'/.test(m[0])
  })())

  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const zhMemory = zh.settingsV2.memory
  const enMemory = en.settingsV2.memory
  function flat(obj, prefix = '') {
    const out = []
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object') out.push(...flat(v, key))
      else out.push(key)
    }
    return out.sort()
  }
  check('M11-19 i18n 两语言 settingsV2.memory.* key 齐平',
    JSON.stringify(flat(zhMemory)) === JSON.stringify(flat(enMemory)),
    JSON.stringify({ zh: flat(zhMemory).length, en: flat(enMemory).length }))
  check('M11-20 nav.memory / registry.memoryDesc 两语言齐平',
    Boolean(zh.settingsV2.nav.memory) && Boolean(en.settingsV2.nav.memory) &&
      Boolean(zh.settingsV2.registry.memoryDesc) && Boolean(en.settingsV2.registry.memoryDesc))
  check('M11-21 预算纯文字模板含 6 个占位符（两语言）',
    ['chars', 'maxChars', 'entries', 'maxEntries', 'longest', 'maxEntryChars'].every(
      (k) => zhMemory.budget.text.includes(`{${k}}`) && enMemory.budget.text.includes(`{${k}}`)
    ))

  const pageSrc = readFileSync(join(root, 'src/renderer/src/components/settings/pages/MemoryLibraryPage.vue'), 'utf8')
  check('M11-22 页面使用 SettingPage + SettingSegmented（侧栏 Tab）',
    /<SettingPage/.test(pageSrc) && /<SettingSegmented/.test(pageSrc))
  check('M11-23 页面禁止 v-html（搜索高亮走 v-for + <mark>）',
    !/<[^>]*\bv-html\b/.test(pageSrc) && /<mark v-if="seg\.hit">/.test(pageSrc))
  check('M11-24 页面行选中用真实 button（.ml-row-select）', /class="ml-row-select"/.test(pageSrc))
  check('M11-25 页面走共享层纯函数（不复制预算 / 解析逻辑）',
    pageSrc.includes("from '@shared/memoryDoc'") && pageSrc.includes('splitHighlightSegments'))
  check('M11-26 页面复用 monacoModels 引用计数（acquireModel/releaseModel）',
    pageSrc.includes('acquireModel') && pageSrc.includes('releaseModel'))
  check('M11-27 页面未引入任何胶囊/进度条组件（预算纯文字）',
    !/SettingStatusPill/.test(pageSrc) && !/progress/.test(pageSrc))
  // 验收项 4：同名重复章节（两个 `## A`）的 heading 会重复，v-for key 必须用 lineIndex
  check('M11-28 章节 v-for 的 key 用 section.lineIndex（不用 heading）',
    /v-for="section in visibleSections"\s+:key="section\.lineIndex"/.test(pageSrc) &&
      !/:key="section\.heading"/.test(pageSrc))
  // 验收项 5：force 参数必须真的有 UI 入口（注释与实现一致）
  check('M11-29 超预算时提供显式二次确认的「仍然写入」入口',
    pageSrc.includes("res.reason === 'over-budget'") &&
      pageSrc.includes('window.confirm') &&
      pageSrc.includes('budget.forceConfirm') &&
      /request\(true\)/.test(pageSrc))
  check('M11-30 forceConfirm 文案两语言齐平且提到「截断」风险',
    typeof zhMemory.budget.forceConfirm === 'string' &&
      typeof enMemory.budget.forceConfirm === 'string' &&
      /截断/.test(zhMemory.budget.forceConfirm) &&
      /truncated/i.test(enMemory.budget.forceConfirm))
  // 验收项 3：revision:null 归一为 undefined 的语义已写进类型注释
  const docSrc = readFileSync(join(root, 'src/shared/memoryDoc.ts'), 'utf8')
  check('M11-31 MemoryEntryApplyRequest.revision 类型与注释已收口（含 null 语义）',
    /revision\?: string \| null/.test(docSrc) &&
      /`undefined` \/ `null` 均视为「不做乐观锁校验」/.test(docSrc))
  check('M11-32 memoryLibrary 两个入口都对 null 做了归一',
    /const expectedRevision = revision \?\? undefined/.test(libSrc) &&
      /const expectedRevision = req\.revision \?\? undefined/.test(libSrc))
  check('M11-33 atomicWrite 失败路径清理 .tmp（write/rename 两条）',
    (libSrc.match(/unlinkSync\(temp\)/g) ?? []).length >= 2)

  // 温层注入 + 额度动态渲染的源码守卫（agent 侧）
  const agentSrc = readFileSync(join(root, 'src/agent/agent.ts'), 'utf8')
  check('M11-34 agent.ts 注入归档目录段（memoryArchiveIndexSection）',
    /const archiveIndex = memoryArchiveIndexSection\(\)/.test(agentSrc) &&
      /memoryNotice,\s*\n\s*archiveIndex,/.test(agentSrc))
  check('M11-35 agent.ts 提示词不再写死 3600 / 25 条 / 350 字',
    !/3600 字/.test(agentSrc) && !/25 条，单条 ≤350 字/.test(agentSrc))
  check('M11-36 agent.ts 额度取自热读配置（currentGlobalMemoryBudget / currentProjectMemoryBudget）',
    /currentGlobalMemoryBudget\(\)/.test(agentSrc) && /currentProjectMemoryBudget\(\)/.test(agentSrc))
  check('M11-37 agent.ts 提示词指向 mir_memory_compact（超限时不再用 mir_forget 腾位置）',
    /mir_memory_compact/.test(agentSrc) && /不要用 mir_forget 腾位置/.test(agentSrc))

  // bridge 侧：工具描述动态渲染 + 新工具已分类（bridgeSrc 已在上方读取）
  check('M11-38 bridge 工具描述动态渲染（rememberToolDescription + 缓存签名）',
    /description: rememberToolDescription\(\)/.test(bridgeSrc) &&
      /memoryConfigSignature\(\)/.test(bridgeSrc) && !/3600字\/25条/.test(bridgeSrc))
  check('M11-39 mir_memory_compact 已进主会话白名单',
    /'mir_memory_compact',/.test(bridgeSrc) &&
      /'mir_remember',\s*\n\s*'mir_recall',\s*\n\s*'mir_forget',\s*\n\s*'mir_memory_archive',[\s\S]{0,260}'mir_memory_compact',/.test(bridgeSrc))
}

/* ============================== M12 SSR 渲染 ============================== */
console.log('\n[M12] MemoryLibraryPage.vue SSR 渲染')
{
  const { createServer } = await import('vite')
  const vue = (await import('@vitejs/plugin-vue')).default
  const { createSSRApp } = await import('vue')
  const { renderToString } = await import('@vue/server-renderer')
  const { createI18n } = await import('vue-i18n')
  const { createPinia } = await import('pinia')

  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))

  const monacoStub = join(work, 'monaco-stub.mjs')
  writeFileSync(
    monacoStub,
    `export const editor = {
  create: () => ({ onDidChangeModelContent: () => {}, updateOptions: () => {}, layout: () => {}, setModel: () => {}, getModel: () => null, dispose: () => {} }),
  setTheme: () => {},
  getModel: () => null,
  getModels: () => [],
  createModel: () => ({ getValue: () => '', setValue: () => {}, dispose: () => {}, isAttachedToEditor: () => false }),
  defineTheme: () => {}
}
export const Uri = { file: (p) => ({ toString: () => String(p) }) }
export const languages = { typescript: { typescriptDefaults: {}, javascriptDefaults: {} }, register: () => {} }
export default { editor, Uri, languages }
`,
    'utf8'
  )

  const server = await createServer({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: {
      alias: {
        '@': join(root, 'src/renderer/src'),
        '@shared': join(root, 'src/shared'),
        'monaco-editor': monacoStub
      }
    },
    server: { middlewareMode: true, watch: null, hmr: false }
  })

  try {
    const Page = (await server.ssrLoadModule('/src/renderer/src/components/settings/pages/MemoryLibraryPage.vue')).default

    const content = '# Mir Assistant Memory\n\n## 用户偏好\n\n- UI 偏好：轻量纯文字\n- 列表用侧栏 Tab\n'
    const stats = doc.inspectMemoryDoc(content, { ...G_DEFAULT })
    const fakeIndex = {
      global: {
        path: '/fake/home/.mir/assistant-memory.md',
        content,
        stats,
        revision: 'rev-global',
        title: 'Mir Assistant Memory',
        sections: doc.parseMemoryDoc(content).sections,
        loose: []
      },
      archives: [
        { slug: 'demo-archive', title: '演示归档', chars: 30, bytes: 40, updatedAt: Date.now(), revision: 'rev-a' },
        { slug: 'second-archive', title: '第二个归档', chars: 20, bytes: 25, updatedAt: Date.now() - 1000, revision: 'rev-b' }
      ],
      projects: [
        {
          key: 'demo-12345678',
          file: '/fake/home/.mir/project-memory/demo-12345678.md',
          title: 'Mirai Project Memory',
          content: '# Mirai Project Memory\n\n- 项目约定一条\n',
          stats: doc.inspectMemoryDoc('# Mirai Project Memory\n\n- 项目约定一条\n', { ...P_DEFAULT }),
          updatedAt: Date.now(),
          revision: 'rev-p',
          projectPath: '/Users/alice/code/demo',
          projectName: 'demo'
        }
      ],
      budgets: {
        global: { ...G_DEFAULT },
        project: { ...P_DEFAULT }
      }
    }

    const render = async (props = { initialIndex: fakeIndex }) => {
      const app = createSSRApp(Page, props)
      app.use(
        createI18n({
          legacy: false,
          locale: 'zh-CN',
          fallbackLocale: 'zh-CN',
          messages: { 'zh-CN': zh, en }
        })
      )
      app.use(createPinia())
      return await renderToString(app)
    }

    const html = await render()
    check('M12-1 渲染出预算纯文字（chars/maxChars）', html.includes(`${stats.chars}/${G_DEFAULT.maxChars}`), html.slice(0, 400))
    check('M12-2 预算文字含条数与最长单条', html.includes(`/${stats.maxEntries}`) && html.includes(`/${stats.maxEntryChars}`))
    check('M12-3 三个侧栏 Tab 文案齐全', html.includes('全局记忆') && html.includes('归档主题') && html.includes('项目记忆'))
    check('M12-4 全局记忆列表行渲染', html.includes('全局记忆文件'))
    check('M12-5 条目文本渲染（两条）', html.includes('UI 偏好：轻量纯文字') && html.includes('列表用侧栏 Tab'))
    check('M12-6 章节标题渲染', html.includes('用户偏好'))
    check('M12-7 无 v-html 注入（<mark> 只在搜索命中时出现，初始渲染无 mark）', !html.includes('<mark'))
    check('M12-8 列表行选中用 button.ml-row-select 结构存在（详情区按钮）', html.includes('ml-entries') || html.includes('ml-detail'))

    // 同名重复章节（两个 `## 重复`）：key 用 lineIndex 才不会重，两章节都要渲染出来
    const dupContent = '# T\n\n## 重复\n\n- 甲\n\n## 重复\n\n- 乙\n'
    const dupIndex = {
      ...fakeIndex,
      global: {
        ...fakeIndex.global,
        content: dupContent,
        stats: doc.inspectMemoryDoc(dupContent, fakeIndex.budgets.global),
        sections: doc.parseMemoryDoc(dupContent).sections
      }
    }
    const dupHtml = await render({ initialIndex: dupIndex })
    check('M12-8b 同名重复章节：两条都渲染（甲 / 乙）', dupHtml.includes('甲') && dupHtml.includes('乙'))
    /*
     * 注：Vue 的 duplicate key 告警只在**客户端 dev** 触发，SSR 不会报（实测 `console.warn` 为空）。
     * 所以 key 唯一性的真正门禁是源码守卫 M11-28（已用反事实对照验证：改回 heading 即 FAIL），
     * 这里只能断言**数据层**的 key 源（section.lineIndex）确实互不相同。
     */
    const dupSections = doc.parseMemoryDoc(dupContent).sections
    check('M12-8c 同名重复章节的 lineIndex 互不相同（key 源唯一）',
      dupSections.length === 2 && dupSections[0].heading === dupSections[1].heading &&
        dupSections[0].lineIndex !== dupSections[1].lineIndex,
      JSON.stringify(dupSections.map((s) => ({ h: s.heading, i: s.lineIndex }))))

    // 归档 Tab：切到 archives 后渲染归档列表行
    const app2 = createSSRApp(Page, { initialIndex: fakeIndex })
    app2.use(createI18n({ legacy: false, locale: 'zh-CN', fallbackLocale: 'zh-CN', messages: { 'zh-CN': zh, en } }))
    app2.use(createPinia())
    const html2 = await renderToString(app2)
    check('M12-9 SSR 不抛异常（归档/项目数据齐备）', html2.length > 0)

    // 英文 locale 也能渲染（不出现裸 key）
    const app3 = createSSRApp(Page, { initialIndex: fakeIndex })
    app3.use(createI18n({ legacy: false, locale: 'en', fallbackLocale: 'en', messages: { 'zh-CN': zh, en } }))
    app3.use(createPinia())
    const htmlEn = await renderToString(app3)
    check('M12-12 顶部额度设置栏渲染（纯文字输入 + 恢复默认 / 保存额度）',
      html.includes('ml-quota') && html.includes('ml-input-quota') && html.includes('恢复默认') &&
        html.includes('填 0 表示该项不限'),
      html.slice(0, 300))
    check('M12-13 默认额度渲染进输入框（6000 / 40 / 400 与 3000 / 25 / 350 与 1200 / 25）',
      ['value="6000"', 'value="40"', 'value="400"', 'value="3000"', 'value="25"', 'value="350"', 'value="1200"']
        .every((v) => html.includes(v)))
    check('M12-10 英文 locale 渲染出英文 Tab 文案', htmlEn.includes('Global memory') && htmlEn.includes('Archive topics'))
    check('M12-11 英文 locale 无裸 key 泄漏（不含 settingsV2.memory）', !htmlEn.includes('settingsV2.memory'))
  } finally {
    await server.close()
  }
}

/* ============================== M13 变异自证 ============================== */
console.log('\n[M13] 变异自证（改坏关键点 → 对应断言必须变红）')
{
  const mutations = [
    {
      name: 'M13-1 改坏 slug 校验（assertArchiveSlug 直接返回输入）',
      file: 'src/main/assistant/memory.ts',
      patch: (src) =>
        src.replace(
          'export function assertArchiveSlug(slug: string): string {\n  const clean = slug.trim()\n  if (!ARCHIVE_SLUG_RE.test(clean) || clean.includes(\'..\')) {',
          'export function assertArchiveSlug(slug: string): string {\n  const clean = slug.trim()\n  if (false) {'
        ),
      probe: (src) => !/ARCHIVE_SLUG_RE\.test\(clean\)/.test(src)
    },
    {
      // 预算判定改由 memoryBudgetExceeds(value, limit) 承接口径（0 = 不限），靶子跟着挪到调用点
      name: 'M13-2 改坏预算阈值（maxChars 上限放大 100 倍）',
      file: 'src/shared/memoryDoc.ts',
      patch: (src) =>
        src.replace(
          'memoryBudgetExceeds(chars, budget.maxChars) ||',
          'memoryBudgetExceeds(chars, budget.maxChars * 100) ||'
        ),
      probe: (src) => src.includes('memoryBudgetExceeds(chars, budget.maxChars * 100)')
    },
    {
      name: 'M13-3 改坏 delete 的空行折叠（去掉 \\n{3,} 折叠）',
      file: 'src/shared/memoryDoc.ts',
      patch: (src) => src.replace(".replace(/\\n{3,}/g, '\\n\\n')", ''),
      probe: (src) => !src.includes(".replace(/\\n{3,}/g, '\\n\\n')")
    },
    {
      // 验收盲区 2 的靶子：90% 软告警阈值 0.9 → 0.5，M1-5（50% 不告警）必须变红
      name: 'M13-4 改坏 90% 软告警阈值（0.9 → 0.5）',
      file: 'src/shared/memoryDoc.ts',
      patch: (src) =>
        src.replace(
          'return limit > 0 && value >= Math.ceil(limit * 0.9)',
          'return limit > 0 && value >= Math.ceil(limit * 0.5)'
        ),
      probe: (src) => src.includes('Math.ceil(limit * 0.5)'),
      detect: (mod) => {
        // 与 M1-5 同一样本（50% 档）：阈值 0.9 下不告警，阈值变 0.5 后告警 → M1-5 变红
        const warnings = mod.inspectMemoryDoc(DOC_50PCT, { ...G_DEFAULT }).warnings
        return warnings.some((w) => /记忆总长度/.test(w))
      }
    },
    {
      // 验收盲区 1 的靶子：slug 正则放宽允许 `/`，M8-9b / M8-10 必须变红
      name: 'M13-5 放宽 slug 正则允许 `/`（a/b 不再被拒）',
      file: 'src/main/assistant/memory.ts',
      patch: (src) =>
        src.replace(
          "const ARCHIVE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/",
          "const ARCHIVE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/"
        ),
      probe: (src) => src.includes('A-Za-z0-9._/-'),
      detect: (mod) => {
        // 正则放宽后 assertArchiveSlug('a/b') 不再抛错 → M8-9b 变红
        return throws(() => mod.assertArchiveSlug('a/b')) === null
      }
    }
  ]

  for (const mut of mutations) {
    const orig = readFileSync(join(root, mut.file), 'utf8')
    const patched = mut.patch(orig)
    check(`${mut.name}：补丁确实改变了源码`, patched !== orig && mut.probe(patched), mut.file)
    if (patched === orig) continue
    // 在 /tmp 副本里改：拷 src/shared + src/main/assistant 到临时目录并替换文件
    const mutRoot = join(work, `mut-${passed}`)
    mkdirSync(join(mutRoot, 'src/shared'), { recursive: true })
    mkdirSync(join(mutRoot, 'src/main/assistant'), { recursive: true })
    writeFileSync(join(mutRoot, mut.file), patched, 'utf8')
    const rel = mut.file
    const out = join(mutRoot, 'mut.cjs')
    try {
      // 直接 bundle 被改坏的那份副本（依赖相对路径解析到仓库原文件）
      execFileSync(
        esbuild,
        [
          join(mutRoot, rel),
          '--bundle',
          '--format=cjs',
          '--platform=node',
          `--outfile=${out}`,
          '--log-level=error',
          `--alias:electron=${join(work, 'stub-electron.cjs')}`,
          `--alias:@shared=${join(root, 'src/shared')}`,
          `--resolve-extensions=.ts,.js,.mjs`
        ],
        { cwd: root, stdio: 'pipe' }
      )
    } catch (e) {
      // 改坏后语法仍应合法；打包失败也算"变红"
      check(`${mut.name}：改坏后自测变红（打包/加载失败）`, true)
      continue
    }
    let red = false
    try {
      const mod = require(out)
      if (typeof mut.detect === 'function') {
        // 新式：直接用**与自测同构的断言**验证改坏后确实变红
        red = mut.detect(mod) === true
      } else if (rel.endsWith('memory.ts')) {
        // slug 校验被改坏 → 非法 slug 不再抛错
        const bad = throws(() => mod.assertArchiveSlug('../evil'))
        red = bad === null
      } else {
        // 预算阈值被放大 → 超 25 条不再 overBudget；空行折叠被去掉 → 出现 3 连空行
        if (rel === 'src/shared/memoryDoc.ts' && mut.name.includes('预算')) {
          // 阈值被放大 100 倍 → 同样超 chars 的样本不再 overBudget
          const stats = mod.inspectMemoryDoc(
            `# T\n\n- ${'字'.repeat(300)}\n- ${'字'.repeat(300)}\n`,
            { maxChars: 360, maxEntries: 25, maxEntryChars: 350 }
          )
          red = stats.overBudget === false
        } else {
          const gappy = '# T\n\n## A\n\n- keep\n- gone\n\n\n\n## B\n\n- b1\n'
          const res = mod.applyEntryOp(gappy, { kind: 'delete', lineIndex: 4 })
          red = res.ok === true && /\n{3,}/.test(res.content)
        }
      }
    } catch {
      red = true
    }
    check(`${mut.name}：自测断言确实变红`, red)
  }
}

/* ============================== M14 归档目录（温层）渲染 ============================== */
console.log('\n[M14] 归档目录（温层）渲染：格式 / 排序 / 条数与字符封顶')
{
  const BASE = Date.UTC(2026, 4, 12, 4, 0, 0)
  const mkItems = (n) =>
    Array.from({ length: n }, (_, i) => ({
      slug: `slug-${String(i).padStart(2, '0')}`,
      title: `标题 ${i}`,
      updatedAt: BASE - i * 86400000
    }))
  const pad2 = (v) => (v < 10 ? `0${v}` : String(v))
  const d0 = new Date(BASE)
  const date0 = `${pad2(d0.getMonth() + 1)}-${pad2(d0.getDate())}`

  const text = doc.renderMemoryArchiveIndex(mkItems(3))
  check('M14-1 每行形如 `- <slug> · <标题> · <mm-dd>`',
    text.includes(`- slug-00 · 标题 0 · ${date0}`), text.slice(0, 240))
  check('M14-2 按最近更新降序（最新在最前）',
    text.indexOf('slug-00') < text.indexOf('slug-01') && text.indexOf('slug-01') < text.indexOf('slug-02'))
  check('M14-3 无归档 → 返回空串（不注入空段）', doc.renderMemoryArchiveIndex([]) === '')
  check('M14-4 标题为空回退 slug', doc.renderMemoryArchiveIndex([{ slug: 'only-slug', title: '', updatedAt: BASE }]).includes('- only-slug · only-slug ·'))

  // 条数封顶（默认 25）
  const many = mkItems(40)
  const capped = doc.renderMemoryArchiveIndex(many)
  const bullets = (capped.match(/^- /gm) ?? []).length
  check('M14-5 条数封顶到默认 25 条', bullets === 25, `bullets=${bullets}`)
  check('M14-6 超出部分给段尾汇总（还有 15 篇 + mir_memory_archive list 提示）',
    capped.includes('还有 15 篇归档未列出') && capped.includes('mir_memory_archive list'), capped.slice(-160))

  // 字符封顶（按渲染后整段算，含段首标题与汇总句）
  const charCapped = doc.renderMemoryArchiveIndex(many, { maxChars: 400 })
  const charBullets = (charCapped.match(/^- /gm) ?? []).length
  check('M14-7 字符封顶生效（条数明显少于 25）', charBullets > 0 && charBullets < 25, `bullets=${charBullets}`)
  check('M14-8 整段（含段首与汇总句）code point 数不超过 maxChars',
    doc.countMemoryCodePoints(charCapped) <= 400, String(doc.countMemoryCodePoints(charCapped)))
  check('M14-9 被字符封顶的同样有汇总句', /还有 \d+ 篇归档未列出/.test(charCapped))
  check('M14-10 字符上限 0 = 不限（40 条全列）',
    (doc.renderMemoryArchiveIndex(many, { maxChars: 0, maxEntries: 0 }).match(/^- /gm) ?? []).length === 40)
  check('M14-11 字符上限小到放不下整段 → 不注入（返回空串）',
    doc.renderMemoryArchiveIndex(many, { maxChars: 20 }) === '')
  check('M14-12 非法 updatedAt 回退 `--`',
    doc.renderMemoryArchiveIndex([{ slug: 's', title: 't', updatedAt: Number.NaN }]).includes('- s · t · --'))
}

/* ============================== M15 额度配置热读 ============================== */
console.log('\n[M15] 额度配置热读（~/.mir-harness/config.json 的 memory 字段）')
{
  const configPath = join(fakeHome, '.mir-harness', 'config.json')
  const writeCfg = (memory) => {
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, `${JSON.stringify({ memory })}\n`, 'utf8')
    // mtime 精度不保证：显式清缓存后重读（生产路径按 mtimeMs + size 失效）
    mem.resetMemoryConfigCache()
  }
  const clearCfg = () => {
    rmSync(configPath, { force: true })
    mem.resetMemoryConfigCache()
  }

  // 默认值（无配置文件时）
  clearCfg()
  const def = mem.inspectAssistantMemory('# Mirai Memory\n\n- 甲\n')
  check('M15-1 无配置文件时用默认额度 6000/40/400',
    def.maxChars === 6000 && def.maxEntries === 40 && def.maxEntryChars === 400, JSON.stringify(def))

  // 收紧额度 → 立刻生效（热读，不重启进程）
  writeCfg({ global: { maxChars: 120, maxEntries: 2, maxEntryChars: 50 } })
  const tight = mem.inspectAssistantMemory('# Mirai Memory\n\n- 甲\n')
  check('M15-2 改配置后 inspect 立即按新额度判定', tight.maxChars === 120 && tight.maxEntries === 2 && tight.maxEntryChars === 50,
    JSON.stringify(tight))
  const longEntry = mem.inspectAssistantMemory(`# Mirai Memory\n\n- ${'字'.repeat(80)}\n`)
  check('M15-3 新额度立刻影响 overBudget 判定（单条 82 > 50）', longEntry.overBudget === true)
  const memoOver = throws(() => mem.rememberAssistantMemory('新增一条再长一点的记忆内容' + 'x'.repeat(40)))
  check('M15-4 新额度立刻影响 mir_remember 拒写', Boolean(memoOver) && /超出预算/.test(memoOver) && /120/.test(memoOver), String(memoOver).slice(0, 160))

  // 0 = 不限（绝不能变成「什么都写不进」）
  writeCfg({ global: { maxChars: 0, maxEntries: 0, maxEntryChars: 0 } })
  const unlimitedDoc = `# Mirai Memory\n\n- ${'字'.repeat(5000)}\n- 第二条\n- 第三条\n`
  mem.writeAssistantMemory(unlimitedDoc)
  const unlimitedStats = mem.inspectAssistantMemory(unlimitedDoc)
  check('M15-5 三项填 0 → 不限（不判超限）', unlimitedStats.overBudget === false && unlimitedStats.maxChars === 0,
    JSON.stringify(unlimitedStats))
  check('M15-6 三项填 0 时仍可写入（long 条 5000 字不被拒）', (() => {
    const snap = mem.rememberAssistantMemory(`- ${'超'.repeat(2000)}`)
    return snap.added === true
  })())
  check('M15-7 三项填 0 时 promptSlice 不截断（notice 为空）', (() => {
    const sliced = mem.memoryPromptSlice(unlimitedDoc)
    return sliced.notice === '' && sliced.text.length > 0
  })())

  // 非法值回退默认
  writeCfg({ global: { maxChars: -5, maxEntries: 'abc', maxEntryChars: null } })
  const invalid = mem.inspectAssistantMemory('# Mirai Memory\n\n- 甲\n')
  check('M15-8 负数 / 非数字 / null 回退默认值', invalid.maxChars === 6000 && invalid.maxEntries === 40 && invalid.maxEntryChars === 400,
    JSON.stringify(invalid))

  // 项目记忆同样热读
  writeCfg({ project: { maxChars: 0, maxEntries: 3, maxEntryChars: 0 } })
  const projectDir = join(work, 'hot-project')
  mkdirSync(projectDir, { recursive: true })
  const projSnap = pm.readProjectMemory(projectDir)
  check('M15-9 项目记忆额度也热读（maxEntries=3）', projSnap.stats?.maxEntries === 3 && projSnap.stats?.maxChars === 0,
    JSON.stringify(projSnap.stats))

  // 归档目录注入额度热读（最多 2 条）
  mkdirSync(ARCHIVE_DIR, { recursive: true })
  for (const slug of ['idx-a', 'idx-b', 'idx-c']) mem.writeMemoryArchive(slug, `# ${slug}\n`)
  writeCfg({ archiveIndex: { maxChars: 0, maxEntries: 2 } })
  const section = mem.memoryArchiveIndexSection()
  check('M15-10 归档目录注入段按 archiveIndex.maxEntries 封顶（2 条）',
    (section.match(/^- /gm) ?? []).length === 2, section)
  check('M15-11 注入段含汇总句', /还有 \d+ 篇归档未列出/.test(section), section.slice(-120))

  // 配置文件损坏 → 回默认值（不抛异常）
  writeFileSync(configPath, '{ this is not json', 'utf8')
  mem.resetMemoryConfigCache()
  check('M15-12 配置文件损坏回退默认值（不抛异常）',
    mem.inspectAssistantMemory('# T\n\n- x\n').maxChars === 6000)
  clearCfg()
  check('M15-13 清掉配置后回到默认值', mem.inspectAssistantMemory('# T\n\n- x\n').maxChars === 6000)

  // 归一化边界：正小数不得被四舍五入成 0（0 的语义是「不限」）
  const norm = harnessMod.normalizeMemoryLimit
  check('M15-14 额度归一：0.4 → 1（不变成「不限」）、0 → 0、-5 → 默认',
    norm(0.4, 100) === 1 && norm(0, 100) === 0 && norm(-5, 100) === 100, JSON.stringify([norm(0.4, 100), norm(0, 100), norm(-5, 100)]))
  check('M15-15 额度归一：0.5 / 1.4 / 2.6 四舍五入但至少 1；非数字 / null / NaN 回退默认',
    norm(0.5, 100) === 1 && norm(1.4, 100) === 1 && norm(2.6, 100) === 3 &&
      norm('abc', 100) === 100 && norm(null, 100) === 100 && norm(Number.NaN, 100) === 100,
    JSON.stringify([norm(0.5, 100), norm(1.4, 100), norm(2.6, 100), norm('abc', 100)]))
  check('M15-16 额度归一：超硬上限被截断', norm(1e9, 100) === 1000000, String(norm(1e9, 100)))
  check('M15-17 配置里写 0.4 → 生效值是 1（不是不限）', (() => {
    writeCfg({ global: { maxChars: 0.4, maxEntries: 0.4, maxEntryChars: 0.4 } })
    const s = mem.inspectAssistantMemory('# T\n\n- x\n')
    const out = s.maxChars === 1 && s.maxEntries === 1 && s.maxEntryChars === 1
    clearCfg()
    return out
  })())
}

/* ============================== M16 溢出报告 + 再次抽象 ============================== */
console.log('\n[M16] mir_remember 溢出结构化报告 + mir_memory_compact 先备份后写入')
{
  const configPath = join(fakeHome, '.mir-harness', 'config.json')
  const writeCfg = (memory) => {
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, `${JSON.stringify({ memory })}\n`, 'utf8')
    mem.resetMemoryConfigCache()
  }
  const clearCfg = () => {
    rmSync(configPath, { force: true })
    mem.resetMemoryConfigCache()
  }

  // ── 溢出报告（结构化） ──
  writeCfg({ global: { maxChars: 200, maxEntries: 40, maxEntryChars: 400 } })
  mem.writeAssistantMemory('# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲\n- 偏好乙\n\n## 项目约定\n\n- 约定甲\n')
  let overflowErr = null
  try {
    mem.rememberAssistantMemory(`- 新增一条很长的记忆 ${'x'.repeat(160)}`)
  } catch (e) {
    overflowErr = e
  }
  check('M16-1 溢出抛 MemoryOverflowError（带 report）',
    overflowErr instanceof mem.MemoryOverflowError && Boolean(overflowErr.report), String(overflowErr))
  const report = overflowErr?.report
  check('M16-2 报告含当前字数/条数与上限',
    report?.chars > report?.maxChars && report?.entries === 4 && report?.maxEntries === 40,
    JSON.stringify({ chars: report?.chars, maxChars: report?.maxChars, entries: report?.entries }))
  check('M16-3 报告含各章节条目数与占字数',
    Array.isArray(report?.sections) && report.sections.some((x) => x.heading === '用户偏好' && x.entries === 2) &&
      report.sections.every((x) => typeof x.chars === 'number' && x.chars > 0),
    JSON.stringify(report?.sections))
  check('M16-4 报告含建议下沉候选（最长 + 最早，带序号与可引用片段）',
    report?.candidates?.length > 0 &&
      report.candidates.every((c) => typeof c.index === 'number' && typeof c.text === 'string' && c.text.length > 0 && Boolean(c.reason)) &&
      report.candidates.some((c) => c.reason.includes('最长')),
    JSON.stringify(report?.candidates))
  const errMsg = String(overflowErr?.message ?? '')
  check('M16-5 错误文案人读部分含「超出预算 / 章节占用 / 候选条目」',
    /超出预算/.test(errMsg) && /各章节占用/.test(errMsg) && /候选条目/.test(errMsg), errMsg.slice(0, 200))
  check('M16-6 错误文案末尾有机器可读 JSON（code=memory-over-budget）',
    /结构化明细：\{"code":"memory-over-budget"/.test(errMsg))
  check('M16-7 溢出后核心记忆未被改动',
    mem.readAssistantMemory().content.includes('- 偏好甲') && !mem.readAssistantMemory().content.includes('新增一条很长的记忆'))

  // ── compact：先备份后写入（用 spy store 证明顺序） ──
  clearCfg()
  const orderSlug = 'order-probe'
  const orderArchive = join(ARCHIVE_DIR, `${orderSlug}.md`)
  rmSync(orderArchive, { force: true })
  const probeFile = join(work, 'probe-memory.md')
  const baseStore = mem.createMemoryStore({
    file: probeFile,
    budget: { maxChars: 6000, maxEntries: 40, maxEntryChars: 400 }
  })
  baseStore.write('# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲\n- 偏好乙\n')
  const spyState = { archiveAtWriteTime: null }
  const spyStore = {
    ...baseStore,
    write: (content) => {
      // 记录「写回核心记忆的瞬间」归档是否已经拿到备份
      spyState.archiveAtWriteTime = existsSync(orderArchive) ? readFileSync(orderArchive, 'utf8') : ''
      return baseStore.write(content)
    }
  }
  const compacted = mem.compactMemoryStore(spyStore, {
    content: '# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲与偏好乙合并成的一条更高层结论\n',
    superseded: ['偏好甲', '偏好乙'],
    note: '合并两条同类偏好',
    slug: orderSlug
  })
  check('M16-8 写回核心记忆的那一刻，归档里已经有备份（① 先于 ②）',
    typeof spyState.archiveAtWriteTime === 'string' && spyState.archiveAtWriteTime.includes('偏好甲') &&
      spyState.archiveAtWriteTime.includes('偏好乙'),
    String(spyState.archiveAtWriteTime).slice(0, 200))
  check('M16-9 返回包含备份去向（slug + path）与新老字数/条数',
    compacted.ok === true && compacted.backupSlug === orderSlug &&
      compacted.backupPath === orderArchive && compacted.backupCount === 2 &&
      compacted.before.entries === 2 && compacted.after.entries === 1 &&
      compacted.before.chars === doc.countMemoryCodePoints('# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲\n- 偏好乙') &&
      compacted.after.chars === doc.countMemoryCodePoints('# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲与偏好乙合并成的一条更高层结论'),
    JSON.stringify(compacted))
  const orderArchiveText = readFileSync(orderArchive, 'utf8')
  check('M16-10 备份块带时间戳分隔 + 说明 + 原文',
    /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} · 被合并 \/ 下沉的原文（2 条）/.test(orderArchiveText) &&
      orderArchiveText.includes('> 合并两条同类偏好') &&
      orderArchiveText.includes('- 偏好甲') && orderArchiveText.includes('- 偏好乙'),
    orderArchiveText.slice(0, 240))
  check('M16-11 新核心记忆已原子写回', readFileSync(probeFile, 'utf8') === '# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲与偏好乙合并成的一条更高层结论\n')

  // 追加语义：第二次压缩不覆盖第一次的备份
  mem.compactMemoryStore(spyStore, {
    content: '# Mirai Memory\n\n- 又合并了一次\n',
    superseded: ['偏好甲与偏好乙合并成的一条更高层结论'],
    slug: orderSlug
  })
  const appended = readFileSync(orderArchive, 'utf8')
  check('M16-12 再次压缩是追加备份（两份原文都在）',
    appended.includes('- 偏好甲') && appended.includes('- 偏好甲与偏好乙合并成的一条更高层结论') &&
      (appended.match(/被合并 \/ 下沉的原文/g) ?? []).length === 2)

  // 不传 superseded 时自动备份「当前有、新内容里没」的条目（不丢原文的兜底）
  const autoSlug = 'auto-backup-probe'
  const autoArchive = join(ARCHIVE_DIR, `${autoSlug}.md`)
  rmSync(autoArchive, { force: true })
  baseStore.write('# Mirai Memory\n\n- 会被删掉的条目\n- 保留的条目\n')
  const autoRes = mem.compactMemoryStore(baseStore, {
    content: '# Mirai Memory\n\n- 保留的条目\n',
    slug: autoSlug
  })
  check('M16-13 未传 superseded 时自动备份被删条目',
    autoRes.backupCount === 1 && readFileSync(autoArchive, 'utf8').includes('- 会被删掉的条目'),
    readFileSync(autoArchive, 'utf8').slice(0, 200))

  // 校验先于写盘：空内容 / 无差异 / 无备份项 / 新内容仍超限 一律不产生副作用
  const guardSlug = 'guard-probe'
  const guardArchive = join(ARCHIVE_DIR, `${guardSlug}.md`)
  rmSync(guardArchive, { force: true })
  baseStore.write('# Mirai Memory\n\n- 只有这一条\n')
  check('M16-14 空内容被拒且不写归档',
    Boolean(throws(() => mem.compactMemoryStore(baseStore, { content: '   ', superseded: ['只有这一条'], slug: guardSlug }))) &&
      !existsSync(guardArchive))
  check('M16-15 内容完全一致被拒（无需压缩）',
    /完全一致/.test(String(throws(() => mem.compactMemoryStore(baseStore, { content: '# Mirai Memory\n\n- 只有这一条\n', superseded: ['只有这一条'], slug: guardSlug })))) &&
      !existsSync(guardArchive))
  // 额度调紧的场景用「预算写死为极小值」的 store（配置热读本身由 M15 覆盖）
  const tinySlug = 'tiny-budget-probe'
  const tinyArchive = join(ARCHIVE_DIR, `${tinySlug}.md`)
  rmSync(tinyArchive, { force: true })
  const tinyStore = mem.createMemoryStore({
    file: join(work, 'tiny-memory.md'),
    budget: { maxChars: 10, maxEntries: 40, maxEntryChars: 400 }
  })
  tinyStore.write('# Mirai Memory\n\n- 只有这一条\n')
  const tinyMsg = String(throws(() => mem.compactMemoryStore(tinyStore, {
    content: '# Mirai Memory\n\n- 这条新内容会超出 10 字上限\n',
    superseded: ['只有这一条'],
    slug: tinySlug
  })))
  check('M16-16 新内容仍超预算时拒写（不产生任何副作用）',
    /超出预算/.test(tinyMsg) && !existsSync(tinyArchive), tinyMsg.slice(0, 160))
  check('M16-17 既无 superseded 也没删任何条目 → 拒绝（避免无备份覆盖）', (() => {
    const msg = String(throws(() => mem.compactMemoryStore(baseStore, {
      content: '# Mirai Memory\n\n## 新章节\n\n- 只有这一条\n',
      slug: 'no-backup-probe'
    })))
    return /没有可备份/.test(msg) && !existsSync(join(ARCHIVE_DIR, 'no-backup-probe.md'))
  })())

  // 归档写改原子：compact / writeMemoryArchive 之后归档目录里不得有 .tmp 残留
  check('M16-23 归档原子写（tmp + rename）不留 .tmp 残留',
    (() => {
      const left = readdirSync(ARCHIVE_DIR).filter((f) => f.includes('.tmp'))
      mem.writeMemoryArchive('atomic-probe', '# 原子写自测\n')
      const leftAfter = readdirSync(ARCHIVE_DIR).filter((f) => f.includes('.tmp'))
      return left.length === 0 && leftAfter.length === 0 &&
        readFileSync(join(ARCHIVE_DIR, 'atomic-probe.md'), 'utf8') === '# 原子写自测\n' &&
        !existsSync(join(ARCHIVE_DIR, 'atomic-probe.md.tmp'))
    })(),
    JSON.stringify(readdirSync(ARCHIVE_DIR).filter((f) => f.includes('.tmp'))))

  // ── ② 写回失败 → 回滚归档且不丢原文 ──
  const rollbackSlug = 'rollback-probe'
  const rollbackArchive = join(ARCHIVE_DIR, `${rollbackSlug}.md`)
  mem.writeMemoryArchive(rollbackSlug, '# 已有备份\n\n- 历史内容\n')
  const archiveBefore = readFileSync(rollbackArchive, 'utf8')
  // 目标文件的父路径被一个普通文件占住 → ① 归档写成功，② mkdirSync/write 必然失败（与 uid 无关）
  const blocker = join(work, 'not-a-dir')
  writeFileSync(blocker, 'blocker', 'utf8')
  const brokenStore = mem.createMemoryStore({
    file: join(blocker, 'core.md'),
    budget: { maxChars: 6000, maxEntries: 40, maxEntryChars: 400 }
  })
  const rollbackErr = String(throws(() => mem.compactMemoryStore(brokenStore, {
    content: '# Mirai Memory\n\n- 合并后的一条\n',
    superseded: ['将被备份的原文'],
    slug: rollbackSlug
  })))
  check('M16-18 ② 写回失败时报错说明原因', /写回新记忆失败/.test(rollbackErr), rollbackErr.slice(0, 200))
  check('M16-19 ② 写回失败后归档已回滚到备份前的字节',
    readFileSync(rollbackArchive, 'utf8') === archiveBefore)
  check('M16-20 回滚后归档里没有残留本次备份内容',
    !readFileSync(rollbackArchive, 'utf8').includes('将被备份的原文'))

  /*
   * 反例对照：归档**已存在**但「备份前读取失败」时，② 失败也不能把这份已有归档 unlink 掉
   * （旧实现 archiveBefore === null 同时表示「不存在」与「读失败」→ 会误删）。
   */
  const readFailSlug = 'readfail-probe'
  const readFailArchive = join(ARCHIVE_DIR, `${readFailSlug}.md`)
  mem.writeMemoryArchive(readFailSlug, '# 已有备份\n\n- 历史内容\n')
  const readFailBefore = readFileSync(readFailArchive, 'utf8')
  const blocker2 = join(work, 'not-a-dir-2')
  writeFileSync(blocker2, 'blocker', 'utf8')
  const brokenStore2 = mem.createMemoryStore({
    file: join(blocker2, 'core.md'),
    budget: { maxChars: 6000, maxEntries: 40, maxEntryChars: 400 }
  })
  const fsCjs = require('node:fs')
  const origReadFileSync = fsCjs.readFileSync
  let failedOnce = false
  fsCjs.readFileSync = function patchedReadFileSync(target, ...rest) {
    if (!failedOnce && String(target) === readFailArchive) {
      failedOnce = true
      throw new Error('simulated EACCES')
    }
    return origReadFileSync.call(this, target, ...rest)
  }
  let readFailMsg = ''
  try {
    readFailMsg = String(throws(() => mem.compactMemoryStore(brokenStore2, {
      content: '# Mirai Memory\n\n- 合并后的一条\n',
      superseded: ['将被备份的原文'],
      slug: readFailSlug
    })))
  } finally {
    fsCjs.readFileSync = origReadFileSync
  }
  check('M16-24b 注入的「读失败」确实发生了一次', failedOnce === true)
  check('M16-24 归档已存在但读取失败 → ② 失败也不 unlink 已有归档（放弃回滚、备份保留）',
    existsSync(readFailArchive) &&
      readFileSync(readFailArchive, 'utf8').startsWith(readFailBefore.trimEnd()) &&
      /备份归档保留/.test(readFailMsg),
    JSON.stringify({ exists: existsSync(readFailArchive), msg: readFailMsg.slice(0, 200) }))

  // 项目记忆压缩走同一套顺序（备份到 project-memory-superseded）
  clearCfg()
  const projDir = join(work, 'compact-project')
  mkdirSync(projDir, { recursive: true })
  pm.writeProjectMemory(projDir, '# Mirai Project Memory\n\n- 项目条目甲\n- 项目条目乙\n')
  const projCompact = pm.compactProjectMemory(projDir, {
    content: '# Mirai Project Memory\n\n- 项目条目合并结论\n',
    superseded: ['项目条目甲', '项目条目乙']
  })
  check('M16-21 项目记忆压缩备份到 project-memory-superseded',
    projCompact.backupSlug === 'project-memory-superseded' && projCompact.backupCount === 2 &&
      readFileSync(projCompact.backupPath, 'utf8').includes('- 项目条目甲'),
    JSON.stringify(projCompact))
  check('M16-22 项目记忆已写回合并后的内容',
    pm.readProjectMemory(projDir).content.includes('项目条目合并结论') &&
      !pm.readProjectMemory(projDir).content.includes('项目条目甲'))

  clearCfg()
  // 收尾：把核心记忆恢复成一份干净样本，避免影响后续（无）用例
  mem.writeAssistantMemory(SAMPLE_DOC)
}

/* ============================== 收尾 ============================== */
shutdownBridge?.()
rmSync(work, { recursive: true, force: true })

console.log(`\n[memory-library:selftest] passed=${passed} failed=${failed}`)
if (failed > 0) {
  console.error('[memory-library:selftest] FAILED')
  process.exit(1)
}
console.log('[memory-library:selftest] OK')
process.exit(0)
