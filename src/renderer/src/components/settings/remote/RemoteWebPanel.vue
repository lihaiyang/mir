<!--
  [Phase2-C] Web 隧道通道面板（cloudflared Quick Tunnel + 手机 Web 控制台）。
  覆盖旧 RemoteSettingsSection 的 Web 卡全部能力：启动 / 停止 / 轮换 Token / 一键安装
  cloudflared / 公网地址展示 / 复制带 Token 链接 / 二维码 / 安装进度与错误提示。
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

      <!-- 「未启动 + 正在安装 cloudflared」时隐藏指标网格：它的「cloudflared 状态」值同样是
           installProgress，与下面那条通知会重复渲染同一条进度文案。运行中则始终保留指标。 -->
      <RemoteInfoGrid v-if="web.running || !web.installingCloudflared" :items="infoItems" />

      <!-- 安装进度与「未启动」说明合并为一条通知（hintText 在安装中优先返回进度） -->
      <RemoteNotice v-if="web.error" tone="error">{{ web.error }}</RemoteNotice>
      <RemoteNotice v-if="!web.running || web.installingCloudflared">{{ hintText }}</RemoteNotice>

      <div class="rpanel-actions">
        <RemoteActionButton
          v-if="!web.cloudflaredInstalled"
          :disabled="busy || web.installingCloudflared"
          @click="installCloudflared"
        >
          {{ web.installingCloudflared
            ? t('settingsV2.remote.webInstallingShort')
            : t('settingsV2.remote.webInstallCloudflared') }}
        </RemoteActionButton>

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
          :disabled="busy || web.phase === 'starting' || web.installingCloudflared"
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
const { web, busy, webState, copiedWeb, cloudflaredStatusText } = remote
const { installCloudflared, startWeb, stopWeb, rotateToken, copyWebUrl } = remote

const infoItems = computed<RemoteInfoItem[]>(() => {
  if (!web.value.running) {
    return [
      { label: t('settingsV2.remote.webCloudflaredLabel'), value: cloudflaredStatusText.value }
    ]
  }
  return [
    {
      label: t('settingsV2.remote.webPublicUrlLabel'),
      value: web.value.publicUrl || t('settingsV2.remote.webPublicUrlPending'),
      mono: true
    },
    {
      label: t('settingsV2.remote.webLocalUrlLabel'),
      value: web.value.localUrl || '—',
      mono: true
    },
    {
      label: t('settingsV2.remote.webClientsLabel'),
      value: t('settingsV2.remote.webClientsValue', { count: web.value.connectedClients })
    },
    { label: t('settingsV2.remote.webCloudflaredLabel'), value: cloudflaredStatusText.value }
  ]
})

const hintText = computed(() => {
  if (web.value.installingCloudflared) {
    return web.value.installProgress || t('settingsV2.remote.webInstalling')
  }
  if (web.value.cloudflaredInstalled) {
    return web.value.cloudflaredSource === 'mir'
      ? t('settingsV2.remote.webReadyMirManaged')
      : t('settingsV2.remote.webReadySystem')
  }
  return t('settingsV2.remote.webNotInstalled')
})

const startLabel = computed(() => {
  if (web.value.installingCloudflared) return t('settingsV2.remote.webInstallingDeps')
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
