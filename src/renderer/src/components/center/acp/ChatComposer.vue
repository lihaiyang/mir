<template>
  <div class="composer" :class="{ 'is-disabled': disabled }">
    <!-- Slash command picker -->
    <div v-if="slashPopupOpen" class="slash-popup" role="listbox">
      <button
        v-for="(command, index) in filteredCommands"
        :key="command.name"
        class="slash-item"
        :class="{ 'is-active': index === activeIndex }"
        type="button"
        role="option"
        :aria-selected="index === activeIndex"
        @mousedown.prevent="pickCommand(command)"
        @mouseenter="activeIndex = index"
      >
        <span class="slash-name">/{{ command.name }}</span>
        <span class="slash-desc">{{ command.description }}</span>
      </button>
    </div>

    <!-- @ file/folder mention picker -->
    <div v-else-if="mentionPopupOpen" class="slash-popup mention-popup" role="listbox">
      <div class="mention-header">
        <span class="mention-header-title">
          {{ t('acp.composer.atMentionHint', '{\'@\'} mention files or folders') }}
        </span>
        <span class="mention-header-nav">
          {{ t('acp.composer.atMentionNavHint', '↑↓ Navigate · Enter / Tab Insert · Esc Close') }}
        </span>
      </div>
      <div v-if="mentionLoading && !mentionItems.length" class="mention-status">
        {{ t('acp.composer.atMentionLoading', 'Searching paths…') }}
      </div>
      <div v-else-if="!mentionLoading && !mentionItems.length" class="mention-status">
        {{ t('acp.composer.atMentionEmpty', 'No matching files or folders') }}
      </div>
      <div v-else ref="mentionListEl" class="mention-list">
        <button
          v-for="(entry, index) in mentionItems"
          :key="`${entry.kind}:${entry.insertPath}`"
          class="slash-item mention-item"
          :class="{ 'is-active': index === mentionActiveIndex }"
          type="button"
          role="option"
          :aria-selected="index === mentionActiveIndex"
          @mousedown.prevent="pickMention(entry)"
          @mouseenter="mentionActiveIndex = index"
        >
          <Icon
            :name="entry.kind === 'directory' ? 'folder' : 'file'"
            :size="14"
            :class-name="entry.kind === 'directory' ? 'mention-icon is-dir' : 'mention-icon'"
          />
          <span class="mention-name">
            {{ entry.name }}<template v-if="entry.kind === 'directory'">/</template>
          </span>
          <span class="mention-path">{{ entry.insertPath }}<template v-if="entry.kind === 'directory'">/</template></span>
        </button>
      </div>
    </div>

    <div v-if="queuedItems.length > 0" class="composer-queue">
      <div class="composer-queue-header">
        <span class="composer-queue-title">
          {{ t('acp.composer.queueTitle', { count: queuedItems.length }, '排队中 · {count} 条') }}
        </span>
        <button type="button" class="composer-queue-withdraw" @click="emit('withdraw')">
          {{ t('acp.composer.withdrawAll', '全部撤回') }}
        </button>
      </div>
      <div class="composer-queue-list">
        <div
          v-for="(item, idx) in queuedItems"
          :key="item.inputId"
          class="composer-queue-item"
          :title="queuedItemTitle(item)"
        >
          <span class="composer-queue-idx">{{ idx + 1 }}</span>
          <span class="composer-queue-channel">{{ queuedChannelLabel(item) }}</span>
          <span class="composer-queue-preview">{{ queuedItemPreview(item) }}</span>
        </div>
      </div>
    </div>

    <div
      class="composer-box"
      :class="{ 'is-dragover': dragOver }"
      @dragover.prevent="dragOver = true"
      @dragleave.prevent="dragOver = false"
      @drop.prevent="onDrop"
    >
      <!-- Pending image attachments -->
      <div v-if="images.length > 0" class="composer-images">
        <div v-for="(img, idx) in images" :key="idx" class="composer-image-chip">
          <img :src="`data:${img.mimeType};base64,${img.data}`" :alt="img.name || 'image'" class="composer-image-thumb" />
          <button
            type="button"
            class="composer-image-remove"
            :title="t('common.remove', 'Remove')"
            @click="removeImage(idx)"
           :aria-label="t('common.remove', 'Remove')">
            <Icon name="x" :size="10" />
          </button>
        </div>
      </div>

      <textarea
        ref="inputEl"
        v-model="text"
        class="composer-input"
        rows="1"
        :placeholder="placeholderText"
        :disabled="disabled"
        @keydown="onKeydown"
        @input="onInput"
        @click="syncCursor"
        @keyup="onKeyup"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
        @blur="onBlur"
        @paste="onPaste"
      />
      <div class="composer-bar">
        <input
          ref="fileInputEl"
          type="file"
          accept="image/*"
          multiple
          class="composer-file-input"
          @change="onFileSelect"
        />
        <button
          class="composer-attach"
          type="button"
          :disabled="disabled"
          :title="t('acp.composer.attachImage', 'Attach image')"
          @click="fileInputEl?.click()"
         :aria-label="t('acp.composer.attachImage', 'Attach image')">
          <Icon name="plus" :size="13" />
        </button>
        <span class="composer-hint">{{ hintText }}</span>
        <!-- Stop 与 Send 并存：忙的时候也照样能发消息，打不打断由 Agent 自己决定 -->
        <button
          v-if="busy"
          class="composer-stop"
          type="button"
          :title="t('acp.composer.stop', 'Stop')"
          @click="emit('cancel')"
         :aria-label="t('acp.composer.stop', 'Stop')">
          <Icon name="x" :size="12" />
          <span>{{ t('acp.composer.stop', 'Stop') }}</span>
        </button>
        <button
          class="composer-send"
          type="button"
          :disabled="!canSend"
          :title="sendTitle"
          @click="submit()"
         :aria-label="t('acp.composer.send', 'Send')">
          <Icon name="send" :size="13" />
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import type { AcpQueuedInputItem, AvailableCommand } from '@shared/acp'

const props = withDefaults(
  defineProps<{
    sessionId?: string
    cwd?: string
    disabled?: boolean
    busy?: boolean
    /** 是否属于 Mir 全局主会话（忙碌时默认排队而非插话） */
    isMainAssistant?: boolean
    /** 已交给 Agent 但还没送达的插话条数（可撤回） */
    queued?: number
    /** 排队中等待送达的消息详情列表 */
    queuedItems?: AcpQueuedInputItem[]
    availableCommands?: AvailableCommand[]
    placeholder?: string
    /** Lets the parent push text (e.g. a slash-command chip) into the composer. */
    seed?: { text: string; key: number } | null
  }>(),
  {
    sessionId: '',
    cwd: '',
    disabled: false,
    busy: false,
    isMainAssistant: false,
    queued: 0,
    queuedItems: () => [],
    availableCommands: () => [],
    placeholder: '',
    seed: null
  }
)

export interface ComposerImage {
  data: string
  mimeType: string
  name?: string
}

interface MentionTrigger {
  start: number
  end: number
  query: string
}

const emit = defineEmits<{
  send: [payload: { text: string; images: ComposerImage[]; mode: InputMode }]
  cancel: []
  withdraw: []
}>()

/** auto = 交给 Agent 自己判断；其余是用户的显式手势 */
type InputMode = 'auto' | 'steer' | 'preempt' | 'defer'

const { t } = useI18n()

const MAX_TEXTAREA_HEIGHT = 160
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MENTION_LIMIT = 30
const MENTION_DEBOUNCE_MS = 90

const inputEl = ref<HTMLTextAreaElement | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)
const mentionListEl = ref<HTMLElement | null>(null)
const text = ref('')
const cursorPos = ref(0)
const isComposing = ref(false)
const images = ref<ComposerImage[]>([])
const dragOver = ref(false)
const activeIndex = ref(0)
const dismissed = ref(false)

const mentionDismissed = ref(false)
const mentionItems = ref<PathMentionEntry[]>([])
const mentionActiveIndex = ref(0)
const mentionLoading = ref(false)
let mentionTimer: ReturnType<typeof setTimeout> | null = null
let mentionReqSeq = 0

const placeholderText = computed(
  () => props.placeholder || t('acp.composer.placeholder', 'Ask the agent…')
)

const hintText = computed(() =>
  props.busy
    ? props.isMainAssistant
      ? t('acp.composer.busyHintMain', '正在干活，发送将排队等待本轮结束 · ⌘Enter 强制打断')
      : t('acp.composer.busyHint', '正在干活，随时可以再发消息 · ⌘Enter 强制打断')
    : t('acp.composer.hint', 'Enter 发送 · Shift+Enter 换行')
)

/** 忙不忙都能发：这是「像真人对话」的关键 */
const canSend = computed(
  () => !props.disabled && (text.value.trim().length > 0 || images.value.length > 0)
)

const sendTitle = computed(() =>
  props.busy
    ? props.isMainAssistant
      ? t('acp.composer.sendWhileBusyMain', '发送（将排队等待本轮结束）')
      : t('acp.composer.sendWhileBusy', '发给他（由他决定是否打断当前任务）')
    : t('acp.composer.send', '发送')
)

function queuedChannelLabel(item: AcpQueuedInputItem): string {
  switch (item.channel) {
    case 'desktop':
      return t('acp.composer.channelDesktop', '桌面')
    case 'qq':
      return t('acp.composer.channelQq', 'QQ')
    case 'feishu':
      return t('acp.composer.channelFeishu', '飞书')
    case 'wechat':
      return t('acp.composer.channelWechat', '微信')
    case 'web':
      return t('acp.composer.channelWeb', 'Web')
    default:
      return item.channelLabel || t('acp.composer.channelSystem', '系统')
  }
}

function queuedImageTag(count: number): string {
  if (count <= 0) return ''
  return count === 1
    ? t('acp.composer.imageTagSingle', '[图片]')
    : t('acp.composer.imageTagMultiple', { count }, '[图片×{count}]')
}

function queuedItemPreview(item: AcpQueuedInputItem): string {
  const textPart = (item.text ?? '').replace(/\s+/g, ' ').trim()
  const imgTag = queuedImageTag(item.images?.length ?? 0)
  if (textPart && imgTag) return `${textPart} ${imgTag}`
  return textPart || imgTag
}

function queuedItemTitle(item: AcpQueuedInputItem): string {
  const channel = queuedChannelLabel(item)
  const textPart = (item.text ?? '').trim()
  const imgTag = queuedImageTag(item.images?.length ?? 0)
  const body = textPart && imgTag ? `${textPart} ${imgTag}` : textPart || imgTag
  return `[${channel}] ${body}`
}

/** Current `/xxx` query while the user is typing a command name. */
const commandQuery = computed<string | null>(() => {
  const value = text.value
  if (!value.startsWith('/') || value.includes('\n')) return null
  const query = value.slice(1)
  if (query.includes(' ')) return null
  return query.toLowerCase()
})

const filteredCommands = computed<AvailableCommand[]>(() => {
  const query = commandQuery.value
  if (query === null || !props.availableCommands.length) return []
  return props.availableCommands
    .filter((command) => command.name.toLowerCase().includes(query))
    .slice(0, 8)
})

const slashPopupOpen = computed(() => !dismissed.value && filteredCommands.value.length > 0)

/**
 * 解析当前光标前的 `@<query>` 触发态：
 * - `@` 必须在行首，或前一个字符是空白字符（空格 / Tab / 换行）
 * - `@` 到光标之间不能出现空白字符或换行
 */
const mentionTrigger = computed<MentionTrigger | null>(() => {
  if (props.disabled) return null
  if (slashPopupOpen.value) return null
  const value = text.value
  const pos = Math.max(0, Math.min(cursorPos.value, value.length))
  const before = value.slice(0, pos)
  const atIdx = before.lastIndexOf('@')
  if (atIdx < 0) return null
  if (atIdx > 0 && !/\s/.test(before[atIdx - 1])) return null
  const query = before.slice(atIdx + 1)
  if (/[\s\r\n]/.test(query)) return null
  return { start: atIdx, end: pos, query }
})

const mentionPopupOpen = computed(
  () => !slashPopupOpen.value && !mentionDismissed.value && mentionTrigger.value !== null
)

watch(text, () => {
  dismissed.value = false
})

watch(commandQuery, () => {
  activeIndex.value = 0
})

watch(
  () => [mentionTrigger.value?.start, mentionTrigger.value?.query, props.cwd] as const,
  ([start, query], prev) => {
    const prevStart = prev?.[0]
    const prevQuery = prev?.[1]
    if (start === undefined || query === undefined) {
      cancelMentionFetch()
      mentionItems.value = []
      mentionLoading.value = false
      mentionDismissed.value = false
      return
    }
    if (start !== prevStart || query !== prevQuery) {
      mentionDismissed.value = false
    }
    scheduleMentionFetch(query)
  }
)

watch(mentionPopupOpen, (open) => {
  if (!open) return
  const trigger = mentionTrigger.value
  if (trigger && mentionItems.value.length === 0 && !mentionLoading.value) {
    scheduleMentionFetch(trigger.query, true)
  }
})

watch(mentionActiveIndex, () => {
  void nextTick(() => scrollActiveMentionIntoView())
})

watch(
  () => props.seed,
  (seed) => {
    if (!seed) return
    text.value = seed.text
    cursorPos.value = seed.text.length
    void nextTick(() => {
      resize()
      focusInput()
      syncCursor()
    })
  },
  { deep: false }
)

onMounted(() => {
  resize()
  focusInput()
  syncCursor()
})

onUnmounted(() => {
  cancelMentionFetch()
})

function cancelMentionFetch(): void {
  if (mentionTimer) {
    clearTimeout(mentionTimer)
    mentionTimer = null
  }
  mentionReqSeq++
}

function scheduleMentionFetch(query: string, immediate = false): void {
  if (mentionTimer) {
    clearTimeout(mentionTimer)
    mentionTimer = null
  }
  if (isComposing.value) return
  const seq = ++mentionReqSeq
  mentionLoading.value = true

  const run = async () => {
    try {
      const result = await window.electronAPI.listPathMentions({
        cwd: props.cwd || undefined,
        query,
        limit: MENTION_LIMIT
      })
      if (seq !== mentionReqSeq) return
      mentionItems.value = Array.isArray(result) ? result : []
      mentionActiveIndex.value = 0
    } catch {
      if (seq !== mentionReqSeq) return
      mentionItems.value = []
    } finally {
      if (seq === mentionReqSeq) mentionLoading.value = false
    }
  }

  if (immediate || query === '' || query.endsWith('/')) {
    void run()
  } else {
    mentionTimer = setTimeout(() => {
      mentionTimer = null
      void run()
    }, MENTION_DEBOUNCE_MS)
  }
}

function scrollActiveMentionIntoView(): void {
  const container = mentionListEl.value
  if (!container) return
  const active = container.querySelector('.mention-item.is-active') as HTMLElement | null
  active?.scrollIntoView({ block: 'nearest' })
}

function focusInput(): void {
  inputEl.value?.focus()
}

function syncCursor(): void {
  const el = inputEl.value
  if (!el) return
  cursorPos.value = el.selectionStart ?? text.value.length
}

function onInput(): void {
  resize()
  syncCursor()
}

function onKeyup(event: KeyboardEvent): void {
  if (['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(event.key)) return
  syncCursor()
}

function onCompositionStart(): void {
  isComposing.value = true
}

function onCompositionEnd(): void {
  isComposing.value = false
  syncCursor()
  const trigger = mentionTrigger.value
  if (trigger && !mentionDismissed.value && !slashPopupOpen.value) {
    scheduleMentionFetch(trigger.query, true)
  }
}

function onBlur(): void {
  // 点击候选按钮时使用了 @mousedown.prevent，不会触发 blur 抢焦点；
  // 真正失焦时关闭候选浮层。
  mentionDismissed.value = true
}

function resize(): void {
  const el = inputEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
  el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden'
}

function readFileAsImage(file: File): Promise<ComposerImage | null> {
  if (!file.type.startsWith('image/') || file.size > MAX_IMAGE_BYTES) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) {
        resolve(null)
        return
      }
      resolve({
        data: result.slice(comma + 1),
        mimeType: file.type || 'image/png',
        name: file.name
      })
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

async function addImageFiles(files: FileList | File[]): Promise<void> {
  for (const file of Array.from(files)) {
    const img = await readFileAsImage(file)
    if (img) images.value.push(img)
  }
}

function removeImage(index: number): void {
  images.value.splice(index, 1)
}

function onPaste(event: ClipboardEvent): void {
  const items = event.clipboardData?.items
  if (!items) return
  const imageFiles: File[] = []
  for (const item of Array.from(items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile()
      if (f) imageFiles.push(f)
    }
  }
  if (imageFiles.length > 0) {
    event.preventDefault()
    void addImageFiles(imageFiles)
  }
}

function onDrop(event: DragEvent): void {
  dragOver.value = false
  if (props.disabled) return
  const files = event.dataTransfer?.files
  if (files?.length) void addImageFiles(files)
}

function onFileSelect(event: Event): void {
  const input = event.target as HTMLInputElement
  if (input.files?.length) {
    void addImageFiles(input.files)
    input.value = ''
  }
}

function submit(mode: InputMode = 'auto'): void {
  if (!canSend.value) return
  const value = text.value.trim()
  const attachedImages = [...images.value]
  if (!value && attachedImages.length === 0) return
  emit('send', { text: value, images: attachedImages, mode })
  text.value = ''
  cursorPos.value = 0
  images.value = []
  dismissed.value = true
  mentionDismissed.value = true
  void nextTick(() => {
    resize()
    focusInput()
  })
}

function pickCommand(command: AvailableCommand): void {
  const nextText = `/${command.name} `
  text.value = nextText
  cursorPos.value = nextText.length
  dismissed.value = true
  void nextTick(() => {
    resize()
    focusInput()
    inputEl.value?.setSelectionRange(nextText.length, nextText.length)
  })
}

function formatMentionFileToken(insertPath: string): string {
  // 若文件路径包含空白字符，自动加上双引号避免按空格截断
  if (/\s/.test(insertPath)) {
    return `@"${insertPath}" `
  }
  return `@${insertPath} `
}

function pickMention(entry: PathMentionEntry): void {
  const trigger = mentionTrigger.value
  if (!trigger) return

  const before = text.value.slice(0, trigger.start)
  const after = text.value.slice(trigger.end)

  if (entry.kind === 'directory') {
    const cleanDir = entry.insertPath.replace(/\/+$/, '')
    const replacement = `@${cleanDir}/`
    const nextValue = `${before}${replacement}${after}`
    const nextCursor = before.length + replacement.length
    text.value = nextValue
    cursorPos.value = nextCursor
    mentionDismissed.value = false
    void nextTick(() => {
      resize()
      focusInput()
      inputEl.value?.setSelectionRange(nextCursor, nextCursor)
    })
    return
  }

  // File selected: insert `@<path> ` (with trailing space unless already followed by whitespace)
  const rawToken = formatMentionFileToken(entry.insertPath)
  const replacement = /^\s/.test(after) ? rawToken.trimEnd() : rawToken
  const nextValue = `${before}${replacement}${after}`
  const nextCursor = before.length + replacement.length
  text.value = nextValue
  cursorPos.value = nextCursor
  mentionDismissed.value = true
  void nextTick(() => {
    resize()
    focusInput()
    inputEl.value?.setSelectionRange(nextCursor, nextCursor)
  })
}

function onKeydown(event: KeyboardEvent): void {
  // Never intercept or submit while an IME composition session is active.
  if (event.isComposing || isComposing.value) return

  if (slashPopupOpen.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      activeIndex.value = (activeIndex.value + 1) % filteredCommands.value.length
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const length = filteredCommands.value.length
      activeIndex.value = (activeIndex.value - 1 + length) % length
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      dismissed.value = true
      return
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault()
      const command = filteredCommands.value[activeIndex.value]
      if (command) pickCommand(command)
      return
    }
  }

  if (mentionPopupOpen.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (mentionItems.value.length > 0) {
        mentionActiveIndex.value = (mentionActiveIndex.value + 1) % mentionItems.value.length
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const len = mentionItems.value.length
      if (len > 0) {
        mentionActiveIndex.value = (mentionActiveIndex.value - 1 + len) % len
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      mentionDismissed.value = true
      return
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      const entry = mentionItems.value[mentionActiveIndex.value]
      if (entry) {
        event.preventDefault()
        pickMention(entry)
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        return
      }
    }
  }

  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    // ⌘/Ctrl+Enter：明确要求他放下手头的事
    submit(event.metaKey || event.ctrlKey ? 'preempt' : 'auto')
  }
}
</script>

<style scoped>
.composer {
  position: relative;
  flex-shrink: 0;
  padding: var(--space-3) max(var(--space-6), calc((100% - 920px) / 2)) var(--space-4);
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-primary);
}

.composer-box {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-2);
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.composer-box:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.composer-box.is-dragover {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.composer-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px var(--space-4) 0;
}
.composer-image-chip {
  position: relative;
  width: 52px;
  height: 52px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
}
.composer-image-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.composer-image-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.composer-queue {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 0 2px 6px;
  padding: 5px var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.composer-queue-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  line-height: 1.3;
}
.composer-queue-title {
  font-size: var(--text-2xs);
  font-weight: 500;
  color: var(--text-faint);
}
.composer-queue-withdraw {
  padding: 1px var(--space-2);
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}
.composer-queue-withdraw:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.composer-queue-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 120px;
  overflow-y: auto;
}
.composer-queue-item {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 2px 0;
  line-height: 1.4;
}
.composer-queue-idx {
  flex-shrink: 0;
  min-width: 14px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  text-align: center;
}
.composer-queue-channel {
  flex-shrink: 0;
  padding: 0 5px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  line-height: 1.4;
}
.composer-queue-preview {
  flex: 1;
  min-width: 0;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-file-input { display: none; }
.composer-attach {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
}
.composer-attach:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.composer-attach:disabled { opacity: 0.4; }
.composer.is-disabled .composer-box { opacity: 0.6; }

.composer-input {
  width: 100%;
  min-height: 44px;
  max-height: 220px;
  padding: 10px var(--space-4) 2px;
  border: none;
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--text-base);
  line-height: var(--leading-lg);
  resize: none;
  overflow-y: hidden;
}
.composer-input:focus {
  border: none;
  box-shadow: none;
}
.composer-input::placeholder { color: var(--text-faint); }

.composer-bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px var(--space-2) 6px var(--space-4);
}
.composer-hint {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: var(--radius-sm);
  color: var(--accent-strong);
}
.composer-send:hover:not(:disabled) { background: var(--bg-hover); }
.composer-send:disabled { color: var(--text-faint); }
.composer-send:not(:disabled) { color: var(--accent-strong); }

.composer-stop {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  color: var(--text-danger);
}
.composer-stop:hover { background: var(--bg-hover); }

/* slash command & @ mention popup */
.slash-popup {
  position: absolute;
  left: max(var(--space-6), calc((100% - 920px) / 2));
  right: max(var(--space-6), calc((100% - 920px) / 2));
  bottom: calc(100% - var(--space-1));
  z-index: 20;
  max-height: 260px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-panel);
}
.slash-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  text-align: left;
}
.slash-item.is-active { background: var(--bg-selected); }
.slash-name {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--accent-strong);
}
.slash-desc {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mention-popup {
  display: flex;
  flex-direction: column;
  max-height: 296px;
  overflow: hidden;
  padding: 0;
}
.mention-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: var(--text-2xs);
  color: var(--text-faint);
}
.mention-header-title {
  font-weight: 500;
  color: var(--text-secondary);
}
.mention-header-nav {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mention-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}
.mention-status {
  padding: 12px 12px;
  font-size: var(--text-xs);
  color: var(--text-faint);
  text-align: center;
}
.mention-item {
  align-items: center;
  padding: 6px 10px;
}
.mention-icon {
  color: var(--text-secondary);
  flex-shrink: 0;
}
.mention-icon.is-dir {
  color: var(--accent-strong);
}
.mention-name {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--text-primary);
}
.mention-path {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}
</style>
