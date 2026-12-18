import { defineStore } from 'pinia'
import { ref } from 'vue'
import {
  DEFAULT_NETWORK_PROXY_CONFIG,
  normalizeProxyConfig,
  type NetworkProxyConfig
} from '../../../shared/proxy'
import { toPlainObject } from '../utils'
import { APP_ICON_DEFAULT, normalizeAppIcon, type AppIconSetting } from '../../../shared/appIcon'
import {
  normalizeIconStyle,
  normalizeIconTint,
  normalizeSiteIconMode,
  type IconStyle,
  type IconTint,
  type SiteIconMode
} from '../../../shared/iconStyle'
import { normalizeViewMode, type MarkdownViewMode } from '../composables/useMarkdownViewMode'
import {
  defaultPresetForBase,
  findPluginTheme,
  findThemeFamily,
  migrateLegacyThemePreset,
  normalizeThemeBase,
  resolveThemePreset
} from '../themes/presets'

export type StartupPageMode =
  | 'restore'   // 恢复上次关闭时的页面（默认）
  | 'mir'       // Mir 助理（主会话）
  | 'project'   // 项目工作区
  | 'browser'   // 浏览器
  | 'webpage'   // 独立网页
  | 'plugin'    // 插件视图（如 Cloud Dev / Mail 等）
  | 'welcome'   // 欢迎页

export interface StartupPageConfig {
  mode: StartupPageMode
  targetId?: string
}

const VALID_STARTUP_PAGE_MODES = new Set<StartupPageMode>([
  'restore',
  'mir',
  'project',
  'browser',
  'webpage',
  'plugin',
  'welcome'
])

export function normalizeStartupPage(raw: unknown): StartupPageConfig {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.mode === 'string' && VALID_STARTUP_PAGE_MODES.has(obj.mode as StartupPageMode)) {
      const mode = obj.mode as StartupPageMode
      const targetId = typeof obj.targetId === 'string' && obj.targetId.trim() ? obj.targetId.trim() : undefined
      return targetId ? { mode, targetId } : { mode }
    }
  }
  return { mode: 'restore' }
}

/**
 * 会话 / 任务 / 定时列表的状态样式（用户可设置）。
 * - `capsule`：语义底 + 语义色文字 + 形状图标的胶囊
 * - `dotText`：略大圆点 + 形状图标 + 文字，无底色
 * - `bar`：整行左侧 3px 竖向色条，行内只保留小圆点
 * 三档都是「形状 + 文字 + 颜色」三重编码，色弱下同样可读。
 */
export type StatusStyle = 'capsule' | 'dotText' | 'bar'

export const STATUS_STYLES: StatusStyle[] = ['capsule', 'dotText', 'bar']

export function normalizeStatusStyle(raw: unknown): StatusStyle {
  return STATUS_STYLES.includes(raw as StatusStyle) ? (raw as StatusStyle) : 'dotText'
}

export interface Settings {
  theme: 'dark' | 'light'
  themePreset?: string
  accentColor?: 'default' | 'indigo' | 'emerald' | 'rose' | 'amber'
  fontSize: number
  /** 会话 / 任务 / 定时列表的状态表达样式 */
  statusStyle: StatusStyle
  /** 全站图标风格：line（现行线性，默认）/ bold（更粗更实）/ framed（统一圆角底板） */
  iconStyle: IconStyle
  /** 网页类图标来源：favicon（真实站点图标，默认）/ monogram（仅字母底板，不联网） */
  siteIconMode: SiteIconMode
  /** 图标配色：neutral（中性克制，默认）/ soft（柔和彩色，按语义分组） */
  iconTint: IconTint
  /** 应用图标（Dock / 窗口）配色：16 个色彩变体之一，默认 'black'（纯黑字形，与发布通道图标一致） */
  appIcon?: AppIconSetting
  terminalShell: string
  terminalFontSize: number
  gitExecutable: string
  defaultSearchEngine: string
  browserHomeUrl: string
  showBookmarksBar: boolean
  openBookmarksInNewTab: boolean
  browserVerticalTabs: boolean
  browserVerticalTabWidth: number
  autoSaveInterval: number
  language: 'en' | 'zh-CN'
  shortcuts: Record<string, string>
  editorWordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded'
  editorWordWrapColumn: number
  autoUpdate: boolean
  showPanelIcons: boolean
  /** 主会话每条消息内联显示时间戳（替代旧的 hover title 浮层） */
  showMessageTimestamps: boolean
  /**
   * 旧布尔开关（仅向后兼容保留）：没有 `markdownViewMode` 的老存档用它回退——
   * `false` → 'edit'，其余 → 'split'。新代码一律读 `markdownViewMode`。
   */
  markdownPreview: boolean
  /** Markdown 文件默认视图模式：纯编辑 / 左右分栏 / 纯预览。 */
  markdownViewMode: MarkdownViewMode
  showNotificationToasts: boolean
  startupPage: StartupPageConfig
  /** Mir 工作区最大标签数（0 = 不限制，1..50） */
  mirWorkspaceMaxTabs: number
  /** 全局网络代理设置 */
  networkProxy: NetworkProxyConfig
}

/**
 * 钳制支持 `0`（不限制/禁用）与 `[1, max]` 的数字设置项。
 * 非法/NaN/负数按 0 或 defaultValue 兜底。
 */
export function clampLimitSetting(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return fallback
  const rounded = Math.round(n)
  if (rounded <= 0) return 0
  if (rounded > max) return max
  return rounded
}

const defaults: Settings = {
  theme: 'dark',
  themePreset: 'graphite',
  accentColor: 'default',
  fontSize: 15,
  statusStyle: 'dotText',
  // 应用图标默认值 = 'black'（见 shared/appIcon.ts；旧的 'classic' 已下线，读取时归一到这里）
  appIcon: APP_ICON_DEFAULT,
  // 图标体系三轴（风格 / 网页图标来源 / 配色）
  iconStyle: 'line',
  siteIconMode: 'favicon',
  iconTint: 'neutral',
  terminalShell: '',
  terminalFontSize: 13,
  gitExecutable: 'git',
  defaultSearchEngine: 'https://www.google.com/search?q=',
  browserHomeUrl: '',
  showBookmarksBar: true,
  openBookmarksInNewTab: false,
  browserVerticalTabs: false,
  browserVerticalTabWidth: 200,
  autoSaveInterval: 0,
  language: 'zh-CN' as 'en' | 'zh-CN',
  shortcuts: {
    newTab: 'Ctrl+T',
    closeTab: 'Ctrl+W',
    nextTab: 'Ctrl+Tab',
    prevTab: 'Ctrl+Shift+Tab',
    commandPalette: 'Ctrl+Shift+P',
    settings: 'Ctrl+,',
    find: 'Ctrl+F',
    save: 'Ctrl+S'
  },
  editorWordWrap: 'on',
  editorWordWrapColumn: 80,
  autoUpdate: true,
  showPanelIcons: true,
  showMessageTimestamps: true,
  markdownPreview: true,
  markdownViewMode: 'split',
  showNotificationToasts: false,
  startupPage: { mode: 'restore' },
  mirWorkspaceMaxTabs: 10,
  networkProxy: { ...DEFAULT_NETWORK_PROXY_CONFIG }
}

function log(msg: string) {
  // Debug logging disabled — kept for quick re-enablement during troubleshooting
  // const ts = new Date().toISOString().substr(11, 12)
  // const line = `[${ts}][SettingsStore] ${msg}`
  // console.log(line)
  // try { window.electronAPI.debugLog(msg).catch(() => {}) } catch {}
}

interface AccentTokens {
  /** Fill colour: always readable under white text (>= 4.5:1). */
  accent: string
  /** Text / icon colour for the current theme's canvas. */
  strong: string
  soft: string
  ring: string
  activeBg: string
  selectedBg: string
  onAccent: string
}

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '')
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function tokens(accent: string, strong: string, onAccent = '#ffffff'): AccentTokens {
  return {
    accent,
    strong,
    onAccent,
    soft: hexToRgba(accent, 0.16),
    ring: hexToRgba(strong, 0.55),
    activeBg: hexToRgba(accent, 0.18),
    selectedBg: hexToRgba(accent, 0.12)
  }
}

// One entry per theme: the fill is dark enough for white text in both
// themes, while --strong is tuned to read as text on that theme's canvas.
const ACCENT_MAP: Record<string, Record<'dark' | 'light', AccentTokens>> = {
  indigo: {
    dark: tokens('#4f46e5', '#a5b4fc'),
    light: tokens('#4f46e5', '#4338ca')
  },
  emerald: {
    dark: tokens('#047857', '#34d399'),
    light: tokens('#047857', '#065f46')
  },
  rose: {
    dark: tokens('#be123c', '#fb7185'),
    light: tokens('#be123c', '#9f1239')
  },
  amber: {
    dark: tokens('#b45309', '#fbbf24'),
    light: tokens('#b45309', '#92400e')
  }
}

export type AccentColorId = Exclude<NonNullable<Settings['accentColor']>, 'default'>

export interface AccentSwatch {
  id: AccentColorId
  /** i18n key for the swatch label. */
  labelKey: string
  /** Preview fill — identical for dark and light, taken straight from ACCENT_MAP. */
  color: string
}

/**
 * Single source of truth for the accent palette.
 *
 * The settings UI must not re-declare these hex values: deriving the swatches
 * from {@link ACCENT_MAP} keeps the preview and the applied theme tokens from
 * drifting apart when the palette is tuned.
 */
export const ACCENT_SWATCHES: AccentSwatch[] = (Object.keys(ACCENT_MAP) as AccentColorId[]).map(
  (id) => ({
    id,
    labelKey: `settingsV2.appearance.accent${id[0].toUpperCase()}${id.slice(1)}`,
    color: ACCENT_MAP[id].dark.accent
  })
)

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<Settings>({
    ...defaults,
    startupPage: { ...defaults.startupPage },
    networkProxy: { ...defaults.networkProxy }
  })
  const hasStoredStartupPage = ref(false)

  async function load() {
    const stored = await window.electronAPI.storeGet('settings')
    log('load: raw stored keys=' + (stored ? Object.keys(stored).join(',') : 'null'))
    log('load: stored.editorWordWrap=' + (stored as any)?.editorWordWrap)
    log('load: stored.wordWrap=' + (stored as any)?.wordWrap)
    if (stored && typeof stored === 'object') {
      // Clean up stale 'wordWrap' key if present (from earlier buggy code)
      const cleaned = { ...stored }
      if ('wordWrap' in cleaned && !('editorWordWrap' in cleaned)) {
        log('load: migrating stale wordWrap=' + (cleaned as any).wordWrap + ' to editorWordWrap')
        ;(cleaned as any).editorWordWrap = (cleaned as any).wordWrap
      }
      delete (cleaned as any).wordWrap
      // 已下线的「后台浏览器窗口池」设置项：顺手清理孤儿持久化字段，避免脏数据长驻存档
      delete (cleaned as any).mirBgBrowserMaxWindows
      delete (cleaned as any).mirBgBrowserIdleMinutes
      // Font size was inert while the type scale was absolute px, so a stored
      // 14 is just the old default and would now shrink the whole UI. Treat it
      // as unset; any deliberate value the user re-picks is applied verbatim.
      if ((cleaned as any).fontSize === 14) (cleaned as any).fontSize = 15
      // 非法 / 历史脏值兜底成默认样式，避免模板里出现未知 class
      ;(cleaned as any).statusStyle = normalizeStatusStyle((cleaned as any).statusStyle)
      // 图标风格与网页图标来源：脏值 / 缺省一律归一（老存档没有这两个字段 → 走默认）
      ;(cleaned as any).iconStyle = normalizeIconStyle((cleaned as any).iconStyle)
      ;(cleaned as any).siteIconMode = normalizeSiteIconMode((cleaned as any).siteIconMode)
      ;(cleaned as any).iconTint = normalizeIconTint((cleaned as any).iconTint)
      // 应用图标配色：非法 / 缺省（含历史存档无此字段、以及已下线的 'classic'）一律归一到 APP_ICON_DEFAULT
      ;(cleaned as any).appIcon = normalizeAppIcon((cleaned as any).appIcon)
      const rawStartupPage = (cleaned as Record<string, unknown>).startupPage
      hasStoredStartupPage.value = rawStartupPage !== undefined && rawStartupPage !== null
      const merged: Settings = {
        ...defaults,
        ...(cleaned as Partial<Settings>),
        startupPage: normalizeStartupPage(rawStartupPage),
        mirWorkspaceMaxTabs: clampLimitSetting(
          (cleaned as Partial<Settings>).mirWorkspaceMaxTabs,
          50,
          defaults.mirWorkspaceMaxTabs
        ),
        networkProxy: normalizeProxyConfig((cleaned as Record<string, unknown>).networkProxy)
      }
      // Markdown 视图模式：新字段缺省/脏值时由旧布尔开关 markdownPreview 回退
      // （老存档 markdownPreview=false → 'edit'，否则 'split'），脏值一律归一化。
      merged.markdownViewMode = normalizeViewMode(
        (cleaned as Record<string, unknown>).markdownViewMode,
        (cleaned as Record<string, unknown>).markdownPreview
      )
      // Preserve stored custom/plugin themePreset string before plugins load;
      // DOM rendering falls back safely via resolveThemePreset() until
      // reconcileThemeAfterPluginsLoaded() runs once plugins are registered.
      const rawStoredPreset = (cleaned as Partial<Settings>).themePreset
      // The variant axis is normalised unconditionally: a corrupt/unknown value
      // (e.g. "chartreuse") must not reach the theme resolver, where it used to
      // index `family.variants[unknown]` and abort every store load in onMounted.
      const rawTheme = (merged as { theme?: unknown }).theme
      const themeWasDirty = rawTheme !== 'dark' && rawTheme !== 'light'
      merged.theme = normalizeThemeBase(rawTheme)
      // The preset axis needs the same treatment: a stored non-string / blank
      // value (e.g. 123) is corrected in memory below, so it must be persisted
      // too — otherwise every launch re-runs the fallback while disk keeps 123.
      const presetWasDirty =
        rawStoredPreset !== undefined &&
        !(typeof rawStoredPreset === 'string' && rawStoredPreset.trim().length > 0)
      let persistMigrated = themeWasDirty || presetWasDirty
      if (typeof rawStoredPreset === 'string' && rawStoredPreset.trim()) {
        const presetId = rawStoredPreset.trim()
        const legacy = migrateLegacyThemePreset(presetId)
        const family = findThemeFamily(presetId)
        if (legacy) {
          // One-way migration for ids persisted by <= 0.3.x builds. Those
          // presets only ever had one variant, so the migration pins both axes.
          merged.themePreset = legacy.preset
          merged.theme = legacy.base
          persistMigrated = true
        } else if (family) {
          // Families ship dark AND light, so the stored variant axis wins.
          merged.themePreset = family.id
        } else {
          // Unknown id: keep it verbatim so a plugin theme can claim it after
          // registration; resolveThemePreset() renders a safe fallback meanwhile.
          merged.themePreset = presetId
          const plugin = findPluginTheme(presetId)
          if (plugin) merged.theme = normalizeThemeBase(plugin.base)
        }
      } else {
        const resolvedPreset = resolveThemePreset(undefined, merged.theme)
        merged.themePreset = resolvedPreset.id
        merged.theme = resolvedPreset.base
      }
      settings.value = merged
      if (persistMigrated) {
        // Write the repaired ids back so the next start needs no migration.
        await window.electronAPI.storeSet('settings', toPlainObject(settings.value))
      }
    } else {
      hasStoredStartupPage.value = false
      settings.value = {
        ...defaults,
        startupPage: { ...defaults.startupPage },
        networkProxy: { ...defaults.networkProxy }
      }
    }
    log('load: after merge, settings.value.editorWordWrap=' + settings.value.editorWordWrap)
    log('load: all settings keys=' + Object.keys(settings.value).join(','))
  }

  async function save() {
    await window.electronAPI.storeSet('settings', toPlainObject(settings.value))
    applyTheme()
  }

  async function update(patch: Partial<Settings>) {
    // Remove any stale keys that might be in the patch
    const cleanPatch: Partial<Settings> = { ...patch }
    delete (cleanPatch as any).wordWrap
    // 已下线的「后台浏览器窗口池」设置项：不允许再被写回存档
    delete (cleanPatch as any).mirBgBrowserMaxWindows
    delete (cleanPatch as any).mirBgBrowserIdleMinutes
    const prevMaxTabs = settings.value.mirWorkspaceMaxTabs
    if ('startupPage' in cleanPatch) {
      cleanPatch.startupPage = normalizeStartupPage(cleanPatch.startupPage)
      hasStoredStartupPage.value = true
    }
    if ('mirWorkspaceMaxTabs' in cleanPatch) {
      cleanPatch.mirWorkspaceMaxTabs = clampLimitSetting(
        cleanPatch.mirWorkspaceMaxTabs,
        50,
        defaults.mirWorkspaceMaxTabs
      )
    }
    if ('networkProxy' in cleanPatch) {
      cleanPatch.networkProxy = normalizeProxyConfig(cleanPatch.networkProxy)
    }
    if ('markdownViewMode' in cleanPatch) {
      // 只接受三态之一；其余一律归一（避免脏值写进存档）
      cleanPatch.markdownViewMode = normalizeViewMode(cleanPatch.markdownViewMode)
    }
    if ('appIcon' in cleanPatch) {
      // 只接受 16 个色彩变体之一；其余（含已下线的 'classic'）一律归一到 APP_ICON_DEFAULT
      cleanPatch.appIcon = normalizeAppIcon(cleanPatch.appIcon)
    }
    if ('iconStyle' in cleanPatch) {
      // 只接受 line / bold / framed；其余一律归一到默认 line
      cleanPatch.iconStyle = normalizeIconStyle(cleanPatch.iconStyle)
    }
    if ('siteIconMode' in cleanPatch) {
      // 只接受 favicon / monogram；其余一律归一到默认 favicon
      cleanPatch.siteIconMode = normalizeSiteIconMode(cleanPatch.siteIconMode)
    }
    if ('iconTint' in cleanPatch) {
      // 只接受 neutral / soft；其余一律归一到默认 neutral
      cleanPatch.iconTint = normalizeIconTint(cleanPatch.iconTint)
    }

    const hasPreset = 'themePreset' in cleanPatch && cleanPatch.themePreset !== undefined
    const hasTheme = 'theme' in cleanPatch && (cleanPatch.theme === 'dark' || cleanPatch.theme === 'light')
    if (hasPreset) {
      // Theme family and dark/light are two orthogonal axes: picking a family
      // keeps the current variant, picking a variant keeps the family.
      const requestedId = cleanPatch.themePreset as string
      const requestedBase = cleanPatch.theme ?? settings.value.theme
      const legacy = migrateLegacyThemePreset(requestedId)
      const family = findThemeFamily(legacy?.preset ?? requestedId)
      if (family) {
        cleanPatch.themePreset = family.id
        cleanPatch.theme = legacy?.base ?? requestedBase
      } else {
        const plugin = findPluginTheme(requestedId)
        if (plugin) {
          // A plugin theme ships a single variant, so it owns the base.
          cleanPatch.themePreset = plugin.id
          cleanPatch.theme = plugin.base
        } else {
          cleanPatch.themePreset = defaultPresetForBase(requestedBase)
          cleanPatch.theme = requestedBase
        }
      }
    } else if (hasTheme && cleanPatch.theme) {
      // Families cover both variants, so switching dark/light must NOT reset the
      // family. Only a single-variant plugin theme has to be swapped out.
      const currentId = settings.value.themePreset
      if (!findThemeFamily(currentId)) {
        const plugin = findPluginTheme(currentId)
        if (plugin && plugin.base !== cleanPatch.theme) {
          cleanPatch.themePreset = defaultPresetForBase(cleanPatch.theme)
        }
      }
    }
    log('update called with patch keys=' + Object.keys(cleanPatch).join(',') + ' editorWordWrap=' + (cleanPatch as any).editorWordWrap)
    log('update: BEFORE settings.value.editorWordWrap=' + settings.value.editorWordWrap)
    settings.value = { ...settings.value, ...cleanPatch }
    log('update: AFTER settings.value.editorWordWrap=' + settings.value.editorWordWrap)
    await save()
    if (
      'mirWorkspaceMaxTabs' in cleanPatch &&
      settings.value.mirWorkspaceMaxTabs > 0 &&
      settings.value.mirWorkspaceMaxTabs !== prevMaxTabs
    ) {
      try {
        const { useTabStore } = await import('./tabs')
        useTabStore().enforceMirWorkspaceTabLimit(settings.value.mirWorkspaceMaxTabs)
      } catch {
        /* ignore if tab store unavailable */
      }
    }
  }

  function applyTheme() {
    const root = document.documentElement
    const activePreset = resolveThemePreset(settings.value.themePreset, settings.value.theme)
    root.setAttribute('data-theme', activePreset.base)
    root.setAttribute('data-theme-preset', activePreset.id)
    // 图标风格走根级属性 + 全局 CSS（main.css 的 [data-icon-style] 规则），
    // 不去改 Icon.vue 的 svg 属性，否则 400+ 处引用会一起变粗。
    root.setAttribute('data-icon-style', normalizeIconStyle(settings.value.iconStyle))
    // 图标配色同样是根级属性 + 全局 CSS 变量（main.css 的 [data-icon-tint] 规则）
    root.setAttribute('data-icon-tint', normalizeIconTint(settings.value.iconTint))
    // Screen readers and hyphenation need the document language to follow the UI.
    root.setAttribute('lang', settings.value.language)
    root.style.setProperty('--base-font-size', `${settings.value.fontSize}px`)

    const preset = settings.value.accentColor ? ACCENT_MAP[settings.value.accentColor] : undefined
    const set = preset ? preset[activePreset.base] : undefined
    const overrides: Record<string, string | undefined> = {
      '--accent': set?.accent,
      '--accent-strong': set?.strong,
      '--accent-soft': set?.soft,
      '--accent-ring': set?.ring,
      '--text-accent': set?.strong,
      '--text-on-accent': set?.onAccent,
      '--bg-active': set?.activeBg,
      '--bg-selected': set?.selectedBg
    }
    for (const [name, value] of Object.entries(overrides)) {
      if (value) root.style.setProperty(name, value)
      else root.style.removeProperty(name)
    }
  }

  /**
   * 插件加载完成后执行主题校准：
   * - 若已保存的 themePreset 已由插件注册，立即 applyTheme() 生效并同步 base；
   * - 若仍未找到（如插件已被手动删除或禁用），静默回退到对应暗/亮默认主题并持久化。
   */
  async function reconcileThemeAfterPluginsLoaded() {
    const currentId = settings.value.themePreset
    const legacy = migrateLegacyThemePreset(currentId)
    if (legacy) {
      settings.value = { ...settings.value, themePreset: legacy.preset, theme: legacy.base }
      await save()
      return
    }
    if (findThemeFamily(currentId)) {
      applyTheme()
      return
    }
    const plugin = findPluginTheme(currentId)
    if (plugin) {
      const pluginBase = normalizeThemeBase(plugin.base)
      if (settings.value.theme !== pluginBase) {
        settings.value = { ...settings.value, theme: pluginBase }
      }
      applyTheme()
      return
    }
    const fallbackId = defaultPresetForBase(settings.value.theme)
    const fallback = resolveThemePreset(fallbackId, settings.value.theme)
    settings.value = {
      ...settings.value,
      themePreset: fallback.id,
      theme: fallback.base
    }
    await save()
  }

  return {
    settings,
    defaults,
    hasStoredStartupPage,
    load,
    save,
    update,
    applyTheme,
    reconcileThemeAfterPluginsLoaded
  }
})