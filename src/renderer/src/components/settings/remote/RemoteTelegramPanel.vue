<!--
  Telegram Bot 远程通道面板（方案 A1：Bot Token + Deep-link 二维码配对）。
  重点提供清晰的 3 步式引导卡片、网络代理提示、二维码 + Deep-link 倒计时、
  绑定后状态信息与启停/重绑/解绑、allowFrom 白名单与 ownerOnly 开关。
-->
<template>
  <SettingSection
    :title="t('settingsV2.remote.telegramSectionTitle')"
    :subtitle="t('remote.telegramDesc')"
  >
    <template #actions>
      <SettingStatusPill :status="telegramState.status" :label="telegramState.label" size="sm" />
    </template>

    <div class="rpanel">
      <!-- 3 步式引导卡片（未绑定时默认展开，已绑定时可折叠查看） -->
      <div class="tg-guide" :class="{ 'is-compact': telegram.loggedIn && !guideOpen }">
        <div class="tg-guide-head">
          <div class="tg-guide-title-wrap">
            <span class="tg-guide-badge">3-STEP SETUP</span>
            <span class="tg-guide-title">{{ t('remote.telegramGuideTitle') }}</span>
          </div>
          <RemoteActionButton
            v-if="telegram.loggedIn"
            compact
            @click="guideOpen = !guideOpen"
          >{{ guideOpen ? t('common.collapse') : t('common.expand') }}</RemoteActionButton>
        </div>

        <ol v-if="!telegram.loggedIn || guideOpen" class="tg-steps">
          <li class="tg-step">
            <span class="tg-step-num">1</span>
            <div class="tg-step-body">
              <div class="tg-step-text">{{ t('remote.telegramGuideStep1') }}</div>
              <div class="tg-step-actions">
                <RemoteActionButton compact @click="openBotFather">
                  {{ t('remote.telegramOpenBotFather') }}
                </RemoteActionButton>
                <RemoteActionButton compact @click="copyNewBotCommand">
                  {{ telegramCmdCopied ? t('remote.feishuWizardCopied') : t('remote.telegramCopyNewBot') }}
                </RemoteActionButton>
              </div>
            </div>
          </li>
          <li class="tg-step">
            <span class="tg-step-num">2</span>
            <div class="tg-step-body">
              <div class="tg-step-text">{{ t('remote.telegramGuideStep2') }}</div>
            </div>
          </li>
          <li class="tg-step">
            <span class="tg-step-num">3</span>
            <div class="tg-step-body">
              <div class="tg-step-text">{{ t('remote.telegramGuideStep3') }}</div>
            </div>
          </li>
        </ol>

        <!-- 网络与代理显式提示 -->
        <div v-if="!telegram.loggedIn || guideOpen" class="tg-proxy-tip">
          <span class="tg-proxy-text">{{ t('remote.telegramProxyTip') }}</span>
          <button type="button" class="tg-proxy-link" @click="openProxySettings">
            {{ t('remote.telegramOpenProxySettings') }}
          </button>
        </div>
      </div>

      <!-- 已绑定态信息与控制 -->
      <template v-if="telegram.loggedIn">
        <RemoteInfoGrid :items="infoItems" />

        <div v-if="telegram.qrDataUrl" class="tg-qr-wrap">
          <RemoteQrBox
            :src="telegram.qrDataUrl"
            :alt="t('settingsV2.remote.telegramQrAlt')"
            :tip="qrTipText"
          />
          <div v-if="telegram.deepLink" class="tg-deeplink-row">
            <code class="tg-deeplink-code">{{ telegram.deepLink }}</code>
            <RemoteActionButton compact @click="copyTelegramLink">
              {{ telegramLinkCopied ? t('remote.feishuWizardCopied') : t('remote.telegramCopyLink') }}
            </RemoteActionButton>
            <RemoteActionButton compact @click="openTelegramDeepLink">
              {{ t('remote.telegramOpenLink') }}
            </RemoteActionButton>
          </div>
        </div>

        <RemoteNotice
          v-if="telegram.lastError || telegram.message"
          :tone="telegram.phase === 'error' ? 'error' : 'info'"
        >
          {{ telegram.lastError || telegram.message }}
        </RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            v-if="!telegram.ready && telegram.phase !== 'connecting' && telegram.phase !== 'reconnecting'"
            variant="primary"
            :disabled="busy"
            @click="startTelegram"
          >{{ t('remote.telegramStart') }}</RemoteActionButton>
          <RemoteActionButton v-else :disabled="busy" @click="stopTelegram">
            {{ t('remote.telegramStop') }}
          </RemoteActionButton>

          <RemoteActionButton
            :disabled="busy || telegram.phase === 'qr_loading'"
            @click="startTelegramQr"
          >{{ t('remote.telegramRebindQr') }}</RemoteActionButton>

          <RemoteActionButton variant="danger" :disabled="busy" @click="logoutTelegram">
            {{ t('remote.telegramLogout') }}
          </RemoteActionButton>
        </div>
      </template>

      <!-- 未绑定态：Token 输入 + 生成二维码 -->
      <template v-else>
        <div class="tg-token-box">
          <RemoteField :label="t('remote.telegramToken')">
            <SettingSecretInput
              v-model="telegramForm.token"
              :placeholder="telegram.configured ? t('remote.telegramTokenKeep') : '123456789:ABCdefGHIjklMNOpqrsTUVwxyz'"
            />
          </RemoteField>
        </div>

        <div v-if="telegram.qrDataUrl" class="tg-qr-wrap">
          <RemoteQrBox
            :src="telegram.qrDataUrl"
            :alt="t('settingsV2.remote.telegramQrAlt')"
            :tip="qrTipText"
          />
          <div v-if="telegram.deepLink" class="tg-deeplink-row">
            <code class="tg-deeplink-code">{{ telegram.deepLink }}</code>
            <RemoteActionButton compact @click="copyTelegramLink">
              {{ telegramLinkCopied ? t('remote.feishuWizardCopied') : t('remote.telegramCopyLink') }}
            </RemoteActionButton>
            <RemoteActionButton compact @click="openTelegramDeepLink">
              {{ t('remote.telegramOpenLink') }}
            </RemoteActionButton>
          </div>
        </div>

        <RemoteNotice
          v-else-if="telegram.lastError || telegram.message"
          :tone="telegram.phase === 'error' ? 'error' : 'info'"
          center
        >
          {{ telegram.lastError || telegram.message }}
        </RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            variant="primary"
            :disabled="busy || telegram.phase === 'qr_loading' || (!telegramForm.token.trim() && !telegram.configured)"
            @click="startTelegramQr"
          >{{ telegram.qrDataUrl ? t('remote.telegramQrRefresh') : t('remote.telegramGenerateQr') }}</RemoteActionButton>
        </div>
      </template>

      <!-- 安全策略与白名单配置 -->
      <div class="rmanual">
        <div class="rform-grid">
          <RemoteField :label="t('remote.telegramAllowFrom')">
            <input
              v-model="telegramForm.allowFromText"
              type="text"
              placeholder="123456789, alice_tg"
              spellcheck="false"
              :aria-label="t('remote.telegramAllowFrom')"
            />
          </RemoteField>

          <RemoteField :label="t('remote.telegramOwnerOnlyLabel')">
            <div class="rcheck-row">
              <SettingSwitch
                :model-value="telegramForm.ownerOnly"
                :aria-label="t('remote.telegramOwnerOnlyLabel')"
                @update:model-value="(val) => (telegramForm.ownerOnly = val)"
              />
              <span class="rcheck-label">{{ t('remote.telegramOwnerOnlyHint') }}</span>
            </div>
          </RemoteField>
        </div>

        <RemoteNotice v-if="telegramFormError" tone="error">{{ telegramFormError }}</RemoteNotice>

        <div class="rpanel-actions">
          <RemoteActionButton
            :disabled="busy || (!telegramForm.token.trim() && !telegram.configured)"
            @click="saveTelegramConfig"
          >{{ t('remote.telegramSaveSettings') }}</RemoteActionButton>
        </div>
      </div>
    </div>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingSection from '../ui/SettingSection.vue'
import SettingSecretInput from '../ui/SettingSecretInput.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import RemoteField from './RemoteField.vue'
import RemoteInfoGrid, { type RemoteInfoItem } from './RemoteInfoGrid.vue'
import RemoteNotice from './RemoteNotice.vue'
import RemoteQrBox from './RemoteQrBox.vue'
import { injectRemoteControl } from './useRemoteControl'

const { t } = useI18n()
const remote = injectRemoteControl()
const {
  telegram,
  telegramState,
  telegramForm,
  telegramFormError,
  telegramLinkCopied,
  telegramCmdCopied,
  busy
} = remote
const {
  startTelegramQr,
  saveTelegramConfig,
  startTelegram,
  stopTelegram,
  logoutTelegram,
  copyTelegramLink,
  openTelegramDeepLink,
  openBotFather,
  copyNewBotCommand,
  openProxySettings
} = remote

const guideOpen = ref(false)
const nowTs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  timer = setInterval(() => {
    nowTs.value = Date.now()
  }, 1000)
})

onUnmounted(() => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
})

const remainSeconds = computed(() => {
  if (!telegram.value.pairingExpiresAt) return 0
  return Math.max(0, Math.ceil((telegram.value.pairingExpiresAt - nowTs.value) / 1000))
})

const qrTipText = computed(() => {
  if (remainSeconds.value > 0) {
    const mins = Math.floor(remainSeconds.value / 60)
    const secs = String(remainSeconds.value % 60).padStart(2, '0')
    return t('remote.telegramQrCountdown', { time: `${mins}:${secs}` })
  }
  return telegram.value.message
})

const infoItems = computed<RemoteInfoItem[]>(() => [
  {
    label: t('settingsV2.remote.telegramBotLabel'),
    value: telegram.value.botUsername
      ? `${telegram.value.botName ? `${telegram.value.botName} ` : ''}(@${telegram.value.botUsername})`
      : '—',
    mono: true
  },
  {
    label: t('settingsV2.remote.telegramOwnerLabel'),
    value: telegram.value.boundUsername
      ? `@${telegram.value.boundUsername} (${telegram.value.boundChatId})`
      : telegram.value.boundChatId || '—',
    mono: true
  },
  {
    label: t('settingsV2.remote.telegramLastMessageLabel'),
    value: telegram.value.lastMessageAt
      ? new Date(telegram.value.lastMessageAt).toLocaleString()
      : t('settingsV2.remote.telegramNoMessageYet')
  },
  {
    label: t('settingsV2.remote.telegramPhaseLabel'),
    value: telegram.value.lastError || telegram.value.message || '—',
    danger: telegram.value.phase === 'error'
  }
])
</script>

<style scoped>
.rpanel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px 18px;
}

/* 3 步式引导卡片：克制的层次感与清晰步骤编号 */
.tg-guide {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
}

.tg-guide.is-compact {
  padding: 10px 14px;
}

.tg-guide-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.tg-guide-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-guide-badge {
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.tg-guide-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}

.tg-steps {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tg-step {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.tg-step-num {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}

.tg-step-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.tg-step-text {
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.tg-step-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tg-proxy-tip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent-soft) 55%, var(--bg-secondary));
  border: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
}

.tg-proxy-text {
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.tg-proxy-link {
  background: none;
  border: none;
  padding: 0;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.tg-proxy-link:hover {
  text-decoration: underline;
}

.tg-token-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tg-qr-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
}

.tg-qr-wrap :deep(.rqb-tip) {
  font-variant-numeric: tabular-nums;
}

.tg-deeplink-row {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 100%;
}

.tg-deeplink-code {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  color: var(--text-primary);
  word-break: break-all;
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
  margin-top: 2px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.rform-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}

.rcheck-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
}

.rcheck-label {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
</style>
