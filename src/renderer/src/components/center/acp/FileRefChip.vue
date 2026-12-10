<template>
  <button
    class="file-ref-chip"
    :class="`file-ref-chip--${size}`"
    type="button"
    :title="fullLabel"
    :aria-label="fullLabel"
    @click="onClick"
    @contextmenu="onContextMenu"
  >
    <Icon name="file" :size="size === 'xs' ? 10 : 11" class="file-ref-icon" />
    <span class="file-ref-label">{{ displayLabel }}</span>
    <span v-if="line" class="file-ref-line">{{ line }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import { useContextMenu } from '../../../composables/useContextMenu'
import { isPreviewableDocument } from '../../../utils/docPreview'
import {
  copyTargetPath,
  middleTruncate,
  normalizeTargetPath,
  openFileForPreview,
  revealInFinder
} from '../../../utils/openTarget'

/**
 * 会话里可点击的文件引用 chip：单击打开 / 激活文件预览标签，右键给出
 * 打开、在访达中显示、复制路径三个动作。
 *
 * 路径展示做「中间省略」（保留首尾片段），用字符预算而不是 `direction: rtl`，
 * 避免路径被反向渲染（`src/main/ipc.ts` 会显示成 `ts/cip/niam/crs`）。
 */
const props = withDefaults(
  defineProps<{
    path: string
    line?: number
    label?: string
    size?: 'sm' | 'xs'
  }>(),
  { size: 'sm', line: undefined, label: undefined }
)

const { t } = useI18n()
const { show: showMenu } = useContextMenu()

const MAX_CHARS = computed(() => (props.size === 'xs' ? 32 : 44))

const normalizedPath = computed(() => normalizeTargetPath(props.path))

const fullLabel = computed(() => {
  const p = normalizedPath.value || props.path
  return props.line ? `${p}:${props.line}` : p
})

const displayLabel = computed(() => {
  const p = normalizedPath.value || props.path
  const base = props.label ?? p
  const budget = Math.max(8, MAX_CHARS.value - (props.line ? 4 : 0))
  return middleTruncate(base, budget)
})

function onClick(): void {
  openFileForPreview(props.path, props.line)
}

function onContextMenu(event: MouseEvent): void {
  showMenu(event, [
    {
      // 文档类（pdf/doc/docx）走内置预览，其余走编辑器标签。
      label: isPreviewableDocument(props.path)
        ? t('fileRef.preview', '预览')
        : t('fileRef.open', '打开'),
      icon: 'file-text',
      action: () => openFileForPreview(props.path, props.line)
    },
    {
      label: t('fileRef.revealInFinder', '在访达中显示'),
      icon: 'external-link',
      action: () => revealInFinder(props.path)
    },
    {
      label: t('fileRef.copyPath', '复制路径'),
      icon: 'copy',
      action: () => copyTargetPath(props.path)
    }
  ])
}
</script>

<style scoped>
.file-ref-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 3px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  text-align: left;
  vertical-align: baseline;
  transition:
    border-color var(--transition-fast) ease,
    color var(--transition-fast) ease;
}
.file-ref-chip:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}
.file-ref-chip--xs {
  padding: 1px 6px;
  gap: 3px;
}
.file-ref-icon {
  flex-shrink: 0;
  color: var(--text-faint);
}
.file-ref-chip:hover .file-ref-icon { color: var(--accent-strong); }
.file-ref-label {
  min-width: 0;
  font-family: var(--font-mono);
  overflow: hidden;
  white-space: nowrap;
}
.file-ref-line {
  flex-shrink: 0;
  color: var(--text-faint);
  font-family: var(--font-mono);
}
</style>
