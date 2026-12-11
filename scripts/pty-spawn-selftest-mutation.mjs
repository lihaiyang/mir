#!/usr/bin/env node
/**
 * pty-spawn-selftest 的变异测试（确保闸里的断言不是恒真）。
 *
 * 思路：把闸本身 + 它读取的源码复制到临时目录，对副本注入一个个「已知回归」，
 * 再跑闸（MIR_SELFTEST_SOURCE_ONLY=1，只跑不需要安装包的断言）——
 * 每个变异都必须让闸变红，否则说明那条断言是摆设。
 *
 * 覆盖：Fix A（显式 asar 加载）/ Fix B（NODE_PATH 顺序）/ F-a（拒绝 unpacked 回退）/
 *       F-b（require 后校验，而非 existsSync 门禁）/ D3（helperPath 算术与 POISONED 标注）。
 *
 * 用法：node scripts/pty-spawn-selftest-mutation.mjs
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_FILES = [
  'src/main/pty.ts',
  'src/main/ptyHelperPath.ts',
  'src/main/bootstrap.ts',
  'src/main/hotRuntime.ts'
]

/** 每个变异：改一处源码 = 重放一个历史回归，闸必须变红。 */
const MUTATIONS = [
  {
    name: 'Fix A 回退：pty.ts 用回 import * as pty from node-pty',
    file: 'src/main/pty.ts',
    patch: (src) => src.replace("import { app } from 'electron'", "import { app } from 'electron'\nimport * as pty from 'node-pty'"),
    expect: '又用回了'
  },
  {
    name: 'F-a 回退：删掉「解析到 unpacked 就报错」的守卫',
    file: 'src/main/pty.ts',
    patch: (src) => src.replace(/refusing to load node-pty from the unpacked tree/g, 'loading node-pty'),
    expect: '缺少「解析到 app.asar.unpacked 就报错」的守卫'
  },
  {
    name: 'F-b 回退：重新用 existsSync(candidate/package.json) 当门禁',
    file: 'src/main/pty.ts',
    patch: (src) =>
      src.replace(
        '      const mod = require(candidate) as NodePtyModule',
        "      if (!fs.existsSync(join(candidate, 'package.json'))) throw new Error('missing')\n      const mod = require(candidate) as NodePtyModule"
      ),
    expect: 'existsSync(candidate/package.json) 做加载门禁'
  },
  {
    // bootstrap.ts 的 Fix B 在当前版本是「明确暂缓」态（改它会抬 runtimeHash，掐断热更通道）。
    // 因此这个变异双向自适应：
    //   - 修复态（push）：变异回退成 unshift -> 闸应报「unshift 到 NODE_PATH 首位」；
    //   - 暂缓态（unshift）：变异成 push（= 典型半吊子，改了 bootstrap 却没发外壳包）
    //     -> 闸应报「Fix B 仍标记为暂缓」。
    name: 'Fix B 回退：bootstrap 的 NODE_PATH 顺序被改坏',
    file: 'src/main/bootstrap.ts',
    patch: (src) =>
      src.includes('if (fs.existsSync(unpacked)) candidates.push(unpacked)')
        ? src.replace(
            'if (fs.existsSync(unpacked)) candidates.push(unpacked)',
            'if (fs.existsSync(unpacked)) candidates.unshift(unpacked)'
          )
        : src.replace(/if \(fs\.existsSync\(unpacked\)\) candidates\.unshift\(unpacked\)/, 'if (fs.existsSync(unpacked)) candidates.push(unpacked)'),
    expect: (src) =>
      src.includes('candidates.push(unpacked)')
        ? 'unshift 到 NODE_PATH 首位'
        : 'Fix B 仍标记为暂缓'
  },
  {
    name: 'Fix B 回退：hotRuntime 把 unpacked unshift 到首位',
    file: 'src/main/hotRuntime.ts',
    patch: (src) => src.replace('if (fs.existsSync(unpacked)) paths.push(unpacked)', 'if (fs.existsSync(unpacked)) paths.unshift(unpacked)'),
    expect: 'unshift 到 NODE_PATH 首位'
  },
  {
    name: 'D3 回退：describePath 不先判 .unpacked（会对 .unpacked 再 replace 一次）',
    file: 'src/main/ptyHelperPath.ts',
    patch: (src) =>
      src.replace(
        "  const self = probePath(target)\n  if (target.includes('app.asar.unpacked')) {",
        "  const self = probePath(target)\n  if (target.includes('app.asar') && false) {"
      ),
    expect: '未先判 app.asar.unpacked'
  },
  {
    name: 'D3 回退：去掉 POISONED 标注',
    file: 'src/main/ptyHelperPath.ts',
    patch: (src) => src.replace(/POISONED/g, 'NOTE'),
    expect: '未在 .unpacked 路径上标注 POISONED'
  },
  {
    name: 'D3 回退：helperPath 不再复刻 node-pty 的 replace 算法',
    file: 'src/main/ptyHelperPath.ts',
    // 注意：必须锚定带缩进的代码行 —— 文件头注释里也有一模一样的句子，
    // 用裸字符串会先替到注释上，变异实际没生效（本变异测试自己踩过这个坑）。
    patch: (src) => src.replace("\n  helperPath = helperPath.replace('app.asar', 'app.asar.unpacked')", "\n  // replace removed"),
    expect: '不再复刻 node-pty 的 replace 算法'
  }
]

function prepare(root) {
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'main'), { recursive: true })
  fs.copyFileSync(
    path.join(repoRoot, 'scripts', 'pty-spawn-selftest.mjs'),
    path.join(root, 'scripts', 'pty-spawn-selftest.mjs')
  )
  for (const rel of SRC_FILES) {
    fs.copyFileSync(path.join(repoRoot, rel), path.join(root, rel))
  }
  // 让闸里的 esbuild 探测能命中（算术断言需要真实编译 ptyHelperPath.ts）
  const nm = path.join(root, 'node_modules')
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(repoRoot, 'node_modules'), nm, 'dir')
}

function runGate(root, extraEnv = {}) {
  const res = spawnSync(process.execPath, [path.join(root, 'scripts', 'pty-spawn-selftest.mjs')], {
    env: { ...process.env, MIR_SELFTEST_SOURCE_ONLY: '1', ...extraEnv },
    encoding: 'utf8',
    timeout: 120000
  })
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` }
}

/**
 * 闸自检（反「谎报」）：伪造一棵「pty.node 在、spawn-helper 缺失」的 asar 树喂给闸。
 * 闸必须变红 —— 否则说明某条断言在 helper 缺失时恒真。历史 bug：
 *   if (present.errno === '-' || !fs.existsSync(expectHealthy)) note('...不误报')
 * 第二个析取项让整条断言恒真，伪造 asar 也打绿灯，闸就此失效。
 */
function checkGateAgainstMissingHelper(root) {
  const fake = path.join(root, 'fakeasar')
  const platDir = `prebuilds/${process.platform}-${process.arch}`
  const ptyDir = path.join(fake, 'app.asar.unpacked', 'node_modules', 'node-pty', platDir)
  fs.mkdirSync(ptyDir, { recursive: true })
  fs.writeFileSync(path.join(fake, 'app.asar'), '')
  fs.writeFileSync(path.join(ptyDir, 'pty.node'), '')
  const res = runGate(root, { MIR_APP_ASAR: path.join(fake, 'app.asar') })
  return res.status !== 0 && res.out.includes('期望的 spawn-helper 不存在')
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-pty-mutation-'))
let bad = 0
try {
  prepare(root)

  // 0) 对照组：未变异必须绿，否则后面的红都不说明问题
  const control = runGate(root)
  if (control.status === 0) {
    console.log('control（未变异）: PASS (exit 0)')
  } else {
    console.error(`control（未变异）: 意外失败 (exit ${control.status})，变异测试无意义\n${control.out}`)
    process.exit(1)
  }

  // 0b) 反谎报闸自检：缺 spawn-helper 的伪造 asar 树必须让闸变红
  prepare(root)
  if (checkGateAgainstMissingHelper(root)) {
    console.log('control（缺 spawn-helper 的伪造 asar）: PASS (闸确实变红，且报错指向缺失的 helper)')
  } else {
    console.error('control（缺 spawn-helper 的伪造 asar）: 失败 —— 闸对该场景没有变红，说明存在恒真断言（谎报）')
    bad++
  }

  for (const m of MUTATIONS) {
    prepare(root) // 每次从干净副本开始
    const target = path.join(root, m.file)
    const original = fs.readFileSync(target, 'utf8')
    const mutated = m.patch(original)
    if (mutated === original) {
      console.error(`MUTATION-APPLY-FAIL ${m.name}: 变异未能应用到 ${m.file}（源码已变化？）`)
      bad++
      continue
    }
    fs.writeFileSync(target, mutated)
    const res = runGate(root)
    // expect 可为字符串，也可为 (originalSource) => string，用于双向自适应的变异
    const expect = typeof m.expect === 'function' ? m.expect(original) : m.expect
    const detected = res.status !== 0 && res.out.includes(expect)
    if (detected) {
      console.log(`killed   ${m.name}  -> exit ${res.status}, 命中断言「${expect}」`)
    } else {
      console.error(`SURVIVED ${m.name}  -> exit ${res.status}，未命中断言「${expect}」`)
      console.error(res.out.split('\n').slice(-15).join('\n'))
      bad++
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

if (bad) {
  console.error(`\npty-spawn-selftest-mutation: ${bad} 项失败（有变异存活 = 闸里有恒真断言）`)
  process.exit(1)
}
console.log(`\npty-spawn-selftest-mutation: ok (${MUTATIONS.length}/${MUTATIONS.length} 个变异全部被闸杀死)`)
