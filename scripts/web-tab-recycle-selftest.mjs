#!/usr/bin/env node
/**
 * Mirai 网页标签「读完即弃 + 归属隔离 + 任务链托管回收」自测。
 *
 * 需求来源：用户明确要求——MIR 的 mir-workspace 浏览器标签现在不自动关闭（只有上限
 * `mirWorkspaceMaxTabs` 默认 10），太占内存；同时用户纠错：**用户自己的默认浏览器 /
 * 浏览器项目里的标签必须严格区分开，不能与 assistant 的标签混在一起**。
 *
 * 覆盖：
 *   W1 读完即弃判定（纯函数 decideWebTabDisposition）：keep / 归属 / 无编号的每个保护分支
 *   W2 任务链托管回收钩子：任务进入终态 → 调注入的回收器；拿不到归属（无 ownerTaskId）
 *      时不回收（保守）；同一任务只回收一次；钩子抛错不影响任务状态流转
 *   W3 归属硬隔离的静态锁：main 侧没有任何地方默认把用户标签当 assistant（缺省 origin 落 user）
 *   W4 读完即弃的桥接链路静态锁：mir_browser_read 成功后才关、keep 参数存在、
 *      close_web_tab 只关 assistant 标签
 *
 * 运行：node scripts/web-tab-recycle-selftest.mjs（无需先 build）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-web-tab-recycle-selftest-'))
const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fail++
    console.log(`FAIL  ${name}${detail !== undefined ? `\n      ${detail}` : ''}`)
  }
}

/* ------------------------------ electron stub ------------------------------ */
const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-webtab-stub-'))
const noop = () => {}
module.exports = {
  app: {
    getName: () => 'mir-selftest',
    getVersion: () => '0.0.0-selftest',
    getAppPath: () => process.cwd(),
    getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => true,
    on: noop,
    whenReady: () => Promise.resolve()
  },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  ipcMain: { handle: noop, on: noop, removeHandler: noop },
  webContents: { getAllWebContents: () => [], fromId: () => null },
  clipboard: { readText: () => '', writeText: noop },
  shell: { openPath: async () => '', showItemInFolder: noop },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { show() {} on() {} static isSupported() { return false } },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  }
}
`
)

const entry = join(work, 'entry.ts')
writeFileSync(
  entry,
  `export * from ${JSON.stringify(join(root, 'src/main/assistant/webTabReclaim.ts'))}
export { TaskStore } from ${JSON.stringify(join(root, 'src/main/assistant/taskStore.ts'))}
`
)
const bundlePath = join(work, 'bundle.cjs')
execFileSync(
  join(root, 'node_modules/.bin/esbuild'),
  [
    entry,
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    `--alias:electron=${stubPath}`,
    `--outfile=${bundlePath}`,
    '--log-level=warning'
  ],
  { cwd: root, stdio: 'inherit' }
)
const mod = require(bundlePath)

console.log('================ W1. 读完即弃判定（纯函数） ================')
{
  const d = mod.decideWebTabDisposition
  check(
    'W1-1 assistant 标签 + keep=false → 关闭',
    JSON.stringify(d({ keep: false, targetId: 901, origin: 'assistant', tabNo: 7 })) === JSON.stringify({ close: true })
  )
  check(
    'W1-2 keep=true → 不关闭（reason=keep）',
    JSON.stringify(d({ keep: true, targetId: 901, origin: 'assistant', tabNo: 7 })) ===
      JSON.stringify({ close: false, reason: 'keep' })
  )
  const userOwned = d({ keep: false, targetId: 901, origin: 'user', tabNo: 7 })
  check(
    'W1-3 用户自建标签（origin=user）绝不关闭',
    userOwned.close === false && userOwned.reason === 'not-assistant-owned' && userOwned.origin === 'user',
    JSON.stringify(userOwned)
  )
  const foreign = d({ keep: false, targetId: 901, origin: 'foreign', tabNo: null })
  check(
    'W1-4 未登记 webview（origin=foreign）绝不关闭',
    foreign.close === false && foreign.reason === 'not-assistant-owned' && foreign.origin === 'foreign',
    JSON.stringify(foreign)
  )
  const noOrigin = d({ keep: false, targetId: 901, origin: undefined, tabNo: 7 })
  check(
    'W1-5 拿不到归属时保守不关（绝不当作 assistant）',
    noOrigin.close === false && noOrigin.reason === 'not-assistant-owned',
    JSON.stringify(noOrigin)
  )
  check(
    'W1-6 拿不到 targetId 时不关',
    JSON.stringify(d({ keep: false, origin: 'assistant', tabNo: 7 })) === JSON.stringify({ close: false, reason: 'no-target' })
  )
  check(
    'W1-7 拿不到全局编号 #N 时不关（无法向渲染侧指定标签）',
    JSON.stringify(d({ keep: false, targetId: 901, origin: 'assistant', tabNo: null })) ===
      JSON.stringify({ close: false, reason: 'no-tab-no' })
  )
  check(
    'W1-8 非整数 / 0 / 负数 targetId 都不关',
    d({ keep: false, targetId: 0, origin: 'assistant', tabNo: 1 }).reason === 'no-target' &&
      d({ keep: false, targetId: 3.5, origin: 'assistant', tabNo: 1 }).reason === 'no-target' &&
      d({ keep: false, targetId: -1, origin: 'assistant', tabNo: 1 }).reason === 'no-target'
  )
  check(
    'W1-9 非正整数编号也不关',
    d({ keep: false, targetId: 901, origin: 'assistant', tabNo: 0 }).reason === 'no-tab-no' &&
      d({ keep: false, targetId: 901, origin: 'assistant', tabNo: 2.5 }).reason === 'no-tab-no'
  )
}

console.log('\n================ W2. 任务链托管回收钩子 ================')
{
  mod.__resetWebTabReclaimForTest()
  // 没注入回收器时不抛错（保守：不自动回收，只靠上限淘汰）
  let threw = false
  try {
    await mod.reclaimWebTabsForTask('task-no-reclaimer')
  } catch {
    threw = true
  }
  check('W2-1 未注入回收器时不抛错（保守降级，不自动回收）', threw === false)

  const calls = []
  mod.setWebTabReclaimer(async (taskId) => {
    calls.push(taskId)
    return { closed: ['tab-1'] }
  })
  await mod.reclaimWebTabsForTask('task-1')
  await mod.reclaimWebTabsForTask('task-1')
  check(
    'W2-2 任务终态触发回收器，且同一任务只回收一次（幂等）',
    JSON.stringify(calls) === JSON.stringify(['task-1']),
    JSON.stringify(calls)
  )
  await mod.reclaimWebTabsForTask('')
  await mod.reclaimWebTabsForTask('   ')
  check('W2-3 空 taskId 不触发回收', calls.length === 1, JSON.stringify(calls))

  mod.forgetReclaimedTask('task-1')
  await mod.reclaimWebTabsForTask('task-1')
  check('W2-4 任务被重开并再次终态时允许再回收一次', calls.length === 2, JSON.stringify(calls))

  // 回收器抛错必须被吞掉（回收是尽力而为）
  mod.__resetWebTabReclaimForTest()
  mod.setWebTabReclaimer(async () => {
    throw new Error('renderer gone')
  })
  let threw2 = false
  try {
    await mod.reclaimWebTabsForTask('task-boom')
  } catch {
    threw2 = true
  }
  check('W2-5 回收器抛错被吞掉（不影响任务状态流转）', threw2 === false)

  // TaskStore 集成：任务进入终态 → onTaskTerminal 被调到；非终态不调
  mod.__resetWebTabReclaimForTest()
  const stateDir = join(work, 'tasks')
  const store = new mod.TaskStore(stateDir)
  const terminalCalls = []
  store.onTaskTerminal = (taskId) => terminalCalls.push(taskId)
  const created = store.createTask({ goal: 'W2 自测任务', kind: 'requirement' })
  store.transitionTask(created.taskId, 'working', { actor: 'assistant' })
  check('W2-6 非终态流转不触发回收钩子', terminalCalls.length === 0, JSON.stringify(terminalCalls))
  store.transitionTask(created.taskId, 'done', { actor: 'user', resolution: { kind: 'done', summary: 'ok' } })
  check(
    'W2-7 任务进入终态（done）触发回收钩子',
    terminalCalls.length === 1 && terminalCalls[0] === created.taskId,
    JSON.stringify(terminalCalls)
  )

  const created2 = store.createTask({ goal: 'W2 自测任务 2', kind: 'requirement' })
  store.transitionTask(created2.taskId, 'cancelled', { actor: 'user', reason: '自测取消' })
  check(
    'W2-8 任务进入终态（cancelled）也触发回收钩子',
    terminalCalls.length === 2 && terminalCalls[1] === created2.taskId,
    JSON.stringify(terminalCalls)
  )
}

console.log('\n================ W3. 归属硬隔离（源码级静态锁） ================')
{
  const readSrc = (p) => readFileSync(join(root, p), 'utf8')
  const tabTargets = readSrc('src/main/assistant/tabTargets.ts')
  const inspector = readSrc('src/main/assistant/browserInspector.ts')
  const bridge = readSrc('src/main/assistant/bridge.ts')
  const rendererBridge = readSrc('src/renderer/src/utils/assistantBridge.ts')
  const tabStore = readSrc('src/renderer/src/stores/tabs.ts')
  const plugins = readSrc('src/main/plugins.ts')
  const tabBar = readSrc('src/renderer/src/components/center/TabBar.vue')
  const browserTab = readSrc('src/renderer/src/components/center/BrowserTab.vue')

  check(
    'W3-1 登记表缺省 origin 落为 user（绝不静默升为 assistant）',
    /origin:\s*input\.origin === 'assistant' \? 'assistant' : 'user'/.test(tabTargets)
  )
  check(
    'W3-2 listBrowserTargets 默认按 origin 过滤（includeForeign 才放开）',
    /if \(!includeForeign && origin !== 'assistant'\) continue/.test(inspector)
  )
  check(
    'W3-3 按 target 操作时非 assistant 归属默认被拒（并提示 includeForeign）',
    /foreignTargetDeniedMessage/.test(inspector) && /includeForeign: true/.test(inspector)
  )
  check(
    'W3-4 mir_browser_targets 默认 includeForeign=false（由 boolArg 决定，不默认放开）',
    /listBrowserTargets\(\{ includeForeign: boolArg\(args, 'includeForeign'\) === true \}\)/.test(bridge)
  )
  check(
    'W3-5 插件桥 listTargets / evalTarget 走同一套 includeForeign 过滤',
    /listBrowserTargets\(\{ includeForeign: opts\?\.includeForeign === true \}\)/.test(plugins)
  )
  check(
    'W3-6 只有 assistantBridge 的 open_web 分支会把标签落为 assistant 归属',
    /webOrigin: 'assistant'/.test(rendererBridge) &&
      (tabStore.match(/webOrigin: 'assistant'/g) || []).length === 0
  )
  check(
    'W3-7 addTab 建 browser 标签缺省归属为 user（保守默认）',
    /type === 'browser' && extra\?\.webOrigin === undefined \? \{ webOrigin: 'user' as const \}/.test(tabStore)
  )
  check(
    'W3-8 open_web 同 URL 复用只复用 assistant 标签（不接管用户标签）',
    /t\.type === 'browser' && t\.browserUrl === url && t\.webOrigin === 'assistant'/.test(rendererBridge)
  )
  check(
    'W3-9 close_web_tab 只关 assistant 归属标签（用户标签一律拒绝）',
    /if \(tab\.webOrigin !== 'assistant'\) \{[\s\S]{0,200}not-assistant-owned/.test(rendererBridge)
  )
  check(
    'W3-10 close_web_tab 尊重 keep=true 与 webTouchedByUser（不越界关闭）',
    /if \(tab\.webKeep === true\) \{[\s\S]{0,120}reason: 'keep'/.test(rendererBridge) &&
      /if \(tab\.webTouchedByUser === true\) \{[\s\S]{0,120}reason: 'touched-by-user'/.test(rendererBridge)
  )
  check(
    'W3-11 BrowserTab 登记时把 origin 上报给主进程',
    /origin: props\.tab\.webOrigin === 'assistant' \? 'assistant' : 'user'/.test(browserTab)
  )
  check(
    'W3-12 用户点标签才打 webTouchedByUser（userInitiated 由用户入口显式传）',
    /setActiveTab\(props\.projectId, tabId, \{ userInitiated: true \}\)/.test(tabBar) &&
      /opts\?\.userInitiated === true && tab\.webOrigin === 'assistant'/.test(tabStore)
  )
  check(
    'W3-13 Mirai 自己的 mir_tab_manage activate 不传 userInitiated（不误标用户触碰）',
    /case 'tab_manage'[\s\S]{0,2200}await tabStore\.setActiveTab\(proj\.id, tabId\)/.test(rendererBridge) &&
      !/tab_manage[\s\S]{0,2200}userInitiated/.test(rendererBridge)
  )
  check(
    'W3-14 mir_browser_read 有 keep 参数，成功读页后才做读完即弃',
    /name: 'mir_browser_read'[\s\S]{0,900}keep: \{/.test(bridge) &&
      /const page = await readTargetPage\(undefined, ref, access\)[\s\S]{0,400}closeWebTabAfterRead/.test(bridge)
  )
  check(
    'W3-15 读完即弃关闭走渲染侧 close_web_tab（复用 tabStore.closeTab → 进最近关闭记录）',
    /callRenderer\('close_web_tab'/.test(bridge) && /case 'close_web_tab'/.test(rendererBridge)
  )
  check(
    'W3-16b UI 提供纯文字「关闭已读标签」入口与「保留此网页」入口（右键菜单 + 溢出下拉）',
    /tab\.closeReadTabs/.test(tabBar) && /tab\.keepWebTab/.test(tabBar) && /tab\.readSuffix/.test(tabBar)
  )
  check(
    'W3-16c 已读标签用纯文字后缀展示（无胶囊/边框样式）',
    /\.tab-read-suffix\s*\{[^}]*\}/.test(tabBar) &&
      !/\.tab-read-suffix\s*\{[^}]*border\s*:/.test(tabBar) &&
      !/\.tab-read-suffix\s*\{[^}]*border-radius\s*:/.test(tabBar)
  )
  check(
    'W3-16 任务终态回收钩子在 taskCoordinator 里接到 store.onTaskTerminal',
    /store\.onTaskTerminal = \(taskId\) => \{\s*void reclaimWebTabsForTask\(taskId\)/.test(
      readSrc('src/main/assistant/taskCoordinator.ts')
    )
  )
}

console.log(`\n================ 结果: ${pass} PASS / ${fail} FAIL ================`)
rmSync(work, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
