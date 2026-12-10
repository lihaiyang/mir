import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useLayoutStore } from '../stores/layout'
import { useProjectStore } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useSettingsStore } from '../stores/settings'
import { useWebPageStore } from '../stores/webPages'
import {
  getActiveGlobalViewId,
  getGlobalView,
  onGlobalViewRegistered,
  setActiveGlobalViewId
} from '../plugins/registries'

export type ActiveViewRef =
  | { kind: 'mir' }
  | { kind: 'plugin'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'browser'; id: string }
  | { kind: 'webpage'; id: string }
  | { kind: 'welcome' }

const LAST_ACTIVE_VIEW_KEY = 'lastActiveView'
const PLUGIN_WAIT_TIMEOUT_MS = 1500

// Remember right-pane collapse state before leaving project mode, matching
// the original LeftPane UX.
let rightCollapsedSnapshot = false
let userInteracted = false

function parseActiveViewRef(raw: unknown): ActiveViewRef | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  switch (obj.kind) {
    case 'mir':
      return { kind: 'mir' }
    case 'welcome':
      return { kind: 'welcome' }
    case 'plugin':
    case 'project':
    case 'browser':
    case 'webpage':
      if (typeof obj.id === 'string' && obj.id.trim()) {
        return { kind: obj.kind, id: obj.id }
      }
      return null
    default:
      return null
  }
}

export function deriveCurrentActiveView(): ActiveViewRef {
  const activeGlobalId = getActiveGlobalViewId()
  if (activeGlobalId) {
    return { kind: 'plugin', id: activeGlobalId }
  }
  const remoteStore = useRemoteStore()
  if (remoteStore.active) {
    return { kind: 'mir' }
  }
  const browserStore = useBrowserStore()
  if (browserStore.active && browserStore.activeProjectId) {
    return { kind: 'browser', id: browserStore.activeProjectId }
  }
  const webPageStore = useWebPageStore()
  if (webPageStore.selectedWebPageId) {
    return { kind: 'webpage', id: webPageStore.selectedWebPageId }
  }
  const projectStore = useProjectStore()
  if (projectStore.activeProjectId) {
    return { kind: 'project', id: projectStore.activeProjectId }
  }
  return { kind: 'welcome' }
}

function writeLastActiveView(ref: ActiveViewRef): void {
  void window.electronAPI.storeSet(LAST_ACTIVE_VIEW_KEY, ref).catch(() => {})
}

export function persistCurrentActiveView(): void {
  writeLastActiveView(deriveCurrentActiveView())
}

export function activateView(
  ref: ActiveViewRef,
  opts?: { persist?: boolean; userInitiated?: boolean }
): boolean {
  const projectStore = useProjectStore()
  const webPageStore = useWebPageStore()
  const browserStore = useBrowserStore()
  const remoteStore = useRemoteStore()
  const layout = useLayoutStore()

  // Validate target existence before mutating any state.
  if (ref.kind === 'plugin') {
    if (!getGlobalView(ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'project') {
    if (!projectStore.projects.some((p) => p.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'browser') {
    if (!browserStore.projects.some((bp) => bp.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  } else if (ref.kind === 'webpage') {
    if (!webPageStore.webPages.some((wp) => wp.id === ref.id)) {
      console.warn('[viewNavigation] target not found:', ref)
      return false
    }
  }

  if (opts?.userInitiated) {
    userInteracted = true
  }

  if (ref.kind === 'project') {
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    layout.rightCollapsed = rightCollapsedSnapshot
    void browserStore.deactivate()
    void projectStore.setActiveProject(ref.id)
    void webPageStore.selectWebPage(null)
    layout.persist()
  } else if (ref.kind === 'mir') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    remoteStore.activate()
  } else if (ref.kind === 'plugin') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    setActiveGlobalViewId(ref.id)
  } else if (ref.kind === 'browser') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
    void browserStore.activateProject(ref.id)
  } else if (ref.kind === 'webpage') {
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(ref.id)
    void projectStore.setActiveProject(null)
  } else {
    // welcome
    if (projectStore.activeProject) rightCollapsedSnapshot = layout.rightCollapsed
    layout.rightCollapsed = true
    layout.persist()
    remoteStore.deactivate()
    setActiveGlobalViewId(null)
    void browserStore.deactivate()
    void webPageStore.selectWebPage(null)
    void projectStore.setActiveProject(null)
  }

  if (opts?.persist !== false) {
    writeLastActiveView(ref)
  }
  return true
}

function applyFallbackView(): void {
  const projectStore = useProjectStore()
  const firstProject = projectStore.projects[0]
  if (firstProject && activateView({ kind: 'project', id: firstProject.id }, { persist: false })) {
    return
  }
  activateView({ kind: 'welcome' }, { persist: false })
}

export interface ResolveStartupViewOptions {
  /** Called right before waiting for plugins (only when target is a plugin view). */
  initPlugins?: () => Promise<void>
  /** Called when the initial startup view has been applied and main UI can be revealed. */
  onReady?: () => void
}

export async function resolveAndApplyStartupView(
  opts?: ResolveStartupViewOptions
): Promise<{ pluginsInitialized: boolean }> {
  const settingsStore = useSettingsStore()
  const projectStore = useProjectStore()
  const browserStore = useBrowserStore()
  const webPageStore = useWebPageStore()
  const layout = useLayoutStore()

  // Preserve the persisted right-pane state as the project-mode baseline so
  // switching from a non-project startup view into a project restores it.
  rightCollapsedSnapshot = layout.rightCollapsed

  // Backward-compatibility migration: if startupPage has not been explicitly
  // saved yet, check legacy remote config `launchIntoMir`.
  if (!settingsStore.hasStoredStartupPage) {
    try {
      const snap = await window.electronAPI.remoteGetState()
      if (snap?.config?.launchIntoMir) {
        await settingsStore.update({ startupPage: { mode: 'mir' } })
      }
    } catch {
      // ignore if remote service unavailable
    }
  }

  const cfg = settingsStore.settings.startupPage
  let targetRef: ActiveViewRef | null = null

  if (cfg.mode === 'restore') {
    const stored = await window.electronAPI.storeGet(LAST_ACTIVE_VIEW_KEY).catch(() => null)
    targetRef = parseActiveViewRef(stored)
    if (!targetRef) {
      // First-time upgrade: infer from legacy persisted store state.
      if (browserStore.active && browserStore.activeProjectId) {
        targetRef = { kind: 'browser', id: browserStore.activeProjectId }
      } else if (webPageStore.selectedWebPageId) {
        targetRef = { kind: 'webpage', id: webPageStore.selectedWebPageId }
      } else if (projectStore.activeProjectId) {
        targetRef = { kind: 'project', id: projectStore.activeProjectId }
      }
    }
  } else if (cfg.mode === 'mir') {
    targetRef = { kind: 'mir' }
  } else if (cfg.mode === 'welcome') {
    targetRef = { kind: 'welcome' }
  } else if (cfg.mode === 'project') {
    if (cfg.targetId && projectStore.projects.some((p) => p.id === cfg.targetId)) {
      targetRef = { kind: 'project', id: cfg.targetId }
    } else if (
      projectStore.activeProjectId &&
      projectStore.projects.some((p) => p.id === projectStore.activeProjectId)
    ) {
      targetRef = { kind: 'project', id: projectStore.activeProjectId }
    } else if (projectStore.projects[0]) {
      targetRef = { kind: 'project', id: projectStore.projects[0].id }
    }
  } else if (cfg.mode === 'browser') {
    if (cfg.targetId && browserStore.projects.some((bp) => bp.id === cfg.targetId)) {
      targetRef = { kind: 'browser', id: cfg.targetId }
    } else {
      targetRef = { kind: 'browser', id: PINNED_BROWSER_PROJECT_ID }
    }
  } else if (cfg.mode === 'webpage') {
    if (cfg.targetId && webPageStore.webPages.some((wp) => wp.id === cfg.targetId)) {
      targetRef = { kind: 'webpage', id: cfg.targetId }
    } else if (webPageStore.webPages[0]) {
      targetRef = { kind: 'webpage', id: webPageStore.webPages[0].id }
    }
  } else if (cfg.mode === 'plugin') {
    if (cfg.targetId) {
      targetRef = { kind: 'plugin', id: cfg.targetId }
    }
  }

  let pluginsInitialized = false

  if (targetRef && targetRef.kind === 'plugin') {
    const pluginViewId = targetRef.id
    if (opts?.initPlugins) {
      try {
        await opts.initPlugins()
      } catch (err) {
        console.error('[viewNavigation] initPlugins failed during startup:', err)
      }
      pluginsInitialized = true
    }

    if (activateView(targetRef, { persist: false })) {
      opts?.onReady?.()
      return { pluginsInitialized }
    }

    // Plugin view not yet registered: reveal fallback immediately so initial
    // paint is never blocked, and listen in the background for up to 1500ms.
    applyFallbackView()
    opts?.onReady?.()

    let cleanedUp = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unsub()
    }
    const unsub = onGlobalViewRegistered((registeredId) => {
      if (registeredId !== pluginViewId) return
      cleanup()
      if (!userInteracted) {
        activateView({ kind: 'plugin', id: pluginViewId }, { persist: false })
      }
    })
    // Re-check immediately in case it registered between check and subscribe.
    if (getGlobalView(pluginViewId)) {
      cleanup()
      if (!userInteracted) {
        activateView({ kind: 'plugin', id: pluginViewId }, { persist: false })
      }
    } else {
      timer = setTimeout(() => {
        cleanup()
      }, PLUGIN_WAIT_TIMEOUT_MS)
    }

    return { pluginsInitialized }
  }

  // Non-plugin target: apply immediately without waiting for initRendererPlugins().
  if (!targetRef || !activateView(targetRef, { persist: false })) {
    applyFallbackView()
  }
  opts?.onReady?.()
  return { pluginsInitialized }
}
