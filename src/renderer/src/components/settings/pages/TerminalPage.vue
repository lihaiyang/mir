<template>
  <SettingPage
    :title="t('settingsV2.nav.terminal')"
    :subtitle="t('settingsV2.terminal.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.workspaceTools') },
      { label: t('settingsV2.nav.terminal') }
    ]"
    :compact="compact"
  >
    <SettingSection :title="t('settingsV2.terminal.previewSection')">
      <div class="tm-preview" :style="{ fontSize: `${settings.terminalFontSize}px` }">
        <div class="tm-line">
          <span class="tm-cwd">~/mir</span>
          <span class="tm-branch">git:(main)</span>
          <span class="tm-prompt">❯</span>
          <span class="tm-cmd">git status --short</span>
        </div>
        <div class="tm-line">
          <span class="tm-warn">M</span>
          <span class="tm-dim">src/renderer/src/App.vue</span>
          <span class="tm-accent">+42</span>
          <span class="tm-danger">-7</span>
        </div>
        <div class="tm-line">
          <span class="tm-ok">✓</span>
          <span class="tm-dim">{{ t('settingsV2.terminal.previewDone') }}</span>
        </div>
      </div>
    </SettingSection>

    <SettingSection :title="t('settingsV2.terminal.shellSection')">
      <SettingRow
        setting-id="terminal.shell"
        :label="t('settings.shellPath')"
        :description="t('settingsV2.terminal.shellDesc')"
        :modified="settings.terminalShell !== defaults.terminalShell"
        resettable
        @reset="settingsStore.update({ terminalShell: defaults.terminalShell })"
      >
        <SettingSegmented
          :model-value="activePreset"
          :options="presetOptions"
          @update:model-value="onPresetChange"
        />
      </SettingRow>

      <SettingRow
        v-if="activePreset === 'custom'"
        :label="t('settingsV2.terminal.customShellLabel')"
        :description="t('settingsV2.terminal.customShellDesc')"
      >
        <input
          type="text"
          class="tm-text"
          :value="settings.terminalShell"
          placeholder="/bin/zsh"
          spellcheck="false"
          @change="onShellInput"
        />
      </SettingRow>

      <SettingRow
        setting-id="terminal.fontSize"
        :label="t('settings.terminalFontSize')"
        :description="t('settingsV2.terminal.fontSizeDesc')"
        :modified="settings.terminalFontSize !== defaults.terminalFontSize"
        resettable
        @reset="settingsStore.update({ terminalFontSize: defaults.terminalFontSize })"
      >
        <div class="tm-stepper">
          <button
            type="button"
            class="tm-step-btn"
            :disabled="settings.terminalFontSize <= 8"
            :aria-label="t('settingsV2.common.decrease')"
            @click="stepFontSize(-1)"
          >
            <Icon name="minus" :size="12" />
          </button>
          <input
            type="number"
            class="tm-num-input"
            :value="settings.terminalFontSize"
            min="8"
            max="24"
            @change="onFontSizeInput"
          />
          <button
            type="button"
            class="tm-step-btn"
            :disabled="settings.terminalFontSize >= 24"
            :aria-label="t('settingsV2.common.increase')"
            @click="stepFontSize(1)"
          >
            <Icon name="plus" :size="12" />
          </button>
        </div>
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../../../stores/settings'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import Icon from '../../ui/Icon.vue'

defineProps<{ compact?: boolean }>()

const { t } = useI18n()
const settingsStore = useSettingsStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

type ShellPresetId = 'zsh' | 'bash' | 'fish' | 'custom'

const SHELL_PRESETS: Array<{ id: Exclude<ShellPresetId, 'custom'>; path: string }> = [
  { id: 'zsh', path: '/bin/zsh' },
  { id: 'bash', path: '/bin/bash' },
  { id: 'fish', path: '/usr/bin/fish' }
]

const availability = ref<Record<string, boolean>>({})

const activePreset = computed<ShellPresetId>(() => {
  const cur = settings.value.terminalShell.trim()
  if (!cur) return 'custom'
  const hit = SHELL_PRESETS.find((p) => p.path === cur)
  return hit ? hit.id : 'custom'
})

const presetOptions = computed(() => [
  ...SHELL_PRESETS.map((p) => ({
    value: p.id,
    label: p.id,
    disabled: availability.value[p.path] === false
  })),
  { value: 'custom' as ShellPresetId, label: t('settingsV2.terminal.custom') }
])

function onPresetChange(id: ShellPresetId) {
  if (id === 'custom') {
    // Keep whatever the user already typed; only clear when it was a preset path.
    const cur = settings.value.terminalShell.trim()
    if (SHELL_PRESETS.some((p) => p.path === cur)) {
      void settingsStore.update({ terminalShell: '' })
    }
    return
  }
  const preset = SHELL_PRESETS.find((p) => p.id === id)
  if (preset) void settingsStore.update({ terminalShell: preset.path })
}

function onShellInput(e: Event) {
  void settingsStore.update({ terminalShell: (e.target as HTMLInputElement).value.trim() })
}

function stepFontSize(delta: number) {
  const next = Math.max(8, Math.min(24, settings.value.terminalFontSize + delta))
  void settingsStore.update({ terminalFontSize: next })
}

function onFontSizeInput(e: Event) {
  const n = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(n)) return
  void settingsStore.update({ terminalFontSize: Math.max(8, Math.min(24, Math.round(n))) })
}

onMounted(async () => {
  const results = await Promise.all(
    SHELL_PRESETS.map(async (p) => {
      try {
        return [p.path, await window.electronAPI.exists(p.path)] as const
      } catch {
        return [p.path, true] as const
      }
    })
  )
  const next: Record<string, boolean> = {}
  for (const [path, ok] of results) next[path] = ok
  availability.value = next
})
</script>

<style scoped>
.tm-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 14px 16px;
  font-family: var(--font-mono);
  line-height: 1.55;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  overflow-x: auto;
}

.tm-line {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}

.tm-cwd {
  color: var(--text-accent);
  font-weight: 600;
}

.tm-branch {
  color: var(--text-secondary);
}

.tm-prompt {
  color: var(--text-success);
}

.tm-cmd {
  color: var(--text-primary);
}

.tm-warn {
  color: var(--text-warning);
  font-weight: 600;
}

.tm-accent {
  color: var(--text-accent);
}

.tm-danger {
  color: var(--text-danger);
}

.tm-ok {
  color: var(--text-success);
  font-weight: 600;
}

.tm-dim {
  color: var(--text-secondary);
}

.tm-stepper {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.tm-step-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-primary);
}

.tm-step-btn:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  border-radius: var(--radius-sm);
}

.tm-num-input {
  width: 64px;
  text-align: center;
}

.tm-text {
  width: 240px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
</style>
