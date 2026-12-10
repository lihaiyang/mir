import type * as Monaco from 'monaco-editor'

export type BuiltinThemePresetId =
  | 'obsidian'
  | 'tokyo-night'
  | 'everforest'
  | 'catppuccin'
  | 'paper-light'
  | 'solarized-warm'

export type ThemePresetId = BuiltinThemePresetId

export interface ThemePresetPreview {
  bgPrimary: string
  bgSecondary: string
  bgSunken: string
  border: string
  accent: string
  text: string
  syntax: [string, string, string]
}

export interface ThemePreset {
  id: string
  base: 'dark' | 'light'
  nameKey?: string
  descKey?: string
  name?: string
  nameZh?: string
  description?: string
  descriptionZh?: string
  source?: 'builtin' | 'plugin'
  pluginId?: string
  preview: ThemePresetPreview
  themeData: Monaco.editor.IStandaloneThemeData
}

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'obsidian',
    base: 'dark',
    nameKey: 'settings.themes.obsidian.name',
    descKey: 'settings.themes.obsidian.desc',
    preview: {
      bgPrimary: '#101012',
      bgSecondary: '#17171a',
      bgSunken: '#0b0b0d',
      border: 'rgba(255, 255, 255, 0.12)',
      accent: '#3f6ae0',
      text: '#f9fafb',
      syntax: ['#7aaaff', '#4ade80', '#a78bfa']
    },
    themeData: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6b7280', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'a78bfa' },
        { token: 'keyword.control', foreground: 'c084fc' },
        { token: 'string', foreground: '4ade80' },
        { token: 'number', foreground: 'f59e0b' },
        { token: 'type', foreground: '67e8f9' },
        { token: 'type.identifier', foreground: '67e8f9' },
        { token: 'identifier.function', foreground: '7aaaff' },
        { token: 'function', foreground: '7aaaff' },
        { token: 'variable', foreground: 'e5e7eb' },
        { token: 'operator', foreground: '9ca3af' },
        { token: 'delimiter', foreground: '9ca3af' }
      ],
      colors: {
        'editor.background': '#0b0b0d',
        'editor.foreground': '#f3f4f6',
        'editorLineNumber.foreground': '#52555c',
        'editorLineNumber.activeForeground': '#adb2b8',
        'editor.lineHighlightBackground': '#17171a',
        'editor.selectionBackground': '#3f6ae044',
        'editor.inactiveSelectionBackground': '#3f6ae024',
        'editorCursor.foreground': '#7aaaff',
        'editorIndentGuide.background1': '#232329',
        'editorIndentGuide.activeBackground1': '#3c3d45',
        'editorWidget.background': '#17171a',
        'editorWidget.border': '#2c2c32',
        'editorGutter.background': '#0b0b0d',
        'diffEditor.insertedTextBackground': '#1f312480',
        'diffEditor.removedTextBackground': '#3c1f1b80'
      }
    }
  },
  {
    id: 'tokyo-night',
    base: 'dark',
    nameKey: 'settings.themes.tokyoNight.name',
    descKey: 'settings.themes.tokyoNight.desc',
    preview: {
      bgPrimary: '#161822',
      bgSecondary: '#1c1f2e',
      bgSunken: '#11131b',
      border: 'rgba(130, 160, 255, 0.16)',
      accent: '#5b7cfa',
      text: '#c8d3f5',
      syntax: ['#7aa2f7', '#9ece6a', '#bb9af7']
    },
    themeData: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '565f89', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'bb9af7' },
        { token: 'keyword.control', foreground: 'bb9af7' },
        { token: 'string', foreground: '9ece6a' },
        { token: 'number', foreground: 'ff9e64' },
        { token: 'type', foreground: '2ac3de' },
        { token: 'type.identifier', foreground: '2ac3de' },
        { token: 'identifier.function', foreground: '7aa2f7' },
        { token: 'function', foreground: '7aa2f7' },
        { token: 'variable', foreground: 'c0caf5' },
        { token: 'operator', foreground: '89ddff' },
        { token: 'delimiter', foreground: '89ddff' }
      ],
      colors: {
        'editor.background': '#11131b',
        'editor.foreground': '#c8d3f5',
        'editorLineNumber.foreground': '#475072',
        'editorLineNumber.activeForeground': '#8f9ec9',
        'editor.lineHighlightBackground': '#1c1f2e',
        'editor.selectionBackground': '#5b7cfa40',
        'editor.inactiveSelectionBackground': '#5b7cfa22',
        'editorCursor.foreground': '#7aa2f7',
        'editorIndentGuide.background1': '#24293d',
        'editorIndentGuide.activeBackground1': '#3b4261',
        'editorWidget.background': '#1c1f2e',
        'editorWidget.border': '#2f354d',
        'editorGutter.background': '#11131b',
        'diffEditor.insertedTextBackground': '#1c332980',
        'diffEditor.removedTextBackground': '#3d1e2880'
      }
    }
  },
  {
    id: 'everforest',
    base: 'dark',
    nameKey: 'settings.themes.everforest.name',
    descKey: 'settings.themes.everforest.desc',
    preview: {
      bgPrimary: '#232a2e',
      bgSecondary: '#293236',
      bgSunken: '#1c2225',
      border: 'rgba(180, 195, 170, 0.14)',
      accent: '#5a8a67',
      text: '#d3c6aa',
      syntax: ['#a7c080', '#7fbbb3', '#d699b6']
    },
    themeData: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '7a8478', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'e67e80' },
        { token: 'keyword.control', foreground: 'e67e80' },
        { token: 'string', foreground: 'a7c080' },
        { token: 'number', foreground: 'd699b6' },
        { token: 'type', foreground: 'dbbc7f' },
        { token: 'type.identifier', foreground: 'dbbc7f' },
        { token: 'identifier.function', foreground: '7fbbb3' },
        { token: 'function', foreground: '7fbbb3' },
        { token: 'variable', foreground: 'd3c6aa' },
        { token: 'operator', foreground: 'e69875' },
        { token: 'delimiter', foreground: '9da9a0' }
      ],
      colors: {
        'editor.background': '#1c2225',
        'editor.foreground': '#d3c6aa',
        'editorLineNumber.foreground': '#616c68',
        'editorLineNumber.activeForeground': '#a7b5a8',
        'editor.lineHighlightBackground': '#293236',
        'editor.selectionBackground': '#5a8a6744',
        'editor.inactiveSelectionBackground': '#5a8a6724',
        'editorCursor.foreground': '#a7c080',
        'editorIndentGuide.background1': '#2f3a3f',
        'editorIndentGuide.activeBackground1': '#475658',
        'editorWidget.background': '#293236',
        'editorWidget.border': '#3b474b',
        'editorGutter.background': '#1c2225',
        'diffEditor.insertedTextBackground': '#2a3c2f80',
        'diffEditor.removedTextBackground': '#44282b80'
      }
    }
  },
  {
    id: 'catppuccin',
    base: 'dark',
    nameKey: 'settings.themes.catppuccin.name',
    descKey: 'settings.themes.catppuccin.desc',
    preview: {
      bgPrimary: '#181825',
      bgSecondary: '#1e1e2e',
      bgSunken: '#11111b',
      border: 'rgba(180, 190, 254, 0.14)',
      accent: '#7c5ce6',
      text: '#cdd6f4',
      syntax: ['#b4befe', '#a6e3a1', '#f5c2e7']
    },
    themeData: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6c7086', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'cba6f7' },
        { token: 'keyword.control', foreground: 'cba6f7' },
        { token: 'string', foreground: 'a6e3a1' },
        { token: 'number', foreground: 'fab387' },
        { token: 'type', foreground: 'f9e2af' },
        { token: 'type.identifier', foreground: 'f9e2af' },
        { token: 'identifier.function', foreground: '89b4fa' },
        { token: 'function', foreground: '89b4fa' },
        { token: 'variable', foreground: 'cdd6f4' },
        { token: 'operator', foreground: '89dceb' },
        { token: 'delimiter', foreground: '9399b2' }
      ],
      colors: {
        'editor.background': '#11111b',
        'editor.foreground': '#cdd6f4',
        'editorLineNumber.foreground': '#585b70',
        'editorLineNumber.activeForeground': '#a6adc8',
        'editor.lineHighlightBackground': '#1e1e2e',
        'editor.selectionBackground': '#7c5ce644',
        'editor.inactiveSelectionBackground': '#7c5ce624',
        'editorCursor.foreground': '#b4befe',
        'editorIndentGuide.background1': '#29293d',
        'editorIndentGuide.activeBackground1': '#45475a',
        'editorWidget.background': '#1e1e2e',
        'editorWidget.border': '#313244',
        'editorGutter.background': '#11111b',
        'diffEditor.insertedTextBackground': '#1f362c80',
        'diffEditor.removedTextBackground': '#3f203080'
      }
    }
  },
  {
    id: 'paper-light',
    base: 'light',
    nameKey: 'settings.themes.paperLight.name',
    descKey: 'settings.themes.paperLight.desc',
    preview: {
      bgPrimary: '#ffffff',
      bgSecondary: '#f8f9fb',
      bgSunken: '#eceef2',
      border: 'rgba(15, 23, 42, 0.12)',
      accent: '#0b6da9',
      text: '#16181d',
      syntax: ['#0b6da9', '#1a7f37', '#6d28d9']
    },
    themeData: {
      base: 'vs',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6e7781', fontStyle: 'italic' },
        { token: 'keyword', foreground: '6d28d9' },
        { token: 'keyword.control', foreground: '6d28d9' },
        { token: 'string', foreground: '1a7f37' },
        { token: 'number', foreground: '9a6700' },
        { token: 'type', foreground: '0b6da9' },
        { token: 'type.identifier', foreground: '0b6da9' },
        { token: 'identifier.function', foreground: '095c8f' },
        { token: 'function', foreground: '095c8f' },
        { token: 'variable', foreground: '16181d' },
        { token: 'operator', foreground: '4b5563' },
        { token: 'delimiter', foreground: '5c6470' }
      ],
      colors: {
        'editor.background': '#ffffff',
        'editor.foreground': '#16181d',
        'editorLineNumber.foreground': '#94a3b8',
        'editorLineNumber.activeForeground': '#334155',
        'editor.lineHighlightBackground': '#f4f6f9',
        'editor.selectionBackground': '#0b6da928',
        'editor.inactiveSelectionBackground': '#0b6da916',
        'editorCursor.foreground': '#0b6da9',
        'editorIndentGuide.background1': '#e5e9f0',
        'editorIndentGuide.activeBackground1': '#cbd5e1',
        'editorWidget.background': '#f8f9fb',
        'editorWidget.border': '#dce1e8',
        'editorGutter.background': '#ffffff',
        'diffEditor.insertedTextBackground': '#e8f6ec99',
        'diffEditor.removedTextBackground': '#fdeceb99'
      }
    }
  },
  {
    id: 'solarized-warm',
    base: 'light',
    nameKey: 'settings.themes.solarizedWarm.name',
    descKey: 'settings.themes.solarizedWarm.desc',
    preview: {
      bgPrimary: '#faf6ef',
      bgSecondary: '#f3ede2',
      bgSunken: '#eae2d3',
      border: 'rgba(92, 68, 42, 0.14)',
      accent: '#b8562b',
      text: '#3b2f24',
      syntax: ['#b8562b', '#4d7c3f', '#2e6f8c']
    },
    themeData: {
      base: 'vs',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '8f816f', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'b8562b' },
        { token: 'keyword.control', foreground: '9a421c' },
        { token: 'string', foreground: '4d7c3f' },
        { token: 'number', foreground: 'a65e18' },
        { token: 'type', foreground: '2e6f8c' },
        { token: 'type.identifier', foreground: '2e6f8c' },
        { token: 'identifier.function', foreground: '7c4a9c' },
        { token: 'function', foreground: '7c4a9c' },
        { token: 'variable', foreground: '3b2f24' },
        { token: 'operator', foreground: '6e5d4c' },
        { token: 'delimiter', foreground: '7d6c5a' }
      ],
      colors: {
        'editor.background': '#faf6ef',
        'editor.foreground': '#3b2f24',
        'editorLineNumber.foreground': '#a69885',
        'editorLineNumber.activeForeground': '#5c4d3e',
        'editor.lineHighlightBackground': '#f3ede2',
        'editor.selectionBackground': '#b8562b26',
        'editor.inactiveSelectionBackground': '#b8562b14',
        'editorCursor.foreground': '#b8562b',
        'editorIndentGuide.background1': '#e8dfd0',
        'editorIndentGuide.activeBackground1': '#d3c5b0',
        'editorWidget.background': '#f3ede2',
        'editorWidget.border': '#ddd2c0',
        'editorGutter.background': '#faf6ef',
        'diffEditor.insertedTextBackground': '#e2f0dd99',
        'diffEditor.removedTextBackground': '#f8e3dc99'
      }
    }
  }
]

export const BUILTIN_THEME_IDS = new Set<string>(THEME_PRESETS.map((p) => p.id))

let dynamicThemeLookup: ((presetId: string) => ThemePreset | undefined) | null = null

export function setDynamicThemeLookup(fn: (presetId: string) => ThemePreset | undefined): void {
  dynamicThemeLookup = fn
}

export function defaultPresetForBase(base: 'dark' | 'light'): BuiltinThemePresetId {
  return base === 'light' ? 'paper-light' : 'obsidian'
}

export function findThemePresetById(presetId?: string): ThemePreset | undefined {
  if (!presetId) return undefined
  const builtin = THEME_PRESETS.find((p) => p.id === presetId)
  if (builtin) return builtin
  return dynamicThemeLookup?.(presetId)
}

export function resolveThemePreset(
  presetId?: string,
  fallbackBase: 'dark' | 'light' = 'dark'
): ThemePreset {
  const found = findThemePresetById(presetId)
  if (found) return found
  const fallbackId = defaultPresetForBase(fallbackBase)
  return THEME_PRESETS.find((p) => p.id === fallbackId) || THEME_PRESETS[0]
}
