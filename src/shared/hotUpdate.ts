/**
 * MIR 增量热更新共享契约与常量。
 *
 * 被主进程（bootstrap / hotRuntime / updater）、构建脚本与自测共同复用。
 */

export type MirChannel = 'dev' | 'release'

export interface HotUpdatePatchEntry {
  fromVersion: string
  fromCoreSha256: string
  file: string
  size: number
  sha256: string
}

export interface HotUpdateVendorPatchEntry {
  fromVersion: string
  fromVendorSha256: string
  file: string
  size: number
  sha256: string
}

export interface HotUpdateFileEntry {
  /** 相对于 out/ 目录的 POSIX 路径，如 main/index.js */
  path: string
  sha256: string
  size: number
  /** 'core' 或 'vendor' */
  bucket: 'core' | 'vendor'
}

export interface HotUpdateManifest {
  formatVersion: 1
  version: string
  channel: MirChannel
  runtimeHash: string
  vendorHash: string
  /** core.tar（未压缩 tar）的 SHA256，用于 patch 还原校验与下次增量匹配 */
  coreTarSha256: string
  /** core.tar.gz 的文件名/SHA256/体积 */
  coreGzFile: string
  coreGzSha256: string
  coreGzSize: number
  /** vendor.tar（未压缩 tar）的 SHA256，用于 patch 还原校验与下次增量匹配 */
  vendorTarSha256?: string
  /** vendor.tar.gz 的文件名/SHA256/体积 */
  vendorGzFile: string
  vendorGzSha256: string
  vendorGzSize: number
  /** 可选 core 增量二进制补丁列表 */
  patches: HotUpdatePatchEntry[]
  /** 可选 vendor 增量二进制补丁列表 */
  vendorPatches?: HotUpdateVendorPatchEntry[]
  /** 关键产物完整性校验清单 */
  files: HotUpdateFileEntry[]
  builtAt: string
}

export interface BuildMeta {
  version: string
  channel: MirChannel
  runtimeHash: string
  electronVersion: string
  depsLockHash: string
  bootstrapHash: string
  vendorHash?: string
  builtAt: string
}

export interface HotUpdateActiveState {
  version: string
  channel: MirChannel
  runtimeHash: string
  vendorHash: string
  outRoot: string
  activatedAt: string
  previousVersion?: string
  previousOutRoot?: string
}

export interface HotUpdateBootState {
  version: string
  attempts: number
  bootedOk: boolean
  lastAttemptAt: string
  blacklistedVersions: string[]
}

export interface HotRuntimeInfo {
  version: string
  shellVersion: string
  channel: MirChannel
  runtimeHash: string
  vendorHash: string
  activeOutRoot: string
  isHotUpdated: boolean
  bootedOk: boolean
}

export type UpdaterMode = 'hot-patch' | 'hot-core' | 'hot-full' | 'full-blockmap' | 'full-zip'

export interface HotRuntimeGlobal {
  activeOutRoot: string
  version: string
  shellVersion: string
  channel: MirChannel
  runtimeHash: string
  vendorHash: string
  isHotUpdated: boolean
  bootedOk: boolean
  markBootOk: () => void
}

export function isVendorAsset(fileName: string): boolean {
  if (/^vendor-[^/]+\.(js|css)$/.test(fileName)) return true
  if (/\.worker-[^/]+\.js$/.test(fileName)) return true
  if (/\.(ttf|woff|woff2|eot)$/.test(fileName)) return true
  return false
}

/**
 * 可选 Ed25519 公钥（PEM 格式，SPKI）。
 * 留空时跳过签名校验（仅做 SHA256 完整性校验）；
 * 填写后 bootstrap 与 updater 将强制要求 `hot-manifest.json.sig` 验签通过。
 * 可通过 `node scripts/gen-hot-update-keys.mjs` 生成。
 */
export const HOT_UPDATE_PUBLIC_KEY_PEM = ''
