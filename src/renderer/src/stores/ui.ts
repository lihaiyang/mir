import { defineStore } from 'pinia'
import { ref } from 'vue'

export type OverlayMode = 'settings' | 'plugin-manager'
export type PluginManagerTab = 'installed' | 'market' | 'userscripts'

// Global UI state that is not tied to any single project. In particular, the
// settings / plugin-manager pages are ordinary project tabs under normal
// project mode, but the browser panel and standalone web-page modes have no
// active project at all, so they are rendered as a global overlay instead.
export const useUIStore = defineStore('ui', () => {
  const overlayMode = ref<OverlayMode | null>(null)
  const pluginManagerTab = ref<PluginManagerTab>('installed')

  function openOverlay(mode: OverlayMode, tab?: PluginManagerTab) {
    if (mode === 'plugin-manager' && tab) {
      pluginManagerTab.value = tab
    }
    overlayMode.value = mode
  }

  function setPluginManagerTab(tab: PluginManagerTab) {
    pluginManagerTab.value = tab
  }

  function closeOverlay() {
    overlayMode.value = null
  }

  return { overlayMode, pluginManagerTab, openOverlay, setPluginManagerTab, closeOverlay }
})
