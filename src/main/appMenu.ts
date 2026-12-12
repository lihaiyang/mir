import { app, Menu, MenuItemConstructorOptions } from 'electron'
import { buildAboutPanelOptions } from './aboutPanel'
import {
  buildMacAppMenuTemplate,
  formatUpdaterMenuState,
  resolveMenuLanguage,
  type AppMenuLanguage
} from './appMenuTemplate'
import { getHotRuntimeInfo, getMirVersion } from './hotRuntime'
import { getStore } from './store'
import {
  applyUpdate,
  checkForUpdateNow,
  hasPendingUpdate,
  openReleasesPage,
  type UpdaterEvent
} from './updater'

let lastUpdaterEvent: UpdaterEvent | null = null
let updaterLabel = ''
let updaterEnabled = true
let appMenu: Electron.Menu | null = null

function getAppLanguage(): AppMenuLanguage {
  try {
    return resolveMenuLanguage(getStore().get('settings'))
  } catch {
    return 'zh-CN'
  }
}

function buildDefaultMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { label: '文件', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function buildAppMenu(): void {
  if (process.platform !== 'darwin') return
  const language = getAppLanguage()
  const state = formatUpdaterMenuState(lastUpdaterEvent, getMirVersion(), language)
  updaterLabel = state.label
  updaterEnabled = state.enabled

  const template = buildMacAppMenuTemplate({
    appName: app.name,
    language,
    updaterLabel,
    updaterEnabled,
    onCheckForUpdates: () => {
      checkForUpdateNow(true).catch(() => {})
    },
    onOpenReleases: () => {
      openReleasesPage()
    },
    onRestart: () => {
      if (hasPendingUpdate()) {
        applyUpdate()
      } else {
        app.relaunch()
        app.quit()
      }
    }
  })
  appMenu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(appMenu)
}

function configureAboutPanel(): void {
  const hotInfo = getHotRuntimeInfo()
  app.setAboutPanelOptions(
    buildAboutPanelOptions({
      applicationName: app.name,
      version: hotInfo.version,
      shellVersion: hotInfo.shellVersion,
      isHotUpdated: hotInfo.isHotUpdated
    })
  )
}

export function setupMenu(): void {
  configureAboutPanel()
  if (process.platform === 'darwin') buildAppMenu()
  else buildDefaultMenu()
}

export function refreshAppMenu(): void {
  if (process.platform === 'darwin') buildAppMenu()
}

export function updateMenuForState(e: UpdaterEvent): void {
  if (process.platform !== 'darwin') return
  lastUpdaterEvent = e
  const next = formatUpdaterMenuState(e, getMirVersion(), getAppLanguage())
  if (next.label === updaterLabel && next.enabled === updaterEnabled) return
  updaterLabel = next.label
  updaterEnabled = next.enabled
  // Rebuild the whole menu — reliably updates when menu is closed.
  buildAppMenu()
  // Also try to mutate in place for when the menu is currently open.
  const item = appMenu?.getMenuItemById('updater')
  if (item) {
    item.label = next.label
    item.enabled = next.enabled
  }
}
