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
 *   S2  **cleaner.ts 清理器真模块**：白名单 / 路径穿越拒绝、chromium 类只调 session API 且
 *       storages 不含 cookies/localstorage/indexdb/filesystem、chromium 目录一条都不许 rm、
 *       mtime<60s 跳过、热更新 active/previous 不删、插件当前在用版本不删、保留最新 1 份、
 *       freedBytes 统计、并发 busy。
 *
 * 另外还有四条硬约束栅：
 *   G1  全仓 `getAppMetrics(` 只能出现一次（进度条式的多点调用会把 CPU 测量窗口切碎）。
 *   G2  buildStorageSpecs 产出的每个路径都必须落在调用方注入的 roots 之下
 *       （防止有人写死 `/Users/xxx` 之类的绝对路径）。
 *   G3  worktree 扫描路径必须与 `src/main/assistant/worktree.ts` 的真实落盘根**同源**
 *       （曾经用 os.tmpdir() 做前缀聚合，macOS 上永远命中 0 个目录）。
 *   G4  **可清理栅**：`clean` 字段只允许出现在 `ownership === 'cache'` 的条目上；
 *       硬禁名单（用户数据 / 凭据 / 会话历史 / 站点数据）绝不得进入可清理集合。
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
  existsSync,
  symlinkSync,
  utimesSync,
  renameSync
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
  'mirState', 'mirStateTmp', 'acpChats', 'acpTokenStats', 'acpUsageLedger', 'plugins', 'pluginData',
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
eq('静态路径表精确条数 = 34', specs.length, 34)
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

/* ---------------------------- G4 可清理栅 ------------------------------- */
console.log('\n[G4] 可清理栅：clean 只能出现在 cache 条目上 + 硬禁名单不得进可清理集合')

const cleanable = specs.filter((s) => s.clean !== undefined)
eq('G4: 带 clean 的条目精确 8 条', cleanable.length, 8)
eq(
  'G4: 可清理 id 全集（多了 / 少了都会红）',
  cleanable.map((s) => s.id).sort(),
  ['codeCache', 'gpuCache', 'httpCache', 'mirStateTmp', 'screenshots', 'serviceWorker', 'sharedDictionary', 'updateCache']
)
eq(
  'G4: 硬禁：clean 只允许出现在 ownership === \'cache\' 的条目上',
  cleanable.filter((s) => s.ownership !== 'cache').map((s) => s.id),
  []
)
eq(
  'G4: 带 clean 必须带 mechanism，不带 clean 不得带 mechanism',
  [cleanable.every((s) => s.mechanism === 'chromium' || s.mechanism === 'fs'), specs.every((s) => s.clean !== undefined || s.mechanism === undefined)],
  [true, true]
)
eq(
  'G4: 清理机制分类（Chromium 会话 API vs fs）',
  Object.fromEntries(cleanable.map((s) => [s.id, s.mechanism])),
  {
    mirStateTmp: 'fs',
    updateCache: 'fs',
    screenshots: 'fs',
    httpCache: 'chromium',
    codeCache: 'chromium',
    serviceWorker: 'chromium',
    gpuCache: 'chromium',
    // Electron 44 的 clearStorageData 没有 shareddictionary storage → 只能走 fs
    sharedDictionary: 'fs'
  }
)
// 聚合型条目绝不能整体可清理（它们的 path 是父目录：/tmp、plugins、hot-updates 等）
for (const id of ['worktrees', 'plugins', 'hotUpdates', 'browserPartitions', 'assistantWorkspace', 'pluginData', 'userscripts']) {
  check(`G4: 聚合 / 父目录条目 ${id} 不可清理`, byId[id]?.clean === undefined, String(byId[id]?.clean))
}

// 硬禁 id：一个都不许出现在可清理集合里
const FORBIDDEN_CLEAN_IDS = [
  'mirState', 'acpChats', 'acpTokenStats', 'acpUsageLedger', 'assistantTasks', 'assistantSchedules',
  'pluginData', 'plugins', 'userscripts', 'remoteGatewayLog',
  'assistantMemory', 'assistantMemoryArchive', 'assistantWorkspace', 'mirWorkspaces',
  'ingressConfig', 'harnessConfig', 'harnessSessions',
  'indexedDb', 'localStorage', 'sessionStorage', 'webStorage', 'browserPartitions',
  'worktrees', 'hotUpdates', 'cloudflaredBin', 'piAgentData'
]
eq(
  'G4: 硬禁 id 无一进入可清理集合',
  cleanable.filter((s) => FORBIDDEN_CLEAN_IDS.includes(s.id)).map((s) => s.id),
  []
)

// 硬禁路径：同一条纯函数（shared.isProtectedCleanPath）也用在主进程的删除守卫上
const FORBIDDEN_CLEAN_PATHS = [
  '/fake/userData/mir-state.json',
  '/fake/userData/acp-chats',
  '/fake/userData/acp-token-stats.json',
  '/fake/userData/acp-usage-ledger.json',
  '/fake/userData/assistant-tasks',
  '/fake/userData/assistant-schedules',
  '/fake/userData/plugin-data',
  '/fake/userData/userscripts',
  '/fake/userData/plugins',
  '/fake/userData/plugins/mir-cloud-dev',
  '/fake/userData/IndexedDB',
  '/fake/userData/Local Storage',
  '/fake/userData/Session Storage',
  '/fake/userData/WebStorage',
  '/fake/userData/Cookies',
  '/fake/userData/Cookies-journal',
  '/fake/userData/DIPS',
  '/fake/userData/Trust Tokens',
  '/fake/userData/Preferences',
  '/fake/userData/Local State',
  '/fake/userData/shared_proto_db',
  '/fake/userData/Network Persistent State',
  '/fake/userData/Partitions/browser',
  '/fake/userData/Partitions/browser/IndexedDB',
  '/fake/userData/Partitions/browser/Local Storage',
  '/fake/userData/Partitions/browser/Cookies',
  '/fake/userData/hot-updates/active.json',
  '/fake/userData/hot-updates/boot-state.json',
  '/fake/home/.mir/assistant-memory.md',
  '/fake/home/.mir/assistant-memory-archive',
  '/fake/home/.mir/assistant-workspace',
  '/fake/home/.mir/workspaces',
  '/fake/home/.mir/ingress.json',
  '/fake/home/.mir/mir-wiki',
  '/fake/home/.mir/remote-projects',
  '/fake/home/.mir-harness/config.json',
  '/fake/home/.mir-harness/sessions',
  '/fake/home/.pi/agent/sessions',
  '/fake/home/.pi/agent/auth.json',
  '/fake/home/.pi/agent/mcp-auth.json',
  // 祖先也是禁的：删它就等于把上面的数据一起删了
  '/fake/userData',
  '/fake/home/.mir',
  '/fake/home',
  // roots 本身（包括没有对应受保护后缀的 worktreeParent=/tmp）：第一道栅自己就要拦住，
  // 不能只靠 cleaner 里 `unsafeDeleteReason()` 的 root-itself 守卫
  '/tmp'
]
for (const p of FORBIDDEN_CLEAN_PATHS) {
  check(`G4: 硬禁路径受保护 ${p}`, shared.isProtectedCleanPath(p, ROOTS) === true)
}

// ── 纵深防御：roots 本身 + 含 `..` 的路径，第一道栅就拦住（不依赖第二层） ──
eq(
  'G4: roots 本身一律受保护（userData / home / ~/.mir 祖先 / worktreeParent）',
  ['/fake/userData', '/fake/home', '/fake/home/.mir', '/tmp', '/fake'].map((p) =>
    shared.isProtectedCleanPath(p, ROOTS)
  ),
  [true, true, true, true, true]
)
const ROOTS_WITH_TEMP = { ...ROOTS, temp: '/var/folders/xx/T' }
eq(
  'G4: temp root 本身受保护，但 temp 里的安装残留不被误判为受保护',
  [
    shared.isProtectedCleanPath('/var/folders/xx/T', ROOTS_WITH_TEMP),
    shared.isProtectedCleanPath('/var/folders/xx/T/mir-update-0.3.125', ROOTS_WITH_TEMP),
    // root 的祖先也算（删 /var/folders/xx 等于把 temp 一起删了）
    shared.isProtectedCleanPath('/var/folders/xx', ROOTS_WITH_TEMP)
  ],
  [true, false, true]
)
eq(
  'G4: 含 `..` 的路径一律受保护（含绕回白名单内的写法）',
  [
    '/fake/userData/plugins/.versions/../mir-cloud-dev/index.js',
    '/fake/userData/Cache/../../plugins',
    '/fake/home/.mir/screenshots/../assistant-memory.md',
    '..',
    '/fake/userData/..',
    '/fake/userData/Cache/..',
    // 归一化之后再判：重复斜杠 + 反斜杠都藏不住
    '/fake/userData//Cache//..//mir-state.json',
    '/fake/userData\\Cache\\..\\mir-state.json'
  ].map((p) => shared.isProtectedCleanPath(p, ROOTS)),
  [true, true, true, true, true, true, true, true]
)
check(
  'G4: `..` 栅不会误伤正常路径（名字里带点但不是 `..` 段）',
  [
    shared.isProtectedCleanPath('/fake/userData/plugins/.versions/mir-cloud-dev/0.1.0-1', ROOTS),
    shared.isProtectedCleanPath('/fake/userData/hot-updates/0.3.124/main', ROOTS),
    shared.isProtectedCleanPath('/fake/home/.mir/screenshots/a..b.png', ROOTS)
  ].every((v) => v === false)
)
// 反向：允许清理的（含「受保护目录内的白名单子目录」）不得被误判成受保护
eq(
  'G4: 白名单例外不被误判为受保护',
  [
    '/fake/userData/Cache',
    '/fake/userData/Shared Dictionary',
    '/fake/userData/plugins/.versions',
    '/fake/userData/plugins/.versions/mir-cloud-dev/0.1.0-1',
    '/fake/userData/Partitions/browser/Cache',
    '/fake/userData/Partitions/browser/DawnCache',
    '/fake/userData/hot-updates/core-cache/core-0.3.122.tar',
    '/fake/userData/mir-state.json.tmp-abc',
    '/fake/home/.mir/screenshots',
    '/fake/home/.mir/assistant-workspace/.ingress-cache'
  ].map((p) => shared.isProtectedCleanPath(p, ROOTS)),
  [false, false, false, false, false, false, false, false, false, false]
)
eq(
  'G4: 受保护目录内部的其它路径仍然受保护（如 plugins/<id>/.mir-version.json）',
  [
    shared.isProtectedCleanPath('/fake/userData/plugins/mir-cloud-dev/index.js', ROOTS),
    shared.isProtectedCleanPath('/fake/userData/Partitions/browser/IndexedDB/leveldb/000.ldb', ROOTS)
  ],
  [true, true]
)
// `~/.mir` 整棵树受保护：不靠逐个后缀点名，所以历史上改过名的目录（旧版锚点目录等）
// 也自动在保护范围内，不会因为改名而掉出名单。
check(
  'G4: ~/.mir 下的任意子目录都受保护（含历史/改名目录）',
  [
    '/fake/home/.mir/legacy-projects',
    '/fake/home/.mir/legacy-projects/abc123',
    '/fake/home/.mir/any-future-dir/x/file.txt'
  ].every((p) => shared.isProtectedCleanPath(p, ROOTS) === true)
)
eq(
  'G4: 可清理条目的「整体删除路径」都不在硬禁名单内',
  cleanable.filter((s) => s.match === 'path' && shared.isProtectedCleanPath(s.path, ROOTS)).map((s) => s.id),
  []
)
// 前缀聚合条目（mirStateTmp）的 path 是 userData 本身，绝不能按 path 整体删 —— 它靠 prefix 逐条删
eq(
  'G4: 前缀型可清理条目只靠 prefix 逐条删（path 指向父目录）',
  [byId.mirStateTmp.match, byId.mirStateTmp.prefix, byId.mirStateTmp.path],
  ['prefix', 'mir-state.json.tmp-', '/fake/userData']
)
check(
  'G4: 前缀型可清理条目的命中项不在硬禁名单内',
  shared.isProtectedCleanPath('/fake/userData/mir-state.json.tmp-abc', ROOTS) === false
)

// R5 未识别目录兜底
const unknown = shared.buildUnknownMirSpecs(
  ['mir-wiki', 'screenshots', '.DS_Store', 'remote-projects', 'workspaces'],
  '/fake/home/.mir'
)
eq('只产出未识别项（已知识别项与隐藏文件被排除）', unknown.map((s) => s.id), [
  'mirUnknown:mir-wiki',
  'mirUnknown:remote-projects'
])
eq('未识别项归属 = pluginUnknown / other 组', [unknown[0].ownership, unknown[0].group, unknown[0].root], ['pluginUnknown', 'other', 'mir'])
eq('未识别项路径正确拼出', unknown[0].path, '/fake/home/.mir/mir-wiki')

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
// 新格式 .jsonl（v0.3.136 起）：目录条目的统计/清理对两种格式一视同仁
writeBytes(join(sUd, 'acp-chats', 's3.jsonl'), 1000)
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

eq(
  'S1: 扫描条目数 = 静态表全部条目 + 1 个 ~/.mir 未识别目录',
  scan1.entries.length,
  shared.buildStorageSpecs(FAKE_ROOTS).length + 1
)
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
eq('S1: 目录条目递归求和（.json + .jsonl 一视同仁）', [e1['acpChats'].bytes, e1['acpChats'].files], [7000, 3])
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

/* ========================================================================== */
/* 7. S2 缓存清理（cleaner.ts 真模块）—— 白名单 / chromium 不 rm / 占用保护 / busy */
/* ========================================================================== */

console.log('\n[S2] cleaner.ts 缓存清理（真模块 + 假 electron session + 计数 fs + 假 ACP 状态）')

/* ── 7.1 造一棵可控的假目录树 ───────────────────────────────────────────── */
const cRoot = join(work, 'cleanroot')
const cUd = join(cRoot, 'userData')
const cHome = join(cRoot, 'home')
const cTmp = join(cRoot, 'temp')
const cWt = join(cRoot, 'wtparent')
const cPart = join(cUd, 'Partitions', 'browser')
const cHot = join(cUd, 'hot-updates')

const mkp = (p) => mkdirSync(p, { recursive: true })
const wb = (p, n) => {
  mkp(dirname(p))
  writeFileSync(p, 'x'.repeat(n))
}
/** 把 mtime / atime 一起拨老：占用保护全靠 mtime，不能靠「创建顺序」碰运气 */
const OLD = new Date(Date.now() - 2 * 3600 * 1000)
const VERY_OLD = new Date(Date.now() - 3 * 24 * 3600 * 1000)
const ageTo = (p, when) => utimesSync(p, when, when)
const ageDeep = (p, when) => {
  const st = statSync(p)
  if (st.isDirectory()) {
    for (const n of readdirSync(p)) ageDeep(join(p, n), when)
    ageTo(p, when)
  } else {
    ageTo(p, when)
  }
}

/* Chromium 默认会话缓存（chromium 机制的目标目录：只许走 session API） */
wb(join(cUd, 'Cache', 'data_0'), 4096)
wb(join(cUd, 'Cache', 'data_1'), 2048)
wb(join(cUd, 'Code Cache', 'js', 'a'), 1024)
wb(join(cUd, 'GPUCache', 'g'), 512)
wb(join(cUd, 'Service Worker', 'CacheStorage', 'c'), 700)
/* fs 机制的 GPU / 字典缓存 */
wb(join(cUd, 'Shared Dictionary', 'dict'), 300)
wb(join(cUd, 'DawnCache', 'd1'), 400)
wb(join(cUd, 'DawnGraphiteCache', 'd2'), 410)
wb(join(cUd, 'DawnWebGPUCache', 'd3'), 420)
/* Chromium 站点数据：绝不能被清 */
wb(join(cUd, 'IndexedDB', 'idb'), 999)
wb(join(cUd, 'Local Storage', 'leveldb', 'x'), 888)
wb(join(cUd, 'Cookies'), 777)
wb(join(cUd, 'mir-state.json'), 1000)
/* 内嵌浏览器分区 */
wb(join(cPart, 'Cache', 'c0'), 8192)
wb(join(cPart, 'Cache', 'c1'), 8192)
wb(join(cPart, 'Code Cache', 'cc'), 4096)
wb(join(cPart, 'Service Worker', 'sw'), 2048)
wb(join(cPart, 'GPUCache', 'g'), 1024)
wb(join(cPart, 'Shared Dictionary', 'd'), 600)
wb(join(cPart, 'DawnCache', 'd'), 512)
wb(join(cPart, 'IndexedDB', 'idb'), 1234)
wb(join(cPart, 'Local Storage', 'ls'), 2345)
wb(join(cPart, 'Cookies'), 3456)
/* 状态写入残留：一个老（可删）一个新（60s 占用保护） */
wb(join(cUd, 'mir-state.json.tmp-old'), 500)
ageTo(join(cUd, 'mir-state.json.tmp-old'), OLD)
wb(join(cUd, 'mir-state.json.tmp-new'), 600)
/* 更新缓存：只删 MIR-*.zip(.blockmap)，updater.log 必须保留 */
wb(join(cUd, 'update-cache', 'MIR-0.3.125.zip'), 3000)
wb(join(cUd, 'update-cache', 'MIR-0.3.125.zip.blockmap'), 400)
wb(join(cUd, 'update-cache', 'updater.log'), 200)
ageDeep(join(cUd, 'update-cache'), OLD)
/* 热更新：active=0.3.124 / previous=0.3.121 必须保留，0.3.120 是更老的 */
wb(join(cHot, '0.3.120', 'main', 'index.js'), 1000)
wb(join(cHot, '0.3.121', 'main', 'index.js'), 2000)
wb(join(cHot, '0.3.124', 'main', 'index.js'), 3000)
wb(join(cHot, 'core-cache', 'core-0.3.122.tar'), 1500)
wb(join(cHot, 'core-cache', 'core-0.3.124.tar'), 1600)
wb(join(cHot, 'vendor-cache', 'vendor-0.3.117.tar'), 1700)
wb(join(cHot, 'vendor-cache', 'vendor-0.3.121.tar'), 1800)
// ⚠️ outRoot 故意写成**大小写不一致**的路径（macOS 卷大小写不敏感，真实 active.json 里就出现过
// `.../mir/hot-updates/0.3.124` 而 userData 是 `.../MIR/...`）。直接比整条字符串会把正在生效的
// 版本当成「更老的」删掉 —— 这条夹具就是那道回归闸。
writeFileSync(
  join(cHot, 'active.json'),
  JSON.stringify({
    version: '0.3.124',
    outRoot: join(cHot, '0.3.124').replace('/hot-updates/', '/HOT-UPDATES/'),
    previousVersion: '0.3.121',
    previousOutRoot: join(cHot, '0.3.121')
  })
)
writeFileSync(join(cHot, 'boot-state.json'), '{}')
/* 插件：本体 + 历史版本归档（每插件保留最新 1 份，孤儿全清） */
wb(join(cUd, 'plugins', 'mir-cloud-dev', 'plugin.json'), 100)
wb(join(cUd, 'plugins', 'mir-mail', 'plugin.json'), 100)
wb(join(cUd, 'plugins', '.versions', 'mir-cloud-dev', '0.1.0-1797000000000', 'plugin.json'), 111)
wb(join(cUd, 'plugins', '.versions', 'mir-cloud-dev', '0.1.0-1797000001000', 'plugin.json'), 222)
wb(join(cUd, 'plugins', '.versions', 'mir-mail', '0.1.0-1797000000000', 'plugin.json'), 333)
wb(join(cUd, 'plugins', '.versions', 'gone-plugin', '1.0.0-1797000000000', 'plugin.json'), 444)
/* 截图（confirm）：目录本身保留，只清子项 */
wb(join(cHome, '.mir', 'screenshots', 'shot1.png'), 5000)
wb(join(cHome, '.mir', 'screenshots', 'shot2.png'), 6000)
/* ingress 缓存：只删超过 24h 的；assistant-workspace 其它内容一个都不能动 */
wb(join(cHome, '.mir', 'assistant-workspace', '.ingress-cache', 'old.json'), 700)
wb(join(cHome, '.mir', 'assistant-workspace', '.ingress-cache', 'new.json'), 800)
wb(join(cHome, '.mir', 'assistant-workspace', 'keep-me.md'), 900)
ageTo(join(cHome, '.mir', 'assistant-workspace', '.ingress-cache', 'old.json'), VERY_OLD)
/* 安装 / 解压残留：只删 1 小时前的 */
wb(join(cTmp, 'mir-plugin-git-100', 'repo', 'f'), 1200)
ageDeep(join(cTmp, 'mir-plugin-git-100'), OLD)
wb(join(cTmp, 'mir-market-git-101', 'repo', 'f'), 1300)
wb(join(cTmp, 'mir-update-0.3.125', 'MIR.zip'), 1400)
ageDeep(join(cTmp, 'mir-update-0.3.125'), OLD)
wb(join(cTmp, 'unrelated-tmp', 'f'), 1500)
ageDeep(join(cTmp, 'unrelated-tmp'), OLD)
/* worktree：失效 / 活跃 cwd 命中 / git 注册中 / 前缀不符 */
wb(join(cWt, 'mir-wt-stale', 'README.md'), 2000)
wb(join(cWt, 'mir-wt-inuse', 'README.md'), 2100)
wb(join(cWt, 'mir-wt-registered', 'README.md'), 2200)
wb(join(cWt, 'unrelated-dir', 'f'), 2300)
const mainGitDir = join(cRoot, 'mainrepo', '.git', 'worktrees', 'mir-wt-registered')
mkp(mainGitDir)
writeFileSync(join(mainGitDir, 'gitdir'), `${join(cWt, 'mir-wt-registered', '.git')}\n`)
writeFileSync(join(cWt, 'mir-wt-registered', '.git'), `gitdir: ${mainGitDir}\n`)

/* ── 7.2 桩：假 electron session / 计数 fs / ACP 状态 / updater ─────────── */
globalThis.__MIR_CLEAN_STUB = {
  roots: { userData: cUd, home: cHome, worktreeParent: cWt, temp: cTmp },
  acpCwds: [join(cWt, 'mir-wt-inuse')],
  terminalCwds: [],
  updaterBusy: false,
  sessionCalls: [],
  fromPartitionCalls: [],
  rmCalls: [],
  rmDelayMs: 0,
  // 读盘失败注入表：{ 绝对路径: 'EMFILE' } 或 { 绝对路径: { readdir: 'EMFILE' } }
  failOn: {}
}
const CSTUB = globalThis.__MIR_CLEAN_STUB
const CROOTS = CSTUB.roots

writeFileSync(
  join(work, 'fs-clean-stub.cjs'),
  `const real = require('node:fs')
   const G = (globalThis.__MIR_CLEAN_STUB = globalThis.__MIR_CLEAN_STUB || {})
   G.rmCalls = G.rmCalls || []
   G.rmDelayMs = G.rmDelayMs || 0
   G.failOn = G.failOn || {}
   /**
    * 注入「读盘失败」（EMFILE / EACCES …）：
    * G.failOn[绝对路径] = 'EMFILE'（对该路径的 lstat/readdir/readFile 全部失败）
    *                    = { readdir: 'EMFILE' }（只让指定操作失败）
    */
   function errFor (prop, p) {
     const spec = (G.failOn || {})[String(p)]
     if (!spec) return null
     if (typeof spec === 'string') return spec
     return spec[prop] || null
   }
   function failError (code, prop, p) {
     const err = new Error(code + ': injected ' + prop + ' failure, ' + p)
     err.code = code
     return err
   }
   const guarded = new Set(['lstat', 'readdir', 'readFile'])
   const promises = new Proxy(real.promises, {
     get (target, prop) {
       const fn = target[prop]
       if (typeof fn !== 'function') return fn
       if (prop === 'rm') {
         return async (p, opts) => {
           G.rmCalls.push(String(p))
           if (G.rmDelayMs > 0) await new Promise((r) => setTimeout(r, G.rmDelayMs))
           return fn.call(target, p, opts)
         }
       }
       if (guarded.has(String(prop))) {
         return async (p, ...rest) => {
           const code = errFor(String(prop), p)
           if (code) throw failError(code, String(prop), p)
           return fn.call(target, p, ...rest)
         }
       }
       return fn.bind(target)
     }
   })
   module.exports = { promises, constants: real.constants }
  `
)
writeFileSync(
  join(work, 'electron-clean-stub.cjs'),
  `const fs = require('node:fs')
   const path = require('node:path')
   const G = (globalThis.__MIR_CLEAN_STUB = globalThis.__MIR_CLEAN_STUB || {})
   G.sessionCalls = G.sessionCalls || []
   G.fromPartitionCalls = G.fromPartitionCalls || []
   const UD = ${JSON.stringify(cUd)}
   const PART = path.join(UD, 'Partitions', 'browser')
   /** 模拟 Chromium：session API 会真的把对应缓存目录清空 */
   function clearDir (dir) {
     let names = []
     try { names = fs.readdirSync(dir) } catch { return }
     for (const n of names) {
       try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }) } catch {}
     }
   }
   function makeSession (scope) {
     const base = scope === 'browser' ? PART : UD
     return {
       async clearCache () {
         G.sessionCalls.push({ scope, op: 'clearCache' })
         clearDir(path.join(base, 'Cache'))
       },
       async clearCodeCaches (opts) {
         G.sessionCalls.push({ scope, op: 'clearCodeCaches', opts })
         clearDir(path.join(base, 'Code Cache'))
       },
       async clearStorageData (opts) {
         const storages = (opts && opts.storages) || null
         G.sessionCalls.push({ scope, op: 'clearStorageData', storages })
         for (const s of storages || []) {
           if (s === 'shadercache') clearDir(path.join(base, 'GPUCache'))
           if (s === 'cachestorage' || s === 'serviceworkers') clearDir(path.join(base, 'Service Worker'))
         }
       }
     }
   }
   const defaultSession = makeSession('default')
   module.exports = {
     app: {
       getPath: (name) => {
         const r = G.roots || {}
         if (name === 'userData') return r.userData
         if (name === 'home') return r.home
         if (name === 'temp') return r.temp || ''
         throw new Error('unexpected getPath: ' + name)
       }
     },
     session: {
       defaultSession,
       fromPartition: (p) => { G.fromPartitionCalls.push(p); return makeSession('browser') }
     }
   }
  `
)
writeFileSync(
  join(work, 'clean-acp-stub.cjs'),
  `module.exports = { getState: () => ({ sessions: (globalThis.__MIR_CLEAN_STUB.acpCwds || []).map((cwd) => ({ cwd })) }) }`
)
writeFileSync(
  join(work, 'clean-updater-stub.cjs'),
  `module.exports = { getUpdaterInfo: () => ({ busy: Boolean(globalThis.__MIR_CLEAN_STUB.updaterBusy) }) }`
)
writeFileSync(
  join(work, 'clean-monitor-stub.cjs'),
  `module.exports = { getTabLabelWorkingDirs: () => (globalThis.__MIR_CLEAN_STUB.terminalCwds || []) }`
)
writeFileSync(
  join(work, 'clean-browser-downloads-stub.cjs'),
  `module.exports = { BROWSER_PARTITION: 'persist:browser' }`
)

const fsCleanStubPath = join(work, 'fs-clean-stub.cjs')
const electronCleanStubPath = join(work, 'electron-clean-stub.cjs')
const cleaner = await bundle('src/main/resources/cleaner.ts', join(work, 'cleaner.cjs'), {
  name: 'mir-cleaner-stub',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      // 桩文件自己 require 的 node:fs / node:path 必须 external，否则会被再次 alias 回桩（无限递归，
      // 且 electron 桩会拿到只有 promises 的 fs-clean-stub，readdirSync/rmSync 直接 undefined）。
      if (args.importer === fsCleanStubPath || args.importer === electronCleanStubPath) {
        return { path: args.path, external: true }
      }
      const p = args.path
      if (p === 'electron') return { path: join(work, 'electron-clean-stub.cjs') }
      if (p === 'node:fs' || p === 'fs') return { path: fsCleanStubPath }
      if (p === './monitor') return { path: join(work, 'clean-monitor-stub.cjs') }
      if (/acp[\\/]sessionManager$/.test(p)) return { path: join(work, 'clean-acp-stub.cjs') }
      if (/(^|[\\/])updater$/.test(p)) return { path: join(work, 'clean-updater-stub.cjs') }
      if (/browserDownloads$/.test(p)) return { path: join(work, 'clean-browser-downloads-stub.cjs') }
      return null
    })
  }
})

/* ── 7.3 可清理项扫描（= dry run） ──────────────────────────────────────── */
cleaner.__resetCleanerForTest()
const targetRes = await cleaner.scanCleanTargets({ roots: CROOTS })
const tmap = Object.fromEntries(targetRes.targets.map((t) => [t.id, t]))

eq('S2: 可清理项精确 21 条（17 安全 + 4 谨慎）', targetRes.targets.length, 21)
eq(
  'S2: 安全 / 谨慎分档',
  [targetRes.targets.filter((t) => t.tier === 'safe').length, targetRes.targets.filter((t) => t.tier === 'confirm').length],
  [17, 4]
)
check(
  'S2: 每项都带 i18n noteKey（settingsV2.resources.storage.clean.note.<id>）',
  targetRes.targets.every((t) => t.noteKey === `settingsV2.resources.storage.clean.note.${t.id}`)
)
check(
  'S2: 可清理 id 无重复',
  new Set(targetRes.targets.map((t) => t.id)).size === targetRes.targets.length
)
eq(
  'S2: 谨慎项 id 全集',
  targetRes.targets.filter((t) => t.tier === 'confirm').map((t) => t.id).sort(),
  ['hotOldVersions', 'pluginOldVersions', 'screenshots', 'staleWorktrees']
)
eq(
  'S2: Chromium 类 mechanism=chromium（只走 session API）',
  [
    tmap.httpCache.mechanism,
    tmap.codeCache.mechanism,
    tmap.gpuCache.mechanism,
    tmap.serviceWorker.mechanism,
    tmap.webviewHttpCache.mechanism,
    tmap.webviewCodeCache.mechanism,
    tmap.webviewServiceWorker.mechanism,
    tmap.webviewGpuCache.mechanism
  ],
  Array(8).fill('chromium')
)
eq(
  'S2: Electron 44 没有 shareddictionary storage → 共享字典 / Dawn 走 fs',
  [tmap.sharedDictionary.mechanism, tmap.webviewSharedDictionary.mechanism, tmap.dawnCache.mechanism],
  ['fs', 'fs', 'fs']
)
eq('S2: httpCache estBytes', tmap.httpCache.estBytes, 4096 + 2048)
eq('S2: webviewHttpCache estBytes', tmap.webviewHttpCache.estBytes, 8192 * 2)
eq('S2: mirStateTmp 只算 60s 前的（正在写的那份不计）', tmap.mirStateTmp.estBytes, 500)
eq('S2: updateCache 只算 MIR-*.zip/.blockmap（不含 updater.log）', tmap.updateCache.estBytes, 3400)
eq('S2: hotCoreVendorCache 每组保留最新 1 个 → 只算旧的', tmap.hotCoreVendorCache.estBytes, 1500 + 1700)
eq('S2: installTmp 只算 1 小时前的', tmap.installTmp.estBytes, 1200 + 1400)
eq('S2: ingressCacheExpired 只算超过 24h 的', tmap.ingressCacheExpired.estBytes, 700)
eq('S2: pluginOldVersions = 旧归档 + 孤儿归档', tmap.pluginOldVersions.estBytes, 111 + 444)
eq('S2: hotOldVersions 只算 active/previous 之外的更老版本', tmap.hotOldVersions.estBytes, 1000)
eq('S2: staleWorktrees 只算失效且无活跃 cwd 命中的', tmap.staleWorktrees.estBytes, 2000)
eq('S2: screenshots estBytes', tmap.screenshots.estBytes, 11000)

const csum = shared.summarizeCacheCleanTargets(targetRes.targets)
eq(
  'S2: 汇总 safeBytes = 安全项之和',
  csum.safeBytes,
  targetRes.targets.filter((t) => t.tier === 'safe').reduce((n, t) => n + t.estBytes, 0)
)
check('S2: 汇总不为空（页面才会显示「清理 N 项」）', csum.empty === false)
eq('S2: 空表汇总为空态', shared.summarizeCacheCleanTargets([]).empty, true)
eq(
  'S2: 按等级拆分纯函数',
  shared.splitCacheCleanTargets(targetRes.targets).safe.map((t) => t.id).length,
  17
)

/* ── 7.4 白名单 / 路径穿越：整单拒绝，一个文件都不动 ────────────────────── */
console.log('\n[S2] 白名单校验 / 路径穿越')
const badTraversal = await cleaner.cleanCache(['screenshots', '../../etc/passwd'], { roots: CROOTS })
check('S2: 含路径穿越的 id → 整单拒绝', badTraversal.ok === false && /rejected/.test(String(badTraversal.error)), JSON.stringify(badTraversal))
check('S2: 整单拒绝时截图一个都没被删', existsSync(join(cHome, '.mir', 'screenshots', 'shot1.png')))
eq('S2: 整单拒绝时 freedBytes = 0', badTraversal.freedBytes, 0)
const badUnknown = await cleaner.cleanCache(['not-a-target'], { roots: CROOTS })
check('S2: 未知 id 拒绝', badUnknown.ok === false && /rejected/.test(String(badUnknown.error)))
const badSlash = await cleaner.cleanCache(['plugins/.versions'], { roots: CROOTS })
check('S2: 带 / 的伪 id 拒绝', badSlash.ok === false && /rejected/.test(String(badSlash.error)))
const badEmpty = await cleaner.cleanCache([], { roots: CROOTS })
check('S2: 空 id 列表拒绝', badEmpty.ok === false && /empty/.test(String(badEmpty.error)))
const badType = await cleaner.cleanCache('screenshots', { roots: CROOTS })
check('S2: 非数组入参拒绝', badType.ok === false)
const badNum = await cleaner.cleanCache([123], { roots: CROOTS })
check('S2: 非字符串 id 拒绝', badNum.ok === false && /rejected/.test(String(badNum.error)))

/* ── 7.4b 超长入参：长度 > 64 整单拒绝（绝不允许 slice 静默丢尾） ──────── */
// 回归背景：以前是 `input.slice(0, 64)` —— 70 项入参 → ids=['a'] / rejected=[]，
// 第 65 项之后的 id 被默默丢掉，与「非法输入整单拒绝、不做部分执行」的承诺相矛盾。
eq(
  'S2: normalizeCleanIds 恰好 64 项（合法 id）照常通过',
  [
    shared.normalizeCleanIds(Array(64).fill('screenshots'), ['screenshots']).ids,
    shared.normalizeCleanIds(Array(64).fill('screenshots'), ['screenshots']).rejected
  ],
  [['screenshots'], []]
)
const over65 = shared.normalizeCleanIds(Array(65).fill('screenshots'), ['screenshots'])
eq(
  'S2: normalizeCleanIds 65 项 → 整单拒绝（ids 为空 + rejected 非空）',
  [over65.ids, over65.rejected.length > 0],
  [[], true]
)
const mixed70 = shared.normalizeCleanIds(
  ['screenshots', ...Array.from({ length: 69 }, (_, i) => `bogus-${i}`)],
  ['screenshots']
)
eq(
  'S2: normalizeCleanIds 70 项（含合法 id）→ 不部分执行，ids 也必须是空',
  [mixed70.ids, mixed70.rejected.length > 0],
  [[], true]
)
const tooManyIds = await cleaner.cleanCache(Array(65).fill('screenshots'), { roots: CROOTS })
check(
  'S2: cleanCache 入参 65 项 → 整单拒绝（ok=false + rejected）',
  tooManyIds.ok === false && /rejected/.test(String(tooManyIds.error)),
  JSON.stringify(tooManyIds)
)
check(
  'S2: 超长入参整单拒绝时截图一个都没被删（不部分执行）',
  existsSync(join(cHome, '.mir', 'screenshots', 'shot1.png')) &&
    existsSync(join(cHome, '.mir', 'screenshots', 'shot2.png'))
)
eq('S2: 超长入参拒绝时 freedBytes = 0', tooManyIds.freedBytes, 0)

/* ── 7.5 Chromium 默认会话：只调 session API，绝不 rm ───────────────────── */
console.log('\n[S2] chromium 类：只调 session API')
CSTUB.sessionCalls = []
CSTUB.rmCalls = []
const rDefault = await cleaner.cleanCache(['httpCache', 'codeCache', 'gpuCache', 'serviceWorker'], { roots: CROOTS })
eq(
  'S2: 默认会话 4 项各调 1 次 session API',
  CSTUB.sessionCalls.map((c) => c.op),
  ['clearCache', 'clearCodeCaches', 'clearStorageData', 'clearStorageData']
)
check('S2: 默认会话的调用都落在 defaultSession', CSTUB.sessionCalls.every((c) => c.scope === 'default'))
eq('S2: chromium 类一次 fs.rm 都没调', CSTUB.rmCalls, [])
eq('S2: 释放量 = 清理前后体积差', rDefault.freedBytes, 6144 + 1024 + 512 + 700)
check('S2: 缓存目录已被 session API 清空', !existsSync(join(cUd, 'Cache', 'data_0')))
eq(
  'S2: 默认会话没碰任何站点数据',
  [
    existsSync(join(cUd, 'IndexedDB', 'idb')),
    existsSync(join(cUd, 'Local Storage', 'leveldb', 'x')),
    existsSync(join(cUd, 'Cookies')),
    existsSync(join(cUd, 'mir-state.json'))
  ],
  [true, true, true, true]
)

/* ── 7.6 storages 白名单：绝不传 cookies / localstorage / indexdb / filesystem ── */
const allStorages = CSTUB.sessionCalls.flatMap((c) => c.storages || [])
check(
  'S2: storages 参数不含 cookies/localstorage/indexdb/filesystem',
  !allStorages.some((s) => ['cookies', 'localstorage', 'indexdb', 'indexeddb', 'filesystem', 'websql'].includes(s)),
  JSON.stringify(allStorages)
)
eq(
  'S2: storages 白名单全集',
  [...new Set(allStorages)].sort(),
  ['cachestorage', 'serviceworkers', 'shadercache']
)
eq(
  'S2: cleaner 暴露的 storages 白名单与实测一致',
  Object.values(cleaner.__CLEAR_STORAGES_FOR_TEST).flat().sort(),
  ['cachestorage', 'serviceworkers', 'shadercache']
)

/* ── 7.7 内嵌浏览器分区（persist:browser） ──────────────────────────────── */
CSTUB.sessionCalls = []
CSTUB.fromPartitionCalls = []
const rPart = await cleaner.cleanCache(['webviewHttpCache', 'webviewServiceWorker', 'webviewGpuCache'], { roots: CROOTS })
check(
  'S2: 内嵌浏览器走 session.fromPartition(persist:browser)',
  CSTUB.sessionCalls.every((c) => c.scope === 'browser') &&
    CSTUB.fromPartitionCalls.includes('persist:browser'),
  JSON.stringify(CSTUB.fromPartitionCalls)
)
eq('S2: 分区释放量 = 清理前后体积差', rPart.freedBytes, 16384 + 2048 + 1024)
eq(
  'S2: 分区站点数据完好',
  [
    existsSync(join(cPart, 'IndexedDB', 'idb')),
    existsSync(join(cPart, 'Local Storage', 'ls')),
    existsSync(join(cPart, 'Cookies'))
  ],
  [true, true, true]
)
eq('S2: 分区 chromium 类仍然没有 fs.rm', CSTUB.rmCalls, [])

/* ── 7.8 fs 类占用保护 ──────────────────────────────────────────────────── */
console.log('\n[S2] fs 类占用保护（mtime / 下载中 / 保留最新 / 保留回滚链）')
const rFs = await cleaner.cleanCache(
  ['mirStateTmp', 'updateCache', 'hotCoreVendorCache', 'installTmp', 'ingressCacheExpired'],
  { roots: CROOTS }
)
eq(
  'S2: mirStateTmp 跳过最近写入的那份',
  [existsSync(join(cUd, 'mir-state.json.tmp-old')), existsSync(join(cUd, 'mir-state.json.tmp-new'))],
  [false, true]
)
check('S2: mir-state.json 本体从未被碰', existsSync(join(cUd, 'mir-state.json')))
eq(
  'S2: update-cache 只删 zip / blockmap，updater.log 保留',
  [
    existsSync(join(cUd, 'update-cache', 'MIR-0.3.125.zip')),
    existsSync(join(cUd, 'update-cache', 'MIR-0.3.125.zip.blockmap')),
    existsSync(join(cUd, 'update-cache', 'updater.log'))
  ],
  [false, false, true]
)
eq(
  'S2: 热更新 core/vendor 每组保留最新 1 个',
  [
    existsSync(join(cHot, 'core-cache', 'core-0.3.122.tar')),
    existsSync(join(cHot, 'core-cache', 'core-0.3.124.tar')),
    existsSync(join(cHot, 'vendor-cache', 'vendor-0.3.117.tar')),
    existsSync(join(cHot, 'vendor-cache', 'vendor-0.3.121.tar'))
  ],
  [false, true, false, true]
)
eq(
  'S2: installTmp 只删 1 小时前的（新目录与非 mir 前缀目录不动）',
  [
    existsSync(join(cTmp, 'mir-plugin-git-100')),
    existsSync(join(cTmp, 'mir-market-git-101')),
    existsSync(join(cTmp, 'mir-update-0.3.125')),
    existsSync(join(cTmp, 'unrelated-tmp'))
  ],
  [false, true, false, true]
)
eq(
  'S2: ingress 只删过期的 .json（新文件与 assistant-workspace 其它内容不动）',
  [
    existsSync(join(cHome, '.mir', 'assistant-workspace', '.ingress-cache', 'old.json')),
    existsSync(join(cHome, '.mir', 'assistant-workspace', '.ingress-cache', 'new.json')),
    existsSync(join(cHome, '.mir', 'assistant-workspace', 'keep-me.md'))
  ],
  [false, true, true]
)
eq('S2: 这一轮 freedBytes = 各项删除字节之和', rFs.freedBytes, 500 + 3400 + 3200 + 2600 + 700)
check(
  'S2: 被保护跳过时留下 reasonKey',
  rFs.skipped.some((s) => s.id === 'mirStateTmp' && s.reasonKey === 'recent-write') &&
    rFs.skipped.some((s) => s.id === 'installTmp' && s.reasonKey === 'not-expired')
)

/* ── 7.9 updater 正在下载 → 整项跳过 ────────────────────────────────────── */
wb(join(cUd, 'update-cache', 'MIR-0.3.126.zip'), 1000)
ageTo(join(cUd, 'update-cache', 'MIR-0.3.126.zip'), OLD)
CSTUB.updaterBusy = true
const rBusyDl = await cleaner.cleanCache(['updateCache'], { roots: CROOTS })
CSTUB.updaterBusy = false
check(
  'S2: 更新下载中 → 整项 blocked（download-in-progress）',
  rBusyDl.skipped.some((s) => s.id === 'updateCache' && s.reasonKey === 'download-in-progress'),
  JSON.stringify(rBusyDl.skipped)
)
eq('S2: blocked 时 freedBytes = 0', rBusyDl.freedBytes, 0)
check('S2: blocked 时正在下载的包没被删', existsSync(join(cUd, 'update-cache', 'MIR-0.3.126.zip')))
const rBusyScan = await cleaner.scanCleanTargets({ roots: CROOTS })
CSTUB.updaterBusy = true
const rBlockedTarget = await cleaner.scanCleanTargets({ roots: CROOTS })
CSTUB.updaterBusy = false
check(
  'S2: 下载中时 scanCleanTargets 把该项标 blocked',
  rBlockedTarget.targets.find((t) => t.id === 'updateCache')?.blocked === true,
  JSON.stringify(rBlockedTarget.targets.find((t) => t.id === 'updateCache'))
)
check('S2: 不忙时 scanCleanTargets 不标 blocked', rBusyScan.targets.every((t) => !t.blocked))

/* ── 7.10 谨慎项：截图 / 插件历史版本 / 热更新历史 / 失效 worktree ──────── */
console.log('\n[S2] 谨慎项：保留最新 1 份 / 回滚链 / 活跃 cwd')
const rShot = await cleaner.cleanCache(['screenshots'], { roots: CROOTS })
eq('S2: screenshots 释放 11000', rShot.freedBytes, 11000)
eq(
  'S2: screenshots 目录本身保留但已清空',
  [existsSync(join(cHome, '.mir', 'screenshots')), readdirSync(join(cHome, '.mir', 'screenshots')).length],
  [true, 0]
)

const rPlug = await cleaner.cleanCache(['pluginOldVersions'], { roots: CROOTS })
check(
  'S2: 插件当前在用版本（plugins/<id> 本体）一个字节都没动',
  existsSync(join(cUd, 'plugins', 'mir-cloud-dev', 'plugin.json')) &&
    existsSync(join(cUd, 'plugins', 'mir-mail', 'plugin.json'))
)
eq(
  'S2: 每插件保留最新 1 份（旧的删、新的留）',
  [
    existsSync(join(cUd, 'plugins', '.versions', 'mir-cloud-dev', '0.1.0-1797000000000')),
    existsSync(join(cUd, 'plugins', '.versions', 'mir-cloud-dev', '0.1.0-1797000001000')),
    existsSync(join(cUd, 'plugins', '.versions', 'mir-mail', '0.1.0-1797000000000'))
  ],
  [false, true, true]
)
eq(
  'S2: 已卸载插件的孤儿归档被清掉',
  existsSync(join(cUd, 'plugins', '.versions', 'gone-plugin', '1.0.0-1797000000000')),
  false
)
eq('S2: pluginOldVersions freedBytes = 旧归档 111 + 孤儿 444', rPlug.freedBytes, 111 + 444)

const rHotOld = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
eq(
  'S2: 热更新 active + previous 两版都在（回滚链不破）',
  [existsSync(join(cHot, '0.3.124')), existsSync(join(cHot, '0.3.121'))],
  [true, true]
)
check('S2: 更老的热更新版本被删', !existsSync(join(cHot, '0.3.120')))
check(
  'S2: active.json / boot-state.json 保留',
  existsSync(join(cHot, 'active.json')) && existsSync(join(cHot, 'boot-state.json'))
)
check(
  'S2: core-cache / vendor-cache 不被 hotOldVersions 碰',
  existsSync(join(cHot, 'core-cache', 'core-0.3.124.tar')) &&
    existsSync(join(cHot, 'vendor-cache', 'vendor-0.3.121.tar'))
)
eq('S2: hotOldVersions freedBytes = 1000', rHotOld.freedBytes, 1000)

const rWt = await cleaner.cleanCache(['staleWorktrees'], { roots: CROOTS })
eq('S2: 失效且无活跃 cwd 的 worktree 被删', existsSync(join(cWt, 'mir-wt-stale')), false)
eq('S2: 活跃 ACP 会话 cwd 命中的 worktree 保留', existsSync(join(cWt, 'mir-wt-inuse')), true)
eq('S2: 仍被 git 注册的 worktree 保留', existsSync(join(cWt, 'mir-wt-registered')), true)
eq('S2: 非 mir-wt 前缀的目录不碰', existsSync(join(cWt, 'unrelated-dir')), true)
check(
  'S2: worktree 跳过原因带 worktree-in-use / worktree-registered',
  ['worktree-in-use', 'worktree-registered'].every((r) => rWt.skipped.some((s) => s.reasonKey === r)),
  JSON.stringify(rWt.skipped)
)

/* ── 7.11 freedBytes 统计自洽 + 清理后重扫归零 ─────────────────────────── */
console.log('\n[S2] freedBytes 统计 / 清理后重扫 / 并发 busy')
const rCombo = await cleaner.cleanCache(['dawnCache', 'webviewDawnCache', 'webviewSharedDictionary'], { roots: CROOTS })
eq(
  'S2: freedBytes = items[].freedBytes 之和',
  rCombo.items.reduce((n, item) => n + item.freedBytes, 0),
  rCombo.freedBytes
)
eq(
  'S2: Dawn / 共享字典（fs 类）按删除字节统计',
  rCombo.freedBytes,
  400 + 410 + 420 + 512 + 600
)
eq(
  'S2: 还没清过的项仍在（重扫拿的是实时数字，不是旧的估算值）',
  (await cleaner.scanCleanTargets({ roots: CROOTS })).targets.filter((t) => t.estBytes > 0).map((t) => t.id).sort(),
  ['sharedDictionary', 'updateCache', 'webviewCodeCache']
)
await cleaner.cleanCache(['sharedDictionary', 'webviewCodeCache', 'updateCache'], { roots: CROOTS })
const afterAll = await cleaner.scanCleanTargets({ roots: CROOTS })
eq(
  'S2: 全部清完后重扫全为 0',
  afterAll.targets.filter((t) => t.estBytes > 0).map((t) => t.id),
  []
)
eq('S2: 全清完后汇总进入「无缓存可清理」空态', shared.summarizeCacheCleanTargets(afterAll.targets).empty, true)

/* ── 7.12 并发 busy ─────────────────────────────────────────────────────── */
wb(join(cHome, '.mir', 'screenshots', 'late1.png'), 100)
wb(join(cHome, '.mir', 'screenshots', 'late2.png'), 100)
CSTUB.rmDelayMs = 30
const pFirst = cleaner.cleanCache(['screenshots'], { roots: CROOTS })
const pSecond = await cleaner.cleanCache(['staleWorktrees'], { roots: CROOTS })
CSTUB.rmDelayMs = 0
check('S2: 并发第二次调用返回 busy', pSecond.busy === true && pSecond.ok === false, JSON.stringify(pSecond))
eq('S2: busy 时不改任何文件（freedBytes 0）', pSecond.freedBytes, 0)
const firstRes = await pFirst
check('S2: 第一次清理正常完成', firstRes.ok === true && firstRes.freedBytes === 200)
check('S2: busy 之后标志复位（下次还能清）', (await cleaner.cleanCache(['ingressCacheExpired'], { roots: CROOTS })).ok === true)

/* ── 7.12b 「读盘失败」≠「不存在」：hot / plugin 两个版本策略必须 blocked 且不删任何东西 ── */
console.log('\n[S2] 读盘失败 → blocked（不把 active/previous 版本或插件归档当孤儿删掉）')
const activeJsonPath = join(cHot, 'active.json')
const activeJsonBackup = readFileSync(activeJsonPath, 'utf8')
// 可观测的「本来会被试删的对象」：一个更老的热更版本目录
wb(join(cHot, '0.3.118', 'main', 'index.js'), 900)
const hotDirsIntact = () =>
  [existsSync(join(cHot, '0.3.124')), existsSync(join(cHot, '0.3.121')), existsSync(join(cHot, '0.3.118'))]

// (1) active.json 的 lstat 失败（EMFILE）：以前当成「没有 active.json」→ keep 空 → 连 active 都删
CSTUB.failOn = { [activeJsonPath]: 'EMFILE' }
const rHotFailStat = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
check(
  'S2: hot-versions 的 active.json 读盘失败 → 整项 blocked（hot-scan-failed）',
  rHotFailStat.skipped.some((s) => s.id === 'hotOldVersions' && s.reasonKey === 'hot-scan-failed'),
  JSON.stringify(rHotFailStat.skipped)
)
eq('S2: hot-versions 读盘失败时 active / previous / 更老版本一个都没删', hotDirsIntact(), [true, true, true])
eq('S2: hot-versions blocked 时 freedBytes = 0', rHotFailStat.freedBytes, 0)
check(
  'S2: blocked 项在 items 里也带 skippedCount',
  rHotFailStat.items.every((i) => i.skippedCount >= 1 && i.removedCount === 0),
  JSON.stringify(rHotFailStat.items)
)

// (2) hot-updates 目录 readdir 失败
CSTUB.failOn = { [cHot]: 'EMFILE' }
const rHotFailDir = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
check(
  'S2: hot-versions 的目录 readdir 失败 → 整项 blocked（hot-scan-failed）',
  rHotFailDir.skipped.some((s) => s.id === 'hotOldVersions' && s.reasonKey === 'hot-scan-failed'),
  JSON.stringify(rHotFailDir.skipped)
)
eq('S2: hot-versions 目录读失败时一个都没删', hotDirsIntact(), [true, true, true])
eq('S2: hot-versions 目录读失败时 freedBytes = 0', rHotFailDir.freedBytes, 0)

// (3) active.json 存在但 readFile 失败（EACCES）→ 沿用 hot-active-unreadable
CSTUB.failOn = { [activeJsonPath]: { readFile: 'EACCES' } }
const rHotReadFileFail = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
check(
  'S2: active.json readFile 失败 → 整项 blocked（hot-active-unreadable）',
  rHotReadFileFail.skipped.some((s) => s.id === 'hotOldVersions' && s.reasonKey === 'hot-active-unreadable'),
  JSON.stringify(rHotReadFileFail.skipped)
)
eq('S2: readFile 失败时一个都没删', hotDirsIntact(), [true, true, true])

// (4) 扫描侧也要标 blocked（UI 才显示「暂时不可清理」而不是「可清 N KB」）
const failScan = await cleaner.scanCleanTargets({ roots: CROOTS })
const failTarget = failScan.targets.find((t) => t.id === 'hotOldVersions')
check(
  'S2: 读盘失败时 scanCleanTargets 标 blocked + blockedReasonKey，且 estBytes = 0',
  failTarget?.blocked === true &&
    failTarget.blockedReasonKey === 'hot-active-unreadable' &&
    failTarget.estBytes === 0,
  JSON.stringify(failTarget)
)

// (5) 读盘恢复后照常清理（blocked 不粘住）
CSTUB.failOn = {}
const rHotRecovered = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
eq('S2: 读盘恢复后 0.3.118 正常被清掉', existsSync(join(cHot, '0.3.118')), false)
eq(
  'S2: 读盘恢复后 active / previous 仍完好',
  [existsSync(join(cHot, '0.3.124')), existsSync(join(cHot, '0.3.121'))],
  [true, true]
)
eq('S2: 读盘恢复后 freedBytes = 900', rHotRecovered.freedBytes, 900)

// (6) 反向：「真的不存在」不能被当成读盘失败（否则 hotOldVersions 永远清不动）
renameSync(activeJsonPath, `${activeJsonPath}.bak`)
const absentScan = await cleaner.scanCleanTargets({ roots: CROOTS })
renameSync(`${activeJsonPath}.bak`, activeJsonPath)
const absentTarget = absentScan.targets.find((t) => t.id === 'hotOldVersions')
check(
  'S2: active.json 真的不存在 → 不 blocked（与读盘失败区分开）',
  absentTarget !== undefined &&
    absentTarget.blocked !== true &&
    absentTarget.blockedReasonKey === undefined,
  JSON.stringify(absentTarget)
)
eq(
  'S2: active.json 不存在时版本目录都算可清（keep 空集，2 项 5000 字节）',
  [absentTarget?.itemCount, absentTarget?.estBytes],
  [2, 3000 + 2000]
)
check(
  'S2: dry run 之后文件一个都没动',
  existsSync(join(cHot, '0.3.124')) && existsSync(join(cHot, '0.3.121')) && existsSync(activeJsonPath)
)

/* ── 7.12c outRoot 解析不出目录名 → blocked（不得退化成「无保护」） ──────── */
wb(join(cHot, '0.3.117', 'main', 'index.js'), 700)
writeFileSync(
  activeJsonPath,
  JSON.stringify({
    version: '0.3.124',
    // 多了一层：父目录是 hot-updates/0.3.124，不是 hot-updates → 解析不出目录名
    outRoot: join(cHot, '0.3.124', 'main'),
    previousVersion: '0.3.121',
    previousOutRoot: join(cHot, '0.3.121')
  })
)
const rHotUnresolved = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
check(
  'S2: outRoot 解析不出目录名 → 整项 blocked（hot-outroot-unresolved）',
  rHotUnresolved.skipped.some(
    (s) => s.id === 'hotOldVersions' && s.reasonKey === 'hot-outroot-unresolved'
  ),
  JSON.stringify(rHotUnresolved.skipped)
)
eq(
  'S2: outRoot 解析不出目录名时所有版本目录（含 active）一个都没删',
  [
    existsSync(join(cHot, '0.3.124')),
    existsSync(join(cHot, '0.3.121')),
    existsSync(join(cHot, '0.3.117'))
  ],
  [true, true, true]
)
eq('S2: outRoot 解析不出目录名时 freedBytes = 0', rHotUnresolved.freedBytes, 0)

// previousOutRoot 解析不出（写成了相对路径）→ 同样 blocked
writeFileSync(
  activeJsonPath,
  JSON.stringify({
    version: '0.3.124',
    outRoot: join(cHot, '0.3.124'),
    previousVersion: '0.3.121',
    previousOutRoot: 'hot-updates/0.3.121'
  })
)
const prevUnresolvedScan = await cleaner.scanCleanTargets({ roots: CROOTS })
const prevUnresolvedTarget = prevUnresolvedScan.targets.find((t) => t.id === 'hotOldVersions')
check(
  'S2: previousOutRoot 解析不出目录名 → 同样 blocked',
  prevUnresolvedTarget?.blocked === true &&
    prevUnresolvedTarget.blockedReasonKey === 'hot-outroot-unresolved',
  JSON.stringify(prevUnresolvedTarget)
)

// outRoot 整个缺失（active.json 里没这个字段）→ 也算解析不出，不得当成「无保护」
writeFileSync(activeJsonPath, JSON.stringify({ version: '0.3.124' }))
const missingOutRootScan = await cleaner.scanCleanTargets({ roots: CROOTS })
const missingOutRootTarget = missingOutRootScan.targets.find((t) => t.id === 'hotOldVersions')
check(
  'S2: active.json 缺 outRoot 字段 → blocked（不退化成无保护）',
  missingOutRootTarget?.blocked === true &&
    missingOutRootTarget.blockedReasonKey === 'hot-outroot-unresolved',
  JSON.stringify(missingOutRootTarget)
)

// 还原真实 active.json → 0.3.117 能被正常清掉（证明 blocked 解除、不影响正常路径）
writeFileSync(activeJsonPath, activeJsonBackup)
const rHotFinal = await cleaner.cleanCache(['hotOldVersions'], { roots: CROOTS })
eq(
  'S2: 还原 active.json 后 0.3.117 正常被清掉（回滚链仍在）',
  [existsSync(join(cHot, '0.3.117')), existsSync(join(cHot, '0.3.124')), existsSync(join(cHot, '0.3.121'))],
  [false, true, true]
)
eq('S2: 还原后 freedBytes = 700', rHotFinal.freedBytes, 700)

/* ── 7.12d plugin-versions 的读盘失败同样 blocked（不能把在用插件的归档当孤儿） ── */
const pluginVersionsRoot = join(cUd, 'plugins', '.versions')
const mailOldArchive = join(pluginVersionsRoot, 'mir-mail', '0.1.0-1797000000000')
const mailNewArchive = join(pluginVersionsRoot, 'mir-mail', '0.2.0-1797000002000')
const cloudArchive = join(pluginVersionsRoot, 'mir-cloud-dev', '0.1.0-1797000001000')
wb(join(mailNewArchive, 'plugin.json'), 222)
const pluginArchivesIntact = () =>
  [existsSync(mailOldArchive), existsSync(mailNewArchive), existsSync(cloudArchive)]

// (1) plugins 目录 readdir 失败 → installed 空集 → 以前全部归档都会被当孤儿删掉
CSTUB.failOn = { [join(cUd, 'plugins')]: 'EMFILE' }
const rPlugFail = await cleaner.cleanCache(['pluginOldVersions'], { roots: CROOTS })
check(
  'S2: plugin-versions 的 plugins 目录读盘失败 → 整项 blocked（plugin-scan-failed）',
  rPlugFail.skipped.some((s) => s.id === 'pluginOldVersions' && s.reasonKey === 'plugin-scan-failed'),
  JSON.stringify(rPlugFail.skipped)
)
eq('S2: 插件读盘失败时历史归档一个都没删', pluginArchivesIntact(), [true, true, true])
eq('S2: 插件读盘失败时 freedBytes = 0', rPlugFail.freedBytes, 0)

// (2) .versions 目录 readdir 失败
CSTUB.failOn = { [pluginVersionsRoot]: 'EMFILE' }
const rPlugVersionsFail = await cleaner.cleanCache(['pluginOldVersions'], { roots: CROOTS })
check(
  'S2: plugin-versions 的 .versions 目录 readdir 失败 → 整项 blocked',
  rPlugVersionsFail.skipped.some(
    (s) => s.id === 'pluginOldVersions' && s.reasonKey === 'plugin-scan-failed'
  ),
  JSON.stringify(rPlugVersionsFail.skipped)
)
eq('S2: .versions 读失败时一个都没删', pluginArchivesIntact(), [true, true, true])

// (3) 单条归档目录 stat 失败 → 也算读盘失败
CSTUB.failOn = { [mailOldArchive]: 'EMFILE' }
const rPlugStatFail = await cleaner.cleanCache(['pluginOldVersions'], { roots: CROOTS })
check(
  'S2: plugin-versions 单条归档 stat 失败 → 整项 blocked',
  rPlugStatFail.skipped.some((s) => s.id === 'pluginOldVersions' && s.reasonKey === 'plugin-scan-failed'),
  JSON.stringify(rPlugStatFail.skipped)
)
eq('S2: 单条 stat 失败时一个都没删', pluginArchivesIntact(), [true, true, true])

// (4) 恢复后正常：每插件保留最新 1 份（旧归档删、新归档留）
CSTUB.failOn = {}
const rPlugRecovered = await cleaner.cleanCache(['pluginOldVersions'], { roots: CROOTS })
eq(
  'S2: 读盘恢复后 mir-mail 旧归档被清、新归档与在用插件的最新归档保留',
  pluginArchivesIntact(),
  [false, true, true]
)
eq('S2: 读盘恢复后 pluginOldVersions freedBytes = 333', rPlugRecovered.freedBytes, 333)

/* ── 7.13 路径栅：可清理路径 + 全程 rm 路径逐一过保护检查 ───────────────── */
console.log('\n[S2] 路径栅（G4 的运行时版本）')
const cleanPathList = cleaner.listCleanTargetPaths(CROOTS)
check(
  'S2: 整体可清理路径全部落在 roots 之内',
  cleanPathList.every((p) => shared.isPathWithinRoots(p.path, CROOTS)),
  JSON.stringify(cleanPathList.filter((p) => !shared.isPathWithinRoots(p.path, CROOTS)))
)
eq(
  'S2: 整体可清理路径无一落在硬禁名单内',
  cleanPathList.filter((p) => shared.isProtectedCleanPath(p.path, CROOTS)).map((p) => p.path),
  []
)
check(
  'S2: 没有任何可清理路径就是 root 本身（例如 /tmp 这种聚合根）',
  !cleanPathList.some((p) => [CROOTS.userData, CROOTS.home, CROOTS.worktreeParent, CROOTS.temp].includes(p.path)),
  JSON.stringify(cleanPathList.filter((p) => [CROOTS.userData, CROOTS.home, CROOTS.worktreeParent, CROOTS.temp].includes(p.path)))
)
eq('S2: 整体可清理路径无重复', new Set(cleanPathList.map((p) => p.path)).size, cleanPathList.length)

const rmPaths = [...new Set(CSTUB.rmCalls)]
check('S2: 整个 S2 过程确实删过东西（断言不是空跑）', rmPaths.length > 0, `rm 次数 ${rmPaths.length}`)
eq(
  'S2: 全程被 rm 的路径无一落在硬禁名单内',
  rmPaths.filter((p) => shared.isProtectedCleanPath(p, CROOTS)),
  []
)
check(
  'S2: 全程被 rm 的路径都在 roots 之内',
  rmPaths.every((p) => shared.isPathWithinRoots(p, CROOTS)),
  JSON.stringify(rmPaths.filter((p) => !shared.isPathWithinRoots(p, CROOTS)))
)
check(
  'S2: 全程没有 rm 过 root 本身',
  !rmPaths.some((p) => [CROOTS.userData, CROOTS.home, CROOTS.worktreeParent, CROOTS.temp].includes(p)),
  JSON.stringify(rmPaths)
)
const chromiumCacheDirs = ['Cache', 'Code Cache', 'Service Worker', 'GPUCache'].flatMap((n) => [
  join(cUd, n),
  join(cPart, n)
])
eq(
  'S2: chromium 类缓存目录一条都没被 rm（只走 session API）',
  rmPaths.filter((p) => chromiumCacheDirs.some((d) => p === d || p.startsWith(`${d}/`))),
  []
)
// 源码级：清理后必须失效体积缓存，页面重扫才拿得到新数字
const cleanerSrc = stripComments(readFileSync(join(root, 'src/main/resources/cleaner.ts'), 'utf8'))
check(
  'S2: cleanCache 的 finally 里调了 invalidateStorageCache()/invalidateCleanTargetCache()',
  /finally\s*\{[\s\S]{0,400}invalidateStorageCache\(\)[\s\S]{0,200}invalidateCleanTargetCache\(\)/.test(
    cleanerSrc
  )
)
// 源码级：chromium 分支不得出现 rm
const chromiumBody = cleanerSrc.slice(
  cleanerSrc.indexOf('async function executeChromium'),
  cleanerSrc.indexOf('async function executeFs')
)
check(
  'S2: executeChromium 函数体内没有任何 fs.promises.rm 调用',
  chromiumBody.length > 0 && !/fs\.promises\.rm/.test(chromiumBody) && !/\.rm\(/.test(chromiumBody),
  `${chromiumBody.length} chars`
)


/* -------------------------------------------------------------------------- */

rmSync(work, { recursive: true, force: true })

console.log('')
if (failures > 0) {
  console.error(`✗ system-resources 自测失败：${failures} / ${checks} 项未通过`)
  process.exit(1)
}
console.log(`✓ system-resources 自测通过：${checks} 项断言全部通过`)
