#!/usr/bin/env node
/**
 * webview-throttle:selftest —— 「webview 休眠治理 + 标签不休眠开关」回归自测（纯 Node，不启动 Electron）。
 *
 * 覆盖：
 *   T1  纯函数真值表（src/shared/webviewThrottle.ts，esbuild 打真包后真跑）：decideActivityMode
 *   T2  IPC 边界归一 normalizeThrottleReport / hostOfUrl
 *   T3  [webview-lifecycle] 埋点行格式（mount/unmount/sleep/wake）
 *   T4  主进程控制器状态机（src/main/webviewThrottle.ts，electron 打桩后真跑）：
 *       mount / 可见性翻转 / 不休眠翻转 / 窗口失焦 / 最小化 / unmount / guest 销毁 /
 *       N1 非 webview 目标越权拒绝 / N4 host 取 guest URL / 同步休眠状态查询
 *   T5  渲染层上报 scope：幂等、mount→state→unmount 转换、可见性测量
 *   T6  计时器垫片（src/preload/webview.ts 注入的主世界代码）行为真跑：
 *       休眠→原生定时器被取消（0 tick）/ 唤醒→按原周期恢复 / DOM 状态不丢 / 不清除别的东西
 *   T7  接线门禁（源码级）：B1 全局 switch 已删、webview 不再被写死 backgroundThrottling=false、
 *       主窗口/弹窗/终端/ACP 保持原样、**一次都不调 setBackgroundThrottling**、CDP 冻结不再使用、
 *       没有任何「卸载 webview 降 CPU」的改动、预挂载上限未改、右键菜单/持久化/i18n/IPC 齐全、
 *       N2 tabs.ts 读盘归一、新文件无硬编码站点域名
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

/** 去掉块注释与行注释，只留可执行代码（门禁要判「真的没调」，不能被注释里的名词误伤） */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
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
    WEBVIEW_SLEEP_CHANNEL,
    WEBVIEW_SLEEP_STATE_CHANNEL,
    normalizeKeepAwake,
    normalizeVisible,
    shouldRunFullSpeed,
    decideActivityMode,
    hostOfUrl,
    normalizeThrottleReport,
    formatThrottleLogLine
  } = shared

  /* ── 1. 真值表 ──────────────────────────────────────────────────────── */
  section('1. 休眠真值表（可见性 × 不休眠 → run/sleep）')
  check("可见 + 未勾选不休眠 → run（可见页全速）", decideActivityMode(true, false) === 'run')
  check("可见 + 未勾选不休眠 → 不全速？不：shouldRunFullSpeed=true", shouldRunFullSpeed(true, false) === true)
  check("可见 + 不休眠 → run", decideActivityMode(true, true) === 'run')
  check("隐藏 + 不休眠 → run（后台也不休眠）", decideActivityMode(false, true) === 'run')
  check("隐藏 + 未勾选不休眠 → sleep（定时器挂起）", decideActivityMode(false, false) === 'sleep')
  check('keepAwake 缺省（undefined）= 未勾选', normalizeKeepAwake(undefined) === false)
  check("隐藏 + 缺省 keepAwake → sleep", decideActivityMode(false, undefined) === 'sleep')
  check("可见 + 缺省 keepAwake → run", decideActivityMode(true, undefined) === 'run')

  section('2. 非法值归一（脏数据不能把休眠关掉）')
  check("keepAwake='true'（字符串）→ 未勾选", normalizeKeepAwake('true') === false)
  check('keepAwake=1 → 未勾选', normalizeKeepAwake(1) === false)
  check("keepAwake='1' → 未勾选", normalizeKeepAwake('1') === false)
  check('keepAwake=null → 未勾选', normalizeKeepAwake(null) === false)
  check('keepAwake={} → 未勾选', normalizeKeepAwake({}) === false)
  check('keepAwake=true → 勾选', normalizeKeepAwake(true) === true)
  check("visible='true'（字符串）→ 不可见（保守 → 可休眠）", normalizeVisible('true') === false)
  check('visible=1 → 不可见', normalizeVisible(1) === false)
  check('visible=undefined → 不可见', normalizeVisible(undefined) === false)
  check('visible=true → 可见', normalizeVisible(true) === true)
  check("隐藏 + keepAwake=1（脏值）→ 仍然 sleep", decideActivityMode(false, 1) === 'sleep')

  section('3. hostOfUrl 埋点取值（只认 http/https）')
  check(
    'https://example.org/a?b=1 → example.org',
    hostOfUrl('https://example.org/a?b=1') === 'example.org',
    hostOfUrl('https://example.org/a?b=1')
  )
  check("mir://newtab → 空串（内部 scheme 不算 host）", hostOfUrl('mir://newtab') === '', JSON.stringify(hostOfUrl('mir://newtab')))
  check('about:blank → 空串', hostOfUrl('about:blank') === '')
  check('空串 → 空串', hostOfUrl('') === '')
  check('undefined → 空串', hostOfUrl(undefined) === '')
  check("'not a url' → 空串", hostOfUrl('not a url') === '')
  check('数字 → 空串', hostOfUrl(123) === '')

  section('4. IPC 边界校验 normalizeThrottleReport + 通道名')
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
  check(
    'source 白名单只有 panel/standalone/preview',
    JSON.stringify([...WEBVIEW_THROTTLE_SOURCES]) === JSON.stringify(['panel', 'standalone', 'preview'])
  )
  check('休眠指令通道名固定', WEBVIEW_SLEEP_CHANNEL === 'mir:webview-sleep')
  check('休眠状态同步查询通道名固定', WEBVIEW_SLEEP_STATE_CHANNEL === 'mir:webview-sleep-state')

  section('5. [webview-lifecycle] 埋点行格式')
  const line = formatThrottleLogLine('sleep', {
    source: 'panel',
    tabId: 'tab-1',
    host: 'example.org',
    webContentsId: 42
  })
  check(
    'sleep 行字段顺序固定',
    line === '[webview-lifecycle] sleep source=panel tabId=tab-1 host=example.org webContentsId=42',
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
    '四类事件名齐全（mount/unmount/sleep/wake），不再有 throttle-on/off',
    ['mount', 'unmount', 'sleep', 'wake'].every((ev) =>
      formatThrottleLogLine(ev, { source: 'preview' }).startsWith(`[webview-lifecycle] ${ev} `)
    ) && !formatThrottleLogLine.toString().includes('throttle-on')
  )

  await testMainController()
  await testRendererScope()
  await testTimerShim()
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
    logs: [],
    winFocused: true,
    winMinimized: false,
    focusedWindow: 'self'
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

  // 假的 guest：记录所有 send（休眠指令）调用
  const makeGuest = (id, opts = {}) => {
    const wc = {
      id,
      type: opts.type || 'webview',
      url: opts.url || 'about:blank',
      destroyed: false,
      sends: [],
      isDestroyed() {
        return this.destroyed
      },
      getType() {
        return this.type
      },
      getURL() {
        return this.url
      },
      send(channel, payload) {
        this.sends.push([channel, payload])
      }
    }
    g.guests.set(id, wc)
    return wc
  }
  const sleeps = (wc) => wc.sends.filter(([c]) => c === 'mir:webview-sleep').map(([, v]) => v)
  const win = {
    isDestroyed: () => false,
    isMinimized: () => g.winMinimized,
    isVisible: () => true,
    isFocused: () => g.winFocused,
    on: () => {}
  }

  // N3：只截获 [webview-lifecycle] 埋点行，其余 console.log（PASS/FAIL 行）照常输出
  const origLog = console.log
  console.log = (...args) => {
    const first = String(args[0])
    if (first.startsWith('[webview-lifecycle]')) {
      g.logs.push(first)
      return
    }
    origLog(...args)
  }
  try {
    ctl.initWebviewThrottle(() => win)
    check('注册了 webview:throttle 上报通道', typeof g.ipc['webview:throttle'] === 'function')
    check('注册了休眠状态同步查询通道', typeof g.ipc['mir:webview-sleep-state'] === 'function')

    const send = (r) => g.ipc['webview:throttle']({}, r)
    const askAsleep = (wc) => {
      const event = { sender: { id: wc.id }, returnValue: null }
      g.ipc['mir:webview-sleep-state'](event)
      return event.returnValue
    }
    const guestA = makeGuest(101, { url: 'https://a.example/page' })

    // mount + 可见 → run
    send({ kind: 'mount', webContentsId: 101, source: 'panel', tabId: 'a', host: 'fallback.example', visible: true, keepAwake: false })
    check('可见标签 mount → 下发 run（sleep=false）', JSON.stringify(sleeps(guestA)) === '[false]', JSON.stringify(sleeps(guestA)))
    check('mount 只打 mount 一条日志（不误打 wake）', g.logs.length === 1 && g.logs[0].includes('[webview-lifecycle] mount'), JSON.stringify(g.logs))
    check('N4：日志 host 取 guest 自己的 URL（不是渲染层上报的兜底值）', g.logs[0].includes('host=a.example'), g.logs[0])
    check('日志带真实 tabId/webContentsId', g.logs[0].includes('tabId=a') && g.logs[0].includes('webContentsId=101'))
    check('同步查询：可见时为清醒', askAsleep(guestA) === false)

    // 幂等：同状态再报一次 → 不再下发、不再刷日志
    const beforeSends = guestA.sends.length
    const beforeLogs = g.logs.length
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: 'fallback.example', visible: true, keepAwake: false })
    check('同状态重复上报不重复下发', guestA.sends.length === beforeSends, `${beforeSends} → ${guestA.sends.length}`)
    check('同状态重复上报不刷日志', g.logs.length === beforeLogs)

    // 标签切到后台 → sleep
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: '', visible: false, keepAwake: false })
    check('隐藏后 → 下发 sleep（true）', JSON.stringify(sleeps(guestA)) === '[false,true]', JSON.stringify(sleeps(guestA)))
    check('日志出现 sleep 事件', g.logs.some((l) => l.includes('[webview-lifecycle] sleep')))
    check('同步查询：休眠时返回 true（页面脚本跑起来前就生效）', askAsleep(guestA) === true)

    // 勾上「不休眠」→ 隐藏也 run
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: '', visible: false, keepAwake: true })
    check('隐藏 + 不休眠 → 下发 run', JSON.stringify(sleeps(guestA)) === '[false,true,false]', JSON.stringify(sleeps(guestA)))
    check('日志出现 wake 事件', g.logs.some((l) => l.includes('[webview-lifecycle] wake')))
    check('同步查询：不休眠时返回 false', askAsleep(guestA) === false)

    // 取消勾选 → 回到 sleep
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: '', visible: false, keepAwake: false })
    check('取消不休眠 + 隐藏 → 重新 sleep', JSON.stringify(sleeps(guestA)) === '[false,true,false,true]', JSON.stringify(sleeps(guestA)))

    // 窗口失焦：可见的 B 被按不可见处理；勾了不休眠的 A 保持 run
    const guestB = makeGuest(102, { url: 'https://b.example/x' })
    send({ kind: 'mount', webContentsId: 102, source: 'standalone', tabId: 'b', host: '', visible: true, keepAwake: false })
    check('B 可见 → run', JSON.stringify(sleeps(guestB)) === '[false]', JSON.stringify(sleeps(guestB)))
    send({ kind: 'state', webContentsId: 101, source: 'panel', tabId: 'a', host: '', visible: false, keepAwake: true })
    guestA.sends.length = 0
    guestB.sends.length = 0
    g.winFocused = false
    g.focusedWindow = null
    for (const cb of g.appHandlers['browser-window-blur'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('窗口失焦 → 可见标签 B 转 sleep', JSON.stringify(sleeps(guestB)) === '[true]', JSON.stringify(sleeps(guestB)))
    check('窗口失焦 → 勾了不休眠的 A 保持 run（不下发）', sleeps(guestA).length === 0, JSON.stringify(sleeps(guestA)))

    // 恢复聚焦
    g.winFocused = true
    g.focusedWindow = 'self'
    for (const cb of g.appHandlers['browser-window-focus'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('恢复聚焦 → B 回到 run', sleeps(guestB).at(-1) === false, JSON.stringify(sleeps(guestB)))

    // 最小化
    guestB.sends.length = 0
    g.winMinimized = true
    for (const cb of g.appHandlers['browser-window-blur'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('最小化 → B 转 sleep', JSON.stringify(sleeps(guestB)) === '[true]', JSON.stringify(sleeps(guestB)))
    g.winMinimized = false

    // N1：非 webview 目标一律拒绝（主窗口 renderer / remote 内容）
    const windowWc = makeGuest(1, { type: 'window', url: 'file:///app/index.html' })
    const remoteWc = makeGuest(2, { type: 'remote' })
    send({ kind: 'mount', webContentsId: 1, source: 'panel', tabId: 'evil', host: 'x', visible: false, keepAwake: false })
    send({ kind: 'mount', webContentsId: 2, source: 'panel', tabId: 'evil', host: 'x', visible: false, keepAwake: false })
    check('N1：主窗口 renderer（type=window）不被下发休眠指令', windowWc.sends.length === 0, JSON.stringify(windowWc.sends))
    check('N1：remote 内容（type=remote）不被下发休眠指令', remoteWc.sends.length === 0, JSON.stringify(remoteWc.sends))
    check('N1：非 webview 目标不入表（不被跟踪、不会被窗口失焦波及）', ctl.trackedGuestCount() === 2, String(ctl.trackedGuestCount()))
    // 已入表的 guest 中途被销毁 / 类型异常 → applyEntry 也会自己摘掉
    const guestC = makeGuest(103, { type: 'webview' })
    send({ kind: 'mount', webContentsId: 103, source: 'panel', tabId: 'c', host: '', visible: false, keepAwake: false })
    check('C 隐藏 → sleep', JSON.stringify(sleeps(guestC)) === '[true]')
    guestC.type = 'window'
    guestC.sends.length = 0
    for (const cb of g.appHandlers['browser-window-blur'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    for (const cb of g.appHandlers['browser-window-focus'] ?? []) cb()
    await new Promise((r) => setImmediate(r))
    check('N1：类型变脏的 guest 在重算时被摘掉且不被下发', guestC.sends.length === 0 && ctl.trackedGuestCount() === 2, `${JSON.stringify(guestC.sends)} count=${ctl.trackedGuestCount()}`)

    // CDP 附着保护：被 assistant/devtools 附着的 guest 不休眠
    const guestE = makeGuest(105, { url: 'https://e.example/' })
    guestE.debugger = { isAttached: () => true }
    send({ kind: 'mount', webContentsId: 105, source: 'panel', tabId: 'e', host: '', visible: false, keepAwake: false })
    check('CDP 已附着的 guest（即使隐藏）→ 不下发休眠', JSON.stringify(sleeps(guestE)) === '[false]', JSON.stringify(sleeps(guestE)))
    check('CDP 已附着时同步查询返回「清醒」', askAsleep(guestE) === false)
    send({ kind: 'unmount', webContentsId: 105, source: 'panel', tabId: 'e', host: '' })

    // B2′：已休眠的 guest 被 CDP 附着 → 立刻 run；脱离 → 回到正常裁决（sleep）
    const guestF = makeGuest(106, { url: 'https://f.example/' })
    send({ kind: 'mount', webContentsId: 106, source: 'panel', tabId: 'f', host: '', visible: false, keepAwake: false })
    check('B2′ 前置：隐藏 guest 已休眠', JSON.stringify(sleeps(guestF)) === '[true]', JSON.stringify(sleeps(guestF)))
    guestF.sends.length = 0
    ctl.markWebviewCdpAttached(106, true)
    check('B2′：CDP attach → 立刻下发 run（不等下一次上报）', JSON.stringify(sleeps(guestF)) === '[false]', JSON.stringify(sleeps(guestF)))
    check('B2′：attach 后同步查询返回清醒', askAsleep(guestF) === false)
    guestF.sends.length = 0
    ctl.markWebviewCdpAttached(106, false)
    check('B2′：CDP detach → 按可见性/不休眠回到 sleep', JSON.stringify(sleeps(guestF)) === '[true]', JSON.stringify(sleeps(guestF)))
    send({ kind: 'unmount', webContentsId: 106, source: 'panel', tabId: 'f', host: '' })

    // unmount → 清理 + 收尾成 run
    guestB.sends.length = 0
    send({ kind: 'unmount', webContentsId: 102, source: 'standalone', tabId: 'b', host: '' })
    check('unmount → 收尾下发 run（别带着休眠垫片跑）', JSON.stringify(sleeps(guestB)) === '[false]', JSON.stringify(sleeps(guestB)))
    check('unmount → 日志有 unmount 事件', g.logs.some((l) => l.includes('[webview-lifecycle] unmount')))
    check('unmount → 跟踪数减少', ctl.trackedGuestCount() === 1, String(ctl.trackedGuestCount()))

    // 已销毁的 guest → 只清映射，不调任何 webContents 方法
    const guestD = makeGuest(104, { url: 'https://d.example/' })
    guestD.destroyed = true
    const before = guestD.sends.length
    send({ kind: 'mount', webContentsId: 104, source: 'panel', tabId: 'd', host: '', visible: false, keepAwake: false })
    check('已销毁 guest → 不下发、不入表', guestD.sends.length === before && ctl.trackedGuestCount() === 1)

    // 非法上报被丢弃
    guestA.sends.length = 0
    send({ kind: 'state', webContentsId: 'nope' })
    send(null)
    send({ kind: 'state' })
    check('非法上报被丢弃（无副作用）', guestA.sends.length === 0)

    // did-finish-load / 导航后重算（页面重载后垫片要重新挂上休眠）
    guestA.sends.length = 0
    g.logs.length = 0
    ctl.reapplyWebviewThrottle(101)
    check('reapplyWebviewThrottle 对已跟踪 guest 重新下发当前模式', sleeps(guestA).length === 1, JSON.stringify(sleeps(guestA)))
    check('reapply 里模式没变 → 不刷日志', g.logs.length === 0, JSON.stringify(g.logs))
    check('reapplyWebviewThrottle 对未跟踪 guest 静默跳过', (ctl.reapplyWebviewThrottle(999), true))
    check('trackedGuestMode 可查当前模式', ctl.trackedGuestMode(101) === 'run', String(ctl.trackedGuestMode(101)))
    ctl.forgetWebviewThrottle(101)
    check('forgetWebviewThrottle 清掉映射', ctl.trackedGuestCount() === 0, String(ctl.trackedGuestCount()))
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

    sent.length = 0
    scope.sync([target({ webContentsId: 43, tabId: 't2' }), target({ webContentsId: 44, tabId: 't3' })])
    check('新增两个 guest → 两条 mount', sent.length === 2 && sent.every((r) => r.kind === 'mount'))
    sent.length = 0
    scope.sync([target({ webContentsId: 43, tabId: 't2' })])
    check('少了一个 guest → 只给它发 unmount', sent.length === 1 && sent[0].kind === 'unmount' && sent[0].webContentsId === 44)

    sent.length = 0
    scope.dispose()
    check('dispose → 剩余 guest 全部上报 unmount', sent.length === 1 && sent[0].webContentsId === 43)

    sent.length = 0
    const scope2 = mod.createWebviewThrottleScope()
    scope2.sync([target()])
    scope2.sync([target({ host: 'b.example' })])
    check('host 变化 → 重发 state（兜底 host 保持准确）', sent.length === 2 && sent[1].host === 'b.example')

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

/* ── 计时器垫片（preload 注入主世界的代码）行为真跑 ──────────────────── */
async function testTimerShim() {
  section('8. 计时器垫片行为（真跑 preload 里的主世界代码）')
  const preloadSrc = read('src/preload/webview.ts')
  const start = preloadSrc.indexOf('const timerSleepCode = `')
  const end = preloadSrc.indexOf('`\n\nfunction applySleepState')
  check('preload 里能找到 timerSleepCode 模板字符串', start > 0 && end > start)
  const raw = preloadSrc.slice(start + 'const timerSleepCode = `'.length, end)
  // 模板字符串里只有反斜杠转义（没有 ${} 插值），还原成真实 JS
  const shimCode = raw.replace(/\\`/g, '`').replace(/\\\$/g, '$')
  check('垫片代码不含插值（纯静态脚本）', !raw.includes('${'))

  // 用最小假 window 跑起来
  const sandbox = {}
  const timers = []
  const fakeWindow = {
    setTimeout: (fn, delay) => {
      const id = timers.length + 1
      timers.push({ id, fn, delay, cleared: false, repeat: false })
      return id
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id)
      if (t) t.cleared = true
    },
    setInterval: (fn, delay) => {
      const id = timers.length + 1
      timers.push({ id, fn, delay, cleared: false, repeat: true })
      return id
    },
    clearInterval: (id) => {
      const t = timers.find((x) => x.id === id)
      if (t) t.cleared = true
    }
  }
  sandbox.window = fakeWindow
  new Function('window', shimCode)(fakeWindow)

  check('垫片装上了 __mirWebviewSleepCtl', typeof fakeWindow.__mirWebviewSleepCtl === 'function')

  let ticks = 0
  const intervalId = fakeWindow.setInterval(() => ticks++, 16)
  let timeoutFired = 0
  const timeoutId = fakeWindow.setTimeout(() => timeoutFired++, 500)
  check('挂钩后原生定时器照常排上（唤醒状态行为不变）', timers.length === 2 && timers.every((t) => !t.cleared))
  // 唤醒状态下 tick 正常跑
  timers.find((t) => t.id === timers[0].id).fn()
  check('唤醒状态：interval 回调正常执行', ticks === 1, String(ticks))

  const sleepRes = fakeWindow.__mirWebviewSleepCtl(true)
  check('sleep 生效', sleepRes.asleep === true && sleepRes.changed === true)
  check('休眠时两个原生定时器都被取消（CPU/wakeups 归零的关键）', timers.every((t) => t.cleared), JSON.stringify(timers))
  check('重复 sleep 幂等', fakeWindow.__mirWebviewSleepCtl(true).changed === false)

  // 休眠期间页面新建的定时器不能原生排上
  const beforeCount = timers.length
  const lateId = fakeWindow.setInterval(() => {}, 100)
  check('休眠期间新建的 interval 不排原生定时器', timers.length === beforeCount, `${beforeCount} → ${timers.length}`)
  check('休眠期间新建的定时器仍可用于唤醒后恢复', typeof lateId === 'number')
  const beforeTimeoutCount = timers.length
  fakeWindow.setTimeout(() => {}, 200)
  check('休眠期间新建的 timeout 也不排原生定时器', timers.length === beforeTimeoutCount)

  const wakeRes = fakeWindow.__mirWebviewSleepCtl(false)
  check('wake 生效', wakeRes.asleep === false && wakeRes.changed === true)
  const armed = timers.slice(beforeCount).filter((t) => !t.cleared)
  check('唤醒后按原周期重新挂上（不补跑、不丢）', armed.length >= 2 && armed.some((t) => t.repeat && t.delay === 16), JSON.stringify(armed))
  // interval 必须原周期恢复；timeout 按「剩余时间」恢复（0 ≤ delay ≤ 原 delay），不允许变大
  const armedIntervals = armed.filter((t) => t.repeat)
  const armedTimeouts = armed.filter((t) => !t.repeat)
  check(
    '唤醒后 interval 周期原样保留',
    armedIntervals.length >= 2 &&
      armedIntervals.every((t) => t.delay === 16 || t.delay === 100),
    JSON.stringify(armedIntervals)
  )
  check(
    '唤醒后 timeout 按剩余时间恢复（0 ≤ delay ≤ 原值）',
    armedTimeouts.every((t) => t.delay >= 0 && t.delay <= 500),
    JSON.stringify(armedTimeouts)
  )
  // 唤醒后再 tick 一次仍能跑到原回调
  const before2 = ticks
  armed.find((t) => t.repeat).fn()
  check('唤醒后 interval 原回调继续跑', ticks === before2 + 1, `${before2} → ${ticks}`)

  void timeoutId
  void timeoutFired
  void intervalId

  /* ── B1′ 回归：clear 语义（token 命名空间隔离 + timeout/interval 共享 id 空间）── */
  const mkSandbox = () => {
    const nativeTimers = []
    const w = {
      setTimeout: (fn, delay) => {
        const id = nativeTimers.length + 1
        nativeTimers.push({ id, fn, delay, cleared: false, repeat: false })
        return id
      },
      clearTimeout: (id) => {
        const t = nativeTimers.find((x) => x.id === id)
        if (t) t.cleared = true
      },
      setInterval: (fn, delay) => {
        const id = nativeTimers.length + 1
        nativeTimers.push({ id, fn, delay, cleared: false, repeat: true })
        return id
      },
      clearInterval: (id) => {
        const t = nativeTimers.find((x) => x.id === id)
        if (t) t.cleared = true
      }
    }
    new Function('window', shimCode)(w)
    return { w, timers: nativeTimers }
  }
  const TOKEN_BASE = 1073741824

  // 用例 A（验收原样）：5 个 interval → sleep/wake → 再 20 个 interval → 双清同一个 timeout
  {
    const { w, timers } = mkSandbox()
    const first = []
    for (let i = 0; i < 5; i++) first.push(w.setInterval(() => {}, 16))
    check('B1′/A：返回值是 number（token）', first.every((id) => typeof id === 'number'), JSON.stringify(first))
    check('B1′/A：token 落在自己的命名空间（≥2^30，与原生 id 不相交）', first.every((id) => id >= TOKEN_BASE), JSON.stringify(first))
    w.__mirWebviewSleepCtl(true)
    w.__mirWebviewSleepCtl(false)
    const second = []
    for (let i = 0; i < 20; i++) second.push(w.setInterval(() => {}, 16))
    const liveBefore = timers.filter((t) => !t.cleared).length
    const tId = w.setTimeout(() => {}, 60000)
    w.clearTimeout(tId)
    w.clearTimeout(tId) // 第二次：token 已不在表里，绝不能落回原生 clear
    const liveAfter = timers.filter((t) => !t.cleared).length
    check(
      'B1′/A：重复 clearTimeout 只清掉目标自己，不误杀同页其它 timer',
      liveAfter === liveBefore,
      `${liveBefore} → ${liveAfter}`
    )
    check(
      'B1′/A：25 个 interval 的原生定时器全部存活',
      timers.filter((t) => t.repeat && !t.cleared).length === 25,
      String(timers.filter((t) => t.repeat && !t.cleared).length)
    )
    check('B1′/A：被清掉的那个 timeout 确实停了', timers.filter((t) => !t.repeat && t.cleared).length === 1)
  }

  // 用例 B（验收原样）：clearTimeout 清 interval / clearInterval 清 timeout（DOM 共享 id 空间）
  {
    const { w, timers } = mkSandbox()
    const ivToken = w.setInterval(() => {}, 16)
    const toToken = w.setTimeout(() => {}, 1000)
    w.clearTimeout(ivToken)
    check(
      'B1′/B：clearTimeout(intervalToken) 能交叉取消 interval',
      timers.filter((t) => t.repeat)[0].cleared === true
    )
    w.clearInterval(toToken)
    check(
      'B1′/B：clearInterval(timeoutToken) 能交叉取消 timeout',
      timers.filter((t) => !t.repeat)[0].cleared === true
    )
    // 交叉 clear 不能误伤别的 timer
    const iv2 = w.setInterval(() => {}, 16)
    w.clearTimeout(iv2)
    check('B1′/B：交叉 clear 只作用于目标（其它 timer 不受影响）', timers.filter((t) => t.repeat && !t.cleared).length === 0)
  }

  // 已触发的 timeout 再被 clear 两次（前端最常见的 unmount 写法）不能杀别人
  {
    const { w, timers } = mkSandbox()
    const ivToken = w.setInterval(() => {}, 16)
    const firedToken = w.setTimeout(() => {}, 0)
    timers[1].fn() // 触发：记录应从表里移除
    w.clearTimeout(firedToken)
    w.clearTimeout(firedToken)
    check('B1′：已触发的 timeout 再 clear 两次，不影响同页别的 interval', timers[0].cleared === false)
    void ivToken
  }

  // 休眠中新建 timer → 唤醒后 native id 变了但 token 不变，老 token 仍能 clear
  {
    const { w, timers } = mkSandbox()
    w.__mirWebviewSleepCtl(true)
    const lateToken = w.setTimeout(() => {}, 5000)
    w.__mirWebviewSleepCtl(false)
    const rearmed = timers.filter((t) => !t.repeat)
    check('B1′：休眠中建的 timer 唤醒后被重新挂上', rearmed.length === 1 && !rearmed[0].cleared)
    w.clearTimeout(lateToken)
    check('B1′：唤醒后拿老 token 仍能 clear（token 全程不变）', rearmed[0].cleared === true)
  }

  // 原生 id 透传：字符串形式 setTimeout / 非自己命名空间的 id 走原生语义
  {
    const { w, timers } = mkSandbox()
    const nativeId = w.setTimeout('void 0', 100) // 字符串回调：透传原生，返回原生 id
    check('B1′：字符串回调透传原生（返回原生 id < 2^30）', typeof nativeId === 'number' && nativeId < TOKEN_BASE, String(nativeId))
    w.clearTimeout(nativeId)
    check('B1′：原生 id 的 clear 透传生效', timers[0].cleared === true)
    w.clearTimeout(999999) // 未知的原生 id：透传，不得抛
    check('B1′：未知原生 id 的 clear 不抛异常', true)
  }

  /* ── 休眠期 timer 上限（第 3 个小项）── */
  {
    const { w, timers } = mkSandbox()
    w.__mirWebviewSleepCtl(true)
    const beforeNative = timers.length
    let lastId = 0
    for (let i = 0; i < 5010; i++) lastId = w.setTimeout(() => {}, 1000)
    const overflowNative = timers.length - beforeNative
    check('休眠期 timer 上限：前 5000 个挂起（不排原生定时器）', overflowNative === 10, String(overflowNative))
    check('休眠期 timer 上限：溢出的 10 个直接原生创建并返回原生 id', lastId < TOKEN_BASE, String(lastId))
    w.clearTimeout(lastId)
    check('休眠期 timer 上限：溢出的原生 timer 能被 clear 掉（透传）', timers[timers.length - 1].cleared === true)
    const beforeWake = timers.length
    w.__mirWebviewSleepCtl(false)
    const rearmedAll = timers.slice(beforeWake).filter((t) => !t.cleared && !t.repeat).length
    check('休眠期 timer 上限：唤醒后 5000 个挂起的被重新挂上', rearmedAll === 5000, String(rearmedAll))
  }
}

/* ── 源码级接线门禁 ───────────────────────────────────────────────────── */
function testSourceGates() {
  section('9. 接线门禁（主进程 / 渲染层 / preload / i18n / 持久化）')
  const indexSrc = read('src/main/index.ts')
  const panelSrc = read('src/renderer/src/components/center/BrowserPanel.vue')
  const tabSrc = read('src/renderer/src/components/center/BrowserTab.vue')
  const previewSrc = read('src/renderer/src/components/center/MirPreviewDrawer.vue')
  const centerSrc = read('src/renderer/src/components/center/CenterPane.vue')
  const mainThrottleSrc = read('src/main/webviewThrottle.ts')
  const preloadSrc = read('src/preload/webview.ts')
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

  // 2) B1：全局 disable-background-timer-throttling 已删除，另两个保留
  check('B1：disable-background-timer-throttling 已从 index.ts 删除', !indexSrc.includes("appendSwitch('disable-background-timer-throttling')"))
  check(
    'B1：另两个 switch 保留',
    indexSrc.includes("appendSwitch('disable-backgrounding-occluded-windows')") &&
      indexSrc.includes("appendSwitch('disable-renderer-backgrounding')")
  )

  // 3) 主进程：webview 不再被强制关节流，也不许调 setBackgroundThrottling
  const attachBlock = indexSrc.slice(indexSrc.indexOf("on('will-attach-webview'"), indexSrc.indexOf("on('will-attach-webview'") + 700)
  check('will-attach-webview 不再写 backgroundThrottling', !attachBlock.replace(/\/\/.*$/gm, '').includes('backgroundThrottling'))
  check('did-attach-webview 的 setBackgroundThrottling(false) 已下线', !indexSrc.includes('did-attach-webview'))
  const mainThrottleCode = stripComments(mainThrottleSrc)
  const indexCode = stripComments(indexSrc)
  check('CDP 附着保护存在（debugger.isAttached → run）', mainThrottleSrc.includes('wc.debugger?.isAttached?.()'))
  check('休眠控制器一次都不调 setBackgroundThrottling（实测：true 无效、false 不可逆钉死 120Hz）',
    !/\.setBackgroundThrottling\(/.test(mainThrottleCode))
  check('不使用 CDP 冻结 / 不 attach debugger 会话（实测：内部可见页面返回 ok 但无效）',
    !/setWebLifecycleState/.test(mainThrottleCode) &&
      !/\.debugger\.attach/.test(mainThrottleCode) &&
      !/sendCommand/.test(mainThrottleCode))
  check('CDP 附着只做只读保护（isAttached 查询），绝不 attach/detach',
    (mainThrottleCode.match(/debugger/g) ?? []).length === 1)
  const wcCreated = indexSrc.slice(indexSrc.indexOf("app.on('web-contents-created'"), indexSrc.indexOf("app.on('web-contents-created'") + 6000)
  check('webview 的 did-finish-load 重算当前模式（页面重载后重新挂休眠）', wcCreated.includes('reapplyWebviewThrottle(guestId)'))
  check('webview 销毁时清理映射（forgetWebviewThrottle）', wcCreated.includes("on('destroyed'") && wcCreated.includes('forgetWebviewThrottle(guestId)'))
  check('启动时初始化 webview 休眠控制器', indexSrc.includes('initWebviewThrottle(() => mainWindow)'))

  // 4) 不该动的东西一个都没动
  check('主窗口 renderer 的 backgroundThrottling: false 保持原样', /webviewTag: true,\s*backgroundThrottling: false/.test(indexSrc))
  check('弹窗子窗口的 backgroundThrottling: false 保持原样（含 setBackgroundThrottling(false) 那一处）',
    (indexSrc.match(/backgroundThrottling: false/g) ?? []).length >= 3 &&
      indexCode.includes('childWindow.webContents.setBackgroundThrottling(false)'))
  check('webview 分支里没有任何 setBackgroundThrottling 调用',
    !/setBackgroundThrottling/.test(stripComments(wcCreated)))
  check('pty 相关代码未被改动（pty.ts 里没有 setBackgroundThrottling）', !read('src/main/pty.ts').includes('setBackgroundThrottling'))

  // 5) 红线：不许靠卸载 webview / 改预挂载上限来降 CPU
  check('TAB_PREWARM_MAX 仍为 8（未改懒挂载/上限）', /const TAB_PREWARM_MAX = 8/.test(panelSrc))
  check('STANDALONE_PREWARM_MAX 仍为 8', /const STANDALONE_PREWARM_MAX = 8/.test(centerSrc))
  check('BrowserPanel 未新增 remove()/销毁 webview 的逻辑', !panelSrc.includes('.remove()'))
  check('隐藏仍然用 visibility（未改成 display:none / 条件渲染）',
    panelSrc.includes('.bp-webview-slot.hidden {\n  visibility: hidden;') &&
      centerSrc.includes('.standalone-hidden {\n  visibility: hidden;'))
  check('BrowserPanel 的 webview 列表仍用 stableWebviewTabs 常驻挂载',
    panelSrc.includes('v-for="tab in stableWebviewTabs"') && panelSrc.includes('v-if="tab.url !== NEWTAB_URL && isTabWebviewMounted(tab.id)"'))

  // 6) IPC / preload / 类型声明三处通道名一致
  check("preload 发 webview:throttle", read('src/preload/index.ts').includes("ipcRenderer.send('webview:throttle', report)"))
  check('preload 暴露 reportWebviewThrottle', read('src/preload/index.ts').includes('reportWebviewThrottle:'))
  check('env.d.ts 声明 reportWebviewThrottle', read('src/renderer/env.d.ts').includes('reportWebviewThrottle:'))
  check("main 监听 webview:throttle", mainThrottleSrc.includes("ipcMain.on('webview:throttle'"))
  check('渲染层上报器调的是 reportWebviewThrottle', read('src/renderer/src/utils/webviewThrottle.ts').includes('reportWebviewThrottle?.'))
  check('main 下发休眠指令用 WEBVIEW_SLEEP_CHANNEL', mainThrottleSrc.includes('wc.send(WEBVIEW_SLEEP_CHANNEL'))
  check('main 注册同步休眠状态查询（WEBVIEW_SLEEP_STATE_CHANNEL）', mainThrottleSrc.includes('ipcMain.on(WEBVIEW_SLEEP_STATE_CHANNEL'))
  check('guest preload 装上计时器垫片', preloadSrc.includes('const timerSleepCode = `') && preloadSrc.includes('installTimerSleep()'))
  check('guest preload 监听休眠指令 + 启动时同步查询', preloadSrc.includes('ipcRenderer.on(WEBVIEW_SLEEP_CHANNEL') && preloadSrc.includes('sendSync(WEBVIEW_SLEEP_STATE_CHANNEL)'))
  check('计时器垫片挂在 webFrame.executeJavaScript（页面主世界，先于页面脚本）', preloadSrc.includes('webFrame.executeJavaScript(timerSleepCode)'))
  check('N1：applyEntry / onReport 都校验 getType() === webview',
    (mainThrottleSrc.match(/getType\(\) !== 'webview'/g) ?? []).length >= 2)
  const inspectorSrc = read('src/main/assistant/browserInspector.ts')
  check('B2′：index.ts 在 webview 分支挂了 debugger detach + devtools-opened/closed 重算',
    wcCreated.includes("debugger.on('detach'") &&
      wcCreated.includes("on('devtools-opened'") &&
      wcCreated.includes("on('devtools-closed'") &&
      (wcCreated.match(/markWebviewCdpAttached\(guestId, (true|false)\)/g) ?? []).length === 3)
  // 探针实测：Electron 的 Debugger 没有 'attach' 事件（attach() 后不发事件），不能靠它
  check('B2′：index.ts 不依赖不存在的 debugger attach 事件',
    !wcCreated.includes("debugger.on('attach'") && wcCreated.includes("没有 'attach' 事件"))
  check('B2′：attach/detach 回调里只记状态 + 重算，不 attach/detach 会话',
    !/debugger\.(attach|detach)\(/.test(stripComments(wcCreated)))
  check('B2′：browserInspector 在 debugger.attach() 后立刻 markWebviewCdpAttached(wc.id, true)',
    /wc\.debugger\.attach\('1\.3'\)[\s\S]{0,600}markWebviewCdpAttached\(wc\.id, true\)/.test(inspectorSrc) &&
      inspectorSrc.includes("from '../webviewThrottle'"))
  check('B1′：垫片 token 命名空间隔离 + 单表交叉 clear',
    preloadSrc.includes('var TOKEN_BASE = 1073741824') &&
      preloadSrc.includes('st.timers.get(id)') &&
      preloadSrc.includes('id >= TOKEN_BASE) return') &&
      preloadSrc.includes('window.clearTimeout = clearAny') &&
      preloadSrc.includes('window.clearInterval = clearAny'))
  check('休眠期 timer 上限常量存在', preloadSrc.includes('var MAX_SUSPENDED = 5000'))
  check('N4：日志 host 统一从 guest 自己的 URL 取（entryHost）',
    mainThrottleSrc.includes("hostOfUrl(wc.getURL())") && mainThrottleSrc.includes('function entryHost'))

  // 7) 右键菜单 + 持久化字段
  check('BrowserPanel 右键菜单有「不休眠」项（带勾选态）',
    panelSrc.includes("label: t('browser.keepAwake')") && panelSrc.includes('checked: tab.keepAwake === true'))
  check('LeftPane 独立网页右键菜单有「不休眠」项', read('src/renderer/src/components/left/LeftPane.vue').includes("label: t('browser.keepAwake')"))
  check('TabBar 标签右键菜单有「不休眠」项（browser 类型标签）', read('src/renderer/src/components/center/TabBar.vue').includes("label: t('browser.keepAwake')"))
  check('ContextMenuHost 支持勾选态（check 图标 / 无图标）',
    read('src/renderer/src/components/ContextMenuHost.vue').includes('item.checked === true') &&
      read('src/renderer/src/components/ContextMenuHost.vue').includes('item.checked !== false'))
  for (const [name, expected] of [['zh-CN', '不休眠'], ['en', 'Keep Awake']]) {
    const locale = JSON.parse(read(`src/renderer/src/i18n/locales/${name}.json`))
    check(`${name} 有 browser.keepAwake = ${expected}`, locale.browser?.keepAwake === expected, JSON.stringify(locale.browser?.keepAwake))
  }
  check('BrowserTabState 带 keepAwake 字段', read('src/renderer/src/stores/browser.ts').includes('keepAwake?: boolean'))
  check('browser store 提供 setTabKeepAwake / toggleTabKeepAwake 并 persist()',
    read('src/renderer/src/stores/browser.ts').includes('function setTabKeepAwake') &&
      read('src/renderer/src/stores/browser.ts').includes('function toggleTabKeepAwake') &&
      /function setTabKeepAwake[\s\S]{0,600}persist\(\)/.test(read('src/renderer/src/stores/browser.ts')))
  check('WebPage 带 keepAwake 字段', read('src/renderer/src/stores/webPages.ts').includes('keepAwake?: boolean'))
  check('webPages store 提供 setKeepAwake / toggleKeepAwake 并 persist()',
    read('src/renderer/src/stores/webPages.ts').includes('function setKeepAwake') &&
      /function setKeepAwake[\s\S]{0,500}await persist\(\)/.test(read('src/renderer/src/stores/webPages.ts')))
  const tabsSrc = read('src/renderer/src/stores/tabs.ts')
  check('Tab 带 keepAwake 字段（项目内 browser 标签）', tabsSrc.includes('keepAwake?: boolean'))
  check('N2：tabs.ts load() 读盘时归一 keepAwake（脏值清掉）',
    /!normalizeKeepAwake\(tab\.keepAwake\)[\s\S]{0,120}delete tab\.keepAwake/.test(tabsSrc) && tabsSrc.includes("from '@shared/webviewThrottle'"))

  // 8) 可见性上报链路：CenterPane 是 epoch 的唯一产出方，三个宿主都上报
  check('CenterPane provide 可见性 epoch', centerSrc.includes('provide(WEBVIEW_VISIBILITY_EPOCH, webviewVisibilityEpoch)'))
  check('CenterPane 的 browser-panel-hidden 复用 isBrowserPanelVisible（单一实现）',
    centerSrc.includes("'browser-panel-hidden': !isBrowserPanelVisible(bp.id)"))
  check('BrowserPanel 上报 source=panel 且 watchEffect flush:post',
    panelSrc.includes("source: 'panel' as const") && panelSrc.includes("{ flush: 'post' }"))
  check('BrowserTab 上报 standalone/panel 两种来源', tabSrc.includes("isStandalone.value ? 'standalone' : 'panel'"))
  check('MirPreviewDrawer 上报 source=preview', previewSrc.includes("source: 'preview'"))
  check('三处都调用 webviewGuestWebContentsId（webContents.fromId 的 guest id）',
    panelSrc.includes('webviewGuestWebContentsId(') &&
      tabSrc.includes('webviewGuestWebContentsId(') &&
      previewSrc.includes('webviewGuestWebContentsId('))
  check('三处卸载时都 dispose（guest 销毁清理映射）',
    panelSrc.includes('throttleScope.dispose()') &&
      tabSrc.includes('throttleScope.dispose()') &&
      previewSrc.includes('throttleScope.dispose()'))
  check('主进程用 webContents.fromId 取 guest', mainThrottleSrc.includes('webContents.fromId(id)'))

  // 9) 红线：新文件里不许出现具体站点域名
  const DOMAIN_RE = /https?:\/\/|\.(com|cn|net|org|io)\b/i
  for (const p of [
    'src/shared/webviewThrottle.ts',
    'src/main/webviewThrottle.ts',
    'src/renderer/src/utils/webviewThrottle.ts',
    'src/preload/webview.ts'
  ]) {
    const src = read(p)
    check(`${p} 没有硬编码站点域名/URL`, !DOMAIN_RE.test(src), (src.match(DOMAIN_RE) ?? [])[0])
  }
  check('selftest 自己在 package.json 里有入口脚本', typeof pkg.scripts['webview-throttle:selftest'] === 'string')
  check('@shared/webviewThrottle 存在', existsSync(rel('src/shared/webviewThrottle.ts')))
}

console.log(`\n${failed === 0 ? '✅' : '❌'} webview-throttle:selftest 通过 ${passed} / 失败 ${failed}`)
if (failed > 0) {
  console.error('失败项：\n  - ' + failures.join('\n  - '))
  process.exit(1)
}
