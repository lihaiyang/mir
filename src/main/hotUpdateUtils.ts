/**
 * 热更新纯函数工具库（版本比较、Ed25519 验签、文件 SHA256 校验、崩溃回滚状态机）。
 * 不依赖 Electron，供 src/main/bootstrap.ts、src/main/updater.ts 与自测脚本共同使用。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  HotUpdateActiveState,
  HotUpdateBootState,
  HotUpdateManifest,
  MirChannel
} from '../shared/hotUpdate'

export interface ParsedMirVersion {
  major: number
  minor: number
  patch: number
  revision: number
  pre: number | null
}

export function parseMirVersion(v: string): ParsedMirVersion | null {
  const cleaned = v.replace(/^dev-/, '').replace(/^v/, '')
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-dev\.(\d+))?/)
  if (!m) return null
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3], 10),
    revision: m[4] != null ? parseInt(m[4], 10) : 0,
    pre: m[5] != null ? parseInt(m[5], 10) : null
  }
}

export function isVersionStrictlyNewer(candidate: string, base: string): boolean {
  const c = parseMirVersion(candidate)
  const b = parseMirVersion(base)
  if (!c || !b) return false
  if (c.major !== b.major) return c.major > b.major
  if (c.minor !== b.minor) return c.minor > b.minor
  if (c.patch !== b.patch) return c.patch > b.patch
  if (c.revision !== b.revision) return c.revision > b.revision
  const cPre = c.pre === null ? Infinity : c.pre
  const bPre = b.pre === null ? Infinity : b.pre
  return cPre > bPre
}

export function getVersionChannel(version: string): MirChannel {
  return version.replace(/^v/, '').includes('-') ? 'dev' : 'release'
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

export function verifyEd25519Signature(
  data: Buffer,
  signatureBase64OrRaw: string | Buffer,
  publicKeyPem: string
): boolean {
  if (!publicKeyPem || !publicKeyPem.trim()) return true
  try {
    const sigBuf = Buffer.isBuffer(signatureBase64OrRaw)
      ? signatureBase64OrRaw
      : Buffer.from(signatureBase64OrRaw.trim(), 'base64')
    return crypto.verify(null, data, publicKeyPem, sigBuf)
  } catch {
    return false
  }
}

export function signEd25519(data: Buffer, privateKeyPem: string): string {
  return crypto.sign(null, data, privateKeyPem).toString('base64')
}

export function verifyHotBundleIntegrity(
  bundleOutRoot: string,
  manifest: HotUpdateManifest,
  options?: { onlyEntryFiles?: boolean }
): { ok: boolean; reason?: string } {
  const entryFiles = new Set([
    'main/index.js',
    'preload/index.js',
    'preload/webview.js',
    'renderer/index.html'
  ])

  for (const entry of manifest.files) {
    if (options?.onlyEntryFiles && !entryFiles.has(entry.path)) continue
    const fullPath = path.join(bundleOutRoot, ...entry.path.split('/'))
    if (!fs.existsSync(fullPath)) {
      return { ok: false, reason: `missing file: ${entry.path}` }
    }
    const stat = fs.statSync(fullPath)
    if (stat.size !== entry.size) {
      return { ok: false, reason: `size mismatch for ${entry.path}: expected ${entry.size}, got ${stat.size}` }
    }
    const actualSha = sha256File(fullPath)
    if (actualSha !== entry.sha256) {
      return { ok: false, reason: `sha256 mismatch for ${entry.path}` }
    }
  }

  return { ok: true }
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmpPath, filePath)
}

export interface BootstrapDecisionInput {
  hotUpdatesDir: string
  shellVersion: string
  shellChannel: MirChannel
  shellRuntimeHash: string
  publicKeyPem: string
}

export interface BootstrapDecisionResult {
  useHot: boolean
  hotOutRoot?: string
  hotVersion?: string
  hotVendorHash?: string
  reason: string
  bootState: HotUpdateBootState
}

/**
 * 评估 userData/hot-updates 下的 active.json 与 boot-state.json，决定本次启动应加载热更版本还是内置壳。
 * 包含：
 * - 版本号严格高于壳版本（若用户用 DMG 覆盖装了更新版，自动失效并清理 active.json）
 * - channel 与 runtimeHash 严格一致
 * - 黑名单拦截 + 连续 2 次启动失败自动拉黑并回滚到上一版本或内置壳
 * - 可选 Ed25519 验签 + 入口文件完整性校验
 */
export function evaluateHotBootstrap(input: BootstrapDecisionInput): BootstrapDecisionResult {
  const activePath = path.join(input.hotUpdatesDir, 'active.json')
  const bootStatePath = path.join(input.hotUpdatesDir, 'boot-state.json')

  const prevBootState: HotUpdateBootState = readJsonSafe<HotUpdateBootState>(bootStatePath) || {
    version: '',
    attempts: 0,
    bootedOk: true,
    lastAttemptAt: '',
    blacklistedVersions: []
  }
  const blacklist = new Set<string>(Array.isArray(prevBootState.blacklistedVersions) ? prevBootState.blacklistedVersions : [])

  const active = readJsonSafe<HotUpdateActiveState>(activePath)
  if (!active || !active.version || !active.outRoot) {
    return { useHot: false, reason: 'no-active-hot-update', bootState: prevBootState }
  }

  // 若用户通过 DMG 覆盖安装了 >= 热更版本的新壳，自动清理过期 active.json
  if (!isVersionStrictlyNewer(active.version, input.shellVersion)) {
    try {
      fs.unlinkSync(activePath)
    } catch {
      // ignore
    }
    return {
      useHot: false,
      reason: `shell-version-newer-or-equal (${input.shellVersion} >= ${active.version})`,
      bootState: prevBootState
    }
  }

  if (active.channel !== input.shellChannel) {
    return {
      useHot: false,
      reason: `channel-mismatch (${active.channel} !== ${input.shellChannel})`,
      bootState: prevBootState
    }
  }

  if (!input.shellRuntimeHash || active.runtimeHash !== input.shellRuntimeHash) {
    return {
      useHot: false,
      reason: `runtime-hash-mismatch`,
      bootState: prevBootState
    }
  }

  // 检查崩溃计数：若该版本连续 >= 2 次未能 markBootOk，拉黑并尝试回退
  if (
    prevBootState.version === active.version &&
    !prevBootState.bootedOk &&
    prevBootState.attempts >= 2
  ) {
    blacklist.add(active.version)
    const updatedBootState: HotUpdateBootState = {
      version: active.version,
      attempts: prevBootState.attempts,
      bootedOk: false,
      lastAttemptAt: new Date().toISOString(),
      blacklistedVersions: [...blacklist]
    }
    try {
      writeJsonAtomic(bootStatePath, updatedBootState)
    } catch {
      // ignore
    }

    // 若存在上一可用热更版本，尝试回退 active.json 并重新评估
    if (
      active.previousVersion &&
      active.previousOutRoot &&
      !blacklist.has(active.previousVersion) &&
      isVersionStrictlyNewer(active.previousVersion, input.shellVersion) &&
      fs.existsSync(path.join(active.previousOutRoot, 'main', 'index.js'))
    ) {
      const rolledBack: HotUpdateActiveState = {
        version: active.previousVersion,
        channel: active.channel,
        runtimeHash: active.runtimeHash,
        vendorHash: active.vendorHash,
        outRoot: active.previousOutRoot,
        activatedAt: new Date().toISOString()
      }
      try {
        writeJsonAtomic(activePath, rolledBack)
      } catch {
        // ignore
      }
      return evaluateHotBootstrap(input)
    }

    // 否则回退到内置 app.asar
    try {
      fs.unlinkSync(activePath)
    } catch {
      // ignore
    }
    return {
      useHot: false,
      reason: `blacklisted-after-crash (${active.version}, attempts=${prevBootState.attempts})`,
      bootState: updatedBootState
    }
  }

  if (blacklist.has(active.version)) {
    return {
      useHot: false,
      reason: `version-blacklisted (${active.version})`,
      bootState: prevBootState
    }
  }

  // 校验入口文件与 manifest
  const manifestPath = path.join(active.outRoot, 'hot-manifest.json')
  const mainEntry = path.join(active.outRoot, 'main', 'index.js')
  if (!fs.existsSync(manifestPath) || !fs.existsSync(mainEntry)) {
    return {
      useHot: false,
      reason: 'missing-hot-manifest-or-entry',
      bootState: prevBootState
    }
  }

  const manifestRaw = fs.readFileSync(manifestPath)
  if (input.publicKeyPem && input.publicKeyPem.trim()) {
    const sigPath = `${manifestPath}.sig`
    if (!fs.existsSync(sigPath)) {
      return { useHot: false, reason: 'missing-manifest-signature', bootState: prevBootState }
    }
    const sigText = fs.readFileSync(sigPath, 'utf8')
    if (!verifyEd25519Signature(manifestRaw, sigText, input.publicKeyPem)) {
      return { useHot: false, reason: 'invalid-manifest-signature', bootState: prevBootState }
    }
  }

  let manifest: HotUpdateManifest
  try {
    manifest = JSON.parse(manifestRaw.toString('utf8')) as HotUpdateManifest
  } catch {
    return { useHot: false, reason: 'corrupt-hot-manifest', bootState: prevBootState }
  }

  if (manifest.version !== active.version || manifest.runtimeHash !== input.shellRuntimeHash) {
    return { useHot: false, reason: 'manifest-metadata-mismatch', bootState: prevBootState }
  }

  const integrity = verifyHotBundleIntegrity(active.outRoot, manifest, { onlyEntryFiles: true })
  if (!integrity.ok) {
    return {
      useHot: false,
      reason: `integrity-failed: ${integrity.reason}`,
      bootState: prevBootState
    }
  }

  // 落盘本次启动尝试记录（attempts + 1, bootedOk: false）
  const nextAttempts = prevBootState.version === active.version && !prevBootState.bootedOk
    ? prevBootState.attempts + 1
    : 1
  const nextBootState: HotUpdateBootState = {
    version: active.version,
    attempts: nextAttempts,
    bootedOk: false,
    lastAttemptAt: new Date().toISOString(),
    blacklistedVersions: [...blacklist]
  }
  try {
    writeJsonAtomic(bootStatePath, nextBootState)
  } catch {
    // ignore
  }

  return {
    useHot: true,
    hotOutRoot: active.outRoot,
    hotVersion: active.version,
    hotVendorHash: manifest.vendorHash,
    reason: 'ok',
    bootState: nextBootState
  }
}

export function blacklistVersionAndFallback(hotUpdatesDir: string, version: string): void {
  const activePath = path.join(hotUpdatesDir, 'active.json')
  const bootStatePath = path.join(hotUpdatesDir, 'boot-state.json')
  const prev = readJsonSafe<HotUpdateBootState>(bootStatePath) || {
    version,
    attempts: 2,
    bootedOk: false,
    lastAttemptAt: new Date().toISOString(),
    blacklistedVersions: []
  }
  const blacklist = new Set<string>(prev.blacklistedVersions || [])
  blacklist.add(version)
  try {
    writeJsonAtomic(bootStatePath, {
      ...prev,
      version,
      bootedOk: false,
      lastAttemptAt: new Date().toISOString(),
      blacklistedVersions: [...blacklist]
    })
  } catch {
    // ignore
  }
  try {
    const active = readJsonSafe<HotUpdateActiveState>(activePath)
    if (active && active.version === version) {
      if (
        active.previousVersion &&
        active.previousOutRoot &&
        !blacklist.has(active.previousVersion) &&
        fs.existsSync(path.join(active.previousOutRoot, 'main', 'index.js'))
      ) {
        writeJsonAtomic(activePath, {
          ...active,
          version: active.previousVersion,
          outRoot: active.previousOutRoot,
          previousVersion: undefined,
          previousOutRoot: undefined
        })
      } else {
        fs.unlinkSync(activePath)
      }
    }
  } catch {
    // ignore
  }
}
