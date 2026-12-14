<!--
  [Phase2-C] 远程控制页（route: `connect.remote`，layout: 'page' → 自包含 SettingPage）。

  结构：顶部 4 通道状态矩阵 → 当前选中通道的配置面板 → 底部两张默认折叠的通用卡
  （会话与安全策略 / 指令说明）。状态、动作与 `onRemoteEvent` 订阅统一由
  `useRemoteControl()` 提供（本组件 provide 一次，子组件 inject 只读消费）。
-->
<template>
  <SettingPage
    :title="t('settingsV2.nav.remote')"
    :subtitle="t('settingsV2.remote.pageSubtitle')"
    :breadcrumbs="breadcrumbs"
    width="wide"
    setting-id="connect.remote"
    :compact="compact"
  >
    <!-- IPC 失败可见提示：读取失败给「重试」，写入失败直接告知原因（不留 unhandled rejection） -->
    <div v-if="loadError" class="rpage-error">
      <RemoteNotice tone="error">
        {{ t('settingsV2.remote.loadFailed', { message: loadError }) }}
      </RemoteNotice>
      <RemoteActionButton compact icon="refresh" @click="retryLoad">
        {{ t('common.retry') }}
      </RemoteActionButton>
    </div>
    <RemoteNotice v-if="configError" tone="error">
      {{ t('settingsV2.remote.configFailed', { message: configError }) }}
    </RemoteNotice>

    <RemoteChannelMatrix :active="active" @select="select" />

    <RemoteWebPanel v-if="active === 'web'" />
    <RemoteQqPanel v-else-if="active === 'qq'" />
    <RemoteFeishuPanel v-else-if="active === 'feishu'" />
    <RemoteWechatPanel v-else-if="active === 'wechat'" />
    <RemoteTelegramPanel v-else />

    <RemotePolicyCard v-model:open="policyOpen" />
    <RemoteCommandsCard v-model:open="commandsOpen" />
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUIStore } from '../../../stores/ui'
import SettingPage from '../ui/SettingPage.vue'
import RemoteActionButton from './RemoteActionButton.vue'
import RemoteChannelMatrix from './RemoteChannelMatrix.vue'
import RemoteCommandsCard from './RemoteCommandsCard.vue'
import RemoteFeishuPanel from './RemoteFeishuPanel.vue'
import RemoteNotice from './RemoteNotice.vue'
import RemotePolicyCard from './RemotePolicyCard.vue'
import RemoteQqPanel from './RemoteQqPanel.vue'
import RemoteTelegramPanel from './RemoteTelegramPanel.vue'
import RemoteWebPanel from './RemoteWebPanel.vue'
import RemoteWechatPanel from './RemoteWechatPanel.vue'
import {
  channelFromSettingId,
  provideRemoteControl,
  type RemoteChannelKey
} from './useRemoteControl'

const { t } = useI18n()
const uiStore = useUIStore()

// 状态 / 动作 / onRemoteEvent 订阅都在这里创建一次，并 provide 给下方所有子组件。
const remote = provideRemoteControl()
const { loadError, configError, retryLoad } = remote

const active = ref<RemoteChannelKey>('web')
const policyOpen = ref(false)
const commandsOpen = ref(false)
/** 用户是否已经手动选过通道（选过就不再自动跳到「第一个在线通道」）。 */
const userPicked = ref(false)

const compact = computed(() => uiStore.settingsLivePreview)

const breadcrumbs = computed(() => [
  { label: t('settingsV2.groups.connect') },
  { label: t('settingsV2.nav.remote') }
])

function select(key: RemoteChannelKey): void {
  userPicked.value = true
  active.value = key
}

/**
 * 搜索跳转：registry id 形如 `connect.remote.<channel>` / `connect.remote.policy.*` /
 * `connect.remote.commands`。跳到通道 → 自动切到该通道面板；跳到策略/指令 → 自动展开折叠卡，
 * 否则目标行还没渲染，高亮脉冲会落空。
 *
 * watch 源同时包含 `settingsHighlightSeq`：同一 id 在 2.2s 高亮窗口内二次跳转时 id 不变、
 * 只有 seq 变（见 stores/ui.ts 的 setSettingsHighlight），只盯 id 会漏掉第二次跳转，
 * 用户手动折叠过的卡就不会重新展开，行级高亮依旧落空。
 */
watch(
  () => [uiStore.settingsHighlightId, uiStore.settingsHighlightSeq] as const,
  ([id]) => {
    if (!id) return
    const channel = channelFromSettingId(id)
    if (channel) {
      userPicked.value = true
      active.value = channel
    }
    if (id.startsWith('connect.remote.policy')) policyOpen.value = true
    if (id.startsWith('connect.remote.commands')) commandsOpen.value = true
  },
  { immediate: true }
)

// 首次拿到状态后，默认展示第一个在线通道（都未在线时保持 Web）。
watch(
  () => remote.loaded.value,
  (isLoaded) => {
    if (!isLoaded || userPicked.value) return
    const online = remote.firstOnlineChannel()
    if (online) active.value = online
  }
)
</script>

<style scoped>
/* IPC 失败提示条：错误文案 + 重试按钮同一行，靠 --danger-soft 与通道卡区分开。 */
.rpage-error {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--text-danger) 25%, transparent);
}

.rpage-error :deep(.rn) {
  flex: 1;
  min-width: 0;
}
</style>
