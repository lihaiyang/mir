<template>
  <SettingPage
    :title="t('settingsV2.nav.general')"
    :subtitle="t('settingsV2.general.subtitle')"
    :breadcrumbs="[{ label: t('settingsV2.groups.generalAppearance') }, { label: t('settingsV2.nav.general') }]"
    :compact="compact"
  >
    <SettingSection :title="t('settingsV2.general.regionSection')">
      <SettingRow
        setting-id="general.language"
        :label="t('settings.language')"
        :description="t('settingsV2.general.languageDesc')"
        :modified="settings.language !== defaults.language"
        resettable
        @reset="updateLanguage(defaults.language)"
      >
        <SettingSegmented
          :model-value="settings.language"
          :options="languageOptions"
          @update:model-value="updateLanguage"
        />
      </SettingRow>
    </SettingSection>

    <SettingSection :title="t('settingsV2.general.startupSection')">
      <SettingRow
        setting-id="general.startupPage"
        :label="t('settings.startupPage')"
        :description="t('settings.startupPageDesc')"
        :modified="settings.startupPage.mode !== defaults.startupPage.mode"
        resettable
        @reset="settingsStore.update({ startupPage: { ...defaults.startupPage } })"
      >
        <div class="gen-startup-controls">
          <select
            :value="settings.startupPage.mode"
            class="gen-select"
            @change="onStartupModeChange(($event.target as HTMLSelectElement).value as StartupPageMode)"
          >
            <option value="restore">{{ t('settings.startupRestore') }}</option>
            <option value="mir">{{ t('settings.startupMir') }}</option>
            <option value="project">{{ t('settings.startupProject') }}</option>
            <option value="browser">{{ t('settings.startupBrowser') }}</option>
            <option
              v-if="webPageStore.webPages.length > 0 || settings.startupPage.mode === 'webpage'"
              value="webpage"
            >{{ t('settings.startupWebpage') }}</option>
            <option
              v-if="globalPluginViews.length > 0 || settings.startupPage.mode === 'plugin'"
              value="plugin"
            >{{ t('settings.startupPlugin') }}</option>
            <option value="welcome">{{ t('settings.startupWelcome') }}</option>
          </select>

          <select
            v-if="settings.startupPage.mode === 'project'"
            :value="settings.startupPage.targetId || ''"
            class="gen-select"
            @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
          >
            <option value="">{{ t('settings.startupProjectDefault') }}</option>
            <option v-for="proj in projectStore.projects" :key="proj.id" :value="proj.id">
              {{ proj.name }}
            </option>
            <option
              v-if="settings.startupPage.targetId && !projectStore.projects.some(p => p.id === settings.startupPage.targetId)"
              :value="settings.startupPage.targetId"
              disabled
            >{{ t('settings.startupMissingTarget', { id: settings.startupPage.targetId }) }}</option>
          </select>

          <select
            v-else-if="settings.startupPage.mode === 'browser'"
            :value="settings.startupPage.targetId || PINNED_BROWSER_PROJECT_ID"
            class="gen-select"
            @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
          >
            <option :value="PINNED_BROWSER_PROJECT_ID">{{ t('settings.startupBrowserBuiltin') }}</option>
            <option v-for="bp in extraBrowserProjects" :key="bp.id" :value="bp.id">
              {{ bp.name }}
            </option>
            <option
              v-if="settings.startupPage.targetId && settings.startupPage.targetId !== PINNED_BROWSER_PROJECT_ID && !extraBrowserProjects.some(b => b.id === settings.startupPage.targetId)"
              :value="settings.startupPage.targetId"
              disabled
            >{{ t('settings.startupMissingTarget', { id: settings.startupPage.targetId }) }}</option>
          </select>

          <select
            v-else-if="settings.startupPage.mode === 'webpage'"
            :value="settings.startupPage.targetId || ''"
            class="gen-select"
            @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
          >
            <option v-if="webPageStore.webPages.length === 0" value="" disabled>
              {{ t('settings.startupWebpageEmpty') }}
            </option>
            <option v-for="wp in webPageStore.webPages" :key="wp.id" :value="wp.id">
              {{ wp.title }}
            </option>
            <option
              v-if="settings.startupPage.targetId && !webPageStore.webPages.some(w => w.id === settings.startupPage.targetId)"
              :value="settings.startupPage.targetId"
              disabled
            >{{ t('settings.startupMissingTarget', { id: settings.startupPage.targetId }) }}</option>
          </select>

          <select
            v-else-if="settings.startupPage.mode === 'plugin'"
            :value="settings.startupPage.targetId || ''"
            class="gen-select"
            @change="onStartupTargetChange(($event.target as HTMLSelectElement).value)"
          >
            <option v-if="globalPluginViews.length === 0 && !settings.startupPage.targetId" value="" disabled>
              {{ t('settings.startupPluginEmpty') }}
            </option>
            <option v-for="gv in globalPluginViews" :key="gv.id" :value="gv.id">
              {{ gv.label }}
            </option>
            <option
              v-if="settings.startupPage.targetId && !globalPluginViews.some(v => v.id === settings.startupPage.targetId)"
              :value="settings.startupPage.targetId"
              disabled
            >{{ t('settings.startupPluginDisabled', { id: settings.startupPage.targetId }) }}</option>
          </select>
        </div>
      </SettingRow>
    </SettingSection>

    <SettingSection :title="t('settingsV2.general.notificationsSection')">
      <SettingRow
        setting-id="general.showNotificationToasts"
        :label="t('settings.showNotificationToasts')"
        :description="t('settings.showNotificationToastsDesc')"
        :modified="settings.showNotificationToasts !== defaults.showNotificationToasts"
        resettable
        @reset="settingsStore.update({ showNotificationToasts: defaults.showNotificationToasts })"
      >
        <SettingSwitch
          :model-value="settings.showNotificationToasts"
          @update:model-value="(val) => settingsStore.update({ showNotificationToasts: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="general.defaultBrowser"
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
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore, type StartupPageMode } from '../../../stores/settings'
import { useProjectStore } from '../../../stores/projects'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../../../stores/browser'
import { useWebPageStore } from '../../../stores/webPages'
import { getAllGlobalViews } from '../../../plugins/registries'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'

defineProps<{ compact?: boolean }>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const projectStore = useProjectStore()
const browserStore = useBrowserStore()
const webPageStore = useWebPageStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

const isDefaultBrowser = ref(false)
const defaultBrowserFailed = ref(false)

const extraBrowserProjects = computed(() =>
  browserStore.projects.filter((bp) => bp.id !== PINNED_BROWSER_PROJECT_ID)
)

const globalPluginViews = computed(() =>
  getAllGlobalViews().map((v) => ({
    id: v.id,
    label: typeof v.label === 'function' ? v.label() : v.label
  }))
)

const languageOptions = computed(() => [
  { value: 'zh-CN' as const, label: t('settingsV2.language.zhCN') },
  { value: 'en' as const, label: t('settingsV2.language.en') }
])

function updateLanguage(val: 'zh-CN' | 'en') {
  locale.value = val
  void settingsStore.update({ language: val })
}

function onStartupModeChange(mode: StartupPageMode) {
  if (mode === 'project') {
    void settingsStore.update({ startupPage: { mode: 'project' } })
  } else if (mode === 'browser') {
    void settingsStore.update({ startupPage: { mode: 'browser', targetId: PINNED_BROWSER_PROJECT_ID } })
  } else if (mode === 'webpage') {
    const first = webPageStore.webPages[0]?.id
    void settingsStore.update({ startupPage: first ? { mode: 'webpage', targetId: first } : { mode: 'webpage' } })
  } else if (mode === 'plugin') {
    const first = globalPluginViews.value[0]?.id
    void settingsStore.update({ startupPage: first ? { mode: 'plugin', targetId: first } : { mode: 'plugin' } })
  } else {
    void settingsStore.update({ startupPage: { mode } })
  }
}

function onStartupTargetChange(val: string) {
  const mode = settings.value.startupPage.mode
  void settingsStore.update({
    startupPage: val ? { mode, targetId: val } : { mode }
  })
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
.gen-startup-controls {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}

.gen-select {
  min-width: 196px;
}
</style>
