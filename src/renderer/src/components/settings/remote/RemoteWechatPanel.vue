<!--
  [Phase2-C] 微信 Claw（OpenClaw / iLink Bot）通道面板。
  覆盖旧 RemoteSettingsSection 的微信卡全部能力：扫码绑定 / 刷新二维码 / 登录态信息
  （Bot Account ID、绑定 User ID、Base URL、状态说明）/ 启动 / 暂停 / 解绑并退出 /
  手动 Token + BaseURL + BotType + 白名单折叠区保存。
-->
<template>
  <SettingSection
    :title="t('settingsV2.remote.wechatSectionTitle')"
    :subtitle="t('remote.wechatDesc')"
  >
    <template #actions>
      <SettingStatusPill :status="wechatState.status" :label="wechatState.label" size="sm" />
    </template>

    <div class="rpanel">
      <template v-if="wechat.loggedIn">
        <RemoteInfoGrid :items="infoItems" />

        <RemoteQrBox
          v-if="wechat.qr"
          :src="wechat.qr"
          :alt="t('settingsV2.remote.wechatQrAlt')"
          :tip="wechat.message"
        />

        <div class="rpanel-actions">
          <RemoteActionButton
            v-if="!wechat.ready && wechat.phase !== 'connecting'"
            variant="primary"
            :disabled="busy"
            @click="startWechat"
          >{{ t('remote.wechatStart') }}</RemoteActionButton>
          <RemoteActionButton v-else :disabled="busy" @click="stopWechat">
            {{ t('remote.wechatStop') }}
          </RemoteActionButton>

          <RemoteActionButton :disabled="busy" @click="startWechatQr">
            {{ t('remote.wechatQrRefresh') }}
          </RemoteActionButton>
          <RemoteActionButton @click="wechatManualOpen = !wechatManualOpen">
            {{ wechatManualOpen ? t('remote.wechatManualHide') : t('remote.wechatManualToggle') }}
          </RemoteActionButton>
          <RemoteActionButton variant="danger" :disabled="busy" @click="logoutWechat">
            {{ t('remote.wechatLogout') }}
          </RemoteActionButton>
        </div>
      </template>

      <template v-else>
        <RemoteQrBox
          v-if="wechat.qr"
          :src="wechat.qr"
          :alt="t('settingsV2.remote.wechatQrAlt')"
          :tip="wechat.message"
        />
        <RemoteNotice v-else :tone="wechat.phase === 'error' ? 'error' : 'info'" center>
          {{ wechat.error || wechat.message || t('settingsV2.remote.wechatNotBound') }}
        </RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            variant="primary"
            :disabled="busy || wechat.phase === 'qr_loading' || wechat.phase === 'connecting'"
            @click="startWechatQr"
          >{{ wechat.qr
            ? t('remote.wechatQrRefresh')
            : t('remote.wechatQrBind') }}</RemoteActionButton>
          <RemoteActionButton @click="wechatManualOpen = !wechatManualOpen">
            {{ wechatManualOpen ? t('remote.wechatManualHide') : t('remote.wechatManualToggle') }}
          </RemoteActionButton>
        </div>
      </template>

      <!-- 手动 Token / BaseURL / BotType 配置 -->
      <div v-if="wechatManualOpen" class="rmanual">
        <div class="rform-grid">
          <RemoteField :label="t('remote.wechatToken')">
            <SettingSecretInput v-model="wechatForm.token" placeholder="ilink bot_token" />
          </RemoteField>
          <RemoteField :label="t('remote.wechatBaseUrl')">
            <input
              v-model="wechatForm.baseUrl"
              type="text"
              placeholder="https://ilinkai.weixin.qq.com"
              spellcheck="false"
              :aria-label="t('remote.wechatBaseUrl')"
            />
          </RemoteField>
          <RemoteField :label="t('remote.wechatBotType')">
            <input
              v-model="wechatForm.botType"
              type="text"
              placeholder="3"
              spellcheck="false"
              :aria-label="t('remote.wechatBotType')"
            />
          </RemoteField>
          <RemoteField :label="t('remote.wechatAllowFrom')">
            <input
              v-model="wechatForm.allowFromText"
              type="text"
              placeholder="user_id_1, user_id_2"
              spellcheck="false"
              :aria-label="t('remote.wechatAllowFrom')"
            />
          </RemoteField>
        </div>

        <RemoteNotice v-if="wechatFormError" tone="error">{{ wechatFormError }}</RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            variant="primary"
            :disabled="busy || !wechatForm.token.trim()"
            @click="saveWechatManual"
          >{{ t('remote.wechatSaveConnect') }}</RemoteActionButton>
        </div>
      </div>
    </div>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingSection from '../ui/SettingSection.vue'
import SettingSecretInput from '../ui/SettingSecretInput.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import RemoteField from './RemoteField.vue'
import RemoteInfoGrid, { type RemoteInfoItem } from './RemoteInfoGrid.vue'
import RemoteNotice from './RemoteNotice.vue'
import RemoteQrBox from './RemoteQrBox.vue'
import { injectRemoteControl } from './useRemoteControl'

const { t } = useI18n()
const remote = injectRemoteControl()
const { wechat, wechatState, wechatForm, wechatFormError, wechatManualOpen, busy } = remote
const { startWechat, stopWechat, startWechatQr, saveWechatManual, logoutWechat } = remote

const infoItems = computed<RemoteInfoItem[]>(() => [
  {
    label: t('settingsV2.remote.wechatAccountLabel'),
    value: wechat.value.accountId || t('settingsV2.remote.wechatAccountAuthorized'),
    mono: true
  },
  {
    label: t('settingsV2.remote.wechatUserIdLabel'),
    value: wechat.value.userId || t('settingsV2.remote.wechatUserIdEmpty'),
    mono: true
  },
  {
    label: t('settingsV2.remote.wechatBaseUrlLabel'),
    value: wechat.value.baseUrl || '—',
    mono: true
  },
  {
    label: t('settingsV2.remote.wechatPhaseLabel'),
    value: wechat.value.error || wechat.value.message || '—',
    danger: wechat.value.phase === 'error'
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

.rmanual {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.rform-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
</style>
