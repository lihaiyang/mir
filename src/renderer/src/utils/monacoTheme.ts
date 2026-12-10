import type * as Monaco from 'monaco-editor'
import { resolveThemePreset, type ThemePreset } from '../themes/presets'
import { allThemePresets } from '../themes/registry'
import { useSettingsStore } from '../stores/settings'

let monacoRef: typeof Monaco | null = null
const definedThemeIds = new Set<string>()

export function getMonacoThemeName(
  presetId?: string,
  base: 'dark' | 'light' = 'dark'
): string {
  const preset = resolveThemePreset(presetId, base)
  return `mir-${preset.id}`
}

export function ensureMirMonacoThemes(monaco: typeof Monaco): void {
  monacoRef = monaco
  for (const preset of allThemePresets.value) {
    if (definedThemeIds.has(preset.id)) continue
    monaco.editor.defineTheme(`mir-${preset.id}`, preset.themeData)
    definedThemeIds.add(preset.id)
  }
}

export function syncMonacoTheme(preset: ThemePreset): void {
  if (!monacoRef) return
  const themeName = `mir-${preset.id}`
  monacoRef.editor.defineTheme(themeName, preset.themeData)
  definedThemeIds.add(preset.id)
  try {
    const settingsStore = useSettingsStore()
    if (settingsStore.settings.themePreset === preset.id) {
      monacoRef.editor.setTheme(themeName)
    }
  } catch {
    // Store may not be active yet
  }
}
