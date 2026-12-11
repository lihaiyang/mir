/**
 * MIR 热更新运行时统一适配层。
 *
 * 屏蔽「从内置 app.asar 运行」与「从 userData/hot-updates/<version> 运行」的路径和版本差异：
 * - getMirVersion(): 当前逻辑版本（热更生效时返回热更版本）
 * - getShellVersion(): 外壳版本（app.getVersion()）
 * - getActiveOutRoot(): 当前生效的 out 根目录（含 main/ preload/ renderer/）
 * - getHotRuntimeInfo(): 供 updater / mir_app_info / 设置页查询
 * - buildNodeChildEnv(): 为 ELECTRON_RUN_AS_NODE=1 子进程透传 NODE_PATH 与 MIR_ACTIVE_OUT_ROOT
 */

import { app } from 'electron'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { BuildMeta, HotRuntimeGlobal, HotRuntimeInfo, MirChannel } from '../shared/hotUpdate'

declare global {
  // eslint-disable-next-line no-var
  var __MIR_RUNTIME__: HotRuntimeGlobal | undefined
}

let cachedShellMeta: BuildMeta | null | undefined

export function readBuildMeta(outRoot: string): BuildMeta | null {
  try {
    const metaPath = path.join(outRoot, 'build-meta.json')
    if (!fs.existsSync(metaPath)) return null
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as BuildMeta
  } catch {
    return null
  }
}

export function getShellBuildMeta(): BuildMeta | null {
  if (cachedShellMeta !== undefined) return cachedShellMeta
  const shellOutRoot = path.join(app.getAppPath(), 'out')
  cachedShellMeta = readBuildMeta(shellOutRoot)
  return cachedShellMeta
}

export function getShellVersion(): string {
  return globalThis.__MIR_RUNTIME__?.shellVersion || app.getVersion()
}

export function getMirVersion(): string {
  return globalThis.__MIR_RUNTIME__?.version || app.getVersion()
}

export function getMirChannel(): MirChannel {
  if (globalThis.__MIR_RUNTIME__?.channel) return globalThis.__MIR_RUNTIME__.channel
  return getMirVersion().includes('-dev') ? 'dev' : 'release'
}

export function getActiveOutRoot(): string {
  if (globalThis.__MIR_RUNTIME__?.activeOutRoot) {
    return globalThis.__MIR_RUNTIME__.activeOutRoot
  }
  return path.join(app.getAppPath(), 'out')
}

export function getRuntimeHash(): string {
  if (globalThis.__MIR_RUNTIME__?.runtimeHash) {
    return globalThis.__MIR_RUNTIME__.runtimeHash
  }
  return getShellBuildMeta()?.runtimeHash || ''
}

export function getCurrentVendorHash(): string {
  if (globalThis.__MIR_RUNTIME__?.vendorHash) {
    return globalThis.__MIR_RUNTIME__.vendorHash
  }
  return readBuildMeta(getActiveOutRoot())?.vendorHash || getShellBuildMeta()?.vendorHash || ''
}

export function markHotBootOk(): void {
  try {
    globalThis.__MIR_RUNTIME__?.markBootOk?.()
  } catch {
    // ignore
  }
}

export function getHotRuntimeInfo(): HotRuntimeInfo {
  const rt = globalThis.__MIR_RUNTIME__
  const shellVersion = getShellVersion()
  const version = getMirVersion()
  const activeOutRoot = getActiveOutRoot()
  return {
    version,
    shellVersion,
    channel: getMirChannel(),
    runtimeHash: getRuntimeHash(),
    vendorHash: getCurrentVendorHash(),
    activeOutRoot,
    isHotUpdated: Boolean(rt?.isHotUpdated),
    bootedOk: rt ? Boolean(rt.bootedOk) : true
  }
}

/**
 * 构造 app.asar/node_modules（及 app.asar.unpacked/node_modules）的 NODE_PATH 列表，
 * 供热更新主进程与 ELECTRON_RUN_AS_NODE=1 子进程无缝 require 外壳依赖。
 *
 * 顺序很重要：app.asar/node_modules 必须在首位。Electron 的 asar 层会自动把
 * `unpacked: true` 的文件（node-pty / quickjs-wasi…）重定向到 app.asar.unpacked，
 * 依赖解析不受影响；反之若把 app.asar.unpacked/node_modules 提前，
 * `require('node-pty')` 会命中磁盘上真实的 unpacked 副本，其 __dirname 已在
 * ...app.asar.unpacked 内，node-pty 自己再做一次
 * `helperPath.replace('app.asar','app.asar.unpacked')` 就变成
 * app.asar.unpacked.unpacked/... → spawn-helper ENOENT → 所有 pty:create 都
 * 报误导性的 "posix_spawnp failed."。
 */
export function getShellNodePaths(): string[] {
  const appPath = app.getAppPath()
  const paths: string[] = [path.join(appPath, 'node_modules')]
  if (appPath.endsWith('app.asar')) {
    const unpacked = path.join(`${appPath}.unpacked`, 'node_modules')
    if (fs.existsSync(unpacked)) paths.push(unpacked)
  }
  return paths
}

export function buildAugmentedNodePath(existing?: string): string {
  const sep = process.platform === 'win32' ? ';' : ':'
  const parts = [...getShellNodePaths()]
  if (existing) {
    for (const seg of existing.split(sep)) {
      if (seg && !parts.includes(seg)) parts.push(seg)
    }
  }
  return parts.join(sep)
}

/**
 * 供热更新解析出的活跃 out/ 下子入口路径（如 main/agent/index.js、main/assistant-mcp/index.js）。
 */
export function resolveActiveOutPath(...segments: string[]): string {
  return path.join(getActiveOutRoot(), ...segments)
}
