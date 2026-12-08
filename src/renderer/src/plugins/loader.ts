import type { PluginManifest } from '@shared/plugins'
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
import {
  registerTabType,
  unregisterTabType,
  registerRightPanel,
  unregisterRightPanel,
  registerGlobalView,
  unregisterGlobalView,
  setActiveGlobalViewId,
  getActiveGlobalViewId,
  type TabTypeRegistration,
  type RightPanelRegistration,
  type GlobalViewRegistration
} from './registries'
import { registerCommand, unregisterCommand } from '../composables/useCommandPalette'

interface LoadedPlugin {
  id: string
  deactivate?: () => void
}

const loaded = new Map<string, LoadedPlugin>()

function createContext(pluginId: string) {
  const registeredGlobalViewIds: string[] = []
  const registeredRightPanelIds: string[] = []
  const registeredTabTypes: string[] = []
  const registeredCommandIds: string[] = []

  const projectStore = useProjectStore()
  const tabStore = useTabStore()
  const settingsStore = useSettingsStore()
  const layoutStore = useLayoutStore()
  const browserStore = useBrowserStore()
  const webPageStore = useWebPageStore()
  const remoteStore = useRemoteStore()

  function activateGlobalView(viewId: string): void {
    remoteStore.deactivate()
    browserStore.deactivate()
    webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    layoutStore.rightCollapsed = true
    layoutStore.persist()
    setActiveGlobalViewId(viewId)
  }

  function notify(text: string, type: 'info' | 'success' | 'error' | 'warning' = 'info', duration?: number): void {
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type, text, duration } }))
  }

  async function addAndActivateProject(dirPath: string) {
    const cleanPath = String(dirPath || '').trim()
    if (!cleanPath) throw new Error('Project path is required')
    const existing = projectStore.projects.find((p) => p.path === cleanPath)
    const proj = existing ?? (await projectStore.addProject(cleanPath))
    setActiveGlobalViewId(null)
    remoteStore.deactivate()
    browserStore.deactivate()
    webPageStore.selectWebPage(null)
    await projectStore.setActiveProject(proj.id)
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

    setActiveGlobalViewId(null)
    remoteStore.deactivate()
    browserStore.deactivate()
    webPageStore.selectWebPage(null)
    await projectStore.setActiveProject(proj.id)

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
        registerGlobalView(reg)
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
        setActiveGlobalViewId(null)
        remoteStore.deactivate()
        browserStore.deactivate()
        webPageStore.selectWebPage(null)
        await projectStore.setActiveProject(proj.id)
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
      on: (channel: string, cb: (...args: unknown[]) => void) =>
        window.electronAPI.pluginOn(pluginId, channel, cb)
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
    _cleanup() {
      for (const id of registeredGlobalViewIds) unregisterGlobalView(id)
      for (const id of registeredRightPanelIds) unregisterRightPanel(id)
      for (const type of registeredTabTypes) unregisterTabType(type)
      for (const id of registeredCommandIds) unregisterCommand(id)
    }
  }
}

export async function initRendererPlugins(): Promise<void> {
  const plugins = (await window.electronAPI.pluginList()) as Array<{
    manifest: PluginManifest
    enabled: boolean
  }>

  for (const { manifest, enabled } of plugins) {
    if (!enabled || !manifest.main) continue
    await loadRendererPlugin(manifest)
  }
}

async function loadRendererPlugin(manifest: PluginManifest): Promise<void> {
  if (!manifest.main || loaded.has(manifest.id)) return
  try {
    const url = `mir-plugin://${manifest.id}/${manifest.main}`
    const mod = await import(/* @vite-ignore */ url)
    if (typeof mod.activate === 'function') {
      const ctx = createContext(manifest.id)
      const { _cleanup, ...publicCtx } = ctx
      await mod.activate(publicCtx)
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
          const cssUrl = `mir-plugin://${manifest.id}/${cssName}`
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
}

export async function reloadRendererPlugin(pluginId: string): Promise<void> {
  unloadRendererPlugin(pluginId)
  const plugins = (await window.electronAPI.pluginList()) as Array<{
    manifest: PluginManifest
    enabled: boolean
  }>
  const target = plugins.find((p) => p.manifest.id === pluginId && p.enabled && p.manifest.main)
  if (target) await loadRendererPlugin(target.manifest)
}
