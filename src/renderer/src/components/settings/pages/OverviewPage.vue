<template>
  <SettingPage
    :title="t('settingsV2.overview.title')"
    :subtitle="t('settingsV2.overview.subtitle')"
    width="wide"
    :compact="compact"
  >
    <template #actions>
      <button type="button" class="ov-action-btn" @click="refreshAll" :disabled="refreshing">
        <Icon name="refresh" :size="13" />
        <span>{{ t('common.refresh') }}</span>
      </button>
    </template>

    <!-- 5 Health Status Cards -->
    <div class="ov-grid">
      <OverviewHealthCard
        setting-id="overview.aiEngine"
        icon="cpu"
        :status="aiCardStatus"
        :status-label="aiCardStatusLabel"
        :title="t('settingsV2.overview.aiEngine')"
        :value="harnessModelLabel"
        :meta="harnessEndpointHint"
        @select="go('ai.models')"
      />

      <OverviewHealthCard
        setting-id="overview.mcpServers"
        icon="layers"
        :status="mcpCount > 0 ? 'online' : 'idle'"
        :status-label="mcpCount > 0 ? t('settingsV2.overview.configured') : t('settingsV2.overview.none')"
        :title="t('settingsV2.overview.mcpServers')"
        :value="t('settingsV2.overview.mcpCount', { count: mcpCount })"
        :meta="t('settingsV2.overview.agentsCount', { count: agentCount })"
        @select="go('ai.mcp')"
      />

      <OverviewHealthCard
        setting-id="overview.remoteChannels"
        icon="radio"
        :status="onlineChannelsCount > 0 ? 'online' : 'idle'"
        :status-label="onlineChannelsCount > 0
          ? t('settingsV2.overview.channelsOnline', { count: onlineChannelsCount })
          : t('settingsV2.overview.offline')"
        :title="t('settingsV2.overview.remoteChannels')"
        :value="onlineChannelsSummary"
        :meta="t('settingsV2.overview.remoteChannelsDesc')"
        @select="go('connect.remote')"
      />

      <OverviewHealthCard
        setting-id="overview.extensions"
        icon="plugin"
        :status="enabledPluginCount > 0 ? 'online' : 'idle'"
        :status-label="t('settingsV2.overview.enabledCount', { count: enabledPluginCount })"
        :title="t('settingsV2.overview.extensions')"
        :value="t('settingsV2.overview.pluginsTotal', { count: totalPluginCount })"
        :meta="t('settingsV2.overview.userscriptsCount', { count: userscriptsCount })"
        @select="go('extensions.plugins')"
      />

      <OverviewHealthCard
        setting-id="overview.appUpdate"
        icon="shield"
        :status="hasPendingUpdate ? 'warning' : 'online'"
        :status-label="hasPendingUpdate ? t('settingsV2.overview.updateReady') : t('settingsV2.overview.upToDate')"
        :title="t('settingsV2.overview.appUpdate')"
        :value="`v${appVersion || '—'}`"
        :meta="hotRuntime?.isHotUpdated
          ? t('updater.hotActiveTag', { shellVersion: hotRuntime.shellVersion })
          : (settingsStore.settings.autoUpdate ? t('settingsV2.overview.autoUpdateOn') : t('settingsV2.overview.autoUpdateOff'))"
        @select="go('system')"
      />
    </div>

    <!-- Quick Toggles -->
    <SettingSection
      :title="t('settingsV2.overview.quickTogglesTitle')"
      :subtitle="t('settingsV2.overview.quickTogglesSubtitle')"
    >
      <SettingRow
        setting-id="overview.theme"
        :label="t('settings.theme')"
        :description="t('settingsV2.overview.quickThemeDesc')"
      >
        <SettingSegmented
          :model-value="settingsStore.settings.theme"
          :options="[
            { value: 'dark', label: t('settings.dark') },
            { value: 'light', label: t('settings.light'), icon: 'sun' }
          ]"
          @update:model-value="(val) => settingsStore.update({ theme: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="overview.language"
        :label="t('settings.language')"
        :description="t('settingsV2.general.languageDesc')"
      >
        <SettingSegmented
          :model-value="settingsStore.settings.language"
          :options="languageOptions"
          @update:model-value="onLanguageChange"
        />
      </SettingRow>

      <SettingRow
        setting-id="overview.autoUpdate"
        :label="t('settings.autoUpdate')"
        :description="t('settingsV2.system.autoUpdateDesc')"
      >
        <SettingSwitch
          :model-value="settingsStore.settings.autoUpdate"
          @update:model-value="onAutoUpdateChange"
        />
      </SettingRow>

      <SettingRow
        setting-id="overview.toasts"
        :label="t('settings.showNotificationToasts')"
        :description="t('settings.showNotificationToastsDesc')"
      >
        <SettingSwitch
          :model-value="settingsStore.settings.showNotificationToasts"
          @update:model-value="(val) => settingsStore.update({ showNotificationToasts: val })"
        />
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../../../stores/settings'
import { useUIStore, type SettingsRoute } from '../../../stores/ui'
import { useAcpStore } from '../../../stores/acp'
import { useRemoteStore } from '../../../stores/remote'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import type { StatusPillKind } from '../ui/SettingStatusPill.vue'
import OverviewHealthCard from './OverviewHealthCard.vue'
import Icon from '../../ui/Icon.vue'

defineProps<{ compact?: boolean }>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const uiStore = useUIStore()
const acpStore = useAcpStore()
const remoteStore = useRemoteStore()

const refreshing = ref(false)
const appVersion = ref('')
const hotRuntime = ref<import('@shared/hotUpdate').HotRuntimeInfo | null>(null)
const hasPendingUpdate = ref(false)
const harnessModel = ref('')
const harnessApiBase = ref('')
const harnessHasKey = ref(false)
const totalPluginCount = ref(0)
const enabledPluginCount = ref(0)
const userscriptsCount = ref(0)

const mcpCount = computed(() => acpStore.config?.mcpServers?.length ?? 0)
// 概览计数 = 外部 ACP Agent 数 + 内置引擎（内置引擎不在 config.agents 里，但它始终可用）
const agentCount = computed(() => (acpStore.config?.agents?.length ?? 0) + 1)

const aiCardStatus = computed<StatusPillKind>(() => {
  if (harnessModel.value && harnessHasKey.value) return 'online'
  if (harnessModel.value) return 'warning'
  return 'idle'
})

const aiCardStatusLabel = computed(() => {
  if (harnessModel.value && harnessHasKey.value) return t('settingsV2.overview.ready')
  if (harnessModel.value) return t('settingsV2.overview.missingKey')
  return t('settingsV2.overview.unconfigured')
})

const harnessModelLabel = computed(() => harnessModel.value || t('settingsV2.overview.noDefaultModel'))
const harnessEndpointHint = computed(() => {
  if (!harnessApiBase.value) return t('settingsV2.overview.clickToConfigureAi')
  try {
    return new URL(harnessApiBase.value).host
  } catch {
    return harnessApiBase.value
  }
})

const onlineChannels = computed(() => {
  const names: string[] = []
  if (remoteStore.qqStatus.ready) names.push('QQ')
  if (remoteStore.feishuStatus.ready) names.push(t('settingsV2.overview.channelFeishu'))
  if (remoteStore.wechatStatus.ready) names.push(t('settingsV2.overview.channelWechat'))
  if (remoteStore.webStatus.running) names.push('Web')
  return names
})

const onlineChannelsCount = computed(() => onlineChannels.value.length)
const onlineChannelsSummary = computed(() =>
  onlineChannels.value.length > 0
    ? onlineChannels.value.join(' · ')
    : t('settingsV2.overview.noActiveChannel')
)

const languageOptions = computed(() => [
  { value: 'zh-CN' as const, label: t('settingsV2.language.zhCN') },
  { value: 'en' as const, label: t('settingsV2.language.en') }
])

function go(route: SettingsRoute) {
  uiStore.setSettingsRoute(route)
}

function onLanguageChange(val: 'zh-CN' | 'en') {
  locale.value = val
  void settingsStore.update({ language: val })
}

function onAutoUpdateChange(val: boolean) {
  void settingsStore.update({ autoUpdate: val })
  void window.electronAPI.setAutoUpdate?.(val).catch(() => {})
}

async function refreshAll() {
  refreshing.value = true
  try {
    const [ver, hot, upd, harness, plugins, scripts] = await Promise.allSettled([
      window.electronAPI.getVersion(),
      window.electronAPI.getHotRuntimeInfo?.(),
      window.electronAPI.getUpdaterInfo?.(),
      window.electronAPI.acpGetHarnessConfig?.(),
      window.electronAPI.pluginList?.(),
      window.electronAPI.userscriptsList?.()
    ])

    if (ver.status === 'fulfilled' && ver.value) appVersion.value = ver.value
    if (hot.status === 'fulfilled' && hot.value) hotRuntime.value = hot.value
    if (upd.status === 'fulfilled' && upd.value) {
      hasPendingUpdate.value = Boolean(upd.value.hasPendingUpdate)
    }
    if (harness.status === 'fulfilled' && harness.value) {
      const cfg = harness.value.config
      harnessModel.value = cfg?.model || ''
      harnessApiBase.value = cfg?.apiBase || ''
      harnessHasKey.value = Boolean(cfg?.apiKey && cfg.apiKey.trim())
    }
    if (plugins.status === 'fulfilled' && Array.isArray(plugins.value)) {
      totalPluginCount.value = plugins.value.length
      enabledPluginCount.value = plugins.value.filter((p) => p.enabled).length
    }
    if (scripts.status === 'fulfilled' && Array.isArray(scripts.value)) {
      userscriptsCount.value = scripts.value.length
    }
  } finally {
    refreshing.value = false
  }
}

onMounted(() => {
  void refreshAll()
})
</script>

<style scoped>
.ov-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
}

.ov-action-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ov-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 12px;
}

</style>
