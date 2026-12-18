<template>
  <div class="chat-message" :class="`chat-message--${item.kind}`">
    <!-- User message: right-aligned plain-text bubble + 送达回执 -->
    <div v-if="item.kind === 'user'" class="user-row">
      <!-- 内联时间戳：贴在气泡左下角，不额外占一行高度（原来的 hover title 浮层已移除） -->
      <span v-if="timeText" class="msg-time msg-time--user">{{ timeText }}</span>
      <div class="user-col">
        <div class="user-bubble" :class="{ 'is-pending': item.delivery === 'pending' }">
          <div v-if="item.images?.length" class="user-images">
            <img
              v-for="(img, idx) in item.images"
              :key="idx"
              :src="`data:${img.mimeType};base64,${img.data}`"
              :alt="img.name || 'image'"
              loading="lazy"
              decoding="async"
              class="user-image"
              data-image-zoom="message"
              role="button"
              tabindex="0"
              :aria-label="t('common.imagePreview', '图片预览')"
              @click="openUserImage(img)"
              @keydown.enter.prevent="openUserImage(img)"
              @keydown.space.prevent="openUserImage(img)"
            />
          </div>
          <span v-if="item.text">{{ item.text }}</span>
        </div>
        <div v-if="receiptText" class="user-receipt" :class="`user-receipt--${receiptTone}`">
          <span class="user-receipt-ticks">{{ receiptTicks }}</span>
          <span>{{ receiptText }}</span>
        </div>
      </div>
    </div>

    <!-- Agent message: markdown, streamed -->
    <div v-else-if="item.kind === 'agent'" class="agent-row">
      <div class="agent-body">
        <div
          class="markdown"
          v-html="agentHtml"
          @click="handleAgentClick"
          @contextmenu="handleMarkdownLinkContextMenu"
          @mouseover="handleMarkdownLinkHover"
        />
        <div v-if="agentStepDurationText" class="agent-step-meta">
          {{ t('acp.chat.generatingReply', 'Generating reply') }} ·
          <span class="agent-step-duration">{{ agentStepDurationText }}</span>
        </div>
        <div v-if="truncated" class="truncated-row">
          <span class="truncated-text">{{ t('acp.chat.truncated', 'Message truncated for display') }}</span>
          <button class="link-btn" @click="showFull = true">
            {{ t('acp.chat.showFull', 'Show full message') }}
          </button>
        </div>
        <div v-if="item.maxTokensTruncated" class="max-tokens-row">
          <Icon name="alert-triangle" :size="12" class="max-tokens-icon" />
          <span class="max-tokens-text">
            {{
              t(
                'acp.chat.maxTokensTruncated',
                'Reply reached the maximum output length and was truncated'
              )
            }}
          </span>
        </div>
      </div>
      <!-- 内联时间戳：右侧对齐首行，用 flex 预留宽度 —— 不叠字、不额外占行高 -->
      <span v-if="timeText" class="msg-time msg-time--agent">{{ timeText }}</span>
    </div>

    <!-- Thought block: collapsible, muted, collapsed once finished -->
    <div v-else-if="item.kind === 'thought'" class="thought-row">
      <button class="thought-head" type="button" @click="expanded = !expanded" :aria-label="thoughtLabel">
        <span class="thought-chevron" :class="{ 'is-open': expanded }">
          <Icon name="chevron-right" :size="11" />
        </span>
        <span class="thought-label">{{ thoughtLabel }}</span>
        <span class="thought-meta">
          {{ t('acp.chat.thinkingChars', '{count} chars', { named: { count: item.text.length } }) }}
        </span>
        <span v-if="thoughtDurationText" class="thought-meta">· {{ thoughtDurationText }}</span>
        <span v-if="timeText" class="thought-meta msg-time msg-time--faint">· {{ timeText }}</span>
      </button>
      <pre v-if="expanded" class="thought-body">{{ item.text }}</pre>
    </div>

    <!-- Wake notice: minimal hairline separator + optional expandable detail -->
    <div v-else-if="item.kind === 'notice' && item.wakeMeta" class="wake-row">
      <div class="wake-head">
        <span class="wake-line" aria-hidden="true" />
        <button
          v-if="item.wakeMeta.detail"
          type="button"
          class="wake-trigger"
          :aria-expanded="wakeDetailExpanded"
          :title="wakeDetailExpanded ? t('acp.chat.wakeCollapsePrompt', '点击收起完整提示词') : t('acp.chat.wakeExpandPrompt', '点击展开完整提示词')"
          @click="wakeDetailExpanded = !wakeDetailExpanded"
        >
          <span class="wake-chevron" :class="{ 'is-open': wakeDetailExpanded }">
            <Icon name="chevron-right" :size="10" />
          </span>
          <span class="wake-summary">{{ item.wakeMeta.summary || item.text }}</span>
        </button>
        <span v-else class="wake-summary">{{ item.wakeMeta.summary || item.text }}</span>
        <span v-if="wakeDurationText" class="wake-duration">· {{ wakeDurationText }}</span>
        <span class="wake-line" aria-hidden="true" />
      </div>
      <pre v-if="wakeDetailExpanded && item.wakeMeta.detail" class="wake-detail">{{ item.wakeMeta.detail }}</pre>
    </div>

    <!-- Notice: info / warn / error -->
    <div v-else-if="item.kind === 'notice'" class="notice-row" :class="`notice-row--${item.level}`">
      <Icon :name="noticeIcon" :size="13" class="notice-icon" />
      <span class="notice-text">{{ item.text }}</span>
      <span v-if="timeText" class="msg-time msg-time--faint msg-time--trailing">{{ timeText }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import { useAcpStore } from '../../../stores/acp'
import type { ChatItem } from '../../../stores/acp'
import { useSettingsStore } from '../../../stores/settings'
import { formatMessageTime } from '../../../utils/messageTime'
import { renderChatMarkdown } from '../../../utils/markdown'
import {
  handleMarkdownImageClick,
  handleMarkdownLinkClick,
  handleMarkdownLinkContextMenu,
  handleMarkdownLinkHover
} from '../../../utils/markdownLink'
import { useImageLightbox } from '../../../composables/useImageLightbox'
import { ACP_VIEW_ENTERED_AT_KEY, useSmoothReveal } from './useSmoothReveal'
import { stripExplicitSilentMarkerLines } from '@shared/silentTurn'

const props = defineProps<{ item: ChatItem; showAgentDuration?: boolean }>()

/** 回执：让人看得到「他听见了，以及他打算怎么接」 */
const receiptTicks = computed(() => {
  if (props.item.kind !== 'user') return ''
  if (props.item.delivery === 'delivered') return '✓✓'
  if (props.item.delivery === 'acked') return '✓'
  return '·'
})

const receiptTone = computed(() => {
  if (props.item.kind !== 'user') return 'muted'
  const d = props.item.disposition
  if (d === 'preempted') return 'warn'
  if (d === 'steered' || d === 'started') return 'ok'
  return 'muted'
})

const receiptText = computed(() => {
  if (props.item.kind !== 'user') return ''
  const { delivery, disposition, ackNote } = props.item
  if (delivery === 'pending') return t('acp.receipt.sending', '发送中…')
  if (!disposition) return ackNote ?? ''
  const key = `acp.receipt.${disposition}`
  const fallback =
    disposition === 'steered'
      ? '已插入当前任务'
      : disposition === 'preempted'
        ? '已打断'
        : disposition === 'deferred'
          ? '已排队，做完本轮接着看'
          : disposition === 'queued'
            ? '已排队，做完本轮接着看'
            : '已开始'
  return ackNote || t(key, fallback)
})

const { t } = useI18n()
const acpStore = useAcpStore()
const settingsStore = useSettingsStore()
const lightbox = useImageLightbox()

/** 用户消息贴图：直接复用模板里拼好的 data URL。 */
function openUserImage(img: { data: string; mimeType: string; name?: string }): void {
  lightbox.open(`data:${img.mimeType};base64,${img.data}`, img.name || '')
}

/**
 * 消息正文点击：先判图片（放大查看），未命中再走原有链接处理。
 * `[![alt](x.png)](https://…)` 必须先命中图片，否则会误开浏览器标签。
 */
function handleAgentClick(event: MouseEvent): void {
  if (handleMarkdownImageClick(event)) return
  handleMarkdownLinkClick(event)
}

/**
 * 内联时间戳（设置项 settings.showMessageTimestamps，默认开启）。
 * 旧实现是挂在本组件根节点的 `title`（浏览器原生 hover 浮层），已移除；
 * 现在直接渲染在消息旁边，关掉开关时整个节点不渲染。
 */
const timeText = computed(() => {
  if (settingsStore.settings.showMessageTimestamps === false) return ''
  return formatMessageTime(props.item.at, Date.now(), t('acp.chat.timeYesterday', 'Yesterday'))
})

/** Very large messages are truncated until the user asks for the full text. */
const MAX_MESSAGE_CHARS = 200_000

const showFull = ref(false)
const expanded = ref(false)
const wakeDetailExpanded = ref(false)

const wakeDurationText = computed(() => {
  if (props.item.kind !== 'notice' || !props.item.wakeMeta) return ''
  const ms = props.item.turnDurationMs
  if (typeof ms !== 'number' || ms <= 0) return ''
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
})

/** Auto-expand while the thought is streaming, collapse once it is finished. */
watch(
  () => (props.item.kind === 'thought' ? props.item.streaming : false),
  (streaming) => {
    expanded.value = streaming
  },
  { immediate: true }
)

const thoughtLabel = computed(() => {
  if (props.item.kind !== 'thought') return ''
  return props.item.streaming
    ? t('acp.chat.thinking', 'Thinking')
    : t('acp.chat.thought', 'Thought')
})

const thoughtDurationText = computed(() => {
  if (props.item.kind !== 'thought' || props.item.streaming) return ''
  const ms = props.item.durationMs
  if (typeof ms !== 'number' || ms <= 0) return ''
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
})

/** 全文（未展开），供渐进显示使用 */
const fullAgentText = computed(() => (props.item.kind === 'agent' ? props.item.text : ''))

/**
 * 平滑呈现：只在用户开启且本项是 agent 消息时生效。真正流式的 Agent 每次增量
 * 都很小，会原样透传；整段到达的 Agent 才会走打字机展开。
 */
const smoothEnabled = computed(
  () => props.item.kind === 'agent' && props.item.replay !== true && acpStore.config.smoothStreaming === true
)

const viewEnteredAt = inject(ACP_VIEW_ENTERED_AT_KEY, null)

/**
 * 只有「进入当前视图之后才新产生」的消息才在挂载时补跑展开动画：
 * - `isCreatedAfterViewEntered` 避免切入进行中的会话时把已有 streaming 文本从头重播一遍；
 * - `streaming` 说明还在写；`at` 在 2s 内兜住 prompt-end 抢先到达的情况；
 * - 历史回放 / 切换 Tab 重挂载的旧消息不会重播动画；
 * - 即使 `revealOnMount` 为 false，后续新到达的 chunk 仍会由 `useSmoothReveal` 的 `watch(fullText)` 正常平滑展开。
 */
const isCreatedAfterViewEntered =
  viewEnteredAt === null ? true : props.item.at > viewEnteredAt.value
const revealOnMount =
  props.item.kind === 'agent' &&
  props.item.replay !== true &&
  isCreatedAfterViewEntered &&
  (props.item.streaming || Date.now() - props.item.at < 2000)
const { shown: revealedText, finish: finishReveal } = useSmoothReveal(fullAgentText, smoothEnabled, {
  animateFirst: revealOnMount
})

// 当容器从隐藏切回可见时（viewEnteredAt 更新），如果当前消息正处于后台未播完的平滑展开状态，
// 立即跳过剩余旧动画直接显示最新全文，避免切回来还看到滞后的旧进度；后续新到的 chunk 仍正常打字机展开。
if (viewEnteredAt !== null) {
  watch(viewEnteredAt, () => {
    if (revealedText.value.length < fullAgentText.value.length) {
      finishReveal()
    }
  })
}

const agentText = computed(() => {
  if (props.item.kind !== 'agent') return ''
  const raw = revealedText.value
  const text = props.item.streaming ? raw : stripExplicitSilentMarkerLines(raw)
  if (showFull.value || text.length <= MAX_MESSAGE_CHARS) return text
  return text.slice(0, MAX_MESSAGE_CHARS)
})

const agentStepDurationText = computed(() => {
  if (!props.showAgentDuration || props.item.kind !== 'agent' || props.item.streaming) return ''
  const ms = props.item.durationMs
  if (typeof ms !== 'number' || ms < 200) return ''
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
})

const truncated = computed(() => props.item.kind === 'agent' && !showFull.value && props.item.text.length > MAX_MESSAGE_CHARS)

const agentHtml = computed(() => renderChatMarkdown(agentText.value))

const noticeIcon = computed(() => {
  if (props.item.kind !== 'notice') return 'info'
  if (props.item.level === 'warn') return 'alert-triangle'
  if (props.item.level === 'error') return 'x-circle'
  return 'info'
})
</script>

<style scoped>
.chat-message {
  padding: 6px 0;
}

/* ── inline timestamps（替代旧的 hover title 浮层） ──
   小号 + 低对比度；white-space: nowrap 保证永不换行，flex 布局只预留宽度、
   不加高度，所以长列表下消息密度基本不变。 */
.msg-time {
  flex: 0 0 auto;
  font-size: var(--text-2xs);
  line-height: 1.2;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  user-select: none;
  opacity: 0.65;
  transition: opacity var(--transition-fast) ease;
}
.chat-message:hover .msg-time {
  opacity: 1;
}
/* 用户消息：贴在气泡左侧底部，与气泡同一行（不占额外行高） */
.msg-time--user {
  align-self: flex-end;
  margin-right: 8px;
  margin-bottom: 1px;
}
/* 助手消息：右侧对齐首行，flex 预留宽度避免叠字 / 换行 */
.msg-time--agent {
  align-self: flex-start;
  margin-left: 10px;
  padding-top: 1px;
}
/* 思考 / 系统类消息：更淡 */
.msg-time--faint {
  opacity: 0.7;
}
.msg-time--trailing {
  margin-left: auto;
  padding-left: 8px;
}

/* ── user ── */
.user-row {
  display: flex;
  justify-content: flex-end;
}
.user-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.user-image {
  max-width: 180px;
  max-height: 140px;
  border-radius: var(--radius-sm);
  object-fit: cover;
  cursor: zoom-in;
}
.user-col {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  max-width: 78%;
}
.user-receipt {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 2px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.user-receipt--ok { color: var(--text-secondary); }
.user-receipt--warn { color: var(--text-danger); }
.user-receipt-ticks { letter-spacing: -1px; }
.user-bubble.is-pending { opacity: 0.72; }
.user-bubble {
  width: fit-content;
  max-width: 100%;
  padding: 9px 14px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  border-radius: 12px 12px 4px 12px;
  box-shadow: var(--shadow-1);
  color: var(--text-primary);
  font-size: var(--text-md);
  line-height: var(--leading-base);
  white-space: pre-wrap;
  word-break: break-word;
}

/* ── agent ── */
.agent-row {
  display: flex;
  align-items: flex-start;
}
.agent-body {
  flex: 1;
  min-width: 0;
  font-size: var(--text-base);
  line-height: var(--leading-lg);
  color: var(--text-primary);
}
.markdown {
  word-break: break-word;
}
.markdown :deep(p) { margin: 0.45em 0; }
.markdown :deep(p:first-child) { margin-top: 0; }
.markdown :deep(p:last-child) { margin-bottom: 0; }
.markdown :deep(h1),
.markdown :deep(h2),
.markdown :deep(h3),
.markdown :deep(h4) { margin: 0.7em 0 0.35em; font-weight: 600; line-height: 1.3; }
.markdown :deep(h1) { font-size: var(--text-xl); }
.markdown :deep(h2) { font-size: var(--text-lg); }
.markdown :deep(h3) { font-size: var(--text-base); }
.markdown :deep(h4) { font-size: var(--text-md); }
.markdown :deep(ul),
.markdown :deep(ol) { margin: 0.45em 0; padding-left: 1.6em; }
.markdown :deep(ul) { list-style: disc; }
.markdown :deep(ol) { list-style: decimal; }
.markdown :deep(li) { margin: 0.15em 0; }
.markdown :deep(a) { color: var(--accent-strong); text-decoration: none; cursor: pointer; }
.markdown :deep(a:hover) { text-decoration: underline; }
.markdown :deep(code) {
  font-family: var(--font-mono);
  font-size: 0.88em;
  background: var(--bg-elevated);
  padding: 0.12em 0.34em;
  border-radius: var(--radius-xs);
}
.markdown :deep(pre) {
  margin: 0.5em 0;
  padding: var(--space-4);
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  overflow-x: auto;
}
.markdown :deep(pre code) { background: none; padding: 0; font-size: var(--text-sm); line-height: 1.5; }
/* 会话里的文件路径引用（markdown file_ref 规则）：inline code 也要有可点击的暗示
   （accent 文字 + accent 底色），否则和普通 code 长得一模一样，用户不会去点。 */
.markdown :deep(a.md-file-ref) code {
  color: var(--accent-strong);
  background: var(--accent-soft);
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 2px;
}
.markdown :deep(a.md-file-ref:hover) code {
  background: var(--bg-active);
  text-decoration-color: var(--accent-strong);
}
/* 悬停预检未命中（文件不存在）：去掉 accent 文字 / 底色 / 下划线，灰字不可点观感。
   保留 pointer-events，点击仍要能弹「文件不存在」提示。 */
.markdown :deep(a.md-file-ref--missing) code,
.markdown :deep(a.md-file-ref--missing:hover) code {
  color: var(--text-secondary);
  background: none;
  text-decoration: none;
  text-decoration-color: transparent;
}
.markdown :deep(blockquote) {
  margin: 0.5em 0;
  padding-left: var(--space-3);
  border-left: 2px solid var(--border-strong);
  color: var(--text-secondary);
}
.markdown :deep(table) { border-collapse: collapse; margin: 0.5em 0; width: 100%; }
.markdown :deep(th),
.markdown :deep(td) { border: 1px solid var(--border-subtle); padding: 4px 8px; text-align: left; font-size: var(--text-sm); }
.markdown :deep(th) { background: var(--bg-secondary); font-weight: 600; }
.markdown :deep(hr) { border: none; border-top: 1px solid var(--border-subtle); margin: 0.8em 0; }
.markdown :deep(img) { max-width: 100%; border-radius: var(--radius-md); cursor: zoom-in; }

.truncated-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.max-tokens-row {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: var(--space-2);
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  font-size: var(--text-xs);
  color: var(--text-warning);
}
.max-tokens-icon {
  flex-shrink: 0;
}
.max-tokens-text {
  line-height: 1.4;
}
.agent-step-meta {
  margin-top: 2px;
  font-size: var(--text-xs);
  color: var(--text-faint);
  opacity: 0.78;
}
.agent-step-duration {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
}
.link-btn {
  font-size: var(--text-xs);
  color: var(--text-accent);
  padding: 0;
}
.link-btn:hover { background: none; text-decoration: underline; }

/* ── thought ── */
.thought-row {
  padding: 2px 0;
}
.thought-head {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: 2px var(--space-1);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.thought-head:hover { color: var(--text-secondary); }
.thought-chevron {
  display: inline-flex;
  transition: transform var(--transition-fast) ease;
}
.thought-chevron.is-open { transform: rotate(90deg); }
.thought-label {
  font-weight: 500;
  letter-spacing: 0.02em;
}
.thought-meta {
  color: var(--text-faint);
  opacity: 0.75;
}
.thought-body {
  margin: var(--space-1) 0 var(--space-2) 18px;
  padding: 6px 10px 6px var(--space-3);
  border-left: 1px solid var(--border-color);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: color-mix(in srgb, var(--bg-secondary) 55%, transparent);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--text-faint);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}

/* ── notice ── */
.notice-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.notice-row--info {
  color: var(--text-secondary);
  background: var(--bg-secondary);
}
.notice-row--warn {
  color: var(--text-warning);
  background: var(--bg-secondary);
}
.notice-row--error {
  color: var(--text-danger);
  background: var(--bg-secondary);
}
.notice-icon { margin-top: 1px; flex-shrink: 0; }
.notice-text { min-width: 0; white-space: pre-wrap; word-break: break-word; }

/* ── wake divider (minimalist hairline + plain text) ── */
.wake-row {
  padding: 6px 0 2px;
}
.wake-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.wake-line {
  flex: 1;
  min-width: 12px;
  border-top: 1px solid var(--border-subtle);
}
.wake-trigger {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  max-width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font-size: inherit;
  cursor: pointer;
}
.wake-trigger:hover {
  color: var(--text-secondary);
}
.wake-chevron {
  display: inline-flex;
  flex-shrink: 0;
  transition: transform var(--transition-fast) ease;
}
.wake-chevron.is-open {
  transform: rotate(90deg);
}
.wake-summary {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.wake-duration {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
  flex-shrink: 0;
}
.wake-detail {
  margin: var(--space-1) 0;
  padding: var(--space-2) var(--space-3);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow: auto;
  user-select: text;
}
</style>
