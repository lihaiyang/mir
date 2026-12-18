<!--
  [Phase2-C] 本地 Web 控制台面板（局域网 HTTP/WS + 一次性 Token + 二维码）。
  覆盖旧 RemoteSettingsSection 的 Web 卡全部能力：启动 / 停止 / 轮换 Token /
  局域网地址展示 / 复制带 Token 链接 / 二维码 / 已连接手机端台数。
-->
<template>
  <SettingSection
    :title="t('settingsV2.remote.webSectionTitle')"
    :subtitle="t('remote.webDesc')"
  >
    <template #actions>
      <SettingStatusPill :status="webState.status" :label="webState.label" size="sm" />
    </template>

    <div class="rpanel">
      <RemoteQrBox
        v-if="web.running && web.qr"
        :src="web.qr"
        :alt="t('settingsV2.remote.webQrAlt')"
        :tip="t('settingsV2.remote.webQrTip')"
      />

      <RemoteInfoGrid v-if="web.running" :items="infoItems" />

      <RemoteNotice v-if="web.error" tone="error">{{ web.error }}</RemoteNotice>
      <RemoteNotice v-if="!web.running">{{ t('settingsV2.remote.webHintLocal') }}</RemoteNotice>

      <div class="rpanel-actions">
        <template v-if="web.running">
          <RemoteActionButton variant="primary" @click="copyWebUrl">
            {{ copiedWeb ? t('settingsV2.remote.webCopiedLink') : t('settingsV2.remote.webCopyLink') }}
          </RemoteActionButton>
          <RemoteActionButton :disabled="busy" @click="rotateToken">
            {{ t('settingsV2.remote.webRotateToken') }}
          </RemoteActionButton>
          <RemoteActionButton variant="danger" :disabled="busy" @click="stopWeb">
            {{ t('settingsV2.remote.webStop') }}
          </RemoteActionButton>
        </template>

        <RemoteActionButton
          v-else
          variant="primary"
          :disabled="busy || web.phase === 'starting'"
          @click="startWeb"
        >{{ startLabel }}</RemoteActionButton>
      </div>
    </div>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingSection from '../ui/SettingSection.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import RemoteInfoGrid, { type RemoteInfoItem } from './RemoteInfoGrid.vue'
import RemoteNotice from './RemoteNotice.vue'
import RemoteQrBox from './RemoteQrBox.vue'
import { injectRemoteControl } from './useRemoteControl'

const { t } = useI18n()
const remote = injectRemoteControl()
const { web, busy, webState, copiedWeb } = remote
const { startWeb, stopWeb, rotateToken, copyWebUrl } = remote

const infoItems = computed<RemoteInfoItem[]>(() => [
  {
    label: t('settingsV2.remote.webLocalUrlLabel'),
    value: web.value.localUrl || '—',
    mono: true
  },
  {
    label: t('settingsV2.remote.webClientsLabel'),
    value: t('settingsV2.remote.webClientsValue', { count: web.value.connectedClients })
  }
])

const startLabel = computed(() => {
  if (web.value.phase === 'starting') return t('settingsV2.remote.webStarting')
  return t('settingsV2.remote.webStart')
})
</script>

<style scoped>
.rpanel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
}

.rpanel-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
