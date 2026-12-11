/**
 * node-pty spawn-helper 路径诊断（纯函数，无 electron 依赖）。
 *
 * 为什么单独成一个模块：这一段"算术"是整条终端链路上最容易自我欺骗的地方 ——
 * 诊断代码一旦复刻了被诊断的 bug，日志就会把人指向不存在的路径。抽成纯函数后
 * `scripts/pty-spawn-selftest.mjs` 可以用 esbuild 直接把它编译出来做行为断言
 * （健康路径 / 中毒路径 / describePath 不得二次 replace），不必启动整个主进程。
 *
 * node-pty 的真实行为（node-pty@1.1.0）：
 *   lib/utils.js  loadNativeModule('pty') → 依次试
 *       ../build/Release/ → ./build/Release/ → ../build/Debug/ →
 *       ./build/Debug/    → ../prebuilds/<platform>-<arch>/ → ./prebuilds/<platform>-<arch>/
 *     （相对 lib/ 目录，返回 `dir` 形如 `../prebuilds/darwin-arm64/`）
 *   lib/unixTerminal.js
 *       helperPath = native.dir + '/spawn-helper'
 *       helperPath = path.resolve(__dirname, helperPath)
 *       helperPath = helperPath.replace('app.asar', 'app.asar.unpacked')
 *       helperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked')
 *
 * 关键点：只要 `__dirname` 已经在 `app.asar.unpacked` 里面（= node-pty 被从磁盘上
 * 真实的 unpacked 副本加载），那次 replace 就会再拼一层，得到
 * `app.asar.unpacked.unpacked/...` —— 物理上永远不存在 → posix_spawn ENOENT →
 * node-pty 只抛出误导性的 `Error: posix_spawnp failed.`。
 */
import * as fs from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * node-pty/lib/utils.js 里的 dirs × relative 两层循环展开（顺序必须一致，
 * 否则我们打印的 helper 路径不是它真正会去 spawn 的那一条）。
 */
const NATIVE_DIRS = [
  '../build/Release/',
  './build/Release/',
  '../build/Debug/',
  './build/Debug/',
  `../prebuilds/${process.platform}-${process.arch}/`,
  `./prebuilds/${process.platform}-${process.arch}/`
] as const

/** 全部候选都 require 不到时 node-pty 会直接抛错；诊断按最常见的 prebuilds 目录报。 */
const FALLBACK_NATIVE_DIR_INDEX = 4

export interface HelperProbe {
  /** node-pty 真正会去 posix_spawn 的 helper 路径（已按它的算法做过替换） */
  helperPath: string
  /** node-pty 选中的 native 目录（相对 lib/，形如 ../prebuilds/darwin-arm64/） */
  nativeDir: string
  /**
   * true = node-pty 的 __dirname 已在 app.asar.unpacked 内，它自己那次 replace
   * 把路径改写成了 app.asar.unpacked.unpacked/…（必然 ENOENT）。
   */
  poisoned: boolean
}

/**
 * 复刻 node-pty 的内部算法，算出它真正会去用的 spawn-helper 路径。
 *
 * @param nodePtyDir node-pty 包目录（即 lib/ 的上一级）
 * @param exists     存在性探测（默认 fs.existsSync；单测可注入，避免依赖真实 asar）
 */
export function resolveNodePtyHelperPath(
  nodePtyDir: string,
  exists: (p: string) => boolean = fs.existsSync
): HelperProbe {
  const libDir = join(nodePtyDir, 'lib')
  const nativeDir =
    NATIVE_DIRS.find((d) => exists(resolve(libDir, d, 'pty.node'))) ?? NATIVE_DIRS[FALLBACK_NATIVE_DIR_INDEX]

  let helperPath = resolve(libDir, `${nativeDir}/spawn-helper`)
  // 逐字复刻 node-pty 的两次替换 —— 包括"中毒时也照做"，因为我们要报的是
  // 它真正会去 spawn 的路径，而不是我们希望的路径。
  helperPath = helperPath.replace('app.asar', 'app.asar.unpacked')
  helperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked')

  return {
    helperPath,
    nativeDir,
    poisoned: helperPath.includes('app.asar.unpacked.unpacked')
  }
}

export interface PathProbe {
  /** `mode=755` 或 `stat=ENOENT` / `stat=EACCES` … */
  label: string
  /** fs.statSync 得到的 errno 码；文件存在且可 stat 时为 '-' */
  errno: string
  /** statSync 出来的权限位（八进制字符串），stat 失败时为空 */
  mode: string
}

/** 对单个路径做 stat，把结果压成一行可读标签（绝不吞掉真实 errno）。 */
export function probePath(target: string): PathProbe {
  try {
    const mode = (fs.statSync(target).mode & 0o777).toString(8)
    return { label: `mode=${mode}`, errno: '-', mode }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code || 'unknown'
    return { label: `stat=${code}`, errno: code, mode: '' }
  }
}

/** `disk=` 那一栏用短标签（mode 只写数字，errno 原样写码），和主栏不重复。 */
function shortProbe(target: string): string {
  const p = probePath(target)
  return p.errno === '-' ? p.mode : p.errno
}

/**
 * 描述一个 spawn-helper 候选路径 + 它真实的磁盘状态。
 *
 * 两条铁律（否则诊断本身会误导人）：
 *  1. 路径已经在 `app.asar.unpacked` 里时**绝不再做一次 replace**：那会算出
 *     `app.asar.unpacked.unpacked`，把"文件明明存在且可执行"误报成 `disk=ENOENT`，
 *     并把真正失败的那条路径藏起来。这种路径直接标注 POISONED。
 *  2. 只有 asar 虚拟路径（`…/app.asar/…`）才需要额外的 `disk=` 孪生视图 —— 因为
 *     stat 一个 asar 内的路径是从 asar 头部答复的，会掩盖"磁盘上真实文件不在"这个事实。
 */
export function describePath(target: string): string {
  const self = probePath(target)
  if (target.includes('app.asar.unpacked')) {
    const poisoned = target.includes('app.asar.unpacked.unpacked')
    const suffix = poisoned
      ? ',POISONED:node-pty __dirname 已在 app.asar.unpacked，helper 被二次改写，此路径必然不存在'
      : ''
    return `${target}(${self.label}${suffix})`
  }
  if (target.includes('app.asar')) {
    return `${target}(${self.label},disk=${shortProbe(target.replace('app.asar', 'app.asar.unpacked'))})`
  }
  return `${target}(${self.label})`
}
