/**
 * MIR 插件市场（Plugin Market）：
 *
 * 1. 市场源管理：默认官方远程市场源（GitHub `market.json` 索引），
 *    同时支持用户自定义添加/编辑/启停/删除/恢复默认市场源，持久化到 electron-store。
 * 2. 索引拉取与解析：
 *    - HTTP/HTTPS JSON：支持 Node fetch / Electron net.fetch，自动尊重 HTTPS_PROXY / HTTP_PROXY
 *      及全局代理配置；拉取失败时如实记录错误，绝不使用硬编码离线清单掩盖错误
 *    - Git 仓库索引（`git+https://...` 或 `.git` 结尾）：浅克隆读取仓库内的 `market.json` / `plugins.json`
 *    - 本地文件或目录（`/path/to/market.json` 或 `~/...`）：便于本地开发调试插件市场
 * 3. 一键安装与升级：对比本地已安装插件版本号（semver 比较），复用 `installPluginFromGit`
 *    与 `installPluginFromDir`，自动完成 `syncPluginMcpConfig()` 与渲染层状态刷新通知。
 */
import { app, BrowserWindow, net } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  PluginCapability,
  PluginInstallResult,
  PluginKind,
  PluginMarketEntry,
  PluginMarketListResult,
  PluginMarketSource,
  PluginMarketSourceResult,
  PluginThemePreview
} from '../shared/plugins'
import {
  getBuiltinMarketThemeEntries,
  hasBuiltinMarketTheme,
  materializeBuiltinThemeToTempDir
} from './builtinMarketThemes'
import {
  discoverPlugins,
  formatGitInstallError,
  GIT_NON_INTERACTIVE_ENV,
  installPluginFromDir,
  installPluginFromGit,
  normalizeGitRepoUrl,
  syncPluginMcpConfig
} from './plugins'
import { getStore } from './store'

const execAsync = promisify(execFile)

export const DEFAULT_MARKET_URL = 'https://raw.githubusercontent.com/lihaiyang/mir-market/main/market.json'
const LEGACY_DEFAULT_MARKET_URLS = new Set([
  'https://raw.githubusercontent.com/lihaiyang/mir-plugins/main/market.json',
  'builtin://default'
])
const STORE_KEY = 'pluginMarketSources'
const REQUEST_TIMEOUT_MS = 12_000
const CACHE_TTL_MS = 3 * 60 * 1000

const KNOWN_CAPABILITIES = new Set<PluginCapability>([
  'mcpServers',
  'skills',
  'rules',
  'globalPanel',
  'rightPanel',
  'tab',
  'mainProcess',
  'theme'
])

export function getDefaultMarketSources(): PluginMarketSource[] {
  return [
    {
      id: 'official-default',
      name: 'MIR Official Market',
      url: DEFAULT_MARKET_URL,
      enabled: true,
      builtin: true
    }
  ]
}

interface SourceCacheEntry {
  fetchedAt: number
  entries: PluginMarketEntry[]
}

const sourceCache = new Map<string, SourceCacheEntry>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function strArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
  return items.length > 0 ? items : undefined
}

export function expandHomePath(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
}

/**
 * 简单可靠的 Semver 比较（支持 `0.1.0`, `v1.2.3-beta.1` 等格式）。
 * 返回 >0 表示 a > b，0 表示相等，<0 表示 a < b。
 */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  const clean = (v?: string) => (v ?? '').trim().replace(/^v/i, '').split('-')[0]
  const pa = clean(a).split('.').map((n) => Number.parseInt(n, 10))
  const pb = clean(b).split('.').map((n) => Number.parseInt(n, 10))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i] : 0
    const nb = Number.isFinite(pb[i]) ? pb[i] : 0
    if (na !== nb) return na - nb
  }
  return 0
}

function parseCapabilities(raw: unknown): PluginCapability[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: PluginCapability[] = []
  for (const item of raw) {
    if (typeof item === 'string' && KNOWN_CAPABILITIES.has(item as PluginCapability)) {
      const cap = item as PluginCapability
      if (!out.includes(cap)) out.push(cap)
    }
  }
  return out.length > 0 ? out : undefined
}

function parseThemePreview(raw: unknown): PluginThemePreview | undefined {
  if (!isRecord(raw)) return undefined
  const bgPrimary = str(raw.bgPrimary)
  const bgSecondary = str(raw.bgSecondary)
  const bgSunken = str(raw.bgSunken)
  const border = str(raw.border)
  const accent = str(raw.accent)
  const text = str(raw.text)
  if (!bgPrimary || !bgSecondary || !bgSunken || !border || !accent || !text) return undefined
  const syntaxRaw = Array.isArray(raw.syntax) ? raw.syntax : []
  const syntax: [string, string, string] = [
    str(syntaxRaw[0]) ?? accent,
    str(syntaxRaw[1]) ?? text,
    str(syntaxRaw[2]) ?? accent
  ]
  const base: 'dark' | 'light' = raw.base === 'light' ? 'light' : 'dark'
  return {
    base,
    bgPrimary,
    bgSecondary,
    bgSunken,
    border,
    accent,
    text,
    syntax
  }
}

function normalizeMarketEntry(raw: unknown): PluginMarketEntry | null {
  if (!isRecord(raw)) return null
  const id = str(raw.id)
  if (!id) return null

  const name = str(raw.name) ?? id
  const version = str(raw.version) ?? '0.0.0'
  const gitUrl = str(raw.gitUrl) ?? str(raw.repo) ?? str(raw.repository)
  const dirPath = str(raw.dirPath) ?? str(raw.localPath) ?? str(raw.path)
  const builtinThemeId = str(raw.builtinThemeId)
  if (!gitUrl && !dirPath && !builtinThemeId) return null

  const kind: PluginKind | undefined =
    raw.kind === 'theme' || raw.kind === 'plugin' ? raw.kind : undefined
  const themePreview = parseThemePreview(raw.themePreview)
  const themeId = str(raw.themeId)

  const entry: PluginMarketEntry = {
    id,
    name,
    version,
    ...(str(raw.description) ? { description: str(raw.description) } : {}),
    ...(str(raw.author) ? { author: str(raw.author) } : {}),
    ...(str(raw.homepage) ? { homepage: str(raw.homepage) } : {}),
    ...(kind ? { kind } : {}),
    ...(strArray(raw.tags) ? { tags: strArray(raw.tags) } : {}),
    ...(parseCapabilities(raw.capabilities) ? { capabilities: parseCapabilities(raw.capabilities) } : {}),
    ...(themePreview ? { themePreview } : {}),
    ...(themeId ? { themeId } : {}),
    ...(builtinThemeId ? { builtinThemeId } : {}),
    ...(gitUrl ? { gitUrl } : {}),
    ...(str(raw.subPath) ? { subPath: str(raw.subPath) } : {}),
    ...(str(raw.branch) ? { branch: str(raw.branch) } : {}),
    ...(raw.intranetOnly === true ? { intranetOnly: true } : {}),
    ...(dirPath ? { dirPath } : {})
  }

  if (isRecord(raw.engines) && str(raw.engines.mir)) {
    entry.engines = { mir: str(raw.engines.mir) }
  }

  return entry
}

/**
 * 解析市场索引 JSON（支持 `{ plugins: [...] }`、`{ entries: [...] }` 或直接 `[...]` 数组格式）。
 */
export function parseMarketPayload(payload: unknown): PluginMarketEntry[] {
  let list: unknown[] | null = null
  if (Array.isArray(payload)) {
    list = payload
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.plugins)) list = payload.plugins
    else if (Array.isArray(payload.entries)) list = payload.entries
    else if (Array.isArray(payload.items)) list = payload.items
  }
  if (!list) {
    throw new Error('Invalid market schema: expected an array or an object containing "plugins"')
  }

  const out: PluginMarketEntry[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const entry = normalizeMarketEntry(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

export function getMarketSources(): PluginMarketSource[] {
  const raw = getStore().get(STORE_KEY)
  if (!Array.isArray(raw) || raw.length === 0) {
    return getDefaultMarketSources()
  }
  const normalized: PluginMarketSource[] = []
  const seen = new Set<string>()
  let migrated = false
  for (const item of raw) {
    if (!isRecord(item)) continue
    let url = str(item.url)
    if (!url) continue
    const id = str(item.id) ?? `source-${normalized.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    const isBuiltin = item.builtin === true
    if (LEGACY_DEFAULT_MARKET_URLS.has(url)) {
      url = DEFAULT_MARKET_URL
      migrated = true
    }
    normalized.push({
      id,
      name: str(item.name) ?? url,
      url,
      enabled: item.enabled !== false,
      ...(isBuiltin ? { builtin: true } : {})
    })
  }
  if (migrated && normalized.length > 0) {
    getStore().set(STORE_KEY, normalized)
    sourceCache.clear()
  }
  return normalized.length > 0 ? normalized : getDefaultMarketSources()
}

export function saveMarketSources(sources: PluginMarketSource[]): PluginMarketSource[] {
  const cleaned: PluginMarketSource[] = []
  const seen = new Set<string>()
  for (const s of sources) {
    if (!s || typeof s.url !== 'string' || !s.url.trim()) continue
    const url = s.url.trim()
    const id = (typeof s.id === 'string' && s.id.trim()) || `custom-${cleaned.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    cleaned.push({
      id,
      name: (typeof s.name === 'string' && s.name.trim()) || url,
      url,
      enabled: s.enabled !== false,
      ...(s.builtin ? { builtin: true } : {})
    })
  }
  const finalSources = cleaned.length > 0 ? cleaned : getDefaultMarketSources()
  getStore().set(STORE_KEY, finalSources)
  sourceCache.clear()
  return finalSources
}

export function resetMarketSources(): PluginMarketSource[] {
  const defaults = getDefaultMarketSources()
  getStore().set(STORE_KEY, defaults)
  sourceCache.clear()
  return defaults
}

async function fetchJsonWithTimeout(url: string): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  timer.unref?.()

  try {
    // 优先使用 Electron net.fetch（自动继承系统/会话代理与 HTTPS_PROXY），不可用时回退到 Node global fetch
    const hasEnvProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    const doFetch = !hasEnvProxy && typeof net?.fetch === 'function' ? net.fetch.bind(net) : fetch
    const res = await doFetch(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'user-agent': 'mir-plugin-market'
      }
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim())
    }
    const contentType = res.headers.get('content-type') || ''
    const rawText = await res.text()
    try {
      return JSON.parse(rawText) as unknown
    } catch {
      const trimmed = rawText.trim().slice(0, 256).toLowerCase()
      const looksHtml = contentType.includes('text/html') || trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')
      const looksGitUrl = /\/[^/]+(\.git)?$/i.test(new URL(url).pathname) && !url.toLowerCase().endsWith('.json')
      if (looksHtml && looksGitUrl) {
        throw new Error('NON_JSON_HTML_GIT_CANDIDATE')
      }
      throw new Error(
        looksHtml
          ? `URL returned HTML instead of JSON (${url}). If this is a Git repository, add ".git" or "git+" prefix, or use "Install from Git HTTP URL".`
          : `Invalid JSON response from ${url}`
      )
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`Request timeout after ${REQUEST_TIMEOUT_MS / 1000}s`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function fetchFromGitSource(rawUrl: string): Promise<PluginMarketEntry[]> {
  const { repoUrl: gitUrl, inferredBranch } = normalizeGitRepoUrl(rawUrl)
  const tmpDir = join(app.getPath('temp'), `mir-market-git-${Date.now()}`)
  try {
    const cloneArgs = ['clone', '--depth', '1']
    if (inferredBranch) {
      cloneArgs.push('--branch', inferredBranch)
    }
    cloneArgs.push(gitUrl, tmpDir)
    try {
      await execAsync('git', cloneArgs, {
        timeout: 20_000,
        env: GIT_NON_INTERACTIVE_ENV
      })
    } catch (err: unknown) {
      throw new Error(formatGitInstallError(err, gitUrl, inferredBranch))
    }
    const candidates = ['market.json', 'plugins.json', join('.mir', 'market.json')]
    for (const rel of candidates) {
      const file = join(tmpDir, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
        return parseMarketPayload(parsed)
      }
    }
    throw new Error('Neither market.json nor plugins.json found in Git repository')
  } finally {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true })
  }
}

function fetchFromLocalPath(rawPath: string): PluginMarketEntry[] {
  const resolved = resolve(expandHomePath(rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath))
  if (!existsSync(resolved)) {
    throw new Error(`Local market path not found: ${resolved}`)
  }
  const st = statSync(resolved)
  if (st.isFile()) {
    const parsed = JSON.parse(readFileSync(resolved, 'utf-8')) as unknown
    return parseMarketPayload(parsed)
  }
  if (st.isDirectory()) {
    for (const name of ['market.json', 'plugins.json']) {
      const candidate = join(resolved, name)
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf-8')) as unknown
        return parseMarketPayload(parsed)
      }
    }
    throw new Error(`No market.json or plugins.json found in ${resolved}`)
  }
  throw new Error(`Unsupported local market path: ${resolved}`)
}

async function loadEntriesForSource(source: PluginMarketSource, forceRefresh: boolean): Promise<PluginMarketEntry[]> {
  const url = source.url.trim()

  if (!forceRefresh) {
    const cached = sourceCache.get(url)
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return cached.entries.map((e) => ({ ...e }))
    }
  }

  let entries: PluginMarketEntry[]
  const isExplicitGitSource =
    url.startsWith('git+') ||
    /^ssh:\/\//i.test(url) ||
    /^git:\/\//i.test(url) ||
    /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:.+/.test(url) ||
    /^https?:\/\/.+\.git(?:[?#].*)?$/i.test(url)
  if (isExplicitGitSource) {
    entries = await fetchFromGitSource(url)
  } else if (/^https?:\/\//i.test(url)) {
    try {
      const payload = await fetchJsonWithTimeout(url)
      entries = parseMarketPayload(payload)
    } catch (fetchErr: any) {
      if (fetchErr?.message === 'NON_JSON_HTML_GIT_CANDIDATE') {
        try {
          entries = await fetchFromGitSource(url)
        } catch (gitErr: any) {
          throw new Error(
            `URL returned HTML instead of market.json, and cloning as Git repo failed: ${gitErr?.message ? String(gitErr.message) : String(gitErr)}`
          )
        }
      } else {
        throw fetchErr
      }
    }
  } else {
    entries = fetchFromLocalPath(url)
  }
  sourceCache.set(url, { fetchedAt: Date.now(), entries })
  return entries.map((e) => ({ ...e }))
}

function notifyPluginsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('plugin:changed')
    }
  }
}

export async function listMarketPlugins(options?: {
  forceRefresh?: boolean
  query?: string
  tag?: string
}): Promise<PluginMarketListResult> {
  const forceRefresh = Boolean(options?.forceRefresh)
  const sources = getMarketSources().filter((s) => s.enabled)
  const installedList = discoverPlugins()
  const installedById = new Map(installedList.map((r) => [r.manifest.id, r]))

  const sourceResults: PluginMarketSourceResult[] = []
  const errors: Array<{ sourceId: string; sourceName: string; sourceUrl: string; error: string }> = []
  const merged = new Map<string, PluginMarketEntry>()

  for (const src of sources) {
    try {
      const entries = await loadEntriesForSource(src, forceRefresh)
      sourceResults.push({
        sourceId: src.id,
        sourceName: src.name,
        sourceUrl: src.url,
        ok: true,
        count: entries.length
      })
      for (const entry of entries) {
        if (merged.has(entry.id)) continue
        const local = installedById.get(entry.id)
        const installedVersion = local?.manifest.version
        const updateAvailable = local ? compareVersions(entry.version, installedVersion) > 0 : false
        merged.set(entry.id, {
          ...entry,
          sourceId: src.id,
          sourceName: src.name,
          installed: Boolean(local),
          ...(installedVersion ? { installedVersion } : {}),
          updateAvailable,
          ...(local ? { enabled: local.enabled } : {})
        })
      }
    } catch (err: any) {
      const errorMsg = err?.message ? String(err.message) : String(err)
      sourceResults.push({
        sourceId: src.id,
        sourceName: src.name,
        sourceUrl: src.url,
        ok: false,
        error: errorMsg,
        count: 0
      })
      errors.push({
        sourceId: src.id,
        sourceName: src.name,
        sourceUrl: src.url,
        error: errorMsg
      })
    }
  }

  // 合并内置精选市场主题（若远端市场源已包含同 id 条目，则以远端为准去重）
  for (const builtinEntry of getBuiltinMarketThemeEntries()) {
    if (merged.has(builtinEntry.id)) continue
    const local = installedById.get(builtinEntry.id)
    const installedVersion = local?.manifest.version
    const updateAvailable = local ? compareVersions(builtinEntry.version, installedVersion) > 0 : false
    merged.set(builtinEntry.id, {
      ...builtinEntry,
      installed: Boolean(local),
      ...(installedVersion ? { installedVersion } : {}),
      updateAvailable,
      ...(local ? { enabled: local.enabled } : {})
    })
  }

  let entries = Array.from(merged.values())

  const query = options?.query?.trim().toLowerCase()
  if (query) {
    entries = entries.filter((e) => {
      const hay = `${e.id} ${e.name} ${e.description ?? ''} ${e.author ?? ''} ${(e.tags ?? []).join(' ')}`.toLowerCase()
      return hay.includes(query)
    })
  }

  const tag = options?.tag?.trim().toLowerCase()
  if (tag) {
    entries = entries.filter((e) =>
      (e.tags ?? []).some((t) => t.toLowerCase() === tag) ||
      (e.capabilities ?? []).some((c) => c.toLowerCase() === tag)
    )
  }

  return {
    entries,
    sources: sourceResults,
    ...(errors.length > 0 ? { errors } : {}),
    fetchedAt: Date.now()
  }
}

export async function installFromMarket(pluginIdOrEntry: string | PluginMarketEntry): Promise<PluginInstallResult> {
  let entry: PluginMarketEntry | undefined
  if (typeof pluginIdOrEntry === 'string') {
    const id = pluginIdOrEntry.trim()
    if (!id) return { success: false, error: 'Missing pluginId' }
    const market = await listMarketPlugins({ forceRefresh: false })
    entry = market.entries.find((e) => e.id === id)
    if (!entry) {
      return { success: false, error: `Plugin "${id}" not found in enabled market sources` }
    }
  } else {
    entry = pluginIdOrEntry
  }

  const sourceMeta = {
    sourceId: entry.sourceId,
    marketUrl: entry.sourceName
  }

  let result: PluginInstallResult
  const builtinKey = entry.builtinThemeId ?? (hasBuiltinMarketTheme(entry.id) ? entry.id : undefined)
  if (builtinKey && !entry.gitUrl && !entry.dirPath) {
    const tmpDir = materializeBuiltinThemeToTempDir(builtinKey)
    if (!tmpDir) {
      return { success: false, error: `Builtin theme "${builtinKey}" not found` }
    }
    try {
      result = await installPluginFromDir(tmpDir, sourceMeta)
    } finally {
      if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true })
    }
  } else if (entry.dirPath) {
    const resolvedDir = resolve(expandHomePath(entry.dirPath))
    result = await installPluginFromDir(resolvedDir, sourceMeta)
  } else if (entry.gitUrl) {
    result = await installPluginFromGit(entry.gitUrl, entry.subPath ?? '', entry.branch, sourceMeta)
  } else {
    return { success: false, error: `Market entry "${entry.id}" has neither gitUrl nor dirPath` }
  }

  if (result.success) {
    syncPluginMcpConfig()
  }
  return result
}
