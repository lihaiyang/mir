<template>
  <div class="settings-tab">
    <div class="settings-layout">
      <!-- Left sidebar navigation -->
      <aside class="settings-nav">
        <div class="settings-nav-search">
          <Icon name="search" :size="13" class="nav-search-icon" />
          <input
            v-model="navQuery"
            type="text"
            class="nav-search-input"
            :placeholder="t('settings.searchPlaceholder', 'Search settings…')"
          />
          <button v-if="navQuery" class="nav-search-clear" type="button" @click="navQuery = ''" :aria-label="t('settings.clearSearch')">
            <Icon name="x" :size="11" />
          </button>
        </div>

        <div class="settings-nav-groups">
          <div v-for="group in filteredNavGroups" :key="group.title" class="nav-group">
            <div class="nav-group-title">{{ group.title }}</div>
            <button
              v-for="sec in group.items"
              :key="sec.id"
              type="button"
              class="settings-nav-item"
              :class="{ active: activeSection === sec.id }"
              @click="activeSection = sec.id"
             :aria-label="sec.label">
              <Icon :name="sec.icon" :size="15" class="nav-item-icon" />
              <span class="nav-item-label">{{ sec.label }}</span>
            </button>
          </div>
        </div>

        <div class="settings-nav-footer">
          <span v-if="saved" class="settings-saved">
            <Icon name="check-circle" :size="12" />
            <span>{{ t('common.saved') }}</span>
          </span>
          <button class="st-reset" type="button" @click="resetDefaults" :aria-label="t('common.reset')">
            <Icon name="rotate" :size="12" />
            <span>{{ t('common.reset') }}</span>
          </button>
        </div>
      </aside>

      <!-- Right content area -->
      <main class="settings-content" :class="{ 'settings-content-flush': activeSection === 'plugins' }">
        <div v-if="activeSection !== 'plugins'" class="settings-container">
          <!-- Section header -->
          <header v-if="activeSection !== 'acp' && activeSection !== 'remote'" class="section-header">
            <h2 class="section-title">{{ currentSection?.label }}</h2>
          </header>

          <!-- Appearance -->
          <template v-if="activeSection === 'appearance'">
            <div class="settings-card">
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.language') }}</div>
                </div>
                <select v-model="draft.language" class="settings-select control-w-md">
                  <option value="en">English</option>
                  <option value="zh-CN">中文（简体）</option>
                </select>
              </div>

              <div class="settings-row settings-row-col">
                <div class="theme-section-head">
                  <div class="row-info">
                    <div class="row-label">{{ $t('settings.theme') }}</div>
                    <div class="row-desc">{{ $t('settings.themeDesc') }}</div>
                  </div>
                  <button
                    type="button"
                    class="theme-market-link"
                    @click="openThemeMarket"
                  >
                    <Icon name="plugin" :size="13" />
                    <span>{{ $t('settings.getMoreThemes') }}</span>
                  </button>
                </div>
                <div class="theme-grid" role="radiogroup" :aria-label="$t('settings.theme')">
                  <button
                    v-for="preset in allThemePresets"
                    :key="preset.id"
                    type="button"
                    role="radio"
                    :aria-checked="activeThemePresetId === preset.id"
                    class="theme-card"
                    :class="{ active: activeThemePresetId === preset.id }"
                    @click="selectThemePreset(preset)"
                  >
                    <div
                      class="theme-preview"
                      :style="{
                        background: preset.preview.bgSunken,
                        borderColor: preset.preview.border
                      }"
                    >
                      <div
                        class="theme-preview-sidebar"
                        :style="{
                          background: preset.preview.bgSecondary,
                          borderRightColor: preset.preview.border
                        }"
                      >
                        <span class="tp-dot" :style="{ background: preset.preview.accent }" />
                        <span class="tp-bar short" :style="{ background: preset.preview.text }" />
                        <span class="tp-bar" :style="{ background: preset.preview.text }" />
                      </div>
                      <div
                        class="theme-preview-editor"
                        :style="{ background: preset.preview.bgPrimary }"
                      >
                        <span class="tp-code" :style="{ background: preset.preview.syntax[0], width: '62%' }" />
                        <span class="tp-code" :style="{ background: preset.preview.syntax[1], width: '80%' }" />
                        <span class="tp-code" :style="{ background: preset.preview.syntax[2], width: '48%' }" />
                      </div>
                    </div>
                    <div class="theme-card-meta">
                      <div class="theme-card-head">
                        <span class="theme-card-name">{{ themePresetDisplayName(preset) }}</span>
                        <span class="theme-card-badges">
                          <span v-if="preset.source === 'plugin'" class="theme-card-badge market">
                            {{ $t('settings.themeMarketBadge') }}
                          </span>
                          <span class="theme-card-badge">
                            {{ preset.base === 'dark' ? $t('settings.dark') : $t('settings.light') }}
                          </span>
                        </span>
                      </div>
                      <div v-if="themePresetDisplayDesc(preset)" class="theme-card-desc">
                        {{ themePresetDisplayDesc(preset) }}
                      </div>
                    </div>
                    <span v-if="activeThemePresetId === preset.id" class="theme-card-check" aria-hidden="true">
                      <Icon name="check" :size="11" />
                    </span>
                  </button>
                </div>
              </div>

              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.accentColor', 'Accent Color') }}</div>
                </div>
                <div class="accent-swatches">
                  <button
                    v-for="sw in accentSwatches"
                    :key="sw.id"
                    type="button"
                    class="accent-swatch"
                    :class="{ active: (draft.accentColor || 'default') === sw.id }"
                    :style="{ '--swatch-color': sw.color }"
                    :title="sw.label"
                    :aria-label="sw.label"
                    @click="draft.accentColor = sw.id"
                  />
                </div>
              </div>

              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.uiFontSize') }}</div>
                </div>
                <input
                  type="number"
                  v-model.number="draft.fontSize"
                  min="10"
                  max="24"
                  class="settings-input control-w-sm"
                />
              </div>
            </div>

            <div class="settings-card">
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.startupPage') }}</div>
                  <div class="row-desc">{{ $t('settings.startupPageDesc') }}</div>
                </div>
                <div class="startup-page-controls">
                  <select
                    :value="draft.startupPage.mode"
                    class="settings-select control-w-md"
                    @change="onStartupModeChange(($event.target as HTMLSelectElement).value as StartupPageMode)"
                  >
                    <option value="restore">{{ $t('settings.startupRestore') }}</option>
                    <option value="mir">{{ $t('settings.startupMir') }}</option>
                    <option value="project">{{ $t('settings.startupProject') }}</option>
                    <option value="browser">{{ $t('settings.startupBrowser') }}</option>
                    <option
                      v-if="webPageStore.webPages.length > 0 || draft.startupPage.mode === 'webpage'"
                      value="webpage"
                    >{{ $t('settings.startupWebpage') }}</option>
                    <option
                      v-if="globalPluginViews.length > 0 || draft.startupPage.mode === 'plugin'"
                      value="plugin"
                    >{{ $t('settings.startupPlugin') }}</option>
                    <option value="welcome">{{ $t('settings.startupWelcome') }}</option>
                  </select>

                  <!-- Secondary target selector for project / browser / webpage / plugin -->
                  <select
                    v-if="draft.startupPage.mode === 'project'"
                    :value="draft.startupPage.targetId || ''"
                    class="settings-select control-w-md"
                    @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
                  >
                    <option value="">{{ $t('settings.startupProjectDefault') }}</option>
                    <option v-for="proj in projectStore.projects" :key="proj.id" :value="proj.id">
                      {{ proj.name }}
                    </option>
                    <option
                      v-if="draft.startupPage.targetId && !projectStore.projects.some(p => p.id === draft.startupPage.targetId)"
                      :value="draft.startupPage.targetId"
                      disabled
                    >{{ $t('settings.startupMissingTarget', { id: draft.startupPage.targetId }) }}</option>
                  </select>

                  <select
                    v-else-if="draft.startupPage.mode === 'browser'"
                    :value="draft.startupPage.targetId || PINNED_BROWSER_PROJECT_ID"
                    class="settings-select control-w-md"
                    @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
                  >
                    <option :value="PINNED_BROWSER_PROJECT_ID">{{ $t('settings.startupBrowserBuiltin') }}</option>
                    <option
                      v-for="bp in extraBrowserProjects"
                      :key="bp.id"
                      :value="bp.id"
                    >{{ bp.name }}</option>
                    <option
                      v-if="draft.startupPage.targetId && draft.startupPage.targetId !== PINNED_BROWSER_PROJECT_ID && !extraBrowserProjects.some(b => b.id === draft.startupPage.targetId)"
                      :value="draft.startupPage.targetId"
                      disabled
                    >{{ $t('settings.startupMissingTarget', { id: draft.startupPage.targetId }) }}</option>
                  </select>

                  <select
                    v-else-if="draft.startupPage.mode === 'webpage'"
                    :value="draft.startupPage.targetId || ''"
                    class="settings-select control-w-md"
                    @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
                  >
                    <option v-if="webPageStore.webPages.length === 0" value="" disabled>
                      {{ $t('settings.startupWebpageEmpty') }}
                    </option>
                    <option v-for="wp in webPageStore.webPages" :key="wp.id" :value="wp.id">
                      {{ wp.title }}
                    </option>
                    <option
                      v-if="draft.startupPage.targetId && !webPageStore.webPages.some(w => w.id === draft.startupPage.targetId)"
                      :value="draft.startupPage.targetId"
                      disabled
                    >{{ $t('settings.startupMissingTarget', { id: draft.startupPage.targetId }) }}</option>
                  </select>

                  <select
                    v-else-if="draft.startupPage.mode === 'plugin'"
                    :value="draft.startupPage.targetId || ''"
                    class="settings-select control-w-md"
                    @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
                  >
                    <option v-if="globalPluginViews.length === 0 && !draft.startupPage.targetId" value="" disabled>
                      {{ $t('settings.startupPluginEmpty') }}
                    </option>
                    <option v-for="gv in globalPluginViews" :key="gv.id" :value="gv.id">
                      {{ gv.label }}
                    </option>
                    <option
                      v-if="draft.startupPage.targetId && !globalPluginViews.some(v => v.id === draft.startupPage.targetId)"
                      :value="draft.startupPage.targetId"
                      disabled
                    >{{ $t('settings.startupPluginDisabled', { id: draft.startupPage.targetId }) }}</option>
                  </select>
                </div>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('updater.versionLabel') }}</div>
                  <div class="row-desc">
                    v{{ appVersion }}
                    <span v-if="hotRuntime?.isHotUpdated"> · {{ $t('updater.hotActiveTag', { shellVersion: hotRuntime.shellVersion }) }}</span>
                  </div>
                </div>
                <button class="btn-secondary" @click="checkUpdatesNow">{{ $t('updater.checkNow') }}</button>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.autoUpdate') }}</div>
                </div>
                <label class="toggle">
            <input role="switch" type="checkbox" v-model="draft.autoUpdate" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.showPanelIcons') }}</div>
                </div>
                <label class="toggle">
            <input role="switch" type="checkbox" v-model="draft.showPanelIcons" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.markdownPreview') }}</div>
                </div>
                <label class="toggle">
            <input role="switch" type="checkbox" v-model="draft.markdownPreview" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.showNotificationToasts') }}</div>
                  <div class="row-desc">{{ $t('settings.showNotificationToastsDesc') }}</div>
                </div>
                <label class="toggle">
                  <input role="switch" type="checkbox" v-model="draft.showNotificationToasts" />
                  <span class="toggle-track" />
                </label>
              </div>
            </div>
          </template>

          <!-- Terminal -->
          <template v-if="activeSection === 'terminal'">
            <div class="settings-card">
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.shellPath') }}</div>
                </div>
                <input
                  v-model="draft.terminalShell"
                  placeholder="/bin/zsh"
                  class="settings-input control-w-lg"
                />
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.terminalFontSize') }}</div>
                </div>
                <input
                  type="number"
                  v-model.number="draft.terminalFontSize"
                  min="8"
                  max="24"
                  class="settings-input control-w-sm"
                />
              </div>
            </div>
          </template>

          <!-- Editor -->
          <template v-if="activeSection === 'editor'">
            <div class="settings-card">
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.autoSave') }}</div>
                </div>
                <input
                  type="number"
                  v-model.number="draft.autoSaveInterval"
                  min="0"
                  max="60"
                  class="settings-input control-w-sm"
                />
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.wordWrap') }}</div>
                </div>
                <select v-model="draft.editorWordWrap" class="settings-select control-w-md">
                  <option value="off">{{ $t('settings.wordWrapOff') }}</option>
                  <option value="on">{{ $t('settings.wordWrapOn') }}</option>
                  <option value="wordWrapColumn">{{ $t('settings.wordWrapColumn') }}</option>
                  <option value="bounded">{{ $t('settings.wordWrapBounded') }}</option>
                </select>
              </div>
              <div
                v-if="draft.editorWordWrap === 'wordWrapColumn' || draft.editorWordWrap === 'bounded'"
                class="settings-row"
              >
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.wordWrapColumn') }}</div>
                </div>
                <input
                  type="number"
                  v-model.number="draft.editorWordWrapColumn"
                  min="20"
                  max="500"
                  class="settings-input control-w-sm"
                />
              </div>
            </div>
          </template>

          <!-- Git -->
          <template v-if="activeSection === 'git'">
            <div class="settings-card">
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.gitExecutablePath') }}</div>
                </div>
                <input
                  v-model="draft.gitExecutable"
                  placeholder="git"
                  class="settings-input control-w-lg"
                />
              </div>
            </div>
          </template>

          <!-- Browser -->
          <template v-if="activeSection === 'browser'">
            <div class="settings-card">
              <div class="settings-row settings-row-col">
                <div class="row-label">{{ $t('settings.browserHomeUrl') }}</div>
                <input
                  v-model="draft.browserHomeUrl"
                  :placeholder="$t('settings.browserHomeUrlPlaceholder')"
                  class="settings-input"
                />
                <div class="settings-presets">
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: !draft.browserHomeUrl }"
                    @click="draft.browserHomeUrl = ''"
                  >{{ $t('settings.builtinStartPage') }}</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.browserHomeUrl === 'https://www.google.com' }"
                    @click="draft.browserHomeUrl = 'https://www.google.com'"
                  >Google</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.browserHomeUrl === 'https://www.baidu.com' }"
                    @click="draft.browserHomeUrl = 'https://www.baidu.com'"
                  >Baidu</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.browserHomeUrl === 'https://www.bing.com' }"
                    @click="draft.browserHomeUrl = 'https://www.bing.com'"
                  >Bing</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.browserHomeUrl === 'https://github.com' }"
                    @click="draft.browserHomeUrl = 'https://github.com'"
                  >GitHub</button>
                </div>
              </div>

              <div class="settings-row settings-row-col">
                <div class="row-label">{{ $t('settings.searchEngine') }}</div>
                <input v-model="draft.defaultSearchEngine" class="settings-input" />
                <div class="settings-presets">
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.defaultSearchEngine === 'https://www.google.com/search?q=' }"
                    @click="draft.defaultSearchEngine = 'https://www.google.com/search?q='"
                  >Google</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.defaultSearchEngine === 'https://www.baidu.com/s?wd=' }"
                    @click="draft.defaultSearchEngine = 'https://www.baidu.com/s?wd='"
                  >Baidu</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.defaultSearchEngine === 'https://www.bing.com/search?q=' }"
                    @click="draft.defaultSearchEngine = 'https://www.bing.com/search?q='"
                  >Bing</button>
                  <button
                    type="button"
                    class="settings-preset-btn"
                    :class="{ active: draft.defaultSearchEngine === 'https://duckduckgo.com/?q=' }"
                    @click="draft.defaultSearchEngine = 'https://duckduckgo.com/?q='"
                  >DuckDuckGo</button>
                </div>
              </div>

              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.showBookmarksBar') }}</div>
                </div>
                <label class="toggle">
            <input role="switch" type="checkbox" v-model="draft.showBookmarksBar" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.openBookmarksInNewTab') }}</div>
                </div>
                <label class="toggle">
            <input role="switch" type="checkbox" v-model="draft.openBookmarksInNewTab" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.browserVerticalTabs') }}</div>
                </div>
                <label class="toggle">
                  <input role="switch" type="checkbox" v-model="draft.browserVerticalTabs" />
                  <span class="toggle-track" />
                </label>
              </div>
              <div class="settings-row">
                <div class="row-info">
                  <div class="row-label">{{ $t('settings.defaultBrowser') }}</div>
                  <div class="row-desc">{{ defaultBrowserFailed ? $t('settings.defaultBrowserFailed') : $t('settings.defaultBrowserDesc') }}</div>
                </div>
                <span v-if="isDefaultBrowser" class="settings-preset-btn active">{{ $t('settings.isDefaultBrowser') }}</span>
                <button v-else type="button" class="settings-preset-btn" @click="setAsDefaultBrowser">{{ $t('settings.setAsDefaultBrowser') }}</button>
              </div>
            </div>
          </template>

          <!-- Shortcuts -->
          <template v-if="activeSection === 'shortcuts'">
            <div class="settings-card">
              <div
                v-for="(_value, key) in draft.shortcuts"
                :key="key"
                class="settings-row"
              >
                <div class="row-info">
                  <div class="row-label">{{ shortcutLabel(key) }}</div>
                </div>
                <input
                  v-model="draft.shortcuts[key]"
                  class="settings-input shortcut-input control-w-md"
                />
              </div>
            </div>
          </template>

          <!-- ACP agents -->
          <template v-if="activeSection === 'acp'">
            <AcpSettingsSection />
          </template>

          <!-- Token stats -->
          <template v-if="activeSection === 'token-stats'">
            <TokenStatsSection />
          </template>

          <!-- Remote control (QQ Bot) -->
          <template v-if="activeSection === 'remote'">
            <RemoteSettingsSection />
          </template>
        </div>

        <!-- Plugins & Extensions (full-bleed) -->
        <template v-if="activeSection === 'plugins'">
          <PluginManager
            class="settings-plugin-manager"
            :initial-tab="pluginInitialTab"
            :initial-market-category="pluginInitialMarketCategory"
          />
        </template>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore, type Settings, type StartupPageMode } from '../stores/settings'
import { useProjectStore } from '../stores/projects'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useWebPageStore } from '../stores/webPages'
import { getAllGlobalViews } from '../plugins/registries'
import { resolveThemePreset, type ThemePreset } from '../themes/presets'
import { allThemePresets } from '../themes/registry'
import type { PluginManagerTab, PluginMarketCategory } from '../stores/ui'
import AcpSettingsSection from './AcpSettingsSection.vue'
import PluginManager from './PluginManager.vue'
import RemoteSettingsSection from './RemoteSettingsSection.vue'
import TokenStatsSection from './TokenStatsSection.vue'
import Icon from './ui/Icon.vue'

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const projectStore = useProjectStore()
const browserStore = useBrowserStore()
const webPageStore = useWebPageStore()

const draft = reactive<Settings>(JSON.parse(JSON.stringify(settingsStore.settings)))

const extraBrowserProjects = computed(() =>
  browserStore.projects.filter((bp) => bp.id !== PINNED_BROWSER_PROJECT_ID)
)

const globalPluginViews = computed(() =>
  getAllGlobalViews().map((v) => ({
    id: v.id,
    label: typeof v.label === 'function' ? v.label() : v.label
  }))
)

function onStartupModeChange(mode: StartupPageMode) {
  if (mode === 'project') {
    draft.startupPage = { mode: 'project' }
  } else if (mode === 'browser') {
    draft.startupPage = { mode: 'browser', targetId: PINNED_BROWSER_PROJECT_ID }
  } else if (mode === 'webpage') {
    const first = webPageStore.webPages[0]?.id
    draft.startupPage = first ? { mode: 'webpage', targetId: first } : { mode: 'webpage' }
  } else if (mode === 'plugin') {
    const first = globalPluginViews.value[0]?.id
    draft.startupPage = first ? { mode: 'plugin', targetId: first } : { mode: 'plugin' }
  } else {
    draft.startupPage = { mode }
  }
}

function onStartupTargetChange(val: string) {
  const mode = draft.startupPage.mode
  if (val) {
    draft.startupPage = { mode, targetId: val }
  } else {
    draft.startupPage = { mode }
  }
}
const saved = ref(false)
const navQuery = ref('')
let saveTimer: ReturnType<typeof setTimeout> | null = null

const isDefaultBrowser = ref(false)
const defaultBrowserFailed = ref(false)
const appVersion = ref('')
const hotRuntime = ref<import('@shared/hotUpdate').HotRuntimeInfo | null>(null)
void window.electronAPI.getVersion().then((v) => { appVersion.value = v }).catch(() => {})
void window.electronAPI.getHotRuntimeInfo?.().then((info) => { hotRuntime.value = info }).catch(() => {})
function checkUpdatesNow() {
  void window.electronAPI.checkForUpdates().catch(() => {})
}
void window.electronAPI.isDefaultBrowser().then((v) => { isDefaultBrowser.value = v }).catch(() => {})
async function setAsDefaultBrowser() {
  defaultBrowserFailed.value = false
  try {
    const res = await window.electronAPI.setAsDefaultBrowser()
    isDefaultBrowser.value = res.isDefault
    if (!res.ok && !res.isDefault) defaultBrowserFailed.value = true
  } catch {
    defaultBrowserFailed.value = true
  }
}

const activeThemePreset = computed(() =>
  resolveThemePreset(draft.themePreset, draft.theme)
)
const activeThemePresetId = computed(() => activeThemePreset.value.id)

function themePresetDisplayName(preset: ThemePreset): string {
  if (preset.nameKey) return t(preset.nameKey)
  if (locale.value === 'zh-CN' && preset.nameZh) return preset.nameZh
  return preset.name || preset.nameZh || preset.id
}

function themePresetDisplayDesc(preset: ThemePreset): string {
  if (preset.descKey) return t(preset.descKey)
  if (locale.value === 'zh-CN' && preset.descriptionZh) return preset.descriptionZh
  return preset.description || preset.descriptionZh || ''
}

function selectThemePreset(preset: ThemePreset) {
  draft.themePreset = preset.id
  draft.theme = preset.base
}

function openThemeMarket() {
  pluginInitialTab.value = 'market'
  pluginInitialMarketCategory.value = 'theme'
  activeSection.value = 'plugins'
  window.dispatchEvent(
    new CustomEvent('mir-plugin-manager-tab', { detail: { tab: 'market', category: 'theme' } })
  )
}

// Keep draft theme in sync when a market theme is applied or uninstalled from PluginManager
watch(
  () => [settingsStore.settings.themePreset, settingsStore.settings.theme] as const,
  ([presetId, base]) => {
    if (draft.themePreset === presetId && draft.theme === base) return
    suppressWatch = true
    draft.themePreset = presetId
    draft.theme = base
    setTimeout(() => { suppressWatch = false }, 50)
  }
)

const accentSwatches = computed<Array<{ id: NonNullable<Settings['accentColor']>; label: string; color: string }>>(() => [
  { id: 'default', label: t('settings.accentDefault'), color: activeThemePreset.value.preview.accent },
  { id: 'indigo', label: 'Indigo', color: '#4f46e5' },
  { id: 'emerald', label: 'Emerald', color: '#047857' },
  { id: 'rose', label: 'Rose', color: '#be123c' },
  { id: 'amber', label: 'Amber', color: '#b45309' }
])

interface NavItem {
  id: string
  label: string
  icon: string
}

const navGroups = computed<Array<{ title: string; items: NavItem[] }>>(() => [
  {
    title: t('settings.groupGeneral', 'General'),
    items: [
      { id: 'appearance', label: t('settings.appearance'), icon: 'sun' },
      { id: 'shortcuts', label: t('settings.shortcuts'), icon: 'command' }
    ]
  },
  {
    title: t('settings.groupWorkspace', 'Workspace'),
    items: [
      { id: 'editor', label: t('settings.editor'), icon: 'file-text' },
      { id: 'terminal', label: t('settings.terminal'), icon: 'terminal' },
      { id: 'git', label: t('settings.git'), icon: 'git-branch' },
      { id: 'browser', label: t('settings.browser'), icon: 'globe' }
    ]
  },
  {
    title: t('settings.groupExtensions', 'AI & Extensions'),
    items: [
      { id: 'acp', label: t('settings.acp'), icon: 'robot' },
      { id: 'token-stats', label: t('settings.tokenStats', 'Token 统计'), icon: 'activity' },
      { id: 'remote', label: t('settings.remote', 'Remote Control (QQ)'), icon: 'activity' },
      { id: 'plugins', label: t('settings.pluginsAndExtensions', 'Plugins & Extensions'), icon: 'plugin' }
    ]
  }
])

const filteredNavGroups = computed(() => {
  const q = navQuery.value.trim().toLowerCase()
  if (!q) return navGroups.value
  return navGroups.value
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => i.label.toLowerCase().includes(q) || i.id.toLowerCase().includes(q))
    }))
    .filter((g) => g.items.length > 0)
})

const activeSection = ref('appearance')
const pluginInitialTab = ref<PluginManagerTab>('installed')
const pluginInitialMarketCategory = ref<PluginMarketCategory>('all')

function onSwitchSection(event: Event): void {
  const section = (event as CustomEvent<string>).detail
  if (typeof section === 'string' && section) {
    if (section === 'userscripts') {
      pluginInitialTab.value = 'userscripts'
      activeSection.value = 'plugins'
      window.dispatchEvent(new CustomEvent('mir-plugin-manager-tab', { detail: 'userscripts' }))
      return
    }
    if (section === 'plugins') {
      pluginInitialTab.value = 'installed'
      activeSection.value = 'plugins'
      return
    }
    activeSection.value = section
  }
}
window.addEventListener('mir-settings-section', onSwitchSection)
onBeforeUnmount(() => {
  window.removeEventListener('mir-settings-section', onSwitchSection)
})

const currentSection = computed(() => {
  for (const g of navGroups.value) {
    const found = g.items.find((i) => i.id === activeSection.value)
    if (found) return found
  }
  return null
})

let suppressWatch = false

watch(draft, () => {
  if (suppressWatch) return
  scheduleSave()
}, { deep: true })

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(doSave, 300)
}

onBeforeUnmount(() => {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
})

async function doSave() {
  const prevAutoUpdate = settingsStore.settings.autoUpdate
  await settingsStore.update({ ...JSON.parse(JSON.stringify(draft)) })
  if (draft.autoUpdate !== prevAutoUpdate) {
    window.electronAPI.setAutoUpdate(draft.autoUpdate).catch(() => {})
  }
  saved.value = true
  setTimeout(() => { saved.value = false }, 2000)
}

function resetDefaults() {
  suppressWatch = true
  Object.assign(draft, JSON.parse(JSON.stringify(settingsStore.defaults)))
  setTimeout(() => { suppressWatch = false }, 50)
  scheduleSave()
}

function shortcutLabel(key: string): string {
  const labels: Record<string, string> = {
    newTab: t('settings.newTab'),
    closeTab: t('settings.closeTab'),
    nextTab: t('settings.nextTab'),
    prevTab: t('settings.prevTab'),
    commandPalette: t('settings.commandPalette'),
    settings: t('settings.title'),
    find: t('settings.find'),
    save: t('settings.save_')
  }
  return labels[key] || key
}
</script>

<style scoped>
.settings-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-primary);
}
.settings-layout {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* Sidebar */
.settings-nav {
  width: 220px;
  background: var(--bg-secondary);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
}
.settings-nav-search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 12px 10px 6px;
}
.nav-search-icon {
  position: absolute;
  left: 9px;
  color: var(--text-faint);
  pointer-events: none;
}
.nav-search-input {
  width: 100%;
  padding: 6px 26px 6px 28px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
}
.nav-search-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.nav-search-clear {
  position: absolute;
  right: 6px;
  color: var(--text-faint);
  padding: 2px;
  display: inline-flex;
}
.nav-search-clear:hover { color: var(--text-primary); }

.settings-nav-groups {
  flex: 1;
  overflow-y: auto;
  padding: 6px 10px;
}
.nav-group { margin-bottom: 14px; }
.nav-group-title {
  padding: 4px 10px 6px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.settings-nav-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 10px;
  margin-bottom: 2px;
  border-radius: var(--radius-md);
  cursor: pointer;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  text-align: left;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.settings-nav-item:hover { background: var(--bg-hover); color: var(--text-primary); }
.settings-nav-item.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}
.nav-item-icon { flex-shrink: 0; opacity: 0.85; }
.nav-item-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.settings-nav-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-top: 1px solid var(--border-hairline);
  min-height: 40px;
}
.settings-saved {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-xs);
  color: var(--text-success);
}
.st-reset {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-xs);
  border-radius: var(--radius-sm);
  cursor: pointer;
  padding: 4px 8px;
  color: var(--text-secondary);
}
.st-reset:hover { background: var(--bg-hover); color: var(--text-primary); }

/* Content area */
.settings-content {
  flex: 1;
  overflow-y: auto;
  padding: 24px 32px;
}
.settings-content-flush {
  padding: 0;
  overflow: hidden;
}
.settings-container {
  max-width: 720px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.section-header {
  padding-bottom: 4px;
}
.section-title {
  margin: 0;
  font-size: calc(var(--base-font-size) * 1.2);
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-primary);
}

/* Card & Rows */
.settings-card {
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
}
.settings-row + .settings-row {
  border-top: 1px solid var(--border-hairline);
}
.settings-row-col {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}
.row-info {
  flex: 1;
  min-width: 0;
}
.row-label {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
}

/* Controls */
.settings-input,
.settings-select {
  font-size: var(--text-sm);
  padding: 6px 10px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}
.settings-input:focus,
.settings-select:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.control-w-sm { width: 88px; text-align: right; }
.control-w-md { width: 170px; }
.control-w-lg { width: 240px; }
.startup-page-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.shortcut-input {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  text-align: center;
}

/* Theme preset 2x3 grid */
.row-desc {
  margin-top: 2px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.theme-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 4px;
}
.theme-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  text-align: left;
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease, transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.theme-card:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
  border-radius: var(--radius-md);
}
.theme-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent), 0 4px 14px var(--accent-soft);
  background: var(--bg-elevated);
}
.theme-preview {
  display: flex;
  height: 54px;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  overflow: hidden;
  padding: 4px;
  gap: 4px;
}
.theme-preview-sidebar {
  width: 28%;
  border-radius: 3px;
  border-right: 1px solid transparent;
  padding: 5px 4px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tp-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.tp-bar {
  height: 3px;
  width: 85%;
  border-radius: 2px;
  opacity: 0.32;
}
.tp-bar.short {
  width: 60%;
  opacity: 0.55;
}
.theme-preview-editor {
  flex: 1;
  border-radius: 3px;
  padding: 7px 6px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 5px;
}
.tp-code {
  display: block;
  height: 4px;
  border-radius: 2px;
  opacity: 0.92;
}
.theme-card-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.theme-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.theme-card-name {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.theme-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}
.theme-market-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--accent-strong);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.theme-market-link:hover {
  background: var(--accent-soft);
  border-color: var(--accent);
}
.theme-card-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.theme-card-badge.market {
  background: var(--accent-soft);
  color: var(--accent-strong);
  border-color: transparent;
}
.theme-card-badge {
  font-size: var(--text-3xs);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.theme-card-desc {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.theme-card-check {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--accent);
  color: var(--text-on-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: var(--shadow-1);
}

/* Segmented theme toggle */
.segmented {
  display: inline-flex;
  padding: 2px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
}
.seg-btn {
  padding: 4px 12px;
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  transition: all var(--transition-fast) ease;
}
.seg-btn:hover { color: var(--text-primary); }
.seg-btn.active {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}

/* Accent swatches */
.accent-swatches {
  display: flex;
  align-items: center;
  gap: 8px;
}
.accent-swatch {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--swatch-color);
  border: 2px solid transparent;
  transition: transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.accent-swatch:hover { transform: scale(1.1); }
.accent-swatch.active {
  box-shadow: 0 0 0 2px var(--bg-secondary), 0 0 0 4px var(--swatch-color);
}

/* Modern Toggle Switch */
.toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  flex-shrink: 0;
}
.toggle input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
}
.toggle-track {
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  position: relative;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.toggle-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--text-secondary);
  transition: transform var(--transition-fast) ease, background var(--transition-fast) ease;
}
.toggle input:checked + .toggle-track {
  background: var(--accent);
  border-color: var(--accent);
}
.toggle input:checked + .toggle-track::after {
  transform: translateX(16px);
  background: var(--text-on-accent);
}
.toggle input:focus-visible + .toggle-track {
  box-shadow: var(--focus-ring);
}

.settings-plugin-manager { height: 100%; }
.settings-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.settings-preset-btn {
  font-size: var(--text-xs);
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}
.settings-preset-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.settings-preset-btn.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent-strong);
  font-weight: 500;
}
</style>
