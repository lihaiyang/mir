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
        <div class="composer-queue-header-left">
          <span class="composer-queue-title">
            {{ t('acp.composer.queueTitle', { count: queuedItems.length }, '排队中 · {count} 条') }}
          </span>
          <span v-if="hasEditingLock" class="composer-queue-editing-badge">
            {{ t('acp.composer.queueEditingPaused', '编辑中 · 已暂停自动发送') }}
          </span>
        </div>
        <button type="button" class="composer-queue-withdraw" @click="emit('withdraw')">
          {{ t('acp.composer.withdrawAll', '全部撤回') }}
        </button>
      </div>
      <div class="composer-queue-list">
        <div
          v-for="(item, idx) in queuedItems"
          :key="item.inputId"
          class="composer-queue-item"
          :class="{
            'is-editing': editingId === item.inputId,
            'is-expanded': expandedIds.has(item.inputId),
            'is-dragging': draggingId === item.inputId,
            'is-drop-before': dropTarget?.inputId === item.inputId && dropTarget.position === 'before',
            'is-drop-after': dropTarget?.inputId === item.inputId && dropTarget.position === 'after',
            'is-draggable': canDragItem(item)
          }"
          :draggable="canDragItem(item)"
          @dragstart="onQueueDragStart($event, item)"
          @dragover="onQueueDragOver($event, item)"
          @dragleave="onQueueDragLeave($event, item)"
          @drop.prevent.stop="onQueueDrop($event, item)"
          @dragend="onQueueDragEnd"
        >
          <template v-if="editingId === item.inputId">
            <div class="composer-queue-edit-wrap">
              <div class="composer-queue-edit-meta">
                <span class="composer-queue-idx">{{ idx + 1 }}</span>
                <span class="composer-queue-channel">{{ queuedChannelLabel(item) }}</span>
                <span v-if="item.images && item.images.length > 0" class="composer-queue-img-badge">
                  {{ queuedImageTag(item.images.length) }}
                </span>
              </div>
              <textarea
                ref="queueEditInputEl"
                v-model="editingDraft"
                class="composer-queue-edit-input"
                rows="1"
                :placeholder="t('acp.composer.queueEditPlaceholder', '编辑排队内容…')"
                @input="resizeQueueEditInput"
                @keydown="onQueueEditKeydown($event, item)"
              />
              <div class="composer-queue-edit-footer">
                <span class="composer-queue-edit-hint">
                  {{ t('acp.composer.queueEditHint', 'Enter 保存 · Shift+Enter 换行 · Esc 取消') }}
                </span>
                <div class="composer-queue-edit-actions">
                  <button
                    type="button"
                    class="composer-queue-edit-btn"
                    @click="cancelQueueEdit()"
                  >
                    {{ t('acp.composer.queueCancelEdit', '取消') }}
                  </button>
                  <button
                    type="button"
                    class="composer-queue-edit-btn is-primary"
                    :disabled="!canSaveQueueEdit(item)"
                    @click="saveQueueEdit(item)"
                  >
                    {{ t('acp.composer.queueSaveEdit', '保存') }}
                  </button>
                </div>
              </div>
            </div>
          </template>
          <template v-else>
            <span
              v-if="canDragItem(item)"
              class="composer-queue-drag-handle"
              :title="t('acp.composer.queueDragHint', '拖动调整顺序')"
              aria-hidden="true"
            >
              <svg width="10" height="12" viewBox="0 0 10 12" fill="currentColor">
                <circle cx="3" cy="2.5" r="1.1" />
                <circle cx="7" cy="2.5" r="1.1" />
                <circle cx="3" cy="6" r="1.1" />
                <circle cx="7" cy="6" r="1.1" />
                <circle cx="3" cy="9.5" r="1.1" />
                <circle cx="7" cy="9.5" r="1.1" />
              </svg>
            </span>
            <span class="composer-queue-idx">{{ idx + 1 }}</span>
            <span class="composer-queue-channel">{{ queuedChannelLabel(item) }}</span>
            <div
              class="composer-queue-body"
              :title="queuedItemTitle(item)"
              @click="toggleQueueExpand(item.inputId)"
              @dblclick.stop="startQueueEdit(item)"
            >
              <span
                class="composer-queue-preview"
                :class="{ 'is-expanded': expandedIds.has(item.inputId) }"
              >{{ item.text }}</span>
              <span v-if="item.images && item.images.length > 0" class="composer-queue-img-badge">
                {{ queuedImageTag(item.images.length) }}
              </span>
            </div>
            <div v-if="item.editable !== false" class="composer-queue-actions">
              <button
                type="button"
                class="composer-queue-action is-promote"
                :title="t('acp.composer.queuePromote', '插队立即发送（打断当前推理）')"
                :aria-label="t('acp.composer.queuePromote', '插队立即发送（打断当前推理）')"
                @click.stop="onPromoteQueueItem(item)"
              >
                <Icon name="zap" :size="12" />
              </button>
              <button
                type="button"
                class="composer-queue-action"
                :title="t('acp.composer.queueEdit', '编辑')"
                :aria-label="t('acp.composer.queueEdit', '编辑')"
                @click.stop="startQueueEdit(item)"
              >
                <Icon name="edit" :size="12" />
              </button>
              <button
                v-if="editableCount > 1"
                type="button"
                class="composer-queue-action"
                :disabled="!canMoveUp(idx)"
                :title="t('acp.composer.queueMoveUp', '上移')"
                :aria-label="t('acp.composer.queueMoveUp', '上移')"
                @click.stop="moveQueueItem(idx, -1)"
              >
                <Icon name="arrow-up" :size="12" />
              </button>
              <button
                v-if="editableCount > 1"
                type="button"
                class="composer-queue-action"
                :disabled="!canMoveDown(idx)"
                :title="t('acp.composer.queueMoveDown', '下移')"
                :aria-label="t('acp.composer.queueMoveDown', '下移')"
                @click.stop="moveQueueItem(idx, 1)"
              >
                <Icon name="arrow-down" :size="12" />
              </button>
              <button
                type="button"
                class="composer-queue-action is-danger"
                :title="t('acp.composer.queueRemove', '撤回此条')"
                :aria-label="t('acp.composer.queueRemove', '撤回此条')"
                @click.stop="onRemoveQueueItem(item)"
              >
                <Icon name="x" :size="12" />
              </button>
            </div>
          </template>
        </div>
      </div>
    </div>

    <div
      class="composer-box"
      :class="{ 'is-dragover': dragOver }"
      @dragover.prevent="onComposerDragOver"
      @dragleave.prevent="dragOver = false"
      @drop.prevent="onDrop"
    >
      <!-- Pending image attachments -->
      <div v-if="images.length > 0" class="composer-images">
        <div v-for="(img, idx) in images" :key="idx" class="composer-image-chip">
          <img
            :src="`data:${img.mimeType};base64,${img.data}`"
            :alt="img.name || 'image'"
            class="composer-image-thumb"
            data-image-zoom="composer"
            @click="openImage(idx)"
          />
          <button
            type="button"
            class="composer-image-remove"
            :title="t('common.remove', 'Remove')"
            @click.stop="removeImage(idx)"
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
        <div class="composer-tools">
          <button
            class="composer-tool-btn"
            type="button"
            :disabled="disabled"
            :title="t('acp.composer.attachImage', 'Attach image')"
            :aria-label="t('acp.composer.attachImage', 'Attach image')"
            @click="fileInputEl?.click()"
          >
            <Icon name="plus" :size="13" />
          </button>
          <button
            v-if="availableCommands.length > 0"
            class="composer-tool-btn composer-tool-glyph"
            type="button"
            :disabled="disabled"
            :title="t('acp.composer.slashQuickTrigger', '插入 / 指令')"
            :aria-label="t('acp.composer.slashQuickTrigger', '插入 / 指令')"
            @mousedown.prevent="triggerSlash"
          >
            <span aria-hidden="true">/</span>
          </button>
          <button
            class="composer-tool-btn composer-tool-glyph"
            type="button"
            :disabled="disabled"
            :title="t('acp.composer.atQuickTrigger', '插入 @ 引用文件或目录')"
            :aria-label="t('acp.composer.atQuickTrigger', '插入 @ 引用文件或目录')"
            @mousedown.prevent="triggerAt"
          >
            <span aria-hidden="true">@</span>
          </button>
        </div>
        <span class="composer-hint">{{ hintText }}</span>
        <!-- Stop 与 Send 并存：忙的时候也照样能发消息，打不打断由 Agent 自己决定 -->
        <button
          v-if="busy"
          class="composer-stop"
          type="button"
          :title="t('acp.composer.stop', 'Stop')"
          :aria-label="t('acp.composer.stop', 'Stop')"
          @click="emit('cancel')"
        >
          <Icon name="x" :size="12" />
          <span>{{ t('acp.composer.stop', 'Stop') }}</span>
        </button>
        <button
          class="composer-send"
          type="button"
          :disabled="!canSend"
          :title="sendTitle"
          :aria-label="t('acp.composer.send', 'Send')"
          @click="submit()"
        >
          <Icon name="arrow-up" :size="14" />
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'
import { useImageLightbox } from '../../../composables/useImageLightbox'
import type { AcpQueuedInputItem, AcpSessionRole, AvailableCommand } from '@shared/acp'

const props = withDefaults(
  defineProps<{
    sessionId?: string
    cwd?: string
    disabled?: boolean
    busy?: boolean
    /** 当前会话角色（assistant-main / assistant-branch / worker） */
    sessionRole?: AcpSessionRole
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
    sessionRole: 'worker',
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
  'remove-queued': [inputId: string]
  'update-queued': [payload: { inputId: string; text: string }]
  'reorder-queued': [orderedInputIds: string[]]
  'promote-queued': [inputId: string]
  'set-queued-editing': [payload: { inputId: string; editing: boolean }]
}>()

/** auto = 交给 Agent 自己判断；其余是用户的显式手势 */
type InputMode = 'auto' | 'steer' | 'preempt' | 'defer'

const { t } = useI18n()
const lightbox = useImageLightbox()

const MAX_TEXTAREA_HEIGHT = 160
const MAX_QUEUE_EDIT_HEIGHT = 120
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MENTION_LIMIT = 30
const MENTION_DEBOUNCE_MS = 90
const QUEUE_DRAG_MIME = 'application/x-mir-queue-item'

const inputEl = ref<HTMLTextAreaElement | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)
const mentionListEl = ref<HTMLElement | null>(null)
const queueEditInputEl = ref<HTMLTextAreaElement | HTMLTextAreaElement[] | null>(null)
const text = ref('')
const cursorPos = ref(0)
const isComposing = ref(false)
const images = ref<ComposerImage[]>([])
const dragOver = ref(false)
const activeIndex = ref(0)
const dismissed = ref(false)

/** 排队项交互态：展开 / 原地编辑 / 拖拽重排 */
const expandedIds = ref<Set<string>>(new Set())
const editingId = ref<string | null>(null)
const editingDraft = ref('')
const draggingId = ref<string | null>(null)
const dropTarget = ref<{ inputId: string; position: 'before' | 'after' } | null>(null)

const mentionDismissed = ref(false)
const mentionItems = ref<PathMentionEntry[]>([])
const mentionActiveIndex = ref(0)
const mentionLoading = ref(false)
let mentionTimer: ReturnType<typeof setTimeout> | null = null
let mentionReqSeq = 0

const effectiveRole = computed<AcpSessionRole>(() =>
  props.isMainAssistant ? 'assistant-main' : props.sessionRole || 'worker'
)

const placeholderText = computed(() => {
  if (props.placeholder) return props.placeholder
  if (effectiveRole.value === 'assistant-main') {
    return t(
      'acp.composer.placeholderMain',
      '交代任务、调度项目或随便聊聊…（/ 指令 · {\'@\'} 引用）'
    )
  }
  if (effectiveRole.value === 'assistant-branch') {
    return t('acp.composer.placeholderBranch', '在这条支线里继续推演或排查…')
  }
  return t('acp.composer.placeholderWorker', '下达编码、排查或测试指令…')
})

const hintText = computed(() => {
  if (!props.busy) {
    return t('acp.composer.hint', 'Enter 发送 · Shift+Enter 换行')
  }
  if (effectiveRole.value === 'assistant-main') {
    return t(
      'acp.composer.busyHintMain',
      'Mirai 正在处理，新指令将自动排队 · ⌘Enter 立即插话'
    )
  }
  if (effectiveRole.value === 'assistant-branch') {
    return t(
      'acp.composer.busyHintBranch',
      '支线处理中，可继续补充指令 · ⌘Enter 立即打断'
    )
  }
  return t('acp.composer.busyHint', '正在执行，可随时补充指令 · ⌘Enter 强制打断')
})

/** 忙不忙都能发：这是「像真人对话」的关键 */
const canSend = computed(
  () => !props.disabled && (text.value.trim().length > 0 || images.value.length > 0)
)

const sendTitle = computed(() => {
  if (!props.busy) return t('acp.composer.send', '发送')
  if (effectiveRole.value === 'assistant-main') {
    return t('acp.composer.sendWhileBusyMain', '发送（Mirai 处理中，将自动排队）')
  }
  if (effectiveRole.value === 'assistant-branch') {
    return t('acp.composer.sendWhileBusyBranch', '发送（将排队或由支线判断时机）')
  }
  return t('acp.composer.sendWhileBusy', '发送（由 Agent 决定是否打断当前任务）')
})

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

function queuedItemTitle(item: AcpQueuedInputItem): string {
  const channel = queuedChannelLabel(item)
  const textPart = (item.text ?? '').trim()
  const imgTag = queuedImageTag(item.images?.length ?? 0)
  const body = textPart && imgTag ? `${textPart} ${imgTag}` : textPart || imgTag
  return `[${channel}] ${body}`
}

const editableCount = computed(
  () => props.queuedItems.filter((item) => item.editable !== false).length
)

const hasEditingLock = computed(
  () => editingId.value !== null || props.queuedItems.some((item) => item.editing)
)

function getQueueEditTextarea(): HTMLTextAreaElement | null {
  const el = queueEditInputEl.value
  if (Array.isArray(el)) return el[0] ?? null
  return el
}

function resizeQueueEditInput(): void {
  const el = getQueueEditTextarea()
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, MAX_QUEUE_EDIT_HEIGHT)}px`
  el.style.overflowY = el.scrollHeight > MAX_QUEUE_EDIT_HEIGHT ? 'auto' : 'hidden'
}

function toggleQueueExpand(inputId: string): void {
  const next = new Set(expandedIds.value)
  if (next.has(inputId)) next.delete(inputId)
  else next.add(inputId)
  expandedIds.value = next
}

function canDragItem(item: AcpQueuedInputItem): boolean {
  return item.editable !== false && editableCount.value > 1 && editingId.value !== item.inputId
}

function canMoveUp(idx: number): boolean {
  if (idx <= 0) return false
  const prev = props.queuedItems[idx - 1]
  return Boolean(prev && prev.editable !== false)
}

function canMoveDown(idx: number): boolean {
  if (idx >= props.queuedItems.length - 1) return false
  const next = props.queuedItems[idx + 1]
  return Boolean(next && next.editable !== false)
}

function startQueueEdit(item: AcpQueuedInputItem): void {
  if (item.editable === false) return
  if (editingId.value && editingId.value !== item.inputId) {
    emit('set-queued-editing', { inputId: editingId.value, editing: false })
  }
  editingId.value = item.inputId
  editingDraft.value = item.text ?? ''
  emit('set-queued-editing', { inputId: item.inputId, editing: true })
  void nextTick(() => {
    const el = getQueueEditTextarea()
    if (el) {
      resizeQueueEditInput()
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }
  })
}

function canSaveQueueEdit(item: AcpQueuedInputItem): boolean {
  const hasImages = Boolean(item.images && item.images.length > 0)
  return editingDraft.value.trim().length > 0 || hasImages
}

function saveQueueEdit(item: AcpQueuedInputItem): void {
  if (!canSaveQueueEdit(item)) return
  const nextText = editingDraft.value.trim()
  editingId.value = null
  editingDraft.value = ''
  emit('update-queued', { inputId: item.inputId, text: nextText })
}

function cancelQueueEdit(releaseLock = true): void {
  const prev = editingId.value
  editingId.value = null
  editingDraft.value = ''
  if (releaseLock && prev) {
    emit('set-queued-editing', { inputId: prev, editing: false })
  }
}

function onQueueEditKeydown(event: KeyboardEvent, item: AcpQueuedInputItem): void {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancelQueueEdit()
    return
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    event.stopPropagation()
    saveQueueEdit(item)
  }
}

function onRemoveQueueItem(item: AcpQueuedInputItem): void {
  if (editingId.value === item.inputId) {
    cancelQueueEdit(false)
  }
  emit('remove-queued', item.inputId)
}

function onPromoteQueueItem(item: AcpQueuedInputItem): void {
  if (editingId.value === item.inputId) {
    cancelQueueEdit(false)
  }
  emit('promote-queued', item.inputId)
}

function moveQueueItem(idx: number, delta: -1 | 1): void {
  const targetIdx = idx + delta
  if (targetIdx < 0 || targetIdx >= props.queuedItems.length) return
  const list = props.queuedItems.filter((item) => item.editable !== false)
  const item = props.queuedItems[idx]
  if (!item || item.editable === false) return
  const editableIdx = list.findIndex((q) => q.inputId === item.inputId)
  const nextEditableIdx = editableIdx + delta
  if (editableIdx < 0 || nextEditableIdx < 0 || nextEditableIdx >= list.length) return
  const ids = list.map((q) => q.inputId)
  const [moved] = ids.splice(editableIdx, 1)
  ids.splice(nextEditableIdx, 0, moved)
  emit('reorder-queued', ids)
}

function onQueueDragStart(event: DragEvent, item: AcpQueuedInputItem): void {
  if (!canDragItem(item)) {
    event.preventDefault()
    return
  }
  draggingId.value = item.inputId
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(QUEUE_DRAG_MIME, item.inputId)
    event.dataTransfer.setData('text/plain', item.inputId)
  }
}

function onQueueDragOver(event: DragEvent, item: AcpQueuedInputItem): void {
  if (!draggingId.value || draggingId.value === item.inputId || item.editable === false) return
  if (!event.dataTransfer?.types.includes(QUEUE_DRAG_MIME)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  const el = event.currentTarget as HTMLElement | null
  if (!el) return
  const rect = el.getBoundingClientRect()
  const position: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  dropTarget.value = { inputId: item.inputId, position }
}

function onQueueDragLeave(event: DragEvent, item: AcpQueuedInputItem): void {
  const el = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (el && related && el.contains(related)) return
  if (dropTarget.value?.inputId === item.inputId) {
    dropTarget.value = null
  }
}

function onQueueDrop(event: DragEvent, item: AcpQueuedInputItem): void {
  const draggedId = event.dataTransfer?.getData(QUEUE_DRAG_MIME) || draggingId.value
  const target = dropTarget.value
  draggingId.value = null
  dropTarget.value = null
  if (!draggedId || draggedId === item.inputId || item.editable === false) return

  const editableIds = props.queuedItems
    .filter((q) => q.editable !== false)
    .map((q) => q.inputId)
  const fromIdx = editableIds.indexOf(draggedId)
  if (fromIdx < 0) return
  editableIds.splice(fromIdx, 1)
  const targetIdx = editableIds.indexOf(item.inputId)
  if (targetIdx < 0) return
  const insertIdx = target?.position === 'after' ? targetIdx + 1 : targetIdx
  editableIds.splice(insertIdx, 0, draggedId)
  emit('reorder-queued', editableIds)
}

function onQueueDragEnd(): void {
  draggingId.value = null
  dropTarget.value = null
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

watch(
  () => props.queuedItems,
  (items) => {
    const idSet = new Set(items.map((item) => item.inputId))
    if (editingId.value && !idSet.has(editingId.value)) {
      editingId.value = null
      editingDraft.value = ''
    }
    if (expandedIds.value.size > 0) {
      let changed = false
      const next = new Set<string>()
      for (const id of expandedIds.value) {
        if (idSet.has(id)) next.add(id)
        else changed = true
      }
      if (changed) expandedIds.value = next
    }
  }
)

watch(
  () => props.sessionId,
  () => {
    if (editingId.value) {
      cancelQueueEdit(false)
    }
    expandedIds.value = new Set()
    draggingId.value = null
    dropTarget.value = null
    // 就地改绑（同一个标签切换会话）后，A 会话打了一半的字 / 附图 / 弹层状态不能带到 B 会话
    text.value = ''
    cursorPos.value = 0
    images.value = []
    dragOver.value = false
    activeIndex.value = 0
    dismissed.value = false
    mentionDismissed.value = false
    mentionItems.value = []
    mentionLoading.value = false
    cancelMentionFetch()
    void nextTick(() => {
      resize()
      syncCursor()
    })
  }
)

onMounted(() => {
  resize()
  focusInput()
  syncCursor()
})

onUnmounted(() => {
  cancelMentionFetch()
  if (editingId.value) {
    emit('set-queued-editing', { inputId: editingId.value, editing: false })
  }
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

function triggerSlash(): void {
  if (props.disabled) return
  const el = inputEl.value
  const current = text.value
  const trimmed = current.trimStart()
  let nextText: string
  let nextCursor: number
  if (!trimmed) {
    nextText = '/'
    nextCursor = 1
  } else if (trimmed.startsWith('/')) {
    nextText = current
    const leadingWs = current.length - trimmed.length
    nextCursor = leadingWs + 1
  } else {
    nextText = `/${trimmed}`
    nextCursor = 1
  }
  text.value = nextText
  cursorPos.value = nextCursor
  dismissed.value = false
  void nextTick(() => {
    resize()
    focusInput()
    el?.setSelectionRange(nextCursor, nextCursor)
  })
}

function triggerAt(): void {
  if (props.disabled) return
  const el = inputEl.value
  const value = text.value
  const isFocused = el && document.activeElement === el
  const start = isFocused ? (el.selectionStart ?? value.length) : value.length
  const end = isFocused ? (el.selectionEnd ?? start) : start
  const before = value.slice(0, start)
  const after = value.slice(end)
  const needLeadingSpace = before.length > 0 && !/\s$/.test(before)
  const insert = needLeadingSpace ? ' @' : '@'
  const nextValue = `${before}${insert}${after}`
  const nextCursor = before.length + insert.length
  text.value = nextValue
  cursorPos.value = nextCursor
  mentionDismissed.value = false
  void nextTick(() => {
    resize()
    focusInput()
    el?.setSelectionRange(nextCursor, nextCursor)
  })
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

/** 点缩略图放大查看（与发送共用同一 data URL 拼装）。 */
function openImage(index: number): void {
  const img = images.value[index]
  if (!img) return
  lightbox.open(`data:${img.mimeType};base64,${img.data}`, img.name || '')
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

function onComposerDragOver(event: DragEvent): void {
  if (event.dataTransfer?.types.includes(QUEUE_DRAG_MIME)) {
    dragOver.value = false
    return
  }
  dragOver.value = true
}

function onDrop(event: DragEvent): void {
  dragOver.value = false
  if (props.disabled) return
  if (event.dataTransfer?.types.includes(QUEUE_DRAG_MIME)) return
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
  padding: var(--space-4) max(var(--space-6), calc((100% - 920px) / 2)) calc(var(--space-4) + 6px);
  background: linear-gradient(
    to bottom,
    color-mix(in srgb, var(--bg-primary) 0%, transparent) 0%,
    color-mix(in srgb, var(--bg-primary) 88%, transparent) 22%,
    var(--bg-primary) 48%
  );
}

.composer-box {
  display: flex;
  flex-direction: column;
  border: 1px solid color-mix(in srgb, var(--border-color) 92%, transparent);
  border-radius: var(--radius-xl);
  background: var(--bg-elevated);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.04) inset,
    0 6px 20px rgba(0, 0, 0, 0.16),
    var(--shadow-1);
  transition:
    border-color var(--transition-fast) var(--ease-out),
    box-shadow var(--transition-fast) var(--ease-out),
    background-color var(--transition-fast) var(--ease-out);
}
:global([data-theme='light']) .composer-box {
  border-color: color-mix(in srgb, var(--border-strong) 62%, var(--border-color));
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.85) inset,
    0 8px 24px rgba(23, 30, 42, 0.08),
    0 2px 6px rgba(23, 30, 42, 0.04);
}
.composer-box:focus-within {
  border-color: var(--accent);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.07) inset,
    0 0 0 2px var(--accent-soft),
    0 10px 28px rgba(0, 0, 0, 0.22);
}
:global([data-theme='light']) .composer-box:focus-within {
  border-color: var(--accent);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.92) inset,
    0 0 0 2px var(--accent-soft),
    0 10px 28px rgba(23, 30, 42, 0.11);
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
  cursor: zoom-in;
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
  gap: 4px;
  margin: 0 2px 6px;
  padding: 6px var(--space-3);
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
.composer-queue-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.composer-queue-title {
  font-size: var(--text-2xs);
  font-weight: 500;
  color: var(--text-faint);
}
.composer-queue-editing-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-size: var(--text-2xs);
  font-weight: 500;
  white-space: nowrap;
}
.composer-queue-withdraw {
  padding: 1px var(--space-2);
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.composer-queue-withdraw:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.composer-queue-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 180px;
  overflow-y: auto;
}
.composer-queue-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 3px 4px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
  transition: background var(--transition-fast) ease, opacity var(--transition-fast) ease;
}
.composer-queue-item:hover {
  background: var(--bg-hover);
}
.composer-queue-item.is-expanded {
  align-items: flex-start;
}
.composer-queue-item.is-editing {
  align-items: stretch;
  padding: 5px 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--accent);
  box-shadow: 0 0 0 1px var(--accent-soft);
}
.composer-queue-item.is-dragging {
  opacity: 0.45;
}
.composer-queue-item.is-drop-before::before,
.composer-queue-item.is-drop-after::after {
  content: '';
  position: absolute;
  left: 4px;
  right: 4px;
  height: 2px;
  border-radius: 1px;
  background: var(--accent);
  pointer-events: none;
}
.composer-queue-item.is-drop-before::before {
  top: -1px;
}
.composer-queue-item.is-drop-after::after {
  bottom: -1px;
}
.composer-queue-drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 12px;
  height: 16px;
  color: var(--text-faint);
  cursor: grab;
  opacity: 0.6;
  transition: opacity var(--transition-fast) ease, color var(--transition-fast) ease;
}
.composer-queue-item:hover .composer-queue-drag-handle {
  opacity: 1;
  color: var(--text-secondary);
}
.composer-queue-drag-handle:active {
  cursor: grabbing;
}
.composer-queue-idx {
  flex-shrink: 0;
  min-width: 14px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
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
.composer-queue-body {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 5px;
  cursor: pointer;
}
.composer-queue-preview {
  flex: 1;
  min-width: 0;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-queue-preview.is-expanded {
  white-space: pre-wrap;
  word-break: break-word;
}
.composer-queue-img-badge {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  line-height: 1.4;
}
.composer-queue-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0.35;
  transition: opacity var(--transition-fast) ease;
}
.composer-queue-item:hover .composer-queue-actions,
.composer-queue-item:focus-within .composer-queue-actions {
  opacity: 1;
}
.composer-queue-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.composer-queue-action:hover:not(:disabled) {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.composer-queue-action:disabled {
  opacity: 0.3;
  cursor: default;
}
.composer-queue-action.is-promote {
  color: var(--accent-strong);
}
.composer-queue-action.is-promote:hover:not(:disabled) {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.composer-queue-action.is-danger:hover:not(:disabled) {
  background: var(--bg-tertiary);
  color: var(--text-danger);
}
.composer-queue-edit-wrap {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  min-width: 0;
}
.composer-queue-edit-meta {
  display: flex;
  align-items: center;
  gap: 6px;
}
.composer-queue-edit-input {
  width: 100%;
  min-height: 28px;
  max-height: 120px;
  padding: 4px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  line-height: 1.45;
  resize: none;
  overflow-y: hidden;
}
.composer-queue-edit-input:focus {
  outline: none;
  border-color: var(--accent);
}
.composer-queue-edit-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.composer-queue-edit-hint {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-queue-edit-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.composer-queue-edit-btn {
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
}
.composer-queue-edit-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.composer-queue-edit-btn.is-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent, #fff);
}
.composer-queue-edit-btn.is-primary:hover:not(:disabled) {
  opacity: 0.9;
}
.composer-queue-edit-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.composer-file-input { display: none; }
.composer-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.composer-tool-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  transition:
    background-color var(--transition-fast) ease,
    color var(--transition-fast) ease,
    transform var(--transition-fast) ease;
}
.composer-tool-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.composer-tool-btn:active:not(:disabled) {
  transform: scale(0.96);
}
.composer-tool-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.composer-tool-glyph {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1;
}
.composer.is-disabled .composer-box { opacity: 0.6; }

.composer-input {
  width: 100%;
  min-height: 46px;
  max-height: 220px;
  padding: 12px var(--space-4) 4px;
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
  padding: 6px 10px 8px 12px;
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
  border-radius: var(--radius-pill);
  transition:
    background-color var(--transition-fast) ease,
    color var(--transition-fast) ease,
    transform var(--transition-fast) ease,
    box-shadow var(--transition-fast) ease,
    opacity var(--transition-fast) ease;
}
.composer-send:not(:disabled) {
  background: var(--accent);
  color: var(--text-on-accent);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--accent) 32%, transparent);
}
.composer-send:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 88%, var(--text-on-accent));
  box-shadow: 0 3px 12px color-mix(in srgb, var(--accent) 42%, transparent);
}
.composer-send:active:not(:disabled) {
  transform: scale(0.96);
}
.composer-send:disabled {
  background: var(--bg-tertiary);
  color: var(--text-faint);
  opacity: 0.65;
  cursor: default;
}

.composer-stop {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-pill);
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--text-danger) 25%, transparent);
  font-size: var(--text-xs);
  color: var(--text-danger);
  transition:
    background-color var(--transition-fast) ease,
    transform var(--transition-fast) ease;
}
.composer-stop:hover { background: color-mix(in srgb, var(--danger-soft) 150%, transparent); }
.composer-stop:active { transform: scale(0.96); }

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
