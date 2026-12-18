#!/usr/bin/env node
/**
 * webview-throttle:selftest —— 「webview 节流治理 + 标签不休眠开关」回归自测（纯 Node，不启动 Electron）。
 *
 * 覆盖：
 *   T1  纯函数真值表（src/shared/webviewThrottle.ts，esbuild 打真包后真跑）
 *   T2  日志埋点行格式（[webview-lifecycle] mount/unmount/throttle-on/throttle-off）
 *   T3  主进程控制器状态机（src/main/webviewThrottle.ts，electron 打桩后真跑）：
 *       mount / 可见性翻转 / 不休眠翻转 / 窗口失焦 / 最小化 / unmount / guest 销毁
 *   T4  渲染层上报 scope：幂等（未变绝不重发）、mount→state→unmount 转换、无效 webContentsId 丢弃
 *   T5  接线门禁（源码级）：webview 不再被写死 backgroundThrottling=false、主窗口/终端/ACP 的
 *       backgroundThrottling 与三个全局 appendSwitch 保持原样、没有任何「卸载 webview 降 CPU」的改动、
 *       预挂载上限未改、三个模板的 webview 已去掉 backgroundThrottling=no、
 *       右键菜单/持久化字段/i18n/IPC 通道齐全、新文件里没有硬编码站点域名
 *
 * 运行：npm run webview-throttle:selftest
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-webview-throttle-selftest-'))
const require = createRequire(import.meta.url)
const rel = (p) => join(root, p)
const read = (p) => readFileSync(rel(p), 'utf8')
const esbuild = rel('node_modules/.bin/esbuild')

let passed = 0
let failed = 0
const failures = []

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    failures.push(name)
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function section(title) {
  console.log(`\n${title}`)
}

try {
  /* ── 0. 编译真实 shared 模块（esbuild → CJS 真跑） ────────────────────── */
  const sharedOut = join(work, 'webviewThrottle.cjs')
  execFileSync(
    esbuild,
    [rel('src/shared/webviewThrottle.ts'), '--bundle', '--platform=node', '--format=cjs', `--outfile=${sharedOut}`],
    { cwd: root, stdio: 'pipe' }
  )
  const shared = require(sharedOut)
  const {
    WEBVIEW_THROTTLE_SOURCES,
    normalizeKeepAwake,
    normalizeVisible,
    shouldRunFullSpeed,
    allowBackgroundThrottle,
    hostOfUrl,
    normalizeThrottleReport,
    formatThrottleLogLine
  } = shared

  /* ── 1. 真值表 ──────────────────────────────────────────────────────── */
  section('1. 节流真值表（可见性 × 不休眠 → 是否全速）')
  // 可见 → 全速
  check('可见 + 未勾选不休眠 → 全速', shouldRunFullSpeed(true, false) === true)
  check('可见 + 未勾选不休眠 → 关闭节流（setBackgroundThrottling(false)）', allowBackgroundThrottle(true, false) === false)
  // 可见 + 不休眠 → 全速
  check('可见 + 不休眠 → 全速', shouldRunFullSpeed(true, true) === true)
  check('可见 + 不休眠 → 关闭节流', allowBackgroundThrottle(true, true) === false)
  // 隐藏 + 不休眠 → 全速
  check('隐藏 + 不休眠 → 全速（后台也不降频）', shouldRunFullSpeed(false, true) === true)
  check('隐藏 + 不休眠 → 关闭节流', allowBackgroundThrottle(false, true) === false)
  // 隐藏 + 未勾选 → 节流
  check('隐藏 + 未勾选不休眠 → 允许节流（Chromium 默认）', shouldRunFullSpeed(false, false) === false)
  check('隐藏 + 未勾选不休眠 → setBackgroundThrottling(true)', allowBackgroundThrottle(false, false) === true)
  // 缺省值：未勾选（默认必须允许节流）
  check('keepAwake 缺省（undefined）= 未勾选', normalizeKeepAwake(undefined) === false)
  check('隐藏 + 缺省 keepAwake → 允许节流', allowBackgroundThrottle(false, undefined) === true)
  check('可见 + 缺省 keepAwake → 全速', allowBackgroundThrottle(true, undefined) === false)

  section('2. 非法值归一（脏数据不能把节流关掉）')
  check("keepAwake='true'（字符串）→ 未勾选", normalizeKeepAwake('true') === false)
  check('keepAwake=1 → 未勾选', normalizeKeepAwake(1) === false)
  check("keepAwake='1' → 未勾选", normalizeKeepAwake('1') === false)
  check('keepAwake=null → 未勾选', normalizeKeepAwake(null) === false)
  check('keepAwake={} → 未勾选', normalizeKeepAwake({}) === false)
  check('keepAwake=true → 勾选', normalizeKeepAwake(true) === true)
  check("visible='true'（字符串）→ 不可见（保守，允许节流）", normalizeVisible('true') === false)
  check('visible=1 → 不可见', normalizeVisible(1) === false)
  check('visible=undefined → 不可见', normalizeVisible(undefined) === false)
  check('visible=true → 可见', normalizeVisible(true) === true)
  check(
    '隐藏 + keepAwake=1（脏值）→ 仍然允许节流',
    allowBackgroundThrottle(false, 1) === true
  )

  section('3. hostOfUrl 埋点取值')
  check(
    'https://example.org/a?b=1 → example.org',
    hostOfUrl('https://example.org/a?b=1') === 'example.org',
    hostOfUrl('https://example.org/a?b=1')
  )
  check('mir://newtab → 空串（不抛异常）', hostOfUrl('mir://newtab') === '', JSON.stringify(hostOfUrl('mir://newtab')))
  check('空串 → 空串', hostOfUrl('') === '')
  check('undefined → 空串', hostOfUrl(undefined) === '')
  check("'not a url' → 空串", hostOfUrl('not a url') === '')
  check('数字 → 空串', hostOfUrl(123) === '')

  section('4. IPC 边界校验 normalizeThrottleReport')
  check('null → null', normalizeThrottleReport(null) === null)
  check("'x' → null", normalizeThrottleReport('x') === null)
  check('缺 kind → null', normalizeThrottleReport({ webContentsId: 1 }) === null)
  check("kind 非法 → null", normalizeThrottleReport({ kind: 'boom', webContentsId: 1 }) === null)
  check('webContentsId=0 → null', normalizeThrottleReport({ kind: 'state', webContentsId: 0 }) === null)
  check('webContentsId=-3 → null', normalizeThrottleReport({ kind: 'state', webContentsId: -3 }) === null)
  check("webContentsId='7'（字符串）→ null", normalizeThrottleReport({ kind: 'state', webContentsId: '7' }) === null)
  check('webContentsId=1.5 → null', normalizeThrottleReport({ kind: 'state', webContentsId: 1.5 }) === null)
  const okReport = normalizeThrottleReport({
    kind: 'state',
    webContentsId: 7,
    source: 'standalone',
    tabId: 't1',
    host: 'example.org',
    visible: false,
    keepAwake: true
  })
  check(
    '合法上报原样通过',
    okReport &&
      okReport.kind === 'state' &&
      okReport.webContentsId === 7 &&
      okReport.source === 'standalone' &&
      okReport.visible === false &&
      okReport.keepAwake === true,
    JSON.stringify(okReport)
  )
  check(
    '未知 source → 归一成 panel（不丢状态）',
    normalizeThrottleReport({ kind: 'state', webContentsId: 7, source: 'evil' }).source === 'panel'
  )
  check('source 白名单只有 panel/standalone/preview', JSON.stringify([...WEBVIEW_THROTTLE_SOURCES]) === JSON.stringify(['panel', 'standalone', 'preview']))

  section('5. [webview-lifecycle] 埋点行格式')
  const line = formatThrottleLogLine('throttle-on', {
    source: 'panel',
    tabId: 'tab-1',
    host: 'example.org',
    webContentsId: 42
  })
  check(
    'throttle-on 行字段顺序固定',
    line === '[webview-lifecycle] throttle-on source=panel tabId=tab-1 host=example.org webContentsId=42',
    line
  )
  check(
    'mount 行可被 grep 到 source/tabId/host/webContentsId 四段',
    /^\[webview-lifecycle\] mount source=\S+ tabId=\S+ host=\S+ webContentsId=\S+$/.test(
      formatThrottleLogLine('mount', { source: 'standalone', tabId: 'x', host: '', webContentsId: 3 })
    )
  )
  check(
    '缺字段时用 - 占位（不会出现 undefined）',
    formatThrottleLogLine('unmount', { source: '', tabId: '', host: '' }) ===
      '[webview-lifecycle] unmount source=panel tabId=- host=- webContentsId=-'
  )
  check(
    '四类事件名齐全（mount/unmount/throttle-on/throttle-off）',
    ['mount', 'unmount', 'throttle-on', 'throttle-off'].every((ev) =>
      formatThrottleLogLine(ev, { source: 'preview' }).startsWith(`[webview-lifecycle] ${ev} `)
    )
  )

  await testMainController()
  await testRendererScope()
  testSourceGates()
} finally {
  rmSync(work, { recursive: true, force: true })
}

/* ── 主进程控制器状态机（electron 打桩） ──────────────────────────────── */
async function testMainController() {
  section('6. 主进程控制器状态机（src/main/webviewThrottle.ts + electron 打桩）')
  const g = (globalThis.__mirWvStub = {
    appHandlers: {},
    ipc: {},
    guests: new Map(),
    calls: [],
    winFocused: true,
    winMinimized: false,
    focusedWindow: 'self',
    logs: []
  })
  const stubPath = join(work, 'mockElectron.mjs')
  writeFileSync(
    stubPath,
    `const g = globalThis.__mirWvStub
export const app = { on: (ev, cb) => { (g.appHandlers[ev] ??= []).push(cb) } }
export const BrowserWindow = { getFocusedWindow: () => (g.focusedWindow ? g : null) }
export const ipcMain = { on: (ch, cb) => { g.ipc[ch] = cb } }
export const webContents = { fromId: (id) => g.guests.get(id) ?? null }
`
  )
  const out = join(work, 'mainWebviewThrottle.mjs')
  execFileSync(
    esbuild,
    [
      rel('src/main/webviewThrottle.ts'),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${rel('src/shared')}`,
      `--outfile=${out}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  const ctl = await import(pathToFileURL(out).href)

  const makeGuest = (id) => {
    const wc = {
      id,
      destroyed: false,
      isDestroyed() {
        return this.destroyed
      },
      setBackgroundThrottling(v) {
        g.calls.push([id, v])
      }
    }
    g.guests.set(id, wc)
    return wc
  }
  const callsFor = (id) => g.calls.filter(([gid]) => gid === id).map(([, v]) => v)
  const win = {
    isDestroyed: () => false,
    isMinimized: () => g.winMinimized,
    isVisible: () => true,
    isFocused: () => g.winFocused,
    on: () => {}
  }

  const origLog = console.log
  console.log = (...args) => {
    // 只收集埋点行（check() 自己的 PASS/FAIL 输出也走 console.log，不能算进去）
    const line = String(args[0])
    if (line.startsWith('[webview-lifecycle]')) g.logs.push(line)
  }
  try {
    ctl.initWebviewThrottle(() => win)
    check('注册了 webview:throttle IPC 通道', typeof g.ipc['webview:throttle'] === 'function')

    const send = (r) => g.ipc['webview:throttle']({}, r)
    const guestA = makeGuest(101)
    const guestB = makeGuest(102)

    // mount + 可见 → 全速
    send({ kind: 'mount', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: true, keepAwake: false })
    check('可见标签 mount → 关闭节流（false）', JSON.stringify(callsFor(101)) === '[false]', JSON.stringify(callsFor(101)))
    check('mount 事件与节流事件都进日志', g.logs.some((l) => l.includes('[webview-lifecycle] mount')) && g.logs.some((l) => l.includes('throttle-off')))
    check('日志带真实 tabId/webContentsId', g.logs.some((l) => l.includes('tabId=a') && l.includes('webContentsId=101')))

    // 幂等：同状态再报一次 → 不再调 setBackgroundThrottling、不再刷日志
    const beforeCalls = g.calls.length
    const beforeLogs = g.logs.length
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: true, keepAwake: false })
    check('同状态重复上报不重复调 setBackgroundThrottling', g.calls.length === beforeCalls, `${beforeCalls} → ${g.calls.length}`)
    check('同状态重复上报不刷日志', g.logs.length === beforeLogs)

    // 标签切到后台 → 恢复节流
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: false, keepAwake: false })
    check('隐藏后 → 允许节流（true）', JSON.stringify(callsFor(101)) === '[false,true]', JSON.stringify(callsFor(101)))
    check('日志出现 throttle-on', g.logs.some((l) => l.includes('throttle-on')))

    // 勾上「不休眠」→ 隐藏也全速
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: false, keepAwake: true })
    check('隐藏 + 不休眠 → 关闭节流（false）', JSON.stringify(callsFor(101)) === '[false,true,false]', JSON.stringify(callsFor(101)))

    // 取消勾选 → 回到节流
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: false, keepAwake: false })
    check('取消不休眠 + 隐藏 → 重新允许节流', JSON.stringify(callsFor(101)) === '[false,true,false,true]', JSON.stringify(callsFor(101)))

    // 窗口失焦：可见的 B 被按不可见处理；勾了不休眠的 A 保持全速
    send({ kind: 'mount', webContentsId: 102, source: 'standalone', tabId: 'b', host: 'b.example', visible: true, keepAwake: false })
    check('B 可见 → 全速', JSON.stringify(callsFor(102)) === '[false]', JSON.stringify(callsFor(102)))
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'a.example', visible: false, keepAwake: true })
    g.calls.length = 0
    g.winFocused = false
    g.focusedWindow = null
    for (const cb of g.appHandlers['browser-window-blur'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('窗口失焦 → 可见标签 B 转为允许节流', JSON.stringify(callsFor(102)) === '[true]', JSON.stringify(callsFor(102)))
    check('窗口失焦 → 勾了不休眠的 A 保持全速（不被调用=不变）', callsFor(101).length === 0, JSON.stringify(callsFor(101)))

    // 窗口最小化（重新聚焦后再最小化）
    g.winFocused = true
    g.focusedWindow = 'self'
    for (const cb of g.appHandlers['browser-window-focus'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('恢复聚焦 → B 回到全速', callsFor(102).at(-1) === false, JSON.stringify(callsFor(102)))
    g.calls.length = 0
    g.winMinimized = true
    for (const cb of g.appHandlers['browser-window-blur'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('最小化 → B 转为允许节流', JSON.stringify(callsFor(102)) === '[true]', JSON.stringify(callsFor(102)))
    g.winMinimized = false

    // 未上报过的 guest 永不被动过
    const guestC = makeGuest(103)
    check('没上报过的 guest 不会被设置节流（默认交给 Chromium）', callsFor(103).length === 0)

    // unmount → 清理 + 收尾成「允许节流」
    g.calls.length = 0
    send({ kind: 'unmount', webContentsId: 102, source: 'standalone', tabId: 'b', host: 'b.example' })
    check('unmount → 收尾为允许节流', JSON.stringify(callsFor(102)) === '[true]', JSON.stringify(callsFor(102)))
    check('unmount → 日志有 unmount 事件', g.logs.some((l) => l.includes('[webview-lifecycle] unmount')))
    check('unmount 后跟踪的 guest 只剩 1 个', ctl.trackedGuestCount() === 1, String(ctl.trackedGuestCount()))
    // 已清理的 guest 再收到 state 也会重新纳入（不会残留脏状态）
    send({ kind: 'state', webContentsId: 102, source: 'standalone', tabId: 'b', host: 'b.example', visible: true, keepAwake: false })
    check('unmount 后再上报 → 重新纳入并应用', ctl.trackedGuestCount() === 2, String(ctl.trackedGuestCount()))

    // guest 已被销毁 → 只清映射，不再调 setBackgroundThrottling（否则会抛）
    guestC.destroyed = true
    g.calls.length = 0
    send({ kind: 'state', webContentsId: 103, source: 'panel', tabId: 'c', host: '', visible: true, keepAwake: false })
    check('guest 已销毁 → 不调 setBackgroundThrottling', callsFor(103).length === 0)
    check('guest 已销毁 → 直接从映射里摘掉', ctl.trackedGuestCount() === 2, String(ctl.trackedGuestCount()))

    // 非法上报被丢弃
    g.calls.length = 0
    send({ kind: 'state', webContentsId: 'nope' })
    send(null)
    check('非法上报被丢弃（无副作用）', g.calls.length === 0)

    // did-finish-load 重算（renderer swap 后重新落地）
    g.calls.length = 0
    ctl.reapplyWebviewThrottle(101)
    check('reapplyWebviewThrottle 对已跟踪 guest 重新落地当前决策', callsFor(101).length === 1)
    check('reapplyWebviewThrottle 对未跟踪 guest 静默跳过', (ctl.reapplyWebviewThrottle(999), true))
    ctl.forgetWebviewThrottle(101)
    check('forgetWebviewThrottle 清掉映射', ctl.trackedGuestCount() === 1, String(ctl.trackedGuestCount()))
    void guestA
    void guestB
  } finally {
    console.log = origLog
    delete globalThis.__mirWvStub
  }
}

/* ── 渲染层上报 scope ─────────────────────────────────────────────────── */
async function testRendererScope() {
  section('7. 渲染层上报 scope（幂等 + mount/state/unmount）')
  const sent = []
  globalThis.window = {
    electronAPI: { reportWebviewThrottle: (r) => sent.push(r) }
  }
  const server = await createServer({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: { alias: { '@': rel('src/renderer/src'), '@shared': rel('src/shared') } },
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false }
  })
  try {
    const mod = await server.ssrLoadModule('/src/renderer/src/utils/webviewThrottle.ts')
    const scope = mod.createWebviewThrottleScope()
    const target = (over = {}) => ({
      webContentsId: 42,
      source: 'panel',
      tabId: 'tab-1',
      host: 'a.example',
      visible: true,
      keepAwake: false,
      ...over
    })

    scope.sync([target()])
    check('首次 sync → 一条 mount 上报', sent.length === 1 && sent[0].kind === 'mount', JSON.stringify(sent))
    check('上报字段完整（可见 + 未勾选）', sent[0].visible === true && sent[0].keepAwake === false)

    scope.sync([target()])
    check('未变再 sync → 幂等（不重发）', sent.length === 1, `${sent.length}`)

    scope.sync([target({ visible: false })])
    check('可见性变化 → 一条 state 上报', sent.length === 2 && sent[1].kind === 'state' && sent[1].visible === false)

    scope.sync([target({ visible: false, keepAwake: true })])
    check('不休眠翻转 → 一条 state 上报', sent.length === 3 && sent[2].keepAwake === true, JSON.stringify(sent[2]))

    // webContentsId 取不到（guest 还没 attach）→ 静默跳过，绝不上报垃圾
    sent.length = 0
    scope.sync([target({ webContentsId: null }), target({ webContentsId: undefined })])
    check(
      'webContentsId 缺失 → 不产生有效上报（只有旧 guest 的 unmount 一条）',
      sent.length === 1 && sent[0].kind === 'unmount' && sent[0].webContentsId === 42,
      JSON.stringify(sent)
    )
    sent.length = 0
    scope.sync([target({ webContentsId: null })])
    check('webContentsId 缺失且无可 unmount 的 → 一条都不发', sent.length === 0, JSON.stringify(sent))

    // 多 guest 各自独立
    sent.length = 0
    scope.sync([target({ webContentsId: 43, tabId: 't2' }), target({ webContentsId: 44, tabId: 't3' })])
    check('新增两个 guest → 两条 mount', sent.length === 2 && sent.every((r) => r.kind === 'mount'))
    sent.length = 0
    scope.sync([target({ webContentsId: 43, tabId: 't2' })])
    check('少了一个 guest → 只给它发 unmount', sent.length === 1 && sent[0].kind === 'unmount' && sent[0].webContentsId === 44)

    sent.length = 0
    scope.dispose()
    check('dispose → 剩余 guest 全部上报 unmount', sent.length === 1 && sent[0].webContentsId === 43)

    // host 变化（标签导航）也要重发，日志里的 host 才准
    sent.length = 0
    const scope2 = mod.createWebviewThrottleScope()
    scope2.sync([target()])
    scope2.sync([target({ host: 'b.example' })])
    check('host 变化 → 重发 state（日志 host 保持准确）', sent.length === 2 && sent[1].host === 'b.example')

    // 可见性测量：checkVisibility 优先，回退 getClientRects
    check('isWebviewElementVisible(null) === false', mod.isWebviewElementVisible(null) === false)
    check(
      'isWebviewElementVisible({isConnected:false}) === false',
      mod.isWebviewElementVisible({ isConnected: false }) === false
    )
    check(
      '优先用 checkVisibility({visibilityProperty:true})',
      mod.isWebviewElementVisible({
        isConnected: true,
        checkVisibility: (opts) => Boolean(opts && opts.visibilityProperty === true)
      }) === true
    )
    check(
      'checkVisibility 报不可见 → false',
      mod.isWebviewElementVisible({ isConnected: true, checkVisibility: () => false }) === false
    )
    check(
      '无 checkVisibility 时回退 getClientRects().length',
      mod.isWebviewElementVisible({ isConnected: true, getClientRects: () => [1] }) === true &&
        mod.isWebviewElementVisible({ isConnected: true, getClientRects: () => [] }) === false
    )
    check('webviewGuestWebContentsId 取不到时返回 null（不抛）', mod.webviewGuestWebContentsId({}) === null)
    check(
      'webviewGuestWebContentsId 会吞掉 getWebContentsId 抛出的异常',
      mod.webviewGuestWebContentsId({
        getWebContentsId: () => {
          throw new Error('not attached')
        }
      }) === null
    )
  } finally {
    await server.close()
    delete globalThis.window
  }
}

/* ── 源码级接线门禁 ───────────────────────────────────────────────────── */
function testSourceGates() {
  section('8. 接线门禁（主进程 / 渲染层 / i18n / 持久化）')
  const indexSrc = read('src/main/index.ts')
  const panelSrc = read('src/renderer/src/components/center/BrowserPanel.vue')
  const tabSrc = read('src/renderer/src/components/center/BrowserTab.vue')
  const previewSrc = read('src/renderer/src/components/center/MirPreviewDrawer.vue')
  const centerSrc = read('src/renderer/src/components/center/CenterPane.vue')
  const pkg = JSON.parse(read('package.json'))

  // 1) 三个模板的 webview 不再写死 backgroundThrottling=no
  for (const [name, src] of [
    ['BrowserPanel.vue', panelSrc],
    ['BrowserTab.vue', tabSrc],
    ['MirPreviewDrawer.vue', previewSrc]
  ]) {
    check(`${name} 的 <webview> 已去掉 backgroundThrottling=no`, !src.includes('backgroundThrottling=no'))
    check(`${name} 的 <webview> 仍保留 contextIsolation=yes`, src.includes('webpreferences="contextIsolation=yes"'))
  }

  // 2) 主进程：webview 不再被强制关掉节流
  const attachBlock = indexSrc.slice(indexSrc.indexOf("on('will-attach-webview'"), indexSrc.indexOf("on('will-attach-webview'") + 400)
  check('will-attach-webview 不再写 backgroundThrottling=false', !attachBlock.includes('backgroundThrottling'))
  check('did-attach-webview 的 setBackgroundThrottling(false) 已下线', !indexSrc.includes('did-attach-webview'))
  const wcCreated = indexSrc.slice(indexSrc.indexOf("app.on('web-contents-created'"), indexSrc.indexOf("app.on('web-contents-created'") + 6000)
  check(
    'web-contents-created 的 webview 分支不再无条件 setBackgroundThrottling(false)',
    !/webContents\.getType\(\) === 'webview'\)\s*\{\s*(\/\/[^\n]*\n\s*)*webContents\.setBackgroundThrottling\(false\)/.test(indexSrc)
  )
  check('webview 的 did-finish-load 改为重算当前决策（reapplyWebviewThrottle）', wcCreated.includes('reapplyWebviewThrottle(guestId)'))
  check('webview 销毁时清理映射（forgetWebviewThrottle）', wcCreated.includes("on('destroyed'") && wcCreated.includes('forgetWebviewThrottle(guestId)'))
  check('启动时初始化 webview 节流控制器', indexSrc.includes('initWebviewThrottle(() => mainWindow)'))

  // 3) 不该动的东西一个都没动
  check('三个全局 appendSwitch 保持原样',
    indexSrc.includes("appendSwitch('disable-backgrounding-occluded-windows')") &&
      indexSrc.includes("appendSwitch('disable-renderer-backgrounding')") &&
      indexSrc.includes("appendSwitch('disable-background-timer-throttling')"))
  check('主窗口 renderer 的 backgroundThrottling: false 保持原样', /webviewTag: true,\s*backgroundThrottling: false/.test(indexSrc))
  check('弹窗子窗口的 backgroundThrottling: false 保持原样', (indexSrc.match(/backgroundThrottling: false/g) ?? []).length >= 3)
  check('pty 相关代码未被改动（pty.ts 里没有 setBackgroundThrottling）', !read('src/main/pty.ts').includes('setBackgroundThrottling'))

  // 4) 红线：不许靠卸载 webview / 改预挂载上限来降 CPU
  check('TAB_PREWARM_MAX 仍为 8（未改懒挂载/上限）', /const TAB_PREWARM_MAX = 8/.test(panelSrc))
  check('STANDALONE_PREWARM_MAX 仍为 8', /const STANDALONE_PREWARM_MAX = 8/.test(centerSrc))
  check('BrowserPanel 未新增 remove()/销毁 webview 的逻辑',
    !panelSrc.includes('webviews[tab.id].remove') && !panelSrc.includes('.remove()'))
  check('隐藏仍然用 visibility（未改成 display:none / 条件渲染）',
    panelSrc.includes('.bp-webview-slot.hidden {\n  visibility: hidden;') &&
      centerSrc.includes('.standalone-hidden {\n  visibility: hidden;'))
  check('BrowserPanel 的 webview 列表仍用 stableWebviewTabs 常驻挂载',
    panelSrc.includes('v-for="tab in stableWebviewTabs"') && panelSrc.includes('v-if="tab.url !== NEWTAB_URL && isTabWebviewMounted(tab.id)"'))

  // 5) IPC / preload / 类型声明三处通道名一致
  check("preload 发 webview:throttle", read('src/preload/index.ts').includes("ipcRenderer.send('webview:throttle', report)"))
  check("preload 暴露 reportWebviewThrottle", read('src/preload/index.ts').includes('reportWebviewThrottle:'))
  check('env.d.ts 声明 reportWebviewThrottle', read('src/renderer/env.d.ts').includes('reportWebviewThrottle:'))
  check("main 监听 webview:throttle", read('src/main/webviewThrottle.ts').includes("ipcMain.on('webview:throttle'"))
  check('渲染层上报器调的是 reportWebviewThrottle', read('src/renderer/src/utils/webviewThrottle.ts').includes('reportWebviewThrottle?.'))

  // 6) 右键菜单 + 持久化字段
  check('BrowserPanel 右键菜单有「不休眠」项（带勾选态）',
    panelSrc.includes("label: t('browser.keepAwake')") && panelSrc.includes('checked: tab.keepAwake === true'))
  check('LeftPane 独立网页右键菜单有「不休眠」项', read('src/renderer/src/components/left/LeftPane.vue').includes("label: t('browser.keepAwake')"))
  check('TabBar 标签右键菜单有「不休眠」项（browser 类型标签）', read('src/renderer/src/components/center/TabBar.vue').includes("label: t('browser.keepAwake')"))
  check('ContextMenuHost 支持勾选态（check 图标 / 无图标）',
    read('src/renderer/src/components/ContextMenuHost.vue').includes("item.checked === true") &&
      read('src/renderer/src/components/ContextMenuHost.vue').includes("item.checked !== false"))
  for (const [name, key] of [['zh-CN', '不休眠'], ['en', 'Keep Awake']]) {
    const locale = JSON.parse(read(`src/renderer/src/i18n/locales/${name}.json`))
    check(`${name} 有 browser.keepAwake = ${key}`, locale.browser?.keepAwake === key, JSON.stringify(locale.browser?.keepAwake))
  }
  check('BrowserTabState 带 keepAwake 字段', read('src/renderer/src/stores/browser.ts').includes('keepAwake?: boolean'))
  check('browser store 提供 setTabKeepAwake / toggleTabKeepAwake',
    read('src/renderer/src/stores/browser.ts').includes('function setTabKeepAwake') &&
      read('src/renderer/src/stores/browser.ts').includes('function toggleTabKeepAwake'))
  check('browser store 走 persist() 落盘（重启保留）',
    /function setTabKeepAwake[\s\S]{0,600}persist\(\)/.test(read('src/renderer/src/stores/browser.ts')))
  check('WebPage 带 keepAwake 字段', read('src/renderer/src/stores/webPages.ts').includes('keepAwake?: boolean'))
  check('webPages store 提供 setKeepAwake / toggleKeepAwake 并 persist()',
    read('src/renderer/src/stores/webPages.ts').includes('function setKeepAwake') &&
      read('src/renderer/src/stores/webPages.ts').includes('function toggleKeepAwake') &&
      /function setKeepAwake[\s\S]{0,500}await persist\(\)/.test(read('src/renderer/src/stores/webPages.ts')))
  check('Tab 带 keepAwake 字段（项目内 browser 标签）', read('src/renderer/src/stores/tabs.ts').includes('keepAwake?: boolean'))

  // 7) 可见性上报链路：CenterPane 是 epoch 的唯一产出方，三个宿主都上报
  check('CenterPane provide 可见性 epoch', centerSrc.includes('provide(WEBVIEW_VISIBILITY_EPOCH, webviewVisibilityEpoch)'))
  check('CenterPane 的 browser-panel-hidden 复用 isBrowserPanelVisible（单一实现）',
    centerSrc.includes("'browser-panel-hidden': !isBrowserPanelVisible(bp.id)"))
  check('BrowserPanel 上报 source=panel 且 watchEffect flush:post',
    panelSrc.includes("source: 'panel' as const") && panelSrc.includes("{ flush: 'post' }"))
  check('BrowserTab 上报 standalone/panel 两种来源',
    tabSrc.includes("isStandalone.value ? 'standalone' : 'panel'"))
  check('MirPreviewDrawer 上报 source=preview', previewSrc.includes("source: 'preview'"))
  check('三处都调用 webviewGuestWebContentsId（webContents.fromId 的 guest id）',
    panelSrc.includes('webviewGuestWebContentsId(') &&
      tabSrc.includes('webviewGuestWebContentsId(') &&
      previewSrc.includes('webviewGuestWebContentsId('))
  check('三处卸载时都 dispose（guest 销毁清理映射）',
    panelSrc.includes('throttleScope.dispose()') &&
      tabSrc.includes('throttleScope.dispose()') &&
      previewSrc.includes('throttleScope.dispose()'))
  check('主进程用 webContents.fromId 取 guest', read('src/main/webviewThrottle.ts').includes('webContents.fromId(id)'))

  // 8) 红线：新文件里不许出现具体站点域名
  const DOMAIN_RE = /https?:\/\/|\.(com|cn|net|org|io)\b/i
  for (const p of [
    'src/shared/webviewThrottle.ts',
    'src/main/webviewThrottle.ts',
    'src/renderer/src/utils/webviewThrottle.ts'
  ]) {
    const src = read(p)
    check(`${p} 没有硬编码站点域名/URL`, !DOMAIN_RE.test(src), (src.match(DOMAIN_RE) ?? [])[0])
  }
  check('selftest 自己在 package.json 里有入口脚本', typeof pkg.scripts['webview-throttle:selftest'] === 'string')
  check('@shared/webviewThrottle 与 @shared 别名可被主进程解析', existsSync(rel('src/shared/webviewThrottle.ts')))
}

console.log(`\n${failed === 0 ? '✅' : '❌'} webview-throttle:selftest 通过 ${passed} / 失败 ${failed}`)
if (failed > 0) {
  console.error('失败项：\n  - ' + failures.join('\n  - '))
  process.exit(1)
}
