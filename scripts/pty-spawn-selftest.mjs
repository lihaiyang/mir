#!/usr/bin/env node
/**
 * node-pty spawn 自检（防复发闸）
 *
 * 复现并锁死的回归：热更新模式下 `bootstrap.injectShellNodePaths()` 曾把
 * `app.asar.unpacked/node_modules` unshift 到 NODE_PATH 首位，于是主进程
 * `require('node-pty')` 命中磁盘上真实的 unpacked 副本；node-pty 的
 * lib/unixTerminal.js 会对 `path.resolve(__dirname, 'prebuilds/.../spawn-helper')`
 * 再做一次 `.replace('app.asar','app.asar.unpacked')`，得到不存在的
 * `app.asar.unpacked.unpacked/...` → posix_spawn ENOENT → node-pty 只抛出
 * 误导性的 `Error: posix_spawnp failed.` → 终端整个不可用。
 *
 * 本脚本用 `ELECTRON_RUN_AS_NODE=1`（无窗口、不碰任何 userData profile）拉起
 * 真实外壳二进制，在三种解析方式下断言 spawn 行为：
 *
 *   1. explicit-asar  —— src/main/pty.ts 的加载方式（Fix A）：必须 spawn 成功
 *   2. asar-first     —— NODE_PATH 里 app.asar/node_modules 在前（Fix B）：必须 spawn 成功
 *   3. unpacked-first —— 修复前的顺序（仅作诊断：用来证明本闸确实覆盖了该回归）
 *
 * 找不到已安装的 MIR.app / 没有 asar + unpacked node-pty（例如纯净 CI 容器）时
 * 明确打印 SKIP 原因并以 0 退出，避免误红。
 *
 * 用法：node scripts/pty-spawn-selftest.mjs
 * 可选环境变量：
 *   MIR_APP_BIN  覆盖外壳可执行文件路径（默认 /Applications/MIR.app/Contents/MacOS/MIR）
 *   MIR_APP_ASAR 覆盖 app.asar 路径（默认由 MIR_APP_BIN 推导）
 *   MIR_SELFTEST_FORCE=1  缺少 app 时也失败（用于确保 CI 真的跑了这条闸）
 *
 * 没有安装包时（纯净 CI）算术断言**不再静默略过**：脚本会自建一棵最小 asar 树
 * （app.asar + unpacked/node_modules/node-pty/prebuilds/<plat>/pty.node + spawn-helper）
 * 拿它做同一组真实 stat 断言。而只要树上真的存在 pty.node（= 这就是一份“安装包”，
 * 包括人为伪造的），spawn-helper 缺失就一律判 FAIL —— 以前那种
 * `if (present.errno === '-' || !fs.existsSync(...))` 的写法对这个场景恒真，会谎报绿灯。
 */

import { spawnSync } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

const failures = []
const notes = []
function fail(msg) {
  failures.push(msg)
  console.error(`FAIL ${msg}`)
}
function note(msg) {
  notes.push(msg)
  console.log(msg)
}

// ---------------------------------------------------------------- source invariants
// 这些断言不需要安装包，永远执行：防止有人把 NODE_PATH 顺序或 pty.ts 的加载方式改回去。

/** 去掉注释再匹配 —— 否则文档注释里引用的一行旧代码会让断言恒真（变异测试已抓到这个坑）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function checkSourceInvariants() {
  // D4：只在本次真的没有新增失败时才打印 ok —— 以前不管上面攒了多少 FAIL，
  // 结尾都会印一行 `source invariants: ok (…)`，exit code 对但日志自相矛盾。
  const before = failures.length
  const ptySrc = stripComments(fs.readFileSync(path.join(repoRoot, 'src/main/pty.ts'), 'utf8'))
  if (/import\s+\*\s+as\s+pty\s+from\s+'node-pty'/.test(ptySrc)) {
    fail("src/main/pty.ts 又用回了 `import * as pty from 'node-pty'`（会走 NODE_PATH 隐式解析，重新引入 spawn-helper 双 .unpacked bug）")
  }
  if (!/app\.getAppPath\(\)/.test(ptySrc) || !/node_modules['"],\s*['"]node-pty/.test(ptySrc)) {
    fail("src/main/pty.ts 不再显式从 app.getAppPath()/node_modules/node-pty 加载 node-pty（Fix A 被回退）")
  }
  // F-b：不要用 existsSync(package.json) 当门禁（依赖 asar 索命命中，miss 时会静默滑到中毒副本）
  if (/existsSync\(\s*join\(\s*candidate,\s*'package\.json'\s*\)\s*\)/.test(ptySrc)) {
    fail('src/main/pty.ts 又用 existsSync(candidate/package.json) 做加载门禁（F-b 被回退），应改为 require 后校验解析结果')
  }
  // F-a：落到 app.asar.unpacked 时必须报错，不得继续加载
  if (!/app\.asar\.unpacked/.test(ptySrc) || !/refusing to load node-pty from the unpacked tree/.test(ptySrc)) {
    fail('src/main/pty.ts 缺少「解析到 app.asar.unpacked 就报错」的守卫（F-a 被回退），静默回退到中毒路径会重新引入 posix_spawnp failed.')
  }
  // D3：诊断不得对已在 .unpacked 内的路径再 replace 一次（必须先判 .unpacked 再判 app.asar）
  const helperSrc = stripComments(fs.readFileSync(path.join(repoRoot, 'src/main/ptyHelperPath.ts'), 'utf8'))
  const iUnpacked = helperSrc.indexOf("includes('app.asar.unpacked')")
  const iAsar = helperSrc.indexOf("includes('app.asar')")
  if (iUnpacked === -1 || iAsar === -1 || iUnpacked > iAsar) {
    fail('src/main/ptyHelperPath.ts 的 describePath 未先判 app.asar.unpacked 再做 app.asar → 孪生替换（D3：会把已存在的 .unpacked 文件误报成 ENOENT）')
  }
  if (!/POISONED/.test(helperSrc)) {
    fail('src/main/ptyHelperPath.ts 未在 .unpacked 路径上标注 POISONED（D3 被回退）')
  }
  // 只看 resolveNodePtyHelperPath 的函数体：describePath 里也有同样的 replace 字面量，
  // 在全文上匹配会让这条断言变成恒真。
  const fnStart = helperSrc.indexOf('export function resolveNodePtyHelperPath')
  const fnBody = fnStart === -1 ? '' : helperSrc.slice(fnStart, helperSrc.indexOf('\n}', fnStart))
  if (!fnBody || !/replace\('app\.asar',\s*'app\.asar\.unpacked'\)/.test(fnBody)) {
    fail('src/main/ptyHelperPath.ts 的 resolveNodePtyHelperPath 不再复刻 node-pty 的 replace 算法（D3 被回退）')
  }

  // Fix B 分两处落地，可发布性完全不同：
  //   - hotRuntime.ts：进热更包，且**不参与** runtimeHash —— 改它随热更即时生效，零代价；
  //   - bootstrap.ts：在外壳 asar 内跑，且参与 runtimeHash
  //     （sha256(electron|depsLock|bootstrap.ts+hotUpdateUtils.ts+shared/hotUpdate.ts)）。
  // 而 updater.tryHotUpdate() 对 runtimeHash 是硬门禁：manifest.runtimeHash 与外壳不一致
  // 就直接 fallback 全量包。0.3.68 定位为「热更版」（用户正卡在终端不可用，要 30KB 补丁
  // 秒级送达），一旦带上 bootstrap.ts 的改动，runtimeHash 07ca94b5… → 3c38fbb7…，所有还在
  // 外壳 0.3.60 的客户端都会被踢去全量包，本次 .mirpatch 直接变成死码。
  // 故 0.3.68 暂缓 bootstrap 半边，完整改动保留在分支 feat/bootstrap-nodepath-next-shell，
  // 随下一次外壳全量版本发布（那时 runtimeHash 本来就要变）。
  //
  // 下面这个开关把「暂缓」这个状态本身也钉死：只允许「两处都修好」或「两处都明确暂缓」，
  // 不允许半吊子 —— 半吊子 = 有人改了 bootstrap.ts 却没人抬 runtimeHash/发外壳包，
  // 闸会直接红，避免「以为热更生效了其实没有」。
  const FIX_B_BOOTSTRAP_DEFERRED = true

  const hotSrc = stripComments(fs.readFileSync(path.join(repoRoot, 'src/main/hotRuntime.ts'), 'utf8'))
  // hotRuntime 半边必须始终是 push（app.asar 在前）
  if (/unshift\(\s*unpacked\s*\)/.test(hotSrc)) {
    fail('src/main/hotRuntime.ts 又把 app.asar.unpacked/node_modules unshift 到 NODE_PATH 首位（Fix B 被回退）')
  }
  if (!/paths\.push\(unpacked\)/.test(hotSrc)) {
    fail('src/main/hotRuntime.ts 未把 app.asar.unpacked/node_modules 以追加方式加入 NODE_PATH 列表')
  }

  const bootSrc = stripComments(fs.readFileSync(path.join(repoRoot, 'src/main/bootstrap.ts'), 'utf8'))
  if (FIX_B_BOOTSTRAP_DEFERRED) {
    // 暂缓态：bootstrap.ts 必须保持外壳既有行为（unshift）。若有人把它改成 push 却没同步
    // 移除本开关 + 发外壳全量包，这里报错。
    if (/candidates\.push\(unpacked\)/.test(bootSrc)) {
      fail(
        'src/main/bootstrap.ts 已改为 push(unpacked)，但 Fix B 仍标记为暂缓：' +
          '请同步移除 FIX_B_BOOTSTRAP_DEFERRED 并发外壳全量包（runtimeHash 会变，热更通道会断）'
      )
    } else if (!/unshift\(\s*unpacked\s*\)/.test(bootSrc)) {
      fail('src/main/bootstrap.ts 既不在暂缓态（unshift）也不在修复态（push）：NODE_PATH 注入逻辑疑似丢失')
    }
  } else if (!/candidates\.push\(unpacked\)/.test(bootSrc)) {
    fail('src/main/bootstrap.ts 未把 app.asar.unpacked/node_modules 以追加方式加入 candidates')
  }
  if (failures.length === before) {
    note('source invariants: ok (pty.ts 显式 asar 加载 + 拒绝 unpacked 回退 + NODE_PATH 顺序 asar 优先)')
  } else {
    console.error(`source invariants: ${failures.length - before} 项不变量失败（上方已逐条列出）`)
  }
}

// ---------------------------------------------------------------- helperPath 算术（D3）
// 把纯函数模块 src/main/ptyHelperPath.ts 用 esbuild 编译成 cjs 直接跑真实源码：
// 锁死「打印出来的路径 = node-pty 真正会去 spawn 的那条」+「已在 .unpacked 内的路径不得再 replace」。
/**
 * 一棵能支撑算术断言的 asar 树：`<asar>` 文件 + `<asar>.unpacked/…/node-pty/prebuilds/<plat>/pty.node`。
 * 只看 pty.node 在不在 —— 这就是 node-pty 选 native 目录的依据，也决定了 helper 是否“应该”存在。
 */
function hasArithmeticTree(asar) {
  const platDir = `prebuilds/${process.platform}-${process.arch}`
  const node = path.join(`${asar}.unpacked`, 'node_modules', 'node-pty', platDir, 'pty.node')
  return fs.existsSync(asar) && fs.existsSync(node)
}

/**
 * 纯净 CI 没有安装包时自建一棵最小树，让「helperPath 算术 / describePath 不二次 replace /
 * probePath 能读出真实 mode」这些断言仍然真跑（否则它们会被静默略过 = 闸不存在）。
 */
function buildSyntheticAsarTree(root) {
  const asar = path.join(root, 'synthetic', 'app.asar')
  const platDir = `prebuilds/${process.platform}-${process.arch}`
  const ptyDir = path.join(`${asar}.unpacked`, 'node_modules', 'node-pty', platDir)
  fs.mkdirSync(ptyDir, { recursive: true })
  fs.writeFileSync(asar, '')
  fs.writeFileSync(path.join(ptyDir, 'pty.node'), '')
  const helper = path.join(ptyDir, 'spawn-helper')
  fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.chmodSync(helper, 0o755)
  return asar
}

function checkHelperPathArithmetic(asar, opts = {}) {
  const before = failures.length
  const helperSrc = path.join(repoRoot, 'src/main/ptyHelperPath.ts')
  if (!fs.existsSync(helperSrc)) {
    fail('src/main/ptyHelperPath.ts 不存在，无法校 helperPath 算术')
    return
  }
  const esbuildBin = path.join(repoRoot, 'node_modules', '.bin', 'esbuild')
  if (!fs.existsSync(esbuildBin)) {
    note('helperPath arithmetic: SKIP (找不到 esbuild)')
    return
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-pty-helperpath-'))
  const outFile = path.join(tmpDir, 'ptyHelperPath.cjs')
  try {
    execFileSync(
      esbuildBin,
      [helperSrc, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
      { cwd: repoRoot, stdio: 'pipe' }
    )
  } catch (e) {
    fail(`ptyHelperPath.ts 编译失败: ${(e.stderr || e.message || '').toString().trim()}`)
    fs.rmSync(tmpDir, { recursive: true, force: true })
    return
  }

  const mod = require(outFile)
  // 选断言目标：真实/指定的 asar 树上真有 pty.node 就用它（缺 spawn-helper 必须 FAIL）；
  // 完全找不到安装包时才退到自建树 —— 并明确打印，绝不静默。
  let targetAsar = asar
  if (hasArithmeticTree(asar)) {
    note(`helperPath arithmetic: 断言目标 = 真实 asar 树 ${asar}`)
  } else if (opts.selfBuild !== false) {
    targetAsar = buildSyntheticAsarTree(tmpDir)
    const why = !fs.existsSync(asar) ? 'app.asar 不存在' : 'asar 树上没有 prebuilds/<plat>/pty.node'
    note(
      `helperPath arithmetic: ${asar} 不可用（${why}）→ 改用自建临时树 ${targetAsar} ` +
        '做同一组真实 stat 断言（绝不静默略过断言）'
    )
  } else {
    // 全量模式（已经有安装包）不允许退化成自建树：布局异常就直接判 FAIL。
    note(`helperPath arithmetic: ${asar} 上缺 prebuilds/<plat>/pty.node（安装包布局异常）→ 直接对真实路径断言`)
  }
  const platDir = `prebuilds/${process.platform}-${process.arch}`
  const expectHealthy = path.join(`${targetAsar}.unpacked`, 'node_modules', 'node-pty', platDir, 'spawn-helper')
  const nodePtyAsarDir = path.join(targetAsar, 'node_modules', 'node-pty')
  // 注入「只有 prebuilds 存在」，避免依赖本机是否编译过 build/Release
  const onlyPrebuilds = (p) => p.includes(platDir)

  const healthy = mod.resolveNodePtyHelperPath(nodePtyAsarDir, onlyPrebuilds)
  if (healthy.helperPath === expectHealthy && healthy.poisoned === false) {
    note(`helperPath(asar)      : ${healthy.helperPath}  ✓ 与 node-pty 真正会用的路径一致`)
  } else {
    fail(`helperPath(asar) 算错: 得到 ${healthy.helperPath}，期望 ${expectHealthy}（poisoned=${healthy.poisoned}）`)
  }

  const poisoned = mod.resolveNodePtyHelperPath(
    path.join(`${targetAsar}.unpacked`, 'node_modules', 'node-pty'),
    onlyPrebuilds
  )
  if (poisoned.poisoned === true && poisoned.helperPath.includes('app.asar.unpacked.unpacked')) {
    note(`helperPath(unpacked)  : 正确标出 POISONED -> ${poisoned.helperPath}`)
  } else {
    fail(`helperPath(unpacked) 未识别中毒路径: ${poisoned.helperPath}（poisoned=${poisoned.poisoned}）`)
  }

  // D3 核心断言：一段已存在的 .unpacked 路径绝不能被二次 replace 成 .unpacked.unpacked
  // 前提（helper 真的存在）必须显式断言：以前这里裹在 `if (existsSync)` 里，缺 helper 时
  // 整组断言被静默略过，连一行提示都没有。
  const helperExists = fs.existsSync(expectHealthy)
  if (!helperExists) {
    fail(`期望的 spawn-helper 不存在: ${expectHealthy}（算术断言无从成立，说明该 asar 树的 node-pty 打包不完整）`)
  } else {
    const descHealthy = mod.describePath(expectHealthy)
    if (descHealthy.includes('disk=')) {
      fail(`describePath 对已在 .unpacked 内的路径又做了孪生 replace（D3 回归）: ${descHealthy}`)
    } else if (!/mode=[0-7]{3}/.test(descHealthy)) {
      fail(`describePath 未报出已存在 helper 的真实权限位: ${descHealthy}`)
    } else {
      note(`describePath(真实 helper): ${descHealthy}  ✓ 不再误报 ENOENT`)
    }
  }
  const descPoisoned = mod.describePath(poisoned.helperPath)
  if (descPoisoned.includes('POISONED')) {
    note('describePath(中毒路径): 正确标注 POISONED')
  } else {
    fail(`describePath 未对 .unpacked.unpacked 标 POISONED: ${descPoisoned}`)
  }

  // errno 必须来自 statSync，而不是 node-pty 抛的裸 Error（它恒为 undefined）
  const missing = mod.probePath(path.join(tmpDir, 'definitely-not-here'))
  if (missing.errno === 'ENOENT') {
    note('probePath(不存在路径): errno=ENOENT  ✓ errno 不再恒为 -')
  } else {
    fail(`probePath 对不存在路径的 errno 不是 ENOENT: ${JSON.stringify(missing)}`)
  }
  // 以前这里写作 `present.errno === '-' || !fs.existsSync(expectHealthy)`：第二个析取项
  // 让整条断言对「helper 不存在」恒真 —— 伪造一棵缺 spawn-helper 的 asar 树也照样绿灯。
  // 现在拆成两步：先断言 helper 真的存在，再断言它的 errno 为 '-'。
  const present = mod.probePath(expectHealthy)
  if (!helperExists) {
    fail(`期望的 spawn-helper 不存在: ${expectHealthy}（probePath 只能报 ${present.errno}，无法验证 errno 不误报）`)
  } else if (present.errno !== '-') {
    fail(`probePath 对真实存在的 helper 报了 errno=${present.errno}: ${expectHealthy}`)
  } else {
    note('probePath(真实 helper): 可 stat，errno 不误报')
  }

  if (failures.length === before) note('helperPath arithmetic: ok (D3 断言全部成立)')
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

// ---------------------------------------------------------------- locate a real shell
const DEFAULT_BIN = '/Applications/MIR.app/Contents/MacOS/MIR'

function resolveShellTarget() {
  const bin = process.env.MIR_APP_BIN || DEFAULT_BIN
  const asar = process.env.MIR_APP_ASAR || path.join(path.dirname(path.dirname(bin)), 'Resources', 'app.asar')
  return { bin, asar }
}

function skip(reason) {
  console.log(`SKIP pty-spawn-selftest: ${reason}`)
  if (process.env.MIR_SELFTEST_FORCE === '1') {
    console.error('MIR_SELFTEST_FORCE=1 要求本闸必须真跑，但环境不满足，判失败。')
    process.exit(1)
  }
  process.exit(0)
}

// ---------------------------------------------------------------- probe (runs inside ELECTRON_RUN_AS_NODE)
const PROBE_SOURCE = String.raw`
const path = require('path')
const fs = require('fs')
const Module = require('module')

const APP = process.argv[2]
const mode = process.argv[3]
const unpackedMods = APP + '.unpacked/node_modules'
const asarMods = path.join(APP, 'node_modules')

// 复刻 bootstrap.injectShellNodePaths()（修复后 = asar 在前）
process.env.NODE_PATH =
  mode === 'unpacked-first' ? [unpackedMods, asarMods].join(':') : [asarMods, unpackedMods].join(':')
Module._initPaths()

let pty
try {
  pty = mode === 'explicit-asar' ? require(path.join(asarMods, 'node-pty')) : require('node-pty')
} catch (e) {
  console.log('RESOLVE_FAIL ' + e.message)
  process.exit(2)
}

let proc
try {
  proc = pty.spawn('/bin/zsh', ['-l'], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: '/tmp',
    env: Object.assign({}, process.env, { LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' })
  })
} catch (e) {
  console.log('SPAWN_FAIL ' + (e && e.message))
  process.exit(3)
}

let out = ''
proc.onData((d) => { out += d })
proc.write('echo SELFTEST_OK\r')
const deadline = Date.now() + 8000
const timer = setInterval(() => {
  if ((out.match(/SELFTEST_OK/g) || []).length >= 2) {
    clearInterval(timer)
    console.log('SPAWN_OK')
    try { proc.kill() } catch {}
    setTimeout(() => process.exit(0), 100)
    return
  }
  if (Date.now() > deadline) {
    clearInterval(timer)
    console.log('SPAWN_TIMEOUT ' + JSON.stringify(out.slice(-300)))
    try { proc.kill() } catch {}
    setTimeout(() => process.exit(4), 100)
  }
}, 100)
proc.onExit(({ exitCode }) => {
  if ((out.match(/SELFTEST_OK/g) || []).length < 2) {
    console.log('SPAWN_EXITED_EARLY code=' + exitCode + ' ' + JSON.stringify(out.slice(-300)))
    process.exit(5)
  }
})
`

function runProbe(bin, asar, mode, probePath) {
  const res = spawnSync(bin, [probePath, asar, mode], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 40000
  })
  const stdout = (res.stdout || '').trim()
  const stderr = (res.stderr || '').trim()
  return { ok: res.status === 0 && stdout.includes('SPAWN_OK'), status: res.status, stdout, stderr }
}

// ---------------------------------------------------------------- main
checkSourceInvariants()

// 变异测试 / CI 源码门禁模式：只跑不需要安装包的断言，不 spawn 任何进程。
if (process.env.MIR_SELFTEST_SOURCE_ONLY === '1') {
  checkHelperPathArithmetic(
    process.env.MIR_APP_ASAR ||
      path.join(path.dirname(path.dirname(process.env.MIR_APP_BIN || '/Applications/MIR.app/Contents/MacOS/MIR')), 'Resources', 'app.asar')
  )
  if (failures.length) {
    console.error(`\npty-spawn-selftest(source-only): ${failures.length} 项失败`)
    process.exit(1)
  }
  console.log('\npty-spawn-selftest(source-only): ok')
  process.exit(0)
}

if (process.platform === 'win32') {
  skip('win32 上 node-pty 用 conpty，本回归（spawn-helper 双 .unpacked）不适用')
}

const { bin, asar } = resolveShellTarget()
if (!fs.existsSync(bin)) skip(`找不到外壳可执行文件 ${bin}（可用 MIR_APP_BIN 指定）`)
if (!fs.existsSync(asar)) skip(`找不到 app.asar: ${asar}（MIR 尚未打包安装？）`)
if (!fs.existsSync(`${asar}.unpacked/node_modules/node-pty/package.json`)) {
  skip(`app.asar.unpacked/node_modules/node-pty 不存在（node-pty 未 unpack），无从断言: ${asar}.unpacked`)
}

note(`target: ${bin}`)
note(`asar  : ${asar}`)

checkHelperPathArithmetic(asar, { selfBuild: false })

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-pty-selftest-'))
const probePath = path.join(probeDir, 'probe.cjs')
fs.writeFileSync(probePath, PROBE_SOURCE, { mode: 0o600 })

try {
  // 1) Fix A：显式从 app.asar 加载 —— 必须成功
  const explicit = runProbe(bin, asar, 'explicit-asar', probePath)
  if (explicit.ok) {
    note('explicit-asar : SPAWN_OK  (src/main/pty.ts 的加载方式可用)')
  } else {
    fail(`explicit-asar 模式 spawn 失败（status=${explicit.status}）\n  stdout: ${explicit.stdout}\n  stderr: ${explicit.stderr}`)
  }

  // 2) Fix B：NODE_PATH 里 app.asar 在前 —— 必须成功
  const asarFirst = runProbe(bin, asar, 'asar-first', probePath)
  if (asarFirst.ok) {
    note('asar-first    : SPAWN_OK  (NODE_PATH 顺序修复有效)')
  } else {
    fail(`asar-first 模式 spawn 失败（status=${asarFirst.status}）\n  stdout: ${asarFirst.stdout}\n  stderr: ${asarFirst.stderr}`)
  }

  // 3) 诊断（不作为门禁）：unpacked 在前的旧顺序 —— 预期失败，用于证明本闸确实覆盖该回归
  const unpackedFirst = runProbe(bin, asar, 'unpacked-first', probePath)
  if (unpackedFirst.ok) {
    note('unpacked-first: SPAWN_OK  (note: 当前 node-pty 版本已能自行处理 unpacked 路径，回归不再复现；本闸仍保留上述两条断言)')
  } else {
    note(`unpacked-first: 预期内的失败（回归可控复现）-> ${unpackedFirst.stdout.split('\n').pop()}`)
  }
} finally {
  try { fs.rmSync(probeDir, { recursive: true, force: true }) } catch {}
}

if (failures.length) {
  console.error(`\npty-spawn-selftest: ${failures.length} 项失败`)
  process.exit(1)
}
console.log('\npty-spawn-selftest: ok')
