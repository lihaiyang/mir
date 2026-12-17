<!--
  [Phase2-C] QQ 机器人通道面板。
  覆盖旧 RemoteSettingsSection 的 QQ 卡全部能力：扫码创建并绑定 / 刷新二维码 / 登录态与
  绑定信息展示（AppID、主人 OpenID、默认 Agent、活跃会话）/ 解绑并退出。
-->
<template>
  <SettingSection :title="t('settingsV2.remote.qqSectionTitle')" :subtitle="t('remote.qqDesc')">
    <template #actions>
      <SettingStatusPill :status="qqState.status" :label="qqState.label" size="sm" />
    </template>

    <div class="rpanel">
      <template v-if="qq.loggedIn">
        <RemoteInfoGrid :items="infoItems" />
        <div class="rpanel-actions">
          <RemoteActionButton variant="danger" :disabled="busy" @click="logoutQq">
            {{ t('settingsV2.remote.qqLogout') }}
          </RemoteActionButton>
        </div>
      </template>

      <template v-else>
        <RemoteQrBox
          v-if="qq.login.qr"
          :src="qq.login.qr"
          :alt="t('settingsV2.remote.qqQrAlt')"
          :tip="qq.login.message"
        />
        <RemoteNotice v-else :tone="qq.login.phase === 'error' ? 'error' : 'info'" center>
          {{ qq.login.message || t('settingsV2.remote.qqNotBound') }}
        </RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            variant="primary"
            :disabled="busy || qq.login.phase === 'connecting' || qq.login.phase === 'starting'"
            @click="startQqLogin"
          >{{ qq.login.qr
            ? t('settingsV2.remote.qqRefreshQr')
            : t('settingsV2.remote.qqBindScan') }}</RemoteActionButton>
        </div>
      </template>
    </div>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { BUILTIN_HARNESS_AGENT_ID } from '@shared/acp'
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
const { qq, busy, qqState } = remote
const { startQqLogin, logoutQq } = remote

const infoItems = computed<RemoteInfoItem[]>(() => [
  { label: t('settingsV2.remote.qqAppIdLabel'), value: qq.value.appId || '—', mono: true },
  {
    label: t('settingsV2.remote.qqOpenidLabel'),
    value: qq.value.userOpenid || t('settingsV2.remote.qqOpenidEmpty'),
    mono: true
  },
  {
    label: t('settingsV2.remote.qqAgentLabel'),
    value: qq.value.activeAgentId || BUILTIN_HARNESS_AGENT_ID
  },
  {
    label: t('settingsV2.remote.qqSessionLabel'),
    value: qq.value.activeSessionId
      ? qq.value.activeSessionId.slice(0, 16)
      : t('settingsV2.remote.qqSessionEmpty'),
    mono: true
  }
])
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
