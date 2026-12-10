<!-- [Phase2-C] 远程通道关键指标网格（标签 / 值），4 个通道面板共用。 -->
<template>
  <div class="rig">
    <div v-for="item in items" :key="item.label" class="rig-item">
      <span class="rig-label">{{ item.label }}</span>
      <code v-if="item.mono" class="rig-value rig-mono" :class="{ 'is-danger': item.danger }">{{ item.value }}</code>
      <span v-else class="rig-value" :class="{ 'is-danger': item.danger }">{{ item.value }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
export interface RemoteInfoItem {
  label: string
  value: string
  /** 地址 / Token / ID 之类的等宽展示 */
  mono?: boolean
  danger?: boolean
}

defineProps<{
  items: RemoteInfoItem[]
}>()
</script>

<style scoped>
.rig {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 16px;
}

.rig-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.rig-label {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.rig-value {
  font-size: var(--text-xs);
  color: var(--text-primary);
  word-break: break-all;
}

.rig-mono {
  font-family: var(--font-mono);
}

.rig-value.is-danger {
  color: var(--text-danger);
}
</style>
