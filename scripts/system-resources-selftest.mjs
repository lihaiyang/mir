#!/usr/bin/env node
/**
 * system-resources:selftest — 「进程与存储管理器」自测（防回归闸）。
 *
 * 覆盖 7 组断言（对应实现阶段明确要求的门禁项）：
 *
 *   R1  进程行归并：**同一个 pid 上的多个 webContents 必须全部保留**在 associations 里
 *       （Chromium 会复用 renderer 进程，1:1 假设会静默丢标签）。
 *   R2  标签名缺失回退：没有标签上报时 nameHint 必须为空串、associations 为空，
 *       且两个语言包里都存在「{kind} pid {pid}」兜底文案（UI 绝不会渲染空白行）。
 *   R3  Chromium 进程归类：Browser/GPU/Utility/Tab → browser/gpu/utility/renderer，
 *       其余（Zygote / Pepper Plugin）→ other；主进程行改用私有内存口径。
 *   R4  存储分组与总计：byGroup / byRoot / totalBytes / topEntries 的计算。
 *   R5  未识别目录兜底：~/.mir 下的未知顶层项 → pluginUnknown 条目；已知项不重复生成。
 *   R6  体积格式化：formatBytes 边界（0 / B / KB / MB / GB / 非法值）。
 *   R7  **未订阅时不启定时器**（性能回归闸）：没有订阅者时 getAppMetrics 一次都不许被调用、
 *       订阅归零后定时器必须被清掉、webContents 销毁时自动退订。
 *   R8  **首帧单采样**：subscribe + 立刻 snapshot 只允许调 1 次 getAppMetrics（B2 回归闸）。
 *   R9  命令行脱敏：`Authorization: Bearer x` / `-H "Authorization: Bearer x"` /
 *       `--api-key x` / `--password x` / `TOKEN=x` / `-u user:pass` 全部不许泄漏值（B3 回归闸）。
 *   S1  **storage.ts 采集器真模块**（N3）：TTL 命中与失效、partial→10s TTL、前缀聚合、
 *       符号链接跳过、并发上限、deadline→partial。把 CACHE_TTL_MS 改成 0 必须让本组变红。
 *
 * 另外还有三条硬约束栅：
 *   G1  全仓 `getAppMetrics(` 只能出现一次（进度条式的多点调用会把 CPU 测量窗口切碎）。
 *   G2  buildStorageSpecs 产出的每个路径都必须落在调用方注入的 roots 之下
 *       （防止有人写死 `/Users/xxx` 之类的绝对路径）。
 *   G3  worktree 扫描路径必须与 `src/main/assistant/worktree.ts` 的真实落盘根**同源**
 *       （曾经用 os.tmpdir() 做前缀聚合，macOS 上永远命中 0 个目录）。
 *
 * 做法：esbuild 把 shared/resources.ts / main/resources/monitor.ts / main/resources/storage.ts
 * 分别打包成 CJS，依赖的 electron / pty / acp / node:fs 用本脚本内联的假实现替换
 * （本地插件拦截）。不起 Electron、不碰真实 userData、不执行真实 ps。
 *
 * 运行：npm run system-resources:selftest（已接入 npm run selftest 总闸）
 * 退出码：全部通过 0，否则 1。
 */
import {
  readFileSync,
  rmSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  statSync,
  symlinkSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const work = mkdtempSync(join(tmpdir(), 'mir-resources-selftest-'))

let checks = 0
let failures = 0

function check(label, ok, detail = '') {
  checks += 1
  if (ok) {
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, `期望 ${e}，实际 ${a}`)
}

async function bundle(entry, outFile, plugin) {
  await esbuild.build({
    entryPoints: [join(root, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: outFile,
    logLevel: 'silent',
    plugins: plugin ? [plugin] : []
  })
  return require(outFile)
}

/** 把某个 import 说明符映射到临时 stub 文件（内容写在 stubDir 里） */
function stubPlugin(stubDir, mapping) {
  return {
    name: 'mir-stub',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        for (const [pattern, file] of Object.entries(mapping)) {
          if (new RegExp(pattern).test(args.path)) return { path: join(stubDir, file) }
        }
        return null
      })
    }
  }
}

/* ========================================================================== */
/* 1. 纯函数层：src/shared/resources.ts                                        */
/* ========================================================================== */

const shared = await bundle('src/shared/resources.ts', join(work, 'shared.cjs'))

/* ---------------------------- R6 体积格式化 ------------------------------- */
console.log('\n[R6] 体积 / 百分比格式化')
eq('0 → 0 B', shared.formatBytes(0), '0 B')
eq('负值 → 0 B', shared.formatBytes(-5), '0 B')
eq('NaN → 0 B', shared.formatBytes(Number.NaN), '0 B')
eq('512 → 512 B', shared.formatBytes(512), '512 B')
eq('1024 → 1.00 KB', shared.formatBytes(1024), '1.00 KB')
eq('1536 → 1.50 KB', shared.formatBytes(1536), '1.50 KB')
eq('1048576 → 1.00 MB', shared.formatBytes(1024 * 1024), '1.00 MB')
eq('10.5 MB 取 1 位', shared.formatBytes(10.5 * 1024 * 1024), '10.5 MB')
eq('123 MB 取 0 位', shared.formatBytes(123 * 1024 * 1024), '123 MB')
eq('3.3 GB', shared.formatBytes(3.3 * 1024 * 1024 * 1024), '3.30 GB')
eq('精确字节带千分位', shared.formatExactBytes(1234567), '1,234,567 B')
eq('百分比 1 位小数', shared.formatPercent(12.345), '12.3%')
eq('百分比非法值归零', shared.formatPercent(Number.NaN), '0.0%')

/* ---------------------------- ps 输出解析 / 脱敏 -------------------------- */
console.log('\n[R3b] ps 输出解析与命令行脱敏')
const psOut = [
  '  34280     1   1.7 155088 /Applications/MIR.app/Contents/MacOS/MIR',
  '  34744 34280   1.8 147696 /Applications/MIR.app/Contents/MacOS/MIR /x/hot-updates/0.3.121/main/agent/index.js',
  '  34774 34744   0.0  30144 /Applications/MIR.app/Contents/MacOS/MIR /x/main/assistant-mcp/index.js --token=super-secret',
  'ps: some warning line that must be skipped',
  ''
].join('\n')
const tree = shared.parsePsOutput(psOut)
eq('解析出 3 行（噪声行被跳过）', tree.length, 3)
eq('agent 行短名取脚本入口最后两段', tree[1].command, 'agent/index.js')
check('token 值被脱敏', !JSON.stringify(tree).includes('super-secret'), JSON.stringify(tree[2]))
check('redactCommandLine 抹掉密钥值', shared.redactCommandLine('node a.js --api-key abc123').includes('<redacted>'))
check('describeCommandLine 不泄漏密钥值', !shared.describeCommandLine('node a.js --api-key abc123').includes('abc123'))
check('describeCommandLine 带脚本入口时取入口名', shared.describeCommandLine('node a.js --api-key abc123') === 'a.js')
eq('无脚本入口 → 取可执行文件 basename', shared.describeCommandLine('/usr/bin/curl https://x'), 'curl')
eq('空命令行 → 空串', shared.describeCommandLine(''), '')

// ── R9 / B3：Authorizaiton: Bearer 形态曾只吞掉 Bearer、把真正的密钥放行 ──
const REDACT_CASES = [
  ['curl -H "Authorization: Bearer abc123" https://x', 'abc123'],
  ['curl -H Authorization: Bearer abc123 https://x', 'abc123'],
  ['curl -H "authorization: bearer abc123" https://x', 'abc123'],
  ['curl --header "Authorization: Basic dXNlcjpwYXNz" https://x', 'dXNlcjpwYXNz'],
  ['curl -H "X-Api-Key: keykey123" https://x', 'keykey123'],
  ['curl --api-key abc123 https://x', 'abc123'],
  ['curl --api-key=abc123 https://x', 'abc123'],
  ['node a.js --token tok123', 'tok123'],
  ['node a.js --password hunter2', 'hunter2'],
  ['node a.js --secret s3cr3t --verbose', 's3cr3t'],
  ['MIR_CONTROL_TOKEN=tok123 node a.js', 'tok123'],
  ['GITHUB_TOKEN=ghp_sha256 node a.js', 'ghp_sha256'],
  ['curl -H "Authorization: Bearer x" -u user:pass123', 'pass123'],
  ['curl --user user:pass456 https://x', 'pass456']
]
for (const [cmd, secret] of REDACT_CASES) {
  const out = shared.redactCommandLine(cmd)
  check(`脱敏不泄漏「${cmd.slice(0, 42)}」里的 ${secret}`, !out.includes(secret), out)
}
// 反向：不该把无关 token 也吞掉（防「一律清空」式的假通过）
eq(
  '脱敏保留非敏感参数（--verbose / URL）',
  shared.redactCommandLine('node a.js --api-key abc123 --verbose https://x'),
  'node a.js <redacted> --verbose https://x'
)
eq(
  'TOKEN=xxx 形态不吞后一个 token',
  shared.redactCommandLine('MIR_CONTROL_TOKEN=tok123 node a.js'),
  '<redacted> node a.js'
)

/* ========================================================================== */
/* 2. R1 / R3 进程行归并                                                       */
/* ========================================================================== */

const metrics = [
  { pid: 100, type: 'Browser', cpu: { percentCPUUsage: 1.5, cumulativeCPUUsage: 12.5 }, memory: { workingSetSize: 155088, peakWorkingSetSize: 200000 } },
  { pid: 102, type: 'GPU', serviceName: 'GPU Process', cpu: { percentCPUUsage: 7.5 }, memory: { workingSetSize: 66272 } },
  { pid: 103, type: 'Utility', serviceName: 'Network Service', cpu: { percentCPUUsage: 0.2 }, memory: { workingSetSize: 41488 } },
  { pid: 110, type: 'Tab', cpu: { percentCPUUsage: 3.1 }, memory: { workingSetSize: 130672 } },
  { pid: 111, type: 'Tab', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 64400 } },
  { pid: 120, type: 'Zygote', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 1000 } }
]

// ⚠️ R1 关键夹具：pid 110 上挂了**两个** webContents（Chromium 进程复用）
const webContentsIndex = {
  110: [
    {
      webContentsId: 5001,
      type: 'webview',
      url: 'https://example.invalid/chat',
      title: '',
      tabNo: 3,
      tabId: 'tab-3'
    },
    {
      webContentsId: 5002,
      type: 'webview',
      url: 'https://example.invalid/other',
      title: '未上报标题的页面',
      tabNo: 4,
      tabId: 'tab-4'
    }
  ],
  // pid 111 上没有任何 webContents 命中（悬空 / 未登记）
  111: []
}

const tabLabels = {
  'tab-3': { tabId: 'tab-3', type: 'acp-chat', title: '修复登录 bug', acpSessionId: 'sess-3' }
  // tab-4 故意不上报 → 走 R2 回退
}

const agents = [{ agentId: 'mir-harness', agentName: 'MIR Harness', pid: 200, sessionCount: 2 }]
const terminals = [{ id: 'tab-term-1', pid: 300, cwd: '/proj/mir', kind: 'terminal' }]
const processTree = shared.parsePsOutput(
  [
    '  34280     1   1.7 155088 /Applications/MIR.app/Contents/MacOS/MIR',
    '    200 34280   1.8 147696 /Applications/MIR.app/Contents/MacOS/MIR /x/main/agent/index.js',
    '    201   200   0.0  30144 /Applications/MIR.app/Contents/MacOS/MIR /x/main/assistant-mcp/index.js',
    '    202   201   0.0  12345 /usr/local/bin/some-mcp-server --api-key SECRET',
    '    300 34280   0.0  18000 /bin/zsh -l',
    '    301   300   0.0  9000  /usr/bin/node /proj/mir/build.js'
  ].join('\n')
)

const rows = shared.buildProcessRows({
  metrics,
  webContentsIndex,
  tabLabels,
  agents,
  terminals,
  processTree,
  mainPid: 34280 // 故意与 metrics 里的 100 不同，避免主进程行被私有内存口径覆盖
})

const rowOf = (pid) => rows.find((r) => r.pid === pid)

console.log('\n[R1] 进程行归并（pid 多 webContents）')
const renderer110 = rowOf(110)
check('renderer 110 存在且归类为 renderer', renderer110?.kind === 'renderer', JSON.stringify(renderer110?.kind))
eq('同一 pid 的两个 webContents 都在 associations 里', renderer110?.associations.length, 2)
eq('第一个关联对象带 #3 / acp-chat 标题', [
  renderer110?.associations[0].tabNo,
  renderer110?.associations[0].tabType,
  renderer110?.associations[0].title
], [3, 'acp-chat', '修复登录 bug'])
eq('nameHint 取首个可读标题', renderer110?.nameHint, '修复登录 bug')
check('第二个关联对象仍被保留（tabNo=4，标题回退到 wc.title）', renderer110?.associations[1].tabNo === 4)
eq('第二个关联对象标题回退到 webContents.title', renderer110?.associations[1].title, '未上报标题的页面')

console.log('\n[R2] 标签名缺失回退')
const renderer111 = rowOf(111)
check('无 webContents 的 renderer 依然成行', Boolean(renderer111))
eq('nameHint 为空串（交给 UI 兜底）', renderer111?.nameHint, '')
eq('associations 为空数组', renderer111?.associations.length, 0)
for (const locale of ['zh-CN', 'en']) {
  const dict = JSON.parse(readFileSync(join(root, `src/renderer/src/i18n/locales/${locale}.json`), 'utf8'))
  const tpl = dict.settingsV2?.resources?.unnamedProcess
  check(`[${locale}] 存在 unnamedProcess 兜底文案且含 {pid}`, typeof tpl === 'string' && tpl.includes('{pid}'), String(tpl))
}

console.log('\n[R3] Chromium 进程归类')
eq('Browser → browser', rowOf(100)?.kind, 'browser')
eq('GPU → gpu', rowOf(102)?.kind, 'gpu')
eq('Utility → utility', rowOf(103)?.kind, 'utility')
eq('Tab → renderer', rowOf(110)?.kind, 'renderer')
eq('Zygote → other', rowOf(120)?.kind, 'other')
eq('Utility 无名字时回退 serviceName', rowOf(103)?.nameHint, 'Network Service')
eq('renderer 行内存口径为 workingSet', rowOf(110)?.memorySource, 'workingSet')
eq('renderer 行内存取自 workingSetSize', rowOf(110)?.memoryKb, 130672)

// 主进程行：pid 命中 mainPid 时改用私有内存口径
const mainRows = shared.buildProcessRows({
  metrics,
  webContentsIndex: { 100: [{ webContentsId: 1, type: 'window', isMainWindow: true }] },
  mainPid: 100,
  mainPrivateKb: 172064
})
const mainRow = mainRows.find((r) => r.pid === 100)
eq('主进程行改用 private 口径', [mainRow?.memorySource, mainRow?.memoryKb], ['private', 172064])
eq('主窗口关联被标为 main-window', mainRow?.associations[0].kind, 'main-window')

console.log('\n[R3c] agent / 终端 / ps 后代归属')
const agentRow = rowOf(200)
eq('agent 行归类', agentRow?.kind, 'agent')
eq('agent 行名字取 agentName', agentRow?.nameHint, 'MIR Harness')
eq('agent 行内存取 ps RSS', [agentRow?.memorySource, agentRow?.memoryKb], ['rss', 147696])
eq('agent 行带会话数关联', agentRow?.associations[0].sessionCount, 2)
const termRow = rowOf(300)
eq('终端行名字取 cwd 末段', termRow?.nameHint, 'mir')
eq('终端行归类', termRow?.kind, 'terminal')
const childRow = rowOf(201)
eq('MCP 垫片被闭包归到 agent', [childRow?.kind, childRow?.ownerPid], ['child', 200])
eq('垫片行名字取脚本短名', childRow?.nameHint, 'assistant-mcp/index.js')
eq('孙进程也被闭包归到同一 agent', rowOf(202)?.ownerPid, 200)
check('child 行命令行已脱敏', !JSON.stringify(rows).includes('SECRET'))
eq('终端的后代同样被闭包', rowOf(301)?.ownerPid, 300)
check('Chromium 进程不会被当成 child 重复出行', rows.filter((r) => r.pid === 103).length === 1)

console.log('\n[R3d] Windows 兜底（无法枚举子进程）')
const winRows = shared.buildProcessRows({
  metrics,
  webContentsIndex: {},
  agents,
  terminals,
  processTree: [] // ← Windows 上 scanProcessTree() 返回空数组
})
check('空 processTree 不抛错且仍产出 agent 行', winRows.some((r) => r.pid === 200 && r.kind === 'agent'))
eq('无 ps 时不再产出 child 行', winRows.filter((r) => r.kind === 'child').length, 0)
eq('无 ps 时 agent 行内存为 0', winRows.find((r) => r.pid === 200)?.memoryKb, 0)

console.log('\n[R1b] 汇总与排序')
const totals = shared.summarizeProcessRows(rows)
eq('进程总数', totals.count, rows.length)
eq('按类型小计的 renderer 数量', totals.byKind.renderer.count, 2)
check('总内存 = 各行之和', totals.memoryKb === rows.reduce((s, r) => s + r.memoryKb, 0))
const byCpu = shared.sortProcessRows(rows, 'cpu', 'desc')
check('按 CPU 降序首行最大', byCpu[0].cpuPercent >= byCpu[byCpu.length - 1].cpuPercent)
const byMemAsc = shared.sortProcessRows(rows, 'memory', 'asc')
check('按内存升序首行最小', byMemAsc[0].memoryKb <= byMemAsc[byMemAsc.length - 1].memoryKb)
const byName = shared.sortProcessRows(rows, 'name', 'asc')
check('按名字升序首行 <= 末行', byName[0].nameHint.localeCompare(byName[byName.length - 1].nameHint) <= 0)

/* ========================================================================== */
/* 3. R4 / R5 / G2 存储                                                        */
/* ========================================================================== */

console.log('\n[R4/R5/G2/G3] 存储清单 / 分组 / 未识别兜底 / worktree 同源')
const ROOTS = { userData: '/fake/userData', home: '/fake/home', worktreeParent: shared.WORKTREE_PARENT_DIR }

// ── N1：静态路径表是**精确条数**（运行期会多出 ~/.mir 未识别项，那是另一回事）──
const EXPECTED_SPEC_IDS = [
  // 应用数据（userData 自有）
  'mirState', 'mirStateTmp', 'acpChats', 'acpTokenStats', 'plugins', 'pluginData',
  'userscripts', 'updateCache', 'hotUpdates', 'remoteGatewayLog', 'harnessConfig',
  // 助手数据
  'assistantTasks', 'assistantSchedules', 'assistantMemory', 'assistantMemoryArchive',
  'assistantWorkspace', 'mirWorkspaces', 'screenshots', 'ingressConfig', 'harnessSessions',
  // 浏览器缓存（Chromium 自管）
  'browserPartitions', 'httpCache', 'codeCache', 'serviceWorker', 'indexedDb', 'localStorage',
  'sessionStorage', 'webStorage', 'gpuCache', 'sharedDictionary',
  // 其它根
  'cloudflaredBin', 'piAgentData', 'worktrees'
]
const specs = shared.buildStorageSpecs(ROOTS)
eq('静态路径表精确条数 = 33', specs.length, 33)
eq('条目 id 集合与白名单完全一致（多了/少了都会红）', specs.map((s) => s.id).sort(), [...EXPECTED_SPEC_IDS].sort())
check('关键 id 全部在表内', EXPECTED_SPEC_IDS.every((id) => specs.some((s) => s.id === id)))
eq('条目 id 唯一', new Set(specs.map((s) => s.id)).size, specs.length)

// G2：所有路径都必须落在注入的 roots 之下 —— 任何写死的绝对路径都会在这里被抓住
const badPaths = specs.filter(
  (s) =>
    !(
      s.path.startsWith(ROOTS.userData) ||
      s.path.startsWith(ROOTS.home) ||
      s.path.startsWith(ROOTS.worktreeParent)
    )
)
eq('G2: 所有路径都落在注入的 roots 之下', badPaths.map((s) => s.path), [])

// 关键路径必须落到正确的位置
const byId = Object.fromEntries(specs.map((s) => [s.id, s]))
eq('acp-chats 在 userData 下', byId.acpChats.path, '/fake/userData/acp-chats')
eq('聊天记录归 app 组 / 用户数据', [byId.acpChats.group, byId.acpChats.ownership], ['app', 'userData'])
eq('screenshots 在 ~/.mir 下且属可清理缓存', [byId.screenshots.path, byId.screenshots.ownership], ['/fake/home/.mir/screenshots', 'cache'])
eq('浏览器分区归 chromium 组 / 运行依赖', [byId.browserPartitions.group, byId.browserPartitions.ownership], ['chromium', 'runtime'])
eq('harness sessions 归 assistant 组', [byId.harnessSessions.group, byId.harnessSessions.root], ['assistant', 'harness'])
// ── B1 / G3：worktree 扫描路径必须 == worktree.ts 的真实落盘根 ──
eq('worktree 用前缀聚合', [byId.worktrees.match, byId.worktrees.prefix, byId.worktrees.root], ['prefix', 'mir-wt', 'tmp'])
eq('G3: spec 路径 === 注入的 worktree 父目录', byId.worktrees.path, shared.WORKTREE_PARENT_DIR)
eq('G3: worktree 父目录是 /tmp（不是 os.tmpdir()）', shared.WORKTREE_PARENT_DIR, '/tmp')
if (tmpdir() !== '/tmp') {
  // macOS 上 os.tmpdir() 是 /var/folders/<...>/T，与 worktree 真实落盘位置不同 —— B1 就是这么产生的
  check('G3: spec 路径不是 os.tmpdir()', byId.worktrees.path !== tmpdir(), `${byId.worktrees.path} vs ${tmpdir()}`)
}
const worktreeSrc = readFileSync(join(root, 'src/main/assistant/worktree.ts'), 'utf8')
check(
  'G3: worktree.ts 从 shared/resources 引入同一组常量（单一真相来源）',
  /WORKTREE_PARENT_DIR[\s\S]*WORKTREE_NAME_PREFIX/.test(worktreeSrc) &&
    /from '..\/..\/shared\/resources'/.test(worktreeSrc)
)
check("G3: worktree.ts 里不再有写死的 '/tmp/mir-wt' 字面量", !worktreeSrc.includes("'/tmp/mir-wt'"))
check(
  'G3: worktree.ts 的 worktreePathFor 走 WORKTREE_PARENT_DIR',
  /join\(WORKTREE_PARENT_DIR,/.test(worktreeSrc)
)
// 去注释后再查（注释里专门写了「不能用 os.tmpdir()」这条坑，不能算成调用点）
const storageSrc = stripComments(readFileSync(join(root, 'src/main/resources/storage.ts'), 'utf8'))
check(
  'G3: storage.ts 的 resolveRoots 用 WORKTREE_PARENT_DIR（代码里没有 os.tmpdir()）',
  /worktreeParent:\s*WORKTREE_PARENT_DIR/.test(storageSrc) && !/\btmpdir\s*\(/.test(storageSrc)
)

// R5 未识别目录兜底
const unknown = shared.buildUnknownMirSpecs(
  ['mir-wiki', 'screenshots', '.DS_Store', 'cloud-dev-projects', 'workspaces'],
  '/fake/home/.mir'
)
eq('只产出未识别项（已知识别项与隐藏文件被排除）', unknown.map((s) => s.id), [
  'mirUnknown:cloud-dev-projects',
  'mirUnknown:mir-wiki'
])
eq('未识别项归属 = pluginUnknown / other 组', [unknown[0].ownership, unknown[0].group, unknown[0].root], ['pluginUnknown', 'other', 'mir'])
eq('未识别项路径正确拼出', unknown[0].path, '/fake/home/.mir/cloud-dev-projects')

// R4 分组与总计
const entries = [
  { ...byId.acpChats, exists: true, bytes: 300_000_000, files: 700, partial: false },
  { ...byId.plugins, exists: true, bytes: 1_000_000_000, files: 45000, partial: false },
  { ...byId.screenshots, exists: true, bytes: 80_000_000, files: 120, partial: false },
  { ...byId.browserPartitions, exists: true, bytes: 1_300_000_000, files: 53000, partial: true },
  { ...byId.worktrees, exists: false, bytes: 0, files: 0, partial: false },
  { ...unknown[0], exists: true, bytes: 480_000, files: 45, partial: false }
]
const grouped = shared.buildStorageGroups(entries, 3)
eq('总计字节', grouped.totals.totalBytes, 300_000_000 + 1_000_000_000 + 80_000_000 + 1_300_000_000 + 480_000)
eq('按组：browser（chromium）合计', grouped.totals.byGroup.chromium.bytes, 1_300_000_000)
eq('按组：app 合计', grouped.totals.byGroup.app.bytes, 1_300_000_000)
eq('按组：assistant 合计', grouped.totals.byGroup.assistant.bytes, 80_000_000)
eq('按组：other 合计（含未识别目录）', grouped.totals.byGroup.other.bytes, 480_000)
eq('按根：~/.mir 合计', grouped.totals.byRoot.mir.bytes, 80_000_000 + 480_000)
eq('按根：userData 合计', grouped.totals.byRoot.userData.bytes, 300_000_000 + 1_000_000_000 + 1_300_000_000)
eq('按根：tmp 合计（不存在条目记 0）', grouped.totals.byRoot.tmp.bytes, 0)
eq('Top-N 条数与排序', grouped.totals.topEntries.map((e) => e.id), ['browserPartitions', 'plugins', 'acpChats'])
check('0 字节条目不会进 Top-N', !grouped.totals.topEntries.some((e) => e.bytes === 0))
eq('输出顺序按分组（app → assistant → chromium → other）', grouped.entries[0].group, 'app')
check('同组内按体积降序', grouped.entries[0].bytes >= grouped.entries[1].bytes)
eq('文件数合计', grouped.totals.totalFiles, 700 + 45000 + 120 + 53000 + 0 + 45)

/* ========================================================================== */
/* 4. R7 未订阅时不启定时器（性能回归闸）                                        */
/* ========================================================================== */

console.log('\n[R7] 订阅 / 定时器生命周期')
const stubDir = join(work, 'stubs')
mkdirSync(stubDir, { recursive: true })
writeFileSync(
  join(work, 'electron-stub.cjs'),
  `const G = (globalThis.__MIR_RES_STUB = globalThis.__MIR_RES_STUB || {
     metricsCalls: 0,
     memoryCalls: 0,
     wcs: []
   })
   module.exports = {
     app: {
       getAppMetrics: () => { G.metricsCalls += 1; return G.metrics || [] }
     },
     // monitor.ts 里的 process.getProcessMemoryInfo 由 Node 的 process 提供，这里只补类型
     webContents: {
       getAllWebContents: () => G.wcs
     }
   }
  `
)
writeFileSync(
  join(stubDir, 'pty.cjs'),
  `module.exports = { listPtySessions: () => [] }\n`
)
writeFileSync(join(stubDir, 'acp-terminal.cjs'), `module.exports = { listAcpTerminals: () => [] }\n`)
writeFileSync(
  join(stubDir, 'sessionManager.cjs'),
  `module.exports = { getAgents: () => [] }\n`
)
writeFileSync(join(stubDir, 'acpConfig.cjs'), `module.exports = { getAcpConfig: () => ({ agents: [] }) }\n`)
writeFileSync(
  join(stubDir, 'tabTargets.cjs'),
  `module.exports = {
     getMainWindowWebContentsId: () => null,
     tabIdOfWebContents: () => undefined,
     tabNoOfWebContents: () => null
   }\n`
)
writeFileSync(
  join(stubDir, 'childProcess.cjs'),
  `module.exports = { execFile: (_c, _a, _o, cb) => { if (typeof cb === 'function') cb(null, '') } }\n`
)

const monitor = await bundle('src/main/resources/monitor.ts', join(work, 'monitor.cjs'), {
  name: 'mir-monitor-stub',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path
      if (p === 'electron') return { path: join(work, 'electron-stub.cjs') }
      if (p === 'node:child_process' || p === 'child_process') return { path: join(stubDir, 'childProcess.cjs') }
      if (/assistant[\\/]tabTargets$/.test(p)) return { path: join(stubDir, 'tabTargets.cjs') }
      if (/(^|[\\/])pty$/.test(p)) return { path: join(stubDir, 'pty.cjs') }
      if (/acp[\\/]handlers[\\/]terminal$/.test(p)) return { path: join(stubDir, 'acp-terminal.cjs') }
      if (/acp[\\/]sessionManager$/.test(p)) return { path: join(stubDir, 'sessionManager.cjs') }
      if (/acp[\\/]config$/.test(p)) return { path: join(stubDir, 'acpConfig.cjs') }
      return null
    })
  }
})

globalThis.__MIR_RES_STUB.metrics = []
monitor.__resetResourceMonitorForTest()

check('初始状态：没有定时器', monitor.isResourceMonitorRunning() === false)
eq('初始状态：getAppMetrics 一次都没被调用', globalThis.__MIR_RES_STUB.metricsCalls, 0)

/** 造一个最小假 webContents */
function makeWc(id) {
  const listeners = new Map()
  return {
    id,
    isDestroyed: () => false,
    send: () => {},
    once: (event, cb) => {
      listeners.set(event, cb)
    },
    __fire: (event) => {
      const cb = listeners.get(event)
      if (cb) cb()
    }
  }
}

const wcA = makeWc(7001)
const wcB = makeWc(7002)

monitor.subscribeResources(wcA)
await new Promise((r) => setTimeout(r, 30))
check('订阅后启动定时器', monitor.isResourceMonitorRunning() === true)
check('订阅后立刻采样一次（不等 2s 间隔）', globalThis.__MIR_RES_STUB.metricsCalls >= 1, `实际 ${globalThis.__MIR_RES_STUB.metricsCalls}`)

monitor.subscribeResources(wcB)
const callsAfterBoth = globalThis.__MIR_RES_STUB.metricsCalls
monitor.unsubscribeResources(wcA.id)
check('还有 1 个订阅者时定时器仍活着', monitor.isResourceMonitorRunning() === true)
monitor.unsubscribeResources(wcB.id)
check('订阅归零 → 定时器被清掉', monitor.isResourceMonitorRunning() === false)

const callsAfterUnsub = globalThis.__MIR_RES_STUB.metricsCalls
await new Promise((r) => setTimeout(r, 60))
eq('退订后不再采样', globalThis.__MIR_RES_STUB.metricsCalls, callsAfterUnsub)
check('退订后累计调用数没有膨胀（≤ 2 次首帧采样）', globalThis.__MIR_RES_STUB.metricsCalls <= callsAfterBoth + 2)

// webContents 销毁 → 自动退订（渲染进程崩溃 / 窗口关闭都不会把定时器漏在那儿）
const wcC = makeWc(7003)
monitor.subscribeResources(wcC)
check('再次订阅能重新起表', monitor.isResourceMonitorRunning() === true)
wcC.__fire('destroyed')
check('webContents 销毁后自动退订并停表', monitor.isResourceMonitorRunning() === false)

// 重复订阅同一个 wc 不应把 destroyed 监听挂两遍 / 不应重复起表
monitor.subscribeResources(wcA)
monitor.subscribeResources(wcA)
monitor.unsubscribeResources(wcA.id)
check('重复订阅同一 wc：一次退订即可停表', monitor.isResourceMonitorRunning() === false)

monitor.stopResourceMonitor()
check('stopResourceMonitor 后无定时器', monitor.isResourceMonitorRunning() === false)

/* ---------------------------- R8 / B2 首帧单采样 --------------------------- */
console.log('\n[R8] 首帧单采样（B2 回归闸：subscribe + 立刻 snapshot 只能调 1 次 getAppMetrics）')
monitor.__resetResourceMonitorForTest()
globalThis.__MIR_RES_STUB.metricsCalls = 0
globalThis.__MIR_RES_STUB.wcs = []

const wcFirst = makeWc(7004)
// 页面 mount 的真实顺序：先 subscribe（主进程立刻 void tick() 采样），紧接着 await snapshot 拿首帧
monitor.subscribeResources(wcFirst)
const firstPromise = monitor.getResourcesSnapshot()
// 再把「同一帧里又有人要了一份快照」也算进去（比如多个订阅者同时 mount）
const secondPromise = monitor.getResourcesSnapshot()
const [firstSnap, secondSnap] = await Promise.all([firstPromise, secondPromise])
eq('B2: 首帧路径只调 1 次 getAppMetrics', globalThis.__MIR_RES_STUB.metricsCalls, 1)
check('B2: 首帧拿到快照', Boolean(firstSnap) && Boolean(firstSnap.rows))
check('B2: 并发要快照拿到的是同一帧（同一个对象）', firstSnap === secondSnap)
check('B2: 快照带 sampleMs（UI 里的采样耗时就是它）', typeof firstSnap.sampleMs === 'number')
monitor.unsubscribeResources(wcFirst.id)
check('B2: 退订后停表', monitor.isResourceMonitorRunning() === false)

// 缓存命中也不应再多采样一次
monitor.__resetResourceMonitorForTest()
globalThis.__MIR_RES_STUB.metricsCalls = 0
const cached = await monitor.getResourcesSnapshot()
eq('B2: 无订阅者时 getResourcesSnapshot 只采一次', globalThis.__MIR_RES_STUB.metricsCalls, 1)
const cachedAgain = await monitor.getResourcesSnapshot()
eq('B2: 间隔内的第二次快照命中缓存，不再采样', globalThis.__MIR_RES_STUB.metricsCalls, 1)
check('B2: 两次快照 sampledAt 相同（同一帧）', cached.sampledAt === cachedAgain.sampledAt)
monitor.__resetResourceMonitorForTest()

/* ========================================================================== */
/* 5. G1 静态栅：getAppMetrics 只能有一个调用点                                 */
/* ========================================================================== */

console.log('\n[G1] getAppMetrics 单一调用点（静态扫描）')
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(full)
  }
  return out
}
/** 去掉注释后再计数：注释里写 `app.getAppMetrics()` 不应被算成调用点 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}
const hits = []
for (const file of walk(join(root, 'src'))) {
  const text = stripComments(readFileSync(file, 'utf8'))
  const count = (text.match(/getAppMetrics\s*\(/g) ?? []).length
  if (count > 0) hits.push({ file: file.replace(`${root}/`, ''), count })
}
eq('全仓 src 下 getAppMetrics( 只出现在 1 个文件的 1 处', hits.length, 1)
eq('且调用次数为 1', hits[0]?.count, 1)
check('调用点在 main/resources/monitor.ts', hits[0]?.file === 'src/main/resources/monitor.ts', hits[0]?.file)

/* ========================================================================== */
/* 6. S1 / N3 存储采集器真模块（storage.ts）—— TTL / 前缀 / symlink / 并发 / deadline */
/* ========================================================================== */

console.log('\n[S1] storage.ts 采集器（真模块 + 假 electron + 计数 fs + 可控时钟）')

/* ── 6.1 造一棵可控的假目录树 ───────────────────────────────────────────── */
const fsRoot = join(work, 'fsroot')
const sUd = join(fsRoot, 'userData')
const sHome = join(fsRoot, 'home')
const sWt = join(fsRoot, 'wtparent')
mkdirSync(join(sUd, 'acp-chats'), { recursive: true })
mkdirSync(join(sHome, '.mir', 'screenshots'), { recursive: true })
mkdirSync(join(sHome, '.mir', 'mir-wiki'), { recursive: true })
mkdirSync(join(sWt, 'mir-wt-a'), { recursive: true })
mkdirSync(join(sWt, 'unrelated'), { recursive: true })
mkdirSync(join(sWt, 'mir-wt-b'), { recursive: true })

const writeBytes = (p, n) => writeFileSync(p, 'x'.repeat(n))

writeBytes(join(sUd, 'mir-state.json'), 1000)
writeBytes(join(sUd, 'mir-state.json.tmp-aaa'), 300)
writeBytes(join(sUd, 'mir-state.json.tmp-bbb'), 700)
writeBytes(join(sUd, 'acp-chats', 's1.json'), 2000)
writeBytes(join(sUd, 'acp-chats', 's2.json'), 4000)
writeBytes(join(sUd, 'acp-token-stats.json'), 260)

// 宽树：给「并发上限」断言用（20 个目录 × 60 文件）
const WIDE_DIRS = 20
const WIDE_FILES = 60
let pluginsBytes = 0
for (let i = 0; i < WIDE_DIRS; i++) {
  const d = join(sUd, 'plugins', `p${String(i).padStart(2, '0')}`)
  mkdirSync(d, { recursive: true })
  for (let j = 0; j < WIDE_FILES; j++) {
    writeBytes(join(d, `f${j}.js`), 10)
    pluginsBytes += 10
  }
}

writeBytes(join(sHome, '.mir', 'screenshots', 'shot.png'), 5000)
writeBytes(join(sHome, '.mir', 'mir-wiki', 'wiki.md'), 800)
// 符号链接：指向树外的一个大文件，必须被完全跳过（既不算进 bytes 也不跟随）
writeBytes(join(fsRoot, 'outside-big.bin'), 100000)
symlinkSync(join(fsRoot, 'outside-big.bin'), join(sHome, '.mir', 'screenshots', 'link.png'))

writeBytes(join(sWt, 'mir-wt-a', 'f1'), 100)
writeBytes(join(sWt, 'mir-wt-a', 'f2'), 200)
writeBytes(join(sWt, 'mir-wt-b', 'f3'), 400)
writeBytes(join(sWt, 'unrelated', 'big'), 99999)

/* ── 6.2 electron / node:fs 桩 ─────────────────────────────────────────── */
writeFileSync(
  join(work, 'electron-storage-stub.cjs'),
  `const path = require('node:path')
   module.exports = {
     app: {
       getPath: (name) => {
         if (name === 'userData') return ${JSON.stringify(sUd)}
         if (name === 'home') return ${JSON.stringify(sHome)}
         throw new Error('unexpected getPath: ' + name)
       }
     }
   }
  `
)
// 计数 + 可注入延迟的 fs.promises 包装：用来观察并发上限，也顺便保证真并发会真的重叠
writeFileSync(
  join(work, 'fs-storage-stub.cjs'),
  `const real = require('node:fs')
   const G = (globalThis.__MIR_STORAGE_STUB = globalThis.__MIR_STORAGE_STUB || {
     delayMs: 0,
     calls: { readdir: 0, lstat: 0 },
     cur: { readdir: 0, lstat: 0 },
     max: { readdir: 0, lstat: 0 }
   })
   function wrap (name) {
     return async (...args) => {
       G.calls[name] += 1
       G.cur[name] += 1
       if (G.cur[name] > G.max[name]) G.max[name] = G.cur[name]
       try {
         if (G.delayMs > 0) await new Promise((r) => setTimeout(r, G.delayMs))
         return await real.promises[name](...args)
       } finally {
         G.cur[name] -= 1
       }
     }
   }
   module.exports = { promises: { readdir: wrap('readdir'), lstat: wrap('lstat') } }
  `
)

const storageStubPath = join(work, 'fs-storage-stub.cjs')
const storage = await bundle('src/main/resources/storage.ts', join(work, 'storage.cjs'), {
  name: 'mir-storage-stub',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      // ⚠️ 计数桩自己 `require('node:fs')` 必须 external，否则会被再次 alias 回自己（无限递归，
      // 导致 lstat 永远抛错 → 所有条目 exists=false）。
      if (args.importer === storageStubPath) return { path: args.path, external: true }
      if (args.path === 'electron') return { path: join(work, 'electron-storage-stub.cjs') }
      if (args.path === 'node:fs' || args.path === 'fs') return { path: storageStubPath }
      return null
    })
  }
})

const STUB = globalThis.__MIR_STORAGE_STUB

/* ── 6.3 可控时钟（TTL 断言不能真等 60s） ──────────────────────────────── */
const realDateNow = Date.now
let clock = { mode: 'real' }
Date.now = () => {
  if (clock.mode === 'abs') return clock.at
  if (clock.mode === 'step') {
    clock.at += clock.step
    return clock.at
  }
  if (clock.mode === 'jump') {
    clock.calls += 1
    return clock.calls <= clock.jumpAfter ? clock.base : clock.base + clock.jumpBy
  }
  return realDateNow()
}
const setRealClock = () => {
  clock = { mode: 'real' }
}
const setAbsClock = (at) => {
  clock = { mode: 'abs', at }
}
/** 每次 Date.now() 都前进 step 毫秒 */
const setStepClock = (step) => {
  clock = { mode: 'step', step, at: 1_000_000 }
}
/**
 * 跳变时钟：前 `jumpAfter` 次调用返回 base，之后永远返回 base + jumpBy。
 * 用它把 walkDirectory 的 deadline（base + 3000）打穿 → 必得 partial；
 * 而且 cache.at 是确定的 base + jumpBy，TTL 断言可以精确到毫秒。
 */
const setJumpClock = (base, jumpAfter, jumpBy) => {
  clock = { mode: 'jump', base, jumpAfter, jumpBy, calls: 0 }
}

/* ── 6.4 首次全量扫描：前缀聚合 / symlink / 未识别目录 ───────────────────── */
setRealClock()
const progressLog = []
const FAKE_ROOTS = { userData: sUd, home: sHome, worktreeParent: sWt }
const scan1 = await storage.scanStorage({ force: true, roots: FAKE_ROOTS, onProgress: (p) => progressLog.push(p) })
const e1 = Object.fromEntries(scan1.entries.map((e) => [e.id, e]))

eq('S1: 扫描条目数 = 33 静态 + 1 个 ~/.mir 未识别目录', scan1.entries.length, 34)
eq('S1: roots 全部来自注入的假 electron（没写死真路径）', [scan1.roots.userData, scan1.roots.home], [sUd, sHome])
eq('S1: 单文件条目取文件大小', [e1['mirState'].bytes, e1['mirState'].files, e1['mirState'].exists], [1000, 1, true])
eq(
  'S1: 前缀聚合（mir-state.json.tmp-*）只收匹配项',
  [e1['mirStateTmp'].bytes, e1['mirStateTmp'].files, e1['mirStateTmp'].exists],
  [1000, 2, true]
)
check(
  'S1: 前缀聚合不会把 mir-state.json 本体算进来（300+700≠2000）',
  e1['mirStateTmp'].bytes === 1000
)
eq('S1: 目录条目递归求和', [e1['acpChats'].bytes, e1['acpChats'].files], [6000, 2])
eq('S1: 宽树条目进位精确', [e1['plugins'].bytes, e1['plugins'].files], [pluginsBytes, WIDE_DIRS * WIDE_FILES])
eq(
  'S1: 符号链接被跳过（bytes 只算 5000，不是 105000）',
  [e1['screenshots'].bytes, e1['screenshots'].files],
  [5000, 1]
)
eq(
  'S1: worktree 前缀聚合在注入的 worktreeParent 下',
  [e1['worktrees'].path, e1['worktrees'].bytes, e1['worktrees'].files, e1['worktrees'].exists],
  [sWt, 700, 3, true]
)
eq('S1: ~/.mir 未识别目录成条目', e1['mirUnknown:mir-wiki']?.bytes, 800)
eq('S1: 未识别目录归属 pluginUnknown', e1['mirUnknown:mir-wiki']?.ownership, 'pluginUnknown')
eq('S1: 不存在的条目标 exists=false / bytes=0', [e1['httpCache'].exists, e1['httpCache'].bytes], [false, 0])
eq('S1: 进度回调逐条目上报', progressLog.length, scan1.entries.length)
check('S1: 进度 done 递增到 total', progressLog.at(-1)?.done === progressLog.at(-1)?.total)
check('S1: 首次扫描无 partial（假树很小）', scan1.partial === false)
check('S1: totals 与 entries 自洽', scan1.totals.totalBytes === scan1.entries.reduce((n, e) => n + e.bytes, 0))

/* ── 6.5 并发上限（N3） ─────────────────────────────────────────────────── */
STUB.delayMs = 1
STUB.max.readdir = 0
STUB.max.lstat = 0
setRealClock()
await storage.scanStorage({ force: true, roots: FAKE_ROOTS })
STUB.delayMs = 0
check(
  `S1: readdir 并发不超过 DIR_CONCURRENCY=8（实测峰值 ${STUB.max.readdir}）`,
  STUB.max.readdir <= 8,
  String(STUB.max.readdir)
)
check(
  `S1: 确实是并发而不是串行（readdir 峰值 >= 2，实测 ${STUB.max.readdir}）`,
  STUB.max.readdir >= 2
)
check(
  `S1: lstat 并发不超过 FILE_CONCURRENCY=48（实测峰值 ${STUB.max.lstat}）`,
  STUB.max.lstat <= 48,
  String(STUB.max.lstat)
)

/* ── 6.6 TTL：命中（60s）→ 失效 ─────────────────────────────────────────── */
setAbsClock(5_000_000)
const ttlA = await storage.scanStorage({ force: true, roots: FAKE_ROOTS })
eq('S1: force 扫描 cached=false', ttlA.cached, false)
const baseAt = 5_000_000

setAbsClock(baseAt + 30_000)
const ttlHit = await storage.scanStorage({ roots: FAKE_ROOTS })
eq('S1: 30s 后命中缓存（cached=true）', ttlHit.cached, true)
eq('S1: 命中缓存时 scanMs 归零', ttlHit.scanMs, 0)

setAbsClock(baseAt + 59_000)
eq('S1: 59s 仍命中缓存', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, true)

// ⚠️ 把 CACHE_TTL_MS 改成 0 的话，这一条必红（59s/30s 两处就会直接重扫）
setAbsClock(baseAt + 61_000)
const ttlMiss = await storage.scanStorage({ roots: FAKE_ROOTS })
eq('S1: 61s 缓存失效 → 重扫（cached=false）', ttlMiss.cached, false)
const baseAt2 = baseAt + 61_000
setAbsClock(baseAt2 + 1_000)
eq('S1: 失效后重新计时（+1s 又命中）', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, true)
setRealClock()

/* ── 6.7 deadline → partial，且 partial 结果用 10s 短 TTL ────────────────── */
// jumpAfter=4：让前 3 个条目（mirState / mirStateTmp / acpChats）先拿到 base 的 deadline，
// 之后时钟跳到 base+100000 → acpChats 的 walkDirectory 首轮就撞破 deadline → partial。
// （前 3 个条目的顺序由上面的 EXPECTED_SPEC_IDS 白名单钉住，不会静默失效。）
setJumpClock(9_000_000, 4, 100_000)
const partialScan = await storage.scanStorage({ force: true, roots: FAKE_ROOTS })
setRealClock()
check('S1: deadline 触发后整体标记 partial', partialScan.partial === true)
const partialEntry = partialScan.entries.find((e) => e.partial)
check(
  'S1: 至少一个条目被标记 partial 且仍带 exists',
  Boolean(partialEntry) && partialEntry.exists === true,
  JSON.stringify(partialEntry)
)
check('S1: 超时条目不会比完整扫描还大', !partialEntry || partialEntry.bytes <= e1[partialEntry.id].bytes)

// 跳变时钟下 cache.at 是确定的 = base + jumpBy = 9_100_000，partial 结果必须只缓存 10s
const partialCacheAt = 9_100_000
setAbsClock(partialCacheAt + 9_000)
eq('S1: partial 结果的 TTL 是 10s（+9s 仍命中）', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, true)
setAbsClock(partialCacheAt + 11_000)
eq('S1: partial 结果 +11s 失效（不会用短缓存锁死 UI）', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, false)
setRealClock()

/* ── 6.8 invalidateStorageCache ─────────────────────────────────────────── */
setAbsClock(12_000_000)
await storage.scanStorage({ force: true, roots: FAKE_ROOTS })
setAbsClock(12_000_100)
eq('S1: 刚扫完 0.1s 内命中缓存', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, true)
storage.invalidateStorageCache()
setAbsClock(12_000_200)
eq('S1: invalidateStorageCache 后立即失效', (await storage.scanStorage({ roots: FAKE_ROOTS })).cached, false)
setRealClock()

/* -------------------------------------------------------------------------- */

rmSync(work, { recursive: true, force: true })

console.log('')
if (failures > 0) {
  console.error(`✗ system-resources 自测失败：${failures} / ${checks} 项未通过`)
  process.exit(1)
}
console.log(`✓ system-resources 自测通过：${checks} 项断言全部通过`)
