<!--
  [Phase2-C] 指令说明折叠卡（默认折叠）。
  内容与旧 RemoteSettingsSection 的「手机端常用指令」列表逐条对齐，全部走 i18n。
-->
<template>
  <SettingSection setting-id="connect.remote.commands" :title="t('remote.cmdsTitle')">
    <template #actions>
      <RemoteActionButton compact :icon="open ? 'chevron-up' : 'chevron-down'" @click="toggle">
        {{ open ? t('common.collapse') : t('common.expand') }}
      </RemoteActionButton>
    </template>

    <ul v-if="open" class="rcmds">
      <li v-for="cmd in commands" :key="cmd.code" class="rcmd">
        <code class="rcmd-code">{{ cmd.code }}</code>
        <span class="rcmd-desc">{{ cmd.desc }}</span>
      </li>
    </ul>
  </SettingSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingSection from '../ui/SettingSection.vue'
import RemoteActionButton from './RemoteActionButton.vue'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const { t } = useI18n()

function toggle(): void {
  emit('update:open', !props.open)
}

const commands = computed(() => [
  {
    code: t('settingsV2.remote.cmdPlainText'),
    desc: t('settingsV2.remote.cmdPlainTextDesc')
  },
  { code: '/status', desc: t('settingsV2.remote.cmdStatusDesc') },
  { code: '/new', desc: t('settingsV2.remote.cmdNewDesc') },
  { code: '/clear', desc: t('settingsV2.remote.cmdClearDesc') },
  { code: '/stop', desc: t('settingsV2.remote.cmdStopDesc') },
  { code: t('settingsV2.remote.cmdCdUsage'), desc: t('settingsV2.remote.cmdCdDesc') },
  { code: t('settingsV2.remote.cmdAgentUsage'), desc: t('settingsV2.remote.cmdAgentDesc') },
  { code: '1 / 2 / 3 · y / n', desc: t('settingsV2.remote.cmdApproveDesc') }
])
</script>

<style scoped>
.rcmds {
  margin: 0;
  padding: 14px 18px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.rcmd {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
}

.rcmd-code {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  white-space: nowrap;
}

.rcmd-desc {
  color: var(--text-secondary);
  min-width: 0;
}
</style>
