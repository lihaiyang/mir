import type * as Monaco from 'monaco-editor'
import { resolveThemePreset, type ThemeBase, type ThemePreset } from '../themes/presets'
import { allThemePresets } from '../themes/registry'
import { useSettingsStore } from '../stores/settings'

let monacoRef: typeof Monaco | null = null
const definedThemeIds = new Set<string>()

/**
 * Monaco needs one theme per (family, variant) pair: a family ships both a dark
 * and a light theme, and Monaco resolves colours from the theme it was given,
 * not from CSS. So the base is part of the id here even though the DOM only
 * needs `data-theme-preset` + `data-theme`.
 */
function monacoThemeName(preset: ThemePreset): string {
  return `mir-${preset.id}-${preset.base}`
}

export function getMonacoThemeName(
  presetId?: string,
  base: ThemeBase = 'dark'
): string {
  const preset = resolveThemePreset(presetId, base)
  return monacoThemeName(preset)
}

export function ensureMirMonacoThemes(monaco: typeof Monaco): void {
  monacoRef = monaco
  for (const preset of allThemePresets.value) {
    const name = monacoThemeName(preset)
    if (definedThemeIds.has(name)) continue
    monaco.editor.defineTheme(name, preset.themeData)
    definedThemeIds.add(name)
  }
}

export function syncMonacoTheme(preset: ThemePreset): void {
  if (!monacoRef) return
  const themeName = monacoThemeName(preset)
  monacoRef.editor.defineTheme(themeName, preset.themeData)
  definedThemeIds.add(themeName)
  try {
    const settingsStore = useSettingsStore()
    if (settingsStore.settings.themePreset === preset.id) {
      monacoRef.editor.setTheme(themeName)
    }
  } catch {
    // Store may not be active yet
  }
}
