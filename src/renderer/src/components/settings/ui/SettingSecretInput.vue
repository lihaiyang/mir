<template>
  <div class="sec-input-wrap" :class="{ 'is-disabled': disabled }">
    <input
      :id="id"
      :type="revealed ? 'text' : 'password'"
      :value="modelValue"
      :placeholder="placeholder"
      :disabled="disabled"
      autocomplete="off"
      spellcheck="false"
      class="sec-input"
      @input="onInput"
      @blur="emit('blur')"
    />
    <div class="sec-actions">
      <button
        type="button"
        class="sec-btn"
        :title="revealed ? t('settingsV2.secret.hide') : t('settingsV2.secret.show')"
        :aria-label="revealed ? t('settingsV2.secret.hide') : t('settingsV2.secret.show')"
        :disabled="disabled"
        @click="revealed = !revealed"
      >
        <Icon :name="revealed ? 'eye-off' : 'eye'" :size="14" />
      </button>
      <button
        type="button"
        class="sec-btn"
        :title="copied ? t('settingsV2.secret.copied') : t('common.copy')"
        :aria-label="copied ? t('settingsV2.secret.copied') : t('common.copy')"
        :disabled="disabled || !modelValue"
        @click="copyValue"
      >
        <Icon :name="copied ? 'check' : 'copy'" :size="13" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../../ui/Icon.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    disabled?: boolean
    id?: string
  }>(),
  {
    placeholder: '',
    disabled: false
  }
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  blur: []
}>()

const { t } = useI18n()
const revealed = ref(false)
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLInputElement).value)
}

async function copyValue() {
  if (!props.modelValue) return
  try {
    await navigator.clipboard.writeText(props.modelValue)
    copied.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copied.value = false
      copyTimer = null
    }, 1500)
  } catch {
    // ignore clipboard failures
  }
}

onBeforeUnmount(() => {
  if (copyTimer) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
})
</script>

<style scoped>
.sec-input-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 100%;
  min-width: 220px;
}

.sec-input {
  width: 100%;
  padding-right: 64px;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.sec-actions {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.sec-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
}

.sec-btn:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
</style>
