/**
 * 站点 favicon 兜底抓取（主进程侧）。
 *
 * 何时用到：某标签始终没收到 `page-favicon-updated`（有些站点根本不放 <link rel=icon>），
 * 渲染侧才来要一次 `${origin}/favicon.ico`。成功 → 内存 + 磁盘缓存；失败 → 记 host 24h
 * 内不再请求，界面静默降级到字母底板。
 *
 * 纪律：
 * - 只访问站点自身 origin（faviconRequestUrl 唯一出口），绝不拼第三方 favicon 服务；
 * - 走 defaultSession（proxy.ts 已把全局代理 setProxy 到 defaultSession），不绕开代理；
 * - 磁盘缓存 `<userData>/favicon-cache/<sha1(host)>.<ext>`，内存 LRU + 条数上限 200；
 * - 单文件 ≤ 64KB，只收 ico/png/jpeg/svg（按魔数嗅探，防 200 + HTML 错误页）；
 * - 超时 2.5s，任何异常静默返回 null（调用方已降级，不弹错、不重试风暴）。
 */
import { app, ipcMain, net } from 'electron'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import {
  FAVICON_FAILURE_TTL_MS,
  FAVICON_MAX_BYTES,
  FAVICON_MAX_ENTRIES,
  FAVICON_TIMEOUT_MS,
  faviconHostOf,
  faviconRequestUrl,
  isUsableFaviconPayload
} from '../shared/siteFavicon'

const CACHE_DIR_NAME = 'favicon-cache'
const MEMORY_LIMIT = FAVICON_MAX_ENTRIES

/** origin → data URL（内存 LRU，Map 保序：越靠前越旧） */
const memory = new Map<string, string>()
/** host → 24h 内不再请求的截止时间戳 */
const failures = new Map<string, number>()
/** origin → 进行中的请求（并发去重） */
const inflight = new Map<string, Promise<string | null>>()

function cacheDir(): string {
  return path.join(app.getPath('userData'), CACHE_DIR_NAME)
}

function cacheFileName(host: string, ext: string): string {
  const hash = crypto.createHash('sha1').update(host).digest('hex')
  return `${hash}.${ext}`
}

function rememberMemory(origin: string, dataUrl: string): void {
  if (memory.has(origin)) memory.delete(origin)
  memory.set(origin, dataUrl)
  while (memory.size > MEMORY_LIMIT) {
    const oldest = memory.keys().next().value
    if (typeof oldest !== 'string') break
    memory.delete(oldest)
  }
}

function isSuppressed(host: string): boolean {
  const until = failures.get(host)
  if (!until) return false
  if (Date.now() > until) {
    failures.delete(host)
    return false
  }
  return true
}

function suppressHost(host: string): void {
  if (failures.size > MEMORY_LIMIT * 5) failures.clear()
  failures.set(host, Date.now() + FAVICON_FAILURE_TTL_MS)
}

function findOnDisk(host: string): { ext: string; file: string } | null {
  const dir = cacheDir()
  for (const ext of ['ico', 'png', 'jpg', 'svg']) {
    const file = path.join(dir, cacheFileName(host, ext))
    try {
      if (fs.existsSync(file)) return { ext, file }
    } catch {
      /* ignore */
    }
  }
  return null
}

function readFromDisk(host: string): string | null {
  const hit = findOnDisk(host)
  if (!hit) return null
  try {
    const buf = fs.readFileSync(hit.file)
    if (buf.length === 0 || buf.length > FAVICON_MAX_BYTES) return null
    const sniff = isUsableFaviconPayload(new Uint8Array(buf))
    if (!sniff) return null
    return `data:${sniff.mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

function pruneDiskCache(): void {
  try {
    const dir = cacheDir()
    if (!fs.existsSync(dir)) return
    const names = fs
      .readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name)
        try {
          return { full, mtime: fs.statSync(full).mtimeMs }
        } catch {
          return null
        }
      })
      .filter((v): v is { full: string; mtime: number } => !!v)
    if (names.length <= FAVICON_MAX_ENTRIES) return
    names.sort((a, b) => a.mtime - b.mtime)
    for (const item of names.slice(0, names.length - FAVICON_MAX_ENTRIES)) {
      try {
        fs.unlinkSync(item.full)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function writeToDisk(host: string, ext: string, bytes: Uint8Array): void {
  try {
    const dir = cacheDir()
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    // 同 host 的旧扩展名文件清掉，避免 findOnDisk 命中过期格式
    const stale = findOnDisk(host)
    if (stale && stale.ext !== ext) {
      try {
        fs.unlinkSync(stale.file)
      } catch {
        /* ignore */
      }
    }
    fs.writeFileSync(path.join(dir, cacheFileName(host, ext)), Buffer.from(bytes))
    pruneDiskCache()
  } catch {
    /* 缓存写失败不影响本次返回 */
  }
}

async function downloadFavicon(requestUrl: string): Promise<Uint8Array | null> {
  // net.fetch 走 defaultSession → 已应用全局代理（见 main/proxy.ts）
  const res = await net.fetch(requestUrl, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS),
    headers: { accept: 'image/ico,image/*;q=0.8,*/*;q=0.1' }
  })
  if (!res || !res.ok) return null
  const declared = Number(res.headers.get('content-length') || '0')
  if (Number.isFinite(declared) && declared > FAVICON_MAX_BYTES) return null
  const buf = new Uint8Array(await res.arrayBuffer())
  return buf.length > 0 ? buf : null
}

/**
 * 取站点自身 origin 的 favicon；返回 data URL，失败返回 null（绝不抛）。
 * 参数可以是完整 URL 或 origin，内部一律只取 origin。
 */
export async function fetchSiteFavicon(rawUrl: string): Promise<string | null> {
  const requestUrl = faviconRequestUrl(String(rawUrl || ''))
  const host = faviconHostOf(String(rawUrl || ''))
  if (!requestUrl || !host) return null

  const origin = new URL(requestUrl).origin
  const cached = memory.get(origin)
  if (cached) return cached

  const disk = readFromDisk(host)
  if (disk) {
    rememberMemory(origin, disk)
    return disk
  }

  if (isSuppressed(host)) return null

  const pending = inflight.get(origin)
  if (pending) return pending

  const task = (async (): Promise<string | null> => {
    try {
      const bytes = await downloadFavicon(requestUrl)
      const sniff = isUsableFaviconPayload(bytes)
      if (!bytes || !sniff) {
        suppressHost(host)
        return null
      }
      const dataUrl = `data:${sniff.mime};base64,${Buffer.from(bytes).toString('base64')}`
      rememberMemory(origin, dataUrl)
      writeToDisk(host, sniff.ext, bytes)
      return dataUrl
    } catch {
      suppressHost(host)
      return null
    } finally {
      inflight.delete(origin)
    }
  })()

  inflight.set(origin, task)
  return task
}

/** 仅供测试 / 排查：清空内存态（磁盘缓存保留）。 */
export function resetSiteFaviconState(): void {
  memory.clear()
  failures.clear()
  inflight.clear()
}

export function registerSiteFaviconIpc(): void {
  ipcMain.handle('site:fetchFavicon', (_e, url: string) => fetchSiteFavicon(url))
}
