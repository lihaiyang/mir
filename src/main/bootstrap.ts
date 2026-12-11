/**
 * MIR 极简 Bootstrap 外壳入口（package.json "main": "out/main/bootstrap.js"）。
 *
 * 职责：
 * 1. dev 通道自动隔离 userData 到 mir-dev（必须在读写 hot-updates 之前执行）。
 * 2. 开发模式 (!app.isPackaged) 直接加载内置 ./index.js，不激活热更新。
 * 3. 打包模式下：
 *    - 读取外壳内置 out/build-meta.json 拿到 shell runtimeHash；
 *    - 评估 userData/hot-updates/active.json 与 boot-state.json（版本高于壳版本、channel/runtimeHash 匹配、
 *      黑名单 & 连续 2 次启动失败自动拉黑回滚、可选 Ed25519 验签、入口文件 SHA256 校验）；
 *    - 注入 app.asar/node_modules（及 app.asar.unpacked/node_modules）到 NODE_PATH + Module._initPaths()；
 *    - 暴露 globalThis.__MIR_RUNTIME__（含 markBootOk()）；
 *    - try { require(hotMainEntry) } catch { 自动拉黑并立即 fallback 到 require('./index.js') }。
 */

import { app } from 'electron'
import * as fs from 'node:fs'
import * as Module from 'node:module'
import * as path from 'node:path'
import {
  HOT_UPDATE_PUBLIC_KEY_PEM,
  type BuildMeta,
  type HotRuntimeGlobal,
  type HotUpdateBootState
} from '../shared/hotUpdate'
import {
  blacklistVersionAndFallback,
  evaluateHotBootstrap,
  getVersionChannel,
  readJsonSafe,
  writeJsonAtomic
} from './hotUpdateUtils'

// 在读取任何 userData 路径之前完成 dev 通道 userData 隔离，确保 stable / dev 各自独立热更新目录。
if (process.env.ELECTRON_RENDERER_URL || app.getVersion().includes('-dev')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'mir-dev'))
}

function injectShellNodePaths(): void {
  const appPath = app.getAppPath()
  // App.asar/node_modules MUST stay first: Electron's asar layer transparently
  // redirects `unpacked: true` files (node-pty, quickjs-wasi, …) to
  // app.asar.unpacked, so dependencies still resolve there. Putting the real
  // app.asar.unpacked/node_modules *first* instead makes `require('node-pty')`
  // return the on-disk copy whose __dirname is already ...app.asar.unpacked,
  // and node-pty's own `helperPath.replace('app.asar','app.asar.unpacked')`
  // then yields app.asar.unpacked.unpacked/... → spawn-helper ENOENT →
  // "posix_spawnp failed." for every pty:create.
  const candidates: string[] = [path.join(appPath, 'node_modules')]
  if (appPath.endsWith('app.asar')) {
    const unpacked = path.join(`${appPath}.unpacked`, 'node_modules')
    if (fs.existsSync(unpacked)) candidates.push(unpacked)
  }

  const sep = process.platform === 'win32' ? ';' : ':'
  const existing = (process.env.NODE_PATH || '').split(sep).filter(Boolean)
  const merged = [...new Set([...candidates, ...existing])]
  process.env.NODE_PATH = merged.join(sep)

  const mod = Module as unknown as { _initPaths?: () => void; globalPaths?: string[] }
  if (Array.isArray(mod.globalPaths)) {
    for (const p of candidates) {
      if (!mod.globalPaths.includes(p)) mod.globalPaths.push(p)
    }
  }
  mod._initPaths?.()
}

function readShellMeta(): BuildMeta | null {
  const shellOutRoot = path.join(app.getAppPath(), 'out')
  return readJsonSafe<BuildMeta>(path.join(shellOutRoot, 'build-meta.json'))
}

function setBuiltinRuntime(shellVersion: string, shellMeta: BuildMeta | null): void {
  const shellOutRoot = path.join(app.getAppPath(), 'out')
  const runtime: HotRuntimeGlobal = {
    activeOutRoot: shellOutRoot,
    version: shellVersion,
    shellVersion,
    channel: getVersionChannel(shellVersion),
    runtimeHash: shellMeta?.runtimeHash || '',
    vendorHash: shellMeta?.vendorHash || '',
    isHotUpdated: false,
    bootedOk: true,
    markBootOk: () => {
      runtime.bootedOk = true
    }
  }
  globalThis.__MIR_RUNTIME__ = runtime
}

function loadBuiltinMain(): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./index.js')
}

function boot(): void {
  const shellVersion = app.getVersion()
  const shellMeta = readShellMeta()

  // 开发模式（electron-vite dev / unpackaged）不激活热更新，直接加载内置入口
  if (!app.isPackaged || process.env.ELECTRON_RENDERER_URL) {
    setBuiltinRuntime(shellVersion, shellMeta)
    loadBuiltinMain()
    return
  }

  const hotUpdatesDir = path.join(app.getPath('userData'), 'hot-updates')
  const decision = evaluateHotBootstrap({
    hotUpdatesDir,
    shellVersion,
    shellChannel: getVersionChannel(shellVersion),
    shellRuntimeHash: shellMeta?.runtimeHash || '',
    publicKeyPem: HOT_UPDATE_PUBLIC_KEY_PEM
  })

  if (!decision.useHot || !decision.hotOutRoot || !decision.hotVersion) {
    setBuiltinRuntime(shellVersion, shellMeta)
    loadBuiltinMain()
    return
  }

  injectShellNodePaths()

  const bootStatePath = path.join(hotUpdatesDir, 'boot-state.json')
  const hotVersion = decision.hotVersion
  const hotOutRoot = decision.hotOutRoot

  const runtime: HotRuntimeGlobal = {
    activeOutRoot: hotOutRoot,
    version: hotVersion,
    shellVersion,
    channel: getVersionChannel(shellVersion),
    runtimeHash: shellMeta?.runtimeHash || '',
    vendorHash: decision.hotVendorHash || shellMeta?.vendorHash || '',
    isHotUpdated: true,
    bootedOk: false,
    markBootOk: () => {
      if (runtime.bootedOk) return
      runtime.bootedOk = true
      const prev = readJsonSafe<HotUpdateBootState>(bootStatePath)
      const next: HotUpdateBootState = {
        version: hotVersion,
        attempts: 0,
        bootedOk: true,
        lastAttemptAt: new Date().toISOString(),
        blacklistedVersions: prev?.blacklistedVersions || []
      }
      try {
        writeJsonAtomic(bootStatePath, next)
      } catch {
        // ignore
      }
    }
  }
  globalThis.__MIR_RUNTIME__ = runtime

  const hotMainEntry = path.join(hotOutRoot, 'main', 'index.js')
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(hotMainEntry)
  } catch (err) {
    console.error(`[hot-bootstrap] failed to load hot bundle v${hotVersion}, falling back to builtin:`, err)
    blacklistVersionAndFallback(hotUpdatesDir, hotVersion)
    setBuiltinRuntime(shellVersion, shellMeta)
    loadBuiltinMain()
  }
}

boot()
