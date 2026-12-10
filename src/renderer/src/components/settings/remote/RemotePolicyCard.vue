<!--
  [Phase2-C] 通用「会话与安全策略」折叠卡（默认折叠，展开后完整可用）。
  与旧 RemoteSettingsSection 的策略卡逐项对齐：默认对话 Agent、启动页设置迁移入口、
  进入 Mir 助理的默认会话策略、仅允许扫码主人控制、启动时自动重连、IM 回复引用桌面端提问。
-->
<template>
  <SettingSection
    setting-id="connect.remote.policy"
    :title="t('remote.policyTitle')"
    :subtitle="t('settingsV2.remote.policySubtitle')"
  >
    <template #actions>
      <RemoteActionButton compact :icon="open ? 'chevron-up' : 'chevron-down'" @click="toggle">
        {{ open ? t('common.collapse') : t('common.expand') }}
      </RemoteActionButton>
    </template>

    <template v-if="open">
      <SettingRow
        setting-id="connect.remote.policy.defaultAgent"
        :label="t('settingsV2.remote.policyDefaultAgentLabel')"
        :description="t('settingsV2.remote.policyDefaultAgentHint')"
      >
        <select
          class="rp-select"
          :value="config.defaultAgentId"
          :aria-label="t('settingsV2.remote.policyDefaultAgentLabel')"
          @change="updateConfig({ defaultAgentId: ($event.target as HTMLSelectElement).value })"
        >
          <option v-for="agent in agentChoices" :key="agent.id" :value="agent.id">
            {{ agent.name }} ({{ agent.id }})
          </option>
        </select>
      </SettingRow>

      <SettingRow
        setting-id="connect.remote.policy.launchIntoMir"
        :label="t('remote.launchIntoMirMovedTitle')"
        :description="t('remote.launchIntoMirMovedHint')"
      >
        <RemoteActionButton compact @click="openStartupPageSettings">
          {{ t('remote.launchIntoMirMovedAction') }}
        </RemoteActionButton>
      </SettingRow>

      <SettingRow
        setting-id="connect.remote.policy.sessionStart"
        :label="t('settingsV2.remote.policySessionLabel')"
        :description="t('settingsV2.remote.policySessionHint')"
      >
        <SettingSegmented
          :model-value="config.sessionStartPolicy"
          :options="sessionPolicyOptions"
          :aria-label="t('settingsV2.remote.policySessionLabel')"
          @update:model-value="(val) => updateConfig({ sessionStartPolicy: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="connect.remote.policy.ownerOnly"
        :label="t('settingsV2.remote.policyOwnerOnlyLabel')"
        :description="t('settingsV2.remote.policyOwnerOnlyHint')"
      >
        <SettingSwitch
          :model-value="config.ownerOnly"
          :aria-label="t('settingsV2.remote.policyOwnerOnlyLabel')"
          @update:model-value="(val) => updateConfig({ ownerOnly: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="connect.remote.policy.autoConnect"
        :label="t('settingsV2.remote.policyAutoConnectLabel')"
        :description="t('settingsV2.remote.policyAutoConnectHint')"
      >
        <SettingSwitch
          :model-value="config.autoConnect"
          :aria-label="t('settingsV2.remote.policyAutoConnectLabel')"
          @update:model-value="(val) => updateConfig({ autoConnect: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="connect.remote.policy.quote"
        :label="t('remote.quoteDesktopPromptLabel')"
        :description="t('remote.quoteDesktopPromptHint')"
      >
        <SettingSwitch
          :model-value="config.quoteDesktopPromptInIm"
          :aria-label="t('remote.quoteDesktopPromptLabel')"
          @update:model-value="(val) => updateConfig({ quoteDesktopPromptInIm: val })"
        />
      </SettingRow>
    </template>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingRow from '../ui/SettingRow.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingSegmented, { type SegmentedOption } from '../ui/SettingSegmented.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import { injectRemoteControl, type RemoteSessionPolicy } from './useRemoteControl'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const { t } = useI18n()
const remote = injectRemoteControl()
const { config, agentChoices } = remote
const { updateConfig, openStartupPageSettings } = remote

function toggle(): void {
  emit('update:open', !props.open)
}

const sessionPolicyOptions = computed<Array<SegmentedOption<RemoteSessionPolicy>>>(() => [
  { value: 'latest', label: t('settingsV2.remote.policySessionLatest') },
  { value: 'new', label: t('settingsV2.remote.policySessionNew') }
])
</script>

<style scoped>
.rp-select {
  min-width: 210px;
  max-width: 280px;
  font-size: var(--text-xs);
}
</style>
