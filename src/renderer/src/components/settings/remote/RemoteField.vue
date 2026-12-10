<!-- [Phase2-C] 远程控制页表单字段：标签 + 控件，统一纵向排布与字号。 -->
<template>
  <div class="rf-field">
    <span class="rf-label">{{ label }}</span>
    <slot />
    <p v-if="hint" class="rf-hint">{{ hint }}</p>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  label: string
  hint?: string
}>()
</script>

<style scoped>
.rf-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.rf-label {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.rf-hint {
  margin: 0;
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

/* 让插槽里的原生控件铺满字段宽度 */
.rf-field :deep(input),
.rf-field :deep(select) {
  width: 100%;
  min-width: 0;
  font-size: var(--text-xs);
}
</style>
