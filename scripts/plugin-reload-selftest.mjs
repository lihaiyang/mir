#!/usr/bin/env node
/**
 * 单插件热 reload 自测（纯 Node + stub electron，不启动 Electron）。
 *
 * 覆盖：
 *   1. 源码锚定：reloadPlugin 导出 / query-bust URL（?v=&r=&t=）/ activate 抛错清理 /
 *      协议与入口（shared types、ipc、preload、App.vue、PluginManager.vue、i18n 双语齐平、package.json script）
 *   2. 行为断言（stub electron + esbuild bundle src/main/plugins.ts + 真实 ESM fixture 插件）：
 *      2a 初始加载 → reload 换新（v1 → v2，query-bust 每次不同 URL）
 *      2b teardown 清理顺序：deactivate → onDispose LIFO → timers 清 → abort signal + disposed → handler 替换
 *      2c 旧 ctx 闸门：isDisposed / signal.aborted / ipc 注册抛错 / notify no-op / assistant/browser 失败返回
 *      2d activate 抛错不残留 handler，且 R1 内存回滚重新激活旧模块
 *      2e manifest 非法不 teardown 旧实例
 *      2f 首次加载即失败无残留
 *      2g 并发锁 busy
 *      2h 未启用插件 reload 不激活
 *      2i R2 .versions 快照恢复（R1 失败时）
 *      2j 结果对象字段 / createMainContext 新字段
 *   3. 变异自证：
 *      3a 去掉 removeHandler → reload 失败（second handler）且旧 handler 仍生效
 *      3b 去掉 query-bust（固定 URL）→ 同版本改写代码后仍返回 v1
 *      3c 去掉 activate 失败时的 cleanup → 半途注册的 handler 残留
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-reload-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* -------------------------------------------------------------------------- */
/* stub electron                                                              */
/* -------------------------------------------------------------------------- */

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = process.env.MIR_RELOAD_SELFTEST_UD || mkdtempSync(join(tmpdir(), 'mir-plugin-reload-ud-'))
const noop = () => {}
const handlers = new Map()
const listeners = new Map()
const ipcMain = {
  handle(ch, fn) {
    if (handlers.has(ch)) throw new Error('Attempted to register a second handler for ' + ch)
    handlers.set(ch, fn)
  },
  removeHandler(ch) { handlers.delete(ch) },
  on(ch, fn) {
    const arr = listeners.get(ch) || []
    arr.push(fn)
    listeners.set(ch, arr)
  },
  removeAllListeners(ch) { listeners.delete(ch) }
}
globalThis.__MIR_RELOAD_STUB = { ipc: ipcMain, handlers, listeners, userData }
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  on: noop,
  whenReady: () => Promise.resolve(),
  isPackaged: false
}
module.exports = {
  app,
  BrowserWindow: class {
    static getFocusedWindow() { return null }
    static getAllWindows() { return [] }
  },
  ipcMain,
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
  },
  webContents: { getAllWebContents: () => [], fromId: () => undefined },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { static isSupported() { return false } show() {} on() {} },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  }
}
`
)

/** 打包 src/main/plugins.ts（可选变异），相对 import 改写为绝对路径以便从临时目录打包。 */
function bundlePlugins({ tag, mutate }) {
  const src = readFileSync(join(root, 'src/main/plugins.ts'), 'utf8')
  const mutated = mutate ? mutate(src) : src
  if (mutate && mutated === src) {
    throw new Error(`mutation "${tag}" did not change source`)
  }
  const mainDir = join(root, 'src/main')
  const rewritten = mutated.replace(/(from\s+['"])(\.\.?\/[^'"]+)(['"])/g, (_m, a, spec, b) => {
    return `${a}${resolve(mainDir, spec)}${b}`
  })
  const tsPath = join(work, `plugins-${tag}.ts`)
  writeFileSync(tsPath, rewritten)
  const entryPath = join(work, `entry-${tag}.ts`)
  writeFileSync(
    entryPath,
    `export * from ${JSON.stringify(tsPath)}\nexport { getStore } from ${JSON.stringify(join(root, 'src/main/store.ts'))}\n`
  )
  const outFile = join(work, `bundle-${tag}.cjs`)
  execFileSync(
    esbuild,
    [
      entryPath,
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${outFile}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  return outFile
}

/* -------------------------------------------------------------------------- */
/* fixture helpers                                                            */
/* -------------------------------------------------------------------------- */

function makeFixtureEnv() {
  const ud = mkdtempSync(join(work, 'ud-'))
  const logFile = join(ud, 'events.log')
  const tickBase = join(ud, 'ticks')
  writeFileSync(logFile, '')
  process.env.MIR_RELOAD_SELFTEST_UD = ud
  process.env.MIR_RELOAD_SELFTEST_LOG = logFile
  process.env.MIR_RELOAD_SELFTEST_TICK = tickBase
  return { ud, logFile, tickBase }
}

function writePlugin(ud, id, { version = '1.0.0', mainMain = 'main.mjs', body } = {}) {
  const dir = join(ud, 'plugins', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, name: id, version, mainMain }, null, 2))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version, type: 'module' }, null, 2))
  if (body !== undefined) writeFileSync(join(dir, mainMain), body)
  return dir
}

/** 标准 fixture：注册 ping handler、两个 onDispose、一个 interval、监听 abort、记录事件日志。 */
const bodyV = (label) => `import { appendFileSync, writeFileSync, readFileSync } from 'node:fs'
export async function activate(ctx) {
  const log = (e) => appendFileSync(process.env.MIR_RELOAD_SELFTEST_LOG, e + '\\n')
  ;(globalThis.__MIR_RELOAD_CTXS = globalThis.__MIR_RELOAD_CTXS || []).push(ctx)
  ctx.ipc.registerHandler('ping', () => ${JSON.stringify(label)})
  ctx.onDispose(() => log('dispose-1'))
  ctx.onDispose(() => log('dispose-2'))
  ctx.timers.setInterval(() => {
    const f = process.env.MIR_RELOAD_SELFTEST_TICK + '-' + ${JSON.stringify(label)}
    let cur = 0
    try { cur = Number(readFileSync(f, 'utf8')) || 0 } catch {}
    writeFileSync(f, String(cur + 1))
  }, 20)
  ctx.signal.addEventListener('abort', () => log('aborted'))
  log('activated-${label}')
}
export async function deactivate(ctx) {
  appendFileSync(process.env.MIR_RELOAD_SELFTEST_LOG, 'deactivate\\n')
}
`

/** activate 注册一个 handler 后抛错（用于 activate 半途失败 / 回滚用例） */
const bodyHalfThrow = (label = 'half') => `import { appendFileSync } from 'node:fs'
export async function activate(ctx) {
  ctx.ipc.registerHandler('half', () => 'half')
  ctx.onDispose(() => appendFileSync(process.env.MIR_RELOAD_SELFTEST_LOG, 'dispose-half\\n'))
  throw new Error('boom-${label}')
}
export async function deactivate() {}
`

/** 只能被激活一次的模块（用于让 R1 内存重激活失败，逼出 R2 .versions 快照恢复） */
const bodyOnceFail = (label) => `import { appendFileSync } from 'node:fs'
let activatedOnce = false
export async function activate(ctx) {
  if (activatedOnce) throw new Error('cannot re-activate')
  activatedOnce = true
  ctx.ipc.registerHandler('ping', () => ${JSON.stringify(label)})
  appendFileSync(process.env.MIR_RELOAD_SELFTEST_LOG, 'activated-${label}\\n')
}
export async function deactivate() {}
`

const invoke = (stub, ch, ...args) => {
  const fn = stub.handlers.get(ch)
  if (!fn) throw new Error(`No handler registered for ${ch}`)
  return fn({}, ...args)
}

const readLog = (logFile) => readFileSync(logFile, 'utf8').split('\n').filter(Boolean)

function readTick(tickBase, label) {
  try {
    return Number(readFileSync(`${tickBase}-${label}`, 'utf8')) || 0
  } catch {
    return 0
  }
}

/* -------------------------------------------------------------------------- */
/* 1. 源码锚定                                                                */
/* -------------------------------------------------------------------------- */

async function runSourceAnchors() {
  const pluginsSrc = readFileSync(join(root, 'src/main/plugins.ts'), 'utf8')
  const sharedSrc = readFileSync(join(root, 'src/shared/plugins.ts'), 'utf8')
  const ipcSrc = readFileSync(join(root, 'src/main/ipc.ts'), 'utf8')
  const preloadSrc = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  const appVue = readFileSync(join(root, 'src/renderer/src/App.vue'), 'utf8')
  const managerVue = readFileSync(join(root, 'src/renderer/src/components/PluginManager.vue'), 'utf8')
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

  check('1a plugins.ts 导出 reloadPlugin', /export async function reloadPlugin\(\s*pluginId: string\s*\): Promise<PluginReloadResult>/.test(pluginsSrc))
  check(
    '1b query-bust URL 含 ?v=&r=&t=（r 自增序号）',
    pluginsSrc.includes('`${baseUrl}?v=${encodeURIComponent(record.manifest.version)}&r=${++pluginReloadSeq}&t=${Date.now()}`')
  )
  check('1c activate 抛错路径有 cleanupMainContextParts', /catch \(err\) \{\s*\n\s*\/\/ activate 半途抛错[\s\S]{0,160}cleanupMainContextParts\(pluginId, parts\)/.test(pluginsSrc))
  check('1d teardown 顺序：disposables 逆序（LIFO）+ timers + abort + disposed + removeHandler', /for \(let i = parts\.disposables\.length - 1; i >= 0; i--\)/.test(pluginsSrc) && pluginsSrc.includes('parts.abortController?.abort()') && pluginsSrc.includes('parts.markDisposed?.()') && pluginsSrc.includes('ipcMain.removeHandler(ch)'))
  check('1e 失败回滚三级函数存在', pluginsSrc.includes('reactivatePreviousModule(') && pluginsSrc.includes('restoreArchivedVersionToActive(') && pluginsSrc.includes("rendererAction: 'unload'"))
  check('1f 并发锁 pluginOps 覆盖 reload/install/uninstall/enable/disable/switch-version', pluginsSrc.includes("beginPluginOp(cleanId, 'reload')") && pluginsSrc.includes("beginPluginOp(pluginId, 'uninstall')") && pluginsSrc.includes("beginPluginOp(pluginId, 'switch-version')") && pluginsSrc.includes("beginPluginOp(pluginId, op)"))
  check('1g shared types：PluginChangeAction 含 reload + PluginReloadResult 导出', /PluginChangeAction = .*'reload'/.test(sharedSrc) && /export interface PluginReloadResult \{/.test(sharedSrc) && /rendererAction\?: 'reload' \| 'unload'/.test(sharedSrc))
  check('1h ipc.ts 注册 plugin:reload', ipcSrc.includes("ipcMain.handle('plugin:reload'"))
  check('1i preload 暴露 pluginReload', preloadSrc.includes('pluginReload:') && preloadSrc.includes("ipcRenderer.invoke('plugin:reload'"))
  check('1j App.vue 处理 action === reload（reload / unload 分支）', appVue.includes("payload.action === 'reload'") && appVue.includes('unloadRendererPlugin(payload.pluginId)'))
  check('1k PluginManager.vue 使用 pluginReload 且新增 per-plugin 动作', managerVue.includes('window.electronAPI.pluginReload(') && managerVue.includes('reloadOne(p)'))
  check('1l PluginManager.vue 未新增 isEntryInstallBusy(entry.id) 字面量（保住 install-queue 1b 的 5 处断言）', (managerVue.match(/:disabled="isEntryInstallBusy\(entry\.id\)"/g) || []).length === 5)
  check('1m i18n 双语齐平（plugins.reloadOne.*）', Boolean(en.plugins?.reloadOne?.label && en.plugins?.reloadOne?.done && zh.plugins?.reloadOne?.label && zh.plugins?.reloadOne?.done))
  check('1n package.json 有 plugin-reload:selftest script', typeof pkg.scripts['plugin-reload:selftest'] === 'string')
  check(
    '1o 保住 install-queue 1g/1e 锚定：beginPluginInstall 调用 2 处、withPluginStateLock >= 5',
    (pluginsSrc.match(/if \(!beginPluginInstall\(manifest\.id\)\)/g) || []).length === 2 &&
      (pluginsSrc.match(/await withPluginStateLock\(/g) || []).length >= 5
  )
  check(
    '1p M1：reload 路径下 mainMain 无可调用 activate 按失败处理（进入回滚链）',
    pluginsSrc.includes('failure = `main entry "${record.manifest.mainMain}" exported no activate()`') &&
      /else \{\s*\n\s*\/\/ M1：/.test(pluginsSrc)
  )
  const hasLiteral = (lit) => pluginsSrc.includes(lit)
  check(
    '1q N6：相对子模块 warning 覆盖 from / import() / side-effect import / require()',
    hasLiteral(String.raw`/\bfrom\s*['"]\.\.?\//.test(src)`) &&
      hasLiteral(String.raw`/\bimport\s*\(\s*['"]\.\.?\//.test(src)`) &&
      hasLiteral(String.raw`/\bimport\s+['"]\.\.?\//.test(src)`) &&
      hasLiteral(String.raw`/\brequire\s*\(\s*['"]\.\.?\//.test(src)`)
  )
  check('1r N2：R1 部分 channel 丢失写入 warnings（restored x/y IPC channels; missing）', pluginsSrc.includes('IPC channels; missing: '))
  check('1s N3：reload 成功 / R2 恢复后同步 store version（persistPluginStateVersion）', pluginsSrc.includes('async function persistPluginStateVersion(') && (pluginsSrc.match(/await persistPluginStateVersion\(/g) || []).length >= 2)
  check('1t N4/N5：PluginManager reloadOne 有 catch；全局 reload 汇总失败；按钮对 disabled 隐藏', managerVue.includes("t('plugins.reloadOne.failed'") && (managerVue.match(/catch \(err: any\)/g) || []).length >= 1 && managerVue.includes('reloadSomeFailed') && /v-if="p\.enabled"[\s\S]{0,200}reloadOne\(p\)/.test(managerVue))
}

/* -------------------------------------------------------------------------- */
/* 2. 行为断言（baseline）                                                    */
/* -------------------------------------------------------------------------- */

async function runBaseline() {
  const env = makeFixtureEnv()
  globalThis.__MIR_RELOAD_CTXS = []
  const bundle = bundlePlugins({ tag: 'base' })
  const mod = require(bundle)
  const stub = globalThis.__MIR_RELOAD_STUB
  const id = 'com.test.demo'
  const ping = `plugin:${id}:ping`

  writePlugin(env.ud, id, { version: '1.0.0', body: bodyV('v1') })
  await mod.initMainPlugins()

  check('2a-1 初始加载成功（getLoadedPlugins 含 demo）', mod.getLoadedPlugins().includes(id))
  check('2a-2 初始 handler 生效（ping → v1）', invoke(stub, ping) === 'v1')

  const oldHandler = stub.handlers.get(ping)
  const oldCtx = globalThis.__MIR_RELOAD_CTXS[0]
  check('2a-3 初始 ctx 字段（pluginId / version / isDisposed / signal / timers）', oldCtx.pluginId === id && oldCtx.version === '1.0.0' && oldCtx.isDisposed() === false && oldCtx.signal?.aborted === false && typeof oldCtx.timers?.setInterval === 'function')

  // 等待 v1 timer 跑起来
  await sleep(70)
  const v1TicksBefore = readTick(env.tickBase, 'v1')
  check('2b-1 v1 timer 正在跑', v1TicksBefore > 0, `ticks=${v1TicksBefore}`)

  // 改写插件为 v2（新版本号 + 新代码）
  writePlugin(env.ud, id, { version: '1.1.0', body: bodyV('v2') })
  const logBeforeReload = readLog(env.logFile).length
  const res = await mod.reloadPlugin(id)

  check('2a-4 reload 成功且结果对象字段齐全', res.success === true && res.pluginId === id && res.version === '1.1.0' && res.reloadedMain === true && res.rolledBack === undefined, JSON.stringify(res))
  const storedAfterReload = mod.getStore().get('plugins')?.[id]
  check('2a-4b N3：reload 成功把 version 写回 store', storedAfterReload?.version === '1.1.0', JSON.stringify(storedAfterReload))
  check('2a-5 reload 后新 handler 生效（ping → v2）', invoke(stub, ping) === 'v2', invoke(stub, ping))
  const newHandler = stub.handlers.get(ping)
  check('2a-6 handler 已替换（旧 handler 不再响应）', newHandler !== oldHandler)

  const afterLines = readLog(env.logFile).slice(logBeforeReload)
  check(
    '2b-2 teardown 清理顺序：deactivate → dispose LIFO(2,1) → aborted → activated-v2',
    JSON.stringify(afterLines.slice(0, 5)) === JSON.stringify(['deactivate', 'dispose-2', 'dispose-1', 'aborted', 'activated-v2']),
    JSON.stringify(afterLines)
  )

  const v1TicksAfterReload = readTick(env.tickBase, 'v1')
  await sleep(90)
  const v1TicksLater = readTick(env.tickBase, 'v1')
  const v2TicksLater = readTick(env.tickBase, 'v2')
  check('2b-3 旧 timer 已被清除（v1 tick 不再增长）', v1TicksLater === v1TicksAfterReload, `${v1TicksAfterReload} -> ${v1TicksLater}`)
  check('2b-4 新 timer 正常工作（v2 tick 增长）', v2TicksLater > 0, `v2=${v2TicksLater}`)

  check('2c-1 旧 ctx 已标记 disposed 且 signal 已 abort', oldCtx.isDisposed() === true && oldCtx.signal.aborted === true)
  let threw = false
  try {
    oldCtx.ipc.registerHandler('late', () => 1)
  } catch {
    threw = true
  }
  check('2c-2 disposed 后 ipc.registerHandler 抛错', threw)
  let notifyThrew = false
  try {
    oldCtx.notify('late')
  } catch {
    notifyThrew = true
  }
  check('2c-3 disposed 后 notify no-op（不抛错）', !notifyThrew)
  const bg = await oldCtx.assistant.dispatchBackground({ goal: 'g', prompt: 'p' })
  check('2c-4 disposed 后 assistant.dispatchBackground 失败返回', bg.ok === false && /disposed/.test(bg.error || ''), JSON.stringify(bg))
  let browserRejected = false
  try {
    await oldCtx.browser.listTargets()
  } catch (e) {
    browserRejected = /disposed/.test(String(e && e.message))
  }
  check('2c-5 disposed 后 browser.listTargets 抛错', browserRejected)
  const lateTimer = oldCtx.timers.setTimeout(() => {}, 10)
  check('2c-6 disposed 后 timers 不再创建句柄', lateTimer === undefined)

  /* ---- 2d activate 抛错不残留 handler + R1 内存回滚 ---- */
  writePlugin(env.ud, id, { version: '2.0.0', body: bodyHalfThrow('v3') })
  const logBeforeFail = readLog(env.logFile).length
  const failRes = await mod.reloadPlugin(id)
  check('2d-1 activate 抛错 → success:false + rolledBack:true + rolledBackTo 上一版', failRes.success === false && failRes.rolledBack === true && failRes.rolledBackTo === '1.1.0' && /boom-v3/.test(failRes.error || ''), JSON.stringify(failRes))
  check('2d-2 半途注册的 handler 被清理（无 plugin:demo:half 残留）', !stub.handlers.has(`plugin:${id}:half`))
  check('2d-3 半途注册的 onDispose 也被执行', readLog(env.logFile).slice(logBeforeFail).includes('dispose-half'))
  check('2d-4 R1 回滚后旧模块重新激活（ping → v2）', invoke(stub, ping) === 'v2', invoke(stub, ping))
  check('2d-5 回滚后 loadedPlugins 仍含 demo', mod.getLoadedPlugins().includes(id))

  /* ---- 2e manifest 非法不 teardown 旧实例 ---- */
  writeFileSync(join(env.ud, 'plugins', id, 'plugin.json'), '{ broken json')
  const badRes = await mod.reloadPlugin(id)
  check('2e-1 manifest 非法 → success:false 且不动旧实例', badRes.success === false && /not found or plugin\.json is invalid/.test(badRes.error || ''), JSON.stringify(badRes))
  check('2e-2 manifest 非法后旧 handler 仍生效', invoke(stub, ping) === 'v2')
  // 恢复有效 manifest + v2 代码
  writePlugin(env.ud, id, { version: '1.1.0', body: bodyV('v2') })

  /* ---- 2f 首次加载即失败无残留 ---- */
  writePlugin(env.ud, 'com.test.broken', { version: '1.0.0', body: bodyHalfThrow('broken') })
  await mod.initMainPlugins()
  check('2f-1 首次加载即失败的插件不进 loadedPlugins', !mod.getLoadedPlugins().includes('com.test.broken'))
  check('2f-2 首次加载即失败不残留 handler', !stub.handlers.has('plugin:com.test.broken:half') && !stub.handlers.has('plugin:com.test.broken:ping'))

  /* ---- 2g 并发锁 busy ---- */
  const p1 = mod.reloadPlugin(id)
  const p2 = mod.reloadPlugin(id)
  const [r1, r2] = await Promise.all([p1, p2])
  check('2g-1 并发 reload：第一个成功', r1.success === true, JSON.stringify(r1))
  check('2g-2 并发 reload：第二个返回 busy', r2.success === false && /busy/.test(r2.error || ''), JSON.stringify(r2))

  /* ---- 2h 未启用插件 reload 不激活 ---- */
  await mod.setPluginEnabled(id, false)
  check('2h-1 禁用后 handler 被移除', !stub.handlers.has(ping))
  const disabledRes = await mod.reloadPlugin(id)
  check('2h-2 未启用插件 reload：success:true 但 reloadedMain:false 且不激活', disabledRes.success === true && disabledRes.reloadedMain === false && !stub.handlers.has(ping) && !mod.getLoadedPlugins().includes(id), JSON.stringify(disabledRes))
  await mod.setPluginEnabled(id, true)
  check('2h-3 重新启用后 handler 恢复（ping → v2）', invoke(stub, ping) === 'v2')

  /* ---- 2i R2 .versions 快照恢复（R1 失败时） ---- */
  const r2id = 'com.test.r2'
  const r2ping = `plugin:${r2id}:ping`
  const r2dir = writePlugin(env.ud, r2id, { version: '1.0.0', body: bodyV('r2-v1') })
  await mod.initMainPlugins()
  check('2i-1 r2 初始加载（r2-v1）', invoke(stub, r2ping) === 'r2-v1')
  // 手工制造 .versions 快照（1.0.0-1000）
  const snapDir = join(env.ud, 'plugins', '.versions', r2id, '1.0.0-1000')
  mkdirSync(snapDir, { recursive: true })
  cpSync(r2dir, snapDir, { recursive: true })
  // 换成「只能激活一次」的 v2：首次 reload 成功，第二次激活会抛错（让 R1 失败）
  writePlugin(env.ud, r2id, { version: '2.0.0', body: bodyOnceFail('r2-v2') })
  const r2v2 = await mod.reloadPlugin(r2id)
  check('2i-2 r2 reload 到 v2 成功', r2v2.success === true && invoke(stub, r2ping) === 'r2-v2', JSON.stringify(r2v2))
  // 写坏 active（v3 抛错）
  writePlugin(env.ud, r2id, { version: '3.0.0', body: bodyHalfThrow('r2-v3') })
  const r2res = await mod.reloadPlugin(r2id)
  check('2i-3 R1 失败后走 R2 快照恢复：rolledBackTo = 1.0.0', r2res.success === false && r2res.rolledBack === true && r2res.rolledBackTo === '1.0.0', JSON.stringify(r2res))
  check('2i-4 R2 恢复后 handler 返回快照版本（r2-v1）', invoke(stub, r2ping) === 'r2-v1', invoke(stub, r2ping))
  check('2i-5 R2 恢复后 loadedPlugins 含 r2', mod.getLoadedPlugins().includes(r2id))
  const storedR2 = mod.getStore().get('plugins')?.[r2id]
  check('2i-6 N3：R2 恢复后把 version/installedAt 同步回 store', storedR2?.version === '1.0.0' && typeof storedR2?.installedAt === 'string', JSON.stringify(storedR2))

  /* ---- 2j createMainContext 新字段 / timers 登记 ---- */
  const ctxDir = join(work, 'ctx-dir')
  mkdirSync(ctxDir, { recursive: true })
  writeFileSync(join(ctxDir, 'package.json'), '{}')
  const parts = mod.createMainContext('com.test.ctx', ctxDir, { version: '9.9.9' })
  check('2j-1 createMainContext 新字段', parts.ctx.pluginId === 'com.test.ctx' && parts.ctx.version === '9.9.9' && parts.ctx.isDisposed() === false && parts.ctx.signal?.aborted === false)
  const h = parts.ctx.timers.setTimeout(() => {}, 1000)
  check('2j-2 ctx.timers 登记句柄', parts.timerHandles.has(h))
  parts.ctx.timers.clearTimeout(h)
  check('2j-3 ctx.timers.clearTimeout 注销句柄', !parts.timerHandles.has(h))

  /* ---- 2k M1：新版入口不导出 activate → 按失败处理并回滚到旧实例 ---- */
  const noactId = 'com.test.noact'
  const noactPing = `plugin:${noactId}:ping`
  writePlugin(env.ud, noactId, { version: '1.0.0', body: bodyV('noact-v1') })
  await mod.initMainPlugins()
  check('2k-1 noact 初始加载（noact-v1）', invoke(stub, noactPing) === 'noact-v1')
  writePlugin(env.ud, noactId, {
    version: '2.0.0',
    body: "export const activate = 'not-a-function'\nexport function notActivate() {}\n"
  })
  const noactRes = await mod.reloadPlugin(noactId)
  check(
    '2k-2 新版无 activate 导出 → success:false + rolledBack:true + rolledBackTo 旧版',
    noactRes.success === false && noactRes.rolledBack === true && noactRes.rolledBackTo === '1.0.0' && /exported no activate\(\)/.test(noactRes.error || ''),
    JSON.stringify(noactRes)
  )
  check('2k-3 回滚后旧 handler 恢复（ping → noact-v1）', invoke(stub, noactPing) === 'noact-v1', invoke(stub, noactPing))
  check('2k-4 回滚后 loadedPlugins 含 noact', mod.getLoadedPlugins().includes(noactId))

  /* ---- 2l N2：R1 部分 channel 丢失 → 仍算回滚成功但写 warning ---- */
  const partialId = 'com.test.partial'
  const partialPing = `plugin:${partialId}:ping`
  const partialPing2 = `plugin:${partialId}:ping2`
  const bodyPartial = [
    'let activations = 0',
    'export async function activate(ctx) {',
    '  activations += 1',
    "  ctx.ipc.registerHandler('ping', () => 'partial')",
    "  if (activations === 1) ctx.ipc.registerHandler('ping2', () => 'two')",
    '}',
    'export async function deactivate() {}',
    ''
  ].join('\n')
  writePlugin(env.ud, partialId, { version: '1.0.0', body: bodyPartial })
  await mod.initMainPlugins()
  check('2l-1 partial 初始加载（ping + ping2）', invoke(stub, partialPing) === 'partial' && invoke(stub, partialPing2) === 'two')
  writePlugin(env.ud, partialId, { version: '2.0.0', body: bodyHalfThrow('partial-v2') })
  const partialRes = await mod.reloadPlugin(partialId)
  check(
    '2l-2 R1 部分 channel 恢复：rolledBack:true 且 warnings 记录缺失',
    partialRes.success === false &&
      partialRes.rolledBack === true &&
      Array.isArray(partialRes.warnings) &&
      partialRes.warnings.some((w) => w.includes('restored 1/2 IPC channels') && w.includes(partialPing2)),
    JSON.stringify(partialRes)
  )
  check('2l-3 恢复的 ping handler 可用', invoke(stub, partialPing) === 'partial')

  /* ---- 2m N6：相对子模块 warning（side-effect import / CJS require） ---- */
  const relImportId = 'com.test.relimport'
  const relImportDir = writePlugin(env.ud, relImportId, {
    version: '1.0.0',
    body: "import './side.js'\nexport async function activate(ctx) { ctx.ipc.registerHandler('ping', () => 'relimport') }\n"
  })
  writeFileSync(join(relImportDir, 'side.js'), 'export const SIDE = 1\n')
  const relRequireId = 'com.test.relrequire'
  writePlugin(env.ud, relRequireId, {
    version: '1.0.0',
    body: "export async function activate(ctx) { ctx.ipc.registerHandler('ping', () => 'relrequire') }\n// require('./helper.cjs')\n"
  })
  await mod.initMainPlugins()
  const relImportRes = await mod.reloadPlugin(relImportId)
  check(
    '2m-1 side-effect import 触发相对子模块 warning',
    relImportRes.success === true && Array.isArray(relImportRes.warnings) && relImportRes.warnings.some((w) => w.includes('relative sub-modules')),
    JSON.stringify(relImportRes)
  )
  const relRequireRes = await mod.reloadPlugin(relRequireId)
  check(
    '2m-2 CJS require 触发相对子模块 warning',
    relRequireRes.success === true && Array.isArray(relRequireRes.warnings) && relRequireRes.warnings.some((w) => w.includes('relative sub-modules')),
    JSON.stringify(relRequireRes)
  )
}

/* -------------------------------------------------------------------------- */
/* 3. 变异自证                                                                */
/* -------------------------------------------------------------------------- */

async function runMutationNoRemoveHandler() {
  const env = makeFixtureEnv()
  globalThis.__MIR_RELOAD_CTXS = []
  const bundle = bundlePlugins({
    tag: 'mut-noremove',
    mutate: (src) =>
      src.replace(
        "    try { ipcMain.removeHandler(ch) } catch { /* not a handler */ }",
        '    /* mutated: removeHandler removed */'
      )
  })
  const mod = require(bundle)
  const stub = globalThis.__MIR_RELOAD_STUB
  const id = 'com.test.demo'
  const ping = `plugin:${id}:ping`
  writePlugin(env.ud, id, { version: '1.0.0', body: bodyV('v1') })
  await mod.initMainPlugins()
  writePlugin(env.ud, id, { version: '1.1.0', body: bodyV('v2') })
  const res = await mod.reloadPlugin(id)
  check('3a 变异（去掉 removeHandler）→ reload 因 second handler 失败且旧 handler 仍生效', res.success === false && invoke(stub, ping) === 'v1', JSON.stringify(res))
}

async function runMutationNoQueryBust() {
  const env = makeFixtureEnv()
  globalThis.__MIR_RELOAD_CTXS = []
  const bundle = bundlePlugins({
    tag: 'mut-noqb',
    mutate: (src) =>
      src.replace(
        '&r=${++pluginReloadSeq}&t=${Date.now()}',
        ''
      )
  })
  const mod = require(bundle)
  const stub = globalThis.__MIR_RELOAD_STUB
  const id = 'com.test.demo'
  const ping = `plugin:${id}:ping`
  writePlugin(env.ud, id, { version: '1.0.0', body: bodyV('v1') })
  await mod.initMainPlugins()
  // 同版本号改写代码：没有 query-bust 时 ESM 缓存命中，仍返回旧模块（v1）
  writePlugin(env.ud, id, { version: '1.0.0', body: bodyV('v2') })
  const res = await mod.reloadPlugin(id)
  check('3b 变异（去掉 query-bust）→ 同版本改写代码后仍返回 v1（证明 2a-5 断言有效）', res.success === true && invoke(stub, ping) === 'v1', JSON.stringify(res))
}

async function runMutationNoCandidateCleanup() {
  const env = makeFixtureEnv()
  globalThis.__MIR_RELOAD_CTXS = []
  const bundle = bundlePlugins({
    tag: 'mut-nocleanup',
    mutate: (src) =>
      src.replace(
        `  } catch (err) {
    // activate 半途抛错：把已注册的 handler / listener / dispose / timer 全部回收后再抛
    await cleanupMainContextParts(pluginId, parts)
    throw err
  }`,
        `  } catch (err) {
    throw err
  }`
      )
  })
  const mod = require(bundle)
  const stub = globalThis.__MIR_RELOAD_STUB
  const id = 'com.test.demo'
  writePlugin(env.ud, id, { version: '1.0.0', body: bodyV('v1') })
  await mod.initMainPlugins()
  writePlugin(env.ud, id, { version: '2.0.0', body: bodyHalfThrow('v3') })
  const res = await mod.reloadPlugin(id)
  check(
    '3c 变异（去掉 activate 失败 cleanup）→ 半途注册的 handler 残留（证明 2d-2 断言有效）',
    res.success === false && res.rolledBack === true && stub.handlers.has(`plugin:${id}:half`),
    JSON.stringify(res)
  )
}

/* -------------------------------------------------------------------------- */

async function main() {
  console.log('== 1. 源码锚定 ==')
  await runSourceAnchors()
  console.log('== 2. 行为断言（stub electron + 真实 ESM fixture 插件） ==')
  await runBaseline()
  console.log('== 3. 变异自证 ==')
  await runMutationNoRemoveHandler()
  await runMutationNoQueryBust()
  await runMutationNoCandidateCleanup()
}

main()
  .catch((err) => {
    failed++
    console.error('  FAIL  未捕获异常:', err && err.stack ? err.stack : err)
  })
  .finally(() => {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {}
    console.log(`\nplugin-reload-selftest: ${passed} passed, ${failed} failed`)
    process.exit(failed > 0 ? 1 : 0)
  })
