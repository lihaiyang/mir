<template>
  <SettingPage
    :title="t('settingsV2.nav.shortcuts')"
    :subtitle="t('settingsV2.shortcuts.subtitle')"
    :breadcrumbs="[{ label: t('settingsV2.groups.generalAppearance') }, { label: t('settingsV2.nav.shortcuts') }]"
    :compact="compact"
  >
    <template #actions>
      <button
        type="button"
        class="sc-reset-all"
        :disabled="!hasModifiedShortcuts"
        @click="resetAllShortcuts"
      >
        <Icon name="rotate" :size="13" />
        <span>{{ t('settingsV2.shortcuts.resetAll') }}</span>
      </button>
    </template>

    <SettingSection
      setting-id="shortcuts.all"
      :title="t('settingsV2.shortcuts.globalSection')"
      :subtitle="t('settingsV2.shortcuts.recordHint')"
    >
      <SettingRow
        v-for="item in shortcutItems"
        :key="item.key"
        :setting-id="`shortcuts.${item.key}`"
        :label="item.label"
        :modified="shortcuts[item.key] !== defaults.shortcuts[item.key]"
        resettable
        @reset="updateShortcut(item.key, defaults.shortcuts[item.key] || '')"
      >
        <SettingKeyRecorder
          :model-value="shortcuts[item.key] || ''"
          :default-value="defaults.shortcuts[item.key]"
          :conflict-label="conflictFor(item.key)"
          @update:model-value="(val) => updateShortcut(item.key, val)"
        />
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../../../stores/settings'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingKeyRecorder from '../ui/SettingKeyRecorder.vue'
import Icon from '../../ui/Icon.vue'

defineProps<{ compact?: boolean }>()

const { t } = useI18n()
const settingsStore = useSettingsStore()

const defaults = settingsStore.defaults
const shortcuts = computed(() => settingsStore.settings.shortcuts)

function shortcutLabel(key: string): string {
  const map: Record<string, string> = {
    newTab: t('settings.newTab'),
    closeTab: t('settings.closeTab'),
    nextTab: t('settings.nextTab'),
    prevTab: t('settings.prevTab'),
    commandPalette: t('settings.commandPalette'),
    settings: t('common.settings'),
    find: t('settings.find'),
    save: t('settings.save_')
  }
  return map[key] || key
}

// Union of built-in defaults and any extra key the user (or a plugin) added,
// so custom shortcuts never disappear from the list.
const shortcutItems = computed(() => {
  const keys = Array.from(
    new Set([...Object.keys(defaults.shortcuts), ...Object.keys(shortcuts.value)])
  )
  return keys.map((key) => ({ key, label: shortcutLabel(key) }))
})

function normalizeShortcut(val: string): string {
  return val
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join('+')
}

function conflictFor(key: string): string | undefined {
  const current = shortcuts.value[key]
  if (!current || !current.trim()) return undefined
  const norm = normalizeShortcut(current)
  for (const item of shortcutItems.value) {
    if (item.key === key) continue
    const other = shortcuts.value[item.key]
    if (other && normalizeShortcut(other) === norm) {
      return item.label
    }
  }
  return undefined
}

const hasModifiedShortcuts = computed(() =>
  shortcutItems.value.some((item) => shortcuts.value[item.key] !== defaults.shortcuts[item.key])
)

function updateShortcut(key: string, val: string) {
  void settingsStore.update({
    shortcuts: {
      ...shortcuts.value,
      [key]: val
    }
  })
}

function resetAllShortcuts() {
  void settingsStore.update({
    shortcuts: { ...defaults.shortcuts }
  })
}
</script>

<style scoped>
.sc-reset-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
}

.sc-reset-all:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
</style>
