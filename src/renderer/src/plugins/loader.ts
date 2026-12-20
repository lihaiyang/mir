import type { LoadedPluginTheme, PluginManifest } from '@shared/plugins'
import * as Vue from 'vue'
import * as Pinia from 'pinia'
import * as VueI18n from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import i18n from '../i18n'
import { useTabStore } from '../stores/tabs'
import { useProjectStore } from '../stores/projects'
import { useSettingsStore } from '../stores/settings'
import { useLayoutStore } from '../stores/layout'
import { useBrowserStore } from '../stores/browser'
import { useWebPageStore } from '../stores/webPages'
import { useRemoteStore } from '../stores/remote'
import { activateView } from '../utils/viewNavigation'
import { registerPluginThemes, unregisterPluginThemes } from '../themes/registry'
import {
  registerTabType,
  unregisterTabType,
  registerRightPanel,
  unregisterRightPanel,
  registerGlobalView,
  unregisterGlobalView,
  getActiveGlobalViewId,
  getGlobalView,
  markRendererPluginsInitialized,
  type TabTypeRegistration,
  type RightPanelRegistration,
  type GlobalViewRegistration
} from './registries'
import { registerCommand, unregisterCommand } from '../composables/useCommandPalette'
import { autoOpenCommandId, isGlobalViewCoveredByPlugin } from './globalViewCommands'

interface LoadedPlugin {
  id: string
  deactivate?: () => void
}

const loaded = new Map<string, LoadedPlugin>()

function createContext(pluginId: string, pluginIcon?: string) {
  const registeredGlobalViewIds: string[] = []
  const registeredRightPanelIds: string[] = []
  const registeredTabTypes: string[] = []
  const registeredCommandIds: string[] = []
  const unsubscribers: Array<() => void> = []

  const projectStore = useProjectStore()
  const tabStore = useTabStore()
  const settingsStore = useSettingsStore()
  const layoutStore = useLayoutStore()
  const browserStore = useBrowserStore()
  const webPageStore = useWebPageStore()
  const remoteStore = useRemoteStore()

  function activateGlobalView(viewId: string): void {
    activateView({ kind: 'plugin', id: viewId })
  }

  function notify(text: string, type: 'info' | 'success' | 'error' | 'warning' = 'info', duration?: number): void {
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type, text, duration } }))
  }

  async function addAndActivateProject(dirPath: string) {
    const cleanPath = String(dirPath || '').trim()
    if (!cleanPath) throw new Error('Project path is required')
    const existing = projectStore.projects.find((p) => p.path === cleanPath)
    const proj = existing ?? (await projectStore.addProject(cleanPath))
    // 旧版插件会先写 `.mir/rules.md` 再登记项目（项目记录里没有 `remote`）：
    // 这里补一次锚点兜底解析，让远程身份**不重启就生效**（负缓存，重复调用不会重复解析）。
    if (!proj.remote) await projectStore.ensureAnchorRemote(proj).catch(() => null)
    activateView({ kind: 'project', id: proj.id })
    return proj
  }

  async function execInTerminal(projectId: string | undefined, command: string) {
    const cmd = String(command || '').trim()
    if (!cmd) throw new Error('Command is required')
    const proj =
      (projectId ? projectStore.projects.find((p) => p.id === projectId) : null) ??
      projectStore.activeProject ??
      projectStore.projects[0]
    if (!proj) throw new Error('No available project for terminal execution')

    activateView({ kind: 'project', id: proj.id })

    const existing = tabStore.getAllTabs(proj.id).find((t) => t.type === 'terminal')
    const termTab = existing ?? (await tabStore.addTab(proj.id, 'terminal', { terminalCwd: proj.path }))
    await tabStore.setActiveTab(proj.id, termTab.id)
    if (!existing) {
      await new Promise((r) => setTimeout(r, 450))
    }
    window.electronAPI.ptyWrite(termTab.id, `${cmd}\n`)
    return { tabId: termTab.id, projectId: proj.id, command: cmd }
  }

  return {
    commands: {
      register: (cmd: Parameters<typeof registerCommand>[0]) => {
        registeredCommandIds.push(cmd.id)
        registerCommand(cmd)
      },
      unregister: unregisterCommand
    },
    tabs: {
      registerType: (reg: TabTypeRegistration) => {
        registeredTabTypes.push(reg.type)
        registerTabType(reg)
      },
      unregisterType: (type: string) => unregisterTabType(type),
      add: (projectId: string, type: string, extra?: Record<string, unknown>) =>
        tabStore.addTab(projectId, type as any, extra as any)
    },
    panels: {
      registerRight: (reg: RightPanelRegistration) => {
        registeredRightPanelIds.push(reg.id)
        registerRightPanel(reg)
      },
      unregisterRight: (id: string) => unregisterRightPanel(id),
      registerGlobal: (reg: GlobalViewRegistration) => {
        registeredGlobalViewIds.push(reg.id)
        // 图标向后兼容：插件自己传的 icon（emoji 或图标名）优先；没传才用 manifest.icon
        registerGlobalView({ ...reg, icon: reg.icon || pluginIcon || 'plugin' })
      },
      unregisterGlobal: (id: string) => unregisterGlobalView(id),
      activateGlobal: activateGlobalView,
      getActiveGlobalId: () => getActiveGlobalViewId()
    },
    projects: {
      list: () => projectStore.projects,
      getActive: () => projectStore.activeProject,
      addAndActivate: addAndActivateProject,
      switchTo: async (projectIdOrPath: string) => {
        const proj =
          projectStore.projects.find((p) => p.id === projectIdOrPath || p.path === projectIdOrPath) ?? null
        if (!proj) return null
        activateView({ kind: 'project', id: proj.id })
        return proj
      }
    },
    terminal: {
      exec: execInTerminal,
      list: (projectId?: string) => {
        const list = projectId ? [projectStore.projects.find((p) => p.id === projectId)].filter(Boolean) : projectStore.projects
        return list.flatMap((proj) =>
          tabStore
            .getAllTabs(proj!.id)
            .filter((t) => t.type === 'terminal')
            .map((t) => ({ tabId: t.id, title: t.title, projectId: proj!.id, cwd: t.terminalCwd || proj!.path }))
        )
      }
    },
    notify,
    ipc: {
      invoke: (channel: string, ...args: unknown[]) =>
        window.electronAPI.pluginInvoke(pluginId, channel, ...args),
      send: (channel: string, ...args: unknown[]) =>
        window.electronAPI.pluginSend(pluginId, channel, ...args),
      on: (channel: string, cb: (...args: unknown[]) => void) => {
        const unsub = window.electronAPI.pluginOn(pluginId, channel, cb)
        unsubscribers.push(unsub)
        return unsub
      }
    },
    app: {
      vue: Vue,
      pinia: Pinia,
      i18n: { t: i18n.global.t.bind(i18n.global), instance: VueI18n },
      xterm: { Terminal, FitAddon, WebLinksAddon, SearchAddon },
      stores: {
        tabs: tabStore,
        projects: projectStore,
        settings: settingsStore,
        layout: layoutStore,
        browser: browserStore,
        webPages: webPageStore,
        remote: remoteStore
      }
    },
    logger: {
      info: (...args: unknown[]) => console.log(`[plugin:${pluginId}]`, ...args),
      warn: (...args: unknown[]) => console.warn(`[plugin:${pluginId}]`, ...args),
      error: (...args: unknown[]) => console.error(`[plugin:${pluginId}]`, ...args)
    },
    /**
     * 命令面板兜底：插件的全局视图必须能被命令面板搜到。
     *
     * 绝大多数插件自己会注册 `<viewId>.open` / `<viewId>:open` 命令，这里在 activate()
     * 跑完之后逐个检查 —— 判据**只认本插件（本 ctx）自己注册过的命令**，且要求
     * 全串匹配 `<viewId>.open` / `<viewId>:open`（见 globalViewCommands.ts）：
     * 旧判据 `registry.some(c => c.id.includes(viewId))` 会被非 open 命令
     * （`mir-mail.send`）或跨插件命令（`mir-mail-helper.open`）误命中而漏补。
     * 没覆盖的自动补一条 `打开插件面板：<label>`（id = mir.globalView.open.<viewId>，
     * 随插件卸载一起注销）。
     */
    _ensureGlobalViewCommands() {
      for (const viewId of registeredGlobalViewIds) {
        if (isGlobalViewCoveredByPlugin(viewId, registeredCommandIds)) continue
        const reg = getGlobalView(viewId)
        const rawLabel = reg ? (typeof reg.label === 'function' ? reg.label() : reg.label) : viewId
        const cmdId = autoOpenCommandId(viewId)
        registerCommand({
          id: cmdId,
          label: i18n.global.t('commandPalette.openGlobalView', { name: rawLabel }),
          group: i18n.global.t('commandPalette.groupPlugins'),
          icon: 'plugin',
          run: () => activateGlobalView(viewId)
        })
        registeredCommandIds.push(cmdId)
      }
    },
    _cleanup() {
      for (const unsub of unsubscribers) {
        try {
          unsub()
        } catch {
          /* ignore */
        }
      }
      unsubscribers.length = 0

      if (registeredTabTypes.length > 0) {
        const typeSet = new Set(registeredTabTypes)
        for (const proj of projectStore.projects) {
          for (const tab of tabStore.getAllTabs(proj.id)) {
            if (typeSet.has(tab.type)) {
              void tabStore.closeTab(proj.id, tab.id)
            }
          }
        }
      }

      if (registeredRightPanelIds.includes(layoutStore.rightActivePanel)) {
        layoutStore.rightActivePanel = 'files'
        layoutStore.persist()
      }

      for (const id of registeredGlobalViewIds) unregisterGlobalView(id)
      for (const id of registeredRightPanelIds) unregisterRightPanel(id)
      for (const type of registeredTabTypes) unregisterTabType(type)
      for (const id of registeredCommandIds) unregisterCommand(id)
    }
  }
}

export async function initRendererPlugins(): Promise<void> {
  try {
    const plugins = (await window.electronAPI.pluginList()) as Array<{
      manifest: PluginManifest
      enabled: boolean
      themes?: LoadedPluginTheme[]
    }>

    for (const { manifest, enabled, themes } of plugins) {
      if (!enabled) continue
      if (themes?.length) {
        registerPluginThemes(manifest.id, themes)
      }
      if (manifest.main) {
        await loadRendererPlugin(manifest)
      }
    }
  } finally {
    // 插件注册表就绪信号：LeftPane 只在此之后才清理残留的 pinnedPlugins，
    // 避免「插件还没加载完就按空注册表把用户的 pin 全清掉」。
    markRendererPluginsInitialized()
  }
}

async function loadRendererPlugin(manifest: PluginManifest): Promise<void> {
  if (!manifest.main || loaded.has(manifest.id)) return
  try {
    const cacheBust = `v=${encodeURIComponent(manifest.version)}&t=${Date.now()}`
    const url = `mir-plugin://${manifest.id}/${manifest.main}?${cacheBust}`
    const mod = await import(/* @vite-ignore */ url)
    if (typeof mod.activate === 'function') {
      const ctx = createContext(manifest.id, manifest.icon)
      const { _cleanup, _ensureGlobalViewCommands, ...publicCtx } = ctx
      await mod.activate(publicCtx)
      // 插件自己注册完命令后，给没有被任何命令覆盖的全局视图补一条「打开」命令
      _ensureGlobalViewCommands()
      loaded.set(manifest.id, {
        id: manifest.id,
        deactivate: () => {
          try {
            if (typeof mod.deactivate === 'function') mod.deactivate(publicCtx)
          } finally {
            _cleanup()
          }
        }
      })
      console.log(`[plugins] Loaded renderer entry: ${manifest.id}`)
    }

    // Inject CSS if present (Vite library mode outputs a separate .css file)
    if (!document.querySelector(`style[data-plugin="${manifest.id}"]`)) {
      const cssNames = [`${manifest.main.replace(/\.m?js$/i, '')}.css`, 'mir.css', 'style.css']
      for (const cssName of cssNames) {
        try {
          const cssUrl = `mir-plugin://${manifest.id}/${cssName}?${cacheBust}`
          const cssRes = await fetch(cssUrl)
          if (cssRes.ok) {
            const css = await cssRes.text()
            const style = document.createElement('style')
            style.setAttribute('data-plugin', manifest.id)
            style.textContent = css
            document.head.appendChild(style)
            break
          }
        } catch { /* try next */ }
      }
    }
  } catch (e) {
    console.error(`[plugins] Failed to load renderer ${manifest.id}:`, e)
  }
}

export function unloadRendererPlugin(pluginId: string): void {
  const entry = loaded.get(pluginId)
  if (entry) {
    try {
      entry.deactivate?.()
    } catch (e) {
      console.error(`[plugins] deactivate() threw for ${pluginId}:`, e)
    }
    loaded.delete(pluginId)
  }
  document.querySelectorAll(`style[data-plugin="${pluginId}"]`).forEach((el) => el.remove())
  unregisterPluginThemes(pluginId)
}

export async function reloadRendererPlugin(pluginId: string): Promise<void> {
  const settingsStore = useSettingsStore()
  const activePresetBefore = settingsStore.settings.themePreset
  const wasUsingThisPluginTheme = Boolean(
    activePresetBefore &&
      document.querySelector(
        `style[data-mir-theme-id="${CSS.escape(activePresetBefore)}"][data-mir-theme-plugin="${CSS.escape(pluginId)}"]`
      )
  )

  // Unload runtime entry & CSS without triggering theme fallback if we're about to reload
  const entry = loaded.get(pluginId)
  if (entry) {
    try {
      entry.deactivate?.()
    } catch (e) {
      console.error(`[plugins] deactivate() threw for ${pluginId}:`, e)
    }
    loaded.delete(pluginId)
  }
  document.querySelectorAll(`style[data-plugin="${pluginId}"]`).forEach((el) => el.remove())

  const plugins = (await window.electronAPI.pluginList()) as Array<{
    manifest: PluginManifest
    enabled: boolean
    themes?: LoadedPluginTheme[]
  }>
  const target = plugins.find((p) => p.manifest.id === pluginId && p.enabled)
  if (!target) {
    unregisterPluginThemes(pluginId)
    return
  }

  // Unregister old themes and register new themes; restore active preset if it still exists
  unregisterPluginThemes(pluginId)
  if (target.themes?.length) {
    registerPluginThemes(target.manifest.id, target.themes)
    if (wasUsingThisPluginTheme && activePresetBefore) {
      const stillExists = target.themes.some((th) => th.id === activePresetBefore)
      if (stillExists) {
        const matched = target.themes.find((th) => th.id === activePresetBefore)!
        await settingsStore.update({ themePreset: matched.id, theme: matched.base })
        settingsStore.applyTheme()
      }
    }
  }
  if (target.manifest.main) {
    await loadRendererPlugin(target.manifest)
  }
}
