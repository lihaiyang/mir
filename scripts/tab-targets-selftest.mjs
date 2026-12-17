#!/usr/bin/env node
/**
 * Mir 工作区「标签编号 #N → webContents」自测（防回归闸）。
 *
 * 锁死四个已经出现过（或差点发布出去）的严重缺陷：
 *
 *   B1  编号语义不得回退裸 wcId
 *       旧实现 `fromNumber()` 在「编号查不到 / 曾登记但 wc 已销毁」时会
 *       `webContents.fromId(n)` 回退，于是 `#1` 能静默命中任意存活 webContents
 *       （实测：wc#1 = MIR 主窗口 renderer）。后果是模型传入一个数字就能在主 UI
 *       上下文里 eval JS，而那里 `electronAPI.ptyCreate/ptyWrite` 是暴露的
 *       —— 一条无提示 RCE 链。本闸要求：编号查不到必须抛错，且**不命中任何 wcId**。
 *
 *   H1  旧 `targetId: N` 与 `#N` 必须各走各的语义
 *       旧实现把 `targetId` 也交给「编号优先」的解析器，于是旧脚本传 `targetId: 3`
 *       实际打到 `#3` 标签（外测已实测）。本闸要求 bridge 层就区分
 *       `{kind:'no'}` / `{kind:'id'}`，并验证两者在编号冲突时不串。
 *
 *   H2  按需 attach 范围过宽
 *       自动造 state 时不校验 `wc.getType()`、`kind` 硬编码 `'webview'`，导致主窗口 /
 *       插件授权窗 / 未登记的裸 wcId 都能被 attach。本闸要求只允许「已受控目标」或
 *       「已登记的 <webview>」，其余必须报错且**一次 attach / eval 都不许发生**。
 *
 *   M2  登记通道加固
 *       同一编号被顶替 / 同一 wc 换编号时旧映射必须清干净（陈旧的 tabId / 编号）；
 *       webContents 销毁时映射要自动回收（`unregisterByWebContentsId` 真被调到）。
 *
 *   M1  编号补齐必须幂等
 *       `backfillTabNumbers()` 原先被一次性 flag（`tabNoBackfilled`）挡住，工作区存档
 *       恢复（tabGroups 整体替换）后老标签永远没有编号。本闸要求「每次启动/每次恢复
 *       都扫一遍、按已有序号取最大值推导」，并且 flag 存在与否都不影响补齐。
 *
 * 做法：esbuild 把 `src/main/assistant/tabTargets.ts + browserInspector.ts`（core）
 * 和 `bridge.ts`（仅取参数解析与 schema）分别打包成 CJS，`electron` 用本脚本内联的
 * 假实现替换（假 webContents 带 id/类型/DOM 与 attach、eval 调用计数），
 * 然后直接用真实模块跑断言。不起 Electron、不碰任何 userData / 真实窗口。
 *
 * 运行：npm run tab-targets:selftest（已接入 npm run selftest）
 * 退出码：全部通过 0，否则 1。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-tab-targets-selftest-'))
const require = createRequire(import.meta.url)

/* ------------------------------ electron stub ------------------------------ */
/**
 * 状态挂在 globalThis 上：esbuild 会把 stub 内联进每个 bundle，若用模块级变量，
 * 测试脚本与 bundle 各自持有一份副本。globalThis 是两边唯一的共享点。
 */
const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const G = (globalThis.__MIR_EL_STUB = globalThis.__MIR_EL_STUB || {
  contents: new Map(),
  stats: { fromIdArgs: [], evaluateCalls: 0, attachCalls: 0 },
  // 真实 ipcMain.handle 记录表：D1 组用真 ipc.ts 注册的 handler 回调来验「sender 闸」
  ipcHandlers: new Map(),
  ipcListeners: new Map(),
  nextId: 5000
})

function listenersOf(wc, event) {
  let arr = wc.__listeners.get(event)
  if (!arr) { arr = []; wc.__listeners.set(event, arr) }
  return arr
}

function makeWc(opts) {
  opts = opts || {}
  const id = typeof opts.id === 'number' ? opts.id : G.nextId++
  const wc = {
    id,
    __type: opts.type || 'webview',
    __dom: opts.dom || '',
    __destroyed: false,
    __attached: false,
    __attachCalls: 0,
    __commands: [],
    // D1c：CDP 命令与 loadURL 的统一时序日志（验「先附着再导航」）
    __log: [],
    __listeners: new Map(),
    isDestroyed() { return this.__destroyed },
    getType() { return this.__type },
    getURL() { return opts.url || 'about:blank' },
    getTitle() { return opts.title || 'stub' },
    isLoading() { return false },
    loadURL(url) {
      wc.__log.push({ kind: 'loadURL', url })
      // 立即完成导航，避免 navigateWithTimeout 的 12s 兑底等待把自测拖慢
      setTimeout(() => wc.emit('did-finish-load'), 0)
      return Promise.resolve()
    },
    setUserAgent() {},
    invalidate() {},
    on(event, fn) { listenersOf(this, event).push(fn); return this },
    once(event, fn) { listenersOf(this, event).push(fn); return this },
    removeListener(event, fn) {
      const arr = this.__listeners.get(event)
      if (arr) {
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
      return this
    },
    emit(event) {
      const arr = this.__listeners.get(event) || []
      for (const fn of [...arr]) fn()
      return this
    },
    destroy() {
      this.__destroyed = true
      this.emit('destroyed')
    },
    capturePage: async () => ({ toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1, height: 1 }) }),
    debugger: {
      isAttached() { return wc.__attached },
      attach() { wc.__attached = true; wc.__attachCalls++; G.stats.attachCalls++ },
      detach() { wc.__attached = false },
      on(event, fn) { listenersOf(wc, 'debugger:' + event).push(fn) },
      once(event, fn) { listenersOf(wc, 'debugger:' + event).push(fn) },
      async sendCommand(method, params) {
        wc.__commands.push({ method, params })
        wc.__log.push({ kind: 'cdp', method })
        if (method === 'Runtime.evaluate') {
          G.stats.evaluateCalls++
          return { result: { value: { wcId: wc.id, dom: wc.__dom } } }
        }
        if (method === 'Network.getCookies') return { cookies: [] }
        return {}
      }
    }
  }
  G.contents.set(id, wc)
  return wc
}

function resetStub() {
  G.contents.clear()
  G.stats.fromIdArgs.length = 0
  G.stats.evaluateCalls = 0
  G.stats.attachCalls = 0
}

const webContents = {
  fromId: (id) => { G.stats.fromIdArgs.push(id); return G.contents.get(id) },
  getAllWebContents: () => [...G.contents.values()].filter((w) => !w.__destroyed)
}

const { mkdtempSync: _mk } = require('node:fs')
const userData = _mk(join(tmpdir(), 'mir-tab-selftest-stub-'))
const noop = () => {}
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  isDefaultProtocolClient: () => false,
  setAsDefaultProtocolClient: () => true,
  on: noop,
  whenReady: () => Promise.resolve()
}

class BrowserWindow {
  static getFocusedWindow() { return null }
  static getAllWindows() { return [] }
  constructor() { throw new Error('selftest stub: 本自测不创建真实 BrowserWindow') }
}

module.exports = {
  app,
  BrowserWindow,
  webContents,
  clipboard: { readText: () => '', writeText: noop },
  ipcMain: {
    handle(channel, fn) { G.ipcHandlers.set(channel, fn) },
    handleOnce(channel, fn) { G.ipcHandlers.set(channel, fn) },
    on(channel, fn) {
      const arr = G.ipcListeners.get(channel) || []
      arr.push(fn)
      G.ipcListeners.set(channel, arr)
    },
    once: noop,
    removeHandler(channel) { G.ipcHandlers.delete(channel) },
    removeAllListeners: noop
  },
  shell: { openPath: async () => '', showItemInFolder: noop },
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
  globalShortcut: { register: () => true, unregisterAll: noop },
  __stub: { G, makeWc, resetStub }
}
`
)

/* ------------------------------ 打包 --------------------------------------- */
const coreEntry = join(work, 'core-entry.ts')
writeFileSync(
  coreEntry,
  `export * from ${JSON.stringify(join(root, 'src/main/assistant/tabTargets.ts'))}
export * from ${JSON.stringify(join(root, 'src/main/assistant/browserInspector.ts'))}
// D1：把真实主进程 IPC 入口（src/main/ipc.ts）一并打进来，用真 setupIpcHandlers() 注册
// 再到假 ipcMain 上取 assistant:tab-register / assistant:tab-unregister 的回调直接调用
// —— 测的是 ipc.ts 里的实际调用点，而不是只测 isTrustedTabRegisterSender() 这个 helper。
export { setupIpcHandlers } from ${JSON.stringify(join(root, 'src/main/ipc.ts'))}
`
)
const bridgeEntry = join(work, 'bridge-entry.ts')
writeFileSync(
  bridgeEntry,
  `export { targetRefFromArgs, TAB_TARGET_SCHEMA } from ${JSON.stringify(join(root, 'src/main/assistant/bridge.ts'))}
`
)

function bundle(entry, outfile, extraArgs = []) {
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      entry,
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      // 主进程源码用 @shared / @main 路径别名（见 electron.vite.config.ts）
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--alias:@main=${join(root, 'src/main')}`,
      ...extraArgs,
      `--outfile=${outfile}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
}
// M1 需要一个真实的 pinia store 才能验证 backfill：把渲染层 store 直接打包进来。
// 'pinia' 由入口再导出（绝对路径），保证测试与 bundle 用的是同一个 pinia 实例。
const repoRequire = createRequire(join(root, 'package.json'))
const piniaPath = repoRequire.resolve('pinia')
const storeEntry = join(work, 'store-entry.ts')
writeFileSync(
  storeEntry,
  `export * from ${JSON.stringify(join(root, 'src/renderer/src/stores/tabs.ts'))}
export { setActivePinia, createPinia } from ${JSON.stringify(piniaPath)}
`
)
const corePath = join(work, 'core.cjs')
const bridgePath = join(work, 'bridge.cjs')
const storePath = join(work, 'store.cjs')
// M4：渲染侧「首屏抓包闸」本体（纯函数、无依赖，直接打包进来跑行为断言）
const gateEntry = join(work, 'gate-entry.ts')
writeFileSync(
  gateEntry,
  `export * from ${JSON.stringify(join(root, 'src/renderer/src/utils/firstLoadAttachGate.ts'))}`
)
const gatePath = join(work, 'gate.cjs')
bundle(coreEntry, corePath)
bundle(bridgeEntry, bridgePath)
// --alias:pinia 强制把「入口再导出的 pinia」和 tabs.ts 里 import 的 'pinia' 指向同一个
// 文件：否则 esbuild 会按各自目录解析出两份 pinia，setActivePinia 对 bundle 内的副本无效。
bundle(storeEntry, storePath, [`--alias:pinia=${piniaPath}`])
bundle(gateEntry, gatePath)

const core = require(corePath)
const bridgeMod = require(bridgePath)
const gate = require(gatePath)
const stub = require(stubPath).__stub
const G = stub.G

/* ------------------------------ 断言框架 ----------------------------------- */
let pass = 0
let fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fail++
    failures.push(name)
    console.log(`FAIL  ${name}${detail !== undefined ? `\n      ${detail}` : ''}`)
  }
}
async function throwsWith(fn) {
  try {
    await fn()
    return { threw: false, message: '' }
  } catch (err) {
    return { threw: true, message: err instanceof Error ? err.message : String(err) }
  }
}

/* ------------------------------ 固定 id 的假目标 --------------------------- */
const MAIN = 1 // MIR 主窗口 renderer（type='window'）
const BANK = 902 // 用户真实打开的银行页（webview）
const OTHER = 903 // 另一个未登记的 webview
const SHADOW = 904 // 与某编号冲突的另一个 webview

function setupTargets() {
  stub.resetStub()
  core.__clearTabTargetsForTest()
  return {
    main: stub.makeWc({ id: MAIN, type: 'window', dom: 'MIR 主窗口 renderer（electronAPI.ptyWrite 可用）', title: 'MIR' }),
    bank: stub.makeWc({ id: BANK, type: 'webview', dom: '银行页 DOM', title: '银行' }),
    other: stub.makeWc({ id: OTHER, type: 'webview', dom: '另一个标签 DOM', title: '其它' }),
    shadow: stub.makeWc({ id: SHADOW, type: 'webview', dom: '影子标签 DOM', title: '影子' })
  }
}

console.log('================ B1. 编号语义不得回退裸 wcId ================')
{
  const t = setupTargets()
  check('B1-0 登记 #1 → 银行页 webview', core.registerTabTarget({ no: 1, webContentsId: BANK, tabId: 'tab-bank', origin: 'assistant' }).ok === true)
  check('B1-1 `#1` 命中银行页', core.resolveTabTargetSpec({ kind: 'no', no: 1 }) === BANK)

  // 标签关闭 → 只注销映射，编号不回收
  core.unregisterTabTarget(1)
  G.stats.evaluateCalls = 0
  G.stats.fromIdArgs.length = 0
  const r1 = await throwsWith(() => core.evalTargetJs('document.body.innerText', undefined, { kind: 'no', no: 1 }))
  check('B1-2 关闭后引用 `#1` 必须报错', r1.threw && /未找到编号 #1/.test(r1.message), r1.message)
  check('B1-3 关闭后引用 `#1` 不得命中任何 webContents（尤其主窗口）', G.stats.evaluateCalls === 0 && t.main.__attachCalls === 0 && !G.stats.fromIdArgs.includes(MAIN), `evaluateCalls=${G.stats.evaluateCalls} attachCalls(main)=${t.main.__attachCalls} fromId=${JSON.stringify(G.stats.fromIdArgs)}`)
  check('B1-4 错误信息不含内部 webContentsId', !r1.message.includes(String(BANK)) && !r1.message.includes('webContents'), r1.message)

  // 未登记但存在同号 wc（#7 从未登记，wc#7 存活）
  const ghost = stub.makeWc({ id: 7, type: 'webview', dom: '裸 wcId 7 的 DOM', title: 'ghost' })
  G.stats.evaluateCalls = 0
  const r2 = await throwsWith(() => core.evalTargetJs('1', undefined, { kind: 'no', no: 7 }))
  check('B1-5 未登记编号 `#7`（wc#7 存活）必须报错', r2.threw && /未找到编号 #7/.test(r2.message), r2.message)
  check('B1-6 未登记编号不得静默命中裸 wcId 7', G.stats.evaluateCalls === 0 && ghost.__attachCalls === 0 && ghost.__commands.length === 0, `evaluateCalls=${G.stats.evaluateCalls} cmds=${ghost.__commands.length}`)

  // 曾登记但 webContents 已被销毁
  core.registerTabTarget({ no: 2, webContentsId: OTHER, tabId: 'tab-other' })
  stub.G.contents.get(OTHER).destroy()
  G.stats.evaluateCalls = 0
  const r3 = await throwsWith(() => core.resolveTabTargetSpec({ kind: 'no', no: 2 }))
  check('B1-7 曾登记但 wc 已销毁 → 报错（不 fallback 到 fromId(2)）', r3.threw && /未找到编号 #2/.test(r3.message), r3.message)
  check('B1-8 销毁后登记表已清理', core.listTabTargets().every((rec) => rec.no !== 2))

  // 反例：旧实现（HEAD 版 fromNumber）在同样输入下会打到主窗口
  const legacyFromNumber = (n, table) => {
    const mapped = table.get(n)
    if (mapped !== undefined) {
      const wc = stub.G.contents.get(mapped)
      if (wc && !wc.isDestroyed()) return mapped
    }
    const direct = stub.G.contents.get(n)
    if (direct && !direct.isDestroyed()) return n
    throw new Error(`未找到编号 #${n}`)
  }
  check('B1-9 反例：旧实现会把 `#1` 解析成主窗口 wcId（说明本组用例确实能捕获该缺陷）', legacyFromNumber(1, new Map()) === MAIN)
}

console.log('\n================ H1. 旧 targetId 与 #N 各走各的语义 ================')
{
  const t = setupTargets()
  check('H1-0 bridge: target="#2" → {kind:no,no:2}', JSON.stringify(bridgeMod.targetRefFromArgs({ target: '#2' })) === JSON.stringify({ kind: 'no', no: 2 }))
  check('H1-1 bridge: target="2" → {kind:no,no:2}', JSON.stringify(bridgeMod.targetRefFromArgs({ target: '2' })) === JSON.stringify({ kind: 'no', no: 2 }))
  check('H1-2 bridge: target=2（数字）仍按编号', JSON.stringify(bridgeMod.targetRefFromArgs({ target: 2 })) === JSON.stringify({ kind: 'no', no: 2 }))
  check('H1-3 bridge: targetId=2 → {kind:id,id:2}', JSON.stringify(bridgeMod.targetRefFromArgs({ targetId: 2 })) === JSON.stringify({ kind: 'id', id: 2 }))
  check('H1-4 bridge: 无参数 → undefined', bridgeMod.targetRefFromArgs({}) === undefined)
  const bad = await throwsWith(() => bridgeMod.targetRefFromArgs({ target: 'abc' }))
  check('H1-5 bridge: 非法写法报错', bad.threw, bad.message)
  check('H1-6 工具 schema 的 target 是单一 string 类型（不再用联合 type）', bridgeMod.TAB_TARGET_SCHEMA.type === 'string', String(bridgeMod.TAB_TARGET_SCHEMA.type))

  // 冲突场景：#2 → SHADOW(904)，而裸 wcId 2 是另一个 webview；两种写法不得串
  core.registerTabTarget({ no: 2, webContentsId: SHADOW, tabId: 'tab-shadow', origin: 'assistant' })
  const legacyTargetId = 2
  const legacyWc = stub.makeWc({ id: legacyTargetId, type: 'webview', dom: '旧 targetId=2 指向的页', title: 'legacy' })

  const byNo = await core.evalTargetJs('1', undefined, { kind: 'no', no: 2 })
  check('H1-7 target="#2" 命中 #2 登记的目标', byNo.targetId === SHADOW, JSON.stringify(byNo))

  // 旧 targetId：目标是裸 wcId，未附着时只允许「报错要求先 attach」，绝不被改道去 #2 标签
  const rLegacy = await throwsWith(() => core.evalTargetJs('1', undefined, { kind: 'id', id: legacyTargetId }))
  check('H1-8 旧 targetId=2 未附着时报错（不静默改道命中 #2 标签）', rLegacy.threw && /未附着|attach/i.test(rLegacy.message), rLegacy.message)
  check('H1-9 旧 targetId=2 未附着时未命中 wc2，也未命中 #2 标签', legacyWc.__commands.length === 0 && byNo.targetId === SHADOW, `legacyCmds=${legacyWc.__commands.length}`)

  // 显式 attach 后旧 targetId 正常命中裸 wcId 2
  core.registerTabTarget({ no: 6, webContentsId: legacyTargetId, tabId: 'tab-legacy', origin: 'assistant' })
  core.attachExistingTarget(undefined, { kind: 'id', id: legacyTargetId })
  const byId = await core.evalTargetJs('1', undefined, { kind: 'id', id: legacyTargetId })
  check('H1-10 attach 后旧 targetId=2 命中裸 wcId 2', byId.targetId === legacyTargetId && byId.targetId !== byNo.targetId, JSON.stringify(byId))
}

console.log('\n================ H2. 按需 attach 范围收敛 ================')
{
  const t = setupTargets()
  // 主窗口 renderer：任何写法都不许附着 / eval
  G.stats.evaluateCalls = 0
  const r1 = await throwsWith(() => core.readTargetPage(undefined, { kind: 'id', id: MAIN }))
  check('H2-1 主窗口 renderer（type=window）按 id 引用必须报错', r1.threw, r1.message)
  check('H2-2 主窗口未被 attach、未被 eval', t.main.__attachCalls === 0 && t.main.__commands.length === 0 && G.stats.evaluateCalls === 0, `attach=${t.main.__attachCalls} cmds=${t.main.__commands.length}`)
  const r2 = await throwsWith(() => core.attachExistingTarget(undefined, { kind: 'id', id: MAIN }))
  check('H2-3 显式 mir_browser_attach 也不许把主窗口拖进来', r2.threw && t.main.__attachCalls === 0, r2.message)
  check('H2-4 主窗口不出现在 listBrowserTargets', core.listBrowserTargets().every((it) => it.targetId !== MAIN))

  // 未登记的 webview（wcId 存活、type=webview，但渲染侧没登记）
  const r3 = await throwsWith(() => core.evalTargetJs('1', undefined, { kind: 'id', id: OTHER }))
  check('H2-5 未登记的 webview 不许静默附着（要求先 attach）', r3.threw && /未附着|attach/i.test(r3.message), r3.message)
  check('H2-6 未登记 webview 未被 attach', t.other.__attachCalls === 0)

  // 已登记的 webview：允许按需补建（后台静默窗口池下线后，kind 恒为 'webview'）
  core.registerTabTarget({ no: 1, webContentsId: BANK, tabId: 'tab-bank', origin: 'assistant' })
  const res = await core.evalTargetJs('1+1', undefined, { kind: 'no', no: 1 })
  check('H2-7 已登记 webview 可按编号按需附着', res.targetId === BANK && t.bank.__attachCalls === 1, JSON.stringify(res))
  const listed = core.listBrowserTargets().find((it) => it.targetId === BANK)
  check('H2-8 listBrowserTargets 的 kind 恒为 webview、attached 正确', listed && listed.kind === 'webview' && listed.attached === true && listed.no === 1, JSON.stringify(listed))
}

console.log('\n================ M2. 登记通道加固 ================')
{
  const t = setupTargets()
  // 同一编号被顶替（webview 重载 / 标签重建）：旧 wc 的反向映射必须清掉
  core.registerTabTarget({ no: 5, webContentsId: BANK, tabId: 'tab-A' })
  core.registerTabTarget({ no: 5, webContentsId: OTHER, tabId: 'tab-B' })
  check('M2-1 编号被顶替后旧 wc 不再报出旧编号', core.tabNoOfWebContents(BANK) === null, String(core.tabNoOfWebContents(BANK)))
  check('M2-2 编号被顶替后新 wc 报出新 tabId', core.tabNoOfWebContents(OTHER) === 5 && core.tabIdOfWebContents(OTHER) === 'tab-B', `${core.tabNoOfWebContents(OTHER)}/${core.tabIdOfWebContents(OTHER)}`)
  check('M2-3 登记表里 #5 只有一个目标', core.listTabTargets().filter((r) => r.no === 5).length === 1 && core.resolveTabTargetSpec({ kind: 'no', no: 5 }) === OTHER)

  // 同一 wc 换编号：旧编号的正向映射与元数据必须清掉
  core.registerTabTarget({ no: 9, webContentsId: SHADOW, tabId: 'tab-C' })
  core.registerTabTarget({ no: 10, webContentsId: SHADOW, tabId: 'tab-D' })
  check('M2-4 同一 wc 换号后旧编号不再可解析', (await throwsWith(() => core.resolveTabTargetSpec({ kind: 'no', no: 9 }))).threw)
  check('M2-5 同一 wc 换号后新编号可解析且 tabId 更新', core.resolveTabTargetSpec({ kind: 'no', no: 10 }) === SHADOW && core.tabIdOfWebContents(SHADOW) === 'tab-D')

  // webContents 销毁 → 自动注销（unregisterByWebContentsId 真被调到）
  const doomed = stub.makeWc({ id: 777, type: 'webview', dom: '即将销毁', title: 'doomed' })
  core.registerTabTarget({ no: 11, webContentsId: 777, tabId: 'tab-doomed' })
  check('M2-6 登记后 #11 可解析', core.resolveTabTargetSpec({ kind: 'no', no: 11 }) === 777)
  doomed.destroy()
  check('M2-7 wc 销毁后映射被自动回收', core.tabNoOfWebContents(777) === null && (await throwsWith(() => core.resolveTabTargetSpec({ kind: 'no', no: 11 }))).threw)

  // 参数校验
  check('M2-8 缺编号登记不上（面板标签 no=null）', core.registerTabTarget({ no: null, webContentsId: BANK }).ok === false)
  check('M2-9 非法 wcId 登记不上', core.registerTabTarget({ no: 3, webContentsId: 0 }).ok === false)
  check('M2-10 非法编号写法报错', (await throwsWith(() => core.parseTabNo('#x'))).threw)

  // sender 校验：只有主窗口 renderer（顶层 window）能登记
  const mainWc = stub.makeWc({ id: 4242, type: 'window', dom: '主窗口', title: 'MIR' })
  const guestWc = stub.makeWc({ id: 4243, type: 'webview', dom: '网页', title: 'guest' })
  check('M2-11 未登记主窗口时一律拒绝（默认拒绝）', core.isTrustedTabRegisterSender(mainWc) === false)
  core.setMainWindowWebContentsId(mainWc.id)
  check('M2-12 主窗口 renderer 通过校验', core.isTrustedTabRegisterSender(mainWc) === true)
  check('M2-13 webview / 其他 renderer 被拒绝', core.isTrustedTabRegisterSender(guestWc) === false && core.isTrustedTabRegisterSender(null) === false && core.isTrustedTabRegisterSender({}) === false)
  check('M2-14 伪造 id 但类型不是 window 也被拒绝', core.isTrustedTabRegisterSender({ id: mainWc.id, getType: () => 'webview' }) === false)
  core.setMainWindowWebContentsId(null)
  check('M2-15 主窗口关闭（id=null）后恢复默认拒绝', core.isTrustedTabRegisterSender(mainWc) === false)
}

console.log('\n================ M1. 编号补齐幂等（不再依赖一次性 flag） ================')
{
  // 极简 electron store 替身 + 空 window（渲染层 store 只在调用时摸 window.electronAPI）
  const kv = new Map()
  globalThis.window = {
    electronAPI: {
      storeGet: async (key) => (kv.has(key) ? kv.get(key) : null),
      storeSet: async (key, value) => {
        kv.set(key, value)
      }
    }
  }
  const storeMod = require(storePath)
  storeMod.setActivePinia(storeMod.createPinia())
  const tabStore = storeMod.useTabStore()

  kv.set('projects', [{ id: 'p1' }])
  tabStore.paneTrees = { p1: { id: 'leaf-1', type: 'leaf', groupId: 'g1' } }
  tabStore.tabGroups = {
    p1: {
      g1: {
        id: 'g1',
        tabs: [
          { id: 't1', projectId: 'p1', type: 'terminal', title: 'A' },
          { id: 't2', projectId: 'p1', type: 'browser', title: 'B' }
        ],
        activeTabId: 't1'
      }
    }
  }
  await tabStore.backfillTabNumbers()
  const first = tabStore.tabGroups.p1.g1.tabs.map((t) => t.tabNo)
  check('M1-1 无编号的存量标签全部补齐', first.every((n) => typeof n === 'number' && n > 0) && new Set(first).size === 2, JSON.stringify(first))
  const seqAfterFirst = kv.get('tabNumberSeq')

  await tabStore.backfillTabNumbers()
  const second = tabStore.tabGroups.p1.g1.tabs.map((t) => t.tabNo)
  check('M1-2 幂等：二次运行不重发号', JSON.stringify(first) === JSON.stringify(second) && kv.get('tabNumberSeq') === seqAfterFirst, `${JSON.stringify(second)} seq=${kv.get('tabNumberSeq')}`)

  // 工作区存档恢复：tabGroups 整体替换，里面既有没有编号的老标签，也已有较大编号
  tabStore.tabGroups = {
    p1: {
      g1: {
        id: 'g1',
        tabs: [
          { id: 'x1', projectId: 'p1', type: 'terminal', title: 'X1' },
          { id: 'x2', projectId: 'p1', type: 'terminal', title: 'X2', tabNo: 50 }
        ],
        activeTabId: 'x1'
      }
    }
  }
  await tabStore.backfillTabNumbers()
  const restored = tabStore.tabGroups.p1.g1.tabs.map((t) => t.tabNo)
  check('M1-3 存档恢复后缺失编号被补上，已有序号不动且不撞号', restored[1] === 50 && typeof restored[0] === 'number' && restored[0] > 50 && new Set(restored).size === 2, JSON.stringify(restored))

  // flag 存在与否都不影响补齐（旧实现是 `if (done === true) return`）
  check('M1-4 store 不再写 tabNoBackfilled 标记', !kv.has('tabNoBackfilled'), String(kv.get('tabNoBackfilled')))
  kv.set('tabNoBackfilled', true)
  tabStore.tabGroups = {
    p1: { g1: { id: 'g1', tabs: [{ id: 'y1', projectId: 'p1', type: 'terminal', title: 'Y1' }], activeTabId: 'y1' } }
  }
  await tabStore.backfillTabNumbers()
  const withFlag = tabStore.tabGroups.p1.g1.tabs[0].tabNo
  check('M1-5 即使 tabNoBackfilled=true 也照常补齐（不再依赖一次性 flag）', typeof withFlag === 'number' && withFlag > 50, String(withFlag))
}

console.log('\n================ M3. 静态断言：不再有「必然失败」的登记调用 ================')
{
  function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, out)
      else if (/\.(ts|vue)$/.test(name)) out.push(full)
    }
    return out
  }
  const rendererFiles = walk(join(root, 'src/renderer/src'))
  const read = (p) => readFileSync(p, 'utf8')
  const callSites = rendererFiles.filter((f) => read(f).includes('assistantTabRegister('))

  check(
    'M3-1 BrowserPanel.vue 里已无 registerPanelTabTarget（no 恒为 null 的死调用已删）',
    !read(join(root, 'src/renderer/src/components/center/BrowserPanel.vue')).includes('registerPanelTabTarget')
  )
  check('M3-2 只剩 BrowserTab.vue 一个登记调用点', callSites.length === 1 && callSites[0].endsWith('BrowserTab.vue'), JSON.stringify(callSites.map((f) => f.replace(root, ''))))
  check(
    'M3-3 登记调用点带的是真实 tabNo（不是 no: null）',
    callSites.every((f) => /assistantTabRegister\(\{\s*no,/.test(read(f))) && callSites.every((f) => !/no:\s*null/.test(read(f)))
  )
}

console.log('\n================ M4. 首屏抓包闸（渲染侧）：AI 标签先挂 about:blank 再导航 ================')
/**
 * 「登记即附着」只有主进程做完了还不够：渲染侧必须在首屏导航**之前**拿到 attach 结果，
 * 否则 Network.enable 永远晚于首屏请求。本组锁死这条链路：
 * `open_web` 上闸 → BrowserTab 挂 about:blank → dom-ready 登记时带 attach: true
 * → IPC 返回（=主进程已附着）后才 navigate。
 */
{
  const readSrc = (p) => readFileSync(join(root, p), 'utf8')
  const browserTab = readSrc('src/renderer/src/components/center/BrowserTab.vue')
  const assistantBridgeSrc = readSrc('src/renderer/src/utils/assistantBridge.ts')

  // 闸模块本体：一次性消费、URL 不匹配不放行（用户自己开的标签永不被延迟）
  gate.__resetFirstLoadAttachGateForTest()
  check('M4-1 没上闸时 consume 一律 false（用户自己开的标签照旧直接加载）', gate.consumeFirstLoadAttachGate('https://user.example/a') === false)
  gate.armFirstLoadAttachGate('https://ai.example/page')
  check(
    'M4-2 上闸后只有同一个 URL 命中（归一化后比较）',
    gate.consumeFirstLoadAttachGate('https://ai.example/other') === false && gate.consumeFirstLoadAttachGate('https://ai.example/page') === true,
    '第一个（不同 URL）不得消费掉闸'
  )
  check('M4-3 挂牌是一次性的（同一个 URL 第二次不再放行）', gate.consumeFirstLoadAttachGate('https://ai.example/page') === false)

  check(
    'M4-4 BrowserTab 的 webview src 绑定首屏闸（闸未放开就是 about:blank，不提前发请求）',
    /:src="initialSrc"/.test(browserTab) &&
      /const initialSrc = firstLoadGatePending\.value \? 'about:blank' : initialUrl\.value/.test(browserTab)
  )
  check(
    'M4-5 dom-ready 登记时带 attach: true，并把 IPC 返回当作放行首屏导航的信号',
    /registerTabNo\(\{ attach: true, onSettled: releaseFirstLoadGate \}\)/.test(browserTab) &&
      /assistantTabRegister\(\{\s*\n\s*no,[\s\S]{0,400}\.\.\.\(opts\?\.attach \? \{ attach: true \} : \{\}\)/.test(browserTab)
  )
  check(
    'M4-6 闸未放开时 about:blank 抢跑导航被按住（onDomReady / ensureLoadedOnActivate 两处）',
    (browserTab.match(/!firstLoadGatePending\.value/g) || []).length >= 2
  )
  check(
    'M4-7 闸有兜底超时（登记 IPC 不回也不能把页面永久卡在空白页）',
    /FIRST_LOAD_GATE_TIMEOUT_MS/.test(browserTab) && /setTimeout\(releaseFirstLoadGate, FIRST_LOAD_GATE_TIMEOUT_MS\)/.test(browserTab)
  )
  check(
    'M4-8 open_web 在新建 AI 标签前先上闸（复用已有标签不导航，不需要闸）',
    (() => {
      const armAt = assistantBridgeSrc.indexOf('armFirstLoadAttachGate(url)')
      const addTabAt = assistantBridgeSrc.indexOf("tabStore.addTab(proj.id, 'browser'")
      return armAt > 0 && addTabAt > 0 && armAt < addTabAt
    })()
  )
  check(
    'M4-9 占位 about:blank 的会话历史会被清掉（「后退」不得退回空白页）',
    /clearHistory\?\.\(\)/.test(browserTab) && /clearPlaceholderHistoryOnce/.test(browserTab)
  )
}

console.log('\n================ D1. 真闸：直接调用 ipc.ts 注册的 assistant:tab-register 回调 ================')
/**
 * 这一组是本文件存在的理由：复验方删掉 ipc.ts:420/424 的 sender 校验后，旧用例仍全绿（假闸）。
 * 做法：用**真的** setupIpcHandlers() 把 handler 注册到假 ipcMain 上，再取出
 * `assistant:tab-register` / `assistant:tab-unregister` 的回调直接调用 —— 测的是 ipc.ts 里的
 * 实际调用点，而不是 isTrustedTabRegisterSender() 这个 helper。
 */
const TAB_REGISTER = 'assistant:tab-register'
const TAB_UNREGISTER = 'assistant:tab-unregister'
{
  stub.resetStub()
  core.__clearTabTargetsForTest()
  core.setupIpcHandlers()
  const tabRegister = G.ipcHandlers.get(TAB_REGISTER)
  const tabUnregister = G.ipcHandlers.get(TAB_UNREGISTER)
  check(
    'D1-0 setupIpcHandlers() 真的注册了 assistant:tab-register / tab-unregister',
    typeof tabRegister === 'function' && typeof tabUnregister === 'function'
  )

  const main = stub.makeWc({ id: 6001, type: 'window', dom: '主窗口 renderer', title: 'MIR' })
  const guest = stub.makeWc({ id: 6002, type: 'webview', dom: '银行页', title: 'guest' })
  const bank = stub.makeWc({ id: 6003, type: 'webview', dom: '银行页 DOM', title: '银行' })
  const other = stub.makeWc({ id: 6004, type: 'webview', dom: '其它 DOM', title: '其它' })
  core.setMainWindowWebContentsId(main.id)

  // 主窗口 sender：正常登记
  const okRes = await tabRegister({ sender: main }, { no: 1, webContentsId: bank.id, tabId: 'tab-bank' })
  check('D1-1 主窗口 renderer 作 sender → 正常登记', okRes && okRes.ok === true && okRes.no === 1 && core.tabNoOfWebContents(bank.id) === 1, JSON.stringify(okRes))

  // 非主窗口 sender：一律 {ok:false} 且登记表不变
  const badSenders = [
    ['webview guest（别人的 renderer）', guest],
    ['null sender', null],
    ['undefined sender', undefined],
    ['伪造 id 但类型是 webview', { id: main.id, getType: () => 'webview' }],
    ['伪造 id 且 id 不存在', { id: 999999, getType: () => 'window' }],
    ['空对象', {}],
    ['字符串 sender', 'main']
  ]
  const snapshot = () => JSON.stringify(core.listTabTargets())
  for (const [label, sender] of badSenders) {
    const beforeTable = snapshot()
    const res = await tabRegister({ sender }, { no: 2, webContentsId: other.id, tabId: 'tab-evil' })
    check(
      `D1-2 非主窗口 sender（${label}）登记被拒且登记表未变化`,
      res && res.ok === false && res.no === null && snapshot() === beforeTable && core.tabNoOfWebContents(other.id) === null,
      JSON.stringify({ res, before: beforeTable, after: snapshot() })
    )
  }
  check('D1-3 被拒后 #2 仍然不存在（没有静默塞进去）', core.listTabTargets().every((rec) => rec.no !== 2))

  // 注销通道同样要挡
  const unregGuest = await tabUnregister({ sender: guest }, 1)
  check(
    'D1-4 非主窗口 sender 注销被拒，且 #1 仍可解析（没被踢掉）',
    unregGuest && unregGuest.ok === false && core.resolveTabTargetSpec({ kind: 'no', no: 1 }) === bank.id,
    JSON.stringify(unregGuest)
  )
  const unregMain = await tabUnregister({ sender: main }, 1)
  check('D1-5 主窗口 sender 注销正常生效', unregMain && unregMain.ok === true && core.listTabTargets().every((rec) => rec.no !== 1), JSON.stringify(unregMain))

  // 主窗口关闭后（id=null）回到默认拒绝
  core.clearMainWindowWebContentsIdIfCurrent(main.id)
  const afterClosed = await tabRegister({ sender: main }, { no: 3, webContentsId: bank.id, tabId: 'tab-after-close' })
  check('D1-6 主窗口关闭后（id=null）即使 sender 是它本人也拒绝（默认拒绝）', afterClosed && afterClosed.ok === false)

  // 反例：把闸拿掉的旧实现（直接调 registerTabTarget）确实会被 guest 塞进去
  const legacy = core.registerTabTarget({ no: 3, webContentsId: bank.id, tabId: 'tab-legacy' })
  check(
    'D1-7 反例：无 sender 闸的直接调用确实能把条目塞进去（说明 D1 组真在验闸）',
    legacy.ok === true && core.tabNoOfWebContents(bank.id) === 3
  )
  core.unregisterTabTarget(3)
  core.setMainWindowWebContentsId(main.id)
}

console.log('\n================ D1b. 登记即附着（首屏抓包）：attach 标记必须在 IPC 返回前就绪 ================')
/**
 * 锁死一个已经丢失过的能力：旧 `openBackgroundTab` 在导航前就 `ensureAttached`
 * （Network.enable 已就位），所以首屏请求也进缓冲区；改成「先开标签 → 首次
 * mir_browser_* 才按需 attach」之后首屏请求抓不到。
 * 现在 AI 新建的标签在登记时带 `attach: true`，主进程必须：
 *   ① 在**本 IPC 返回前**就把 CDP 附着 + `Network.enable` 做完
 *      （渲染侧的闸据此放行首屏导航，见 renderer/utils/firstLoadAttachGate.ts）；
 *   ② 不带 attach 标记的登记（用户自己开的标签）绝不附着。
 */
{
  stub.resetStub()
  core.__clearTabTargetsForTest()
  // handler 已由 D1 的真实 setupIpcHandlers() 注册到假 ipcMain 上，这里直接用同一个回调
  const tabRegister = G.ipcHandlers.get(TAB_REGISTER)
  check('D1b-0 D1 注册的 assistant:tab-register 回调可用', typeof tabRegister === 'function')
  const main = stub.makeWc({ id: 6201, type: 'window', dom: '主窗口 renderer', title: 'MIR' })
  core.setMainWindowWebContentsId(main.id)

  // ① AI 新建标签：attach: true → 返回前已附着，且 Network.enable 已发出
  const aiTab = stub.makeWc({ id: 6202, type: 'webview', dom: '首屏页面', title: 'ai-tab' })
  const res = await tabRegister({ sender: main }, { no: 41, webContentsId: aiTab.id, tabId: 'tab-ai', origin: 'assistant', attach: true })
  const enableSent = aiTab.__commands.some((c) => c.method === 'Network.enable')
  check(
    'D1b-1 attach:true 登记返回时 CDP 已附着（attach 已调用 + Network.enable 已发出）',
    res && res.ok === true && res.attached === true && aiTab.__attachCalls === 1 && aiTab.__attached === true && enableSent,
    JSON.stringify({ res, attachCalls: aiTab.__attachCalls, attached: aiTab.__attached, cmds: aiTab.__commands.map((c) => c.method) })
  )
  check(
    'D1b-2 AI 标签进受控目标清单且标为 attached（mir_browser_targets 能看到）',
    core.listBrowserTargets().some((t) => t.targetId === aiTab.id && t.no === 41 && t.attached === true),
    JSON.stringify(core.listBrowserTargets())
  )
  check('D1b-3 附着不得多挂监听/多 attach一次（attachCalls 恒为 1）', aiTab.__attachCalls === 1, String(aiTab.__attachCalls))

  // ② 用户自己开的标签：不带 attach → 一次 attach 都不许发生
  const userTab = stub.makeWc({ id: 6203, type: 'webview', dom: '用户标签页', title: 'user-tab' })
  const res2 = await tabRegister({ sender: main }, { no: 42, webContentsId: userTab.id, tabId: 'tab-user' })
  check(
    'D1b-4 不带 attach 的登记（用户自己开的标签）绝不附着（仍走首次 mir_browser_* 按需 attach）',
    res2 && res2.ok === true && res2.attached === undefined && userTab.__attachCalls === 0 && userTab.__commands.length === 0 && core.tabNoOfWebContents(userTab.id) === 42,
    JSON.stringify({ res: res2, attachCalls: userTab.__attachCalls, cmds: userTab.__commands.map((c) => c.method) })
  )

  // ③ 闸口：非主窗口 sender 带 attach:true 也一律不得附着（attach 不能绕开 sender 校验）
  const evil = stub.makeWc({ id: 6204, type: 'webview', dom: '可疑标签页', title: 'evil' })
  const res3 = await tabRegister({ sender: evil }, { no: 43, webContentsId: evil.id, tabId: 'tab-evil', attach: true })
  check(
    'D1b-5 非主窗口 sender 带 attach:true 被拒且一次 attach 都没发生',
    res3 && res3.ok === false && evil.__attachCalls === 0 && evil.__commands.length === 0 && core.tabNoOfWebContents(evil.id) === null,
    JSON.stringify({ res: res3, attachCalls: evil.__attachCalls })
  )

  // ④ 反例：直接调 attachRegisteredTarget 之前先确认「未登记的 webview 不会被它附着」
  const unregistered = stub.makeWc({ id: 6205, type: 'webview', dom: '未登记', title: 'unreg' })
  const direct = await core.attachRegisteredTarget(unregistered.id)
  check(
    'D1b-6 直接调 attachRegisteredTarget 也拒绝未登记的 <webview>（不多给权限）',
    direct && direct.attached === false && unregistered.__attachCalls === 0,
    JSON.stringify({ direct, attachCalls: unregistered.__attachCalls })
  )

  // ⑤ 带 target 的 mir_browser_open（navigateTargetTab）：先 Network.enable 再 loadURL
  const navTab = stub.makeWc({ id: 6206, type: 'webview', dom: '导航目标', title: 'nav' })
  core.registerTabTarget({ no: 44, webContentsId: navTab.id, tabId: 'tab-nav', origin: 'assistant' })
  await core.navigateTargetTab('https://nav.example/page', undefined, { kind: 'no', no: 44 })
  const enableAt = navTab.__log.findIndex((e) => e.kind === 'cdp' && e.method === 'Network.enable')
  const loadAt = navTab.__log.findIndex((e) => e.kind === 'loadURL')
  check(
    'D1b-7 让已登记标签导航到新 URL 时先发 Network.enable 再 loadURL（新导航的首屏请求也抓得到）',
    enableAt >= 0 && loadAt > enableAt,
    JSON.stringify(navTab.__log)
  )

  core.__clearTabTargetsForTest()
}

console.log('\n================ D2. 登记目标必须真的是 <webview>（纵深防御） ================')
{
  const t = setupTargets() // main=MAIN(window) / bank / other / shadow
  const before = JSON.stringify(core.listTabTargets())
  const rMain = core.registerTabTarget({ no: 21, webContentsId: MAIN, tabId: 'tab-main' })
  check(
    'D2-1 主窗口 renderer（type=window）登记被明确拒绝',
    rMain.ok === false && rMain.error === 'not-webview' && typeof rMain.message === 'string' && rMain.message.length > 0,
    JSON.stringify(rMain)
  )
  check('D2-2 被拒后登记表完全没变', JSON.stringify(core.listTabTargets()) === before, before)
  check('D2-3 被拒后 #21 查不到、主窗口也没进登记表', core.isRegisteredWebContents(MAIN) === false && (await throwsWith(() => core.resolveTabTargetSpec({ kind: 'no', no: 21 }))).threw)

  const rMissing = core.registerTabTarget({ no: 22, webContentsId: 998877 })
  check('D2-4 不存在的 webContentsId 被明确拒绝', rMissing.ok === false && rMissing.error === 'webcontents-unavailable', JSON.stringify(rMissing))

  const dead = stub.makeWc({ id: 998878, type: 'webview', dom: '已销毁', title: 'dead' })
  dead.destroy()
  const rDead = core.registerTabTarget({ no: 23, webContentsId: 998878 })
  check('D2-5 已销毁的 webContents 被明确拒绝', rDead.ok === false && rDead.error === 'webcontents-unavailable', JSON.stringify(rDead))

  const rFrac = core.registerTabTarget({ no: 24, webContentsId: 902.5 })
  check('D2-6 非整数 webContentsId 被拒绝', rFrac.ok === false && rFrac.error === 'invalid-webcontents-id', JSON.stringify(rFrac))
  const rFracNo = core.registerTabTarget({ no: 24.5, webContentsId: BANK })
  check('D2-7 非整数编号被拒绝', rFracNo.ok === false && rFracNo.error === 'invalid-no', JSON.stringify(rFracNo))

  const rOk = core.registerTabTarget({ no: 25, webContentsId: BANK, tabId: 'tab-bank' })
  check(
    'D2-8 正常 <webview> 登记照旧 ok（带 tabId）',
    rOk.ok === true && rOk.no === 25 && rOk.error === undefined && core.tabIdOfWebContents(BANK) === 'tab-bank' && core.isRegisteredWebContents(BANK) === true,
    JSON.stringify(rOk)
  )
}

console.log('\n================ D3. 主窗口 id 只在「关的就是当前那个」时清空（顺序窗口期） ================')
{
  core.__clearTabTargetsForTest()
  const winA = stub.makeWc({ id: 6101, type: 'window', dom: '旧主窗口', title: 'A' })
  const winB = stub.makeWc({ id: 6102, type: 'window', dom: '新主窗口', title: 'B' })
  const bank = stub.makeWc({ id: 6103, type: 'webview', dom: '银行页 DOM', title: '银行' })
  const tabRegister = G.ipcHandlers.get(TAB_REGISTER)

  core.setMainWindowWebContentsId(winA.id)
  check('D3-1 建窗 A：A 是可信 sender', core.isTrustedTabRegisterSender(winA) === true && core.getMainWindowWebContentsId() === winA.id)

  // 顺序：新窗口先建（写入 B），旧窗口的 closed 后派发（清 A）
  core.setMainWindowWebContentsId(winB.id)
  core.clearMainWindowWebContentsIdIfCurrent(winA.id)
  check(
    'D3-2 旧窗口后关不得把新窗口的 id 清成 null',
    core.getMainWindowWebContentsId() === winB.id && core.isTrustedTabRegisterSender(winB) === true && core.isTrustedTabRegisterSender(winA) === false,
    String(core.getMainWindowWebContentsId())
  )

  // 端到端：走真 ipc 回调登记，仍然能成
  const res = await tabRegister({ sender: winB }, { no: 31, webContentsId: bank.id, tabId: 'tab-e2e' })
  check(
    'D3-3 顺序窗口期之后，编号登记仍然可用（端到端走真回调）',
    res && res.ok === true && core.tabNoOfWebContents(bank.id) === 31,
    JSON.stringify(res)
  )

  // 正常关闭：关的正是当前记录的窗口 → 清空
  core.clearMainWindowWebContentsIdIfCurrent(winB.id)
  check('D3-4 关的正是当前记录的窗口时才清空', core.getMainWindowWebContentsId() === null && core.isTrustedTabRegisterSender(winB) === false)
  core.clearMainWindowWebContentsIdIfCurrent(winB.id)
  check('D3-5 重复清空幂等（不抛、不误伤）', core.getMainWindowWebContentsId() === null)

  // 反例：旧实现的「closed 里无条件置 null」在同一序列下会把新窗口的登记永久打死
  core.__clearTabTargetsForTest()
  core.setMainWindowWebContentsId(winA.id)
  core.setMainWindowWebContentsId(winB.id)
  core.setMainWindowWebContentsId(null) // = 旧代码的 win.on('closed', () => setMainWindowWebContentsId(null))
  const legacyRes = await tabRegister({ sender: winB }, { no: 32, webContentsId: bank.id, tabId: 'tab-legacy' })
  check(
    'D3-6 反例：无条件清空会让新窗口的登记被拒（说明本组用例确实能捕获该缺陷）',
    legacyRes && legacyRes.ok === false && core.tabNoOfWebContents(bank.id) === null
  )
  core.__clearTabTargetsForTest()
}

console.log('\n================ D4. 显式 target 无法解析必须报错（不静默作用于上一次目标） ================')
{
  const badValues = ['', '   ', null, true, false, {}, [], 'abc', '#', '#0', '0', -1, 0, 3.9, NaN, Infinity, '3.9', '٣']
  const results = []
  for (const v of badValues) {
    const r = await throwsWith(() => bridgeMod.targetRefFromArgs({ target: v }))
    results.push({ value: typeof v === 'string' ? JSON.stringify(v) : String(v), threw: r.threw, message: r.message })
  }
  check('D4-1 所有非法 target 都报错（不再静默退化为上一次的目标）', results.every((x) => x.threw), JSON.stringify(results.filter((x) => !x.threw)))
  check('D4-2 报错信息里说明了期望格式 "#3" / "3" / 3', results.every((x) => /"#3"/.test(x.message) && /"3"/.test(x.message)), JSON.stringify(results.filter((x) => !/"#3"/.test(x.message))))

  check(
    'D4-3 合法写法照旧：#3 / 3 / 3 数字',
    JSON.stringify(bridgeMod.targetRefFromArgs({ target: '#3' })) === JSON.stringify({ kind: 'no', no: 3 }) &&
      JSON.stringify(bridgeMod.targetRefFromArgs({ target: '3' })) === JSON.stringify({ kind: 'no', no: 3 }) &&
      JSON.stringify(bridgeMod.targetRefFromArgs({ target: 3 })) === JSON.stringify({ kind: 'no', no: 3 })
  )
  check(
    'D4-4 target 缺失（undefined / 无该键）时不做编号解析（留给旧参数 targetId）',
    bridgeMod.targetRefFromArgs({}) === undefined && bridgeMod.targetRefFromArgs({ target: undefined }) === undefined
  )
  check(
    'D4-5 只传 targetId 的旧路径照旧 → {kind:id}',
    JSON.stringify(bridgeMod.targetRefFromArgs({ targetId: 5 })) === JSON.stringify({ kind: 'id', id: 5 }) &&
      JSON.stringify(bridgeMod.targetRefFromArgs({ target: undefined, targetId: 5 })) === JSON.stringify({ kind: 'id', id: 5 })
  )
  check(
    'D4-6 target 与 targetId 同时给时 target 优先（与 H1 语义一致）',
    JSON.stringify(bridgeMod.targetRefFromArgs({ target: '#7', targetId: 7 })) === JSON.stringify({ kind: 'no', no: 7 })
  )

  // 后台浏览器窗口池（默认目标）已下线：不带 target / targetId 时不再回退任何窗口，必须报错
  // 并提示先 mir_open_web 拿 #N（或 mir_browser_targets 查可用编号）；带 targetId 的旧路径照旧。
  const t = setupTargets()
  core.registerTabTarget({ no: 61, webContentsId: BANK, tabId: 'tab-bank', origin: 'assistant' })
  core.attachExistingTarget(BANK, undefined)
  const noTarget = await throwsWith(() => core.evalTargetJs('1', undefined, bridgeMod.targetRefFromArgs({})))
  check(
    'D4-7 无 target 不回退默认/后台窗口，改为报错提示先用 mir_open_web 拿 #N',
    noTarget.threw && /mir_open_web/.test(noTarget.message) && /mir_browser_targets/.test(noTarget.message),
    noTarget.message
  )
  const viaOldId = await core.readTargetPage(undefined, bridgeMod.targetRefFromArgs({ targetId: BANK }))
  check('D4-8 只传 targetId 的读页路径不受影响', viaOldId && viaOldId.targetId === BANK, JSON.stringify(viaOldId))
}

console.log('\n================ D5. parseTabNo 拒绝非整数（不再静默取整） ================')
{
  const r1 = await throwsWith(() => core.parseTabNo(3.9))
  check('D5-1 parseTabNo(3.9) 报错而不是取整成 #3', r1.threw && /"#3"/.test(r1.message), r1.message)
  const r2 = await throwsWith(() => core.parseTabNo('3.9'))
  check('D5-2 字符串 "3.9" 报错', r2.threw && /"#3"/.test(r2.message), r2.message)
  const r3 = await throwsWith(() => core.parseTabNo(0))
  check('D5-3 parseTabNo(0) 报错（0 不是合法编号）', r3.threw, r3.message)
  const r4 = await throwsWith(() => core.parseTabNo(-2))
  check('D5-4 parseTabNo(-2) 报错', r4.threw, r4.message)
  check(
    'D5-5 合法写法照旧：3 / "3" / "#3" / " #3 "',
    core.parseTabNo(3) === 3 && core.parseTabNo('3') === 3 && core.parseTabNo('#3') === 3 && core.parseTabNo(' #3 ') === 3
  )
  check(
    'D5-6 未指定（undefined / null / 空串）仍返回 undefined',
    core.parseTabNo(undefined) === undefined && core.parseTabNo(null) === undefined && core.parseTabNo('') === undefined
  )
  check('D5-7 错误信息里给出了期望格式', /"#3" \/ "3" \/ 3/.test(r1.message), r1.message)
}

console.log('\n================ O1. 归属硬隔离：默认只看/只操作 Mirai 自己的标签 ================')
/**
 * 需求背景：用户明确要求「用户自己的默认浏览器 / 浏览器项目里的标签必须严格区分开，
 * 不能与 assistant 的标签混在一起」。之前 `listBrowserTargets()` 只要 `getType()==='webview'`
 * 就列，把浏览器面板 / 独立网页 / 预览抽屉的 webview 全列了出来（`no:null, attached:false`）。
 * 本组锁死：
 *   ① 默认只列已登记且 origin='assistant' 的标签；
 *   ② `includeForeign:true` 才列 user / foreign 并标明 origin；
 *   ③ 默认拒绍按 target 操作非 assistant 标签（错误信息要提示 includeForeign）。
 */
{
  const t = setupTargets()
  const AI = 910
  const USER = 911
  const FOREIGN = 912
  const aiWc = stub.makeWc({ id: AI, type: 'webview', dom: 'Mirai 打开的页', title: 'ai-page' })
  const userWc = stub.makeWc({ id: USER, type: 'webview', dom: '用户自己的页', title: 'user-page' })
  const foreignWc = stub.makeWc({ id: FOREIGN, type: 'webview', dom: '浏览器面板/独立网页', title: 'foreign-page' })

  // Mirai 自建标签（带 origin）
  core.registerTabTarget({ no: 71, webContentsId: AI, tabId: 'tab-ai', origin: 'assistant' })
  // 用户自己新建的浏览器标签（显式 user）
  core.registerTabTarget({ no: 72, webContentsId: USER, tabId: 'tab-user', origin: 'user' })
  // 旧数据（不带 origin）：保守按 user 处理
  const LEGACY = 913
  stub.makeWc({ id: LEGACY, type: 'webview', dom: '旧数据标签', title: 'legacy' })
  core.registerTabTarget({ no: 73, webContentsId: LEGACY, tabId: 'tab-legacy' })
  // FOREIGN 完全未登记（浏览器面板 / 独立网页 / 预览抽屉）

  const def = core.listBrowserTargets()
  check(
    'O1-1 默认 listBrowserTargets 只包含 assistant 标签',
    def.length === 1 && def[0].targetId === AI && def[0].no === 71 && def[0].origin === 'assistant' && def[0].assistantOwned === true,
    JSON.stringify(def)
  )
  check(
    'O1-2 默认不列用户自建标签 / 旧数据标签 / 未登记 webview',
    def.every((it) => it.targetId !== USER && it.targetId !== LEGACY && it.targetId !== FOREIGN),
    JSON.stringify(def.map((it) => it.targetId))
  )
  check(
    'O1-3 未登记 webview 不再以 no:null 泄漏到默认清单里',
    !def.some((it) => it.no === null),
    JSON.stringify(def.map((it) => ({ no: it.no, id: it.targetId })))
  )

  const withForeign = core.listBrowserTargets({ includeForeign: true })
  const byId = new Map(withForeign.map((it) => [it.targetId, it]))
  check(
    'O1-4 includeForeign:true 时才把 user / 旧数据 / foreign 一并列出并标明 origin',
    byId.get(AI)?.origin === 'assistant' &&
      byId.get(USER)?.origin === 'user' &&
      byId.get(LEGACY)?.origin === 'user' &&
      byId.get(FOREIGN)?.origin === 'foreign' &&
      byId.get(FOREIGN)?.no === null &&
      byId.get(FOREIGN)?.assistantOwned === false,
    JSON.stringify(withForeign)
  )
  check('O1-5 主窗口 renderer 即使 includeForeign 也不列', withForeign.every((it) => it.targetId !== MAIN))

  // 默认拒绍按 target 操作非 assistant 标签
  const rUser = await throwsWith(() => core.readTargetPage(undefined, { kind: 'no', no: 72 }))
  check(
    'O1-6 默认拒绍读取用户自建标签（错误信息提示 includeForeign）',
    rUser.threw && /includeForeign/.test(rUser.message) && /origin=user/.test(rUser.message),
    rUser.message
  )
  check('O1-7 被拒后用户标签未被 attach、未被 eval', userWc.__attachCalls === 0 && userWc.__commands.length === 0, `attach=${userWc.__attachCalls} cmds=${userWc.__commands.length}`)

  const rLegacy = await throwsWith(() => core.readTargetPage(undefined, { kind: 'no', no: 73 }))
  check('O1-8 旧数据（缺 origin）保守按 user 处理，默认也被拒', rLegacy.threw && /includeForeign/.test(rLegacy.message), rLegacy.message)

  const rForeign = await throwsWith(() => core.evalTargetJs('1', undefined, { kind: 'id', id: FOREIGN }))
  check('O1-9 未登记 webview（foreign）默认也被拒', rForeign.threw, rForeign.message)
  const rForeignWide = await throwsWith(() =>
    core.evalTargetJs('1', undefined, { kind: 'id', id: FOREIGN }, { includeForeign: true })
  )
  check(
    'O1-9b 即使 includeForeign:true，未登记 webview 仍不可 eval（登记闸不得被放开）',
    rForeignWide.threw && /未附着|attach/i.test(rForeignWide.message),
    rForeignWide.message
  )
  check('O1-10 被拒的 foreign webview 未被 attach / eval', foreignWc.__attachCalls === 0 && foreignWc.__commands.length === 0)

  const rAttach = await throwsWith(() => core.attachExistingTarget(undefined, { kind: 'no', no: 72 }))
  check('O1-11 显式 attach 也不得把用户标签拖进来', rAttach.threw && /includeForeign/.test(rAttach.message), rAttach.message)

  // 显式 includeForeign:true（= 用户明确要求）才放行
  const readUser = await core.readTargetPage(undefined, { kind: 'no', no: 72 }, { includeForeign: true })
  check('O1-12 传 includeForeign:true 后才允许读取用户标签', readUser && readUser.targetId === USER, JSON.stringify(readUser))
  const readAi = await core.readTargetPage(undefined, { kind: 'no', no: 71 })
  check('O1-13 Mirai 自己的标签不传 includeForeign 也能正常读', readAi && readAi.targetId === AI, JSON.stringify(readAi))

  // 无归属信息时绝不当作 assistant（保守）
  check('O1-14 未登记 wc 的归属恒为 foreign', core.tabOriginOfWebContents(FOREIGN) === 'foreign')
  check('O1-15 登记时缺 origin 默认落为 user（不静默升为 assistant）', core.listTabTargets().find((r) => r.no === 73)?.origin === 'user', JSON.stringify(core.listTabTargets()))
  core.__clearTabTargetsForTest()
}

console.log('\n================ 汇总 ================')
console.log(`用例数：${pass + fail}，通过：${pass}，失败：${fail}`)
if (fail > 0) {
  console.log(`失败用例：\n  - ${failures.join('\n  - ')}`)
}
rmSync(work, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
