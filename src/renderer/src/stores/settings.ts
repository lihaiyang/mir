import { defineStore } from 'pinia'
import { ref } from 'vue'
import { toPlainObject } from '../utils'
import { defaultPresetForBase, findThemePresetById, resolveThemePreset } from '../themes/presets'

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
  markdownPreview: boolean
  showNotificationToasts: boolean
  startupPage: StartupPageConfig
}

const defaults: Settings = {
  theme: 'dark',
  themePreset: 'obsidian',
  accentColor: 'default',
  fontSize: 15,
  statusStyle: 'dotText',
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
  markdownPreview: true,
  showNotificationToasts: false,
  startupPage: { mode: 'restore' }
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
  const settings = ref<Settings>({ ...defaults, startupPage: { ...defaults.startupPage } })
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
      // Font size was inert while the type scale was absolute px, so a stored
      // 14 is just the old default and would now shrink the whole UI. Treat it
      // as unset; any deliberate value the user re-picks is applied verbatim.
      if ((cleaned as any).fontSize === 14) (cleaned as any).fontSize = 15
      // 非法 / 历史脏值兜底成默认样式，避免模板里出现未知 class
      ;(cleaned as any).statusStyle = normalizeStatusStyle((cleaned as any).statusStyle)
      const rawStartupPage = (cleaned as Record<string, unknown>).startupPage
      hasStoredStartupPage.value = rawStartupPage !== undefined && rawStartupPage !== null
      const merged: Settings = {
        ...defaults,
        ...(cleaned as Partial<Settings>),
        startupPage: normalizeStartupPage(rawStartupPage)
      }
      // Preserve stored custom/plugin themePreset string before plugins load;
      // DOM rendering falls back safely via resolveThemePreset() until
      // reconcileThemeAfterPluginsLoaded() runs once plugins are registered.
      const rawStoredPreset = (cleaned as Partial<Settings>).themePreset
      if (typeof rawStoredPreset === 'string' && rawStoredPreset.trim()) {
        const presetId = rawStoredPreset.trim()
        const known = findThemePresetById(presetId)
        merged.themePreset = presetId
        if (known) {
          merged.theme = known.base
        }
      } else {
        const resolvedPreset = resolveThemePreset(undefined, merged.theme)
        merged.themePreset = resolvedPreset.id
        merged.theme = resolvedPreset.base
      }
      settings.value = merged
    } else {
      hasStoredStartupPage.value = false
      settings.value = { ...defaults, startupPage: { ...defaults.startupPage } }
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
    if ('startupPage' in cleanPatch) {
      cleanPatch.startupPage = normalizeStartupPage(cleanPatch.startupPage)
      hasStoredStartupPage.value = true
    }

    const hasPreset = 'themePreset' in cleanPatch && cleanPatch.themePreset !== undefined
    const hasTheme = 'theme' in cleanPatch && (cleanPatch.theme === 'dark' || cleanPatch.theme === 'light')
    if (hasPreset) {
      const preset = resolveThemePreset(cleanPatch.themePreset, cleanPatch.theme ?? settings.value.theme)
      cleanPatch.themePreset = preset.id
      cleanPatch.theme = preset.base
    } else if (hasTheme && cleanPatch.theme) {
      const currentPreset = resolveThemePreset(settings.value.themePreset, settings.value.theme)
      if (currentPreset.base !== cleanPatch.theme) {
        cleanPatch.themePreset = defaultPresetForBase(cleanPatch.theme)
      }
    }
    log('update called with patch keys=' + Object.keys(cleanPatch).join(',') + ' editorWordWrap=' + (cleanPatch as any).editorWordWrap)
    log('update: BEFORE settings.value.editorWordWrap=' + settings.value.editorWordWrap)
    settings.value = { ...settings.value, ...cleanPatch }
    log('update: AFTER settings.value.editorWordWrap=' + settings.value.editorWordWrap)
    await save()
  }

  function applyTheme() {
    const root = document.documentElement
    const activePreset = resolveThemePreset(settings.value.themePreset, settings.value.theme)
    root.setAttribute('data-theme', activePreset.base)
    root.setAttribute('data-theme-preset', activePreset.id)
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
    const found = findThemePresetById(currentId)
    if (found) {
      if (settings.value.theme !== found.base) {
        settings.value = { ...settings.value, theme: found.base }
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