/**
 * 更新器版本解析、通道隔离与 Release/资产决策纯函数模块。
 *
 * 刻意不依赖 Electron 或网络 I/O，供 `src/main/updater.ts` 与 Node 自动化自测复用。
 */

export type ReleaseChannel = 'dev' | 'stable'

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  revision: number
  pre: number | null
}

// electron-builder mac zip naming: MIR-{version}-arm64-mac.zip
// (MIR-Dev- prefix for dev builds, from productName "MIR Dev").
export const ZIP_ASSET_RE = /^MIR(?:-Dev)?-([\d.]+(?:-dev\.\d+)?)-(arm64|x64)-mac\.zip$/

export function parseVersion(v: string): ParsedVersion | null {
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

export function isNewer(remote: string, local: string): boolean {
  const rp = parseVersion(remote)
  const lp = parseVersion(local)
  if (!rp || !lp) return false
  if (rp.major !== lp.major) return rp.major > lp.major
  if (rp.minor !== lp.minor) return rp.minor > lp.minor
  if (rp.patch !== lp.patch) return rp.patch > lp.patch
  if (rp.revision !== lp.revision) return rp.revision > lp.revision
  // Same base version (0.2.2-dev.0 vs 0.2.2-dev.1): compare the dev iteration.
  // A missing prerelease (stable) is treated as greater than any -dev.N —
  // channels are isolated so this only matters within one channel.
  const rPre = rp.pre === null ? Infinity : rp.pre
  const lPre = lp.pre === null ? Infinity : lp.pre
  return rPre > lPre
}

// Channel: 'dev' if version has a prerelease tag (e.g. 0.2.0-dev.0),
// otherwise 'stable'. Dev and stable are isolated update channels —
// a dev build never updates to a stable release and vice versa.
export function getChannel(version: string): ReleaseChannel {
  return version.replace(/^v/, '').includes('-') ? 'dev' : 'stable'
}

export function deriveFallbackRelease(
  tag: string,
  channel: ReleaseChannel,
  arch: string
): { version: string; assetName: string } {
  if (channel === 'dev') {
    const base = tag.replace(/^dev-/, '')
    return {
      version: `${base}-dev.0`,
      assetName: `MIR-Dev-${base}-dev.0-${arch}-mac.zip`
    }
  }
  const base = tag.replace(/^v/, '')
  return {
    version: base,
    assetName: `MIR-${base}-${arch}-mac.zip`
  }
}

export function parseLatestTagFromAtomXml(xml: string, channel: ReleaseChannel): string | null {
  const entries = xml.split(/<entry>/).slice(1)
  for (const entry of entries) {
    // <id>tag:github.com,2008:Repository/.../v0.2.0</id>
    // or <id>tag:github.com,2008:Repository/.../dev-0.2.0</id>
    const idMatch = entry.match(/<id>[^<]*\/(v?\d+\.\d+\.\d+(?:\.\d+)?|dev-\d+\.\d+\.\d+(?:\.\d+)?)<\/id>/)
    const linkMatch = entry.match(
      /<link[^>]*href="[^"]*\/releases\/tag\/(v?\d+\.\d+\.\d+(?:\.\d+)?|dev-\d+\.\d+\.\d+(?:\.\d+)?)"/
    )
    const tag = idMatch?.[1] || linkMatch?.[1]
    if (!tag) continue
    if (channel === 'dev' && tag.startsWith('dev-')) {
      return tag
    }
    if (channel === 'stable' && (tag.startsWith('v') || /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(tag))) {
      return tag
    }
  }
  return null
}

export function pickNewestZipAssetFromHtml(html: string, arch?: string): string | null {
  // <a href="/mir-forge/mir/releases/download/dev-0.2.2/MIR-Dev-0.2.2-dev.1-arm64-mac.zip" ...>
  const names: string[] = []
  const re =
    /href="[^"]*\/releases\/download\/[^"]+\/(MIR(?:-Dev)?-[\d.]+(?:-dev\.\d+)?-(?:arm64|x64)-mac\.zip)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) names.push(m[1])
  if (names.length === 0) return null

  const normalizedArch = arch === 'arm64' || arch === 'x64' ? arch : undefined
  let best: string | null = null
  for (const n of names) {
    const match = n.match(ZIP_ASSET_RE)
    if (!match) continue
    const [, v, assetArch] = match
    if (normalizedArch && assetArch !== normalizedArch) continue
    if (best === null || isNewer(v, best.match(ZIP_ASSET_RE)?.[1] ?? '')) best = n
  }
  return best
}

/** GitHub Releases Atom feed（网页 feed，非 REST API）里的一条 release。 */
export interface AtomReleaseEntry {
  tag: string
  name: string
  channel: 'dev' | 'release'
  publishedAt: string | null
  url: string
}

function decodeAtomText(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

/**
 * 把 GitHub Releases 的 Atom feed 解析成 release 列表（保持 feed 原序，即最新在前）。
 *
 * atom 条目只有 id / updated / link / title，没有资产列表也没有 prerelease 标记，因此：
 * - 通道按 tag 前缀判定（`dev-` → dev，其余 → release），与 mir_updater list_releases 既有语义一致；
 * - 资产信息由调用方补空数组，不在这里臆造。
 */
export function parseReleasesFromAtomXml(xml: string, limit?: number): AtomReleaseEntry[] {
  const entries = xml.split(/<entry>/).slice(1)
  const out: AtomReleaseEntry[] = []
  for (const entry of entries) {
    const linkMatch = entry.match(/<link[^>]*href="([^"]*\/releases\/tag\/([^"]+))"/)
    const idMatch = entry.match(/<id>[^<]*\/([^<\/]+)<\/id>/)
    const tag = decodeAtomText(linkMatch?.[2] || idMatch?.[1] || '')
    if (!tag) continue
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/)
    const updatedMatch = entry.match(/<updated>([^<]*)<\/updated>/)
    out.push({
      tag,
      name: (titleMatch && decodeAtomText(titleMatch[1])) || tag,
      channel: tag.startsWith('dev-') ? 'dev' : 'release',
      publishedAt: updatedMatch ? decodeAtomText(updatedMatch[1]) : null,
      url: linkMatch ? decodeAtomText(linkMatch[1]) : ''
    })
  }
  return limit && limit > 0 ? out.slice(0, limit) : out
}

export type ZipAssetLookupResult =
  | { status: 'found'; assetName: string }
  | { status: 'missing' }
  | { status: 'failed'; error: string }

export interface LatestRelease {
  tag: string
  version: string
  assetName: string
  /** 远程 release 页面已成功拉取但暂未包含匹配的 mac zip（如 CI 刚建好 release 正在上传资产） */
  pendingUpload?: boolean
}

export interface ResolveLatestReleaseDeps {
  localVersion: string
  arch?: string
  fetchLatestTag: (channel: ReleaseChannel) => Promise<string>
  fetchZipAsset: (tag: string, arch: string) => Promise<ZipAssetLookupResult>
  log?: (msg: string) => void
}

/**
 * 解析当前通道对应的最新 Release：
 * 1. 先从 Atom feed 获取当前通道的最新 tag；
 * 2. 对 `stable` 通道：若由 tag 推导出的版本不高于本地版本，直接返回（避免多余的 expanded_assets 请求）；
 * 3. 否则拉取 `expanded_assets`：
 *    - `found`: 从资产名提取精确版本（可区分 dev 通道同 base 下的 `-dev.N`）；
 *    - `missing`: CI 仍在上传资产，标记 `pendingUpload: true`，不抛错误报「检查失败」；
 *    - `failed`: 网络/超时/HTTP 失败时正确回退到 tag 推导版本（本地已是最新时仍可正常判定 `not-available`）。
 */
export async function resolveLatestRelease(deps: ResolveLatestReleaseDeps): Promise<LatestRelease> {
  const { localVersion, fetchLatestTag, fetchZipAsset, log } = deps
  const arch = deps.arch ?? process.arch
  const localChannel = getChannel(localVersion)
  const tag = await fetchLatestTag(localChannel)
  const fallback = deriveFallbackRelease(tag, localChannel, arch)

  if (localChannel === 'stable' && !isNewer(fallback.version, localVersion)) {
    log?.(
      `latest release (stable short-circuit): tag=${tag} version=${fallback.version} <= local=${localVersion}, skipping expanded_assets`
    )
    return { tag, version: fallback.version, assetName: fallback.assetName }
  }

  let assetResult: ZipAssetLookupResult
  try {
    assetResult = await fetchZipAsset(tag, arch)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    assetResult = { status: 'failed', error: msg }
  }

  if (assetResult.status === 'found') {
    const ver = assetResult.assetName.match(ZIP_ASSET_RE)?.[1]
    if (ver) {
      log?.(`latest release: tag=${tag} asset=${assetResult.assetName} version=${ver}`)
      return { tag, version: ver, assetName: assetResult.assetName }
    }
    log?.(
      `asset name ${assetResult.assetName} did not match ZIP_ASSET_RE, falling back to tag-derived version ${fallback.version}`
    )
    return { tag, version: fallback.version, assetName: fallback.assetName }
  }

  if (assetResult.status === 'missing') {
    log?.(`release ${tag} has no mac zip asset yet (CI uploading), treating as pendingUpload`)
    return {
      tag,
      version: fallback.version,
      assetName: fallback.assetName,
      pendingUpload: true
    }
  }

  // assetResult.status === 'failed'
  log?.(
    `asset name fetch failed (${assetResult.error}), falling back to tag-derived version: tag=${tag} version=${fallback.version}`
  )
  return { tag, version: fallback.version, assetName: fallback.assetName }
}

export type UpdateCheckDecision =
  | { kind: 'not-available'; reason: 'pending-upload' | 'channel-mismatch' | 'up-to-date'; remoteVersion: string }
  | { kind: 'update-available'; remoteVersion: string }

export function decideUpdateAvailability(latest: LatestRelease, localVersion: string): UpdateCheckDecision {
  const remoteVersion = latest.version
  if (latest.pendingUpload) {
    return { kind: 'not-available', reason: 'pending-upload', remoteVersion }
  }
  if (getChannel(remoteVersion) !== getChannel(localVersion)) {
    return { kind: 'not-available', reason: 'channel-mismatch', remoteVersion }
  }
  if (!isNewer(remoteVersion, localVersion)) {
    return { kind: 'not-available', reason: 'up-to-date', remoteVersion }
  }
  return { kind: 'update-available', remoteVersion }
}
