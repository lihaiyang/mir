import { app, shell, BrowserWindow, net } from 'electron'
import * as https from 'https'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import * as zlib from 'zlib'
import { execFile, spawn } from 'child_process'
import Store from 'electron-store'
import {
  HOT_UPDATE_PUBLIC_KEY_PEM,
  isVendorAsset,
  type HotUpdateActiveState,
  type HotUpdateBootState,
  type HotUpdateManifest,
  type UpdaterMode
} from '../shared/hotUpdate'
import { applyBinaryPatch, sha256Hex } from './hotPatch'
import { createTarBuffer, extractTarToDir, type TarEntryInput } from './hotTar'
import {
  getActiveOutRoot,
  getCurrentVendorHash,
  getHotRuntimeInfo,
  getMirChannel,
  getMirVersion,
  getRuntimeHash
} from './hotRuntime'
import {
  readJsonSafe,
  verifyEd25519Signature,
  verifyHotBundleIntegrity,
  writeJsonAtomic
} from './hotUpdateUtils'
import {
  decideUpdateAvailability,
  parseLatestTagFromAtomXml,
  parseReleasesFromAtomXml,
  pickNewestZipAssetFromHtml,
  resolveLatestRelease,
  type AtomReleaseEntry,
  type LatestRelease,
  type ReleaseChannel,
  type ZipAssetLookupResult
} from './updaterDecision'

const REPO = 'mir-forge/mir'
/**
 * 仓库已迁到 mir-forge，但旧 owner 路径在 GitHub 上仍会重定向到新仓。
 * 只用于「元数据」请求（atom feed / expanded_assets）主源失败时兜底重试一次；
 * 下载类 URL（热更新基址、资产 / blockmap）一律用主 REPO。
 */
const FALLBACK_REPO = 'lihaiyang/mir'
const RELEASES_URL = `https://github.com/${REPO}/releases`
/** 官网（GitHub Pages）：应用菜单「打开主页…」指向这里。 */
const HOMEPAGE_URL = 'https://mir-forge.github.io'
const CHECK_INTERVAL = 60 * 60 * 1000
const INITIAL_DELAY = 10 * 1000
const UA = 'mir-updater'

// Lazy-instantiated so the userData path (set by main/index.ts for dev) is
// already correct when the Store is first created.
let _mainStore: Store | null = null
function getMainStore(): Store {
  if (!_mainStore) _mainStore = new Store({ name: 'mir-state' })
  return _mainStore
}

// --- Blockmap types ---

interface BlockmapFile {
  name: string
  offset: number
  checksums: string[]
  sizes: number[]
}

interface Blockmap {
  version: string
  files: BlockmapFile[]
}

// A contiguous run of blocks that need to be downloaded (checksums differ).
interface RangeRequest {
  startBlock: number
  endBlock: number // inclusive
  startOffset: number
  endOffset: number // exclusive
}

// For each new block: either copy from old zip (at a specific offset) or download.
type BlockPlanEntry =
  | { type: 'copy'; oldOffset: number; oldSize: number }
  | { type: 'download' }

// Centralized logging — writes to a file in the cache dir so we can
// debug update issues even when console output is invisible in packaged apps.
let _cacheDir: string | null = null
function getCacheDir(): string {
  if (!_cacheDir) _cacheDir = path.join(app.getPath('userData'), 'update-cache')
  return _cacheDir
}

let _logPath: string | null = null
function getUpdaterLogPath(): string {
  if (!_logPath) _logPath = path.join(getCacheDir(), 'updater.log')
  return _logPath
}

function logToFile(msg: string): void {
  try {
    fs.mkdirSync(getCacheDir(), { recursive: true })
    const ts = new Date().toISOString()
    fs.appendFileSync(getUpdaterLogPath(), `[${ts}] ${msg}\n`)
  } catch {
    /* ignore */
  }
}

type UpdaterStatus = 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'extracting' | 'ready' | 'error'

export interface UpdaterEvent {
  status: UpdaterStatus
  version?: string
  progress?: number
  message?: string
  manual?: boolean
  mode?: UpdaterMode
  downloadBytes?: number
}

interface PendingHotUpdate {
  version: string
  channel: 'dev' | 'release'
  runtimeHash: string
  vendorHash: string
  outRoot: string
  mode: 'hot-patch' | 'hot-core' | 'hot-full'
  downloadBytes: number
}

let getMainWindow: () => BrowserWindow | null = () => null
let downloadedAppPath: string | null = null
let downloadedVersion: string | null = null
let pendingHotUpdate: PendingHotUpdate | null = null
let pendingFullMode: 'full-blockmap' | 'full-zip' | null = null
let pendingFullDownloadBytes = 0
let busy = false
let activeManual = false
let stateListener: ((event: UpdaterEvent) => void) | null = null

export function setUpdaterStateListener(cb: (event: UpdaterEvent) => void): void {
  stateListener = cb
}

function emit(event: UpdaterEvent): void {
  stateListener?.(event)
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('updater:event', event)
  }
}

const RETRY_DELAY_MS = 600
const META_TIMEOUT_MS = 15_000
const BUFFER_TIMEOUT_MS = 60_000

class HttpStatusError extends Error {
  status: number
  constructor(status: number, label = 'HTTP') {
    super(`${label} ${status}`)
    this.status = status
  }
}

function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof HttpStatusError) {
    return err.status >= 500 || err.status === 429 || err.status === 408
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  const code = (err as { code?: string } | null)?.code?.toUpperCase() ?? ''
  if (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'ERR_NETWORK_CHANGED' ||
    code === 'ERR_CONNECTION_RESET' ||
    code === 'ERR_TIMED_OUT'
  ) {
    return true
  }
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('connection reset') ||
    msg.includes('network changed') ||
    msg.includes('temporarily unavailable')
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function withTransientRetry<T>(label: string, fn: () => Promise<T>, maxRetries = 1): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= maxRetries || !isTransientNetworkError(err)) {
        throw err
      }
      attempt++
      const msg = err instanceof Error ? err.message : String(err)
      logToFile(`${label} transient error (${msg}), retrying in ${RETRY_DELAY_MS}ms (attempt ${attempt}/${maxRetries})`)
      await sleep(RETRY_DELAY_MS)
    }
  }
}

function canUseElectronNetFetch(): boolean {
  return typeof net?.fetch === 'function'
}

function resolveHttpsRedirectUrl(location: string, baseUrl: string): string {
  const next = new URL(location, baseUrl)
  if (next.protocol !== 'https:') {
    throw new Error(`refusing non-https redirect: ${next.protocol}`)
  }
  return next.toString()
}

function httpsGetText(url: string, timeoutMs: number, label: string, redirects = 0): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  if (redirects > 5) {
    reject(new Error('too many redirects'))
    return promise
  }
  const req = https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
    const status = res.statusCode ?? 0
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      const loc = res.headers.location
      res.resume()
      if (!loc) {
        reject(new Error('redirect without location'))
        return
      }
      let nextUrl: string
      try {
        nextUrl = resolveHttpsRedirectUrl(loc, url)
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      httpsGetText(nextUrl, timeoutMs, label, redirects + 1).then(resolve, reject)
      return
    }
    if (status !== 200) {
      res.resume()
      reject(new HttpStatusError(status, label))
      return
    }
    let body = ''
    res.setEncoding('utf-8')
    res.on('data', (c: string) => { body += c })
    res.on('end', () => resolve(body))
    res.on('error', reject)
  })
  req.on('error', reject)
  req.setTimeout(timeoutMs, () => {
    req.destroy(new Error(`${label} timeout`))
  })
  return promise
}

async function fetchTextWithProxy(url: string, label: string, timeoutMs = META_TIMEOUT_MS): Promise<string> {
  return withTransientRetry(label, async () => {
    if (canUseElectronNetFetch()) {
      try {
        const res = await net.fetch(url, {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(timeoutMs)
        })
        if (!res.ok) {
          throw new HttpStatusError(res.status, label)
        }
        return await res.text()
      } catch (err) {
        if (err instanceof HttpStatusError) throw err
        logToFile(`${label} net.fetch failed (${err instanceof Error ? err.message : String(err)}), falling back to https.get`)
      }
    }
    return httpsGetText(url, timeoutMs, label)
  })
}

/**
 * 按「主 REPO → 兜底 REPO」顺序拉取 GitHub 仓库元数据文本（atom feed / expanded_assets）。
 * 主源成功即返回；主源失败时用 FALLBACK_REPO 再试一次，两个都失败则把兜底源的错误抛出。
 */
async function fetchRepoText(repoPath: string, label: string): Promise<string> {
  try {
    return await fetchTextWithProxy(`https://github.com/${REPO}/${repoPath}`, label, META_TIMEOUT_MS)
  } catch (primaryErr) {
    const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
    logToFile(`${label} primary repo ${REPO} failed (${msg}), retrying fallback repo ${FALLBACK_REPO}`)
    return await fetchTextWithProxy(
      `https://github.com/${FALLBACK_REPO}/${repoPath}`,
      label,
      META_TIMEOUT_MS
    )
  }
}

// Fetch the atom feed and find the newest release tag for the given channel.
// Stable: first entry with tag 'vX.Y.Z'. Dev: first entry with 'dev-X.Y.Z'.
async function fetchLatestTagFromAtom(channel: ReleaseChannel): Promise<string> {
  const xml = await fetchRepoText('releases.atom', 'atom feed HTTP')
  const tag = parseLatestTagFromAtomXml(xml, channel)
  if (!tag) {
    throw new Error('no ' + channel + ' release found in atom feed')
  }
  return tag
}

// Fetch the release page's asset list (GitHub's lazy-load endpoint) and pick
// the newest mac zip asset for the given architecture. Distinguishes found / missing / failed.
async function fetchZipAssetName(tag: string, arch: string): Promise<ZipAssetLookupResult> {
  try {
    const html = await fetchRepoText(
      'releases/expanded_assets/' + encodeURIComponent(tag),
      'release assets HTTP'
    )
    const best = pickNewestZipAssetFromHtml(html, arch)
    if (!best) {
      return { status: 'missing' }
    }
    return { status: 'found', assetName: best }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 'failed', error: msg }
  }
}

// Resolve the newest release for the local channel with its full version.
async function fetchLatestRelease(localVersion: string): Promise<LatestRelease> {
  return resolveLatestRelease({
    localVersion,
    arch: process.arch,
    fetchLatestTag: fetchLatestTagFromAtom,
    fetchZipAsset: (tag, arch) => fetchZipAssetName(tag, arch),
    log: logToFile
  })
}

// --- GitHub Releases 列表（供 Mirai 的 mir_updater list_releases 使用） ---
// 走网页 atom feed 而不是 GitHub REST API：未鉴权 api.github.com 只有 60 次/小时，
// 实测已被耗尽并返回 403。atom 只带最近十几条，够用；结果做 5 分钟内存缓存，
// 避免对话里反复打网络。
const RELEASES_LIST_CACHE_TTL_MS = 5 * 60 * 1000
let _releasesListCache: { at: number; entries: AtomReleaseEntry[] } | null = null

export async function listReleasesFromAtom(limit = 10): Promise<AtomReleaseEntry[]> {
  const now = Date.now()
  if (!_releasesListCache || now - _releasesListCache.at >= RELEASES_LIST_CACHE_TTL_MS) {
    const xml = await fetchRepoText('releases.atom', 'atom feed HTTP')
    _releasesListCache = { at: now, entries: parseReleasesFromAtomXml(xml) }
  }
  return _releasesListCache.entries.slice(0, limit)
}

async function downloadFile(
  url: string,
  dest: string,
  onProgress: (p: number) => void,
  redirects = 0
): Promise<void> {
  if (canUseElectronNetFetch()) {
    try {
      const res = await net.fetch(url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(180000)
      })
      if (!res.ok) {
        throw new HttpStatusError(res.status)
      }
      const total = parseInt(res.headers.get('content-length') ?? '0', 10)
      const file = fs.createWriteStream(dest)
      try {
        if (res.body) {
          const reader = res.body.getReader()
          let received = 0
          let lastPct = -1
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const buf = Buffer.from(value)
            if (!file.write(buf)) {
              await new Promise<void>((resolveWrite, rejectWrite) => {
                file.once('drain', resolveWrite)
                file.once('error', rejectWrite)
              })
            }
            received += buf.length
            if (total) {
              const pct = Math.min(100, Math.round((received / total) * 100))
              if (pct !== lastPct) {
                lastPct = pct
                onProgress(pct)
              }
            }
          }
        } else {
          const ab = await res.arrayBuffer()
          file.write(Buffer.from(ab))
          onProgress(100)
        }
        await new Promise<void>((resolveClose, rejectClose) => {
          file.once('error', rejectClose)
          file.end(() => resolveClose())
        })
        return
      } catch (err) {
        file.destroy()
        try {
          fs.unlinkSync(dest)
        } catch {
          /* ignore */
        }
        throw err
      }
    } catch (err) {
      if (err instanceof HttpStatusError) throw err
      logToFile(`downloadFile net.fetch failed (${err instanceof Error ? err.message : String(err)}), falling back to https.get`)
    }
  }
  return downloadFileViaHttps(url, dest, onProgress, redirects)
}

function downloadFileViaHttps(
  url: string,
  dest: string,
  onProgress: (p: number) => void,
  redirects = 0
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  if (redirects > 5) {
    reject(new Error('too many redirects'))
    return promise
  }
  const file = fs.createWriteStream(dest)
  // Capture the current response so a file-stream error can destroy it —
  // otherwise the HTTP body keeps flowing into a dead write stream until the
  // 180s timeout fires.
  let activeRes: import('http').IncomingMessage | null = null
  const req = https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
    activeRes = res
    const status = res.statusCode ?? 0
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      file.close()
      try {
        fs.unlinkSync(dest)
      } catch {
        /* ignore */
      }
      const loc = res.headers.location
      res.resume()
      if (loc) {
        downloadFileViaHttps(loc, dest, onProgress, redirects + 1).then(resolve, reject)
      } else {
        reject(new Error('redirect without location'))
      }
      return
    }
    if (status !== 200) {
      file.close()
      try {
        fs.unlinkSync(dest)
      } catch {
        /* ignore */
      }
      res.resume()
      reject(new Error(`HTTP ${status}`))
      return
    }
    const total = parseInt(res.headers['content-length'] ?? '0', 10)
    let received = 0
    let lastPct = -1
    res.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (total) {
        const pct = Math.min(100, Math.round((received / total) * 100))
        if (pct !== lastPct) {
          lastPct = pct
          onProgress(pct)
        }
      }
    })
    res.pipe(file)
    file.on('finish', () => {
      file.close(() => resolve())
    })
    file.on('error', (err) => {
      activeRes?.destroy()
      try {
        fs.unlinkSync(dest)
      } catch {
        /* ignore */
      }
      reject(err)
    })
    res.on('error', (err) => {
      file.close()
      try {
        fs.unlinkSync(dest)
      } catch {
        /* ignore */
      }
      reject(err)
    })
  })
  req.on('error', (err) => {
    file.close()
    try {
      fs.unlinkSync(dest)
    } catch {
      /* ignore */
    }
    reject(err)
  })
  req.setTimeout(180000, () => {
    req.destroy(new Error('download timeout'))
  })
  return promise
}

// Unzip using the system `unzip` utility (always available on macOS).
// Extracts the .app bundle into the destination directory.
function extractZip(zipPath: string, destDir: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  // -o overwrite without prompting, -q quiet
  const child = execFile('unzip', ['-o', '-q', zipPath, '-d', destDir], (err) => {
    if (err) {
      reject(err)
      return
    }
    resolve()
  })
  child.on('error', reject)
  return promise
}

// --- Blockmap delta update ---

// Download and parse a blockmap file. The file itself is gzip-compressed
// (electron-builder writes it that way), but GitHub serves it as
// application/octet-stream WITHOUT content-encoding: gzip — so we must
// detect gzip by magic bytes, not by the HTTP header.
function downloadBlockmap(url: string): Promise<Blockmap> {
  const { promise, resolve, reject } = Promise.withResolvers<Blockmap>()
  function doRequest(u: string, redirects: number) {
    if (redirects > 5) {
      reject(new Error('too many redirects'))
      return
    }
    const req = https.get(u, { headers: { 'User-Agent': UA } }, (res) => {
      const status = res.statusCode ?? 0
      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        res.resume()
        const loc = res.headers.location
        if (loc) doRequest(loc, redirects + 1)
        else reject(new Error('redirect without location'))
        return
      }
      if (status !== 200) {
        res.resume()
        reject(new Error(`blockmap HTTP ${status}`))
        return
      }
      const rawChunks: Buffer[] = []
      res.on('data', (c: Buffer) => rawChunks.push(c))
      res.on('end', () => {
        try {
          const raw = Buffer.concat(rawChunks)
          // Detect gzip by magic bytes (1f 8b) — the HTTP content-encoding
          // header is NOT set by GitHub even though the file is gzip-compressed.
          const isGz = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
          const json = isGz ? zlib.gunzipSync(raw).toString('utf-8') : raw.toString('utf-8')
          resolve(JSON.parse(json) as Blockmap)
        } catch (e) {
          reject(e)
        }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(15000, () => req.destroy(new Error('blockmap request timeout')))
  }
  doRequest(url, 0)
  return promise
}

// Cache paths for old zip + blockmap (used for delta downloads).
function cacheZipPath(version: string): string {
  return path.join(getCacheDir(), `MIR-${version}.zip`)
}
function cacheBlockmapPath(version: string): string {
  return path.join(getCacheDir(), `MIR-${version}.zip.blockmap`)
}

// Total size of all blocks in a blockmap (== zip file size).
function newF_totalSize(bm: Blockmap): number {
  const f = bm.files[0]
  if (!f) return 0
  return f.sizes.reduce((sum, s) => sum + s, 0)
}

// Remove cached zip/blockmap for versions other than the two specified.
function cleanOldCache(keep1: string, keep2: string): void {
  try {
    const entries = fs.readdirSync(getCacheDir())
    for (const entry of entries) {
      const match = entry.match(/^MIR-(.+)\.(zip|zip\.blockmap)$/)
      if (match && match[1] !== keep1 && match[1] !== keep2) {
        fs.unlinkSync(path.join(getCacheDir(), entry))
      }
    }
  } catch {
    /* ignore */
  }
}

// Save zip + blockmap to cache for future delta updates.
async function saveToCache(zipPath: string, blockmap: Blockmap, version: string): Promise<void> {
  await fsp.mkdir(getCacheDir(), { recursive: true })
  await fsp.copyFile(zipPath, cacheZipPath(version))
  const bmGz = zlib.gzipSync(Buffer.from(JSON.stringify(blockmap), 'utf-8'))
  await fsp.writeFile(cacheBlockmapPath(version), bmGz)
}

// Load cached blockmap for a version (gunzip + parse).
async function loadCachedBlockmap(version: string): Promise<Blockmap | null> {
  const p = cacheBlockmapPath(version)
  try {
    const gz = await fsp.readFile(p)
    const json = zlib.gunzipSync(gz).toString('utf-8')
    return JSON.parse(json) as Blockmap
  } catch {
    return null
  }
}

// Check if cached old zip exists.
function hasCachedZip(version: string): boolean {
  return fs.existsSync(cacheZipPath(version))
}

// Compute block offsets from sizes (cumulative sum).
function computeOffsets(sizes: number[]): number[] {
  const offsets: number[] = []
  let acc = 0
  for (const s of sizes) {
    offsets.push(acc)
    acc += s
  }
  return offsets
}

// Compare old and new blockmaps using content-addressable matching.
// Instead of comparing block[i] vs block[i] (which fails when ZIP content
// shifts due to a changed file earlier in the archive), we build a map of
// old checksums and match each new block by its checksum regardless of
// position. This recognizes unchanged blocks even after offset shifts.
function computeDelta(
  oldBm: Blockmap,
  newBm: Blockmap
): { ranges: RangeRequest[]; totalDownload: number; blockPlan: BlockPlanEntry[] } {
  const oldF = oldBm.files[0]
  const newF = newBm.files[0]
  if (!oldF || !newF) {
    return { ranges: [], totalDownload: -1, blockPlan: [] }
  }

  const oldOffsets = computeOffsets(oldF.sizes)
  const newOffsets = computeOffsets(newF.sizes)

  // Build checksum → old block info map. If duplicate checksums exist
  // (unlikely but possible), first match wins.
  const oldChecksumMap = new Map<string, { offset: number; size: number }>()
  for (let i = 0; i < oldF.checksums.length; i++) {
    if (!oldChecksumMap.has(oldF.checksums[i])) {
      oldChecksumMap.set(oldF.checksums[i], { offset: oldOffsets[i], size: oldF.sizes[i] })
    }
  }

  const blockPlan: BlockPlanEntry[] = []
  const ranges: RangeRequest[] = []
  let totalDownload = 0
  let currentRange: RangeRequest | null = null

  for (let i = 0; i < newF.checksums.length; i++) {
    const checksum = newF.checksums[i]
    const oldMatch = oldChecksumMap.get(checksum)

    if (oldMatch) {
      // Block content unchanged (same checksum) — copy from old zip at old offset
      if (currentRange) {
        ranges.push(currentRange)
        currentRange = null
      }
      blockPlan.push({ type: 'copy', oldOffset: oldMatch.offset, oldSize: oldMatch.size })
    } else {
      // Block is new/changed — needs downloading
      const start = newOffsets[i]
      const end = start + newF.sizes[i]
      if (currentRange && currentRange.endBlock === i - 1) {
        currentRange.endBlock = i
        currentRange.endOffset = end
      } else {
        if (currentRange) ranges.push(currentRange)
        currentRange = { startBlock: i, endBlock: i, startOffset: start, endOffset: end }
      }
      totalDownload += newF.sizes[i]
      blockPlan.push({ type: 'download' })
    }
  }
  if (currentRange) ranges.push(currentRange)

  // Merge ranges that are close together. If the gap (copy blocks) between
  // two download ranges is small, it's cheaper to download the gap too
  // (one HTTP request) than to issue a separate request for the next range
  // (each request pays TLS + redirect latency). Threshold: 512KB — if the
  // gap is smaller than this, merge it into a single range.
  const MERGE_THRESHOLD = 512 * 1024
  if (ranges.length > 1) {
    // Walk ranges and merge adjacent ones with small gaps
    const mergedRanges: RangeRequest[] = [ranges[0]]
    for (let ri = 1; ri < ranges.length; ri++) {
      const prev = mergedRanges[mergedRanges.length - 1]
      const cur = ranges[ri]
      const gap = cur.startOffset - prev.endOffset
      if (gap <= MERGE_THRESHOLD) {
        // Merge cur into prev: extend prev to cover the gap + cur
        prev.endBlock = cur.endBlock
        prev.endOffset = cur.endOffset
        totalDownload += gap
      } else {
        mergedRanges.push(cur)
      }
    }

    // Rebuild blockPlan: any copy block that falls within a merged range
    // (i.e. between the original start and end of a merged range) becomes
    // a download block, since it's now part of a downloaded region.
    const newBlockPlan: BlockPlanEntry[] = []
    for (let i = 0; i < blockPlan.length; i++) {
      let inRange = false
      for (const r of mergedRanges) {
        if (i >= r.startBlock && i <= r.endBlock) {
          inRange = true
          break
        }
      }
      newBlockPlan.push(inRange ? { type: 'download' } : blockPlan[i])
    }

    return { ranges: mergedRanges, totalDownload, blockPlan: newBlockPlan }
  }

  return { ranges, totalDownload, blockPlan }
}

// Keep-alive agent so multiple range requests reuse the same TCP+TLS
// connection instead of re-handshaking for each request.
const rangeAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 8,
  maxFreeSockets: 8
})

// Resolve a github.com release URL to its final redirect target, so
// subsequent range requests can hit the CDN directly without re-paying
// redirect latency. Resolved fresh per delta download so a stale/expired
// CDN URL from an earlier update check is never reused.
// Follows the whole 3xx chain (≤ 5 hops), resolving relative Location against
// the current URL and refusing non-https targets.
function resolveDownloadUrl(url: string, hops = 0): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  if (hops > 5) {
    reject(new Error('too many redirects'))
    return promise
  }
  const req = https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
    const status = res.statusCode ?? 0
    const loc = res.headers.location
    res.resume()
    if (isRedirectStatus(status) && loc) {
      let nextUrl: string
      try {
        nextUrl = resolveHttpsRedirectUrl(loc, url)
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      resolveDownloadUrl(nextUrl, hops + 1).then(resolve, reject)
    } else if (status === 200) {
      resolve(url)
    } else {
      reject(new Error(`resolve URL HTTP ${status}`))
    }
  })
  req.on('error', reject)
  req.setTimeout(15000, () => req.destroy(new Error('resolve timeout')))
  return promise
}

/** 3xx 重定向状态码（301/302/303/307/308），与 httpsGetText / downloadFileViaHttps 口径一致。 */
function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

// Download a specific byte range from a URL. Uses net.fetch first so it
// respects Electron session/global proxy (including SOCKS5/HTTP), and falls
// back to the keep-alive https.Agent if net.fetch is unavailable or fails.
async function downloadRange(url: string, start: number, end: number): Promise<Buffer> {
  if (canUseElectronNetFetch()) {
    try {
      const res = await net.fetch(url, {
        headers: { 'User-Agent': UA, Range: `bytes=${start}-${end - 1}` },
        signal: AbortSignal.timeout(60000)
      })
      if (res.status !== 206 && res.status !== 200) {
        throw new HttpStatusError(res.status)
      }
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      if (err instanceof HttpStatusError) {
        throw new Error(`range request HTTP ${err.status}`)
      }
      logToFile(`downloadRange net.fetch failed (${err instanceof Error ? err.message : String(err)}), falling back to https.get`)
    }
  }
  return downloadRangeViaHttps(url, start, end)
}

function downloadRangeViaHttps(url: string, start: number, end: number, redirects = 0): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  if (redirects > 5) {
    reject(new Error('too many redirects'))
    return promise
  }
  const opts: https.RequestOptions = {
    headers: { 'User-Agent': UA, Range: `bytes=${start}-${end - 1}` },
    agent: rangeAgent
  }
  const req = https.get(url, opts, (res) => {
    const status = res.statusCode ?? 0
    if (isRedirectStatus(status)) {
      const loc = res.headers.location
      res.resume()
      if (!loc) {
        reject(new Error('redirect without location'))
        return
      }
      let nextUrl: string
      try {
        nextUrl = resolveHttpsRedirectUrl(loc, url)
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      downloadRangeViaHttps(nextUrl, start, end, redirects + 1).then(resolve, reject)
      return
    }
    if (status !== 206 && status !== 200) {
      res.resume()
      reject(new Error(`range request HTTP ${status}`))
      return
    }
    const chunks: Buffer[] = []
    res.on('data', (c: Buffer) => chunks.push(c))
    res.on('end', () => resolve(Buffer.concat(chunks)))
    // Without this, a mid-body socket reset leaves the chunk array retained
    // until the 60s timeout (downloadRange runs many in parallel).
    res.on('error', reject)
  })
  req.on('error', reject)
  req.setTimeout(60000, () => req.destroy(new Error('range request timeout')))
  return promise
}

// Assemble the new zip using delta: copy unchanged blocks from old zip
// (at their old offsets, which may differ from new offsets due to shifts),
// insert downloaded changed blocks.
//
// Optimization: consecutive 'copy' blocks are merged into a single large
// read+write instead of one I/O call per block. With 5700+ blocks this
// reduces I/O calls from ~11000 to a few hundred, cutting assembly time
// from ~90s to ~2s.
async function assembleDeltaZip(
  oldZipPath: string,
  oldBm: Blockmap,
  newBm: Blockmap,
  ranges: RangeRequest[],
  blockPlan: BlockPlanEntry[],
  destPath: string,
  assetUrl: string,
  onProgress: (p: number) => void
): Promise<void> {
  const newF = newBm.files[0]
  const newOffsets = computeOffsets(newF.sizes)

  // Resolve the CDN URL once (avoids per-request redirect latency)
  const cdnUrl = await resolveDownloadUrl(assetUrl)

  // Download all changed ranges in parallel using keep-alive connection
  const rangeBuffers = new Map<number, Buffer>() // keyed by startBlock
  const totalDownload = ranges.reduce((sum, r) => sum + (r.endOffset - r.startOffset), 0)

  logToFile(`downloading ${ranges.length} ranges in parallel, total=${totalDownload} bytes (${Math.round(totalDownload / 1024 / 1024)}MB)`)
  const dlStart = Date.now()

  const downloadPromises = ranges.map(async (range) => {
    const buf = await downloadRange(cdnUrl, range.startOffset, range.endOffset)
    rangeBuffers.set(range.startBlock, buf)
    return buf.length
  })
  // Track progress as downloads complete
  let completedDownloads = 0
  const progressTracker = ranges.map(async (range, idx) => {
    const buf = await downloadPromises[idx]
    completedDownloads++
    if (totalDownload > 0) {
      onProgress(Math.min(99, Math.round((completedDownloads / ranges.length) * 100)))
    }
    return buf
  })
  await Promise.all(progressTracker)

  const dlMs = Date.now() - dlStart
  logToFile(`download complete in ${dlMs}ms (${Math.round(totalDownload / 1024 / (dlMs / 1000))} KB/s)`)

  // Build a run-length plan: merge consecutive blocks of the same type
  // into a single operation. Consecutive 'copy' blocks become one big
  // read from old zip + write to new zip. Consecutive 'download' blocks
  // (already merged into ranges) become one write.
  interface RunCopy { type: 'copy'; oldOffset: number; newOffset: number; length: number }
  interface RunDownload { type: 'download'; newOffset: number; length: number; range: RangeRequest }
  type Run = RunCopy | RunDownload

  const runs: Run[] = []
  for (let i = 0; i < blockPlan.length; i++) {
    const plan = blockPlan[i]
    const newSize = newF.sizes[i]
    const newOffset = newOffsets[i]

    if (plan.type === 'copy') {
      const last = runs[runs.length - 1]
      // Merge if the previous run is also a copy AND offsets are contiguous
      // (old offset follows previous old offset, new offset follows previous new offset)
      if (last && last.type === 'copy' &&
          last.oldOffset + last.length === plan.oldOffset &&
          last.newOffset + last.length === newOffset) {
        last.length += newSize
      } else {
        runs.push({ type: 'copy', oldOffset: plan.oldOffset, newOffset, length: newSize })
      }
    } else {
      const range = ranges.find(r => i >= r.startBlock && i <= r.endBlock)!
      const last = runs[runs.length - 1]
      // Merge consecutive download blocks within the same range
      if (last && last.type === 'download' && last.range === range &&
          last.newOffset + last.length === newOffset) {
        last.length += newSize
      } else {
        runs.push({ type: 'download', newOffset, length: newSize, range })
      }
    }
  }

  logToFile(`assembly runs: ${runs.length} (from ${blockPlan.length} blocks), copy runs: ${runs.filter(r => r.type === 'copy').length}`)

  const copyStart = Date.now()
  // Execute runs. Copy runs use streaming (createReadStream→pipe→writeStream)
  // for better throughput on large contiguous regions. Download runs write
  // from the in-memory range buffers.
  const newFd = await fsp.open(destPath, 'w')
  try {
    // First pass: write all download runs from buffers
    for (const run of runs) {
      if (run.type === 'download') {
        const rangeBuf = rangeBuffers.get(run.range.startBlock)!
        const offsetWithinRange = run.newOffset - run.range.startOffset
        const slice = rangeBuf.subarray(offsetWithinRange, offsetWithinRange + run.length)
        await newFd.write(slice, 0, run.length, run.newOffset)
      }
    }
    await newFd.close()

    // Second pass: stream-copy all copy runs from old zip to new zip
    // using pipe for efficient sequential I/O.
    for (const run of runs) {
      if (run.type !== 'copy') continue
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(oldZipPath, { start: run.oldOffset, end: run.oldOffset + run.length - 1 })
        const ws = fs.createWriteStream(destPath, { start: run.newOffset, flags: 'r+' })
        rs.on('error', reject)
        ws.on('error', reject)
        ws.on('finish', () => resolve())
        rs.pipe(ws)
      })
    }
    onProgress(100)
    logToFile(`assembly (stream copy) complete in ${Date.now() - copyStart}ms`)
  } finally {
    // newFd already closed above; ensure cleanup on error
    try { await newFd.close() } catch { /* already closed */ }
  }
}

// Recursively remove a directory if it exists. Errors are swallowed for
// non-fatal cleanup of stale extraction dirs.
function safeRemoveDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

// Resolve the .app bundle inside the extraction directory. electron-builder
// mac zips contain a single top-level `MIR.app/` directory.
function findAppBundle(extractDir: string): string | null {
  const entries = fs.readdirSync(extractDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith('.app')) {
      return path.join(extractDir, entry.name)
    }
  }
  return null
}

// Detect macOS App Translocation: when an app is launched directly from a dmg
// or quarantine-marked download, macOS runs it from a randomized /private/var/folders
// path instead of its real install location. Updates cannot be applied there.
function isTranslocated(): boolean {
  const exePath = app.getPath('exe')
  // Translocated paths live under a randomized /private/var/folders/.../AppTranslocation/ dir
  return /AppTranslocation/.test(exePath)
}

// --- Hot Update (Overlay Bundle + Binary Patch) ---

function getHotUpdatesDir(): string {
  return path.join(app.getPath('userData'), 'hot-updates')
}

function getHotCoreCacheDir(): string {
  return path.join(getHotUpdatesDir(), 'core-cache')
}

function getHotVendorCacheDir(): string {
  return path.join(getHotUpdatesDir(), 'vendor-cache')
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function httpsGetBuffer(url: string, onProgress?: (p: number) => void, redirects = 0): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  if (redirects > 5) {
    reject(new Error('too many redirects'))
    return promise
  }
  const req = https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
    const status = res.statusCode ?? 0
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      const loc = res.headers.location
      res.resume()
      if (!loc) {
        reject(new Error('redirect without location'))
        return
      }
      let nextUrl: string
      try {
        nextUrl = resolveHttpsRedirectUrl(loc, url)
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      httpsGetBuffer(nextUrl, onProgress, redirects + 1).then(resolve, reject)
      return
    }
    if (status !== 200) {
      res.resume()
      reject(new HttpStatusError(status))
      return
    }
    const total = parseInt(res.headers['content-length'] ?? '0', 10)
    const chunks: Buffer[] = []
    let received = 0
    let lastPct = -1
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      received += chunk.length
      if (total && onProgress) {
        const pct = Math.min(100, Math.round((received / total) * 100))
        if (pct !== lastPct) {
          lastPct = pct
          onProgress(pct)
        }
      }
    })
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
  req.on('error', reject)
  req.setTimeout(BUFFER_TIMEOUT_MS, () => req.destroy(new Error('download buffer timeout')))
  return promise
}

async function downloadBuffer(url: string, onProgress?: (p: number) => void): Promise<Buffer> {
  return withTransientRetry('downloadBuffer', async () => {
    if (canUseElectronNetFetch()) {
      try {
        const res = await net.fetch(url, {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(BUFFER_TIMEOUT_MS)
        })
        if (!res.ok) {
          throw new HttpStatusError(res.status)
        }
        const total = parseInt(res.headers.get('content-length') ?? '0', 10)
        if (res.body && onProgress) {
          const reader = res.body.getReader()
          const chunks: Buffer[] = []
          let received = 0
          let lastPct = -1
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const buf = Buffer.from(value)
            chunks.push(buf)
            received += buf.length
            if (total) {
              const pct = Math.min(100, Math.round((received / total) * 100))
              if (pct !== lastPct) {
                lastPct = pct
                onProgress(pct)
              }
            }
          }
          return Buffer.concat(chunks)
        }
        const ab = await res.arrayBuffer()
        onProgress?.(100)
        return Buffer.from(ab)
      } catch (err) {
        if (err instanceof HttpStatusError) throw err
        logToFile(`downloadBuffer net.fetch failed (${err instanceof Error ? err.message : String(err)}), falling back to https.get`)
      }
    }
    return httpsGetBuffer(url, onProgress)
  })
}

function findCachedCoreTarBySha(expectedSha: string): Buffer | null {
  try {
    const dir = getHotCoreCacheDir()
    if (!fs.existsSync(dir)) return null
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.tar')) continue
      const full = path.join(dir, file)
      const buf = fs.readFileSync(full)
      if (sha256Hex(buf) === expectedSha) return buf
    }
  } catch {
    // ignore
  }
  return null
}

function saveHotCoreTarCache(version: string, coreTar: Buffer): void {
  try {
    const dir = getHotCoreCacheDir()
    fs.mkdirSync(dir, { recursive: true })
    const dest = path.join(dir, `core-${version}.tar`)
    fs.writeFileSync(dest, coreTar)
    // 仅保留最近 2 个版本的 core.tar 缓存，自动清理旧版
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.tar'))
      .map((f) => ({ name: f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const old of files.slice(2)) {
      try {
        fs.unlinkSync(old.full)
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function findCachedVendorTarBySha(expectedSha: string): Buffer | null {
  try {
    const dir = getHotVendorCacheDir()
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.tar')) continue
        const full = path.join(dir, file)
        const buf = fs.readFileSync(full)
        if (sha256Hex(buf) === expectedSha) return buf
      }
    }
  } catch {
    // ignore
  }

  // 若本地 vendor-cache 尚未建立（例如首次从全量包升级），尝试从当前生效目录重建 vendor.tar 并校验 SHA256
  try {
    const activeOut = getActiveOutRoot()
    const assetsDir = path.join(activeOut, 'renderer', 'assets')
    if (!fs.existsSync(assetsDir)) return null
    const entries: TarEntryInput[] = []
    for (const fileName of fs.readdirSync(assetsDir)) {
      if (!isVendorAsset(fileName)) continue
      const fullPath = path.join(assetsDir, fileName)
      if (!fs.statSync(fullPath).isFile()) continue
      entries.push({
        name: `renderer/assets/${fileName}`,
        data: fs.readFileSync(fullPath),
        mode: 0o644
      })
    }
    if (entries.length === 0) return null
    const rebuiltTar = createTarBuffer(entries)
    if (sha256Hex(rebuiltTar) === expectedSha) {
      saveHotVendorTarCache(getMirVersion(), rebuiltTar)
      logToFile(`[hot] rebuilt local vendor-${getMirVersion()}.tar from active out root (${rebuiltTar.length} B)`)
      return rebuiltTar
    }
  } catch {
    // ignore
  }

  return null
}

function saveHotVendorTarCache(version: string, vendorTar: Buffer): void {
  try {
    const dir = getHotVendorCacheDir()
    fs.mkdirSync(dir, { recursive: true })
    const dest = path.join(dir, `vendor-${version}.tar`)
    fs.writeFileSync(dest, vendorTar)
    // 仅保留最近 2 个版本的 vendor.tar 缓存，自动清理旧版
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.tar'))
      .map((f) => ({ name: f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const old of files.slice(2)) {
      try {
        fs.unlinkSync(old.full)
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function cleanOldHotVersions(keepVersions: Set<string>): void {
  try {
    const root = getHotUpdatesDir()
    if (!fs.existsSync(root)) return
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'core-cache' || entry.name === 'vendor-cache') continue
      if (keepVersions.has(entry.name)) continue
      safeRemoveDir(path.join(root, entry.name))
    }
  } catch {
    // ignore
  }
}

function reuseLocalVendorFiles(destOutRoot: string, manifest: HotUpdateManifest): boolean {
  try {
    const activeOut = getActiveOutRoot()
    const isAsar = activeOut.includes('.asar')
    for (const f of manifest.files) {
      if (f.bucket !== 'vendor') continue
      const src = path.join(activeOut, ...f.path.split('/'))
      if (!fs.existsSync(src)) return false
      const dst = path.join(destOutRoot, ...f.path.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      if (fs.existsSync(dst)) fs.unlinkSync(dst)
      if (isAsar) {
        // app.asar 虚拟文件系统不支持硬链接，copyFileSync 在部分 Electron/macOS 组合下也不可靠，直接读写 Buffer
        fs.writeFileSync(dst, fs.readFileSync(src))
      } else {
        try {
          fs.linkSync(src, dst)
        } catch {
          try {
            fs.copyFileSync(src, dst)
          } catch {
            fs.writeFileSync(dst, fs.readFileSync(src))
          }
        }
      }
    }
    return true
  } catch (err) {
    logToFile(`[hot] reuseLocalVendorFiles failed (${err instanceof Error ? err.message : String(err)}), will download hot-vendor.tar.gz`)
    return false
  }
}

/**
 * 尝试通过秒级增量热更新快通道下载并准备新版本。
 * 返回 true 表示热更新已就绪；返回 false 表示不满足热更新条件（无 manifest / runtimeHash 不匹配 / 验签失败等），
 * 调用方将无缝回退到原有的 Blockmap / 全量 zip 流程。
 */
async function tryHotUpdate(tag: string, remoteVersion: string): Promise<boolean> {
  const currentRuntimeHash = getRuntimeHash()
  if (!currentRuntimeHash) {
    logToFile('[hot] current shell has no runtimeHash (build-meta.json missing), skipping hot update')
    return false
  }

  const baseUrl = `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}`
  const manifestUrl = `${baseUrl}/hot-manifest.json`

  let manifestRaw: Buffer
  try {
    manifestRaw = await downloadBuffer(manifestUrl)
  } catch (err) {
    logToFile(`[hot] hot-manifest.json unavailable (${err instanceof Error ? err.message : String(err)}), fallback to full`)
    return false
  }

  let sigText = ''
  if (HOT_UPDATE_PUBLIC_KEY_PEM.trim()) {
    try {
      sigText = (await downloadBuffer(`${manifestUrl}.sig`)).toString('utf8')
    } catch (err) {
      logToFile(`[hot] hot-manifest.json.sig missing (${err instanceof Error ? err.message : String(err)}), fallback to full`)
      return false
    }
    if (!verifyEd25519Signature(manifestRaw, sigText, HOT_UPDATE_PUBLIC_KEY_PEM)) {
      logToFile('[hot] hot-manifest.json signature verification FAILED, fallback to full')
      return false
    }
  }

  let manifest: HotUpdateManifest
  try {
    manifest = JSON.parse(manifestRaw.toString('utf8')) as HotUpdateManifest
  } catch {
    logToFile('[hot] corrupt hot-manifest.json, fallback to full')
    return false
  }

  const localChannel = getMirChannel()
  if (manifest.formatVersion !== 1 || manifest.channel !== localChannel) {
    logToFile(`[hot] channel/format mismatch (manifest=${manifest.channel}, local=${localChannel}), fallback to full`)
    return false
  }

  if (manifest.runtimeHash !== currentRuntimeHash) {
    logToFile(`[hot] runtimeHash changed (manifest=${manifest.runtimeHash.slice(0, 12)}, local=${currentRuntimeHash.slice(0, 12)}), fallback to full`)
    return false
  }

  if (manifest.version !== remoteVersion) {
    logToFile(`[hot] manifest version ${manifest.version} !== release ${remoteVersion}, using manifest version`)
  }

  const targetVersion = manifest.version
  // 若该版本此前已因启动崩溃被 bootstrap 拉黑，不再重复下载热更包，直接降级走全量更新
  const bootState = readJsonSafe<HotUpdateBootState>(path.join(getHotUpdatesDir(), 'boot-state.json'))
  if (bootState?.blacklistedVersions?.includes(targetVersion)) {
    logToFile(`[hot] version ${targetVersion} is blacklisted in boot-state.json, skipping hot update`)
    return false
  }
  const hotDir = path.join(getHotUpdatesDir(), targetVersion)
  const stagingDir = path.join(getHotUpdatesDir(), `.staging-${targetVersion}-${Date.now()}`)

  try {
    emit({ status: 'available', version: targetVersion, manual: activeManual })

    let coreTar: Buffer | null = null
    let downloadedBytes = 0
    let mode: 'hot-patch' | 'hot-core' | 'hot-full' = 'hot-core'

    // 1. 优先尝试匹配二进制差分补丁（几十 KB）
    for (const patch of manifest.patches || []) {
      const baseCoreTar = findCachedCoreTarBySha(patch.fromCoreSha256)
      if (!baseCoreTar) continue
      try {
        emit({
          status: 'downloading',
          version: targetVersion,
          progress: 0,
          mode: 'hot-patch',
          downloadBytes: patch.size,
          message: `增量热更新 · ${formatByteSize(patch.size)}`,
          manual: activeManual
        })
        const patchBuf = await downloadBuffer(`${baseUrl}/${encodeURIComponent(patch.file)}`, (p) => {
          emit({
            status: 'downloading',
            version: targetVersion,
            progress: p,
            mode: 'hot-patch',
            downloadBytes: patch.size,
            manual: activeManual
          })
        })
        if (sha256Hex(patchBuf) !== patch.sha256) {
          throw new Error('patch sha256 mismatch')
        }
        const reconstructed = applyBinaryPatch(baseCoreTar, patchBuf)
        if (sha256Hex(reconstructed) !== manifest.coreTarSha256) {
          throw new Error('reconstructed core.tar sha256 mismatch')
        }
        coreTar = reconstructed
        downloadedBytes += patchBuf.length
        mode = 'hot-patch'
        logToFile(`[hot] applied binary patch ${patch.file} (${patchBuf.length} B) -> core.tar OK`)
        break
      } catch (patchErr) {
        logToFile(`[hot] patch ${patch.file} failed (${patchErr instanceof Error ? patchErr.message : String(patchErr)}), falling back to hot-core.tar.gz`)
      }
    }

    // 2. 未命中补丁或补丁失败 -> 下载 hot-core.tar.gz (~350 KB)
    if (!coreTar) {
      emit({
        status: 'downloading',
        version: targetVersion,
        progress: 0,
        mode: 'hot-core',
        downloadBytes: manifest.coreGzSize,
        message: `增量热更新 · ${formatByteSize(manifest.coreGzSize)}`,
        manual: activeManual
      })
      const coreGz = await downloadBuffer(`${baseUrl}/${encodeURIComponent(manifest.coreGzFile)}`, (p) => {
        emit({
          status: 'downloading',
          version: targetVersion,
          progress: p,
          mode: 'hot-core',
          downloadBytes: manifest.coreGzSize,
          manual: activeManual
        })
      })
      if (sha256Hex(coreGz) !== manifest.coreGzSha256) {
        throw new Error('hot-core.tar.gz sha256 mismatch')
      }
      coreTar = zlib.gunzipSync(coreGz)
      if (sha256Hex(coreTar) !== manifest.coreTarSha256) {
        throw new Error('hot-core.tar sha256 mismatch')
      }
      downloadedBytes += coreGz.length
      mode = 'hot-core'
      logToFile(`[hot] downloaded ${manifest.coreGzFile} (${coreGz.length} B) OK`)
    }

    // 3. 解包 core 到 stagingDir
    emit({ status: 'extracting', version: targetVersion, progress: 50, mode, downloadBytes: downloadedBytes, manual: activeManual })
    safeRemoveDir(stagingDir)
    fs.mkdirSync(stagingDir, { recursive: true })
    extractTarToDir(coreTar, stagingDir)

    // 4. vendor：
    //    - vendorHash 一致 -> 硬链接/复用本地 vendor（0 B 下载）
    //    - vendorHash 变化 -> 优先尝试下载 vendor .mirpatch 差分还原，失败再安全回退全量 hot-vendor.tar.gz
    const localVendorHash = getCurrentVendorHash()
    let vendorTar: Buffer | null = null
    let vendorReused = false
    if (localVendorHash && localVendorHash === manifest.vendorHash) {
      vendorReused = reuseLocalVendorFiles(stagingDir, manifest)
      if (vendorReused) {
        logToFile(`[hot] vendorHash unchanged (${localVendorHash.slice(0, 12)}), reused local vendor (0 B downloaded)`)
      }
    }
    if (!vendorReused) {
      // 4a. 优先尝试匹配 vendor 二进制差分补丁
      for (const vPatch of manifest.vendorPatches || []) {
        const baseVendorTar = findCachedVendorTarBySha(vPatch.fromVendorSha256)
        if (!baseVendorTar) continue
        try {
          emit({
            status: 'downloading',
            version: targetVersion,
            progress: 0,
            mode: 'hot-patch',
            downloadBytes: downloadedBytes + vPatch.size,
            message: `增量热更新 · ${formatByteSize(downloadedBytes + vPatch.size)}`,
            manual: activeManual
          })
          const patchBuf = await downloadBuffer(`${baseUrl}/${encodeURIComponent(vPatch.file)}`, (p) => {
            emit({
              status: 'downloading',
              version: targetVersion,
              progress: p,
              mode: 'hot-patch',
              downloadBytes: downloadedBytes + vPatch.size,
              manual: activeManual
            })
          })
          if (sha256Hex(patchBuf) !== vPatch.sha256) {
            throw new Error('vendor patch sha256 mismatch')
          }
          const reconstructed = applyBinaryPatch(baseVendorTar, patchBuf)
          if (manifest.vendorTarSha256 && sha256Hex(reconstructed) !== manifest.vendorTarSha256) {
            throw new Error('reconstructed vendor.tar sha256 mismatch')
          }
          extractTarToDir(reconstructed, stagingDir)
          vendorTar = reconstructed
          downloadedBytes += patchBuf.length
          logToFile(`[hot] applied vendor binary patch ${vPatch.file} (${patchBuf.length} B) -> vendor.tar OK`)
          break
        } catch (vPatchErr) {
          logToFile(`[hot] vendor patch ${vPatch.file} failed (${vPatchErr instanceof Error ? vPatchErr.message : String(vPatchErr)}), falling back to hot-vendor.tar.gz`)
        }
      }

      // 4b. 未命中 vendor 补丁或补丁失败 -> 回退下载全量 hot-vendor.tar.gz
      if (!vendorTar) {
        mode = 'hot-full'
        emit({
          status: 'downloading',
          version: targetVersion,
          progress: 0,
          mode,
          downloadBytes: downloadedBytes + manifest.vendorGzSize,
          message: `增量热更新 · ${formatByteSize(downloadedBytes + manifest.vendorGzSize)}`,
          manual: activeManual
        })
        const vendorGz = await downloadBuffer(`${baseUrl}/${encodeURIComponent(manifest.vendorGzFile)}`, (p) => {
          emit({
            status: 'downloading',
            version: targetVersion,
            progress: p,
            mode,
            downloadBytes: downloadedBytes + manifest.vendorGzSize,
            manual: activeManual
          })
        })
        if (sha256Hex(vendorGz) !== manifest.vendorGzSha256) {
          throw new Error('hot-vendor.tar.gz sha256 mismatch')
        }
        const unpackedVendorTar = zlib.gunzipSync(vendorGz)
        if (manifest.vendorTarSha256 && sha256Hex(unpackedVendorTar) !== manifest.vendorTarSha256) {
          throw new Error('hot-vendor.tar sha256 mismatch')
        }
        extractTarToDir(unpackedVendorTar, stagingDir)
        vendorTar = unpackedVendorTar
        downloadedBytes += vendorGz.length
        logToFile(`[hot] downloaded ${manifest.vendorGzFile} (${vendorGz.length} B) OK`)
      }
    }

    // 5. 全量文件 SHA256 完整性校验
    const integrity = verifyHotBundleIntegrity(stagingDir, manifest)
    if (!integrity.ok) {
      throw new Error(`hot bundle integrity check failed: ${integrity.reason}`)
    }

    // 写入 hot-manifest.json（及 .sig）供 bootstrap 启动时校验
    fs.writeFileSync(path.join(stagingDir, 'hot-manifest.json'), manifestRaw)
    if (sigText) {
      fs.writeFileSync(path.join(stagingDir, 'hot-manifest.json.sig'), sigText, 'utf8')
    }

    // 原子切换到目标版本目录
    safeRemoveDir(hotDir)
    fs.renameSync(stagingDir, hotDir)

    // 缓存本次 core.tar / vendor.tar 供下次增量差分使用
    saveHotCoreTarCache(targetVersion, coreTar)
    if (vendorTar) {
      saveHotVendorTarCache(targetVersion, vendorTar)
    }

    // 清理过旧热更目录（保留当前生效版本 + 新版本）
    cleanOldHotVersions(new Set([getMirVersion(), targetVersion]))

    pendingHotUpdate = {
      version: targetVersion,
      channel: manifest.channel,
      runtimeHash: manifest.runtimeHash,
      vendorHash: manifest.vendorHash,
      outRoot: hotDir,
      mode,
      downloadBytes: downloadedBytes
    }
    downloadedVersion = targetVersion
    downloadedAppPath = null

    emit({
      status: 'ready',
      version: targetVersion,
      mode,
      downloadBytes: downloadedBytes,
      message: `${formatByteSize(downloadedBytes)}`,
      manual: activeManual
    })
    logToFile(`[hot] ready v${targetVersion} mode=${mode} downloadBytes=${downloadedBytes}`)
    return true
  } catch (err) {
    safeRemoveDir(stagingDir)
    logToFile(`[hot] hot update failed (${err instanceof Error ? err.message : String(err)}), falling back to full update`)
    return false
  }
}

async function checkForUpdate(manual: boolean): Promise<void> {
  if (busy) {
    // A check is already in flight. If this is a manual request, upgrade
    // the running check so its result events are treated as manual.
    if (manual) activeManual = true
    return
  }
  busy = true
  activeManual = manual
  const localVersion = getMirVersion()
  logToFile(`checkForUpdate start (manual=${manual}, localVersion=${localVersion}, packaged=${app.isPackaged})`)
  try {
    emit({ status: 'checking', manual: activeManual })
    const latest = await fetchLatestRelease(localVersion)
    const decision = decideUpdateAvailability(latest, localVersion)

    if (decision.kind === 'not-available') {
      if (decision.reason === 'pending-upload') {
        logToFile(
          `release ${latest.tag} has no mac zip asset yet (CI uploading), treating as not-available`
        )
      } else {
        logToFile(
          `checkForUpdate result: not-available (reason=${decision.reason}, remote=${decision.remoteVersion}, local=${localVersion})`
        )
      }
      emit({ status: 'not-available', manual: activeManual })
      return
    }

    const remoteVersion = decision.remoteVersion
    logToFile(`checkForUpdate result: available (remote=${remoteVersion}, local=${localVersion}, tag=${latest.tag})`)

    // Already prepared this version (either hot update or full .app)
    if (
      pendingHotUpdate &&
      pendingHotUpdate.version === remoteVersion &&
      fs.existsSync(path.join(pendingHotUpdate.outRoot, 'main', 'index.js'))
    ) {
      logToFile(`checkForUpdate reusing already-prepared hot update v${remoteVersion}`)
      emit({
        status: 'ready',
        version: remoteVersion,
        mode: pendingHotUpdate.mode,
        downloadBytes: pendingHotUpdate.downloadBytes,
        manual: activeManual
      })
      return
    }
    if (
      downloadedVersion === remoteVersion &&
      downloadedAppPath &&
      fs.existsSync(downloadedAppPath)
    ) {
      logToFile(`checkForUpdate reusing already-prepared full update v${remoteVersion}`)
      emit({
        status: 'ready',
        version: remoteVersion,
        mode: pendingFullMode ?? 'full-zip',
        downloadBytes: pendingFullDownloadBytes || undefined,
        manual: activeManual
      })
      return
    }

    // 优先走秒级增量热更新快通道（热更新只写 userData/hot-updates，不依赖 /Applications 写权限）；
    // 若无 manifest 或 runtimeHash 不匹配则自动无缝降级到全量包更新。
    const hotOk = await tryHotUpdate(latest.tag, remoteVersion)
    if (hotOk) return

    // 仅在必须执行全量 .app 替换时，再校验 App Translocation、安装位置与目录写权限
    if (isTranslocated()) {
      const msg = 'App is running from a translocated location. Move MIR.app to /Applications and relaunch.'
      logToFile(`checkForUpdate error (full update blocked): ${msg}`)
      emit({ status: 'error', message: msg, manual: activeManual })
      return
    }
    const installedPath = findInstalledAppPath()
    if (!installedPath) {
      const msg = '无法定位 MIR.app 安装位置，请确保已安装到「应用程序」文件夹。'
      logToFile(`checkForUpdate error (full update blocked): ${msg}`)
      emit({ status: 'error', message: msg, manual: activeManual })
      return
    }
    try {
      fs.accessSync(path.dirname(installedPath), fs.constants.W_OK)
    } catch {
      const msg = '无应用程序目录写入权限，请手动下载更新。'
      logToFile(`checkForUpdate error (full update blocked): ${msg}`)
      emit({ status: 'error', message: msg, manual: activeManual })
      return
    }

    // Asset name and tag come from the resolved release (atom feed + asset
    // list): the asset name carries the exact version (e.g. MIR-Dev-0.2.2-
    // dev.1-arm64-mac.zip) while the tag is used for the download URL.
    const assetName = latest.assetName
    const tag = latest.tag
    const assetUrl = `https://github.com/${REPO}/releases/download/${tag}/${assetName}`
    const blockmapUrl = `${assetUrl}.blockmap`

    emit({ status: 'available', version: remoteVersion, manual: activeManual })

    const tmpDir = path.join(os.tmpdir(), `mir-update-${remoteVersion}`)
    safeRemoveDir(tmpDir)
    await fsp.mkdir(tmpDir, { recursive: true })

    const zipPath = path.join(tmpDir, assetName)

    // Try delta download if we have a cached old zip + blockmap.
    let usedDelta = false
    logToFile(`checking cache for localVersion=${localVersion}: hasZip=${hasCachedZip(localVersion)}`)
    if (hasCachedZip(localVersion)) {
      try {
        const oldBm = await loadCachedBlockmap(localVersion)
        logToFile(`cached blockmap loaded: ${oldBm ? 'OK' : 'null'}`)
        if (oldBm) {
          emit({ status: 'downloading', version: remoteVersion, progress: 0, manual: activeManual })
          logToFile(`downloading new blockmap from ${blockmapUrl}`)
          const newBm = await downloadBlockmap(blockmapUrl)
          logToFile(`new blockmap downloaded OK, checksums=${newBm.files[0]?.checksums.length}`)
          const { ranges, totalDownload, blockPlan } = computeDelta(oldBm, newBm)
          const newZipSize = newF_totalSize(newBm)
          logToFile(`delta computed: ranges=${ranges.length}, totalDownload=${totalDownload} bytes (${Math.round(totalDownload / 1024 / 1024)}MB), newZipSize=${newZipSize} bytes, threshold=${Math.round(newZipSize * 0.8)}`)

          if (totalDownload >= 0 && totalDownload < newZipSize * 0.8) {
            // Delta is worthwhile (< 80% of full download)
            logToFile(`delta worthwhile, starting assembly...`)
            emit({
              status: 'downloading',
              version: remoteVersion,
              progress: 0,
              message: `增量更新 ${Math.round(totalDownload / 1024 / 1024)}MB / ${Math.round(newZipSize / 1024 / 1024)}MB`,
              manual: activeManual
            })
            await assembleDeltaZip(
              cacheZipPath(localVersion),
              oldBm,
              newBm,
              ranges,
              blockPlan,
              zipPath,
              assetUrl,
              (p) => {
                emit({ status: 'downloading', version: remoteVersion, progress: p, manual: activeManual })
              }
            )
            logToFile(`delta assembly complete, usedDelta=true`)
            usedDelta = true
            pendingFullMode = 'full-blockmap'
            pendingFullDownloadBytes = totalDownload
            // Cache the new zip + blockmap for next delta
            await saveToCache(zipPath, newBm, remoteVersion)
            logToFile(`cached new zip + blockmap for ${remoteVersion}`)
          } else {
            logToFile(`delta skipped: totalDownload=${totalDownload} >= threshold, falling back to full`)
          }
        }
      } catch (deltaErr) {
        // Delta failed — fall back to full download
        const msg = deltaErr instanceof Error ? deltaErr.message : String(deltaErr)
        logToFile(`delta FAILED: ${msg}`)
      }
    }

    if (!usedDelta) {
      // Full download
      logToFile(`starting full download from ${assetUrl}`)
      emit({ status: 'downloading', version: remoteVersion, progress: 0, manual: activeManual })
      await downloadFile(assetUrl, zipPath, (p) => {
        emit({ status: 'downloading', version: remoteVersion, progress: p, manual: activeManual })
      })
      logToFile(`full download complete, zipPath=${zipPath}, exists=${fs.existsSync(zipPath)}, size=${fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 0}`)
      pendingFullMode = 'full-zip'
      pendingFullDownloadBytes = fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 0
      // Cache for future delta
      try {
        logToFile(`downloading blockmap for cache...`)
        const bm = await downloadBlockmap(blockmapUrl)
        logToFile(`blockmap downloaded OK, saving to cache...`)
        await saveToCache(zipPath, bm, remoteVersion)
        logToFile(`cached zip + blockmap for ${remoteVersion}`)
      } catch (cacheErr) {
        logToFile(`cache save FAILED: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`)
      }
    }

    // Clean up old version cache (keep only current + new)
    cleanOldCache(localVersion, remoteVersion)

    emit({ status: 'extracting', version: remoteVersion, progress: 0, manual: activeManual })
    const extractDir = path.join(tmpDir, 'extracted')
    await fsp.mkdir(extractDir, { recursive: true })
    await extractZip(zipPath, extractDir)

    const appPath = findAppBundle(extractDir)
    if (!appPath) {
      throw new Error('extracted archive does not contain an .app bundle')
    }

    // Remove the zip to free space; keep the extracted .app for the apply step.
    try {
      await fsp.unlink(zipPath)
    } catch {
      /* ignore */
    }

    downloadedAppPath = appPath
    downloadedVersion = remoteVersion
    pendingHotUpdate = null
    emit({
      status: 'ready',
      version: remoteVersion,
      mode: pendingFullMode ?? 'full-zip',
      downloadBytes: pendingFullDownloadBytes || undefined,
      manual: activeManual
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logToFile(`checkForUpdate error: ${message}`)
    console.warn('[updater] check failed:', message)
    emit({ status: 'error', message, manual: activeManual })
  } finally {
    busy = false
  }
}

let autoUpdateEnabled = true
let initialTimer: ReturnType<typeof setTimeout> | null = null
let intervalTimer: ReturnType<typeof setInterval> | null = null

function readAutoUpdateSetting(): boolean {
  const stored = getMainStore().get('settings') as { autoUpdate?: boolean } | undefined
  return stored?.autoUpdate !== false
}

function clearTimers(): void {
  if (initialTimer) {
    clearTimeout(initialTimer)
    initialTimer = null
  }
  if (intervalTimer) {
    clearInterval(intervalTimer)
    intervalTimer = null
  }
}

function startTimers(): void {
  clearTimers()
  initialTimer = setTimeout(() => {
    checkForUpdate(false).catch(() => {})
  }, INITIAL_DELAY)
  intervalTimer = setInterval(() => {
    checkForUpdate(false).catch(() => {})
  }, CHECK_INTERVAL)
}

export function setAutoUpdate(enabled: boolean): void {
  autoUpdateEnabled = enabled
  if (process.platform !== 'darwin') return
  if (!app.isPackaged) return
  if (enabled) {
    startTimers()
  } else {
    clearTimers()
  }
}

export function isAutoUpdateEnabled(): boolean {
  return autoUpdateEnabled
}

export function initUpdater(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin
  if (process.platform !== 'darwin') return
  if (!app.isPackaged) return
  autoUpdateEnabled = readAutoUpdateSetting()
  if (autoUpdateEnabled) startTimers()
}

export async function checkForUpdateNow(manual = false): Promise<void> {
  if (process.platform !== 'darwin') return
  await checkForUpdate(manual)
}

export function openReleasesPage(): void {
  void shell.openExternal(RELEASES_URL)
}

export function openHomepage(): void {
  void shell.openExternal(HOMEPAGE_URL)
}

// Find the real installed location by walking up from the running exe path
// until we find the .app bundle root. Rejects translocated paths.
function findInstalledAppPath(): string | null {
  const exePath = app.getPath('exe')
  if (isTranslocated()) return null
  // exePath = /Applications/MIR.app/Contents/MacOS/MIR
  // Walk up to the .app directory.
  let current = path.dirname(exePath) // .../Contents/MacOS
  for (let i = 0; i < 6; i++) {
    if (path.basename(current) === 'Contents') {
      const appPath = path.dirname(current) // the .app
      if (appPath.endsWith('.app')) return appPath
      return null
    }
    current = path.dirname(current)
    if (current === '/' || current === '') return null
  }
  return null
}

// Build the detached swap script. Runs after the app exits: waits for the
// main process to go away, then atomically replaces the installed .app with
// the downloaded one (mv old aside, mv new in, rm old), rolling back on
// failure. Optionally relaunches the new app. Detached + unref'd so it
// survives the app quitting — this is what avoids the shutdown-race window
// where /Applications/MIR.app would be missing if the app were force-killed
// mid-swap.
function spawnSwapScript(installedPath: string, newAppPath: string, relaunch: boolean): void {
  const logPath = getUpdaterLogPath()
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
  } catch {
    /* ignore */
  }
  // Wait for the OLD app by PID (not by pgrep name matching): productName may
  // differ between stable ("MIR") and dev ("MIR Dev") channels, and pgrep -x
  // does not always match the Electron main-process command name. If the wait
  // finishes too early, `open` can be delivered to the still-running old
  // instance — the update applies but the new app never launches.
  const lines = [
    'APP="$1"',
    'NEW="$2"',
    'REL="$3"',
    'OLD_PID="$4"',
    'LOG="$5"',
    'PROC="${APP##*/}"',
    'PROC="${PROC%.app}"',
    'log() { echo "[swap] $(date "+%Y-%m-%dT%H:%M:%S") $*" >>"$LOG" 2>/dev/null; }',
    'log "start app=$APP new=$NEW relaunch=$REL old_pid=$OLD_PID"',
    'i=0',
    'while [ "$i" -lt 150 ]; do',
    '  kill -0 "$OLD_PID" 2>/dev/null || break',
    '  sleep 0.1',
    '  i=$((i+1))',
    'done',
    'log "old process gone after $((i * 100))ms"',
    'sleep 0.3',
    'DIR="$(dirname "$APP")"',
    'BACKUP="$DIR/.MIR.app.old.$$"',
    'STAGING="$DIR/.MIR.app.staging.$$"',
    'mv "$NEW" "$STAGING" || { log "stage mv failed"; exit 1; }',
    'if ! mv "$APP" "$BACKUP"; then mv "$STAGING" "$NEW" 2>/dev/null; log "backup mv failed"; exit 1; fi',
    'if ! mv "$STAGING" "$APP"; then mv "$BACKUP" "$APP" 2>/dev/null; mv "$STAGING" "$NEW" 2>/dev/null; log "install mv failed"; exit 1; fi',
    'rm -rf "$BACKUP" "$(dirname "$NEW")" 2>/dev/null',
    'rmdir "$(dirname "$(dirname "$NEW")")" 2>/dev/null',
    'log "swap complete"',
    'if [ "$REL" = "1" ]; then',
    '  if open -n "$APP" >>"$LOG" 2>&1; then',
    '    log "relaunch via open succeeded"',
    '  else',
    '    log "open failed; falling back to direct executable launch"',
    '    "$APP/Contents/MacOS/$PROC" >>"$LOG" 2>&1 &',
    '  fi',
    'fi',
    'exit 0'
  ]
  const script = lines.join('\n')
  const child = spawn(
    'bash',
    ['-c', script, 'mir-swap', installedPath, newAppPath, relaunch ? '1' : '0', String(process.pid), logPath],
    { detached: true, stdio: 'ignore' }
  )
  child.unref()
  child.on('error', (err) => {
    // Swallow — but leave a trace in the updater log for diagnosis.
    logToFile(`swap script spawn failed: ${err.message}`)
  })
}

export function hasPendingUpdate(): boolean {
  if (pendingHotUpdate && fs.existsSync(path.join(pendingHotUpdate.outRoot, 'main', 'index.js'))) {
    return true
  }
  return !!downloadedAppPath && fs.existsSync(downloadedAppPath)
}

function activatePendingHotUpdate(): boolean {
  if (!pendingHotUpdate) return false
  if (!fs.existsSync(path.join(pendingHotUpdate.outRoot, 'main', 'index.js'))) {
    pendingHotUpdate = null
    return false
  }
  const activePath = path.join(getHotUpdatesDir(), 'active.json')
  const prevActive = readJsonSafe<HotUpdateActiveState>(activePath)
  const nextActive: HotUpdateActiveState = {
    version: pendingHotUpdate.version,
    channel: pendingHotUpdate.channel,
    runtimeHash: pendingHotUpdate.runtimeHash,
    vendorHash: pendingHotUpdate.vendorHash,
    outRoot: pendingHotUpdate.outRoot,
    activatedAt: new Date().toISOString(),
    ...(prevActive && prevActive.version !== pendingHotUpdate.version
      ? { previousVersion: prevActive.version, previousOutRoot: prevActive.outRoot }
      : {})
  }
  writeJsonAtomic(activePath, nextActive)
  logToFile(`[hot] activated active.json -> v${pendingHotUpdate.version} (${pendingHotUpdate.outRoot})`)
  pendingHotUpdate = null
  downloadedVersion = null
  return true
}

// Spawn the detached swap script (full update) or atomically flip active.json (hot update).
// Returns true if an update was scheduled/activated.
export function performPendingUpdate(relaunch = false): boolean {
  if (pendingHotUpdate) {
    return activatePendingHotUpdate()
  }
  if (process.platform !== 'darwin') return false
  if (!downloadedAppPath || !fs.existsSync(downloadedAppPath)) return false
  const installedPath = findInstalledAppPath()
  if (!installedPath) return false
  spawnSwapScript(installedPath, downloadedAppPath, relaunch)
  downloadedAppPath = null
  downloadedVersion = null
  return true
}

// Manual "apply now" from the UI.
// - Hot update: atomically flips active.json, relaunches via app.relaunch() + app.quit()
//   (1~2s instant restart, preserves normal quit hooks / beforeunload state flush).
// - Full update: schedules detached .app swap script and quits via app.quit().
export function applyUpdate(): void {
  if (!hasPendingUpdate()) return
  if (pendingHotUpdate) {
    if (!activatePendingHotUpdate()) return
    app.relaunch()
    app.quit()
    return
  }
  if (process.platform !== 'darwin') return
  if (!performPendingUpdate(true)) return
  app.quit()
}

export function restartApplication(): void {
  if (hasPendingUpdate()) {
    applyUpdate()
    return
  }
  app.relaunch()
  app.quit()
}

export function getUpdaterInfo(): {
  version: string
  shellVersion: string
  isHotUpdated: boolean
  runtimeHash: string
  channel: 'dev' | 'release'
  isPackaged: boolean
  autoUpdateEnabled: boolean
  hasPendingUpdate: boolean
  downloadedVersion: string | null
  pendingMode: UpdaterMode | null
  pendingDownloadBytes: number | null
  busy: boolean
  cacheDir: string
  logPath: string
} {
  const hot = getHotRuntimeInfo()
  return {
    version: hot.version,
    shellVersion: hot.shellVersion,
    isHotUpdated: hot.isHotUpdated,
    runtimeHash: hot.runtimeHash,
    channel: hot.channel,
    isPackaged: app.isPackaged,
    autoUpdateEnabled: isAutoUpdateEnabled(),
    hasPendingUpdate: hasPendingUpdate(),
    downloadedVersion,
    pendingMode: pendingHotUpdate?.mode ?? (downloadedAppPath ? (pendingFullMode ?? 'full-zip') : null),
    pendingDownloadBytes: pendingHotUpdate?.downloadBytes ?? (downloadedAppPath ? pendingFullDownloadBytes : null),
    busy,
    cacheDir: getCacheDir(),
    logPath: getUpdaterLogPath()
  }
}
