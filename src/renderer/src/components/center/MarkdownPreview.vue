<template>
  <div class="md-preview-wrapper" ref="wrapperEl">
    <div
      class="md-preview"
      :class="{ 'md-preview--fill': fillWidth }"
      v-html="html"
      @click="handleMarkdownLinkClick"
      @mouseover="handleMarkdownLinkHover"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, nextTick } from 'vue'
import MarkdownIt from 'markdown-it'
// 本组件的 markdown-it 实例（html: true）**没有**挂 markdown.ts 的 file_ref 规则，
// 因此普通文本里的路径不会变成 `a.md-file-ref`；但文档源码里若直接写了
// `<a class="md-file-ref" data-path="…">`（html: true 会原样透传），也应当与聊天侧一致地
// 悬停预检置灰。handleMarkdownLinkHover 对非 `.md-file-ref` 锚点直接 return，零副作用。
import { handleMarkdownLinkClick, handleMarkdownLinkHover } from '../../utils/markdownLink'
import { applyScrollRatio, computeScrollRatio } from '../../composables/useMarkdownViewMode'

const props = defineProps<{
  content: string
  /** 分栏 / 纯预览下放开 `.md-preview` 的 800px 限宽，避开右侧大片空白。 */
  fillWidth?: boolean
}>()

const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: false
})

const html = ref('')
/** 滚动容器（也是外部单向同步滚动的写入目标）。 */
const wrapperEl = ref<HTMLElement | null>(null)

function render() {
  // `v-html` 是整体替换 DOM：内容高度会瞬时变 0，滚动容器被浏览器夹回顶部。
  // 分栏里边打字边预览时这会让预览“跳回顶部”——渲染前记住位置（像素 + 比例），
  // DOM 更新后的 nextTick 里恢复（高度没变恢复像素，高度变了按比例）。
  const el = wrapperEl.value
  const prevTop = el ? el.scrollTop : 0
  const prevScrollHeight = el ? el.scrollHeight : 0
  const prevRatio = el ? computeScrollRatio(el.scrollTop, el.scrollHeight, el.clientHeight) : 0

  try {
    html.value = md.render(props.content || '')
  } catch {
    html.value = '<p style="color:#e55">Render error</p>'
  }

  if (!el) return
  void nextTick(() => {
    const cur = wrapperEl.value
    if (!cur) return
    const max = Math.max(0, cur.scrollHeight - cur.clientHeight)
    const target = cur.scrollHeight === prevScrollHeight
      ? prevTop
      : applyScrollRatio(prevRatio, cur.scrollHeight, cur.clientHeight)
    cur.scrollTop = Math.max(0, Math.min(max, target))
  })
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null

watch(() => props.content, () => {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(render, 100)
}, { immediate: false })

onMounted(() => {
  render()
})

/** 预览滚动容器（供编辑器 → 预览单向比例同步写入）。 */
function getScrollElement(): HTMLElement | null {
  return wrapperEl.value
}

/** 按 0~1 比例设置预览滚动位置。 */
function scrollToRatio(ratio: number): void {
  const el = wrapperEl.value
  if (!el) return
  el.scrollTop = applyScrollRatio(ratio, el.scrollHeight, el.clientHeight)
}

defineExpose({ getScrollElement, scrollToRatio })
</script>

<style scoped>
.md-preview-wrapper {
  height: 100%;
  overflow: auto;
  padding: 20px 24px;
  background: var(--bg-primary);
}
.md-preview {
  font-size: var(--text-md);
  line-height: 1.7;
  color: var(--text-primary);
  max-width: 800px;
}
/* 分栏 / 纯预览：容器宽度有限，放开 800px 限宽避免右侧大片空白 */
.md-preview--fill {
  max-width: none;
}
.md-preview :deep(h1) { font-size: 1.8em; font-weight: 700; margin: 0.8em 0 0.4em; border-bottom: 1px solid var(--border-color); padding-bottom: 0.2em; }
.md-preview :deep(h2) { font-size: 1.5em; font-weight: 700; margin: 0.8em 0 0.4em; border-bottom: 1px solid var(--border-color); padding-bottom: 0.2em; }
.md-preview :deep(h3) { font-size: 1.25em; font-weight: 700; margin: 0.8em 0 0.4em; }
.md-preview :deep(h4) { font-size: 1.1em; font-weight: 600; margin: 0.8em 0 0.4em; }
.md-preview :deep(h5) { font-size: 1em; font-weight: 600; margin: 0.8em 0 0.4em; }
.md-preview :deep(h6) { font-size: 0.9em; font-weight: 600; color: var(--text-secondary); margin: 0.8em 0 0.4em; }
.md-preview :deep(p) { margin: 0.6em 0; }
.md-preview :deep(a) { color: var(--text-accent); text-decoration: none; }
.md-preview :deep(a:hover) { text-decoration: underline; }
.md-preview :deep(strong) { font-weight: 700; }
.md-preview :deep(em) { font-style: italic; }
.md-preview :deep(del) { text-decoration: line-through; }
.md-preview :deep(ul) { list-style: disc; padding-left: 2em; margin: 0.6em 0; }
.md-preview :deep(ol) { list-style: decimal; padding-left: 2em; margin: 0.6em 0; }
.md-preview :deep(li) { margin: 0.2em 0; }
.md-preview :deep(li > ul, li > ol) { margin: 0.2em 0; }
.md-preview :deep(blockquote) {
  border-left: 3px solid var(--border-color);
  padding-left: 1em;
  margin: 0.8em 0;
  color: var(--text-secondary);
}
.md-preview :deep(code) {
  font-family: 'SF Mono', 'Monaco', 'Menlo', monospace;
  font-size: 0.85em;
  background: var(--bg-secondary);
  padding: 0.15em 0.35em;
  border-radius: 3px;
}
.md-preview :deep(pre) {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 12px 14px;
  overflow-x: auto;
  margin: 0.8em 0;
}
.md-preview :deep(pre code) {
  background: none;
  padding: 0;
  font-size: 0.85em;
  line-height: 1.5;
}
.md-preview :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 0.8em 0;
}
.md-preview :deep(th) {
  border: 1px solid var(--border-color);
  padding: 6px 12px;
  font-weight: 600;
  background: var(--bg-secondary);
  text-align: left;
}
.md-preview :deep(td) {
  border: 1px solid var(--border-color);
  padding: 6px 12px;
}
.md-preview :deep(hr) {
  border: none;
  border-top: 1px solid var(--border-color);
  margin: 1.2em 0;
}
.md-preview :deep(img) { max-width: 100%; border-radius: 4px; }
</style>
