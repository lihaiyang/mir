#!/usr/bin/env node
/**
 * 会话内「文件路径引用」识别规则的自检脚本（src/renderer/src/utils/markdown.ts 的 file_ref 规则）。
 *
 * 做法：用 esbuild 把真实的 markdown.ts 打包成一个临时 ESM 模块再 import —— 断言直接跑在
 * 真实实现上，不复制正则，改坏实现这里必须失败。
 *
 * 断言形式：输入 markdown → 渲染出的 <a class="md-file-ref"> 列表（data-path[:data-line]）。
 * - 正例：必须成链且 data-path 精确（中文正文里不允许吞相邻汉字、盘符不许丢、两条路径必须拆开）；
 * - 反例：必须完全不成链（`a/b`、`TCP/IP`、URL 路径段、围栏代码块内容等）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const SOURCE = join(ROOT, 'src/renderer/src/utils/markdown.ts')
const ESBUILD = join(ROOT, 'node_modules/.bin/esbuild')

/** 用 esbuild 把 TS 版 markdown.ts 打成临时 ESM，保证测的是真实实现。 */
async function loadRealModule() {
  const dir = mkdtempSync(join(tmpdir(), 'mir-markdown-ref-'))
  const out = join(dir, 'markdown.mjs')
  try {
    execFileSync(ESBUILD, [SOURCE, '--bundle', '--format=esm', '--platform=node', '--outfile=' + out], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe']
    })
  } catch (error) {
    console.error('esbuild 打包 markdown.ts 失败：', error?.stderr?.toString?.() ?? error)
    process.exit(1)
  }
  const mod = await import(pathToFileURL(out).href)
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const ENTITIES = { '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#39;': "'" }
function decodeEntities(value) {
  return value.replace(/&(?:quot|amp|lt|gt|#39);/g, (m) => ENTITIES[m] ?? m)
}

/** 抓出渲染结果里的 md-file-ref 锚点，返回 ['path' 或 'path:line']。 */
function extractRefs(html) {
  const out = []
  const anchorRe = /<a\s[^>]*>/g
  let match
  while ((match = anchorRe.exec(html)) !== null) {
    const tag = match[0]
    if (!/\bclass="md-file-ref"/.test(tag)) continue
    const path = /\bdata-path="([^"]*)"/.exec(tag)
    const line = /\bdata-line="([^"]*)"/.exec(tag)
    if (!path) continue
    const value = decodeEntities(path[1])
    out.push(line ? `${value}:${decodeEntities(line[1])}` : value)
  }
  return out
}

const results = []
function check(group, name, input, expected, { exactHtml } = {}) {
  const html = workspace.render(input)
  const actual = extractRefs(html)
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  results.push({ group, name, input, expected, actual, ok })
  if (exactHtml) {
    const escaped = exactHtml(html)
    if (!escaped.ok) {
      results.push({ group, name: name + '（HTML 转义）', input, expected: escaped.expected, actual: escaped.actual, ok: false })
    }
  }
}

const { mod, cleanup } = await loadRealModule()
const workspace = { render: (text) => mod.renderChatMarkdown(text) }

// ── D1 中文正文（返工的核心回归项） ─────────────────────────────
check('D1 中文相邻', '汉字紧邻路径（左侧）', '见src/main/ipc.ts', ['src/main/ipc.ts'])
check('D1 中文相邻', '「改一下」+ 路径', '改一下src/main/ipc.ts', ['src/main/ipc.ts'])
check('D1 中文相邻', '路径后接中文标点句子', '我修改了src/main/ipc.ts，然后跑测试', ['src/main/ipc.ts'])
check('D1 中文相邻', '两条路径被「和」连成一串（必须拆开）', '已更新src/main/ipc.ts和src/main/index.ts', [
  'src/main/ipc.ts',
  'src/main/index.ts'
])
// 散文首段必须「整段」ASCII：只限首字符时，`foo和src/b.ts` 会粘成第一条路径的尾巴。
check('D1 首段整段 ASCII', '路径+里的+英文标识符+和+第二条路径', '看src/a.ts里的foo和src/b.ts里的bar', [
  'src/a.ts',
  'src/b.ts'
])
check('D1 首段整段 ASCII', '路径+里的+驼峰标识符+和+第二条路径', '改src/a.ts里的handleSubmit和src/b.ts里的render', [
  'src/a.ts',
  'src/b.ts'
])
check('D1 首段整段 ASCII', '路径+的+英文标识符+与+第二条路径', 'src/a.ts的props与src/b.ts的state不匹配', [
  'src/a.ts',
  'src/b.ts'
])
check('D1 首段整段 ASCII', 'md 路径之间夹英文标识符', 'docs/a.md的intro和docs/b.md的outro', [
  'docs/a.md',
  'docs/b.md'
])
// 收紧首段不得误伤中文后续段。
check('D1 首段整段 ASCII', 'CJK 后续段（散文）', 'src/组件/按钮.vue', ['src/组件/按钮.vue'])
check('D1 中文相邻', '带空格（原本就正常）', '修改了 src/main/ipc.ts', ['src/main/ipc.ts'])
check('D1 反向漏识别', '路径后接汉字', 'src/main/ipc.ts这个文件', ['src/main/ipc.ts'])
check('D1 反向漏识别', '汉字 + 路径:行号 + 汉字', '修复了src/main/ipc.ts:42的问题', ['src/main/ipc.ts:42'])
check('D1 反引号', '反引号内允许 CJK 首段', '`项目/src/组件/按钮.vue`', ['项目/src/组件/按钮.vue'])
check('D1 反引号', '反引号内两条路径连写不成链', '`src/a.ts和b/c.ts`', [])

// ── D2 盘符路径不能丢首段 ───────────────────────────────────────
check('D2 盘符', 'C:/ 盘符', 'C:/Users/a.ts', ['C:/Users/a.ts'])
check('D2 盘符', 'D:/ 盘符 + 多级目录', 'D:/work/x/y.py', ['D:/work/x/y.py'])
check('D2 盘符', '盘符 + 左侧汉字', '见C:/Users/a.ts', ['C:/Users/a.ts'])

// ── 反例（不得成链） ───────────────────────────────────────────
const negatives = [
  ['无斜杠单词', 'foo'],
  ['非已知扩展名', 'bar.baz'],
  ['数字分母', '1.2/3'],
  ['无扩展名 a/b', 'a/b'],
  ['协议缩写', 'TCP/IP'],
  ['读写短语', 'read/write 权限'],
  ['日期', '2024/01/02'],
  ['and/or', 'and/or'],
  ['分数', '1/2 + 1/3'],
  ['AC/DC', 'AC/DC'],
  ['C/S 架构', 'C/S 架构'],
  ['多级无扩展名', '路径 a/b/c 没有扩展名'],
  ['裸文件名（散文不识别）', '文件名 foo.txt 没有目录'],
  ['普通英文句子', 'You should read and write the docs before merging.'],
  ['版本号', '版本 1.2/3.4'],
  ['e.g. 缩写', 'e.g. figure 1'],
  ['URL 路径段（linkify 已收进 <a>）', 'https://github.com/x/y/blob/main/src/a.ts'],
  ['URL 带扩展名', 'https://example.com/foo/bar.md 是 URL'],
  ['围栏代码块内容', '```\nsrc/main/ipc.ts\n```'],
  ['反引号内命令', '`git status`'],
  ['反引号内脚本命令', '`npm run build`'],
  // 护栏：无扩展名的目录片段 / 非白名单扩展名的压缩包不得成链（否则满屏误识别灰链）。
  ['反引号内目录（无扩展名）', '`.workbuddy/`', []],
  ['反引号内目录（无扩展名，无斜杠）', '`.workbuddy`', []],
  ['散文里的目录片段', '产物在 .workbuddy/ 目录下', []],
  ['非白名单扩展名（.zip）', '`medicine-dispatch-platform.zip`', []],
  ['散文里的 .zip', '下载 medicine-dispatch-platform.zip 即可', []]
]
for (const [name, input] of negatives) check('反例', name, input, [])

// ── 正例 ──────────────────────────────────────────────────────
const positives = [
  ['普通相对路径', 'src/main/ipc.ts', ['src/main/ipc.ts']],
  ['相对路径 + 行号', 'src/main/ipc.ts:42', ['src/main/ipc.ts:42']],
  ['绝对路径 + 行号', '/tmp/x/a.ts:10', ['/tmp/x/a.ts:10']],
  ['行:列', 'src/a.ts:7:3', ['src/a.ts:7']],
  ['反引号 file:// 绝对路径', '`file:///tmp/x/app.ts`', ['file:///tmp/x/app.ts']],
  ['./ 前缀', './src/renderer/src/utils/markdown.ts', ['./src/renderer/src/utils/markdown.ts']],
  ['../ 前缀', '`../shared/acp.ts`', ['../shared/acp.ts']],
  ['反引号裸文件名', '`package.json`', ['package.json']],
  ['反引号裸文件名 + 行号', '`index.ts:12`', ['index.ts:12']],
  // 护栏：用户投诉的 `README.md` 场景必须**仍然成链**（否则「置灰 + 提示不存在」会退化成
  // 「什么都不是」）。修复点在 openTarget.ts 的严格解析与 markdownLink.ts 的 hover 预检，
  // 绝不允许通过删掉识别规则来「解决」问题。
  ['反引号裸文件名 README.md（必须仍成链）', '`README.md`', ['README.md']],
  ['反引号裸文件名 README.md + 行号', '`README.md:3`', ['README.md:3']],
  ['反引号相对路径 README 之外的目录', '`docs/README.md`', ['docs/README.md']],
  ['多个路径同段', 'src/renderer/App.vue 与 src/main/ipc.ts 两个文件', ['src/renderer/App.vue', 'src/main/ipc.ts']],
  ['大写扩展名（.TSX）', 'src/a.TSX', ['src/a.TSX']],
  ['大写扩展名（.PDF）', 'docs/SPEC.PDF', ['docs/SPEC.PDF']],
  ['.mts', 'src/a.mts', ['src/a.mts']],
  ['.cts', 'src/a.cts', ['src/a.cts']],
  ['裸 .env', 'src/.env', ['src/.env']],
  ['中文目录（反引号）', '`docs/说明/指南.md`', ['docs/说明/指南.md']],
  ['路径后跟中文（含扩展名混排，第二条带目录）', '改了src/a.min.js和b/c.ts', ['src/a.min.js', 'b/c.ts']]
]
for (const [name, input, expected] of positives) check('正例', name, input, expected)

// ── XSS 转义 ──────────────────────────────────────────────────
const xssCases = [
  '`src/a"><img src=x onerror=alert(1)>.ts`',
  'a/b.md"><script>alert(1)</script>',
  'src/a"onmouseover="alert(1)/b.ts',
  '`src/x/<script>alert(1)</script>.ts`'
]
for (const input of xssCases) {
  const html = workspace.render(input)
  // 1) 不允许出现未转义的危险标签；2) 不允许在锚点标签内部注入事件属性（属性逃逸）。
  const rawTags = /<(?:script|img|svg|iframe)\b/i.test(html)
  const anchorTags = html.match(/<a\s[^>]*>/g) ?? []
  const attrEscape = anchorTags.some((tag) => /\son\w+=/i.test(tag))
  const unsafe = rawTags || attrEscape
  results.push({
    group: 'XSS',
    name: '转义后无注入',
    input,
    expected: 'no raw tags / no attr injection',
    actual: unsafe ? `INJECTED (rawTags=${rawTags}, attrEscape=${attrEscape})` : 'escaped',
    ok: !unsafe
  })
}

// ── D5 病态长单行（性能护栏） ──────────────────────────────────
// 阈值 5ms（线性实现实测 0.1~0.7ms）：放宽到 100ms 时，任何把 16KB 压回几百毫秒的 O(n²) 回退
// 都能蒙混过关。取 3 次最小值，只为剔除 JIT / GC 抖动——多项式回退在三次里都会慢。
// 两条护栏分别对应两条路径：散文（findFileRefsInText）与反引号 code_inline（matchFileRef，
// 后者曾因整段正则缺 `^` 锚而 649ms，只测前者的护栏抓不到）。
const PATHOLOGICAL = 'a.b/'.repeat(4000).slice(0, 16384)
function fastestOf(fn, runs = 3) {
  fn() // 预热：首次调用包含正则编译 / JIT
  let best = Infinity
  for (let i = 0; i < runs; i += 1) {
    const startedAt = performance.now()
    fn()
    best = Math.min(best, performance.now() - startedAt)
  }
  return best
}
const proseElapsed = fastestOf(() => mod.findFileRefsInText(PATHOLOGICAL))
results.push({
  group: 'D5 性能',
  name: '16KB 病态单行散文 < 5ms',
  input: 'a.b/ * 4000',
  expected: '<5ms',
  actual: `${proseElapsed.toFixed(2)}ms`,
  ok: proseElapsed < 5
})
const inlineElapsed = fastestOf(() => workspace.render('`' + PATHOLOGICAL + '`'))
results.push({
  group: 'D5 性能',
  name: '16KB 病态串（反引号 code_inline）< 5ms',
  input: '`a.b/ * 4000`',
  expected: '<5ms',
  actual: `${inlineElapsed.toFixed(2)}ms`,
  ok: inlineElapsed < 5
})

// ── 输出 ──────────────────────────────────────────────────────
cleanup()
const failed = results.filter((r) => !r.ok)
const groups = [...new Set(results.map((r) => r.group))]
for (const group of groups) {
  const items = results.filter((r) => r.group === group)
  const bad = items.filter((r) => !r.ok)
  console.log(`${bad.length ? '✗' : '✓'} ${group}: ${items.length - bad.length}/${items.length}`)
}
if (failed.length) {
  console.log('\n失败用例：')
  for (const f of failed) {
    console.log(`  [${f.group}] ${f.name}`)
    console.log(`    输入: ${JSON.stringify(f.input)}`)
    console.log(`    期望: ${JSON.stringify(f.expected)}`)
    console.log(`    实际: ${JSON.stringify(f.actual)}`)
  }
  process.exit(1)
}
console.log(`\nmarkdown file-ref 自检全部通过：${results.length} 条断言`)
