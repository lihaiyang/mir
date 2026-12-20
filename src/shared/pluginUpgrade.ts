/**
 * 插件升级判定（渲染层 + 主进程共用的纯函数，零依赖、可单测）。
 *
 * 背景：
 * - 主进程 `listMarketPlugins` 需要给市场条目算 `updateAvailable`；
 * - 渲染层「已安装」列表需要给已安装插件算「是否有更新」并展示升级入口。
 * 两处必须口径唯一，所以比较与过滤规则统一收在这里，不要在调用方另写一套。
 */
import type { PluginInstallSourceInfo, PluginMarketEntry } from './plugins'

/** 版本核心段（去掉 `v` 前缀与 `-beta.1` / `+build` 后缀）必须形如 `1` / `1.2` / `1.2.3`。 */
const SEMVER_CORE_RE = /^\d+(\.\d+)*$/

/**
 * 归一化版本号为核心段（数字点分）。
 * 不合法（空、非数字开头、含非法字符）返回 null，表示「不可比较」。
 */
export function normalizePluginVersion(v?: string): string | null {
  const cleaned = (v ?? '').trim().replace(/^v/i, '')
  if (!cleaned) return null
  const core = cleaned.split(/[-+]/)[0].trim()
  if (!core || !SEMVER_CORE_RE.test(core)) return null
  return core
}

/** 版本号是否可参与比较（空 / 非法版本一律不可比较）。 */
export function isComparablePluginVersion(v?: string): boolean {
  return normalizePluginVersion(v) !== null
}

/**
 * 插件版本比较：返回 >0 表示 a > b，0 表示相等 / 不可比较，<0 表示 a < b。
 *
 * 与旧实现保持一致的语义：忽略 `v` 前缀与预发布后缀（`1.2.3-beta.1` 视作 `1.2.3`），
 * 但新增：任一版本不可归一化（空串、`latest`、`abc` 等）时直接返回 0（视作相等），
 * 避免非法版本被 `parseInt` 静默当 0 而误判出「有升级」。
 */
export function comparePluginVersions(a?: string, b?: string): number {
  const ca = normalizePluginVersion(a)
  const cb = normalizePluginVersion(b)
  if (ca === null || cb === null) return 0
  const pa = ca.split('.').map((n) => Number.parseInt(n, 10))
  const pb = cb.split('.').map((n) => Number.parseInt(n, 10))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i] : 0
    const nb = Number.isFinite(pb[i]) ? pb[i] : 0
    if (na !== nb) return na - nb
  }
  return 0
}

/**
 * 已安装插件的「升级判定输入」。
 * 尽量复用 @shared/plugins 的类型，只额外提供 `builtin` 预留字段。
 */
export interface InstalledPluginUpgradeInput {
  id: string
  version?: string
  source?: PluginInstallSourceInfo
  /** 预留：随应用分发的内置插件不参与市场升级提示（PluginManifest 目前没有该字段）。 */
  builtin?: boolean
}

/**
 * 该已安装插件是否存在可一键升级的市场新版本。
 *
 * 不提示（返回 false）的情形：
 * 1. 市场没有同 id 条目（离线 / 源失败 / 该插件不在任何启用的市场源里）；
 * 2. 本地插件被标记为内置（`builtin === true`）；
 * 3. 市场条目 `intranetOnly`（需用户自填内网 Git 地址，不能一键升级）；
 * 4. 本地来源是目录 / Git 但没有 `marketSourceId`（手动 `installFromDir` / `installFromGit`，属本地安装或开发态，
 *    一键升级会覆盖用户自己的源码）；
 * 5. 任一侧版本缺失 / 非 semver（不可比较）；
 * 6. 市场版本不严格大于本地版本。
 */
export function isPluginUpgradeAvailable(
  installed: InstalledPluginUpgradeInput | undefined | null,
  entry?: PluginMarketEntry | null
): boolean {
  if (!installed || !entry) return false
  if (!installed.id || entry.id !== installed.id) return false
  if (installed.builtin === true) return false
  if (entry.intranetOnly === true) return false

  const source = installed.source
  if (source && (source.type === 'dir' || source.type === 'git') && !source.marketSourceId) return false

  if (!isComparablePluginVersion(installed.version)) return false
  if (!isComparablePluginVersion(entry.version)) return false
  return comparePluginVersions(entry.version, installed.version) > 0
}
