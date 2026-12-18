#!/usr/bin/env node
/**
 * MIR 插件主进程上下文 `ctx.browser` 桥接自测。
 *
 * 验证重点：
 *   1. `createMainContext()` 返回的 `ctx.browser.listTargets()` 仅列出受控目标（已登记的 `<webview>` 标签页；
 *      后台静默窗口池已下线，`kind` 恒为 `'webview'`），绝不包含主窗口 renderer (`window`)。
 *   2. 归属硬隔离：默认只列 / 只允许操作**归属 assistant 的标签**（`origin='assistant'`）；
 *      用户自建标签（`origin='user'`）与未登记 webview（`origin='foreign'`）默认不列、不可 eval，
 *      只有传 `{ includeForeign: true }` 才放开。
 *   3. `ctx.browser.evalTarget(targetId, code)` 仅允许对 `listTargets()` 中的受控目标执行 JS，
 *      对主窗口 renderer、未登记或不存在的 `targetId` 必须拒绝且不触发任何 debugger attach / eval。
 *   4. `targetId` / `code` 参数校验及底层执行异常能合理透传。
 *
 * 运行：node scripts/plugin-browser-bridge-selftest.mjs（无需先 build）
 */
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-browser-bridge-selftest-'))
const require = createRequire(import.meta.url)

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-plugin-bridge-ud-'))

const G = (globalThis.__MIR_PLUGIN_BROWSER_STUB = globalThis.__MIR_PLUGIN_BROWSER_STUB || {
  contents: new Map(),
  attachCalls: 0,
  evalCalls: 0
})

function makeWc(opts) {
  const wc = {
    id: opts.id,
    __type: opts.type,
    __url: opts.url || 'https://example.com/',
    __title: opts.title || 'Example',
    __destroyed: false,
    __attached: false,
    __listeners: new Map(),
    getType: () => wc.__type,
    getURL: () => wc.__url,
    getTitle: () => wc.__title,
    isDestroyed: () => wc.__destroyed,
    once(ev, fn) {
      const arr = wc.__listeners.get(ev) || []
      arr.push(fn)
      wc.__listeners.set(ev, arr)
    },
    debugger: {
      isAttached: () => wc.__attached,
      attach() {
        G.attachCalls += 1
        wc.__attached = true
      },
      on() {},
      async sendCommand(method, params) {
        if (method === 'Runtime.evaluate') {
          G.evalCalls += 1
          if (opts.throwEval) {
            return { exceptionDetails: { text: 'Uncaught ReferenceError: boom' } }
          }
          return { result: { value: { evaluated: params.expression, id: wc.id } } }
        }
        return {}
      }
    }
  }
  G.contents.set(wc.id, wc)
  return wc
}

const noop = () => {}
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  on: noop,
  whenReady: () => Promise.resolve()
}

module.exports = {
  __stub: G,
  __makeWc: makeWc,
  app,
  BrowserWindow: class {
    static getFocusedWindow() { return null }
    static getAllWindows() { return [] }
  },
  ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
  },
  webContents: {
    getAllWebContents: () => Array.from(G.contents.values()),
    fromId: (id) => G.contents.get(id)
  },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { static isSupported() { return false } show() {} on() {} },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  }
}
`
)

const entryPath = join(work, 'entry.ts')
writeFileSync(
  entryPath,
  `export { createMainContext } from ${JSON.stringify(join(root, 'src/main/plugins.ts'))}
export { registerTabTarget } from ${JSON.stringify(join(root, 'src/main/assistant/tabTargets.ts'))}
`
)

const combinedBundle = join(work, 'combined.cjs')

execFileSync(
  join(root, 'node_modules/.bin/esbuild'),
  [
    entryPath,
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    `--alias:electron=${stubPath}`,
    // 打包图里会走到 @shared/*（如 main/webviewThrottle），补别名
    `--alias:@shared=${join(root, 'src/shared')}`,
    `--outfile=${combinedBundle}`,
    '--log-level=warning'
  ],
  { cwd: root, stdio: 'inherit' }
)

const electronStub = require(stubPath)
const { createMainContext, registerTabTarget } = require(combinedBundle)

const pluginDir = join(work, 'sample-plugin')
mkdirSync(pluginDir, { recursive: true })
writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'sample-plugin', version: '0.1.0' }))

async function main() {
  // 构造 4 个 webContents：
  // - id=1: 主窗口 renderer (type='window') -> 绝不允许出现在 listTargets 中，也不允许 evalTarget
  // - id=101: 已登记的 webview（assistant 归属） -> 允许 listTargets 与 evalTarget
  // - id=102: 存在异常的 webview（assistant 归属） -> 用于验证异常透传
  // - id=103: 用户自己新建的浏览器标签（origin='user'） -> 默认不列不可 eval，includeForeign 才放开
  electronStub.__makeWc({ id: 1, type: 'window', url: 'file:///index.html', title: 'MIR Main' })
  electronStub.__makeWc({ id: 101, type: 'webview', url: 'https://example.com/a', title: 'Page A' })
  electronStub.__makeWc({ id: 102, type: 'webview', url: 'https://example.com/b', title: 'Page B', throwEval: true })
  electronStub.__makeWc({ id: 103, type: 'webview', url: 'https://user.example/c', title: 'User Page' })

  registerTabTarget({ tabId: 'tab-a', no: 3, webContentsId: 101, origin: 'assistant' })
  registerTabTarget({ tabId: 'tab-b', no: 4, webContentsId: 102, origin: 'assistant' })
  registerTabTarget({ tabId: 'tab-user', no: 5, webContentsId: 103, origin: 'user' })

  const { ctx } = createMainContext('com.example.demo', pluginDir)
  assert.ok(ctx.browser, 'ctx.browser must be defined')
  assert.equal(typeof ctx.browser.listTargets, 'function')
  assert.equal(typeof ctx.browser.evalTarget, 'function')

  // 1. listTargets 默认只列 assistant 归属；不包含主窗口 renderer、不包含用户自建标签；kind 恒为 webview
  const targets = await ctx.browser.listTargets()
  assert.equal(targets.length, 2)
  assert.equal(targets.every((t) => t.kind === 'webview'), true, 'kind must always be webview')
  assert.equal(
    targets.every((t) => t.origin === 'assistant' && t.assistantOwned === true),
    true,
    'default listTargets must only include assistant-owned targets'
  )
  assert.equal(targets.some((t) => t.targetId === 1), false, 'main window must never be listed')
  assert.equal(targets.some((t) => t.targetId === 103), false, 'user-owned tab must not be listed by default')
  const t101 = targets.find((t) => t.targetId === 101)
  assert.deepEqual(t101, {
    targetId: 101,
    no: 3,
    tabId: 'tab-a',
    kind: 'webview',
    origin: 'assistant',
    assistantOwned: true,
    url: 'https://example.com/a',
    title: 'Page A'
  })

  // 1b. 归属硬隔离：默认拒绝 eval 用户自建标签；includeForeign 才放开（并标明 origin）
  await assert.rejects(() => ctx.browser.evalTarget(103, '1+1'), /不在受控范围内|不存在/)
  assert.equal(electronStub.__stub.attachCalls, 0, 'blocked user tab must not attach debugger')
  const wideTargets = await ctx.browser.listTargets({ includeForeign: true })
  assert.equal(
    wideTargets.some((t) => t.targetId === 103 && t.origin === 'user' && t.assistantOwned === false),
    true,
    'includeForeign must list user tabs with origin=user'
  )
  assert.equal(wideTargets.some((t) => t.targetId === 1), false, 'main window must never be listed even with includeForeign')

  // 2. 安全边界：尝试对主窗口 renderer (id=1) 或不存在目标 (id=999) evalTarget 必须被拦截，且零 attach / eval
  await assert.rejects(() => ctx.browser.evalTarget(1, '1+1'), /不在受控范围内|不存在/)
  await assert.rejects(() => ctx.browser.evalTarget(999, '1+1'), /不在受控范围内|不存在/)
  await assert.rejects(() => ctx.browser.evalTarget(0, '1+1'), /正整数/)
  await assert.rejects(() => ctx.browser.evalTarget(101, '   '), /不能为空/)
  assert.equal(electronStub.__stub.attachCalls, 0, 'blocked evalTarget must not attach debugger')
  assert.equal(electronStub.__stub.evalCalls, 0, 'blocked evalTarget must not evaluate JS')

  // 3. 合法受控目标可执行 JS 并返回结果
  const res = await ctx.browser.evalTarget(101, 'document.title')
  assert.deepEqual(res, {
    targetId: 101,
    result: { evaluated: 'document.title', id: 101 }
  })
  assert.equal(electronStub.__stub.attachCalls, 1)
  assert.equal(electronStub.__stub.evalCalls, 1)

  // 4. 底层 JS 执行异常合理透传
  await assert.rejects(() => ctx.browser.evalTarget(102, 'missingVar'), /ReferenceError/)

  console.log('ALL PASSED (plugin-browser-bridge-selftest)')
}

try {
  await main()
} finally {
  rmSync(work, { recursive: true, force: true })
}
