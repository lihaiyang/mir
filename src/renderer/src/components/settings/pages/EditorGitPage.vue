<template>
  <SettingPage
    :title="t('settingsV2.nav.editorGit')"
    :subtitle="t('settingsV2.editorGit.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.workspaceTools') },
      { label: t('settingsV2.nav.editorGit') }
    ]"
    :compact="compact"
  >
    <SettingSection :title="t('settingsV2.editorGit.editorSection')">
      <SettingRow
        setting-id="editor.autoSaveInterval"
        :label="t('settings.autoSave')"
        :description="t('settingsV2.editorGit.autoSaveDesc')"
        :modified="settings.autoSaveInterval !== defaults.autoSaveInterval"
        resettable
        @reset="settingsStore.update({ autoSaveInterval: defaults.autoSaveInterval })"
      >
        <div class="eg-num">
          <input
            type="number"
            class="eg-num-input"
            :value="settings.autoSaveInterval"
            min="0"
            max="60"
            @change="onNumber('autoSaveInterval', $event, 0, 60)"
          />
          <span class="eg-unit">{{ t('settingsV2.editorGit.seconds') }}</span>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="editor.wordWrap"
        :label="t('settings.wordWrap')"
        :description="t('settingsV2.editorGit.wordWrapDesc')"
        :modified="settings.editorWordWrap !== defaults.editorWordWrap"
        resettable
        @reset="settingsStore.update({ editorWordWrap: defaults.editorWordWrap })"
      >
        <SettingSegmented
          :model-value="settings.editorWordWrap"
          :options="wordWrapOptions"
          @update:model-value="(val) => settingsStore.update({ editorWordWrap: val })"
        />
      </SettingRow>

      <SettingRow
        v-if="settings.editorWordWrap === 'wordWrapColumn' || settings.editorWordWrap === 'bounded'"
        setting-id="editor.wordWrapColumn"
        :label="t('settings.wordWrapColumn')"
        :description="t('settingsV2.editorGit.wordWrapColumnDesc')"
        :modified="settings.editorWordWrapColumn !== defaults.editorWordWrapColumn"
        resettable
        @reset="settingsStore.update({ editorWordWrapColumn: defaults.editorWordWrapColumn })"
      >
        <div class="eg-num">
          <input
            type="number"
            class="eg-num-input"
            :value="settings.editorWordWrapColumn"
            min="20"
            max="500"
            @change="onNumber('editorWordWrapColumn', $event, 20, 500)"
          />
          <span class="eg-unit">{{ t('settingsV2.editorGit.columns') }}</span>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="editor.markdownViewMode"
        :label="t('settings.markdownViewMode')"
        :description="t('settingsV2.editorGit.markdownViewModeDesc')"
        :modified="settings.markdownViewMode !== defaults.markdownViewMode"
        resettable
        @reset="settingsStore.update({ markdownViewMode: defaults.markdownViewMode })"
      >
        <SettingSegmented
          :model-value="settings.markdownViewMode"
          :options="markdownViewModeOptions"
          @update:model-value="(val) => settingsStore.update({ markdownViewMode: val })"
        />
      </SettingRow>
    </SettingSection>

    <SettingSection
      :title="t('settingsV2.editorGit.gitSection')"
      :subtitle="t('settingsV2.editorGit.gitSectionSubtitle')"
    >
      <SettingRow
        setting-id="git.executable"
        :label="t('settings.gitExecutablePath')"
        :description="t('settingsV2.editorGit.gitPathDesc')"
        :modified="settings.gitExecutable !== defaults.gitExecutable"
        resettable
        @reset="settingsStore.update({ gitExecutable: defaults.gitExecutable })"
      >
        <input
          type="text"
          class="eg-text"
          :value="settings.gitExecutable"
          placeholder="git"
          spellcheck="false"
          @change="onText('gitExecutable', $event)"
        />
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore, type Settings } from '../../../stores/settings'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'

defineProps<{ compact?: boolean }>()

const { t } = useI18n()
const settingsStore = useSettingsStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

const wordWrapOptions = computed(() => [
  { value: 'off' as const, label: t('settings.wordWrapOff') },
  { value: 'on' as const, label: t('settings.wordWrapOn') },
  { value: 'wordWrapColumn' as const, label: t('settings.wordWrapColumn') },
  { value: 'bounded' as const, label: t('settings.wordWrapBounded') }
])

const markdownViewModeOptions = computed(() => [
  { value: 'edit' as const, label: t('editor.viewModeEdit') },
  { value: 'split' as const, label: t('editor.viewModeSplit') },
  { value: 'preview' as const, label: t('editor.viewModePreview') }
])

function onNumber(key: 'autoSaveInterval' | 'editorWordWrapColumn', e: Event, min: number, max: number) {
  const raw = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  const clamped = Math.max(min, Math.min(max, Math.round(raw)))
  void settingsStore.update({ [key]: clamped } as Partial<Settings>)
}

function onText(key: 'gitExecutable', e: Event) {
  // An empty value is meaningful (fall back to the shell's own PATH lookup),
  // so it must not be coerced back to the default.
  const val = (e.target as HTMLInputElement).value.trim()
  void settingsStore.update({ [key]: val } as Partial<Settings>)
}
</script>

<style scoped>
.eg-num {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.eg-num-input {
  width: 84px;
  text-align: right;
}

.eg-unit {
  font-size: var(--text-xs);
  color: var(--text-faint);
  min-width: 34px;
}

.eg-text {
  width: 260px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
</style>
