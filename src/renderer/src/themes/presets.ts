import type * as Monaco from 'monaco-editor'

/** The two orthogonal axes of a theme: family (palette identity) x variant. */
export type ThemeBase = 'dark' | 'light'

/**
 * Built-in theme families. Every family ships a dark AND a light variant, so
 * the dark/light switch never forces the user to give up their chosen palette.
 */
export type ThemeFamilyId =
  | 'graphite'
  | 'mist'
  | 'slate'
  | 'indigo'
  | 'mauve'
  | 'rosewood'
  | 'sand'
  | 'bronze'
  | 'pine'
  | 'verdigris'
  | 'porcelain'
  | 'editorial-ivory'

/** Preset ids that older builds persisted in mir-state.json. */
export type LegacyThemePresetId =
  | 'obsidian'
  | 'tokyo-night'
  | 'everforest'
  | 'catppuccin'
  | 'paper-light'
  | 'solarized-warm'

export type BuiltinThemePresetId = ThemeFamilyId

/** A preset id is a family id (builtin) or a plugin-provided theme id. */
export type ThemePresetId = string

export interface ThemePresetPreview {
  bgPrimary: string
  bgSecondary: string
  bgSunken: string
  border: string
  accent: string
  text: string
  syntax: [string, string, string]
}

/** Everything one variant of a family can render into. */
export interface ThemePalette {
  preview: ThemePresetPreview
  themeData: Monaco.editor.IStandaloneThemeData
}

export interface ThemeFamily {
  id: ThemeFamilyId
  /** Localised family name, e.g. 石墨 / Graphite. */
  nameKey: string
  /** The same family name in the other language, shown next to it on the card. */
  altKey: string
  descKey: string
  variants: Record<ThemeBase, ThemePalette>
}

/**
 * The resolved view of one (family|plugin, variant) pair. `id` doubles as the
 * value of `data-theme-preset`, and `base` as the value of `data-theme`.
 */
export interface ThemePreset {
  id: string
  base: ThemeBase
  /** Set for builtin presets — lets the UI group the two variants. */
  familyId?: ThemeFamilyId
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

/** Colours a variant contributes to the Monaco theme + settings preview. */
interface ThemeVariantSpec {
  bgPrimary: string
  bgSecondary: string
  bgSunken: string
  bgHover: string
  border: string
  textPrimary: string
  textSecondary: string
  textFaint: string
  /** `--accent`: the fill colour, always usable under white text. */
  accent: string
  /** `--accent-strong` / `--text-accent`: readable as text on the canvas. */
  accentText: string
  success: string
  warning: string
  danger: string
  violet: string
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16)
  ]
}

/** Linear sRGB mix; `t = 0` returns `a`, `t = 1` returns `b`. Hex in, hex out. */
function mixHex(a: string, b: string, t: number): string {
  const ra = hexToRgb(a)
  const rb = hexToRgb(b)
  const out = ra.map((c, i) => Math.round(c + (rb[i] - c) * t))
  return '#' + out.map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0')).join('')
}

function withAlpha(hex: string, alpha: string): string {
  return hex.replace('#', '#') + alpha
}

function buildMonacoThemeData(
  base: ThemeBase,
  s: ThemeVariantSpec
): Monaco.editor.IStandaloneThemeData {
  const isLight = base === 'light'
  const raw = (hex: string): string => hex.replace('#', '')
  return {
    base: isLight ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: raw(s.textFaint), fontStyle: 'italic' },
      { token: 'keyword', foreground: raw(s.violet) },
      { token: 'keyword.control', foreground: raw(s.accentText) },
      { token: 'string', foreground: raw(s.success) },
      { token: 'number', foreground: raw(s.warning) },
      { token: 'type', foreground: raw(s.accentText) },
      { token: 'type.identifier', foreground: raw(s.accentText) },
      { token: 'identifier.function', foreground: raw(s.accentText) },
      { token: 'function', foreground: raw(s.accentText) },
      { token: 'variable', foreground: raw(s.textPrimary) },
      { token: 'operator', foreground: raw(s.textSecondary) },
      { token: 'delimiter', foreground: raw(s.textSecondary) }
    ],
    colors: {
      'editor.background': s.bgSunken,
      'editor.foreground': s.textPrimary,
      'editorLineNumber.foreground': s.textFaint,
      'editorLineNumber.activeForeground': s.textSecondary,
      'editor.lineHighlightBackground': s.bgSecondary,
      'editor.selectionBackground': withAlpha(s.accent, '44'),
      'editor.inactiveSelectionBackground': withAlpha(s.accent, '24'),
      'editorCursor.foreground': s.accentText,
      'editorIndentGuide.background1': s.bgHover,
      'editorIndentGuide.activeBackground1': mixHex(s.bgHover, s.textPrimary, isLight ? 0.32 : 0.26),
      'editorWidget.background': s.bgSecondary,
      'editorWidget.border': mixHex(s.bgSecondary, s.textPrimary, isLight ? 0.16 : 0.14),
      'editorGutter.background': s.bgSunken,
      'diffEditor.insertedTextBackground': `${mixHex(s.bgSunken, s.success, isLight ? 0.22 : 0.2)}80`,
      'diffEditor.removedTextBackground': `${mixHex(s.bgSunken, s.danger, isLight ? 0.22 : 0.2)}80`
    }
  }
}

/** Turns a compact colour spec into the preview + Monaco payload for one variant. */
function variant(base: ThemeBase, s: ThemeVariantSpec): ThemePalette {
  return {
    preview: {
      bgPrimary: s.bgPrimary,
      bgSecondary: s.bgSecondary,
      bgSunken: s.bgSunken,
      border: s.border,
      accent: s.accent,
      text: s.textPrimary,
      syntax: [s.accentText, s.success, s.violet]
    },
    themeData: buildMonacoThemeData(base, s)
  }
}

/**
 * 11 families x {dark, light}. Colours come from the design hand-off; the full
 * 34-token palette per variant lives in `assets/themes.css`.
 */
export const THEME_FAMILIES: ThemeFamily[] = [
  {
    id: 'graphite',
    nameKey: 'settings.themes.graphite.name',
    altKey: 'settings.themes.graphite.alt',
    descKey: 'settings.themes.graphite.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#1e2023',
        bgSecondary: '#25272b',
        bgSunken: '#1b1c1f',
        bgHover: '#383b41',
        border: 'rgba(249, 250, 250, 0.1)',
        textPrimary: '#d8d9db',
        textSecondary: '#a4a6ac',
        textFaint: '#858991',
        accent: '#5c69cb',
        accentText: '#a7b0f0',
        success: '#30b580',
        warning: '#ba8d31',
        danger: '#dc6e61',
        violet: '#b17fdd',
      }),
      light: variant('light', {
        bgPrimary: '#f5f5f7',
        bgSecondary: '#f8f8f9',
        bgSunken: '#e9eaed',
        bgHover: '#ebecef',
        border: 'rgba(35, 38, 47, 0.11)',
        textPrimary: '#36383c',
        textSecondary: '#5c6068',
        textFaint: '#727784',
        accent: '#5c69cb',
        accentText: '#283ac2',
        success: '#1f7552',
        warning: '#826222',
        danger: '#c23a2b',
        violet: '#8b40cc',
      }),
    }
  },
  {
    id: 'mist',
    nameKey: 'settings.themes.mist.name',
    altKey: 'settings.themes.mist.alt',
    descKey: 'settings.themes.mist.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#1d2329',
        bgSecondary: '#242a31',
        bgSunken: '#1a1f24',
        bgHover: '#343e49',
        border: 'rgba(249, 250, 251, 0.1)',
        textPrimary: '#dadde0',
        textSecondary: '#a2aab2',
        textFaint: '#818d9b',
        accent: '#2f76b0',
        accentText: '#84bdeb',
        success: '#2eb881',
        warning: '#be8f30',
        danger: '#df7063',
        violet: '#b481e0',
      }),
      light: variant('light', {
        bgPrimary: '#f4f6f8',
        bgSecondary: '#f8f9fa',
        bgSunken: '#e7ecf0',
        bgHover: '#e9eef2',
        border: 'rgba(27, 41, 54, 0.11)',
        textPrimary: '#323940',
        textSecondary: '#54626f',
        textFaint: '#667a8e',
        accent: '#2f76b0',
        accentText: '#155080',
        success: '#1d7552',
        warning: '#836221',
        danger: '#c43828',
        violet: '#8c3fcf',
      }),
    }
  },
  {
    id: 'slate',
    nameKey: 'settings.themes.slate.name',
    altKey: 'settings.themes.slate.alt',
    descKey: 'settings.themes.slate.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#1c1e24',
        bgSecondary: '#23252c',
        bgSunken: '#191b1f',
        bgHover: '#353843',
        border: 'rgba(249, 250, 251, 0.1)',
        textPrimary: '#d6d7db',
        textSecondary: '#9fa3ac',
        textFaint: '#818794',
        accent: '#4b72ae',
        accentText: '#94b4e3',
        success: '#37ae7f',
        warning: '#b68c39',
        danger: '#d66f63',
        violet: '#ae7fd7',
      }),
      light: variant('light', {
        bgPrimary: '#f4f5f6',
        bgSecondary: '#f7f8f9',
        bgSunken: '#e8e9ed',
        bgHover: '#eaebef',
        border: 'rgba(33, 38, 49, 0.11)',
        textPrimary: '#35383d',
        textSecondary: '#5a606b',
        textFaint: '#6f7787',
        accent: '#4b72ae',
        accentText: '#274c84',
        success: '#257454',
        warning: '#7f6228',
        danger: '#bc4032',
        violet: '#8945c4',
      }),
    }
  },
  {
    id: 'indigo',
    nameKey: 'settings.themes.indigo.name',
    altKey: 'settings.themes.indigo.alt',
    descKey: 'settings.themes.indigo.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#201d27',
        bgSecondary: '#272330',
        bgSunken: '#1c1922',
        bgHover: '#393447',
        border: 'rgba(249, 249, 251, 0.1)',
        textPrimary: '#d8d7dc',
        textSecondary: '#a39faf',
        textFaint: '#888199',
        accent: '#8459cf',
        accentText: '#c0a5f0',
        success: '#30b580',
        warning: '#b98c31',
        danger: '#dc6b5f',
        violet: '#b07ddd',
      }),
      light: variant('light', {
        bgPrimary: '#f5f4f7',
        bgSecondary: '#f8f7f9',
        bgSunken: '#e9e8ee',
        bgHover: '#ebeaf0',
        border: 'rgba(36, 31, 51, 0.11)',
        textPrimary: '#393641',
        textSecondary: '#625c72',
        textFaint: '#7a7391',
        accent: '#8459cf',
        accentText: '#5d23c0',
        success: '#1f7452',
        warning: '#816122',
        danger: '#c23a2a',
        violet: '#8b40cc',
      }),
    }
  },
  {
    id: 'mauve',
    nameKey: 'settings.themes.mauve.name',
    altKey: 'settings.themes.mauve.alt',
    descKey: 'settings.themes.mauve.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#241e25',
        bgSecondary: '#2c252d',
        bgSunken: '#1f1b20',
        bgHover: '#413743',
        border: 'rgba(250, 249, 251, 0.1)',
        textPrimary: '#dbd8dc',
        textSecondary: '#aba3ad',
        textFaint: '#928594',
        accent: '#9b56ac',
        accentText: '#d5a3e2',
        success: '#39ac7e',
        warning: '#b78e3d',
        danger: '#d47368',
        violet: '#ae82d5',
      }),
      light: variant('light', {
        bgPrimary: '#f7f5f7',
        bgSecondary: '#f9f8f9',
        bgSunken: '#ede9ed',
        bgHover: '#efebf0',
        border: 'rgba(46, 33, 48, 0.11)',
        textPrimary: '#3c363e',
        textSecondary: '#695c6b',
        textFaint: '#847188',
        accent: '#9b56ac',
        accentText: '#732f85',
        success: '#277455',
        warning: '#7f632a',
        danger: '#bb4235',
        violet: '#8847c2',
      }),
    }
  },
  {
    id: 'rosewood',
    nameKey: 'settings.themes.rosewood.name',
    altKey: 'settings.themes.rosewood.alt',
    descKey: 'settings.themes.rosewood.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#251f20',
        bgSecondary: '#2d2627',
        bgSunken: '#211c1c',
        bgHover: '#433839',
        border: 'rgba(251, 249, 249, 0.1)',
        textPrimary: '#ddd9da',
        textSecondary: '#ada4a5',
        textFaint: '#948688',
        accent: '#b34e81',
        accentText: '#e6a0c3',
        success: '#37ae7f',
        warning: '#b88e3a',
        danger: '#d77267',
        violet: '#af82d7',
      }),
      light: variant('light', {
        bgPrimary: '#f7f5f5',
        bgSecondary: '#f9f8f8',
        bgSunken: '#eee8e9',
        bgHover: '#f0eaeb',
        border: 'rgba(49, 32, 35, 0.11)',
        textPrimary: '#3f3637',
        textSecondary: '#6e5b5e',
        textFaint: '#8b7175',
        accent: '#b34e81',
        accentText: '#872858',
        success: '#257454',
        warning: '#806328',
        danger: '#bd4032',
        violet: '#8945c4',
      }),
    }
  },
  {
    id: 'sand',
    nameKey: 'settings.themes.sand.name',
    altKey: 'settings.themes.sand.alt',
    descKey: 'settings.themes.sand.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#272420',
        bgSecondary: '#2f2c27',
        bgSunken: '#23201d',
        bgHover: '#464039',
        border: 'rgba(251, 250, 249, 0.1)',
        textPrimary: '#e0dfdd',
        textSecondary: '#b2aea9',
        textFaint: '#968f86',
        accent: '#ac5b39',
        accentText: '#eaad92',
        success: '#32b380',
        warning: '#bf9136',
        danger: '#dc756a',
        violet: '#b485dd',
      }),
      light: variant('light', {
        bgPrimary: '#f8f6f3',
        bgSecondary: '#faf9f7',
        bgSunken: '#f0ece6',
        bgHover: '#f2eee8',
        border: 'rgba(55, 44, 26, 0.11)',
        textPrimary: '#3d382f',
        textSecondary: '#6a5f4d',
        textFaint: '#86765d',
        accent: '#ac5b39',
        accentText: '#7e391c',
        success: '#217554',
        warning: '#816325',
        danger: '#c23c2d',
        violet: '#8b43ca',
      }),
    }
  },
  {
    id: 'bronze',
    nameKey: 'settings.themes.bronze.name',
    altKey: 'settings.themes.bronze.alt',
    descKey: 'settings.themes.bronze.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#25231d',
        bgSecondary: '#2d2b24',
        bgSunken: '#201f1a',
        bgHover: '#444135',
        border: 'rgba(251, 250, 249, 0.1)',
        textPrimary: '#deddda',
        textSecondary: '#b1aea5',
        textFaint: '#949082',
        accent: '#667843',
        accentText: '#a3c561',
        success: '#35b17f',
        warning: '#bc9038',
        danger: '#d97469',
        violet: '#b284da',
      }),
      light: variant('light', {
        bgPrimary: '#f7f6f3',
        bgSecondary: '#f9f9f7',
        bgSunken: '#efece6',
        bgHover: '#f1eee8',
        border: 'rgba(53, 47, 29, 0.11)',
        textPrimary: '#3b3830',
        textSecondary: '#66604f',
        textFaint: '#80775f',
        accent: '#667843',
        accentText: '#425322',
        success: '#237554',
        warning: '#816326',
        danger: '#c03e30',
        violet: '#8a44c7',
      }),
    }
  },
  {
    id: 'pine',
    nameKey: 'settings.themes.pine.name',
    altKey: 'settings.themes.pine.alt',
    descKey: 'settings.themes.pine.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#1e2522',
        bgSecondary: '#252d29',
        bgSunken: '#1b211e',
        bgHover: '#37443e',
        border: 'rgba(249, 251, 250, 0.1)',
        textPrimary: '#dbdfdd',
        textSecondary: '#a6b1ac',
        textFaint: '#84948c',
        accent: '#4b7d43',
        accentText: '#7bcc6e',
        success: '#39ac7e',
        warning: '#bb913e',
        danger: '#d6776c',
        violet: '#b186d7',
      }),
      light: variant('light', {
        bgPrimary: '#f5f7f6',
        bgSecondary: '#f8f9f8',
        bgSunken: '#e9edeb',
        bgHover: '#ebefed',
        border: 'rgba(34, 48, 41, 0.11)',
        textPrimary: '#343a37',
        textSecondary: '#56645d',
        textFaint: '#697c73',
        accent: '#4b7d43',
        accentText: '#295722',
        success: '#277556',
        warning: '#80632b',
        danger: '#bc4335',
        violet: '#8948c2',
      }),
    }
  },
  {
    id: 'verdigris',
    nameKey: 'settings.themes.verdigris.name',
    altKey: 'settings.themes.verdigris.alt',
    descKey: 'settings.themes.verdigris.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#1e2426',
        bgSecondary: '#242d2e',
        bgSunken: '#1a2021',
        bgHover: '#364345',
        border: 'rgba(249, 251, 251, 0.1)',
        textPrimary: '#dadede',
        textSecondary: '#a6b0b1',
        textFaint: '#829395',
        accent: '#387b82',
        accentText: '#5ec8d4',
        success: '#39ac7e',
        warning: '#ba913e',
        danger: '#d6776c',
        violet: '#b085d6',
      }),
      light: variant('light', {
        bgPrimary: '#f4f6f7',
        bgSecondary: '#f8f9f9',
        bgSunken: '#e8eded',
        bgHover: '#eaefef',
        border: 'rgba(33, 47, 49, 0.11)',
        textPrimary: '#33393b',
        textSecondary: '#556365',
        textFaint: '#687b7e',
        accent: '#387b82',
        accentText: '#1b555b',
        success: '#277455',
        warning: '#7f632a',
        danger: '#bb4235',
        violet: '#8847c2',
      }),
    }
  },
  {
    id: 'porcelain',
    nameKey: 'settings.themes.porcelain.name',
    altKey: 'settings.themes.porcelain.alt',
    descKey: 'settings.themes.porcelain.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#17191d',
        bgSecondary: '#1d2025',
        bgSunken: '#131518',
        bgHover: '#2f333a',
        border: 'rgba(244, 246, 249, 0.07)',
        textPrimary: '#d2d5da',
        textSecondary: '#9aa0a9',
        textFaint: '#848a93',
        accent: '#4a55d0',
        accentText: '#a3adf4',
        success: '#4fbb8b',
        warning: '#c9a04a',
        danger: '#e68276',
        violet: '#bb92e8',
      }),
      light: variant('light', {
        bgPrimary: '#ffffff',
        bgSecondary: '#f7f7f8',
        bgSunken: '#ffffff',
        bgHover: '#f0f0f2',
        border: 'rgba(16, 18, 22, 0.07)',
        textPrimary: '#22252b',
        textSecondary: '#4e525a',
        textFaint: '#6b7079',
        accent: '#4a55d0',
        accentText: '#2f3fc8',
        success: '#176b49',
        warning: '#77580f',
        danger: '#b4342a',
        violet: '#7a3cbf',
      }),
    }
  },
  {
    id: 'editorial-ivory',
    nameKey: 'settings.themes.editorialIvory.name',
    altKey: 'settings.themes.editorialIvory.alt',
    descKey: 'settings.themes.editorialIvory.desc',
    variants: {
      dark: variant('dark', {
        bgPrimary: '#181715',
        bgSecondary: '#1f1d1a',
        bgSunken: '#141311',
        bgHover: '#2c2924',
        border: 'rgba(237, 234, 228, 0.09)',
        textPrimary: '#edeae4',
        textSecondary: '#b2aca2',
        textFaint: '#8f897f',
        accent: '#14b8a6',
        accentText: '#2dd4bf',
        success: '#4ade80',
        warning: '#eab308',
        danger: '#f87171',
        violet: '#c084fc',
      }),
      light: variant('light', {
        bgPrimary: '#faf9f6',
        bgSecondary: '#f2f0eb',
        bgSunken: '#ffffff',
        bgHover: '#f0efec',
        border: 'rgba(28, 25, 23, 0.09)',
        textPrimary: '#1c1917',
        textSecondary: '#57534e',
        textFaint: '#78716c',
        accent: '#0f766e',
        accentText: '#0d5c56',
        success: '#15803d',
        warning: '#a16207',
        danger: '#b91c1c',
        violet: '#7e22ce',
      }),
    }
  },
]

/** Family used when nothing (or something unknown) is stored. */
export const DEFAULT_THEME_FAMILY: ThemeFamilyId = 'graphite'

/**
 * One-way migration for ids that builds <= 0.3.x persisted in mir-state.json.
 * Each legacy preset had a single variant, so it maps to family + fixed base.
 */
export const LEGACY_THEME_PRESET_MAP: Record<
  LegacyThemePresetId,
  { preset: ThemeFamilyId; base: ThemeBase }
> = {
  obsidian: { preset: 'graphite', base: 'dark' },
  'tokyo-night': { preset: 'indigo', base: 'dark' },
  everforest: { preset: 'pine', base: 'dark' },
  catppuccin: { preset: 'mauve', base: 'dark' },
  'paper-light': { preset: 'graphite', base: 'light' },
  'solarized-warm': { preset: 'sand', base: 'light' }
}

/**
 * Ids a plugin must not claim: the 11 families plus the 6 legacy ids (which
 * still resolve, so letting a plugin shadow them would hijack old state).
 */
export const BUILTIN_THEME_IDS = new Set<string>([
  ...THEME_FAMILIES.map((f) => f.id),
  ...Object.keys(LEGACY_THEME_PRESET_MAP)
])

let dynamicThemeLookup: ((presetId: string) => ThemePreset | undefined) | null = null

export function setDynamicThemeLookup(fn: (presetId: string) => ThemePreset | undefined): void {
  dynamicThemeLookup = fn
}

/** Runtime guard: anything that is not exactly 'light' is treated as dark. */
export function normalizeThemeBase(raw: unknown): ThemeBase {
  return raw === 'light' ? 'light' : 'dark'
}

export function isThemeFamilyId(id?: string): id is ThemeFamilyId {
  return !!id && THEME_FAMILIES.some((f) => f.id === id)
}

export function findThemeFamily(id?: string): ThemeFamily | undefined {
  if (!id) return undefined
  return THEME_FAMILIES.find((f) => f.id === id)
}

/** Resolves a legacy preset id to its family + fixed variant. */
export function migrateLegacyThemePreset(
  id?: string
): { preset: ThemeFamilyId; base: ThemeBase } | undefined {
  if (!id) return undefined
  return (LEGACY_THEME_PRESET_MAP as Record<string, { preset: ThemeFamilyId; base: ThemeBase }>)[id]
}

/** Both variants of every family ship, so the fallback family is base-agnostic. */
export function defaultPresetForBase(_base: ThemeBase): BuiltinThemePresetId {
  return DEFAULT_THEME_FAMILY
}

/**
 * Resolved (family, variant) pair for the DOM/Monaco layer.
 *
 * `base` can come from persisted state, so it is normalised here as well: an
 * unknown value must never turn into `family.variants[undefined]` (that threw
 * during startup and aborted every store load in onMounted).
 */
export function familyPreset(family: ThemeFamily, base: ThemeBase): ThemePreset {
  const variant = normalizeThemeBase(base)
  const palette = family.variants[variant]
  return {
    id: family.id,
    base: variant,
    familyId: family.id,
    nameKey: family.nameKey,
    descKey: family.descKey,
    preview: palette.preview,
    themeData: palette.themeData
  }
}

/** All 22 builtin variants (used to pre-define Monaco themes). */
export function listBuiltinThemePresets(): ThemePreset[] {
  const out: ThemePreset[] = []
  for (const family of THEME_FAMILIES) {
    out.push(familyPreset(family, 'dark'))
    out.push(familyPreset(family, 'light'))
  }
  return out
}

/** Palette used as the base for plugin themes that ship no Monaco data. */
export function defaultThemePalette(base: ThemeBase): ThemePalette {
  const family = findThemeFamily(DEFAULT_THEME_FAMILY) ?? THEME_FAMILIES[0]
  return family.variants[normalizeThemeBase(base)]
}

/** Plugin-provided preset (registered at runtime through the registry). */
export function findPluginTheme(presetId?: string): ThemePreset | undefined {
  if (!presetId) return undefined
  return dynamicThemeLookup?.(presetId)
}

/**
 * The single entry point for "what should the DOM look like".
 *
 * Handles three id kinds in one place so a stale `themePreset` can never leave
 * the <html> element without a matching CSS block:
 *  - builtin family id  -> variant chosen by `fallbackBase` (the theme toggle)
 *  - legacy preset id   -> migrated family, variant pinned by the legacy preset
 *  - plugin theme id    -> the plugin preset, its own base wins
 * Anything unknown falls back to the default family for the requested base.
 */
export function resolveThemePreset(
  presetId?: string,
  fallbackBase: ThemeBase = 'dark'
): ThemePreset {
  const legacy = migrateLegacyThemePreset(presetId)
  const effectiveId = legacy?.preset ?? presetId
  const effectiveBase = normalizeThemeBase(legacy?.base ?? fallbackBase)

  const family = findThemeFamily(effectiveId)
  if (family) return familyPreset(family, effectiveBase)

  const plugin = findPluginTheme(effectiveId)
  if (plugin) return plugin

  const fallback = findThemeFamily(DEFAULT_THEME_FAMILY) ?? THEME_FAMILIES[0]
  return familyPreset(fallback, normalizeThemeBase(fallbackBase))
}
