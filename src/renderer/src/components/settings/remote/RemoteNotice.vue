<!-- [Phase2-C] 状态 / 错误 / 成功提示行（替代旧组件里散落的 .qr-status-msg 内联样式）。 -->
<template>
  <p class="rn" :class="[`rn-${tone}`, { 'rn-center': center }]" role="status">
    <slot />
  </p>
</template>

<script setup lang="ts">
withDefaults(
  defineProps<{
    tone?: 'info' | 'error' | 'success'
    center?: boolean
  }>(),
  {
    tone: 'info',
    center: false
  }
)
</script>

<style scoped>
.rn {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.rn-center {
  text-align: center;
}

.rn-error {
  color: var(--text-danger);
}

.rn-success {
  color: var(--text-success);
}
</style>
