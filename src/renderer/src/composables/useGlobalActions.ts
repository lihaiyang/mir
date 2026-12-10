import {
  useUIStore,
  type PluginManagerTab,
  type PluginMarketCategory,
  type SettingsRoute
} from '../stores/ui'

// Settings and plugin manager are always opened as a unified floating overlay,
// regardless of the current mode (project / browser panel / standalone page).
export function openSettings(route?: SettingsRoute | string, highlightId?: string) {
  useUIStore().openSettings(route, highlightId)
}

export function openPluginManager(tab?: PluginManagerTab, category?: PluginMarketCategory) {
  const uiStore = useUIStore()
  // Only override the remembered tab/category when the caller asks for one, so
  // reopening the manager without arguments resumes where the user left off.
  if (tab) uiStore.setPluginManagerTab(tab)
  if (category) uiStore.setPluginMarketCategory(category)
  const targetRoute: SettingsRoute = tab === 'userscripts' ? 'extensions.userscripts' : 'extensions.plugins'
  uiStore.openSettings(targetRoute)
}

/**
 * 设置浮层是否「独占键盘」：模态时必须让 App 级全局快捷键整体让位，
 * 否则会和设置面板自己的快捷键打架（⌘K 搜索、Esc 关闭、⌘S 保存）。
 * 反例（真实 bug）：设置页按 ⌘S 除了保存设置，还会 dispatchEditorAction('editor-save')，
 * 把背景编辑器里的文件写盘并弹「Saved xxx」。
 *
 * live preview 下设置面板退化成右侧窄栏、主界面仍可交互，所以不算独占。
 */
export function settingsOverlayOwnsKeyboard(): boolean {
  const uiStore = useUIStore()
  return uiStore.overlayMode === 'settings' && !uiStore.settingsLivePreview
}

/**
 * 设置浮层是否开着（含 live preview 侧栏模式）。
 * 写盘类快捷键（编辑器保存 / 查找）只要浮层开着就不能打到背景编辑器。
 */
export function settingsOverlayIsOpen(): boolean {
  return useUIStore().overlayMode === 'settings'
}
