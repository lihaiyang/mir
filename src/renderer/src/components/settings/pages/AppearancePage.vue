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
        <div class="ap-mode-row">
          <span class="ap-mode-label">{{ t('settingsV2.appearance.themeMode') }}</span>
          <div class="ap-seg" role="radiogroup" :aria-label="t('settingsV2.appearance.themeMode')">
            <button
              v-for="mode in themeModes"
              :key="mode.value"
              type="button"
              role="radio"
              :aria-checked="activeVariant === mode.value"
              class="ap-seg-btn"
              :class="{ active: activeVariant === mode.value }"
              @click="selectVariant(mode.value)"
            >
              {{ mode.label }}
            </button>
          </div>
          <span class="ap-mode-hint">{{ t('settingsV2.appearance.themeModeHint') }}</span>
        </div>

        <div class="ap-theme-grid" role="radiogroup" :aria-label="t('settings.theme')">
          <!-- 10 builtin families: one card each, both variants shipped -->
          <button
            v-for="family in themeFamilies"
            :key="family.id"
            type="button"
            role="radio"
            :aria-checked="activeThemePresetId === family.id"
            class="ap-theme-card"
            :class="{
              active: activeThemePresetId === family.id,
              previewing: hoveredPresetId === family.id && activeThemePresetId !== family.id
            }"
            @mouseenter="previewFamily(family)"
            @click="selectFamily(family)"
          >
            <div class="ap-theme-preview" :style="{ borderColor: familyColors(family).border }">
              <!-- Both variants previewed in one card: canvas / panel / text / accent -->
              <div
                v-for="row in variantRows(family)"
                :key="row.base"
                class="ap-variant-row"
                :class="{ on: activeVariant === row.base }"
              >
                <span class="ap-variant-tag">{{ row.label }}</span>
                <span
                  v-for="(chip, i) in row.chips"
                  :key="i"
                  class="ap-chip"
                  :style="{ background: chip.color }"
                  :title="chip.title"
                />
              </div>
            </div>

            <div class="ap-theme-meta">
              <div class="ap-theme-head">
                <span class="ap-theme-name">{{ familyName(family) }}</span>
                <span class="ap-theme-alt">{{ familyAltName(family) }}</span>
              </div>
              <div class="ap-theme-desc">{{ familyDesc(family) }}</div>
            </div>

            <span v-if="activeThemePresetId === family.id" class="ap-theme-check" aria-hidden="true">
              <Icon name="check" :size="11" />
            </span>
          </button>

          <!-- Plugin / market themes: single variant each, shown after the builtins -->
          <button
            v-for="preset in pluginThemePresets"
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
            <div class="ap-theme-preview" :style="{ borderColor: preset.preview.border }">
              <div class="ap-variant-row" :class="{ on: activeVariant === preset.base }">
                <span class="ap-variant-tag">
                  {{ preset.base === 'dark' ? t('settings.dark') : t('settings.light') }}
                </span>
                <span
                  v-for="(chip, i) in pluginChips(preset)"
                  :key="i"
                  class="ap-chip"
                  :style="{ background: chip.color }"
                  :title="chip.title"
                />
              </div>
            </div>

            <div class="ap-theme-meta">
              <div class="ap-theme-head">
                <span class="ap-theme-name">{{ themePresetDisplayName(preset) }}</span>
                <span class="ap-theme-badges">
                  <span class="ap-badge market">{{ t('settings.themeMarketBadge') }}</span>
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
        setting-id="appearance.showMessageTimestamps"
        :label="t('settings.showMessageTimestamps')"
        :description="t('settingsV2.appearance.messageTimestampsDesc')"
        :modified="settings.showMessageTimestamps !== defaults.showMessageTimestamps"
        resettable
        @reset="settingsStore.update({ showMessageTimestamps: defaults.showMessageTimestamps })"
      >
        <SettingSwitch
          :model-value="settings.showMessageTimestamps !== false"
          @update:model-value="(val) => settingsStore.update({ showMessageTimestamps: val })"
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
import {
  resolveThemePreset,
  type ThemeBase,
  type ThemeFamily,
  type ThemePreset
} from '../../../themes/presets'
import { builtinThemeFamilies, pluginThemes } from '../../../themes/registry'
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

/** Dark/light is an independent axis: the family choice is never reset by it. */
const activeVariant = computed<ThemeBase>(() =>
  settings.value.theme === 'light' ? 'light' : 'dark'
)
const themeModes = computed<Array<{ value: ThemeBase; label: string }>>(() => [
  { value: 'dark', label: t('settings.dark') },
  { value: 'light', label: t('settings.light') }
])

const themeFamilies = computed<ThemeFamily[]>(() => builtinThemeFamilies.value)
const pluginThemePresets = computed<ThemePreset[]>(() => Array.from(pluginThemes.values()))

/** Preview colours of a family in the variant currently selected. */
function familyColors(family: ThemeFamily) {
  const palette = family.variants[activeVariant.value].preview
  return {
    canvas: palette.bgPrimary,
    panel: palette.bgSecondary,
    text: palette.text,
    accent: palette.accent,
    border: palette.border
  }
}

interface PreviewChip {
  color: string
  title: string
}

/** canvas / panel / text / accent chips for one palette. */
function chipsOf(palette: ThemePreset['preview']): PreviewChip[] {
  return [
    { color: palette.bgPrimary, title: t('settingsV2.appearance.chipCanvas') },
    { color: palette.bgSecondary, title: t('settingsV2.appearance.chipPanel') },
    { color: palette.text, title: t('settingsV2.appearance.chipText') },
    { color: palette.accent, title: t('settingsV2.appearance.chipAccent') }
  ]
}

/**
 * Both variants of a family, so one card previews dark AND light at once.
 * Clicking the card applies the family; the segmented control picks the variant.
 */
function variantRows(family: ThemeFamily) {
  return (['dark', 'light'] as const).map((base) => ({
    base,
    label: base === 'dark' ? t('settings.dark') : t('settings.light'),
    chips: chipsOf(family.variants[base].preview)
  }))
}

function pluginChips(preset: ThemePreset): PreviewChip[] {
  return chipsOf(preset.preview)
}

function familyName(family: ThemeFamily): string {
  return t(family.nameKey)
}

function familyAltName(family: ThemeFamily): string {
  return t(family.altKey)
}

function familyDesc(family: ThemeFamily): string {
  return t(family.descKey)
}

function previewFamily(family: ThemeFamily) {
  hoveredPresetId.value = family.id
  const root = document.documentElement
  // Preview the family in the variant the user already picked.
  root.setAttribute('data-theme', activeVariant.value)
  root.setAttribute('data-theme-preset', family.id)
}

function selectFamily(family: ThemeFamily) {
  hoveredPresetId.value = null
  // Do not pass `theme`: update() keeps the current variant for a family.
  void settingsStore.update({ themePreset: family.id })
}

function selectVariant(base: ThemeBase) {
  if (activeVariant.value === base) return
  void settingsStore.update({ theme: base })
}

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

/* Dark/light segmented — one axis, two states, no dropdown. */
.ap-mode-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.ap-mode-label {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
}

.ap-mode-hint {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.ap-seg {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
}

.ap-seg-btn {
  padding: 2px 12px;
  border-radius: 5px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 500;
}

.ap-seg-btn:hover {
  background: var(--bg-hover);
  border-radius: 5px;
}

.ap-seg-btn.active {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}

/* Two variant rows x 4 chips: canvas / panel / text / accent */
.ap-theme-preview {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 3px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  overflow: hidden;
}

.ap-variant-row {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border-radius: 4px;
  border: 1px solid transparent;
}

/* The row matching the current dark/light selection is outlined. */
.ap-variant-row.on {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}

.ap-variant-tag {
  flex-shrink: 0;
  width: 22px;
  font-size: var(--text-3xs);
  line-height: 1;
  color: var(--text-faint);
  text-align: left;
}

.ap-chip {
  flex: 1;
  height: 13px;
  border-radius: 3px;
  /* --border-strong (not --border-subtle): on the dark card surface a hairline
     ring is invisible, and the four swatches must stay separable. */
  box-shadow: inset 0 0 0 1px var(--border-strong);
}

.ap-theme-alt {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
