import { computed, reactive } from 'vue'
import type * as Monaco from 'monaco-editor'
import type { LoadedPluginTheme } from '@shared/plugins'
import {
  BUILTIN_THEME_IDS,
  THEME_FAMILIES,
  defaultPresetForBase,
  defaultThemePalette,
  listBuiltinThemePresets,
  setDynamicThemeLookup,
  type ThemeFamily,
  type ThemePreset
} from './presets'
import { syncMonacoTheme } from '../utils/monacoTheme'
import { useSettingsStore } from '../stores/settings'

const SAFE_CSS_VAR_NAME = /^--[a-z0-9-]+$/i
const UNSAFE_CSS_VAR_VALUE = /[;{}]|<\/style/i
const SAFE_THEME_ID = /^[a-z0-9][a-z0-9-_]*$/i

export const pluginThemes = reactive(new Map<string, ThemePreset>())

setDynamicThemeLookup((id) => pluginThemes.get(id))

/** 10 builtin families — one settings card each, both variants included. */
export const builtinThemeFamilies = computed<ThemeFamily[]>(() => THEME_FAMILIES)

/**
 * Every builtin *variant* (10 families x 2) plus plugin themes. Used to
 * pre-define Monaco themes, which need a distinct id per dark/light variant.
 */
export const allThemePresets = computed<ThemePreset[]>(() => [
  ...listBuiltinThemePresets().map((p) => ({ ...p, source: 'builtin' as const })),
  ...Array.from(pluginThemes.values())
])

function buildFallbackMonacoThemeData(theme: LoadedPluginTheme): Monaco.editor.IStandaloneThemeData {
  const isLight = theme.base === 'light'
  const fallbackBuiltin = defaultThemePalette(theme.base)
  const bg = theme.cssVars['--bg-sunken'] || theme.preview.bgSunken || (isLight ? '#ffffff' : '#111114')
  const fg = theme.cssVars['--text-primary'] || theme.preview.text || (isLight ? '#16181d' : '#f3f4f6')
  const lineBg = theme.cssVars['--bg-secondary'] || theme.preview.bgSecondary
  const cursor = theme.cssVars['--accent-strong'] || theme.preview.accent
  return {
    base: isLight ? 'vs' : 'vs-dark',
    inherit: true,
    rules: fallbackBuiltin.themeData.rules,
    colors: {
      ...fallbackBuiltin.themeData.colors,
      'editor.background': bg,
      'editor.foreground': fg,
      'editor.lineHighlightBackground': lineBg,
      'editorCursor.foreground': cursor,
      'editorGutter.background': bg
    }
  }
}

function buildThemeCss(themeId: string, cssVars: Record<string, string>): string {
  const declarations: string[] = []
  for (const [key, val] of Object.entries(cssVars)) {
    if (!SAFE_CSS_VAR_NAME.test(key)) continue
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (!trimmed || UNSAFE_CSS_VAR_VALUE.test(trimmed)) continue
    declarations.push(`  ${key}: ${trimmed};`)
  }
  // Builtin blocks are keyed on BOTH data-theme-preset and data-theme, so the
  // plugin block must carry the same specificity (and it is injected later, so
  // it wins). A plugin theme only ships one mode, hence the shared declaration
  // list is duplicated for dark and light: switching the mode keeps the plugin
  // palette instead of half-falling back to a builtin variant.
  return (
    `[data-theme-preset='${themeId}'][data-theme='dark'],\n` +
    `[data-theme-preset='${themeId}'][data-theme='light'] {\n${declarations.join('\n')}\n}`
  )
}

function upsertThemeStyleElement(pluginId: string, themeId: string, cssText: string): void {
  const existing = document.querySelector<HTMLStyleElement>(`style[data-mir-theme-id="${themeId}"]`)
  if (existing) {
    existing.setAttribute('data-mir-theme-plugin', pluginId)
    existing.textContent = cssText
    return
  }
  const style = document.createElement('style')
  style.setAttribute('data-mir-theme-id', themeId)
  style.setAttribute('data-mir-theme-plugin', pluginId)
  style.textContent = cssText
  document.head.appendChild(style)
}

export function registerPluginThemes(pluginId: string, themes: LoadedPluginTheme[]): void {
  if (!Array.isArray(themes) || themes.length === 0) return

  for (const theme of themes) {
    if (!theme || typeof theme.id !== 'string' || !SAFE_THEME_ID.test(theme.id)) {
      console.warn(`[themes] Skipping invalid theme id from plugin "${pluginId}":`, theme?.id)
      continue
    }
    if (BUILTIN_THEME_IDS.has(theme.id)) {
      console.warn(`[themes] Plugin "${pluginId}" tried to override builtin theme "${theme.id}"; skipped.`)
      continue
    }

    const cssText = buildThemeCss(theme.id, theme.cssVars ?? {})
    upsertThemeStyleElement(pluginId, theme.id, cssText)

    const themeData: Monaco.editor.IStandaloneThemeData = theme.monaco
      ? {
          base: theme.monaco.base,
          inherit: theme.monaco.inherit,
          rules: theme.monaco.rules,
          colors: theme.monaco.colors
        }
      : buildFallbackMonacoThemeData(theme)

    const preset: ThemePreset = {
      id: theme.id,
      base: theme.base === 'light' ? 'light' : 'dark',
      name: theme.name,
      ...(theme.nameZh ? { nameZh: theme.nameZh } : {}),
      ...(theme.description ? { description: theme.description } : {}),
      ...(theme.descriptionZh ? { descriptionZh: theme.descriptionZh } : {}),
      source: 'plugin',
      pluginId,
      preview: {
        bgPrimary: theme.preview.bgPrimary,
        bgSecondary: theme.preview.bgSecondary,
        bgSunken: theme.preview.bgSunken,
        border: theme.preview.border,
        accent: theme.preview.accent,
        text: theme.preview.text,
        syntax: theme.preview.syntax
      },
      themeData
    }

    pluginThemes.set(theme.id, preset)
    syncMonacoTheme(preset)
  }
}

export function unregisterPluginThemes(pluginId: string): void {
  const removedPresets: ThemePreset[] = []
  for (const [id, preset] of Array.from(pluginThemes.entries())) {
    if (preset.pluginId === pluginId) {
      removedPresets.push(preset)
      pluginThemes.delete(id)
    }
  }

  document
    .querySelectorAll(`style[data-mir-theme-plugin="${CSS.escape(pluginId)}"]`)
    .forEach((el) => el.remove())

  if (removedPresets.length === 0) return

  try {
    const settingsStore = useSettingsStore()
    const currentId = settingsStore.settings.themePreset
    const removedCurrent = removedPresets.find((p) => p.id === currentId)
    if (removedCurrent) {
      const fallbackId = defaultPresetForBase(removedCurrent.base)
      void settingsStore.update({
        themePreset: fallbackId,
        theme: removedCurrent.base
      })
    }
  } catch {
    // Store may not be active in unit contexts
  }
}

export function getPluginThemesByPluginId(pluginId: string): ThemePreset[] {
  return Array.from(pluginThemes.values()).filter((p) => p.pluginId === pluginId)
}
