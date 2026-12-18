<!--
  [Phase2-C] 顶部 4 通道状态矩阵：本地 Web 控制台 / QQ / 飞书 / 微信 Claw 并排，
  一眼可见状态灯与关键指标；点击任一卡片，下方只渲染该通道的配置面板。
-->
<template>
  <section class="rcm">
    <header class="rcm-head">
      <div class="rcm-head-text">
        <h2 class="rcm-title">{{ t('settingsV2.remote.matrixTitle') }}</h2>
        <p class="rcm-hint">{{ t('settingsV2.remote.matrixHint') }}</p>
      </div>
    </header>

    <div class="rcm-grid">
      <RemoteChannelCard
        v-for="card in cards"
        :key="card.key"
        :card="card"
        :active="card.key === active"
        :setting-id="`connect.remote.${card.key}`"
        @select="emit('select', card.key)"
        @action="runAction(card)"
      />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import RemoteChannelCard from './RemoteChannelCard.vue'
import {
  injectRemoteControl,
  type RemoteChannelCardView,
  type RemoteChannelKey
} from './useRemoteControl'

const props = defineProps<{ active: RemoteChannelKey }>()
const emit = defineEmits<{ select: [key: RemoteChannelKey] }>()

const { t } = useI18n()
const remote = injectRemoteControl()

const cards = computed(() => remote.channelCards.value)

function runAction(card: RemoteChannelCardView): void {
  // 点主操作时同时把该通道切到下方配置区，避免「操作了 A 却看着 B 的配置」
  if (card.key !== props.active) emit('select', card.key)
  void remote.runCardAction(card.action, card.key)
}
</script>

<style scoped>
.rcm {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rcm-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px;
}

.rcm-head-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.rcm-title {
  font-size: var(--text-sm);
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--text-primary);
}

.rcm-hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.rcm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}
</style>
