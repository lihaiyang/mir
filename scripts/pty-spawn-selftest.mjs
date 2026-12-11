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
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

function checkSourceInvariants() {
  const ptySrc = fs.readFileSync(path.join(repoRoot, 'src/main/pty.ts'), 'utf8')
  if (/import\s+\*\s+as\s+pty\s+from\s+'node-pty'/.test(ptySrc)) {
    fail("src/main/pty.ts 又用回了 `import * as pty from 'node-pty'`（会走 NODE_PATH 隐式解析，重新引入 spawn-helper 双 .unpacked bug）")
  }
  if (!/app\.getAppPath\(\)/.test(ptySrc) || !/node_modules['"],\s*['"]node-pty/.test(ptySrc)) {
    fail("src/main/pty.ts 不再显式从 app.getAppPath()/node_modules/node-pty 加载 node-pty（Fix A 被回退）")
  }

  for (const rel of ['src/main/bootstrap.ts', 'src/main/hotRuntime.ts']) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    // 只允许 push（app.asar 在前）；出现 unshift(unpacked) 即为回归
    if (/unshift\(\s*unpacked\s*\)/.test(src)) {
      fail(`${rel} 又把 app.asar.unpacked/node_modules unshift 到 NODE_PATH 首位（Fix B 被回退）`)
    }
  }

  const bootSrc = fs.readFileSync(path.join(repoRoot, 'src/main/bootstrap.ts'), 'utf8')
  if (!/candidates\.push\(unpacked\)/.test(bootSrc)) {
    fail('src/main/bootstrap.ts 未把 app.asar.unpacked/node_modules 以追加方式加入 candidates')
  }
  const hotSrc = fs.readFileSync(path.join(repoRoot, 'src/main/hotRuntime.ts'), 'utf8')
  if (!/paths\.push\(unpacked\)/.test(hotSrc)) {
    fail('src/main/hotRuntime.ts 未把 app.asar.unpacked/node_modules 以追加方式加入 NODE_PATH 列表')
  }
  note('source invariants: ok (pty.ts 显式 asar 加载 + NODE_PATH 顺序 asar 优先)')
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
