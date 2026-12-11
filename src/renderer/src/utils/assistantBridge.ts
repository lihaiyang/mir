/**
 * 渲染进程 Mir 助理动作执行器：
 *
 * 接收主进程 `assistant:command` 指令，直接操作 Pinia Store、Monaco 编辑器、
 * 可见 xterm 终端与内置 <webview>，并将结果通过 `assistant:result` 回传。
 */
import * as monaco from 'monaco-editor'
import type { AssistantCommandRequest, AssistantCommandResult } from '@shared/assistant'
import { getRegistry } from '../composables/useCommandPalette'
import { openPluginManager, openSettings } from '../composables/useGlobalActions'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useLayoutStore } from '../stores/layout'
import { useProjectStore, MIR_WORKSPACE_PROJECT_ID } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useSettingsStore, type Settings } from '../stores/settings'
import { useTabStore } from '../stores/tabs'
import { useUIStore } from '../stores/ui'
import { useWebPageStore } from '../stores/webPages'
import { activateView } from './viewNavigation'

type WebviewEl = HTMLElement & {
  getURL?: () => string
  getTitle?: () => string
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>
}

let disposeListener: (() => void) | null = null

function activeProjectOrFirst() {
  const projectStore = useProjectStore()
  return projectStore.activeProject ?? projectStore.projects[0] ?? null
}

function findProject(target: string) {
  const projectStore = useProjectStore()
  const q = target.trim().toLowerCase()
  return (
    projectStore.projects.find((p) => p.id === target) ??
    projectStore.projects.find((p) => p.name.toLowerCase() === q) ??
    projectStore.projects.find((p) => p.path.toLowerCase() === q) ??
    null
  )
}

async function resolveTargetProject(projectIdParam: unknown) {
  const projectStore = useProjectStore()
  const rawId = typeof projectIdParam === 'string' ? projectIdParam.trim() : ''
  if (rawId === MIR_WORKSPACE_PROJECT_ID) {
    return await projectStore.ensureMirWorkspace()
  }
  if (rawId) {
    return findProject(rawId) ?? activeProjectOrFirst()
  }
  return activeProjectOrFirst()
}

function findActiveWebview(): WebviewEl | null {
  const nodes = Array.from(document.querySelectorAll('webview')) as WebviewEl[]
  for (const el of nodes) {
    const style = window.getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    if (style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0) {
      return el
    }
  }
  return nodes[0] ?? null
}

async function runAction(req: AssistantCommandRequest): Promise<unknown> {
  const projectStore = useProjectStore()
  const tabStore = useTabStore()
  const layout = useLayoutStore()
  const browserStore = useBrowserStore()
  const webPageStore = useWebPageStore()
  const remoteStore = useRemoteStore()
  const settingsStore = useSettingsStore()

  const p = req.params

  switch (req.action) {
    case 'get_state': {
      const projects = projectStore.projects.map((proj) => ({
        id: proj.id,
        name: proj.name,
        path: proj.path,
        active: proj.id === projectStore.activeProjectId,
        pinned: projectStore.isPinned(`project:${proj.id}`),
        tabs: tabStore.getAllTabs(proj.id).map((t) => ({
          id: t.id,
          // 全局编号：AI 一上来就能拿到 `#N`，后续浏览器工具按编号引用
          tabNo: t.tabNo ?? null,
          type: t.type,
          title: t.title,
          filePath: t.filePath,
          acpSessionId: t.acpSessionId
        }))
      }))
      return {
        remoteActive: remoteStore.active,
        browserActive: browserStore.active,
        selectedWebPageId: webPageStore.selectedWebPageId,
        activeProjectId: projectStore.activeProjectId,
        layout: {
          leftCollapsed: layout.leftCollapsed,
          rightCollapsed: layout.rightCollapsed,
          rightActivePanel: layout.rightActivePanel
        },
        projects
      }
    }

    case 'get_editor_context': {
      const editors = monaco.editor.getEditors()
      const focused = editors.find((e) => e.hasTextFocus()) ?? editors[0]
      if (!focused) return { active: false, message: '当前没有打开的 Monaco 编辑器' }
      const model = focused.getModel()
      const pos = focused.getPosition()
      const sel = focused.getSelection()
      const selectedText = model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : ''
      return {
        active: true,
        uri: model?.uri.toString() ?? '',
        line: pos?.lineNumber ?? 1,
        column: pos?.column ?? 1,
        selectedText
      }
    }

    case 'settings_get':
      return settingsStore.settings

    case 'settings_set': {
      const patch = (p.patch && typeof p.patch === 'object' ? p.patch : {}) as Partial<Settings>
      await settingsStore.update(patch)
      return settingsStore.settings
    }

    case 'switch_project': {
      const target = String(p.target || '')
      const proj = findProject(target)
      if (!proj) throw new Error(`未找到项目：${target}`)
      activateView({ kind: 'project', id: proj.id })
      return { id: proj.id, name: proj.name, path: proj.path }
    }

    case 'add_project': {
      const folderPath = String(p.path || '')
      const proj = await projectStore.addProject(folderPath)
      activateView({ kind: 'project', id: proj.id })
      return { id: proj.id, name: proj.name, path: proj.path }
    }

    case 'remove_project': {
      const proj = findProject(String(p.target || ''))
      if (!proj) throw new Error(`未找到项目：${String(p.target || '')}`)
      await projectStore.removeProject(proj.id)
      return { removed: proj.id, name: proj.name }
    }

    case 'rename_project': {
      const proj = findProject(String(p.target || ''))
      const name = String(p.name || '').trim()
      if (!proj) throw new Error(`未找到项目：${String(p.target || '')}`)
      if (!name) throw new Error('新名称不能为空')
      await projectStore.renameProject(proj.id, name)
      return { id: proj.id, name }
    }

    case 'pin_project': {
      const proj = findProject(String(p.target || ''))
      if (!proj) throw new Error(`未找到项目：${String(p.target || '')}`)
      const key = `project:${proj.id}`
      const wantPinned = typeof p.pinned === 'boolean' ? p.pinned : !projectStore.isPinned(key)
      if (projectStore.isPinned(key) !== wantPinned) {
        await projectStore.togglePin(key)
      }
      return { id: proj.id, pinned: projectStore.isPinned(key) }
    }

    case 'open_file': {
      const filePath = String(p.filePath || '')
      const line = typeof p.line === 'number' ? p.line : undefined
      const proj = await resolveTargetProject(p.projectId)
      if (!proj) throw new Error('当前没有可用的项目')
      if (p.focus === true) {
        activateView({ kind: 'project', id: proj.id })
      }
      const existing = tabStore.getAllTabs(proj.id).find((t) => t.type === 'file' && t.filePath === filePath)
      if (existing) {
        if (line) await tabStore.updateTab(proj.id, existing.id, { fileLine: line })
        await tabStore.setActiveTab(proj.id, existing.id)
        return { tabId: existing.id, projectId: proj.id, filePath, line }
      }
      const fileName = filePath.split(/[/\\]/).pop() || filePath
      const tab = await tabStore.addTab(proj.id, 'file', {
        title: fileName,
        filePath,
        ...(line ? { fileLine: line } : {})
      })
      return { tabId: tab.id, projectId: proj.id, filePath, line }
    }

    case 'open_diff': {
      const filePath = String(p.filePath || '')
      const staged = Boolean(p.staged)
      const proj = await resolveTargetProject(p.projectId)
      if (!proj) throw new Error('当前没有可用的项目')
      if (p.focus === true) {
        activateView({ kind: 'project', id: proj.id })
      }
      const tab = await tabStore.addTab(proj.id, 'diff', {
        diffFilePath: filePath,
        diffStaged: staged
      })
      return { tabId: tab.id, projectId: proj.id, filePath, staged }
    }

    case 'open_web': {
      const rawUrl = String(p.url || '').trim()
      if (!rawUrl) throw new Error('URL 不能为空')
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        throw new Error(`非法 URL：${rawUrl}`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}`)
      }
      const url = parsed.toString()
      const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : url
      const proj = await resolveTargetProject(p.projectId || MIR_WORKSPACE_PROJECT_ID)
      if (!proj) throw new Error('当前没有可用的项目')
      if (p.focus === true) {
        activateView({ kind: 'project', id: proj.id })
      }
      const existing = tabStore.getAllTabs(proj.id).find((t) => t.type === 'browser' && t.browserUrl === url)
      if (existing) {
        await tabStore.setActiveTab(proj.id, existing.id)
        return { tabId: existing.id, projectId: proj.id, url }
      }
      const tab = await tabStore.addTab(proj.id, 'browser', {
        title,
        browserUrl: url
      })
      return { tabId: tab.id, projectId: proj.id, url }
    }

    case 'tab_manage': {
      const op = String(p.op || 'list')
      const proj = await resolveTargetProject(p.projectId)
      if (!proj) throw new Error('当前没有可用的项目')

      if (op === 'list') {
        return {
          projectId: proj.id,
          activeTabId: tabStore.getActiveTabId(proj.id),
          tabs: tabStore.getAllTabs(proj.id)
        }
      }
      const tabId = String(p.tabId || '')
      if (op === 'activate') {
        if (!tabId) throw new Error('缺少 tabId')
        if (p.focus === true) {
          activateView({ kind: 'project', id: proj.id })
        }
        await tabStore.setActiveTab(proj.id, tabId)
        return { activated: tabId }
      }
      if (op === 'close') {
        if (!tabId) throw new Error('缺少 tabId')
        await tabStore.closeTab(proj.id, tabId)
        return { closed: tabId }
      }
      if (op === 'rename') {
        const title = String(p.title || '').trim()
        if (!tabId || !title) throw new Error('缺少 tabId 或 title')
        await tabStore.renameTab(proj.id, tabId, title)
        return { tabId, title }
      }
      if (op === 'split') {
        const direction = p.direction === 'vertical' ? 'vertical' : 'horizontal'
        const newGroupId = await tabStore.splitPane(proj.id, direction)
        return { newGroupId, direction }
      }
      throw new Error(`未知 tab_manage 操作：${op}`)
    }

    case 'set_layout': {
      if (typeof p.leftCollapsed === 'boolean') layout.leftCollapsed = p.leftCollapsed
      if (typeof p.rightCollapsed === 'boolean') layout.rightCollapsed = p.rightCollapsed
      if (
        p.rightActivePanel === 'files' ||
        p.rightActivePanel === 'git' ||
        p.rightActivePanel === 'search' ||
        p.rightActivePanel === 'acp'
      ) {
        layout.rightActivePanel = p.rightActivePanel
      }
      layout.persist()
      return {
        leftCollapsed: layout.leftCollapsed,
        rightCollapsed: layout.rightCollapsed,
        rightActivePanel: layout.rightActivePanel
      }
    }

    case 'ui_action': {
      const uiStore = useUIStore()
      const action = String(p.action || '')
      if (action === 'open_settings') {
        openSettings()
        const section = typeof p.section === 'string' ? p.section.trim() : ''
        if (section) {
          // Handled by the ui store's boot-time listener — no nextTick needed.
          window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: section }))
        }
        return { opened: 'settings', section: section || null }
      }
      if (action === 'open_plugins') {
        openPluginManager()
        return { opened: 'plugin-manager' }
      }
      if (action === 'close_overlay') {
        uiStore.closeOverlay()
        return { closed: true }
      }
      if (action === 'open_remote_panel') {
        activateView({ kind: 'mir' })
        return { opened: 'remote-panel' }
      }
      if (action === 'open_browser') {
        const bpId = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
        activateView({ kind: 'browser', id: bpId })
        return { opened: 'browser', projectId: bpId }
      }
      if (action === 'open_command_palette') {
        window.dispatchEvent(new CustomEvent('open-command-palette'))
        return { opened: 'command-palette' }
      }
      if (action === 'open_quick_open') {
        const cmd = getRegistry().find((c) => c.id === 'mir.quickOpen')
        if (!cmd) throw new Error('快速打开命令尚未注册')
        cmd.run()
        return { opened: 'quick-open' }
      }
      throw new Error(`未知 ui_action：${action}`)
    }

    case 'notify': {
      if (!settingsStore.settings.showNotificationToasts) {
        return { shown: false, suppressed: true }
      }
      const text = String(p.text || '')
      const type = p.type === 'success' || p.type === 'error' ? p.type : 'info'
      window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type, text } }))
      return { shown: true }
    }

    case 'terminal_list': {
      const list = projectStore.projects.flatMap((proj) =>
        tabStore
          .getAllTabs(proj.id)
          .filter((t) => t.type === 'terminal')
          .map((t) => ({
            tabId: t.id,
            title: t.title,
            projectId: proj.id,
            projectName: proj.name,
            cwd: t.terminalCwd || proj.path
          }))
      )
      return list
    }

    case 'terminal_exec': {
      const command = String(p.command || '').trim()
      if (!command) throw new Error('命令不能为空')
      const proj = await resolveTargetProject(p.projectId)
      if (!proj) throw new Error('当前没有可用的项目')

      if (p.focus === true) {
        activateView({ kind: 'project', id: proj.id })
      }

      const existing = tabStore.getAllTabs(proj.id).find((t) => t.type === 'terminal')
      const termTab = existing ?? (await tabStore.addTab(proj.id, 'terminal', { terminalCwd: proj.path }))
      await tabStore.setActiveTab(proj.id, termTab.id)

      if (!existing) {
        await new Promise((r) => setTimeout(r, 450))
      }
      window.electronAPI.ptyWrite(termTab.id, `${command}\n`)
      return { tabId: termTab.id, projectId: proj.id, command, status: 'sent' }
    }

    case 'terminal_close': {
      const tabId = String(p.tabId || '')
      if (!tabId) throw new Error('缺少 tabId')
      for (const proj of projectStore.projects) {
        const found = tabStore.getAllTabs(proj.id).find((t) => t.id === tabId && t.type === 'terminal')
        if (found) {
          await tabStore.closeTab(proj.id, tabId)
          return { closed: tabId }
        }
      }
      throw new Error(`未找到终端标签页：${tabId}`)
    }

    case 'browser_open': {
      const url = String(p.url || '').trim()
      if (!url) throw new Error('URL 不能为空')
      if (typeof p.projectId === 'string' && p.projectId.trim()) {
        const proj = await resolveTargetProject(p.projectId)
        if (!proj) throw new Error('当前没有可用的项目')
        activateView({ kind: 'project', id: proj.id })
        const existing = tabStore.getAllTabs(proj.id).find((t) => t.type === 'browser' && t.browserUrl === url)
        if (existing) {
          await tabStore.setActiveTab(proj.id, existing.id)
          return { tabId: existing.id, projectId: proj.id, url }
        }
        const tab = await tabStore.addTab(proj.id, 'browser', { title: url, browserUrl: url })
        return { tabId: tab.id, projectId: proj.id, url }
      }
      const bpId = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
      activateView({ kind: 'browser', id: bpId })
      const tab = browserStore.openTab(url)
      return { tabId: tab.id, url: tab.url }
    }

    case 'browser_read': {
      const wv = findActiveWebview()
      if (!wv || !wv.executeJavaScript) throw new Error('当前没有可见的内置浏览器网页')
      const url = wv.getURL?.() ?? ''
      const title = wv.getTitle?.() ?? ''
      const text = await wv.executeJavaScript(
        'document.body ? document.body.innerText.slice(0, 6000) : ""',
        false
      )
      return { url, title, text }
    }

    case 'browser_eval': {
      const code = String(p.code || '')
      const wv = findActiveWebview()
      if (!wv || !wv.executeJavaScript) throw new Error('当前没有可见的内置浏览器网页')
      const result = await wv.executeJavaScript(code, true)
      return { result }
    }

    case 'browser_tabs': {
      const op = String(p.op || 'list')
      const bpId = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
      if (op === 'list') {
        return {
          activeProjectId: bpId,
          activeTabId: browserStore.getActiveTabId(bpId),
          tabs: browserStore.getTabs(bpId)
        }
      }
      const tabId = String(p.tabId || '')
      if (!tabId) throw new Error('缺少 tabId')
      if (op === 'activate') {
        activateView({ kind: 'browser', id: bpId })
        browserStore.setActiveTab(tabId, bpId)
        return { activated: tabId }
      }
      if (op === 'close') {
        browserStore.closeTab(tabId, bpId)
        return { closed: tabId }
      }
      if (op === 'pin' || op === 'unpin') {
        browserStore.setTabPinned(tabId, op === 'pin', bpId)
        return { tabId, pinned: op === 'pin' }
      }
      if (op === 'set_vertical') {
        const vertical = Boolean(p.vertical)
        browserStore.setVerticalTabs(vertical, bpId)
        return { projectId: bpId, verticalTabs: vertical }
      }
      throw new Error(`未知 browser_tabs 操作：${op}`)
    }

    case 'browser_tab_pin': {
      const bpId = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
      const tabId = String(p.tabId || '')
      if (!tabId) throw new Error('缺少 tabId')
      const pinned = Boolean(p.pinned)
      browserStore.setTabPinned(tabId, pinned, bpId)
      return { tabId, pinned }
    }

    case 'browser_set_vertical': {
      const bpId = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
      const vertical = Boolean(p.vertical)
      browserStore.setVerticalTabs(vertical, bpId)
      return { projectId: bpId, verticalTabs: vertical }
    }

    case 'webpage_list':
      return webPageStore.webPages.map((w) => ({
        id: w.id,
        title: w.title,
        url: w.url,
        hasNotification: Boolean(w.hasNotification)
      }))

    case 'webpage_open': {
      const q = String(p.target || '').trim().toLowerCase()
      const wp =
        webPageStore.webPages.find((w) => w.id === p.target) ??
        webPageStore.webPages.find((w) => w.title.toLowerCase().includes(q)) ??
        webPageStore.webPages.find((w) => w.url.toLowerCase().includes(q))
      if (!wp) throw new Error(`未找到独立网页：${String(p.target || '')}`)
      activateView({ kind: 'webpage', id: wp.id })
      return { id: wp.id, title: wp.title, url: wp.url }
    }

    default:
      throw new Error(`未知动作：${req.action}`)
  }
}

export function initAssistantBridge(): void {
  if (disposeListener) return
  disposeListener = window.electronAPI.onAssistantCommand((req) => {
    void runAction(req)
      .then((data) => {
        const res: AssistantCommandResult = { requestId: req.requestId, ok: true, data }
        return window.electronAPI.sendAssistantResult(res)
      })
      .catch((err) => {
        const res: AssistantCommandResult = {
          requestId: req.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
        return window.electronAPI.sendAssistantResult(res)
      })
  })
  window.electronAPI.onAssistantToast((payload) => {
    const type = payload.level === 'success' || payload.level === 'error' ? payload.level : 'info'
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type, text: payload.text } }))
  })
}

export function disposeAssistantBridge(): void {
  disposeListener?.()
  disposeListener = null
}
