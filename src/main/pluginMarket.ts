/**
 * MIR 插件市场（Plugin Market）：
 *
 * 1. 市场源管理：内置官方默认市场源（远程 GitHub 索引 + 开箱即用的内置兜底清单），
 *    同时支持用户自定义添加/编辑/启停/删除/恢复默认市场源，持久化到 electron-store。
 * 2. 索引拉取与解析：
 *    - `builtin://default`：直接返回内置精选插件清单
 *    - HTTP/HTTPS JSON：支持 Node fetch / Electron net.fetch，自动尊重 HTTPS_PROXY / HTTP_PROXY
 *      及全局代理配置，并带有内置官方源失败时的离线兜底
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
  PluginMarketEntry,
  PluginMarketListResult,
  PluginMarketSource,
  PluginMarketSourceResult
} from '../shared/plugins'
import {
  discoverPlugins,
  installPluginFromDir,
  installPluginFromGit,
  syncPluginMcpConfig
} from './plugins'
import { getStore } from './store'

const execAsync = promisify(execFile)

export const DEFAULT_MARKET_URL = 'https://raw.githubusercontent.com/lihaiyang/mir-plugins/main/market.json'
export const BUILTIN_MARKET_URL = 'builtin://default'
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
  'mainProcess'
])

/**
 * 内置默认官方插件清单（作为 `builtin://default` 或官方默认源不可达时的离线兜底）。
 */
export const BUILTIN_MARKET_ENTRIES: PluginMarketEntry[] = [
  {
    id: 'mir-mail',
    name: 'Mail',
    version: '0.1.0',
    description:
      '多邮箱收发与 AI 邮件助手插件：支持 QQ/163/Gmail/自定义 IMAP+SMTP、三栏邮件工作台、HTML 安全渲染、附件查看与内置 MCP Server。',
    author: 'MIR Community',
    homepage: 'https://github.com/lihaiyang/mir-mail',
    gitUrl: 'https://github.com/lihaiyang/mir-mail.git',
    tags: ['email', 'productivity', 'mcp', 'ai'],
    capabilities: ['mcpServers', 'skills', 'rules', 'globalPanel', 'mainProcess'],
    engines: { mir: '>=0.3.33' }
  },
  {
    id: 'my-plugin',
    name: 'Cloud Dev',
    version: '0.1.0',
    description:
      '示例 Remote Workspace 与 Remote Workspace (MLP) 统一远程开发插件（公司内网专用）：双 SSO 登录、Slack 2FA 认证、SSH/Bastion 连接、端口转发、交互式 SSH 终端、远程文件浏览器、rsync 同步与内置 MCP Server。',
    author: 'MIR Community',
    homepage: 'https://github.com/example/my-plugin',
    gitUrl: 'https://github.com/example/my-plugin.git',
    intranetOnly: true,
    tags: ['intranet', 'remote-dev', 'ssh', 'cloud-ide', 'mcp'],
    capabilities: ['mcpServers', 'skills', 'rules', 'globalPanel', 'mainProcess'],
    engines: { mir: '>=0.3.33' }
  },
  {
    id: 'com.mir.agent-manager',
    name: 'Agent Manager',
    version: '0.1.0',
    description:
      '统一管理 opencode 与 pi 等编码智能体的配置、Skill 技能包、Provider 与历史会话。',
    author: 'MIR',
    homepage: 'https://github.com/lihaiyang/mir/tree/main/plugins-src/com.mir.agent-manager',
    gitUrl: 'https://github.com/lihaiyang/mir.git',
    subPath: 'plugins-src/com.mir.agent-manager',
    tags: ['agent', 'skills', 'official'],
    capabilities: ['globalPanel', 'mainProcess'],
    engines: { mir: '>=0.2.2' }
  }
]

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

function normalizeMarketEntry(raw: unknown): PluginMarketEntry | null {
  if (!isRecord(raw)) return null
  const id = str(raw.id)
  if (!id) return null

  const name = str(raw.name) ?? id
  const version = str(raw.version) ?? '0.0.0'
  const gitUrl = str(raw.gitUrl) ?? str(raw.repo) ?? str(raw.repository)
  const dirPath = str(raw.dirPath) ?? str(raw.localPath) ?? str(raw.path)
  if (!gitUrl && !dirPath) return null

  const entry: PluginMarketEntry = {
    id,
    name,
    version,
    ...(str(raw.description) ? { description: str(raw.description) } : {}),
    ...(str(raw.author) ? { author: str(raw.author) } : {}),
    ...(str(raw.homepage) ? { homepage: str(raw.homepage) } : {}),
    ...(strArray(raw.tags) ? { tags: strArray(raw.tags) } : {}),
    ...(parseCapabilities(raw.capabilities) ? { capabilities: parseCapabilities(raw.capabilities) } : {}),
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
  for (const item of raw) {
    if (!isRecord(item)) continue
    const url = str(item.url)
    if (!url) continue
    const id = str(item.id) ?? `source-${normalized.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    normalized.push({
      id,
      name: str(item.name) ?? url,
      url,
      enabled: item.enabled !== false,
      ...(item.builtin === true ? { builtin: true } : {})
    })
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
  const gitUrl = rawUrl.startsWith('git+') ? rawUrl.slice(4) : rawUrl
  const tmpDir = join(app.getPath('temp'), `mir-market-git-${Date.now()}`)
  try {
    await execAsync('git', ['clone', '--depth', '1', gitUrl, tmpDir], { timeout: 20_000 })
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

async function loadEntriesForSource(source: PluginMarketSource, forceRefresh: boolean): Promise<{
  entries: PluginMarketEntry[]
  usedFallback?: boolean
  error?: string
}> {
  const url = source.url.trim()
  if (url === BUILTIN_MARKET_URL) {
    return { entries: BUILTIN_MARKET_ENTRIES.map((e) => ({ ...e })) }
  }

  if (!forceRefresh) {
    const cached = sourceCache.get(url)
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { entries: cached.entries.map((e) => ({ ...e })) }
    }
  }

  try {
    let entries: PluginMarketEntry[]
    if (url.startsWith('git+') || (/^https?:\/\/.+\.git$/i.test(url))) {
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
    return { entries: entries.map((e) => ({ ...e })) }
  } catch (err: any) {
    const msg = err?.message ? String(err.message) : String(err)
    // 如果是内置官方默认源失败，优先使用上次缓存，其次降级到内置精选兜底清单
    if (source.builtin || url === DEFAULT_MARKET_URL) {
      const stale = sourceCache.get(url)
      if (stale) {
        return {
          entries: stale.entries.map((e) => ({ ...e })),
          usedFallback: true,
          error: msg
        }
      }
      return {
        entries: BUILTIN_MARKET_ENTRIES.map((e) => ({ ...e })),
        usedFallback: true,
        error: msg
      }
    }
    throw new Error(msg)
  }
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
  const merged = new Map<string, PluginMarketEntry>()

  for (const src of sources) {
    try {
      const { entries, usedFallback, error } = await loadEntriesForSource(src, forceRefresh)
      sourceResults.push({
        sourceId: src.id,
        sourceName: src.name,
        sourceUrl: src.url,
        ok: !error,
        ...(usedFallback ? { usedFallback: true } : {}),
        ...(error ? { error } : {}),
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
      sourceResults.push({
        sourceId: src.id,
        sourceName: src.name,
        sourceUrl: src.url,
        ok: false,
        error: err?.message ? String(err.message) : String(err),
        count: 0
      })
    }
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
      entry = BUILTIN_MARKET_ENTRIES.find((e) => e.id === id)
    }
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
  if (entry.dirPath) {
    const resolvedDir = resolve(expandHomePath(entry.dirPath))
    result = await installPluginFromDir(resolvedDir, sourceMeta)
  } else if (entry.gitUrl) {
    result = await installPluginFromGit(entry.gitUrl, entry.subPath ?? '', entry.branch, sourceMeta)
  } else {
    return { success: false, error: `Market entry "${entry.id}" has neither gitUrl nor dirPath` }
  }

  if (result.success) {
    syncPluginMcpConfig()
    notifyPluginsChanged()
  }
  return result
}
