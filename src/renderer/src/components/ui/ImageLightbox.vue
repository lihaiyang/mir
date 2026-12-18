<template>
  <Teleport to="body">
    <div
      v-if="state.visible"
      class="image-lightbox"
      role="dialog"
      aria-modal="true"
      :aria-label="state.alt || t('common.imagePreview', '图片预览')"
      @click.self="close"
      @wheel.prevent="onWheel"
    >
      <img
        v-if="!loadFailed"
        class="image-lightbox-img"
        :src="state.src"
        :alt="state.alt"
        :style="imgStyle"
        draggable="false"
        @error="loadFailed = true"
      />
      <div v-else class="image-lightbox-fallback">
        {{ t('common.imageUnavailable', '图片不可用') }}
      </div>
      <div class="image-lightbox-hint">{{ hintText }}</div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useImageLightbox } from '../../composables/useImageLightbox'

const { t } = useI18n()
const { state, close, zoomBy } = useImageLightbox()

/** 破图降级（远程项目图片读不到 / dev 下 file 路径 404）：只留一行纯文字，不留破图。 */
const loadFailed = ref(false)

watch(
  () => [state.visible, state.src],
  () => {
    loadFailed.value = false
  }
)

const imgStyle = computed(() => ({
  transform: `translate(${state.offsetX}px, ${state.offsetY}px) scale(${state.scale})`
}))

const hintText = computed(() =>
  t('common.imagePreviewHint', 'ESC 关闭 · 滚轮缩放')
)

function onWheel(event: WheelEvent): void {
  if (!state.visible) return
  const delta = event.deltaY < 0 ? 0.25 : -0.25
  zoomBy(delta)
}
</script>

<style scoped>
.image-lightbox {
  position: fixed;
  inset: 0;
  /* 必须显式压过 .modal-overlay(900) / context-menu(1000) / SettingsShell(2000)，
     并低于 ToastHost(4000)；同时因为 Teleport 到 body，不会被聊天区
     backdrop-filter / transform 祖先裁切。 */
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay);
  backdrop-filter: blur(6px);
  cursor: zoom-out;
  animation: image-lightbox-in var(--transition-base) ease;
}
@keyframes image-lightbox-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.image-lightbox-img {
  max-width: 92vw;
  max-height: 92vh;
  object-fit: contain;
  border-radius: var(--radius-md);
  cursor: default;
  transition: transform var(--transition-fast) ease;
  user-select: none;
}
.image-lightbox-fallback,
.image-lightbox-hint {
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
  color: var(--text-secondary);
}
.image-lightbox-fallback {
  font-size: var(--text-sm);
}
.image-lightbox-hint {
  position: absolute;
  right: var(--space-4);
  bottom: var(--space-3);
  opacity: 0.55;
  pointer-events: none;
}
</style>
