import { ipcMain, dialog, shell, BrowserWindow, app } from 'electron'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as iconv from 'iconv-lite'
import * as jschardet from 'jschardet'
import { createPtyProcess, closePtyProcess, writePtyProcess, resizePtyProcess } from './pty'
import {
  closeRemoteTerminal,
  resizeRemoteTerminal,
  writeRemoteTerminal
} from './remote/remoteTerminal'
import { loadDocumentPreview } from './docPreview'
import { listPathMentions, type ListPathMentionsParams } from './pathMention'
import {
  runGitCommand,
  gitUnstageAll,
  gitDiscardFiles,
  gitResolveConflict,
  gitCommitAmend,
  gitUndoLastCommit,
  gitPullRebase,
  gitPushSetUpstream,
  gitDeleteBranch,
  gitRenameBranch,
  gitMergeBranch,
  gitMergeAbort,
  gitRebaseContinue,
  gitRebaseAbort,
  gitCherryPick,
  gitRevertCommit,
  gitCreateBranchAt,
  gitStashList,
  gitStashSave,
  gitStashApply,
  gitStashPopIndex,
  gitStashDrop,
  gitLogGraph,
  gitCommitFiles
} from './git'
import {
  startSearch,
  cancelSearch,
  replaceInFiles,
  listProjectFiles
} from './search'
import type { SearchFilesOptions, SearchOptions, SearchReplaceRequest } from '../shared/search'
import { checkForUpdateNow, applyUpdate, setAutoUpdate, getUpdaterInfo } from './updater'
import { getMirVersion, getHotRuntimeInfo } from './hotRuntime'
import { getStore } from './store'
import { registerAcpIpc } from './acp'
import { refreshAppMenu } from './appMenu'
import { applyGlobalProxy, testNetworkProxy } from './proxy'
import { applyAppIconSetting } from './appIcon'
import type { ScheduleCreateInput, ScheduleUpdateInput } from '../shared/schedules'
import {
  createSchedule,
  deleteSchedule,
  getScheduleWebhookInfo,
  listSchedules,
  registerAssistantIpc,
  triggerSchedule,
  updateSchedule
} from './assistant'
import { registerRemoteIpc } from './remote'
import { registerRemoteProjectIpc } from './remote/projectIpc'
import {
  isTrustedTabRegisterSender,
  registerTabTarget,
  unregisterTabTarget,
  type TabTargetInput
} from './assistant/tabTargets'
import { attachRegisteredTarget } from './assistant/browserInspector'
import { registerUserscriptIpc } from './userscripts-ipc'
import { registerBrowserDownloadIpc } from './browserDownloads'
import { registerSiteFaviconIpc } from './siteFavicon'
import { registerResourcesIpc } from './resources/ipc'
import {
  listPluginsForRenderer,
  setPluginEnabled,
  setSharedModuleKeys,
  installPluginFromDir,
  uninstallPlugin,
  getPluginsDirForRenderer,
  installPluginFromGit,
  syncPluginMcpConfig,
  listPluginVersions,
  switchPluginVersion,
  deletePluginVersion,
  reloadPlugin
} from './plugins'
import { getMarketSources, saveMarketSources, resetMarketSources, listMarketPlugins, installFromMarket } from './pluginMarket'
import type { PluginMarketEntry, PluginMarketSource } from '../shared/plugins'

/** showItemInFolder 的返回结构：显式告诉 renderer 是真打开了还是在哪一步失败。 */
export interface RevealResult {
  ok: boolean
  error?: 'invalid-path' | 'not-found'
  path?: string
  kind?: 'file' | 'directory'
}

/**
 * 把 renderer 传过来的路径归一化成绝对路径：展开 `~`、解 `file://`、还原百分号编码、
 * 相对路径按当前工作目录补齐。空串 / 非法输入返回 ''，调用方直接 return，避免裸调用 shell API。
 */
function normalizeUserPath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let value = raw.trim().replace(/^[`'"]+/, '').replace(/[`'"]+$/, '')
  if (!value) return ''
  if (value.startsWith('file://')) {
    try {
      const parsed = new URL(value)
      value = decodeURIComponent(parsed.pathname)
      if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1)
    } catch {
      value = value.slice('file://'.length)
    }
  }
  try {
    value = decodeURIComponent(value)
  } catch {
    /* 保留原样 */
  }
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2))
  return path.resolve(value)
}

/**
 * 只展开 `~/`（不做 resolve / 解码，不改变其他写法）：
 * renderer 拿不到 home 目录，`~/proj/a.ts` 这种会话里的写法只能在 main 侧展开，
 * 否则会开出一个读失败的标签。相对路径仍保持相对，语义不变。
 */
function expandHomePath(raw: string): string {
  if (typeof raw !== 'string') return ''
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2))
  return raw
}

/**
 * 注册全部主进程 IPC handler（app ready 后调用一次）。
 *
 * 注：主窗口 renderer 的 webContentsId（标签编号登记通道的唯一可信 sender）由
 * src/main/index.ts 通过 assistant/tabTargets.ts 的 setMainWindowWebContentsId 写入。
 */
export function setupIpcHandlers(): void {
  // --- Store ---
  ipcMain.handle('store:get', (_e, key: string) => getStore().get(key))
  ipcMain.handle('store:set', (_e, key: string, value: unknown) => {
    getStore().set(key, value)
    if (key === 'settings') {
      refreshAppMenu()
      void applyGlobalProxy()
      // 外观里的应用图标配色：幂等短路，值没变时不重复 setIcon
      applyAppIconSetting((value as { appIcon?: unknown } | undefined)?.appIcon)
    }
  })
  ipcMain.handle('proxy:test', (_e, config: unknown) => testNetworkProxy(config))
  ipcMain.handle('store:delete', (_e, key: string) => getStore().delete(key))

  // --- Dialog ---
  ipcMain.handle('dialog:openFolder', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory'] }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('dialog:openFolderAt', async (_e, defaultPath: string) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory'], defaultPath }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('dialog:showSaveDialog', async () => {
    const win = BrowserWindow.getFocusedWindow()
    if (!win) return null
    const result = await dialog.showSaveDialog(win, {
      title: 'Save File',
      filters: [{ name: 'All Files', extensions: ['*'] }]
    })
    return result.filePath ?? null
  })

  // --- File system ---
  ipcMain.handle('fs:readdir', async (_e, dirPath: string) => {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
      return entries.map(e => ({
        name: e.name,
        isDirectory: e.isDirectory(),
        isFile: e.isFile()
      }))
    } catch {
      return []
    }
  })

  ipcMain.handle('fs:readFile', async (_e, filePath: string, encoding?: string) => {
    // `~/...` 在这里展开（renderer 无 home 目录），否则点反引号里的 `~/proj/a.ts` 读不到文件。
    const buf = await fs.promises.readFile(expandHomePath(filePath))

    // UTF-8 BOM detection
    const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
    if (hasBom) {
      return { content: buf.subarray(3).toString('utf-8'), encoding: 'utf-8-bom' }
    }

    let detected = encoding
    if (!detected) {
      const res = jschardet.detect(buf)
      detected = res.encoding || 'utf-8'
      // Fallback ASCII-like detections to UTF-8 for reliability
      if (detected.toLowerCase() === 'ascii' || detected.toLowerCase() === 'iso-8859-1') {
        detected = 'utf-8'
      }
    }

    const content = iconv.decode(buf, detected)
    return { content, encoding: detected }
  })

  ipcMain.handle('fs:writeFile', async (_e, filePath: string, content: string, encoding?: string) => {
    const enc = encoding || 'utf-8'
    if (enc.toLowerCase() === 'utf-8-bom') {
      const bom = Buffer.from([0xEF, 0xBB, 0xBF])
      const body = Buffer.from(content, 'utf-8')
      await fs.promises.writeFile(filePath, Buffer.concat([bom, body]))
    } else {
      const buf = iconv.encode(content, enc)
      await fs.promises.writeFile(filePath, buf)
    }
  })

  ipcMain.handle('fs:exists', async (_e, p: string) => {
    if (typeof p !== 'string' || !p.trim()) return false
    return fs.existsSync(expandHomePath(p))
  })

  ipcMain.handle('fs:mkdir', async (_e, dirPath: string) => {
    await fs.promises.mkdir(dirPath, { recursive: true })
  })

  ipcMain.handle('fs:rename', async (_e, oldPath: string, newPath: string) => {
    await fs.promises.rename(oldPath, newPath)
  })

  ipcMain.handle('fs:delete', async (_e, p: string) => {
    const stat = await fs.promises.stat(p)
    if (stat.isDirectory()) {
      await fs.promises.rm(p, { recursive: true })
    } else {
      await fs.promises.unlink(p)
    }
  })

  // 去重用的路径归一化（realpath 解析符号链接 / macOS 的 /tmp -> /private/tmp）。
  // 失败（路径不存在）返回 null，由 renderer 回落到字符串归一比较。
  // 先按 fs:readFile 同口径展开 `~/`；length 帽：这是唯一没有长度校验的 fs IPC，
  // 超长/非法入参直接拒（与 fs:exists 面等价，不多给信息）。
  ipcMain.handle('fs:realpath', async (_e, p: string) => {
    if (typeof p !== 'string' || !p.trim() || p.length > 4096) return null
    try {
      return await fs.promises.realpath(expandHomePath(p))
    } catch {
      return null
    }
  })

  ipcMain.handle('fs:stat', async (_e, p: string) => {
    try {
      const s = await fs.promises.stat(p)
      return { mtime: s.mtimeMs, size: s.size, isDirectory: s.isDirectory() }
    } catch {
      return null
    }
  })

  ipcMain.handle('fs:listPathMentions', async (_e, params: ListPathMentionsParams) => {
    return listPathMentions(params ?? {})
  })

  ipcMain.handle('fs:previewDocument', async (_e, filePath: string) => {
    // 与 fs:readFile 同口径：`~/` 展开后再交给文档预览（pdf/doc/docx 直接读文件）。
    return loadDocumentPreview(expandHomePath(filePath))
  })

  ipcMain.handle('shell:openPath', async (_e, p: string) => {
    const target = normalizeUserPath(p)
    if (!target) return
    await shell.openPath(target)
  })

  ipcMain.handle('shell:openExternal', async (_e, url: string) => {
    if (typeof url !== 'string' || !url.trim()) return
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
    await shell.openExternal(parsed.toString())
  })

  // 会话里点「在访达中显示」时传进来的可能是幽灵路径（文件已删 / 相对路径 / ~ 开头），
  // 裸调用 showItemInFolder 在 macOS 上会静默什么都不做，Windows 上可能打开错误目录。
  // 这里只做「归一化 + 存在性 + 类型分流」，**不加项目根白名单**：
  // 会话里经常出现 /tmp、~/.mir、以及跨项目的绝对路径，加白名单会误伤合法用法。
  ipcMain.handle('shell:showItemInFolder', (_e, p: string): RevealResult => {
    const target = normalizeUserPath(p)
    if (!target) return { ok: false, error: 'invalid-path' }
    let stat: fs.Stats
    try {
      stat = fs.statSync(target)
    } catch {
      // 幽灵路径（会话里的文件已被删除 / 路径写错）显式返回错误，而不是静默什么都不做。
      return { ok: false, error: 'not-found', path: target }
    }
    // 目录用 openPath（showItemInFolder 传目录语义不符：会打开父目录并选中该目录）。
    if (stat.isDirectory()) {
      void shell.openPath(target)
      return { ok: true, path: target, kind: 'directory' }
    }
    shell.showItemInFolder(target)
    return { ok: true, path: target, kind: 'file' }
  })

  // --- PTY / Terminal ---
  ipcMain.handle('pty:create', async (e, id: string, cwd: string, shell?: string) => {
    // Pass the sender so the main process can tie the PTY's lifetime to the
    // renderer that owns it (kill on renderer/window destruction).
    return createPtyProcess(id, cwd, shell, e.sender)
  })

  ipcMain.on('pty:write', (_e, id: string, data: string) => {
    // 远程终端复用同一套数据管道：先问远程会话，未命中再回落本地 node-pty。
    if (writeRemoteTerminal(id, data)) return
    writePtyProcess(id, data)
  })

  ipcMain.handle('pty:resize', (_e, id: string, cols: number, rows: number) => {
    if (resizeRemoteTerminal(id, cols, rows)) return
    resizePtyProcess(id, cols, rows)
  })

  ipcMain.handle('pty:close', (_e, id: string) => {
    if (closeRemoteTerminal(id)) return
    closePtyProcess(id)
  })

  // --- Git ---
  ipcMain.handle('git:status', (_e, cwd: string) => runGitCommand(cwd, 'status'))
  ipcMain.handle('git:log', (_e, cwd: string) => runGitCommand(cwd, 'log'))
  ipcMain.handle('git:diff', (_e, cwd: string, file?: string) => runGitCommand(cwd, 'diff', file))
  ipcMain.handle('git:diffStaged', (_e, cwd: string, file?: string) => runGitCommand(cwd, 'diffStaged', file))
  ipcMain.handle('git:stage', (_e, cwd: string, file: string) => runGitCommand(cwd, 'stage', file))
  ipcMain.handle('git:unstage', (_e, cwd: string, file: string) => runGitCommand(cwd, 'unstage', file))
  ipcMain.handle('git:commit', (_e, cwd: string, message: string) => runGitCommand(cwd, 'commit', message))
  ipcMain.handle('git:pull', (_e, cwd: string) => runGitCommand(cwd, 'pull'))
  ipcMain.handle('git:push', (_e, cwd: string) => runGitCommand(cwd, 'push'))
  ipcMain.handle('git:fetch', (_e, cwd: string) => runGitCommand(cwd, 'fetch'))
  ipcMain.handle('git:branches', (_e, cwd: string) => runGitCommand(cwd, 'branches'))
  ipcMain.handle('git:checkout', (_e, cwd: string, branch: string) => runGitCommand(cwd, 'checkout', branch))
  ipcMain.handle('git:createBranch', (_e, cwd: string, name: string) => runGitCommand(cwd, 'createBranch', name))
  ipcMain.handle('git:stashPush', (_e, cwd: string, message: string) => runGitCommand(cwd, 'stashPush', message))
  ipcMain.handle('git:stashPop', (_e, cwd: string) => runGitCommand(cwd, 'stashPop'))
  ipcMain.handle('git:checkoutDiscard', (_e, cwd: string) => runGitCommand(cwd, 'checkoutDiscard'))
  ipcMain.handle('git:stageAll', (_e, cwd: string) => runGitCommand(cwd, 'stageAll'))
  ipcMain.handle('git:showFile', (_e, cwd: string, ref: string, file: string) => runGitCommand(cwd, 'showFile', `${ref}:${file}`))
  ipcMain.handle('git:unstageAll', (_e, cwd: string) => gitUnstageAll(cwd))
  ipcMain.handle('git:discardFiles', (_e, cwd: string, paths: string[]) => gitDiscardFiles(cwd, paths))
  ipcMain.handle('git:resolveConflict', (_e, cwd: string, filePath: string, choice: 'ours' | 'theirs' | 'both' | { content: string }) =>
    gitResolveConflict(cwd, filePath, choice)
  )
  ipcMain.handle('git:commitAmend', (_e, cwd: string, message: string) => gitCommitAmend(cwd, message))
  ipcMain.handle('git:undoLastCommit', (_e, cwd: string) => gitUndoLastCommit(cwd))
  ipcMain.handle('git:pullRebase', (_e, cwd: string) => gitPullRebase(cwd))
  ipcMain.handle('git:pushSetUpstream', (_e, cwd: string, branch?: string) => gitPushSetUpstream(cwd, branch))
  ipcMain.handle('git:deleteBranch', (_e, cwd: string, name: string, force?: boolean) => gitDeleteBranch(cwd, name, force))
  ipcMain.handle('git:renameBranch', (_e, cwd: string, oldName: string, newName: string) => gitRenameBranch(cwd, oldName, newName))
  ipcMain.handle('git:mergeBranch', (_e, cwd: string, name: string) => gitMergeBranch(cwd, name))
  ipcMain.handle('git:mergeAbort', (_e, cwd: string) => gitMergeAbort(cwd))
  ipcMain.handle('git:rebaseContinue', (_e, cwd: string) => gitRebaseContinue(cwd))
  ipcMain.handle('git:rebaseAbort', (_e, cwd: string) => gitRebaseAbort(cwd))
  ipcMain.handle('git:cherryPick', (_e, cwd: string, hash: string) => gitCherryPick(cwd, hash))
  ipcMain.handle('git:revertCommit', (_e, cwd: string, hash: string) => gitRevertCommit(cwd, hash))
  ipcMain.handle('git:createBranchAt', (_e, cwd: string, name: string, startPoint: string) => gitCreateBranchAt(cwd, name, startPoint))
  ipcMain.handle('git:stashList', (_e, cwd: string) => gitStashList(cwd))
  ipcMain.handle('git:stashSave', (_e, cwd: string, message: string, includeUntracked?: boolean) =>
    gitStashSave(cwd, message, includeUntracked)
  )
  ipcMain.handle('git:stashApply', (_e, cwd: string, index: number) => gitStashApply(cwd, index))
  ipcMain.handle('git:stashPopIndex', (_e, cwd: string, index: number) => gitStashPopIndex(cwd, index))
  ipcMain.handle('git:stashDrop', (_e, cwd: string, index: number) => gitStashDrop(cwd, index))
  ipcMain.handle('git:logGraph', (_e, cwd: string, query?: import('@shared/git').GitGraphQuery) => gitLogGraph(cwd, query))
  ipcMain.handle('git:commitFiles', (_e, cwd: string, hash: string) => gitCommitFiles(cwd, hash))

  // --- Search (streaming: results sent via search:results / search:complete events) ---
  ipcMain.on('search:start', (e, id: string, opts: SearchOptions) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (win) startSearch(id, opts, win)
  })
  ipcMain.on('search:cancel', (_e, id: string) => {
    cancelSearch(id)
  })
  ipcMain.handle('search:replace', (_e, req: SearchReplaceRequest) => replaceInFiles(req))
  ipcMain.handle('search:files', (_e, opts: SearchFilesOptions) => listProjectFiles(opts))

  // --- App ---
  ipcMain.handle('app:getVersion', () => getMirVersion())
  ipcMain.handle('app:getHotRuntimeInfo', () => getHotRuntimeInfo())
  ipcMain.handle('updater:getInfo', () => getUpdaterInfo())
  ipcMain.handle('app:getPath', (_e, name: 'home' | 'appData' | 'userData' | 'sessionData' | 'temp' | 'exe' | 'module' | 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos' | 'recent' | 'logs' | 'crashDumps') => app.getPath(name))
  ipcMain.handle('app:isDefaultBrowser', () => {
    return app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
  })
  ipcMain.handle('app:setAsDefaultBrowser', () => {
    const okHttp = app.setAsDefaultProtocolClient('http')
    const okHttps = app.setAsDefaultProtocolClient('https')
    const isDefault = app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
    return { ok: okHttp && okHttps, isDefault }
  })
  ipcMain.on('app:setBadgeCount', (_e, count: number) => {
    const n = Math.max(0, Math.floor(Number(count) || 0))
    if (process.platform === 'darwin') {
      app.dock?.setBadge(n > 0 ? (n > 999 ? '999+' : String(n)) : '')
    }
    try {
      app.setBadgeCount(n)
    } catch {
      // Some platforms/environments do not support setBadgeCount
    }
  })

  // --- Updater (macOS: download zip from GitHub Releases, silent replace on quit) ---
  ipcMain.handle('updater:check', async () => {
    await checkForUpdateNow(true)
  })
  ipcMain.handle('updater:apply', async () => {
    await applyUpdate()
  })
  ipcMain.handle('updater:setAutoUpdate', (_e, enabled: boolean) => {
    setAutoUpdate(enabled)
  })

  // --- Plugins ---
  ipcMain.handle('plugin:set-shared-keys', (_e, moduleName: string, keys: string[]) => {
    setSharedModuleKeys(moduleName, keys)
  })
  ipcMain.handle('plugin:list', () => listPluginsForRenderer())
  ipcMain.handle('plugin:enable', async (_e, pluginId: string) => {
    await setPluginEnabled(pluginId, true)
  })
  ipcMain.handle('plugin:disable', async (_e, pluginId: string) => {
    await setPluginEnabled(pluginId, false)
  })
  ipcMain.handle('plugin:install', async (_e, srcDir: string) => {
    const res = await installPluginFromDir(srcDir)
    if (res.success) syncPluginMcpConfig()
    return res
  })
  ipcMain.handle('plugin:uninstall', async (_e, pluginId: string) => {
    return uninstallPlugin(pluginId)
  })
  ipcMain.handle('plugin:plugins-dir', () => {
    return getPluginsDirForRenderer()
  })
  ipcMain.handle('plugin:install-git', async (_e, gitUrl: string, subPath: string, branch?: string) => {
    const res = await installPluginFromGit(gitUrl, subPath, branch)
    if (res.success) syncPluginMcpConfig()
    return res
  })
  ipcMain.handle('plugin:versions', (_e, pluginId: string) => listPluginVersions(pluginId))
  ipcMain.handle('plugin:switch-version', (_e, pluginId: string, versionKey: string) =>
    switchPluginVersion(pluginId, versionKey)
  )
  ipcMain.handle('plugin:delete-version', (_e, pluginId: string, versionKey: string) =>
    deletePluginVersion(pluginId, versionKey)
  )
  ipcMain.handle('plugin:reload', async (_e, pluginId: string) => reloadPlugin(pluginId))

  // --- Plugin Market ---
  ipcMain.handle('plugins:marketList', (_e, options?: { forceRefresh?: boolean; query?: string; tag?: string }) =>
    listMarketPlugins(options)
  )
  ipcMain.handle('plugins:marketSourcesGet', () => getMarketSources())
  ipcMain.handle('plugins:marketSourcesSave', (_e, sources: PluginMarketSource[]) => saveMarketSources(sources))
  ipcMain.handle('plugins:marketSourcesReset', () => resetMarketSources())
  ipcMain.handle('plugins:marketInstall', (_e, target: string | PluginMarketEntry) => installFromMarket(target))

  // --- ACP (Agent Client Protocol) ---
  registerAcpIpc()

  // --- Remote Control (QQ Bot etc.) ---
  registerRemoteIpc()

  // --- 真·远程项目（SSH 远程主机 / 容器内的目录） ---
  registerRemoteProjectIpc()

  // --- Mir Assistant Bridge ---
  registerAssistantIpc()

  // --- Mir 工作区：标签编号 #N → webContents 映射登记（渲染侧 dom-ready 时上报） ---
  // 只信任主窗口 renderer 的 sender（M2）：其他来源一律静默拒绝（返回 ok:false）。
  ipcMain.handle('assistant:tab-register', async (_e, target: TabTargetInput) => {
    if (!isTrustedTabRegisterSender(_e.sender)) return { no: null, ok: false }
    const res = registerTabTarget(target)
    // 首屏抓包（attach 标记）：AI 新建的标签先挂 about:blank，登记成功后主进程立刻
    // CDP 附着，并在本 IPC **返回前**等 Network.enable 就绪；渲染侧拿到返回值才放行首屏
    // 导航（见 renderer/utils/firstLoadAttachGate.ts）。不带标记的登记（用户自己开的标签）
    // 不附着，保持“首次 mir_browser_* 才按需 attach”。
    if (res.ok && target && target.attach === true) {
      const attached = await attachRegisteredTarget(target.webContentsId)
      return {
        ...res,
        attached: attached.attached,
        ...(attached.reason ? { attachError: attached.reason } : {})
      }
    }
    return res
  })
  ipcMain.handle('assistant:tab-unregister', (_e, no: number) => {
    if (!isTrustedTabRegisterSender(_e.sender)) return { ok: false }
    return unregisterTabTarget(no)
  })

  // --- Assistant Schedules & Webhooks ---
  ipcMain.handle('schedules:list', () => listSchedules())
  ipcMain.handle('schedules:create', (_e, input: ScheduleCreateInput) => createSchedule(input))
  ipcMain.handle('schedules:update', (_e, id: string, patch: ScheduleUpdateInput) => updateSchedule(id, patch))
  ipcMain.handle('schedules:delete', (_e, id: string) => deleteSchedule(id))
  ipcMain.handle('schedules:trigger', (_e, id: string, payload?: unknown) => triggerSchedule(id, payload))
  ipcMain.handle('schedules:webhookInfo', () => getScheduleWebhookInfo())

  // --- Userscripts (油猴脚本) ---
  registerUserscriptIpc()

  // --- Browser Downloads ---
  registerBrowserDownloadIpc()

  // --- 站点 favicon 兜底抓取（只取站点自身 origin 的 /favicon.ico，带磁盘缓存） ---
  registerSiteFaviconIpc()

  // --- 进程与存储管理器（只读视图） ---
  registerResourcesIpc()
}
