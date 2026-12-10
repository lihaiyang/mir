<!--
  [Phase2-C] 飞书 / Lark 机器人通道面板。
  覆盖旧 RemoteSettingsSection 的飞书卡全部能力：配置向导（打开开放平台 / 复制权限 JSON /
  三步指引）、AppID + AppSecret + 白名单保存、启动 / 停止 / 清空、群聊 @ 要求、机器人信息、
  扫码获取 open_id（OAuth 二维码 + 回调地址复制 + 取消）、`feishu-oauth-result` 结果回填。
-->
<template>
  <SettingSection
    :title="t('settingsV2.remote.feishuSectionTitle')"
    :subtitle="t('remote.feishuDesc')"
  >
    <template #actions>
      <RemoteActionButton compact @click="feishuWizardOpen = !feishuWizardOpen">
        {{ feishuWizardOpen ? t('remote.feishuWizardHide') : t('remote.feishuWizardToggle') }}
      </RemoteActionButton>
      <SettingStatusPill :status="feishuState.status" :label="feishuState.label" size="sm" />
    </template>

    <div class="rpanel">
      <!-- 配置向导 -->
      <div v-if="feishuWizardOpen" class="rwizard">
        <div class="rwizard-actions">
          <RemoteActionButton compact @click="openFeishuConsole">
            {{ t('remote.feishuWizardOpenConsole') }}
          </RemoteActionButton>
          <RemoteActionButton compact @click="copyFeishuPermissions">
            {{ feishuPermsCopied ? t('remote.feishuWizardCopied') : t('remote.feishuWizardCopyPerms') }}
          </RemoteActionButton>
        </div>
        <ol class="rwizard-steps">
          <li>{{ t('remote.feishuWizardStep1') }}</li>
          <li>{{ t('remote.feishuWizardStep2') }}</li>
          <li>{{ t('remote.feishuWizardStep3') }}</li>
        </ol>
      </div>

      <!-- 应用凭证与白名单 -->
      <div class="rform-grid">
        <RemoteField :label="t('remote.feishuDomain')">
          <select v-model="feishuForm.domain" :aria-label="t('remote.feishuDomain')">
            <option value="feishu">{{ t('remote.feishuDomainFeishu') }}</option>
            <option value="lark">{{ t('remote.feishuDomainLark') }}</option>
          </select>
        </RemoteField>

        <RemoteField :label="t('remote.feishuAppId')">
          <input
            v-model="feishuForm.appId"
            type="text"
            placeholder="cli_xxxxxxxxxxxxxxxx"
            autocomplete="off"
            spellcheck="false"
            :aria-label="t('remote.feishuAppId')"
          />
        </RemoteField>

        <RemoteField :label="t('remote.feishuAppSecret')">
          <SettingSecretInput
            v-model="feishuForm.appSecret"
            :placeholder="feishu.hasSecret ? t('remote.feishuAppSecretKeep') : 'App Secret'"
          />
        </RemoteField>

        <RemoteField :label="t('remote.feishuAllowFrom')">
          <div class="rfield-inline">
            <input
              v-model="feishuForm.allowFromText"
              type="text"
              placeholder="ou_xxx, oc_xxx"
              autocomplete="off"
              spellcheck="false"
              :aria-label="t('remote.feishuAllowFrom')"
            />
            <RemoteActionButton
              compact
              :disabled="busy || feishuOAuthLoading"
              @click="startFeishuOAuthQr"
            >{{ t('remote.feishuScanOpenId') }}</RemoteActionButton>
          </div>
        </RemoteField>
      </div>

      <!-- OAuth 扫码获取 open_id -->
      <div v-if="feishuOAuthQr" class="roauth">
        <img
          :src="feishuOAuthQr.qr"
          :alt="t('settingsV2.remote.feishuOAuthQrAlt')"
          class="roauth-qr"
        />
        <div class="roauth-info">
          <div class="roauth-title">{{ t('remote.feishuOAuthTitle') }}</div>
          <p class="roauth-tip">{{ t('remote.feishuOAuthRedirectTip') }}</p>
          <div class="roauth-redirect">
            <code class="roauth-code">{{ feishuOAuthQr.redirectUri }}</code>
            <RemoteActionButton compact @click="copyFeishuRedirectUri">
              {{ feishuRedirectCopied
                ? t('remote.feishuWizardCopied')
                : t('remote.feishuOAuthCopyRedirect') }}
            </RemoteActionButton>
          </div>
          <div class="rpanel-actions">
            <RemoteActionButton compact @click="cancelFeishuOAuthQr">
              {{ t('remote.feishuOAuthCancel') }}
            </RemoteActionButton>
          </div>
        </div>
      </div>

      <RemoteNotice v-if="feishuOAuthSuccessMsg" tone="success">{{ feishuOAuthSuccessMsg }}</RemoteNotice>

      <div class="rcheck">
        <SettingSwitch
          :model-value="feishuForm.requireMentionInGroup"
          :aria-label="t('remote.feishuRequireMention')"
          @update:model-value="(val) => (feishuForm.requireMentionInGroup = val)"
        />
        <span class="rcheck-label">{{ t('remote.feishuRequireMention') }}</span>
      </div>

      <RemoteInfoGrid v-if="feishu.botName || feishu.botOpenId" :items="botInfoItems" />

      <RemoteNotice v-if="feishuStatusLine" :tone="feishu.phase === 'error' ? 'error' : 'info'">
        {{ feishuStatusLine }}
      </RemoteNotice>

      <div class="rpanel-actions">
        <RemoteActionButton
          variant="primary"
          :disabled="busy || !feishuForm.appId.trim() || (!feishuForm.appSecret.trim() && !feishu.hasSecret)"
          @click="saveFeishu"
        >{{ t('remote.feishuSaveConnect') }}</RemoteActionButton>

        <RemoteActionButton
          v-if="feishu.configured && !feishu.running"
          :disabled="busy"
          @click="startFeishu"
        >{{ t('remote.feishuStart') }}</RemoteActionButton>

        <RemoteActionButton v-if="feishu.running" :disabled="busy" @click="stopFeishu">
          {{ t('remote.feishuStop') }}
        </RemoteActionButton>

        <RemoteActionButton v-if="feishu.configured" variant="danger" :disabled="busy" @click="clearFeishu">
          {{ t('remote.feishuClear') }}
        </RemoteActionButton>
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
import SettingSwitch from '../ui/SettingSwitch.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import RemoteField from './RemoteField.vue'
import RemoteInfoGrid, { type RemoteInfoItem } from './RemoteInfoGrid.vue'
import RemoteNotice from './RemoteNotice.vue'
import { injectRemoteControl } from './useRemoteControl'

const { t } = useI18n()
const remote = injectRemoteControl()
const {
  feishu,
  feishuForm,
  feishuState,
  feishuWizardOpen,
  feishuPermsCopied,
  feishuRedirectCopied,
  feishuOAuthLoading,
  feishuOAuthQr,
  feishuOAuthSuccessMsg,
  feishuLocalError,
  busy
} = remote
const {
  openFeishuConsole,
  copyFeishuPermissions,
  copyFeishuRedirectUri,
  startFeishuOAuthQr,
  cancelFeishuOAuthQr,
  saveFeishu,
  startFeishu,
  stopFeishu,
  clearFeishu
} = remote

const feishuStatusLine = computed(
  () => feishuLocalError.value || feishu.value.error || feishu.value.message
)

const botInfoItems = computed<RemoteInfoItem[]>(() => [
  { label: t('settingsV2.remote.feishuBotNameLabel'), value: feishu.value.botName || '-' },
  { label: t('settingsV2.remote.feishuBotOpenIdLabel'), value: feishu.value.botOpenId || '-', mono: true }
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

.rwizard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
}

.rwizard-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.rwizard-steps {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.rform-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}

.rfield-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.rfield-inline input {
  flex: 1;
  min-width: 0;
}

.roauth {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
}

.roauth-qr {
  width: 132px;
  height: 132px;
  border-radius: var(--radius-sm);
  background: #fff;
  padding: 6px;
  flex-shrink: 0;
}

.roauth-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.roauth-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}

.roauth-tip {
  margin: 0;
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.roauth-redirect {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.roauth-code {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-secondary);
  color: var(--text-primary);
  word-break: break-all;
}

.rcheck {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.rcheck-label {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
</style>
