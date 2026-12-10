import type * as Monaco from 'monaco-editor'
import { THEME_PRESETS, resolveThemePreset, type ThemePresetId } from '../themes/presets'

let registered = false

export function getMonacoThemeName(
  presetId?: ThemePresetId | string,
  base: 'dark' | 'light' = 'dark'
): string {
  const preset = resolveThemePreset(presetId, base)
  return `mir-${preset.id}`
}

export function ensureMirMonacoThemes(monaco: typeof Monaco): void {
  if (registered) return
  for (const preset of THEME_PRESETS) {
    monaco.editor.defineTheme(`mir-${preset.id}`, preset.themeData)
  }
  registered = true
}
