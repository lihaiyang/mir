<template>
  <SettingPage
    :title="t('settingsV2.nav.browser')"
    :subtitle="t('settingsV2.browser.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.workspaceTools') },
      { label: t('settingsV2.nav.browser') }
    ]"
    :compact="compact"
  >
    <SettingSection :title="t('settingsV2.browser.startSection')">
      <SettingRow
        setting-id="browser.homeUrl"
        :label="t('settings.browserHomeUrl')"
        :description="t('settingsV2.browser.homeDesc')"
        vertical
        :modified="settings.browserHomeUrl !== defaults.browserHomeUrl"
        resettable
        @reset="settingsStore.update({ browserHomeUrl: defaults.browserHomeUrl })"
      >
        <input
          type="text"
          class="br-text"
          :value="settings.browserHomeUrl"
          :placeholder="t('settings.browserHomeUrlPlaceholder')"
          spellcheck="false"
          @change="onText('browserHomeUrl', $event)"
        />
        <div class="br-presets">
          <button
            v-for="preset in homePresets"
            :key="preset.label"
            type="button"
            class="br-preset"
            :class="{ active: settings.browserHomeUrl === preset.url }"
            @click="settingsStore.update({ browserHomeUrl: preset.url })"
          >{{ preset.label }}</button>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="browser.searchEngine"
        :label="t('settings.searchEngine')"
        :description="t('settingsV2.browser.searchEngineDesc')"
        vertical
        :modified="settings.defaultSearchEngine !== defaults.defaultSearchEngine"
        resettable
        @reset="settingsStore.update({ defaultSearchEngine: defaults.defaultSearchEngine })"
      >
        <input
          type="text"
          class="br-text"
          :value="settings.defaultSearchEngine"
          spellcheck="false"
          @change="onText('defaultSearchEngine', $event)"
        />
        <div class="br-presets">
          <button
            v-for="engine in searchEngines"
            :key="engine.label"
            type="button"
            class="br-preset"
            :class="{ active: settings.defaultSearchEngine === engine.url }"
            @click="settingsStore.update({ defaultSearchEngine: engine.url })"
          >{{ engine.label }}</button>
        </div>
      </SettingRow>
    </SettingSection>

    <SettingSection :title="t('settingsV2.browser.interfaceSection')">
      <SettingRow
        setting-id="browser.showBookmarksBar"
        :label="t('settings.showBookmarksBar')"
        :description="t('settingsV2.browser.bookmarksBarDesc')"
        :modified="settings.showBookmarksBar !== defaults.showBookmarksBar"
        resettable
        @reset="settingsStore.update({ showBookmarksBar: defaults.showBookmarksBar })"
      >
        <SettingSwitch
          :model-value="settings.showBookmarksBar"
          @update:model-value="(val) => settingsStore.update({ showBookmarksBar: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="browser.openBookmarksInNewTab"
        :label="t('settings.openBookmarksInNewTab')"
        :description="t('settingsV2.browser.bookmarksNewTabDesc')"
        :modified="settings.openBookmarksInNewTab !== defaults.openBookmarksInNewTab"
        resettable
        @reset="settingsStore.update({ openBookmarksInNewTab: defaults.openBookmarksInNewTab })"
      >
        <SettingSwitch
          :model-value="settings.openBookmarksInNewTab"
          @update:model-value="(val) => settingsStore.update({ openBookmarksInNewTab: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="browser.verticalTabs"
        :label="t('settings.browserVerticalTabs')"
        :description="t('settingsV2.browser.verticalTabsDesc')"
        :modified="settings.browserVerticalTabs !== defaults.browserVerticalTabs"
        resettable
        @reset="settingsStore.update({ browserVerticalTabs: defaults.browserVerticalTabs })"
      >
        <SettingSwitch
          :model-value="settings.browserVerticalTabs"
          @update:model-value="(val) => settingsStore.update({ browserVerticalTabs: val })"
        />
      </SettingRow>

      <SettingRow
        :label="t('settings.defaultBrowser')"
        :description="defaultBrowserFailed ? t('settings.defaultBrowserFailed') : t('settings.defaultBrowserDesc')"
      >
        <SettingStatusPill
          v-if="isDefaultBrowser"
          status="online"
          :label="t('settings.isDefaultBrowser')"
        />
        <button v-else type="button" class="btn-secondary" @click="setAsDefaultBrowser">
          {{ t('settings.setAsDefaultBrowser') }}
        </button>
      </SettingRow>
    </SettingSection>

    <SettingSection
      :title="t('settingsV2.browser.assistantLimitsSection')"
      :subtitle="t('settingsV2.browser.assistantLimitsSubtitle')"
    >
      <SettingRow
        setting-id="browser.mirWorkspaceMaxTabs"
        :label="t('settingsV2.browser.mirWorkspaceMaxTabs')"
        :description="t('settingsV2.browser.mirWorkspaceMaxTabsDesc')"
        :modified="settings.mirWorkspaceMaxTabs !== defaults.mirWorkspaceMaxTabs"
        resettable
        @reset="settingsStore.update({ mirWorkspaceMaxTabs: defaults.mirWorkspaceMaxTabs })"
      >
        <div class="br-num">
          <input
            type="number"
            class="br-num-input"
            :value="settings.mirWorkspaceMaxTabs"
            min="0"
            max="50"
            step="1"
            @change="onNumber('mirWorkspaceMaxTabs', $event, 0, 50)"
          />
          <span class="br-unit">{{ t('settingsV2.browser.tabsUnit') }}</span>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="browser.mirBgBrowserMaxWindows"
        :label="t('settingsV2.browser.mirBgBrowserMaxWindows')"
        :description="t('settingsV2.browser.mirBgBrowserMaxWindowsDesc')"
        :modified="settings.mirBgBrowserMaxWindows !== defaults.mirBgBrowserMaxWindows"
        resettable
        @reset="settingsStore.update({ mirBgBrowserMaxWindows: defaults.mirBgBrowserMaxWindows })"
      >
        <div class="br-num">
          <input
            type="number"
            class="br-num-input"
            :value="settings.mirBgBrowserMaxWindows"
            min="0"
            max="20"
            step="1"
            @change="onNumber('mirBgBrowserMaxWindows', $event, 0, 20)"
          />
          <span class="br-unit">{{ t('settingsV2.browser.windowsUnit') }}</span>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="browser.mirBgBrowserIdleMinutes"
        :label="t('settingsV2.browser.mirBgBrowserIdleMinutes')"
        :description="t('settingsV2.browser.mirBgBrowserIdleMinutesDesc')"
        :modified="settings.mirBgBrowserIdleMinutes !== defaults.mirBgBrowserIdleMinutes"
        resettable
        @reset="settingsStore.update({ mirBgBrowserIdleMinutes: defaults.mirBgBrowserIdleMinutes })"
      >
        <div class="br-num">
          <input
            type="number"
            class="br-num-input"
            :value="settings.mirBgBrowserIdleMinutes"
            min="0"
            max="240"
            step="1"
            @change="onNumber('mirBgBrowserIdleMinutes', $event, 0, 240)"
          />
          <span class="br-unit">{{ t('settingsV2.browser.minutesUnit') }}</span>
        </div>
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore, type Settings } from '../../../stores/settings'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'

defineProps<{ compact?: boolean }>()

const { t } = useI18n()
const settingsStore = useSettingsStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

const isDefaultBrowser = ref(false)
const defaultBrowserFailed = ref(false)

const homePresets = computed(() => [
  { label: t('settings.builtinStartPage'), url: '' },
  { label: 'Google', url: 'https://www.google.com' },
  { label: 'Baidu', url: 'https://www.baidu.com' },
  { label: 'Bing', url: 'https://www.bing.com' },
  { label: 'GitHub', url: 'https://github.com' }
])

const searchEngines = computed(() => [
  { label: 'Google', url: 'https://www.google.com/search?q=' },
  { label: 'Baidu', url: 'https://www.baidu.com/s?wd=' },
  { label: 'Bing', url: 'https://www.bing.com/search?q=' },
  { label: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' }
])

function onText(key: 'browserHomeUrl' | 'defaultSearchEngine', e: Event) {
  void settingsStore.update({ [key]: (e.target as HTMLInputElement).value.trim() } as Partial<Settings>)
}

function onNumber(
  key: 'mirWorkspaceMaxTabs' | 'mirBgBrowserMaxWindows' | 'mirBgBrowserIdleMinutes',
  e: Event,
  min: number,
  max: number
) {
  const raw = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  const clamped = Math.max(min, Math.min(max, Math.round(raw)))
  void settingsStore.update({ [key]: clamped } as Partial<Settings>)
}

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

onMounted(() => {
  void window.electronAPI.isDefaultBrowser().then((v) => { isDefaultBrowser.value = v }).catch(() => {})
})
</script>

<style scoped>
.br-text {
  width: 100%;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.br-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.br-preset {
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.br-preset:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.br-preset.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--text-accent);
  font-weight: 500;
}

.br-preset.active:not(:disabled):hover {
  background: var(--accent-soft);
  border-radius: var(--radius-sm);
}

.br-num {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.br-num-input {
  width: 84px;
  text-align: right;
}

.br-unit {
  font-size: var(--text-xs);
  color: var(--text-faint);
  min-width: 34px;
}
</style>
