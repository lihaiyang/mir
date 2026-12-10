<template>
  <div class="kr-wrap">
    <div class="kr-control">
      <button
        ref="btnEl"
        type="button"
        class="kr-box"
        :class="{
          'is-recording': recording,
          'is-conflict': Boolean(conflictLabel)
        }"
        :aria-label="recording ? t('settingsV2.shortcuts.pressKeys') : t('settingsV2.shortcuts.clickToRecord')"
        @click="startRecording"
        @keydown="onKeydown"
        @blur="stopRecording"
      >
        <template v-if="recording">
          <span class="kr-recording-dot" aria-hidden="true" />
          <span class="kr-recording-text">{{ t('settingsV2.shortcuts.pressKeys') }}</span>
        </template>
        <template v-else-if="keyParts.length > 0">
          <span class="kr-keys">
            <kbd v-for="(part, idx) in keyParts" :key="idx" class="kr-kbd">{{ formatPart(part) }}</kbd>
          </span>
        </template>
        <template v-else>
          <span class="kr-empty">{{ t('settingsV2.shortcuts.unassigned') }}</span>
        </template>
      </button>

      <button
        v-if="modelValue"
        type="button"
        class="kr-action-btn"
        :title="t('settingsV2.shortcuts.clear')"
        :aria-label="t('settingsV2.shortcuts.clear')"
        @click="clearShortcut"
      >
        <Icon name="x" :size="12" />
      </button>
      <button
        v-if="defaultValue && modelValue !== defaultValue"
        type="button"
        class="kr-action-btn"
        :title="t('settingsV2.common.resetItem')"
        :aria-label="t('settingsV2.common.resetItem')"
        @click="resetShortcut"
      >
        <Icon name="rotate" :size="12" />
      </button>
    </div>

    <div v-if="conflictLabel" class="kr-conflict">
      <Icon name="alert-triangle" :size="12" />
      <span>{{ t('settingsV2.shortcuts.conflictWith', { name: conflictLabel }) }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'

const props = defineProps<{
  modelValue: string
  defaultValue?: string
  conflictLabel?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const { t } = useI18n()
const recording = ref(false)
const btnEl = ref<HTMLButtonElement | null>(null)
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

const keyParts = computed(() => {
  if (!props.modelValue || !props.modelValue.trim()) return []
  return props.modelValue
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
})

function formatPart(part: string): string {
  const lower = part.toLowerCase()
  if (isMac) {
    if (lower === 'ctrl' || lower === 'cmd' || lower === 'command') return '⌘'
    if (lower === 'shift') return '⇧'
    if (lower === 'alt' || lower === 'option') return '⌥'
  } else {
    if (lower === 'ctrl' || lower === 'cmd' || lower === 'command') return 'Ctrl'
    if (lower === 'shift') return 'Shift'
    if (lower === 'alt' || lower === 'option') return 'Alt'
  }
  if (lower === 'tab') return 'Tab'
  if (lower === 'escape' || lower === 'esc') return 'Esc'
  if (lower === 'enter' || lower === 'return') return '↵'
  if (lower === 'backspace') return '⌫'
  if (lower === ' ') return 'Space'
  return part.length === 1 ? part.toUpperCase() : part
}

function startRecording() {
  recording.value = true
  btnEl.value?.focus()
}

function stopRecording() {
  recording.value = false
}

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Shift', 'Alt', 'AltGraph', 'CapsLock', 'NumLock'])

function normalizeKeyName(e: KeyboardEvent): string {
  const key = e.key
  if (key === ' ') return 'Space'
  if (key === 'Tab') return 'Tab'
  if (key === 'Enter') return 'Enter'
  if (key === 'Backspace') return 'Backspace'
  if (key === 'Delete') return 'Delete'
  if (key.startsWith('Arrow')) return key
  if (/^F\d{1,2}$/i.test(key)) return key.toUpperCase()
  if (key.length === 1) return key.toUpperCase()
  return key
}

function onKeydown(e: KeyboardEvent) {
  if (!recording.value) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      startRecording()
    }
    return
  }

  e.preventDefault()
  e.stopPropagation()

  if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    stopRecording()
    return
  }

  if (MODIFIER_KEYS.has(e.key)) {
    return
  }

  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl')
  if (e.shiftKey) parts.push('Shift')
  if (e.altKey) parts.push('Alt')
  parts.push(normalizeKeyName(e))

  emit('update:modelValue', parts.join('+'))
  stopRecording()
}

function clearShortcut() {
  emit('update:modelValue', '')
}

function resetShortcut() {
  if (props.defaultValue !== undefined) {
    emit('update:modelValue', props.defaultValue)
  }
}
</script>

<style scoped>
.kr-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
}

.kr-control {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.kr-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 152px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease, background var(--transition-fast) ease;
}

.kr-box:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  border-radius: var(--radius-sm);
}

.kr-box.is-recording {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  background: var(--bg-elevated);
}

.kr-box.is-conflict {
  border-color: var(--text-danger);
  box-shadow: 0 0 0 2px var(--danger-soft);
}

.kr-keys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.kr-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 21px;
  padding: 0 6px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-primary);
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: var(--radius-xs);
  line-height: 1;
}

.kr-recording-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent-strong);
  animation: kr-blink 1s ease-in-out infinite;
}

.kr-recording-text {
  font-size: var(--text-xs);
  color: var(--text-accent);
  font-weight: 500;
}

.kr-empty {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.kr-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
}

.kr-action-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.kr-conflict {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-2xs);
  color: var(--text-danger);
}

@keyframes kr-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
</style>
