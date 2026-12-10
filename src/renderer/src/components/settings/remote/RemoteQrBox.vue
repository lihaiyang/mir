<!-- [Phase2-C] 扫码登录二维码（Web / QQ / 微信通道共用）。 -->
<template>
  <div class="rqb">
    <img :src="src" :alt="alt" class="rqb-image" />
    <p v-if="tip" class="rqb-tip">{{ tip }}</p>
  </div>
</template>

<script setup lang="ts">
withDefaults(
  defineProps<{
    src: string
    alt: string
    tip?: string
  }>(),
  {
    tip: ''
  }
)
</script>

<style scoped>
.rqb {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.rqb-image {
  width: 196px;
  height: 196px;
  border-radius: var(--radius-md);
  background: #fff;
  padding: 8px;
  border: 1px solid var(--border-subtle);
}

.rqb-tip {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
  text-align: center;
}
</style>
