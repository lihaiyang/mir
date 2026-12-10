<template>
  <SettingPage
    :title="t('settingsV2.nav.appearance')"
    :subtitle="t('settingsV2.appearance.subtitle')"
    :breadcrumbs="[{ label: t('settingsV2.groups.generalAppearance') }, { label: t('settingsV2.nav.appearance') }]"
    :compact="compact"
  >
    <template #actions>
      <button
        type="button"
        class="ap-live-btn"
        :class="{ active: uiStore.settingsLivePreview }"
        @click="uiStore.setSettingsLivePreview(!uiStore.settingsLivePreview)"
      >
        <Icon name="eye" :size="13" />
        <span>{{ t('settingsV2.livePreview.toggle') }}</span>
      </button>
    </template>

    <!-- Theme Gallery -->
    <SettingSection
      setting-id="appearance.theme"
      :title="t('settings.theme')"
      :subtitle="t('settingsV2.appearance.hoverHint')"
    >
      <template #actions>
        <button type="button" class="ap-market-link" @click="openThemeMarket">
          <Icon name="plugin" :size="13" />
          <span>{{ t('settings.getMoreThemes') }}</span>
        </button>
      </template>

      <div class="ap-gallery-wrap" @mouseleave="clearHoverPreview">
        <div class="ap-theme-grid" role="radiogroup" :aria-label="t('settings.theme')">
          <button
            v-for="preset in allThemePresets"
            :key="preset.id"
            type="button"
            role="radio"
            :aria-checked="activeThemePresetId === preset.id"
            class="ap-theme-card"
            :class="{
              active: activeThemePresetId === preset.id,
              previewing: hoveredPresetId === preset.id && activeThemePresetId !== preset.id
            }"
            @mouseenter="previewThemePreset(preset)"
            @click="selectThemePreset(preset)"
          >
            <div
              class="ap-theme-preview"
              :style="{
                background: preset.preview.bgSunken,
                borderColor: preset.preview.border
              }"
            >
              <div
                class="ap-theme-preview-sidebar"
                :style="{
                  background: preset.preview.bgSecondary,
                  borderRightColor: preset.preview.border
                }"
              >
                <span class="ap-dot" :style="{ background: preset.preview.accent }" />
                <span class="ap-bar short" :style="{ background: preset.preview.text }" />
                <span class="ap-bar" :style="{ background: preset.preview.text }" />
              </div>
              <div
                class="ap-theme-preview-editor"
                :style="{ background: preset.preview.bgPrimary }"
              >
                <span class="ap-code" :style="{ background: preset.preview.syntax[0], width: '62%' }" />
                <span class="ap-code" :style="{ background: preset.preview.syntax[1], width: '80%' }" />
                <span class="ap-code" :style="{ background: preset.preview.syntax[2], width: '48%' }" />
              </div>
            </div>

            <div class="ap-theme-meta">
              <div class="ap-theme-head">
                <span class="ap-theme-name">{{ themePresetDisplayName(preset) }}</span>
                <span class="ap-theme-badges">
                  <span v-if="preset.source === 'plugin'" class="ap-badge market">
                    {{ t('settings.themeMarketBadge') }}
                  </span>
                  <span class="ap-badge">
                    {{ preset.base === 'dark' ? t('settings.dark') : t('settings.light') }}
                  </span>
                </span>
              </div>
              <div v-if="themePresetDisplayDesc(preset)" class="ap-theme-desc">
                {{ themePresetDisplayDesc(preset) }}
              </div>
            </div>

            <span v-if="activeThemePresetId === preset.id" class="ap-theme-check" aria-hidden="true">
              <Icon name="check" :size="11" />
            </span>
          </button>
        </div>
      </div>
    </SettingSection>

    <!-- Accent, Typography & Chrome -->
    <SettingSection :title="t('settingsV2.appearance.interfaceSection')">
      <SettingRow
        setting-id="appearance.accentColor"
        :label="t('settings.accentColor')"
        :description="t('settingsV2.appearance.accentDesc')"
        :modified="(settings.accentColor || 'default') !== (defaults.accentColor || 'default')"
        resettable
        @reset="settingsStore.update({ accentColor: 'default' })"
      >
        <div class="ap-accent-swatches">
          <button
            v-for="sw in accentSwatches"
            :key="sw.id"
            type="button"
            class="ap-swatch"
            :class="{ active: (settings.accentColor || 'default') === sw.id }"
            :style="{ '--swatch-color': sw.color }"
            :title="sw.label"
            :aria-label="sw.label"
            @click="settingsStore.update({ accentColor: sw.id })"
          />
        </div>
      </SettingRow>

      <SettingRow
        setting-id="appearance.fontSize"
        :label="t('settings.uiFontSize')"
        :description="t('settingsV2.appearance.fontSizeDesc')"
        :modified="settings.fontSize !== defaults.fontSize"
        resettable
        @reset="settingsStore.update({ fontSize: defaults.fontSize })"
      >
        <div class="ap-font-ctrl">
          <button
            type="button"
            class="ap-step-btn"
            :disabled="settings.fontSize <= 10"
            @click="settingsStore.update({ fontSize: Math.max(10, settings.fontSize - 1) })"
          >
            <Icon name="minus" :size="12" />
          </button>
          <input
            type="number"
            :value="settings.fontSize"
            min="10"
            max="24"
            class="ap-num-input"
            @change="onFontSizeInput"
          />
          <button
            type="button"
            class="ap-step-btn"
            :disabled="settings.fontSize >= 24"
            @click="settingsStore.update({ fontSize: Math.min(24, settings.fontSize + 1) })"
          >
            <Icon name="plus" :size="12" />
          </button>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="appearance.showPanelIcons"
        :label="t('settings.showPanelIcons')"
        :description="t('settingsV2.appearance.panelIconsDesc')"
        :modified="settings.showPanelIcons !== defaults.showPanelIcons"
        resettable
        @reset="settingsStore.update({ showPanelIcons: defaults.showPanelIcons })"
      >
        <SettingSwitch
          :model-value="settings.showPanelIcons"
          @update:model-value="(val) => settingsStore.update({ showPanelIcons: val })"
        />
      </SettingRow>

      <SettingRow
        setting-id="appearance.statusStyle"
        :label="t('settings.statusStyle')"
        :description="t('settingsV2.appearance.statusStyleDesc')"
        :modified="settings.statusStyle !== defaults.statusStyle"
        resettable
        @reset="settingsStore.update({ statusStyle: defaults.statusStyle })"
      >
        <SettingSegmented
          :model-value="settings.statusStyle"
          :options="statusStyleOptions"
          :aria-label="t('settings.statusStyle')"
          @update:model-value="(val) => settingsStore.update({ statusStyle: val })"
        />
      </SettingRow>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  useSettingsStore,
  ACCENT_SWATCHES,
  type Settings,
  type StatusStyle
} from '../../../stores/settings'
import { useUIStore } from '../../../stores/ui'
import { resolveThemePreset, type ThemePreset } from '../../../themes/presets'
import { allThemePresets } from '../../../themes/registry'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import Icon from '../../ui/Icon.vue'

defineProps<{ compact?: boolean }>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()
const uiStore = useUIStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

/** 状态表达样式三档：胶囊 / 圆点 + 文字 / 左侧色条 */
const statusStyleOptions = computed<Array<{ value: StatusStyle; label: string }>>(() => [
  { value: 'capsule', label: t('settingsV2.appearance.statusStyleCapsule') },
  { value: 'dotText', label: t('settingsV2.appearance.statusStyleDotText') },
  { value: 'bar', label: t('settingsV2.appearance.statusStyleBar') }
])

const activeThemePreset = computed(() =>
  resolveThemePreset(settings.value.themePreset, settings.value.theme)
)
const activeThemePresetId = computed(() => activeThemePreset.value.id)
const hoveredPresetId = ref<string | null>(null)

function themePresetDisplayName(preset: ThemePreset): string {
  if (preset.nameKey) return t(preset.nameKey)
  if (locale.value === 'zh-CN' && preset.nameZh) return preset.nameZh
  return preset.name || preset.nameZh || preset.id
}

function themePresetDisplayDesc(preset: ThemePreset): string {
  if (preset.descKey) return t(preset.descKey)
  if (locale.value === 'zh-CN' && preset.descriptionZh) return preset.descriptionZh
  return preset.description || preset.descriptionZh || ''
}

function previewThemePreset(preset: ThemePreset) {
  hoveredPresetId.value = preset.id
  const root = document.documentElement
  root.setAttribute('data-theme', preset.base)
  root.setAttribute('data-theme-preset', preset.id)
}

function clearHoverPreview() {
  if (!hoveredPresetId.value) return
  hoveredPresetId.value = null
  settingsStore.applyTheme()
}

function selectThemePreset(preset: ThemePreset) {
  hoveredPresetId.value = null
  void settingsStore.update({
    themePreset: preset.id,
    theme: preset.base
  })
}

function openThemeMarket() {
  clearHoverPreview()
  uiStore.setPluginManagerTab('market')
  uiStore.setPluginMarketCategory('theme')
  uiStore.setSettingsRoute('extensions.plugins')
  window.dispatchEvent(
    new CustomEvent('mir-plugin-manager-tab', { detail: { tab: 'market', category: 'theme' } })
  )
}

function onFontSizeInput(e: Event) {
  const n = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(n)) return
  const clamped = Math.max(10, Math.min(24, Math.round(n)))
  void settingsStore.update({ fontSize: clamped })
}

// Colours come from the store's ACCENT_SWATCHES (derived from ACCENT_MAP) so the
// preview can never drift from the tokens applyTheme() actually writes.
const accentSwatches = computed<Array<{ id: NonNullable<Settings['accentColor']>; label: string; color: string }>>(() => [
  { id: 'default', label: t('settings.accentDefault'), color: activeThemePreset.value.preview.accent },
  ...ACCENT_SWATCHES.map((sw) => ({ id: sw.id, label: t(sw.labelKey), color: sw.color }))
])

onBeforeUnmount(() => {
  clearHoverPreview()
})
</script>

<style scoped>
.ap-live-btn {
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

.ap-live-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ap-live-btn.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--text-accent);
}

.ap-market-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-accent);
  font-size: var(--text-xs);
  font-weight: 500;
}

.ap-market-link:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.ap-gallery-wrap {
  padding: 16px;
}

.ap-theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
  gap: 12px;
}

.ap-theme-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 10px;
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  text-align: left;
  transition: border-color var(--transition-fast) ease, transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.ap-theme-card:hover {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
  border-radius: var(--radius-md);
  transform: translateY(-1px);
}

.ap-theme-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.ap-theme-card.previewing {
  border-color: var(--accent-strong);
}

.ap-theme-preview {
  display: flex;
  height: 58px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  overflow: hidden;
}

.ap-theme-preview-sidebar {
  width: 28%;
  padding: 7px 6px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  border-right: 1px solid transparent;
}

.ap-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.ap-bar {
  height: 4px;
  border-radius: 2px;
  opacity: 0.3;
  width: 85%;
}

.ap-bar.short {
  width: 55%;
}

.ap-theme-preview-editor {
  flex: 1;
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 6px;
}

.ap-code {
  height: 5px;
  border-radius: 3px;
  opacity: 0.9;
}

.ap-theme-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.ap-theme-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.ap-theme-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ap-theme-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.ap-badge {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  font-size: var(--text-3xs);
  color: var(--text-secondary);
  background: var(--bg-hover);
}

.ap-badge.market {
  color: var(--text-accent);
  background: var(--accent-soft);
}

.ap-theme-desc {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ap-theme-check {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--accent);
  color: var(--text-on-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.ap-accent-swatches {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.ap-swatch {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--swatch-color);
  border: 2px solid transparent;
  transition: transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.ap-swatch:hover {
  background: var(--swatch-color);
  border-radius: 50%;
  transform: scale(1.1);
}

.ap-swatch.active {
  box-shadow: 0 0 0 2px var(--bg-secondary), 0 0 0 4px var(--swatch-color);
}

.ap-font-ctrl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ap-step-btn {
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

.ap-num-input {
  width: 64px;
  text-align: center;
}
</style>
