import { app, ipcMain, BrowserWindow, protocol, shell, dialog } from 'electron'
import { join, resolve, isAbsolute, dirname, delimiter } from 'path'
import { pathToFileURL } from 'url'
import { createRequire } from 'module'
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, cpSync, rmSync, writeFileSync, renameSync } from 'fs'
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { promisify } from 'util'
import { getStore } from './store'
import { getShellPath, buildAugmentedPathEnv, resolveExecutable } from '../shared/commandPath'
import { dispatchAssistantTask, ingestExternalEvent } from './assistant/taskCoordinator'
import { evalTargetJs, listBrowserTargets } from './assistant/browserInspector'
import { BUILTIN_HARNESS_AGENT_ID } from '../shared/acp'
import type { AcpMcpServerConfig } from '../shared/acp'
import type {
  LoadedPluginTheme,
  LoadedPluginThemeMonaco,
  MiraiIngressResult,
  PluginAssistantEmitEventInput,
  PluginAssistantNotifyOptions,
  PluginChangedPayload,
  PluginInstallSourceInfo,
  PluginManifest,
  PluginMcpServerDeclaration,
  PluginReloadResult,
  PluginThemePreview,
  PluginVersionEntry
} from '../shared/plugins'

export type { PluginManifest, PluginMcpServerDeclaration }

const execAsync = promisify(execFile)
const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const NPM_INSTALL_TIMEOUT_MS = 180_000
const NPM_BUILD_TIMEOUT_MS = 180_000

interface PluginRecord {
  manifest: PluginManifest
  dir: string
  enabled: boolean
}

export interface PluginAuthWindowOptions {
  url: string
  title?: string
  width?: number
  height?: number
  partition?: string
  /** URL pattern or substring; when matched during navigation/redirect, resolves with the full URL and closes the window. */
  redirectMatch?: string | RegExp
  /** Optional custom matcher; return true (or a string result) to finish login and close the window. */
  onNavigate?: (url: string) => boolean | string | void
}

export interface PluginBackgroundDispatchParams {
  goal: string
  prompt: string
  acceptance?: string
  cwd?: string
  agentId?: string
  note?: string
}

export interface PluginBackgroundDispatchResult {
  ok: boolean
  taskId?: string
  sessionId?: string
  error?: string
}

export interface MainPluginContext {
  ipc: {
    registerHandler: (channel: string, fn: (...args: any[]) => any) => void
    registerOn: (channel: string, fn: (...args: any[]) => void) => void
    send: (channel: string, ...args: unknown[]) => void
  }
  store: {
    get: (key: string) => unknown
    set: (key: string, value: unknown) => void
    delete: (key: string) => void
  }
  paths: {
    userData: string
    home: string
    pluginsDir: string
    pluginDir: string
  }
  shell: {
    openExternal: (url: string) => Promise<void>
    openPath: (target: string) => Promise<string>
    showItemInFolder: (target: string) => void
  }
  dialog: {
    showOpenDialog: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>
    showSaveDialog: (options: Electron.SaveDialogOptions) => Promise<Electron.SaveDialogReturnValue>
    showMessageBox: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>
  }
  authWindow: {
    open: (options: PluginAuthWindowOptions) => Promise<{ url: string | null; cancelled: boolean }>
  }
  assistant: {
    dispatchBackground: (params: PluginBackgroundDispatchParams) => Promise<PluginBackgroundDispatchResult>
    emitEvent: (event: PluginAssistantEmitEventInput) => Promise<MiraiIngressResult>
    notify: (text: string, opts?: PluginAssistantNotifyOptions) => Promise<MiraiIngressResult>
  }
  /**
   * 受控网页桥接 API：仅允许枚举并操作**归属 Mirai 的** `<webview>` 标签页
   * （`origin='assistant'`），绝不触碰主窗口 renderer，也不触碰用户自己的标签。
   *
   * 硬隔离：默认只列 / 只允许操作 Mirai 经 `mir_open_web` 自己打开的标签；
   * 仅当调用方（= 用户明确要求）传 `includeForeign: true` 时才把用户自己的标签与
   * 外部 webview 纳入范围（`origin` 字段标明来源）。
   */
  browser: {
    listTargets: (opts?: { includeForeign?: boolean }) => Promise<
      Array<{
        targetId: number
        no: number | null
        tabId?: string
        /** 恒为 'webview'：后台静默窗口池已下线，只剩工作区里的 `<webview>` 标签页。 */
        kind: 'webview'
        /** 归属：assistant（Mirai 自建）/ user（用户自建）/ foreign（未登记的外部 webview） */
        origin: 'assistant' | 'user' | 'foreign'
        /** 是否属于 Mirai 自己打开的标签（= origin === 'assistant'） */
        assistantOwned: boolean
        url: string
        title: string
      }>
    >
    evalTarget: (targetId: number, code: string, opts?: { includeForeign?: boolean }) => Promise<unknown>
  }
  notify: (text: string, type?: 'info' | 'success' | 'error') => void
  onDispose: (fn: () => void | Promise<void>) => void
  require: NodeRequire
  app: Electron.App
  getWindow: () => BrowserWindow | null
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
  }
  /** 插件 id（新增字段，老插件零改动） */
  pluginId: string
  /** 插件版本（来自 plugin.json，可能为空串） */
  version: string
  /** ctx 是否已被 teardown 销毁；销毁后 ipc 注册抛错、notify no-op、assistant/browser 失败返回 */
  isDisposed: () => boolean
  /** teardown 时 abort，可传给 fetch / addEventListener 自动解绑 */
  signal: AbortSignal
  /** 自动登记的定时器：teardown 时统一清理 */
  timers: {
    setTimeout: (fn: () => void, ms?: number) => NodeJS.Timeout
    clearTimeout: (h: NodeJS.Timeout) => void
    setInterval: (fn: () => void, ms?: number) => NodeJS.Timeout
    clearInterval: (h: NodeJS.Timeout) => void
  }
}

export type MainPluginModuleExports = {
  activate?: (ctx: MainPluginContext) => unknown
  deactivate?: (ctx: MainPluginContext) => unknown
}

interface LoadedPluginRecord {
  deactivate?: () => void | Promise<void>
  disposables: Array<() => void | Promise<void>>
  channels: string[]
  /** 模块 namespace 的 activate/deactivate 导出（回滚时用同一份内存模块重新激活） */
  moduleExports?: MainPluginModuleExports
  manifest: PluginManifest
  dir: string
  version: string
  /** 本次加载使用的 query-bust URL（诊断用） */
  importUrl: string
  /** 该插件累计热重载次数（用于泄漏提示） */
  reloadCount: number
  ctx?: MainPluginContext
  timerHandles?: Set<NodeJS.Timeout>
  abortController?: AbortController
  markDisposed?: () => void
}

const loadedPlugins: Map<string, LoadedPluginRecord> = new Map()

/** query-bust 自增序号：即使版本号不变，每次 reload 也一定得到新的模块 URL */
let pluginReloadSeq = 0
/** 单插件热重载次数超过该值时给出「建议重启释放旧模块」告警 */
const PLUGIN_RELOAD_WARN_THRESHOLD = 20

// Shared module key lists, populated by the renderer via IPC before any plugin loads.
// The renderer owns the actual Vue/Pinia/vue-i18n instances (globalThis.__MIR_SHARED__);
// the main process only needs the export names to generate ESM re-export shims.
const sharedModuleKeys: Map<string, string[]> = new Map()

export function setSharedModuleKeys(moduleName: string, keys: string[]): void {
  sharedModuleKeys.set(moduleName, keys)
}

export function getPluginsDir(): string {
  return join(app.getPath('userData'), 'plugins')
}

/** Where a plugin came from, recorded at install time for display/debugging. */
type PluginInstallSource = PluginInstallSourceInfo

interface PluginStateRecord {
  enabled?: boolean
  version?: string
  installedAt?: string
  source?: PluginInstallSource
}

const MAX_PLUGIN_VERSIONS = 10
const VERSION_META_FILE = '.mir-version.json'

function getPluginVersionsRoot(pluginId: string): string {
  return join(getPluginsDir(), '.versions', pluginId)
}

function readStoreSafe(): Record<string, PluginStateRecord> {
  return (getStore().get('plugins') as Record<string, PluginStateRecord>) ?? {}
}

function readPluginState(): Record<string, PluginStateRecord> {
  return readStoreSafe()
}

/**
 * 插件状态（store `plugins` 键）读-改-写的互斥锁。
 *
 * 安装链路（installPluginFromDir / installPluginFromGit 等）里“读状态 → 改 → 写回 + 同步 MCP 配置”
 * 都是全量读-改-写，并发时后写会覆盖先写（丢插件状态条目）。这里用一条 Promise 链把**只包含这几行
 * 同步代码**的临界区串行化。
 *
 * 注意：绝对不要把 npm install / build / cpSync 等耗时 I/O 包进这把锁，否则并行安装会被迫串行化。
 */
let pluginStateLock: Promise<unknown> = Promise.resolve()

export function withPluginStateLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = pluginStateLock.then(fn, fn)
  pluginStateLock = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * 同一 plugin id 的并发安装保护：两个安装同时写 `<userData>/plugins/<id>` 会互相覆盖目标目录。
 * 前端安装队列已保证单入口串行，这里是跨入口（IPC / 助手 bridge / 市场）的兵底。
 */
const installingPluginIds = new Set<string>()

/**
 * per-plugin 在途操作锁：install / uninstall / enable / disable / reload / switch-version
 * 共用同一把锁，同一插件同时只允许一个操作；进行中再次触发返回 busy。
 */
const pluginOps = new Map<string, string>()

function pluginBusyReason(pluginId: string): string | null {
  return pluginOps.get(pluginId) ?? null
}

function beginPluginOp(pluginId: string, op: string): boolean {
  if (pluginOps.has(pluginId)) return false
  pluginOps.set(pluginId, op)
  return true
}

function endPluginOp(pluginId: string, op?: string): void {
  if (op && pluginOps.get(pluginId) !== op) return
  pluginOps.delete(pluginId)
}

function pluginBusyError(pluginId: string): string {
  const busy = pluginBusyReason(pluginId)
  return busy
    ? `Plugin "${pluginId}" is busy (${busy})`
    : `Plugin "${pluginId}" is busy`
}

function beginPluginInstall(pluginId: string): boolean {
  if (installingPluginIds.has(pluginId)) return false
  if (!beginPluginOp(pluginId, 'install')) return false
  installingPluginIds.add(pluginId)
  return true
}

function endPluginInstall(pluginId: string): void {
  installingPluginIds.delete(pluginId)
  endPluginOp(pluginId, 'install')
}

export function discoverPlugins(): PluginRecord[] {
  const dir = getPluginsDir()
  if (!existsSync(dir)) return []
  const state = readPluginState()
  const records: PluginRecord[] = []

  for (const entry of readdirSync(dir)) {
    // Skip hidden internal directories such as `.versions`
    if (entry.startsWith('.')) continue
    const pluginDir = join(dir, entry)
    if (!statSync(pluginDir).isDirectory()) continue
    const manifestPath = join(pluginDir, 'plugin.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
      const pluginState = state[manifest.id]
      records.push({
        manifest,
        dir: pluginDir,
        enabled: pluginState?.enabled !== false
      })
    } catch (e) {
      console.error(`[plugins] Failed to parse manifest for ${entry}:`, e)
    }
  }
  return records
}

export function notifyPluginsChanged(payload?: PluginChangedPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('plugin:changed', payload)
    }
  }
}

function sanitizeVersionSegment(v: string): string {
  const clean = v.trim().replace(/[^a-zA-Z0-9._-]/g, '-')
  return clean || '0.0.0'
}

function prunePluginVersions(pluginId: string): void {
  const versions = listPluginVersions(pluginId)
  if (versions.length <= MAX_PLUGIN_VERSIONS) return
  const root = getPluginVersionsRoot(pluginId)
  for (const old of versions.slice(MAX_PLUGIN_VERSIONS)) {
    try {
      rmSync(join(root, old.versionKey), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/**
 * 将当前正在使用的插件目录归档到 `plugins/.versions/<pluginId>/<version>-<timestamp>`。
 */
function archiveCurrentPluginVersion(pluginId: string, activeDir: string, reason = 'upgrade'): PluginVersionEntry | null {
  if (!existsSync(activeDir)) return null
  const manifestPath = join(activeDir, 'plugin.json')
  if (!existsSync(manifestPath)) return null

  let manifest: PluginManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
  } catch {
    return null
  }

  const state = readPluginState()[pluginId]
  const version = manifest.version || state?.version || '0.0.0'
  const stamp = Date.now()
  const baseKey = `${sanitizeVersionSegment(version)}-${stamp}`
  const versionsRoot = getPluginVersionsRoot(pluginId)
  mkdirSync(versionsRoot, { recursive: true })

  let versionKey = baseKey
  let idx = 1
  while (existsSync(join(versionsRoot, versionKey))) {
    versionKey = `${baseKey}-${idx++}`
  }

  const archiveDir = join(versionsRoot, versionKey)
  try {
    renameSync(activeDir, archiveDir)
  } catch {
    cpSync(activeDir, archiveDir, { recursive: true })
    rmSync(activeDir, { recursive: true, force: true })
  }

  const meta: PluginVersionEntry = {
    versionKey,
    pluginId,
    version,
    ...(manifest.name ? { name: manifest.name } : {}),
    archivedAt: new Date().toISOString(),
    reason,
    ...(state?.source ? { source: state.source } : {})
  }
  try {
    writeFileSync(join(archiveDir, VERSION_META_FILE), JSON.stringify(meta, null, 2), 'utf-8')
  } catch {
    /* ignore */
  }
  prunePluginVersions(pluginId)
  return meta
}

export function listPluginVersions(pluginId: string): PluginVersionEntry[] {
  const root = getPluginVersionsRoot(pluginId)
  if (!existsSync(root)) return []
  const out: PluginVersionEntry[] = []
  for (const entry of readdirSync(root)) {
    if (entry.startsWith('.')) continue
    const dir = join(root, entry)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const metaFile = join(dir, VERSION_META_FILE)
    let meta: PluginVersionEntry | null = null
    if (existsSync(metaFile)) {
      try {
        meta = JSON.parse(readFileSync(metaFile, 'utf-8')) as PluginVersionEntry
      } catch {
        meta = null
      }
    }
    if (!meta) {
      const manifestPath = join(dir, 'plugin.json')
      if (!existsSync(manifestPath)) continue
      try {
        const m = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
        const st = statSync(dir)
        meta = {
          versionKey: entry,
          pluginId,
          version: m.version || '0.0.0',
          ...(m.name ? { name: m.name } : {}),
          archivedAt: st.mtime.toISOString()
        }
      } catch {
        continue
      }
    } else {
      meta = { ...meta, versionKey: entry, pluginId }
    }
    out.push(meta)
  }
  out.sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt))
  return out
}

export async function switchPluginVersion(
  pluginId: string,
  versionKey: string
): Promise<{ success: boolean; error?: string; pluginId?: string; version?: string }> {
  if (!pluginId || !versionKey || versionKey.includes('/') || versionKey.includes('\\') || versionKey.includes('..')) {
    return { success: false, error: 'Invalid pluginId or versionKey' }
  }
  const versionsRoot = getPluginVersionsRoot(pluginId)
  const targetVersionDir = join(versionsRoot, versionKey)
  if (!existsSync(targetVersionDir)) {
    return { success: false, error: `Archived version "${versionKey}" not found` }
  }

  const manifestPath = join(targetVersionDir, 'plugin.json')
  if (!existsSync(manifestPath)) {
    return { success: false, error: 'Archived version is missing plugin.json' }
  }
  if (!beginPluginOp(pluginId, 'switch-version')) {
    return { success: false, error: pluginBusyError(pluginId) }
  }

  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
    const metaFile = join(targetVersionDir, VERSION_META_FILE)
    let archivedMeta: PluginVersionEntry | null = null
    if (existsSync(metaFile)) {
      try {
        archivedMeta = JSON.parse(readFileSync(metaFile, 'utf-8')) as PluginVersionEntry
      } catch {
        archivedMeta = null
      }
    }

    const activeDir = join(getPluginsDir(), pluginId)
    await teardownPlugin(pluginId)
    if (existsSync(activeDir)) {
      archiveCurrentPluginVersion(pluginId, activeDir, 'before-switch')
    }

    mkdirSync(getPluginsDir(), { recursive: true })
    cpSync(targetVersionDir, activeDir, { recursive: true })
    // 清理激活目录内的版本元数据文件，并从归档列表移除本次已切回的快照（避免重复）
    const activeMetaFile = join(activeDir, VERSION_META_FILE)
    if (existsSync(activeMetaFile)) {
      rmSync(activeMetaFile, { force: true })
    }
    rmSync(targetVersionDir, { recursive: true, force: true })

    // 确保依赖与构建产物存在
    await prepareInstalledPlugin(activeDir, manifest)

    await withPluginStateLock(() => {
      const state = readPluginState()
      if (!state[pluginId]) state[pluginId] = {}
      state[pluginId].enabled = true
      state[pluginId].installedAt = new Date().toISOString()
      state[pluginId].version = manifest.version
      if (archivedMeta?.source) {
        state[pluginId].source = archivedMeta.source
      }
      getStore().set('plugins', state)
      syncPluginMcpConfig()
    })

    const installedRecord = discoverPlugins().find((r) => r.manifest.id === pluginId)
    if (installedRecord) {
      try {
        await activatePluginMain(installedRecord)
      } catch (e) {
        console.error(`[plugins] Failed to activate ${pluginId} after switching version:`, e)
      }
    }

    notifyPluginsChanged({ action: 'switch-version', pluginId })
    return { success: true, pluginId, version: manifest.version }
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  } finally {
    endPluginOp(pluginId, 'switch-version')
  }
}

export function deletePluginVersion(pluginId: string, versionKey: string): { success: boolean; error?: string } {
  if (!pluginId || !versionKey || versionKey.includes('/') || versionKey.includes('\\') || versionKey.includes('..')) {
    return { success: false, error: 'Invalid pluginId or versionKey' }
  }
  const targetDir = join(getPluginVersionsRoot(pluginId), versionKey)
  if (!existsSync(targetDir)) {
    return { success: false, error: 'Archived version not found' }
  }
  try {
    rmSync(targetDir, { recursive: true, force: true })
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  }
}

function resolvePluginEntryVars(value: string, pluginDir: string, pluginDataDir: string): string {
  return value
    .replace(/\$\{pluginDir\}/g, pluginDir)
    .replace(/\$\{PLUGIN_ROOT\}/g, pluginDir)
    .replace(/\$\{pluginDataDir\}/g, pluginDataDir)
    .replace(/\$\{PLUGIN_DATA\}/g, pluginDataDir)
}

function pluginDataDirFor(pluginId: string): string {
  return join(app.getPath('userData'), 'plugin-data', pluginId)
}

function getMainWindowOrFirst(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null
}

function openPluginAuthWindow(options: PluginAuthWindowOptions): Promise<{ url: string | null; cancelled: boolean }> {
  return new Promise((resolvePromise) => {
    let settled = false
    const parent = getMainWindowOrFirst() ?? undefined
    const win = new BrowserWindow({
      width: options.width ?? 520,
      height: options.height ?? 700,
      title: options.title ?? 'Sign In',
      parent,
      modal: false,
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        ...(options.partition ? { partition: options.partition } : {})
      }
    })

    const finish = (url: string | null, cancelled: boolean) => {
      if (settled) return
      settled = true
      if (!win.isDestroyed()) win.close()
      resolvePromise({ url, cancelled })
    }

    const checkUrl = (targetUrl: string): boolean => {
      if (!targetUrl) return false
      if (options.onNavigate) {
        try {
          const res = options.onNavigate(targetUrl)
          if (typeof res === 'string' && res) {
            finish(res, false)
            return true
          }
          if (res === true) {
            finish(targetUrl, false)
            return true
          }
        } catch {
          // ignore matcher errors
        }
      }
      if (options.redirectMatch instanceof RegExp) {
        if (options.redirectMatch.test(targetUrl)) {
          finish(targetUrl, false)
          return true
        }
      } else if (typeof options.redirectMatch === 'string' && options.redirectMatch.length > 0) {
        if (targetUrl.includes(options.redirectMatch)) {
          finish(targetUrl, false)
          return true
        }
      }
      return false
    }

    win.webContents.on('will-redirect', (event, url) => {
      if (checkUrl(url)) event.preventDefault()
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (checkUrl(url)) event.preventDefault()
    })
    win.webContents.on('did-navigate', (_event, url) => {
      checkUrl(url)
    })
    win.webContents.on('did-redirect-navigation', (_event, url) => {
      checkUrl(url)
    })
    win.on('closed', () => {
      if (!settled) {
        settled = true
        resolvePromise({ url: null, cancelled: true })
      }
    })

    void win.loadURL(options.url).catch(() => {
      finish(null, true)
    })
  })
}

function getDefaultAssistantWorkspace(): string {
  const dir = join(app.getPath('home'), '.mir', 'assistant-workspace')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

/**
 * 插件派发后台任务用的 Agent：固定内置引擎（MIR Harness）。
 * 主会话与任务派发固定使用内置引擎，不可更改（不再读 remote.config.defaultAgentId）。
 */
function getDefaultAssistantAgentId(): string {
  return BUILTIN_HARNESS_AGENT_ID
}

function broadcastPluginToast(text: string, type: 'info' | 'success' | 'error' = 'info'): void {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) return
  const level = type === 'success' || type === 'error' ? type : 'info'
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('assistant:toast', { text: clean, level })
    }
  }
}

export function createMainContext(
  pluginId: string,
  pluginDir: string,
  options?: { version?: string }
): {
  ctx: MainPluginContext
  channels: string[]
  disposables: Array<() => void | Promise<void>>
  timerHandles: Set<NodeJS.Timeout>
  abortController: AbortController
  markDisposed: () => void
} {
  const store = getStore()
  const log = (...args: unknown[]) => console.log(`[plugin:${pluginId}]`, ...args)
  const channels: string[] = []
  const disposables: Array<() => void | Promise<void>> = []
  const timerHandles = new Set<NodeJS.Timeout>()
  const abortController = new AbortController()
  let disposed = false
  const markDisposed = () => {
    disposed = true
  }
  const assertNotDisposed = (action: string) => {
    if (disposed) throw new Error(`[plugin:${pluginId}] ctx is disposed; cannot ${action}`)
  }
  const pluginRequire = createRequire(join(pluginDir, 'package.json'))
  return {
    ctx: {
      pluginId,
      version: options?.version ?? '',
      isDisposed: () => disposed,
      signal: abortController.signal,
      timers: {
        setTimeout(fn: () => void, ms?: number) {
          if (disposed) return undefined as unknown as NodeJS.Timeout
          const handle = setTimeout(() => {
            timerHandles.delete(handle)
            try {
              fn()
            } catch (e) {
              console.error(`[plugin:${pluginId}] timer callback threw:`, e)
            }
          }, ms)
          timerHandles.add(handle)
          return handle
        },
        clearTimeout(handle: NodeJS.Timeout) {
          if (!handle) return
          timerHandles.delete(handle)
          clearTimeout(handle)
        },
        setInterval(fn: () => void, ms?: number) {
          if (disposed) return undefined as unknown as NodeJS.Timeout
          const handle = setInterval(() => {
            try {
              fn()
            } catch (e) {
              console.error(`[plugin:${pluginId}] timer callback threw:`, e)
            }
          }, ms)
          timerHandles.add(handle)
          return handle
        },
        clearInterval(handle: NodeJS.Timeout) {
          if (!handle) return
          timerHandles.delete(handle)
          clearInterval(handle)
        }
      },
      ipc: {
        registerHandler(channel: string, fn: (...args: any[]) => any) {
          assertNotDisposed('registerHandler')
          const full = `plugin:${pluginId}:${channel}`
          ipcMain.handle(full, (_e, ...args) => fn(...args))
          channels.push(full)
        },
        registerOn(channel: string, fn: (...args: any[]) => void) {
          assertNotDisposed('registerOn')
          const full = `plugin:${pluginId}:${channel}`
          ipcMain.on(full, (_e, ...args) => fn(...args))
          channels.push(full)
        },
        send(channel: string, ...args: unknown[]) {
          if (disposed) return
          const full = `plugin:${pluginId}:${channel}`
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send(full, ...args)
            }
          }
        }
      },
      store: {
        get(key: string) { return store.get(`plugin:${pluginId}:${key}`) },
        set(key: string, value: unknown) { store.set(`plugin:${pluginId}:${key}`, value) },
        delete(key: string) { store.delete(`plugin:${pluginId}:${key}`) }
      },
      paths: {
        userData: app.getPath('userData'),
        home: app.getPath('home'),
        pluginsDir: getPluginsDir(),
        pluginDir
      },
      shell: {
        openExternal: (url: string) => shell.openExternal(url),
        openPath: (target: string) => shell.openPath(target),
        showItemInFolder: (target: string) => shell.showItemInFolder(target)
      },
      dialog: {
        showOpenDialog: (options: Electron.OpenDialogOptions) => {
          const win = getMainWindowOrFirst()
          return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
        },
        showSaveDialog: (options: Electron.SaveDialogOptions) => {
          const win = getMainWindowOrFirst()
          return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
        },
        showMessageBox: (options: Electron.MessageBoxOptions) => {
          const win = getMainWindowOrFirst()
          return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
        }
      },
      authWindow: {
        open: openPluginAuthWindow
      },
      assistant: {
        async dispatchBackground(params: PluginBackgroundDispatchParams): Promise<PluginBackgroundDispatchResult> {
          if (disposed) {
            return { ok: false, error: 'plugin disposed' }
          }
          try {
            const goal = typeof params?.goal === 'string' ? params.goal.trim() : ''
            const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
            if (!goal) {
              return { ok: false, error: 'goal 不能为空' }
            }
            if (!prompt) {
              return { ok: false, error: 'prompt 不能为空' }
            }
            const cwd = params.cwd?.trim() || getDefaultAssistantWorkspace()
            const agentId = params.agentId?.trim() || getDefaultAssistantAgentId()
            const res = await dispatchAssistantTask({
              goal,
              prompt,
              acceptance: params.acceptance?.trim() || undefined,
              cwd,
              agentId,
              note: params.note?.trim() || `[插件 ${pluginId}] 已派发后台任务：${goal}`
            })
            if (!res.ok) {
              return {
                ok: false,
                taskId: res.task?.taskId,
                sessionId: res.sessionId,
                error: res.message
              }
            }
            return {
              ok: true,
              taskId: res.task?.taskId,
              sessionId: res.sessionId
            }
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            }
          }
        },
        async emitEvent(event: PluginAssistantEmitEventInput): Promise<MiraiIngressResult> {
          if (disposed) {
            return { ok: false, accepted: false, decision: 'invalid', error: 'plugin disposed' }
          }
          try {
            return await ingestExternalEvent({
              ...(event && typeof event === 'object' ? event : {}),
              source: `plugin:${pluginId}`,
              sourceType: 'plugin'
            })
          } catch (err) {
            return {
              ok: false,
              accepted: false,
              decision: 'invalid',
              error: err instanceof Error ? err.message : String(err)
            }
          }
        },
        async notify(text: string, opts?: PluginAssistantNotifyOptions): Promise<MiraiIngressResult> {
          if (disposed) {
            return { ok: false, accepted: false, decision: 'invalid', error: 'plugin disposed' }
          }
          const clean = typeof text === 'string' ? text.trim() : ''
          if (!clean) {
            return {
              ok: false,
              accepted: false,
              decision: 'invalid',
              error: 'notify text 不能为空'
            }
          }
          const title = opts?.title?.trim() || clean.slice(0, 80)
          return await ingestExternalEvent({
            source: `plugin:${pluginId}`,
            sourceType: 'plugin',
            eventType: opts?.eventType?.trim() || 'plugin.notify',
            title,
            body: clean,
            payload: opts?.payload,
            priority: opts?.priority ?? 'normal',
            replyPolicy: opts?.replyPolicy ?? 'auto',
            ...(typeof opts?.silent === 'boolean' ? { silent: opts.silent } : {}),
            ...(opts?.dedupeKey ? { dedupeKey: opts.dedupeKey } : {}),
            ...(opts?.threadId ? { threadId: opts.threadId } : {}),
            ...(opts?.sender ? { sender: opts.sender } : {}),
            ...(opts?.metadata ? { metadata: opts.metadata } : {})
          })
        }
      },
      browser: {
        async listTargets(opts?: { includeForeign?: boolean }) {
          if (disposed) throw new Error('plugin disposed')
          // 归属硬隔离：默认只列 Mirai 自己打开的标签（origin='assistant'），
          // 用户自己的浏览器标签 / 浏览器项目 / 独立网页 / 预览页一律不列。
          return listBrowserTargets({ includeForeign: opts?.includeForeign === true }).map((t) => ({
            targetId: t.targetId,
            no: t.no,
            ...(t.tabId ? { tabId: t.tabId } : {}),
            kind: 'webview' as const,
            origin: t.origin,
            assistantOwned: t.assistantOwned,
            url: t.url,
            title: t.title
          }))
        },
        async evalTarget(targetId: number, code: string, opts?: { includeForeign?: boolean }) {
          if (disposed) throw new Error('plugin disposed')
          if (typeof targetId !== 'number' || !Number.isInteger(targetId) || targetId <= 0) {
            throw new Error('targetId 必须为正整数')
          }
          if (typeof code !== 'string' || !code.trim()) {
            throw new Error('code 不能为空')
          }
          // 只放行 `<webview>` 标签页，且必须与 listBrowserTargets 同一套归属过滤：
          // 默认只允许 Mirai 自己打开的标签（origin='assistant'）。
          const allowed = listBrowserTargets({ includeForeign: opts?.includeForeign === true }).some(
            (t) => t.targetId === targetId && t.kind === 'webview'
          )
          if (!allowed) {
            throw new Error(`目标浏览器页面不存在或不在受控范围内: ${targetId}`)
          }
          try {
            return await evalTargetJs(code, targetId, undefined, {
              includeForeign: opts?.includeForeign === true
            })
          } catch (err) {
            throw err instanceof Error ? err : new Error(String(err))
          }
        }
      },
      notify: (text: string, type: 'info' | 'success' | 'error' = 'info') => {
        if (disposed) return
        broadcastPluginToast(text, type)
      },
      onDispose: (fn: () => void | Promise<void>) => {
        if (disposed) return
        if (typeof fn === 'function') {
          disposables.push(fn)
        }
      },
      require: pluginRequire,
      app,
      getWindow: () => getMainWindowOrFirst(),
      logger: {
        info: log,
        warn: (...args: unknown[]) => console.warn(`[plugin:${pluginId}]`, ...args),
        error: (...args: unknown[]) => console.error(`[plugin:${pluginId}]`, ...args)
      }
    },
    channels,
    disposables,
    timerHandles,
    abortController,
    markDisposed
  }
}

/**
 * 回收一个主进程 ctx 的全部资源（不含 deactivate）：
 * 顺序：disposables 逆序（LIFO）→ 清 timers → abort signal + 置 disposed → 移除 IPC handler / listener。
 */
async function cleanupMainContextParts(
  pluginId: string,
  parts: {
    channels: string[]
    disposables: Array<() => void | Promise<void>>
    timerHandles?: Set<NodeJS.Timeout>
    abortController?: AbortController
    markDisposed?: () => void
  }
): Promise<void> {
  for (let i = parts.disposables.length - 1; i >= 0; i--) {
    const dispose = parts.disposables[i]
    try {
      await dispose()
    } catch (e) {
      console.error(`[plugins] onDispose() threw for ${pluginId}:`, e)
    }
  }
  if (parts.timerHandles) {
    for (const handle of parts.timerHandles) {
      try {
        clearTimeout(handle)
        clearInterval(handle)
      } catch {
        /* ignore */
      }
    }
    parts.timerHandles.clear()
  }
  try {
    parts.abortController?.abort()
  } catch {
    /* ignore */
  }
  try {
    parts.markDisposed?.()
  } catch {
    /* ignore */
  }
  for (const ch of parts.channels) {
    try { ipcMain.removeHandler(ch) } catch { /* not a handler */ }
    try { ipcMain.removeAllListeners(ch) } catch { /* no listeners */ }
  }
}

// Tear down a loaded main-process plugin: run its deactivate hook, run all
// registered onDispose callbacks (LIFO), clear timers, abort signal / mark ctx
// disposed, remove all its IPC handlers/listeners and drop it from the registry.
async function teardownPlugin(pluginId: string): Promise<void> {
  const rec = loadedPlugins.get(pluginId)
  if (!rec) return
  try {
    await rec.deactivate?.()
  } catch (e) {
    console.error(`[plugins] deactivate() threw for ${pluginId}:`, e)
  }
  await cleanupMainContextParts(pluginId, rec)
  loadedPlugins.delete(pluginId)
  console.log(`[plugins] Unloaded main entry: ${pluginId}`)
}

/**
 * 清掉插件目录下（非 node_modules）的 CJS require 缓存，让插件自带的 CJS 模块在 reload 时重新执行。
 */
function purgePluginRequireCache(pluginDir: string): void {
  try {
    const req = createRequire(join(pluginDir, 'package.json')) as NodeRequire & {
      cache?: Record<string, unknown>
    }
    const cache = req.cache
    if (!cache) return
    const root = resolve(pluginDir)
    const prefix = root.endsWith('/') || root.endsWith('\\') ? root : `${root}${process.platform === 'win32' ? '\\' : '/'}`
    for (const key of Object.keys(cache)) {
      if (!key.startsWith(prefix)) continue
      if (/[\\/]node_modules[\\/]/.test(key)) continue
      try {
        delete cache[key]
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * 加载并激活插件主进程入口（不写 loadedPlugins）。
 * 失败时（activate 抛错）会把已注册的 channels / disposables / timers / signal 全部回收，
 * 不留任何 handler 在 ipcMain 里（修复：旧实现 activate 抛错时 channels 丢失导致残留 handler）。
 */
async function loadMainEntry(
  record: PluginRecord,
  options: { reloadCount?: number } = {}
): Promise<LoadedPluginRecord | null> {
  const pluginId = record.manifest.id
  if (!record.manifest.mainMain) return null
  const entryPath = join(record.dir, record.manifest.mainMain)
  const baseUrl = pathToFileURL(entryPath).href
  const entryUrl = `${baseUrl}?v=${encodeURIComponent(record.manifest.version)}&r=${++pluginReloadSeq}&t=${Date.now()}`
  const mod = await import(entryUrl)
  const exportsObj = (typeof mod.activate === 'function' ? mod : mod.default) as
    | MainPluginModuleExports
    | undefined
  if (!exportsObj || typeof exportsObj.activate !== 'function') return null
  const parts = createMainContext(pluginId, record.dir, { version: record.manifest.version })
  try {
    await exportsObj.activate(parts.ctx)
  } catch (err) {
    // activate 半途抛错：把已注册的 handler / listener / dispose / timer 全部回收后再抛
    await cleanupMainContextParts(pluginId, parts)
    throw err
  }
  return {
    deactivate:
      typeof exportsObj.deactivate === 'function'
        ? async () => {
            await exportsObj.deactivate!(parts.ctx)
          }
        : undefined,
    disposables: parts.disposables,
    channels: parts.channels,
    timerHandles: parts.timerHandles,
    abortController: parts.abortController,
    markDisposed: parts.markDisposed,
    ctx: parts.ctx,
    moduleExports: exportsObj,
    manifest: record.manifest,
    dir: record.dir,
    version: record.manifest.version,
    importUrl: entryUrl,
    reloadCount: options.reloadCount ?? 0
  }
}

// Activate a plugin's main entry (used at startup and when re-enabling at
// runtime without a restart). No-op if already loaded.
async function activatePluginMain(record: PluginRecord): Promise<void> {
  const pluginId = record.manifest.id
  if (!record.manifest.mainMain || loadedPlugins.has(pluginId)) return
  const loaded = await loadMainEntry(record)
  if (!loaded) return
  loadedPlugins.set(pluginId, loaded)
  console.log(`[plugins] Loaded main entry: ${pluginId}`)
}

/**
 * R1 回滚：用上一版的 moduleExports（仍在内存中的旧模块 namespace）+ 新 ctx 重新激活。
 * 旧 channels 已在 teardown 中 removeHandler，所以重新注册不会撞 handler。
 * 若旧实例本来注册过 channel（expectedChannels 非空）但重新激活后一个也没注册上，判定 R1 失败；
 * 若只恢复了部分 channel（部分丢失），仍算 R1 成功，但往 warnings 里写一条提示（避免误判）。
 */
async function reactivatePreviousModule(
  prev: LoadedPluginRecord,
  expectedChannels: string[],
  warnings: string[]
): Promise<LoadedPluginRecord | null> {
  const exportsObj = prev.moduleExports
  if (!exportsObj || typeof exportsObj.activate !== 'function') return null
  const pluginId = prev.manifest.id
  const parts = createMainContext(pluginId, prev.dir, { version: prev.manifest.version })
  try {
    await exportsObj.activate(parts.ctx)
  } catch (err) {
    await cleanupMainContextParts(pluginId, parts)
    throw err
  }
  if (expectedChannels.length > 0 && parts.channels.length === 0) {
    await cleanupMainContextParts(pluginId, parts)
    return null
  }
  if (expectedChannels.length > 0) {
    const restored = new Set(parts.channels)
    const missing = expectedChannels.filter((ch) => !restored.has(ch))
    if (missing.length > 0) {
      warnings.push(
        `memory rollback restored ${expectedChannels.length - missing.length}/${expectedChannels.length} IPC channels; missing: ${missing.join(', ')}`
      )
    }
  }
  return {
    deactivate:
      typeof exportsObj.deactivate === 'function'
        ? async () => {
            await exportsObj.deactivate!(parts.ctx)
          }
        : undefined,
    disposables: parts.disposables,
    channels: parts.channels,
    timerHandles: parts.timerHandles,
    abortController: parts.abortController,
    markDisposed: parts.markDisposed,
    ctx: parts.ctx,
    moduleExports: exportsObj,
    manifest: prev.manifest,
    dir: prev.dir,
    version: prev.version,
    importUrl: prev.importUrl,
    reloadCount: prev.reloadCount
  }
}

/**
 * R2 回滚：把 `.versions/<pluginId>/<versionKey>` 快照复制回 active 目录（**不删除快照**）。
 * 与 switchPluginVersion 的「切换并删快照」不同，这里用于失败恢复，保留快照便于再次重试/排查。
 */
function restoreArchivedVersionToActive(
  pluginId: string,
  versionKey: string
): { success: boolean; manifest?: PluginManifest; error?: string } {
  if (!pluginId || !versionKey || versionKey.includes('/') || versionKey.includes('\\') || versionKey.includes('..')) {
    return { success: false, error: 'Invalid pluginId or versionKey' }
  }
  const snapshotDir = join(getPluginVersionsRoot(pluginId), versionKey)
  if (!existsSync(snapshotDir)) {
    return { success: false, error: `Archived version "${versionKey}" not found` }
  }
  const manifestPath = join(snapshotDir, 'plugin.json')
  if (!existsSync(manifestPath)) {
    return { success: false, error: 'Archived version is missing plugin.json' }
  }
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  }
  const activeDir = join(getPluginsDir(), pluginId)
  try {
    if (existsSync(activeDir)) {
      archiveCurrentPluginVersion(pluginId, activeDir, 'reload-failed')
    }
    mkdirSync(getPluginsDir(), { recursive: true })
    cpSync(snapshotDir, activeDir, { recursive: true })
    const activeMetaFile = join(activeDir, VERSION_META_FILE)
    if (existsSync(activeMetaFile)) rmSync(activeMetaFile, { force: true })
    return { success: true, manifest }
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  }
}

/**
 * 同步 store 里插件版本（（reload 成功 / R2 快照恢复后）；必要时刷新 installedAt。
 * 注：syncPluginMcpConfig() 刻意留在 withPluginStateLock 之外（与安装/切换路径一致）；
 * 本轮不收紧锁边界（评审 N3 后半暂缓）。
 */
async function persistPluginStateVersion(
  pluginId: string,
  version: string,
  touchInstalledAt: boolean
): Promise<void> {
  await withPluginStateLock(() => {
    const state = readPluginState()
    if (!state[pluginId]) state[pluginId] = {}
    state[pluginId].version = version
    if (touchInstalledAt) state[pluginId].installedAt = new Date().toISOString()
    getStore().set('plugins', state)
  })
  syncPluginMcpConfig()
}

/**
 * 单插件热 reload：不重启应用，重新读 plugin.json、teardown 旧实例、重新 import 并激活。
 *
 * 失败回滚三级：
 *   R1 内存重激活（旧 moduleExports + 新 ctx，校验旧 channels 是否重新注册上）
 *   R2 `.versions` 快照恢复（复制不删除快照）
 *   R3 降级卸载（rendererAction: 'unload'，应用本体不受影响）
 *
 * 全程 try/catch，永不 throw。
 */
export async function reloadPlugin(pluginId: string): Promise<PluginReloadResult> {
  const warnings: string[] = []
  const cleanId = typeof pluginId === 'string' ? pluginId.trim() : ''
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('..')) {
    return { success: false, pluginId: cleanId, error: 'Invalid pluginId' }
  }
  if (!beginPluginOp(cleanId, 'reload')) {
    return { success: false, pluginId: cleanId, error: pluginBusyError(cleanId) }
  }
  const startedAt = Date.now()
  try {
    // 1. 读盘发现 + manifest 校验（不合法时不动现有实例）
    const record = discoverPlugins().find((r) => r.manifest.id === cleanId)
    if (!record) {
      return { success: false, pluginId: cleanId, error: `Plugin "${cleanId}" not found or plugin.json is invalid` }
    }
    if (record.manifest.mainMain) {
      const root = resolve(record.dir)
      const rootPrefix = root.endsWith('/') || root.endsWith('\\') ? root : `${root}${process.platform === 'win32' ? '\\' : '/'}`
      const entryPath = resolve(root, record.manifest.mainMain)
      if (entryPath !== root && !entryPath.startsWith(rootPrefix)) {
        return { success: false, pluginId: cleanId, error: `mainMain path escapes plugin dir: ${record.manifest.mainMain}` }
      }
      try {
        const src = readFileSync(entryPath, 'utf-8')
        if (
          /\bfrom\s*['"]\.\.?\//.test(src) ||
          /\bimport\s*\(\s*['"]\.\.?\//.test(src) ||
          /\bimport\s+['"]\.\.?\//.test(src) ||
          /\brequire\s*\(\s*['"]\.\.?\//.test(src)
        ) {
          warnings.push('mainMain entry imports relative sub-modules; sub-modules stay cached across reloads (bundle the main entry into a single file).')
        }
      } catch {
        /* ignore */
      }
    }

    // 2. 未启用：只刷新配置 + 通知渲染层
    if (!record.enabled) {
      syncPluginMcpConfig()
      notifyPluginsChanged({ action: 'reload', pluginId: cleanId, rendererAction: 'reload', ok: true })
      return {
        success: true,
        pluginId: cleanId,
        version: record.manifest.version,
        reloadedMain: false,
        ...(warnings.length ? { warnings } : {})
      }
    }

    // 3. 保存 prev（用于回滚）
    const prev = loadedPlugins.get(cleanId)
    const prevChannels = prev ? [...prev.channels] : []
    const prevReloadCount = prev?.reloadCount ?? 0

    // 4. teardown 旧实例
    await teardownPlugin(cleanId)
    // 5. 清 CJS require 缓存
    purgePluginRequireCache(record.dir)

    // 6. 加载新实例（query-bust URL：?v=&r=&t=）
    let activated = false
    let failure: string | null = null
    if (record.manifest.mainMain) {
      try {
        const loaded = await loadMainEntry(record, { reloadCount: prevReloadCount + 1 })
        if (loaded) {
          loadedPlugins.set(cleanId, loaded)
          activated = true
          if (loaded.reloadCount > PLUGIN_RELOAD_WARN_THRESHOLD) {
            warnings.push(`Plugin "${cleanId}" has been hot-reloaded ${loaded.reloadCount} times; restart MIR to release old module instances.`)
          }
        } else {
          // M1：reload 路径下 mainMain 存在但无可调用的 activate 导出，按失败处理并进入回滚链
          // （启动路径 initMainPlugins / activatePluginMain 仍保持「无 activate 视为无主入口」的既有语义）。
          failure = `main entry "${record.manifest.mainMain}" exported no activate()`
        }
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e)
        console.error(`[plugins] Failed to reload ${cleanId}:`, e)
      }
    }

    if (failure === null) {
      try {
        await persistPluginStateVersion(cleanId, record.manifest.version, false)
      } catch (e) {
        warnings.push(`failed to persist plugin version: ${e instanceof Error ? e.message : String(e)}`)
        try { syncPluginMcpConfig() } catch { /* ignore */ }
      }
      notifyPluginsChanged({ action: 'reload', pluginId: cleanId, rendererAction: 'reload', ok: true })
      return {
        success: true,
        pluginId: cleanId,
        version: record.manifest.version,
        reloadedMain: activated,
        ...(warnings.length ? { warnings } : {})
      }
    }

    // 7. 失败回滚
    const errors: string[] = [`reload failed: ${failure}`]

    // R1 内存回滚
    if (prev?.moduleExports?.activate) {
      try {
        const restored = await reactivatePreviousModule(prev, prevChannels, warnings)
        if (restored) {
          loadedPlugins.set(cleanId, restored)
          syncPluginMcpConfig()
          notifyPluginsChanged({ action: 'reload', pluginId: cleanId, rendererAction: 'reload', ok: false })
          console.warn(`[plugins] Reload ${cleanId} failed, rolled back in memory to v${prev.version}: ${failure}`)
          return {
            success: false,
            pluginId: cleanId,
            version: record.manifest.version,
            reloadedMain: false,
            rolledBack: true,
            rolledBackTo: prev.version,
            ...(warnings.length ? { warnings } : {}),
            error: `${errors[0]} (rolled back to v${prev.version})`
          }
        }
        errors.push('memory rollback failed: previous module did not re-register its handlers')
      } catch (e) {
        errors.push(`memory rollback threw: ${e instanceof Error ? e.message : String(e)}`)
      }
    } else {
      errors.push('memory rollback skipped: no previous module instance')
    }

    // R2 文件级回滚（.versions 最新快照，复制不删除）
    const snapshot = listPluginVersions(cleanId)[0]
    if (snapshot) {
      const restore = restoreArchivedVersionToActive(cleanId, snapshot.versionKey)
      if (restore.success && restore.manifest) {
        try {
          const activeDir = join(getPluginsDir(), cleanId)
          await prepareInstalledPlugin(activeDir, restore.manifest)
          const restoredRecord = discoverPlugins().find((r) => r.manifest.id === cleanId)
          if (restoredRecord) {
            const loaded = await loadMainEntry(restoredRecord, { reloadCount: prevReloadCount + 1 })
            if (loaded) loadedPlugins.set(cleanId, loaded)
          }
          try {
            await persistPluginStateVersion(cleanId, restore.manifest.version, true)
          } catch (e) {
            warnings.push(`failed to persist restored plugin version: ${e instanceof Error ? e.message : String(e)}`)
            try { syncPluginMcpConfig() } catch { /* ignore */ }
          }
          notifyPluginsChanged({ action: 'reload', pluginId: cleanId, rendererAction: 'reload', ok: false })
          console.warn(`[plugins] Reload ${cleanId} failed, restored archived v${snapshot.version}: ${failure}`)
          return {
            success: false,
            pluginId: cleanId,
            version: restore.manifest.version,
            reloadedMain: Boolean(loadedPlugins.get(cleanId)),
            rolledBack: true,
            rolledBackTo: snapshot.version,
            ...(warnings.length ? { warnings } : {}),
            error: `${errors[0]} (restored archived v${snapshot.version})`
          }
        } catch (e) {
          errors.push(`archived rollback activation failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      } else {
        errors.push(`archived rollback failed: ${restore.error ?? 'unknown'}`)
      }
    } else {
      errors.push('archived rollback skipped: no .versions snapshot')
    }

    // R3 降级卸载
    syncPluginMcpConfig()
    notifyPluginsChanged({ action: 'reload', pluginId: cleanId, rendererAction: 'unload', ok: false })
    console.error(`[plugins] Reload ${cleanId} failed and could not roll back: ${errors.join('; ')}`)
    return {
      success: false,
      pluginId: cleanId,
      version: record.manifest.version,
      reloadedMain: false,
      rolledBack: false,
      ...(warnings.length ? { warnings } : {}),
      error: errors.join('; ')
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error(`[plugins] reloadPlugin(${cleanId}) unexpected error:`, e)
    return { success: false, pluginId: cleanId, error: msg, ...(warnings.length ? { warnings } : {}) }
  } finally {
    endPluginOp(cleanId, 'reload')
    console.log(`[plugins] reload ${cleanId} finished in ${Date.now() - startedAt}ms`)
  }
}

/* -------------------------------------------------------------------------- */
/* 声明式 MCP / Skills / Rules 收集与清理                                       */
/* -------------------------------------------------------------------------- */

const PLUGIN_MCP_ID_PREFIX = 'plugin:'

export function getPluginMcpServerId(pluginId: string, serverKey: string): string {
  return `${PLUGIN_MCP_ID_PREFIX}${pluginId}:${serverKey}`
}

/**
 * 收集所有已启用插件在 `plugin.json` 中声明的 `mcpServers`（已展开 `${pluginDir}` / `${pluginDataDir}`）。
 */
export function getEnabledPluginMcpServers(): AcpMcpServerConfig[] {
  const result: AcpMcpServerConfig[] = []
  for (const record of discoverPlugins()) {
    if (!record.enabled) continue
    const decls = record.manifest.mcpServers
    if (!decls || typeof decls !== 'object') continue
    const dataDir = pluginDataDirFor(record.manifest.id)
    for (const [serverKey, spec] of Object.entries(decls)) {
      if (!spec || typeof spec.command !== 'string' || !spec.command.trim()) continue
      if (spec.enabled === false) continue
      const command = resolvePluginEntryVars(spec.command.trim(), record.dir, dataDir)
      const args = Array.isArray(spec.args)
        ? spec.args.map((a) => resolvePluginEntryVars(String(a), record.dir, dataDir))
        : []
      const env: Record<string, string> = {}
      if (spec.env && typeof spec.env === 'object') {
        for (const [k, v] of Object.entries(spec.env)) {
          if (typeof v === 'string') {
            env[k] = resolvePluginEntryVars(v, record.dir, dataDir)
          }
        }
      }
      result.push({
        id: getPluginMcpServerId(record.manifest.id, serverKey),
        name: `${record.manifest.id}:${serverKey}`,
        command,
        args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        enabled: true
      })
    }
  }
  return result
}

/**
 * 将已启用插件声明的 `mcpServers` 同步合并到全局 ACP MCP 配置中，
 * 并清理已禁用/已卸载插件残留的 `plugin:*` 条目。
 *
 * 用户手动配置（非 `plugin:` 前缀）完全保留不被覆盖；
 * 若某个插件在全局配置中被用户手动禁用（`enabled: false`），保留用户的禁用状态，
 * 除非插件本身被禁用或卸载。
 */
export function syncPluginMcpConfig(acpConfigStore?: {
  get: () => AcpMcpServerConfig[]
  set: (servers: AcpMcpServerConfig[]) => void
}): void {
  const store = getStore()
  const readServers = (): AcpMcpServerConfig[] => {
    if (acpConfigStore) return acpConfigStore.get()
    const raw = store.get('acp') as { mcpServers?: AcpMcpServerConfig[] } | undefined
    return Array.isArray(raw?.mcpServers) ? raw.mcpServers : []
  }
  const writeServers = (servers: AcpMcpServerConfig[]) => {
    if (acpConfigStore) {
      acpConfigStore.set(servers)
      return
    }
    const raw = (store.get('acp') as Record<string, unknown> | undefined) ?? {}
    store.set('acp', { ...raw, mcpServers: servers })
  }

  const existing = readServers()
  const existingById = new Map(existing.map((s) => [s.id, s]))
  const userServers = existing.filter((s) => !s.id.startsWith(PLUGIN_MCP_ID_PREFIX))
  const pluginServers = getEnabledPluginMcpServers().map((ps) => {
    const prev = existingById.get(ps.id)
    if (prev && prev.enabled === false) {
      return { ...ps, enabled: false }
    }
    return ps
  })
  const next = [...userServers, ...pluginServers]
  if (JSON.stringify(existing) !== JSON.stringify(next)) {
    writeServers(next)
  }
}

/**
 * 返回已启用插件声明的所有 skill 绝对路径（传给 Pi ResourceLoader 的 `additionalSkillPaths`）。
 */
export function getEnabledPluginSkillPaths(): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const record of discoverPlugins()) {
    if (!record.enabled) continue
    const skills = record.manifest.skills
    if (!Array.isArray(skills)) continue
    for (const rel of skills) {
      if (typeof rel !== 'string' || !rel.trim()) continue
      const target = isAbsolute(rel) ? resolve(rel) : resolve(record.dir, rel.trim())
      if (!target.startsWith(resolve(record.dir))) continue
      if (!existsSync(target) || seen.has(target)) continue
      seen.add(target)
      paths.push(target)
    }
  }
  return paths
}

/**
 * 读取已启用插件声明的所有 rule 文件内容（用于注入 MIR Harness 上下文）。
 */
export function getEnabledPluginRules(): Array<{ pluginId: string; pluginName: string; relPath: string; content: string }> {
  const out: Array<{ pluginId: string; pluginName: string; relPath: string; content: string }> = []
  for (const record of discoverPlugins()) {
    if (!record.enabled) continue
    const rules = record.manifest.rules
    if (!Array.isArray(rules)) continue
    for (const rel of rules) {
      if (typeof rel !== 'string' || !rel.trim()) continue
      const target = isAbsolute(rel) ? resolve(rel) : resolve(record.dir, rel.trim())
      if (!target.startsWith(resolve(record.dir))) continue
      if (!existsSync(target)) continue
      try {
        if (!statSync(target).isFile()) continue
        const content = readFileSync(target, 'utf-8').trim()
        if (!content) continue
        out.push({
          pluginId: record.manifest.id,
          pluginName: record.manifest.name || record.manifest.id,
          relPath: rel.trim(),
          content
        })
      } catch {
        // ignore unreadable rule file
      }
    }
  }
  return out
}

export async function initMainPlugins(): Promise<void> {
  syncPluginMcpConfig()
  const records = discoverPlugins()
  for (const record of records) {
    if (!record.enabled) continue
    if (!record.manifest.mainMain) continue
    try {
      await activatePluginMain(record)
    } catch (e) {
      console.error(`[plugins] Failed to load ${record.manifest.id}:`, e)
    }
  }
}

export function registerPluginProtocol(): void {
  protocol.handle('mir-plugin', (request) => {
    const url = new URL(request.url)
    const pluginId = url.hostname

    // Shared modules: serve re-export shims that bridge globalThis.__MIR_SHARED__
    // to ESM imports. This lets plugins `import { ref } from 'vue'` and get MIR's
    // actual Vue instance (same reactivity, same component registry, same Pinia).
    if (pluginId === '__shared') {
      const modName = url.pathname.replace(/^\//, '').replace(/\.js$/, '')
      const keys = sharedModuleKeys.get(modName) ?? []
      const lines = keys.map(k => `export const ${k} = m.${k}`)
      lines.push('export default m.default || m')
      const body = `const m = globalThis.__MIR_SHARED__?.['${modName}']\n` +
        `if (!m) throw new Error('[mir-plugin] Shared module "${modName}" not initialized')\n` +
        lines.join('\n')
      return new Response(body, {
        headers: {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'no-store'
        }
      })
    }

    // Plugin file serving
    const filePath = decodeURIComponent(url.pathname)
    const fullPath = join(getPluginsDir(), pluginId, filePath)
    try {
      const content = readFileSync(fullPath)
      const ext = filePath.split('.').pop()?.toLowerCase()
      const mime = ext === 'js' ? 'application/javascript'
        : ext === 'css' ? 'text/css'
        : ext === 'json' ? 'application/json'
        : 'application/octet-stream'
      return new Response(content, {
        headers: {
          'Content-Type': mime,
          'Cache-Control': 'no-store'
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

export const PLUGIN_SCHEME = {
  scheme: 'mir-plugin',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true
  }
}

// NOTE: privileged schemes are registered exactly ONCE, in `src/main/index.ts`:
//   protocol.registerSchemesAsPrivileged([PLUGIN_SCHEME, DOC_PREVIEW_SCHEME])
// Electron *replaces* the whole privileged-scheme list on every call instead of
// merging, so a second registration anywhere would silently drop the other
// scheme — a `mir-plugin`-only call here would drop `mir-doc` and break all
// HTML/PDF previews with no error anywhere. Do not reintroduce a
// `registerPluginScheme()`-style helper; add new schemes to the index.ts array.

export function getLoadedPlugins(): string[] {
  return Array.from(loadedPlugins.keys())
}

const SAFE_CSS_VAR_NAME = /^--[a-z0-9-]+$/i
const UNSAFE_CSS_VAR_VALUE = /[;{}]|<\/style/i

function sanitizeThemeCssVars(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_CSS_VAR_NAME.test(k)) continue
    if (typeof v !== 'string') continue
    const trimmed = v.trim()
    if (!trimmed || UNSAFE_CSS_VAR_VALUE.test(trimmed)) continue
    out[k] = trimmed
  }
  return out
}

function deriveThemePreview(
  rawPreview: unknown,
  base: 'dark' | 'light',
  cssVars: Record<string, string>
): PluginThemePreview {
  const obj = rawPreview && typeof rawPreview === 'object' && !Array.isArray(rawPreview)
    ? (rawPreview as Record<string, unknown>)
    : {}
  const strOr = (val: unknown, fallback: string) =>
    typeof val === 'string' && val.trim() ? val.trim() : fallback
  const isLight = base === 'light'

  const bgPrimary = strOr(obj.bgPrimary, cssVars['--bg-primary'] || (isLight ? '#ffffff' : '#18181b'))
  const bgSecondary = strOr(obj.bgSecondary, cssVars['--bg-secondary'] || (isLight ? '#f4f5f7' : '#1f1f24'))
  const bgSunken = strOr(obj.bgSunken, cssVars['--bg-sunken'] || (isLight ? '#e9ecf0' : '#111114'))
  const border = strOr(
    obj.border,
    cssVars['--border-color'] || (isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.12)')
  )
  const accent = strOr(obj.accent, cssVars['--accent'] || (isLight ? '#0b6da9' : '#3f6ae0'))
  const text = strOr(obj.text, cssVars['--text-primary'] || (isLight ? '#16181d' : '#f3f4f6'))

  let syntax: [string, string, string] = [
    cssVars['--text-accent'] || accent,
    cssVars['--text-success'] || (isLight ? '#1a7f37' : '#4ade80'),
    cssVars['--text-violet'] || (isLight ? '#6d28d9' : '#a78bfa')
  ]
  if (
    Array.isArray(obj.syntax) &&
    obj.syntax.length >= 3 &&
    typeof obj.syntax[0] === 'string' &&
    typeof obj.syntax[1] === 'string' &&
    typeof obj.syntax[2] === 'string'
  ) {
    syntax = [obj.syntax[0].trim(), obj.syntax[1].trim(), obj.syntax[2].trim()]
  }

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

function parsePluginThemeMonaco(raw: unknown, fallbackBase: 'dark' | 'light'): LoadedPluginThemeMonaco | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const base: 'vs' | 'vs-dark' | 'hc-black' =
    obj.base === 'vs' || obj.base === 'vs-dark' || obj.base === 'hc-black'
      ? obj.base
      : fallbackBase === 'light'
        ? 'vs'
        : 'vs-dark'
  const inherit = obj.inherit !== false
  const rules: LoadedPluginThemeMonaco['rules'] = []
  if (Array.isArray(obj.rules)) {
    for (const item of obj.rules) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const r = item as Record<string, unknown>
      if (typeof r.token !== 'string') continue
      rules.push({
        token: r.token,
        ...(typeof r.foreground === 'string' && r.foreground.trim() ? { foreground: r.foreground.trim() } : {}),
        ...(typeof r.background === 'string' && r.background.trim() ? { background: r.background.trim() } : {}),
        ...(typeof r.fontStyle === 'string' && r.fontStyle.trim() ? { fontStyle: r.fontStyle.trim() } : {})
      })
    }
  }
  const colors: Record<string, string> = {}
  if (obj.colors && typeof obj.colors === 'object' && !Array.isArray(obj.colors)) {
    for (const [k, v] of Object.entries(obj.colors as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        colors[k] = v.trim()
      }
    }
  }
  return { base, inherit, rules, colors }
}

/**
 * 读取插件 manifest.themes 声明的主题 JSON 定义，严格防止路径穿越并清洗 CSS 变量。
 */
export function loadPluginThemeDefinitions(record: PluginRecord): LoadedPluginTheme[] {
  const contributions = record.manifest.themes
  if (!Array.isArray(contributions) || contributions.length === 0) return []

  const pluginRoot = resolve(record.dir)
  const rootPrefix = pluginRoot.endsWith('/') || pluginRoot.endsWith('\\') ? pluginRoot : `${pluginRoot}${process.platform === 'win32' ? '\\' : '/'}`
  const loaded: LoadedPluginTheme[] = []
  const seenIds = new Set<string>()

  for (const contrib of contributions) {
    if (!contrib || typeof contrib !== 'object') continue
    const rel = typeof contrib.path === 'string' ? contrib.path.trim() : ''
    if (!rel) continue

    const targetPath = resolve(pluginRoot, rel)
    if (targetPath !== pluginRoot && !targetPath.startsWith(rootPrefix)) {
      console.warn(`[plugins] Blocked theme path traversal in ${record.manifest.id}: ${rel}`)
      continue
    }
    if (!existsSync(targetPath)) continue
    try {
      if (!statSync(targetPath).isFile()) continue
      const raw = JSON.parse(readFileSync(targetPath, 'utf-8')) as Record<string, unknown>
      const id = (typeof contrib.id === 'string' && contrib.id.trim()) ||
        (typeof raw.id === 'string' && raw.id.trim())
      if (!id || !/^[a-z0-9][a-z0-9-_]*$/i.test(id) || seenIds.has(id)) continue
      seenIds.add(id)

      const base: 'dark' | 'light' =
        contrib.base === 'light' || raw.base === 'light' ? 'light' : 'dark'
      const cssVars = sanitizeThemeCssVars(raw.cssVars)
      const preview = deriveThemePreview(raw.preview, base, cssVars)
      const monaco = parsePluginThemeMonaco(raw.monaco, base)

      const name = (typeof contrib.name === 'string' && contrib.name.trim()) ||
        (typeof raw.name === 'string' && raw.name.trim()) ||
        id
      const nameZh = (typeof contrib.nameZh === 'string' && contrib.nameZh.trim()) ||
        (typeof raw.nameZh === 'string' && raw.nameZh.trim()) ||
        undefined
      const description = (typeof contrib.description === 'string' && contrib.description.trim()) ||
        (typeof raw.description === 'string' && raw.description.trim()) ||
        undefined
      const descriptionZh = (typeof contrib.descriptionZh === 'string' && contrib.descriptionZh.trim()) ||
        (typeof raw.descriptionZh === 'string' && raw.descriptionZh.trim()) ||
        undefined

      loaded.push({
        pluginId: record.manifest.id,
        id,
        name,
        ...(nameZh ? { nameZh } : {}),
        ...(description ? { description } : {}),
        ...(descriptionZh ? { descriptionZh } : {}),
        base,
        preview,
        cssVars,
        ...(monaco ? { monaco } : {})
      })
    } catch (e) {
      console.warn(`[plugins] Failed to load theme "${rel}" for ${record.manifest.id}:`, e)
    }
  }

  return loaded
}

export function listPluginsForRenderer(): Array<{
  manifest: PluginManifest
  enabled: boolean
  source?: PluginInstallSourceInfo
  versionCount: number
  themes?: LoadedPluginTheme[]
}> {
  const state = readPluginState()
  return discoverPlugins().map((r) => {
    const themes = loadPluginThemeDefinitions(r)
    return {
      manifest: r.manifest,
      enabled: r.enabled,
      ...(state[r.manifest.id]?.source ? { source: state[r.manifest.id].source } : {}),
      versionCount: listPluginVersions(r.manifest.id).length,
      ...(themes.length > 0 ? { themes } : {})
    }
  })
}

export async function setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
  const op = enabled ? 'enable' : 'disable'
  if (!beginPluginOp(pluginId, op)) {
    console.warn(`[plugins] Skip ${op} ${pluginId}: ${pluginBusyError(pluginId)}`)
    return
  }
  try {
    await withPluginStateLock(() => {
      const state = readPluginState()
      if (!state[pluginId]) state[pluginId] = {}
      state[pluginId].enabled = enabled
      getStore().set('plugins', state)
      syncPluginMcpConfig()
    })
    if (!enabled) {
      // Unload the main-process side immediately so its IPC handlers and module
      // closures don't stay resident (and callable) after disabling.
      await teardownPlugin(pluginId)
    } else {
      const record = discoverPlugins().find((r) => r.manifest.id === pluginId)
      if (record) {
        try {
          await activatePluginMain(record)
        } catch (e) {
          console.error(`[plugins] Failed to re-enable ${pluginId}:`, e)
        }
      }
    }
    notifyPluginsChanged({ action: enabled ? 'enable' : 'disable', pluginId })
  } finally {
    endPluginOp(pluginId, op)
  }
}

function findPackageJsonDeps(pkg: Record<string, unknown>, includeDev: boolean): boolean {
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies as Record<string, unknown>) : []
  if (deps.length > 0) return true
  if (includeDev) {
    const devDeps = pkg.devDependencies && typeof pkg.devDependencies === 'object' ? Object.keys(pkg.devDependencies as Record<string, unknown>) : []
    if (devDeps.length > 0) return true
  }
  return false
}

function pluginNeedsBuild(pluginDir: string, manifest: PluginManifest): boolean {
  const entries = [manifest.main, manifest.mainMain].filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
  for (const rel of entries) {
    if (!existsSync(join(pluginDir, rel.trim()))) {
      return true
    }
  }
  return false
}

/**
 * 为刚安装/复制的插件准备运行时依赖与构建产物：
 * 1) 若存在 package.json 且声明了 dependencies（或需 build 且含 devDependencies）但缺少 node_modules，自动执行 npm install
 * 2) 若 plugin.json 声明的 main / mainMain 入口尚未生成，且 package.json 含 scripts.build，自动执行 npm run build
 */
async function prepareInstalledPlugin(pluginDir: string, manifest: PluginManifest): Promise<void> {
  const pkgPath = join(pluginDir, 'package.json')
  if (!existsSync(pkgPath)) return

  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>
  } catch (e) {
    console.warn(`[plugins] Failed to parse package.json for ${manifest.id}:`, e)
    return
  }

  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : undefined
  const hasBuildScript = typeof scripts?.build === 'string' && scripts.build.trim().length > 0
  const needsBuild = hasBuildScript && pluginNeedsBuild(pluginDir, manifest)
  const hasDeps = findPackageJsonDeps(pkg, needsBuild)
  const hasNodeModules = existsSync(join(pluginDir, 'node_modules'))

  if ((hasDeps && !hasNodeModules) || needsBuild) {
    const { npmBin, env, shell: useShell } = resolveNpmExecution()

    if (hasDeps && !hasNodeModules) {
      const npmArgs = needsBuild
        ? ['install', '--no-audit', '--no-fund']
        : ['install', '--omit=dev', '--no-audit', '--no-fund']
      console.log(`[plugins] Installing dependencies for ${manifest.id}: npm ${npmArgs.join(' ')}`)
      await execAsync(npmBin, npmArgs, {
        cwd: pluginDir,
        env,
        shell: useShell,
        timeout: NPM_INSTALL_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024
      })
    }

    if (needsBuild) {
      console.log(`[plugins] Building plugin ${manifest.id}: npm run build`)
      await execAsync(npmBin, ['run', 'build'], {
        cwd: pluginDir,
        env,
        shell: useShell,
        timeout: NPM_BUILD_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024
      })
    }
  }
}

export async function installPluginFromDir(
  srcDir: string,
  sourceMeta?: { sourceId?: string; marketUrl?: string }
): Promise<{ success: boolean; error?: string; pluginId?: string }> {
  // Validate source dir has plugin.json
  const manifestPath = join(srcDir, 'plugin.json')
  if (!existsSync(manifestPath)) {
    return { success: false, error: 'plugin.json not found in selected directory' }
  }
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  }
  if (!manifest.id) return { success: false, error: 'plugin.json missing "id" field' }
  if (!beginPluginInstall(manifest.id)) {
    const busy = pluginBusyReason(manifest.id)
    return {
      success: false,
      error: busy && busy !== 'install' ? `Plugin "${manifest.id}" is busy (${busy})` : `Plugin "${manifest.id}" is already being installed`
    }
  }
  try {
    const pluginsDir = getPluginsDir()
    const destDir = join(pluginsDir, manifest.id)

    // Archive existing installation instead of deleting it (and tear down its IPC handlers
    // so a later activate() won't hit "second handler" registration errors).
    if (existsSync(destDir)) {
      await teardownPlugin(manifest.id)
      archiveCurrentPluginVersion(manifest.id, destDir, 'reinstall-dir')
    }

    // Copy entire directory
    cpSync(srcDir, destDir, { recursive: true })

    // Prepare dependencies and build artifacts if needed
    await prepareInstalledPlugin(destDir, manifest)

    // Initialize plugin state as enabled
    await withPluginStateLock(() => {
      const state = readPluginState()
      if (!state[manifest.id]) state[manifest.id] = {}
      state[manifest.id].enabled = true
      state[manifest.id].installedAt = new Date().toISOString()
      state[manifest.id].version = manifest.version
      state[manifest.id].source = {
        type: 'dir',
        dirPath: srcDir,
        ...(sourceMeta?.sourceId ? { marketSourceId: sourceMeta.sourceId } : {}),
        ...(sourceMeta?.marketUrl ? { marketUrl: sourceMeta.marketUrl } : {})
      }
      getStore().set('plugins', state)
      syncPluginMcpConfig()
    })

    // Hot activation on main process
    const installedRecord = discoverPlugins().find((r) => r.manifest.id === manifest.id)
    if (installedRecord) {
      try {
        await activatePluginMain(installedRecord)
      } catch (e) {
        console.error(`[plugins] Failed to activate ${manifest.id} after install:`, e)
      }
    }

    notifyPluginsChanged({ action: 'install', pluginId: manifest.id })
    return { success: true, pluginId: manifest.id }
  } catch (e: any) {
    return { success: false, error: e?.message ? String(e.message) : String(e) }
  } finally {
    endPluginInstall(manifest.id)
  }
}

export async function uninstallPlugin(pluginId: string): Promise<{ success: boolean; error?: string }> {
  // Find the plugin directory (it may be named after the id, or we search by manifest)
  const records = discoverPlugins()
  const record = records.find((r) => r.manifest.id === pluginId)
  if (!record) return { success: false, error: 'Plugin not found' }
  if (!beginPluginOp(pluginId, 'uninstall')) {
    return { success: false, error: pluginBusyError(pluginId) }
  }

  try {
    // Tear down the main-process side BEFORE removing files.
    await teardownPlugin(pluginId)
    rmSync(record.dir, { recursive: true, force: true })
    // Remove from state
    await withPluginStateLock(() => {
      const state = readPluginState()
      delete state[pluginId]
      getStore().set('plugins', state)
      syncPluginMcpConfig()
    })
    notifyPluginsChanged({ action: 'uninstall', pluginId })
    return { success: true }
  } catch (e) {
    return { success: false, error: String(e) }
  } finally {
    endPluginOp(pluginId, 'uninstall')
  }
}

export function getPluginsDirForRenderer(): string {
  return getPluginsDir()
}

export interface NormalizedGitRepoUrl {
  repoUrl: string
  inferredBranch?: string
  inferredSubPath?: string
}

export function buildPluginExecEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const pathParts: string[] = []
  const basePath = baseEnv.PATH ?? baseEnv.Path ?? ''
  if (basePath) pathParts.push(basePath)
  const shellPath = getShellPath()
  if (shellPath) pathParts.push(shellPath)
  if (pathParts.length > 0) {
    env.PATH = pathParts.join(delimiter)
  }
  const augmented = buildAugmentedPathEnv(env)
  if (augmented) {
    env.PATH = augmented
    if (process.platform === 'win32' && 'Path' in env) {
      env.Path = augmented
    }
  }
  return env
}

export function resolveNpmExecution(baseEnv: NodeJS.ProcessEnv = process.env): {
  npmBin: string
  env: NodeJS.ProcessEnv
  shell: boolean
} {
  const env = buildPluginExecEnv(baseEnv)
  const resolvedNpm = resolveExecutable(NPM_BIN, env)
  if (!resolvedNpm) {
    throw new Error(
      `未找到 ${NPM_BIN} 可执行文件，无法安装插件依赖或构建插件。请确认已安装 Node.js / npm 并将其所在目录加入 PATH（如 Homebrew、nvm、fnm 或 Volta）。`
    )
  }
  const npmDir = dirname(resolvedNpm)
  const currentPath = env.PATH ?? env.Path ?? ''
  const pathEntries = currentPath.split(delimiter).filter(Boolean)
  const isWin = process.platform === 'win32'
  const filtered = pathEntries.filter((dir) =>
    isWin ? dir.toLowerCase() !== npmDir.toLowerCase() : dir !== npmDir
  )
  const nextPath = [npmDir, ...filtered].join(delimiter)
  env.PATH = nextPath
  if (isWin && 'Path' in env) {
    env.Path = nextPath
  }
  return {
    npmBin: resolvedNpm,
    env,
    shell: isWin && /\.(cmd|bat)$/i.test(resolvedNpm)
  }
}

export function buildGitNonInteractiveEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildPluginExecEnv(baseEnv)
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND:
      env.GIT_SSH_COMMAND ||
      'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new'
  }
}

function stripWebRepoSuffix(pathPart: string): {
  cleanPath: string
  inferredBranch?: string
  inferredSubPath?: string
} {
  let cleanPath = pathPart.replace(/\/+$/, '')
  let inferredBranch: string | undefined
  let inferredSubPath: string | undefined

  // GitLab style: /-/tree/<branch>[/<subPath>], /-/blob/<branch>/..., /-/commits/..., /-/raw/...
  const gitlabMatch = cleanPath.match(/^(.*?)\/-\/(?:tree|blob|commits|raw)\/([^/]+)(?:\/(.*))?$/)
  if (gitlabMatch) {
    cleanPath = gitlabMatch[1].replace(/\/+$/, '')
    inferredBranch = decodeURIComponent(gitlabMatch[2])
    if (gitlabMatch[3]) {
      const sub = gitlabMatch[3].replace(/^\/+|\/+$/g, '')
      if (sub) inferredSubPath = decodeURIComponent(sub)
    }
    return { cleanPath, inferredBranch, inferredSubPath }
  }

  // GitHub / Gitee style: /tree/<branch>[/<subPath>], /blob/<branch>/...
  const ghMatch = cleanPath.match(/^(.*?)\/(?:tree|blob)\/([^/]+)(?:\/(.*))?$/)
  if (ghMatch) {
    cleanPath = ghMatch[1].replace(/\/+$/, '')
    inferredBranch = decodeURIComponent(ghMatch[2])
    if (ghMatch[3]) {
      const sub = ghMatch[3].replace(/^\/+|\/+$/g, '')
      if (sub) inferredSubPath = decodeURIComponent(sub)
    }
    return { cleanPath, inferredBranch, inferredSubPath }
  }

  return { cleanPath }
}

function sanitizeBranchCandidate(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/[\s~^:?*[\\\x00-\x1f\x7f]/.test(trimmed)) return undefined
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('//')) return undefined
  if (
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock')
  ) {
    return undefined
  }
  return trimmed
}

export function normalizeGitRepoUrl(rawInput: string): NormalizedGitRepoUrl {
  let input = String(rawInput ?? '').trim()
  if (!input) {
    throw new Error('Git repository URL is required')
  }

  // 1. Strip accidental `git clone ` prefix (case-insensitive) and surrounding quotes
  input = input.replace(/^git\s+clone\s+/i, '').trim()
  if (
    (input.startsWith('"') && input.endsWith('"')) ||
    (input.startsWith("'") && input.endsWith("'"))
  ) {
    input = input.slice(1, -1).trim()
  }
  // Strip `git+` prefix
  if (input.toLowerCase().startsWith('git+')) {
    input = input.slice(4).trim()
  }

  if (!input) {
    throw new Error('Git repository URL is required')
  }

  // Reject whitespace in URL (e.g., extra flags or multiple tokens)
  if (/\s/.test(input)) {
    throw new Error(`Invalid Git repository URL (unexpected whitespace): "${rawInput.trim()}"`)
  }

  // 2. SCP-style SSH: e.g. git@github.com:user/repo.git or user@host:group/sub/repo
  // Must not contain `://` (otherwise handled as standard URL below)
  if (!input.includes('://')) {
    const scpMatch = input.match(/^([A-Za-z0-9._-]+@[A-Za-z0-9.-]+):(.+)$/)
    if (scpMatch) {
      const userHost = scpMatch[1]
      let repoPath = scpMatch[2]
      // Strip ?query and #hash if accidentally pasted
      repoPath = repoPath.split('#')[0].split('?')[0]
      const { cleanPath, inferredBranch, inferredSubPath } = stripWebRepoSuffix(repoPath)
      const trimmedPath = cleanPath.replace(/^\/+|\/+$/g, '')
      if (!trimmedPath || !trimmedPath.includes('/')) {
        throw new Error(`Invalid SSH Git URL (missing owner/repo path): "${rawInput.trim()}"`)
      }
      return {
        repoUrl: `${userHost}:${trimmedPath}`,
        ...(inferredBranch ? { inferredBranch } : {}),
        ...(inferredSubPath ? { inferredSubPath } : {})
      }
    }
    throw new Error(
      `Unsupported Git URL "${rawInput.trim()}". Expected https://, http://, ssh://, git://, or git@host:owner/repo.git`
    )
  }

  // 3. Standard URL schemes: http://, https://, ssh://, git://
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw new Error(`Invalid Git repository URL: "${rawInput.trim()}"`)
  }

  const protocol = parsed.protocol.toLowerCase()
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(protocol)) {
    throw new Error(`Unsupported Git URL protocol "${parsed.protocol}" (expected http/https/ssh/git)`)
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid Git repository URL (missing hostname): "${rawInput.trim()}"`)
  }

  // Generic Git hosting web URL with /code/repo-detail/<owner>/<repo>[/file/list|file/blob/...|commits|merge-requests][?ref=...]
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const repoDetailMatch = parsed.pathname.match(/^\/code\/repo-detail\/([^/]+)\/([^/]+)(?:\/(.*))?$/)
    if (repoDetailMatch) {
      let owner = decodeURIComponent(repoDetailMatch[1])
      if (owner.startsWith('~')) {
        owner = `~${owner.slice(1).toLowerCase()}`
      }
      const repo = decodeURIComponent(repoDetailMatch[2]).replace(/\.git$/i, '')
      if (!owner || !repo) {
        throw new Error(`Invalid Git repository URL (missing owner/repo): "${rawInput.trim()}"`)
      }
      const hostnameLower = parsed.hostname.toLowerCase()
      const restDomain = hostnameLower.startsWith('dev.') ? hostnameLower.slice(4) : ''
      const sshHost = restDomain && restDomain.includes('.') ? `git.${restDomain}` : hostnameLower
      const inferredBranch = sanitizeBranchCandidate(
        parsed.searchParams.get('ref') || parsed.searchParams.get('branch')
      )
      return {
        repoUrl: `ssh://git@${sshHost}/${owner}/${repo}.git`,
        ...(inferredBranch ? { inferredBranch } : {})
      }
    }
  }

  // Strip query & hash
  parsed.search = ''
  parsed.hash = ''

  const { cleanPath, inferredBranch, inferredSubPath } = stripWebRepoSuffix(parsed.pathname)
  const normalizedPathname = cleanPath.replace(/\/+$/, '')
  if (!normalizedPathname || normalizedPathname === '/') {
    throw new Error(`Invalid Git repository URL (missing repository path): "${rawInput.trim()}"`)
  }

  parsed.pathname = normalizedPathname
  return {
    repoUrl: parsed.toString().replace(/\/+$/, ''),
    ...(inferredBranch ? { inferredBranch } : {}),
    ...(inferredSubPath ? { inferredSubPath } : {})
  }
}

export function formatGitInstallError(err: unknown, repoUrl: string, branch?: string): string {
  const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : null
  const stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : ''
  const stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : ''
  const message =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : typeof err === 'string'
          ? err
          : String(err ?? '')

  // Prefer stderr if available (execFile puts git's real output in stderr),
  // and fall back to message / stdout.
  const combined = [stderr, message, stdout].filter((s) => s.trim().length > 0).join('\n')

  // Strip noisy `Command failed: git ...` and `Cloning into '...'...` lines
  const cleanedLines = combined
    .split(/\r?\n/)
    .map((line) => line.replace(/^Command failed:\s*git\b.*$/i, '').trim())
    .filter((line) => line.length > 0 && !/^Cloning into\s+['"].*['"]\.\.\.$/i.test(line))

  const cleanedText = cleanedLines.join('\n') || message.trim()

  // 1. Branch not found (check before generic "not found")
  if (/Remote branch\b.*\bnot found/i.test(cleanedText) || /couldn't find remote ref/i.test(cleanedText)) {
    return `未找到目标分支${branch ? ` (${branch})` : ''}，请检查分支名称是否正确。`
  }

  // 2. Authentication / SSH key / Host key failure
  if (
    /Authentication failed/i.test(cleanedText) ||
    /could not read Username/i.test(cleanedText) ||
    /Permission denied\s*\(publickey\)/i.test(cleanedText) ||
    /Host key verification failed/i.test(cleanedText)
  ) {
    return `仓库鉴权失败 (${repoUrl})：请检查 SSH 密钥配置、主机指纹信任或改用公开 HTTPS 地址。`
  }

  // 3. Repository not found or private repo without access
  if (
    /Repository not found/i.test(cleanedText) ||
    /\b404\b/.test(cleanedText) ||
    (/\bnot found\b/i.test(cleanedText) && !/Remote branch\b.*\bnot found/i.test(cleanedText))
  ) {
    return `无法访问仓库 (${repoUrl})：仓库不存在或为私有仓库未公开，请检查地址或仓库权限。`
  }

  // 4. Network timeout / DNS / connection failure
  if (
    /Could not resolve host/i.test(cleanedText) ||
    /Failed to connect/i.test(cleanedText) ||
    /Connection timed out/i.test(cleanedText) ||
    /timed out/i.test(cleanedText) ||
    /ETIMEDOUT/i.test(cleanedText) ||
    errObj?.killed === true
  ) {
    return `连接 Git 仓库超时或网络不可达 (${repoUrl})，请检查网络或代理设置后重试。`
  }

  // 5. Fallback: extract concise key error lines (<= 220 chars)
  const keyLines = cleanedLines.filter((line) => /^(?:fatal|error|remote|ssh):/i.test(line))
  const summarySource = (keyLines.length > 0 ? keyLines : cleanedLines).join(' ').replace(/\s+/g, ' ').trim()
  const fallback = summarySource || `Git 操作失败 (${repoUrl})`
  if (fallback.length > 220) {
    return `${fallback.slice(0, 217)}...`
  }
  return fallback
}

export async function installPluginFromGit(
  gitUrl: string,
  subPath: string,
  branch?: string,
  sourceMeta?: { sourceId?: string; marketUrl?: string }
): Promise<{ success: boolean; error?: string; pluginId?: string }> {
  // 临时目录名加随机后缀：同一毫秒内并发发起多次 Git 安装不会撞名。
  const tmpDir = join(
    app.getPath('temp'),
    `mir-plugin-git-${Date.now()}-${randomBytes(4).toString('hex')}`
  )
  let effectiveRepoUrl = gitUrl
  let effectiveBranch = branch?.trim() || ''
  let installingId: string | null = null
  try {
    const normalized = normalizeGitRepoUrl(gitUrl)
    effectiveRepoUrl = normalized.repoUrl
    effectiveBranch = branch?.trim() || normalized.inferredBranch || ''
    const effectiveSubPath = subPath?.trim() || normalized.inferredSubPath || ''

    // Shallow clone (with optional branch)
    const cloneArgs = ['clone', '--depth', '1']
    if (effectiveBranch) {
      cloneArgs.push('--branch', effectiveBranch)
    }
    cloneArgs.push(normalized.repoUrl, tmpDir)
    const gitEnv = buildGitNonInteractiveEnv()
    const gitBin = resolveExecutable('git', gitEnv) ?? 'git'
    await execAsync(gitBin, cloneArgs, {
      timeout: 120_000,
      env: gitEnv
    })

    // Resolve the plugin directory inside the cloned repo
    const pluginSrcDir = effectiveSubPath ? join(tmpDir, effectiveSubPath) : tmpDir
    if (!existsSync(pluginSrcDir)) {
      return { success: false, error: `Path "${effectiveSubPath}" not found in repository` }
    }

    // Validate plugin.json
    const manifestPath = join(pluginSrcDir, 'plugin.json')
    if (!existsSync(manifestPath)) {
      return { success: false, error: `plugin.json not found at "${effectiveSubPath || '/'}"` }
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
    if (!manifest.id) return { success: false, error: 'plugin.json missing "id" field' }
    if (!beginPluginInstall(manifest.id)) {
      const busy = pluginBusyReason(manifest.id)
      return {
        success: false,
        error: busy && busy !== 'install' ? `Plugin "${manifest.id}" is busy (${busy})` : `Plugin "${manifest.id}" is already being installed`
      }
    }
    installingId = manifest.id

    // Install: archive existing version (if any) and copy to plugins dir
    const pluginsDir = getPluginsDir()
    const destDir = join(pluginsDir, manifest.id)
    if (existsSync(destDir)) {
      await teardownPlugin(manifest.id)
      archiveCurrentPluginVersion(manifest.id, destDir, sourceMeta?.sourceId ? 'market-upgrade' : 'reinstall-git')
    }
    mkdirSync(pluginsDir, { recursive: true })
    cpSync(pluginSrcDir, destDir, { recursive: true })

    // Prepare dependencies (npm install) and build (npm run build) if needed
    await prepareInstalledPlugin(destDir, manifest)

    // Record state
    await withPluginStateLock(() => {
      const state = readPluginState()
      if (!state[manifest.id]) state[manifest.id] = {}
      state[manifest.id].enabled = true
      state[manifest.id].installedAt = new Date().toISOString()
      state[manifest.id].version = manifest.version
      state[manifest.id].source = {
        type: 'git',
        url: normalized.repoUrl,
        subPath: effectiveSubPath,
        ...(effectiveBranch ? { branch: effectiveBranch } : {}),
        ...(sourceMeta?.sourceId ? { marketSourceId: sourceMeta.sourceId } : {}),
        ...(sourceMeta?.marketUrl ? { marketUrl: sourceMeta.marketUrl } : {})
      }
      getStore().set('plugins', state)
      syncPluginMcpConfig()
    })

    // Hot activation on main process
    const installedRecord = discoverPlugins().find((r) => r.manifest.id === manifest.id)
    if (installedRecord) {
      try {
        await activatePluginMain(installedRecord)
      } catch (e) {
        console.error(`[plugins] Failed to activate ${manifest.id} after git install:`, e)
      }
    }

    notifyPluginsChanged({ action: 'install', pluginId: manifest.id })
    return { success: true, pluginId: manifest.id }
  } catch (e: unknown) {
    return { success: false, error: formatGitInstallError(e, effectiveRepoUrl, effectiveBranch || undefined) }
  } finally {
    if (installingId) endPluginInstall(installingId)
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true })
  }
}
