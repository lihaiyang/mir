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
