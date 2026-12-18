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

      <div class="ap-gallery-wrap" @mouseleave="onGalleryMouseLeave">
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
          <div
            v-for="family in themeFamilies"
            :key="family.id"
            role="radio"
            :aria-checked="activeThemePresetId === family.id"
            tabindex="0"
            class="ap-theme-card"
            :class="{
              active: activeThemePresetId === family.id,
              previewing: hoveredPresetId === family.id && activeThemePresetId !== family.id
            }"
            @mouseenter="schedulePreview(family.id, activeVariant)"
            @mouseleave="onCardMouseLeave(family.id)"
            @click="selectFamily(family)"
            @keydown.enter.self.prevent="selectFamily(family)"
            @keydown.space.self.prevent="selectFamily(family)"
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
              <div class="ap-theme-desc-row">
                <div class="ap-theme-desc">{{ familyDesc(family) }}</div>
                <button
                  v-if="activeThemePresetId !== family.id"
                  type="button"
                  class="ap-preview-btn"
                  :class="{ active: hoveredPresetId === family.id }"
                  :aria-pressed="hoveredPresetId === family.id"
                  @click.stop="toggleButtonPreview(family.id, activeVariant)"
                  @keydown.enter.stop
                  @keydown.space.stop
                >
                  {{
                    hoveredPresetId === family.id
                      ? t('settingsV2.appearance.previewingBtn')
                      : t('settingsV2.appearance.previewBtn')
                  }}
                </button>
              </div>
            </div>

            <span v-if="activeThemePresetId === family.id" class="ap-theme-check" aria-hidden="true">
              <Icon name="check" :size="11" />
            </span>
          </div>

          <!-- Plugin / market themes: single variant each, shown after the builtins -->
          <div
            v-for="preset in pluginThemePresets"
            :key="preset.id"
            role="radio"
            :aria-checked="activeThemePresetId === preset.id"
            tabindex="0"
            class="ap-theme-card"
            :class="{
              active: activeThemePresetId === preset.id,
              previewing: hoveredPresetId === preset.id && activeThemePresetId !== preset.id
            }"
            @mouseenter="schedulePreview(preset.id, preset.base)"
            @mouseleave="onCardMouseLeave(preset.id)"
            @click="selectThemePreset(preset)"
            @keydown.enter.self.prevent="selectThemePreset(preset)"
            @keydown.space.self.prevent="selectThemePreset(preset)"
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
              <div class="ap-theme-desc-row">
                <div v-if="themePresetDisplayDesc(preset)" class="ap-theme-desc">
                  {{ themePresetDisplayDesc(preset) }}
                </div>
                <button
                  v-if="activeThemePresetId !== preset.id"
                  type="button"
                  class="ap-preview-btn"
                  :class="{ active: hoveredPresetId === preset.id }"
                  :aria-pressed="hoveredPresetId === preset.id"
                  @click.stop="toggleButtonPreview(preset.id, preset.base)"
                  @keydown.enter.stop
                  @keydown.space.stop
                >
                  {{
                    hoveredPresetId === preset.id
                      ? t('settingsV2.appearance.previewingBtn')
                      : t('settingsV2.appearance.previewBtn')
                  }}
                </button>
              </div>
            </div>

            <span v-if="activeThemePresetId === preset.id" class="ap-theme-check" aria-hidden="true">
              <Icon name="check" :size="11" />
            </span>
          </div>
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

      <SettingRow
        setting-id="appearance.iconStyle"
        :label="t('settings.iconStyle')"
        :description="t('settingsV2.appearance.iconStyleDesc')"
        :modified="settings.iconStyle !== defaults.iconStyle"
        resettable
        @reset="settingsStore.update({ iconStyle: defaults.iconStyle })"
      >
        <!-- 纯文字选项（不要胶囊 / 边框 / 笨重按钮）：选中档位靠字重 + 强调色表达 -->
        <div class="ap-text-opts" role="radiogroup" :aria-label="t('settings.iconStyle')">
          <button
            v-for="opt in iconStyleOptions"
            :key="opt.value"
            type="button"
            role="radio"
            class="ap-text-opt"
            :class="{ active: settings.iconStyle === opt.value }"
            :aria-checked="settings.iconStyle === opt.value"
            @click="settingsStore.update({ iconStyle: opt.value })"
          >{{ opt.label }}</button>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="appearance.siteIconMode"
        :label="t('settings.siteIconMode')"
        :description="t('settingsV2.appearance.siteIconDesc')"
        :modified="settings.siteIconMode !== defaults.siteIconMode"
        resettable
        @reset="settingsStore.update({ siteIconMode: defaults.siteIconMode })"
      >
        <div class="ap-text-opts" role="radiogroup" :aria-label="t('settings.siteIconMode')">
          <button
            v-for="opt in siteIconModeOptions"
            :key="opt.value"
            type="button"
            role="radio"
            class="ap-text-opt"
            :class="{ active: settings.siteIconMode === opt.value }"
            :aria-checked="settings.siteIconMode === opt.value"
            @click="settingsStore.update({ siteIconMode: opt.value })"
          >{{ opt.label }}</button>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="appearance.iconTint"
        :label="t('settings.iconTint')"
        :description="t('settingsV2.appearance.iconTintDesc')"
        :modified="settings.iconTint !== defaults.iconTint"
        resettable
        @reset="settingsStore.update({ iconTint: defaults.iconTint })"
      >
        <div class="ap-text-opts" role="radiogroup" :aria-label="t('settings.iconTint')">
          <button
            v-for="opt in iconTintOptions"
            :key="opt.value"
            type="button"
            role="radio"
            class="ap-text-opt"
            :class="{ active: settings.iconTint === opt.value }"
            :aria-checked="settings.iconTint === opt.value"
            @click="settingsStore.update({ iconTint: opt.value })"
          >{{ opt.label }}</button>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="appearance.appIcon"
        :label="t('settings.appIcon')"
        :description="t('settingsV2.appearance.appIconDesc')"
        :modified="(settings.appIcon || 'classic') !== (defaults.appIcon || 'classic')"
        resettable
        @reset="settingsStore.update({ appIcon: defaults.appIcon })"
      >
        <div class="ap-icon-swatches" role="radiogroup" :aria-label="t('settings.appIcon')">
          <button
            v-for="opt in appIconOptions"
            :key="opt.id"
            type="button"
            class="ap-swatch ap-icon-swatch"
            :class="{ active: (settings.appIcon || 'classic') === opt.id, 'ap-icon-swatch-classic': !opt.src }"
            role="radio"
            :aria-checked="(settings.appIcon || 'classic') === opt.id"
            :title="opt.label"
            :aria-label="opt.label"
            @click="settingsStore.update({ appIcon: opt.id })"
          >
            <!-- 原版与 11 色一样出缩略图（原版 = 纯黑 logo）；仅缩略图资产缺失时降级成 M 字标 -->
            <img v-if="opt.src" class="ap-icon-thumb" :src="opt.src" alt="" draggable="false" />
            <span v-else class="ap-icon-classic">M</span>
          </button>
        </div>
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
import { ICON_STYLES, ICON_TINTS, SITE_ICON_MODES, type IconStyle, type IconTint, type SiteIconMode } from '@shared/iconStyle'
import {
  APP_ICON_DEFAULT,
  APP_ICON_SETTINGS,
  appIconLabelKey,
  type AppIconColor,
  type AppIconSetting
} from '@shared/appIcon'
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

/** 图标风格三档：线性（默认）/ 加粗 / 底板 */
const iconStyleOptions = computed<Array<{ value: IconStyle; label: string }>>(() =>
  ICON_STYLES.map((value) => ({
    value,
    label: t(`settingsV2.appearance.iconStyle_${value}`)
  }))
)

/** 网页类图标来源：真实站点图标（默认）/ 字母底板（不联网） */
const siteIconModeOptions = computed<Array<{ value: SiteIconMode; label: string }>>(() =>
  SITE_ICON_MODES.map((value) => ({
    value,
    label: t(`settingsV2.appearance.siteIcon_${value}`)
  }))
)

/** 图标配色：中性（默认，单色克制）/ 柔和彩色（按语义分组上色） */
const iconTintOptions = computed<Array<{ value: IconTint; label: string }>>(() =>
  ICON_TINTS.map((value) => ({
    value,
    label: t(`settingsV2.appearance.iconTint_${value}`)
  }))
)

/** 状态表达样式三档：胶囊 / 圆点 + 文字 / 左侧色条 */
const statusStyleOptions = computed<Array<{ value: StatusStyle; label: string }>>(() => [
  { value: 'capsule', label: t('settingsV2.appearance.statusStyleCapsule') },
  { value: 'dotText', label: t('settingsV2.appearance.statusStyleDotText') },
  { value: 'bar', label: t('settingsV2.appearance.statusStyleBar') }
])

/**
 * 应用图标缩略图：scripts/sync-app-icons.mjs 把 build/icons/64/logo-<c>.png 复制到
 * src/renderer/src/assets/app-icons/，这里静态 import 成 url（Vite 不允许引用 renderer root 之外的路径）。
 */
const appIconThumbs = import.meta.glob('../../../assets/app-icons/logo-*.png', {
  eager: true,
  query: '?url',
  import: 'default'
}) as Record<string, string>

function appIconThumb(color: AppIconColor): string | undefined {
  return appIconThumbs[`../../../assets/app-icons/logo-${color}.png`]
}

/** 原版（classic）+ 11 个色彩变体；顺序与 settings/registry.ts 一致 */
const appIconOptions = computed<Array<{ id: AppIconSetting; label: string; src?: string }>>(() =>
  APP_ICON_SETTINGS.map((id) => ({
    id,
    label: t(appIconLabelKey(id)),
    // 「原版」用的就是纯黑 logo（build/icon.png 的字形原色），跟其余 11 格一样出缩略图；
    // 万一缩略图资产缺失，appIconThumb 返回 undefined → 模板回退成主题色 M 方块。
    src: id === APP_ICON_DEFAULT ? appIconThumb('black') : appIconThumb(id as AppIconColor)
  }))
)

const HOVER_PREVIEW_DELAY_MS = 1300

const activeThemePreset = computed(() =>
  resolveThemePreset(settings.value.themePreset, settings.value.theme)
)
const activeThemePresetId = computed(() => activeThemePreset.value.id)
const hoveredPresetId = ref<string | null>(null)
const previewSource = ref<'hover' | 'button' | null>(null)
let hoverTimer: ReturnType<typeof setTimeout> | null = null
let pendingPreviewId: string | null = null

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

function cancelHoverTimer() {
  if (hoverTimer !== null) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  pendingPreviewId = null
}

function applyPreviewDom(id: string, base: ThemeBase, source: 'hover' | 'button') {
  hoveredPresetId.value = id
  previewSource.value = source
  const root = document.documentElement
  root.setAttribute('data-theme', base)
  root.setAttribute('data-theme-preset', id)
}

function schedulePreview(id: string, base: ThemeBase) {
  cancelHoverTimer()
  if (id === activeThemePresetId.value) return
  pendingPreviewId = id
  hoverTimer = setTimeout(() => {
    hoverTimer = null
    pendingPreviewId = null
    applyPreviewDom(id, base, 'hover')
  }, HOVER_PREVIEW_DELAY_MS)
}

function onCardMouseLeave(id: string) {
  if (pendingPreviewId === id || hoverTimer !== null) {
    cancelHoverTimer()
  }
}

function toggleButtonPreview(id: string, base: ThemeBase) {
  cancelHoverTimer()
  if (id === activeThemePresetId.value) return
  if (hoveredPresetId.value === id && previewSource.value === 'button') {
    clearPreview()
    return
  }
  applyPreviewDom(id, base, 'button')
}

function clearPreview() {
  cancelHoverTimer()
  if (!hoveredPresetId.value) {
    previewSource.value = null
    return
  }
  hoveredPresetId.value = null
  previewSource.value = null
  settingsStore.applyTheme()
}

function onGalleryMouseLeave() {
  cancelHoverTimer()
  if (previewSource.value === 'hover') {
    clearPreview()
  }
}

function selectFamily(family: ThemeFamily) {
  cancelHoverTimer()
  hoveredPresetId.value = null
  previewSource.value = null
  // Do not pass `theme`: update() keeps the current variant for a family.
  void settingsStore.update({ themePreset: family.id })
}

function selectVariant(base: ThemeBase) {
  cancelHoverTimer()
  if (activeVariant.value === base) return
  hoveredPresetId.value = null
  previewSource.value = null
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

function selectThemePreset(preset: ThemePreset) {
  cancelHoverTimer()
  hoveredPresetId.value = null
  previewSource.value = null
  void settingsStore.update({
    themePreset: preset.id,
    theme: preset.base
  })
}

function openThemeMarket() {
  clearPreview()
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
  clearPreview()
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
  cursor: pointer;
  transition: border-color var(--transition-fast) ease, transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.ap-theme-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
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

.ap-theme-desc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  min-height: 20px;
}

.ap-theme-desc {
  flex: 1;
  min-width: 0;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ap-preview-btn {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  font-weight: 500;
  line-height: 1.3;
  opacity: 0.72;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.ap-theme-card:hover .ap-preview-btn,
.ap-theme-card:focus-within .ap-preview-btn,
.ap-preview-btn:focus-visible {
  opacity: 1;
}

.ap-preview-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.ap-preview-btn.active {
  opacity: 1;
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--text-accent);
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

/* 12 格缩略图（原版 + 11 色）：限宽换行，窄面板下不挤压左侧文案 */
.ap-icon-swatches {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px 10px;
  max-width: 200px;
}

/* 应用图标缩略图：同尺寸圆角方块，复用 .ap-swatch 的选中 ring（颜色改用主题强调色） */
.ap-icon-swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  overflow: hidden;
  border-radius: 7px;
  background: none;
}

.ap-icon-swatch:hover {
  border-radius: 7px;
  background: none;
}

.ap-icon-swatch.active {
  box-shadow: 0 0 0 2px var(--bg-secondary), 0 0 0 4px var(--accent);
}

/* 无缩略图时的降级态（目前只在 app-icons 资产缺失时命中）：去掉主题色底，回退成 M 字标 */
.ap-icon-swatch-classic,
.ap-icon-swatch-classic:hover {
  background: none;
}

.ap-icon-thumb {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}

.ap-icon-classic {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 4px;
  background: var(--accent);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  color: var(--text-on-accent);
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

/* 纯文字选项（图标风格 / 网页标签图标）：无胶囊、无边框、无背景块，
   选中档位只靠强调色 + 字重表达（用户明确偏好）。 */
.ap-text-opts {
  display: inline-flex;
  align-items: center;
  gap: 14px;
}

.ap-text-opt {
  padding: 2px 0;
  background: none;
  border: none;
  font-size: var(--text-sm);
  font-weight: 400;
  color: var(--text-secondary);
  cursor: pointer;
  transition: color var(--transition-fast) ease;
}

.ap-text-opt:hover {
  color: var(--text-primary);
}

.ap-text-opt.active {
  color: var(--text-accent);
  font-weight: 600;
  cursor: default;
}
</style>
