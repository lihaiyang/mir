/**
 * 内置市场主题包数据模块（纯 TS，随主进程打包进 out/main，不依赖 extraResources，热更新开箱即用）。
 *
 * 每个内置主题包均遵循与第三方主题插件完全一致的目录结构：
 *   plugin.json + theme.json
 * 通过 `materializeBuiltinThemeToTempDir(pluginId)` 写出临时目录后，
 * 直接复用 `installPluginFromDir()` 装入 `<userData>/plugins/<id>`，
 * 享受一致的启用/禁用/卸载/历史版本管理流程。
 */
import { app } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  LoadedPluginThemeMonaco,
  PluginManifest,
  PluginMarketEntry,
  PluginThemePreview
} from '../shared/plugins'

export interface BuiltinMarketThemePackage {
  pluginId: string
  version: string
  author: string
  themeId: string
  name: string
  nameZh: string
  description: string
  descriptionZh: string
  base: 'dark' | 'light'
  tags: string[]
  preview: PluginThemePreview
  cssVars: Record<string, string>
  monaco: LoadedPluginThemeMonaco
}

const BUILTIN_MARKET_THEMES: BuiltinMarketThemePackage[] = [
  /* ------------------------------------------------------------------------ */
  /* 1. Dracula / 德古拉暗夜                                                   */
  /* ------------------------------------------------------------------------ */
  {
    pluginId: 'com.mir.theme.dracula',
    version: '1.0.0',
    author: 'MIR Official',
    themeId: 'dracula',
    name: 'Dracula',
    nameZh: '德古拉暗夜',
    description: 'High-contrast gothic dark palette with vivid violet & cyan accents',
    descriptionZh: '经典高对比暗夜紫青配色，语法层次鲜明',
    base: 'dark',
    tags: ['theme', 'dark', 'high-contrast', 'dracula'],
    preview: {
      base: 'dark',
      bgPrimary: '#282a36',
      bgSecondary: '#21222c',
      bgSunken: '#191a21',
      border: 'rgba(189, 147, 249, 0.18)',
      accent: '#9d72ff',
      text: '#f8f8f2',
      syntax: ['#bd93f9', '#50fa7b', '#ff79c6']
    },
    cssVars: {
      '--bg-primary': '#282a36',
      '--bg-secondary': '#21222c',
      '--bg-tertiary': '#303344',
      '--bg-elevated': '#343746',
      '--bg-hover': '#3c3f52',
      '--bg-active': 'rgba(157, 114, 255, 0.22)',
      '--bg-selected': 'rgba(157, 114, 255, 0.14)',
      '--bg-sunken': '#191a21',

      '--border-color': 'rgba(248, 248, 242, 0.11)',
      '--border-subtle': 'rgba(248, 248, 242, 0.07)',
      '--border-strong': 'rgba(189, 147, 249, 0.28)',
      '--border-hairline': 'rgba(248, 248, 242, 0.09)',

      '--text-primary': '#f8f8f2',
      '--text-secondary': '#c5c8e0',
      '--text-faint': '#7f87ad',
      '--text-accent': '#bd93f9',
      '--text-on-accent': '#ffffff',
      '--text-danger': '#ff5555',
      '--text-success': '#50fa7b',
      '--text-warning': '#f1fa8c',
      '--text-violet': '#ff79c6',

      '--accent': '#7e56d9',
      '--accent-strong': '#bd93f9',
      '--accent-soft': 'rgba(189, 147, 249, 0.18)',
      '--accent-ring': 'rgba(189, 147, 249, 0.55)',
      '--on-accent-soft': 'rgba(255, 255, 255, 0.18)',
      '--success-soft': 'rgba(80, 250, 123, 0.14)',
      '--danger-soft': 'rgba(255, 85, 85, 0.15)',
      '--warning-soft': 'rgba(241, 250, 140, 0.14)',
      '--violet-soft': 'rgba(255, 121, 198, 0.15)',

      '--diff-add-bg': '#1f3b2c',
      '--diff-add-text': '#50fa7b',
      '--diff-del-bg': '#46222c',
      '--diff-del-text': '#ff6e6e',

      '--terminal-bg': '#191a21',
      '--terminal-fg': '#f8f8f2',
      '--terminal-cursor': '#bd93f9',
      '--terminal-selection': 'rgba(189, 147, 249, 0.30)',
      '--terminal-selection-fg': '#ffffff',
      '--ansi-black': '#21222c',
      '--ansi-red': '#ff5555',
      '--ansi-green': '#50fa7b',
      '--ansi-yellow': '#f1fa8c',
      '--ansi-blue': '#bd93f9',
      '--ansi-magenta': '#ff79c6',
      '--ansi-cyan': '#8be9fd',
      '--ansi-white': '#f8f8f2',
      '--ansi-bright-black': '#6272a4',
      '--ansi-bright-red': '#ff6e6e',
      '--ansi-bright-green': '#69ff94',
      '--ansi-bright-yellow': '#ffffa5',
      '--ansi-bright-blue': '#d6acff',
      '--ansi-bright-magenta': '#ff92df',
      '--ansi-bright-cyan': '#a4ffff',
      '--ansi-bright-white': '#ffffff',

      '--overlay': 'rgba(12, 13, 20, 0.66)',
      '--scrollbar-track': 'transparent',
      '--scrollbar-thumb': '#44475a',
      '--scrollbar-thumb-hover': '#6272a4',
      '--shadow-1': '0 1px 3px rgba(10, 11, 18, 0.30)',
      '--shadow-2': '0 8px 24px rgba(10, 11, 18, 0.42), 0 2px 6px rgba(10, 11, 18, 0.28)',
      '--shadow-3': '0 28px 70px rgba(8, 9, 15, 0.65), 0 8px 20px rgba(8, 9, 15, 0.42)',
      '--shadow-panel': '0 0 0 1px var(--border-hairline), 0 12px 32px rgba(10, 11, 18, 0.36)'
    },
    monaco: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6272a4', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'ff79c6' },
        { token: 'keyword.control', foreground: 'ff79c6' },
        { token: 'string', foreground: 'f1fa8c' },
        { token: 'number', foreground: 'bd93f9' },
        { token: 'type', foreground: '8be9fd', fontStyle: 'italic' },
        { token: 'type.identifier', foreground: '8be9fd' },
        { token: 'identifier.function', foreground: '50fa7b' },
        { token: 'function', foreground: '50fa7b' },
        { token: 'variable', foreground: 'f8f8f2' },
        { token: 'operator', foreground: 'ff79c6' },
        { token: 'delimiter', foreground: 'c5c8e0' }
      ],
      colors: {
        'editor.background': '#191a21',
        'editor.foreground': '#f8f8f2',
        'editorLineNumber.foreground': '#565d82',
        'editorLineNumber.activeForeground': '#bd93f9',
        'editor.lineHighlightBackground': '#282a36',
        'editor.selectionBackground': '#bd93f938',
        'editor.inactiveSelectionBackground': '#bd93f920',
        'editorCursor.foreground': '#8be9fd',
        'editorIndentGuide.background1': '#2f3242',
        'editorIndentGuide.activeBackground1': '#525775',
        'editorWidget.background': '#21222c',
        'editorWidget.border': '#44475a',
        'editorGutter.background': '#191a21',
        'diffEditor.insertedTextBackground': '#1f3b2c88',
        'diffEditor.removedTextBackground': '#46222c88'
      }
    }
  },

  /* ------------------------------------------------------------------------ */
  /* 2. Nord Frost / 极地冰蓝                                                  */
  /* ------------------------------------------------------------------------ */
  {
    pluginId: 'com.mir.theme.nord',
    version: '1.0.0',
    author: 'MIR Official',
    themeId: 'nord-frost',
    name: 'Nord Frost',
    nameZh: '极地冰蓝',
    description: 'Arctic cool slate-blue dark palette designed for long focused sessions',
    descriptionZh: '北欧冷灰蓝低疲劳护眼暗色，清冽沉静',
    base: 'dark',
    tags: ['theme', 'dark', 'nord', 'calm'],
    preview: {
      base: 'dark',
      bgPrimary: '#2e3440',
      bgSecondary: '#272c36',
      bgSunken: '#212630',
      border: 'rgba(136, 192, 208, 0.16)',
      accent: '#5e81ac',
      text: '#eceff4',
      syntax: ['#88c0d0', '#a3be8c', '#b48ead']
    },
    cssVars: {
      '--bg-primary': '#2e3440',
      '--bg-secondary': '#272c36',
      '--bg-tertiary': '#353c4a',
      '--bg-elevated': '#3b4252',
      '--bg-hover': '#434c5e',
      '--bg-active': 'rgba(94, 129, 172, 0.26)',
      '--bg-selected': 'rgba(94, 129, 172, 0.17)',
      '--bg-sunken': '#212630',

      '--border-color': 'rgba(216, 222, 233, 0.12)',
      '--border-subtle': 'rgba(216, 222, 233, 0.07)',
      '--border-strong': 'rgba(136, 192, 208, 0.24)',
      '--border-hairline': 'rgba(216, 222, 233, 0.10)',

      '--text-primary': '#eceff4',
      '--text-secondary': '#c2cad8',
      '--text-faint': '#8592a6',
      '--text-accent': '#88c0d0',
      '--text-on-accent': '#ffffff',
      '--text-danger': '#bf616a',
      '--text-success': '#a3be8c',
      '--text-warning': '#ebcb8b',
      '--text-violet': '#b48ead',

      '--accent': '#4c709c',
      '--accent-strong': '#88c0d0',
      '--accent-soft': 'rgba(136, 192, 208, 0.17)',
      '--accent-ring': 'rgba(136, 192, 208, 0.50)',
      '--on-accent-soft': 'rgba(255, 255, 255, 0.18)',
      '--success-soft': 'rgba(163, 190, 140, 0.15)',
      '--danger-soft': 'rgba(191, 97, 106, 0.16)',
      '--warning-soft': 'rgba(235, 203, 139, 0.15)',
      '--violet-soft': 'rgba(180, 142, 173, 0.16)',

      '--diff-add-bg': '#2c3d35',
      '--diff-add-text': '#a3be8c',
      '--diff-del-bg': '#442b33',
      '--diff-del-text': '#d97c85',

      '--terminal-bg': '#212630',
      '--terminal-fg': '#e5e9f0',
      '--terminal-cursor': '#88c0d0',
      '--terminal-selection': 'rgba(136, 192, 208, 0.28)',
      '--terminal-selection-fg': '#eceff4',
      '--ansi-black': '#3b4252',
      '--ansi-red': '#bf616a',
      '--ansi-green': '#a3be8c',
      '--ansi-yellow': '#ebcb8b',
      '--ansi-blue': '#81a1c1',
      '--ansi-magenta': '#b48ead',
      '--ansi-cyan': '#88c0d0',
      '--ansi-white': '#e5e9f0',
      '--ansi-bright-black': '#616e88',
      '--ansi-bright-red': '#d47982',
      '--ansi-bright-green': '#b7d1a0',
      '--ansi-bright-yellow': '#f3d9a4',
      '--ansi-bright-blue': '#96b5d4',
      '--ansi-bright-magenta': '#c8a3c1',
      '--ansi-bright-cyan': '#8fbcbb',
      '--ansi-bright-white': '#eceff4',

      '--overlay': 'rgba(20, 24, 32, 0.64)',
      '--scrollbar-track': 'transparent',
      '--scrollbar-thumb': '#4c566a',
      '--scrollbar-thumb-hover': '#616e88',
      '--shadow-1': '0 1px 3px rgba(15, 19, 26, 0.28)',
      '--shadow-2': '0 8px 24px rgba(15, 19, 26, 0.38), 0 2px 6px rgba(15, 19, 26, 0.24)',
      '--shadow-3': '0 28px 70px rgba(12, 16, 22, 0.60), 0 8px 20px rgba(12, 16, 22, 0.38)',
      '--shadow-panel': '0 0 0 1px var(--border-hairline), 0 12px 32px rgba(15, 19, 26, 0.32)'
    },
    monaco: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '616e88', fontStyle: 'italic' },
        { token: 'keyword', foreground: '81a1c1' },
        { token: 'keyword.control', foreground: '81a1c1' },
        { token: 'string', foreground: 'a3be8c' },
        { token: 'number', foreground: 'b48ead' },
        { token: 'type', foreground: '8fbcbb' },
        { token: 'type.identifier', foreground: '8fbcbb' },
        { token: 'identifier.function', foreground: '88c0d0' },
        { token: 'function', foreground: '88c0d0' },
        { token: 'variable', foreground: 'd8dee9' },
        { token: 'operator', foreground: '81a1c1' },
        { token: 'delimiter', foreground: '9aa7bc' }
      ],
      colors: {
        'editor.background': '#212630',
        'editor.foreground': '#e5e9f0',
        'editorLineNumber.foreground': '#56627a',
        'editorLineNumber.activeForeground': '#88c0d0',
        'editor.lineHighlightBackground': '#2e3440',
        'editor.selectionBackground': '#5e81ac44',
        'editor.inactiveSelectionBackground': '#5e81ac24',
        'editorCursor.foreground': '#88c0d0',
        'editorIndentGuide.background1': '#313949',
        'editorIndentGuide.activeBackground1': '#4c566a',
        'editorWidget.background': '#272c36',
        'editorWidget.border': '#3b4252',
        'editorGutter.background': '#212630',
        'diffEditor.insertedTextBackground': '#2c3d3588',
        'diffEditor.removedTextBackground': '#442b3388'
      }
    }
  },

  /* ------------------------------------------------------------------------ */
  /* 3. Gruvbox Dark / 复古暖棕                                                */
  /* ------------------------------------------------------------------------ */
  {
    pluginId: 'com.mir.theme.gruvbox-dark',
    version: '1.0.0',
    author: 'MIR Official',
    themeId: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    nameZh: '复古暖棕',
    description: 'Retro groove dark theme with warm espresso brown and amber highlights',
    descriptionZh: '复古琥珀暖棕暗色，温暖厚重不刺眼',
    base: 'dark',
    tags: ['theme', 'dark', 'warm', 'gruvbox'],
    preview: {
      base: 'dark',
      bgPrimary: '#282828',
      bgSecondary: '#222120',
      bgSunken: '#1b1a19',
      border: 'rgba(235, 219, 178, 0.15)',
      accent: '#d65d0e',
      text: '#ebdbb2',
      syntax: ['#fabd2f', '#b8bb26', '#fe8019']
    },
    cssVars: {
      '--bg-primary': '#282828',
      '--bg-secondary': '#222120',
      '--bg-tertiary': '#32302f',
      '--bg-elevated': '#3c3836',
      '--bg-hover': '#45403d',
      '--bg-active': 'rgba(214, 93, 14, 0.24)',
      '--bg-selected': 'rgba(214, 93, 14, 0.16)',
      '--bg-sunken': '#1b1a19',

      '--border-color': 'rgba(235, 219, 178, 0.12)',
      '--border-subtle': 'rgba(235, 219, 178, 0.07)',
      '--border-strong': 'rgba(250, 189, 47, 0.24)',
      '--border-hairline': 'rgba(235, 219, 178, 0.10)',

      '--text-primary': '#ebdbb2',
      '--text-secondary': '#bda991',
      '--text-faint': '#928374',
      '--text-accent': '#fabd2f',
      '--text-on-accent': '#ffffff',
      '--text-danger': '#fb4934',
      '--text-success': '#b8bb26',
      '--text-warning': '#fabd2f',
      '--text-violet': '#d3869b',

      '--accent': '#c4520c',
      '--accent-strong': '#fe8019',
      '--accent-soft': 'rgba(254, 128, 25, 0.18)',
      '--accent-ring': 'rgba(250, 189, 47, 0.50)',
      '--on-accent-soft': 'rgba(255, 255, 255, 0.18)',
      '--success-soft': 'rgba(184, 187, 38, 0.15)',
      '--danger-soft': 'rgba(251, 73, 52, 0.16)',
      '--warning-soft': 'rgba(250, 189, 47, 0.15)',
      '--violet-soft': 'rgba(211, 134, 155, 0.15)',

      '--diff-add-bg': '#313821',
      '--diff-add-text': '#b8bb26',
      '--diff-del-bg': '#46221e',
      '--diff-del-text': '#fb4934',

      '--terminal-bg': '#1b1a19',
      '--terminal-fg': '#ebdbb2',
      '--terminal-cursor': '#fabd2f',
      '--terminal-selection': 'rgba(214, 93, 14, 0.34)',
      '--terminal-selection-fg': '#fbf1c7',
      '--ansi-black': '#282828',
      '--ansi-red': '#cc241d',
      '--ansi-green': '#98971a',
      '--ansi-yellow': '#d79921',
      '--ansi-blue': '#458588',
      '--ansi-magenta': '#b16286',
      '--ansi-cyan': '#689d6a',
      '--ansi-white': '#a89984',
      '--ansi-bright-black': '#7c6f64',
      '--ansi-bright-red': '#fb4934',
      '--ansi-bright-green': '#b8bb26',
      '--ansi-bright-yellow': '#fabd2f',
      '--ansi-bright-blue': '#83a598',
      '--ansi-bright-magenta': '#d3869b',
      '--ansi-bright-cyan': '#8ec07c',
      '--ansi-bright-white': '#fbf1c7',

      '--overlay': 'rgba(16, 15, 14, 0.66)',
      '--scrollbar-track': 'transparent',
      '--scrollbar-thumb': '#504945',
      '--scrollbar-thumb-hover': '#665c54',
      '--shadow-1': '0 1px 3px rgba(12, 11, 10, 0.30)',
      '--shadow-2': '0 8px 24px rgba(12, 11, 10, 0.42), 0 2px 6px rgba(12, 11, 10, 0.28)',
      '--shadow-3': '0 28px 70px rgba(10, 9, 8, 0.64), 0 8px 20px rgba(10, 9, 8, 0.40)',
      '--shadow-panel': '0 0 0 1px var(--border-hairline), 0 12px 32px rgba(12, 11, 10, 0.36)'
    },
    monaco: {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '928374', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'fb4934' },
        { token: 'keyword.control', foreground: 'fb4934' },
        { token: 'string', foreground: 'b8bb26' },
        { token: 'number', foreground: 'd3869b' },
        { token: 'type', foreground: 'fabd2f' },
        { token: 'type.identifier', foreground: 'fabd2f' },
        { token: 'identifier.function', foreground: '8ec07c' },
        { token: 'function', foreground: '8ec07c' },
        { token: 'variable', foreground: 'ebdbb2' },
        { token: 'operator', foreground: 'fe8019' },
        { token: 'delimiter', foreground: 'a89984' }
      ],
      colors: {
        'editor.background': '#1b1a19',
        'editor.foreground': '#ebdbb2',
        'editorLineNumber.foreground': '#665c54',
        'editorLineNumber.activeForeground': '#fabd2f',
        'editor.lineHighlightBackground': '#282828',
        'editor.selectionBackground': '#d65d0e44',
        'editor.inactiveSelectionBackground': '#d65d0e22',
        'editorCursor.foreground': '#fabd2f',
        'editorIndentGuide.background1': '#32302f',
        'editorIndentGuide.activeBackground1': '#504945',
        'editorWidget.background': '#222120',
        'editorWidget.border': '#3c3836',
        'editorGutter.background': '#1b1a19',
        'diffEditor.insertedTextBackground': '#31382188',
        'diffEditor.removedTextBackground': '#46221e88'
      }
    }
  },

  /* ------------------------------------------------------------------------ */
  /* 4. Rosé Pine Dawn / 玫瑰晨曦                                              */
  /* ------------------------------------------------------------------------ */
  {
    pluginId: 'com.mir.theme.rose-pine-dawn',
    version: '1.0.0',
    author: 'MIR Official',
    themeId: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    nameZh: '玫瑰晨曦',
    description: 'Soft rose-tinted cream light palette with refined pine & iris hues',
    descriptionZh: '柔和玫瑰暖白浅色，松青与鸢尾紫温润点缀',
    base: 'light',
    tags: ['theme', 'light', 'soft', 'rose-pine'],
    preview: {
      base: 'light',
      bgPrimary: '#faf4ed',
      bgSecondary: '#f2e9e1',
      bgSunken: '#eae0d6',
      border: 'rgba(87, 82, 121, 0.14)',
      accent: '#b4637a',
      text: '#575279',
      syntax: ['#286983', '#56949f', '#907aa9']
    },
    cssVars: {
      '--bg-primary': '#faf4ed',
      '--bg-secondary': '#f2e9e1',
      '--bg-tertiary': '#eadfd6',
      '--bg-elevated': '#fffaf3',
      '--bg-hover': '#e5d8ce',
      '--bg-active': 'rgba(180, 99, 122, 0.14)',
      '--bg-selected': 'rgba(180, 99, 122, 0.09)',
      '--bg-sunken': '#eae0d6',

      '--border-color': 'rgba(87, 82, 121, 0.13)',
      '--border-subtle': 'rgba(87, 82, 121, 0.08)',
      '--border-strong': 'rgba(87, 82, 121, 0.24)',
      '--border-hairline': 'rgba(87, 82, 121, 0.10)',

      '--text-primary': '#464263',
      '--text-secondary': '#6e6a86',
      '--text-faint': '#8b86a3',
      '--text-accent': '#9c4c63',
      '--text-on-accent': '#ffffff',
      '--text-danger': '#b43e5a',
      '--text-success': '#286983',
      '--text-warning': '#b36b17',
      '--text-violet': '#7c6496',

      '--accent': '#a65169',
      '--accent-strong': '#8f3f56',
      '--accent-soft': 'rgba(180, 99, 122, 0.14)',
      '--accent-ring': 'rgba(180, 99, 122, 0.38)',
      '--on-accent-soft': 'rgba(255, 255, 255, 0.24)',
      '--success-soft': 'rgba(40, 105, 131, 0.12)',
      '--danger-soft': 'rgba(180, 62, 90, 0.12)',
      '--warning-soft': 'rgba(234, 157, 52, 0.16)',
      '--violet-soft': 'rgba(144, 122, 169, 0.14)',

      '--diff-add-bg': '#e2f0ee',
      '--diff-add-text': '#246670',
      '--diff-del-bg': '#f7e1e6',
      '--diff-del-text': '#a83652',

      '--terminal-bg': '#ebe1d7',
      '--terminal-fg': '#464263',
      '--terminal-cursor': '#a65169',
      '--terminal-selection': 'rgba(180, 99, 122, 0.22)',
      '--terminal-selection-fg': '#2e2a45',
      '--ansi-black': '#575279',
      '--ansi-red': '#b43e5a',
      '--ansi-green': '#286983',
      '--ansi-yellow': '#b36b17',
      '--ansi-blue': '#3d7985',
      '--ansi-magenta': '#7c6496',
      '--ansi-cyan': '#9c4c63',
      '--ansi-white': '#797593',
      '--ansi-bright-black': '#6e6a86',
      '--ansi-bright-red': '#9e2e49',
      '--ansi-bright-green': '#1f576e',
      '--ansi-bright-yellow': '#96560d',
      '--ansi-bright-blue': '#2f636e',
      '--ansi-bright-magenta': '#685082',
      '--ansi-bright-cyan': '#853c52',
      '--ansi-bright-white': '#363252',

      '--overlay': 'rgba(70, 66, 99, 0.28)',
      '--scrollbar-track': 'transparent',
      '--scrollbar-thumb': 'rgba(87, 82, 121, 0.22)',
      '--scrollbar-thumb-hover': 'rgba(87, 82, 121, 0.36)',
      '--shadow-1': '0 1px 2px rgba(70, 66, 99, 0.08)',
      '--shadow-2': '0 4px 16px rgba(70, 66, 99, 0.12), 0 1px 3px rgba(70, 66, 99, 0.07)',
      '--shadow-3': '0 16px 48px rgba(70, 66, 99, 0.18), 0 4px 12px rgba(70, 66, 99, 0.10)',
      '--shadow-panel': '0 0 0 0.5px var(--border-hairline), 0 8px 24px rgba(70, 66, 99, 0.09)'
    },
    monaco: {
      base: 'vs',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '9893a5', fontStyle: 'italic' },
        { token: 'keyword', foreground: '286983' },
        { token: 'keyword.control', foreground: '286983' },
        { token: 'string', foreground: 'c47a1c' },
        { token: 'number', foreground: 'b4637a' },
        { token: 'type', foreground: '56949f' },
        { token: 'type.identifier', foreground: '56949f' },
        { token: 'identifier.function', foreground: 'b4637a' },
        { token: 'function', foreground: 'b4637a' },
        { token: 'variable', foreground: '464263' },
        { token: 'operator', foreground: '6e6a86' },
        { token: 'delimiter', foreground: '797593' }
      ],
      colors: {
        'editor.background': '#faf4ed',
        'editor.foreground': '#464263',
        'editorLineNumber.foreground': '#a6a0b5',
        'editorLineNumber.activeForeground': '#575279',
        'editor.lineHighlightBackground': '#f2e9e1',
        'editor.selectionBackground': '#b4637a26',
        'editor.inactiveSelectionBackground': '#b4637a14',
        'editorCursor.foreground': '#b4637a',
        'editorIndentGuide.background1': '#eae0d6',
        'editorIndentGuide.activeBackground1': '#d4c6ba',
        'editorWidget.background': '#f2e9e1',
        'editorWidget.border': '#dfdad9',
        'editorGutter.background': '#faf4ed',
        'diffEditor.insertedTextBackground': '#e2f0ee99',
        'diffEditor.removedTextBackground': '#f7e1e699'
      }
    }
  }
]

const BUILTIN_THEMES_BY_ID = new Map(BUILTIN_MARKET_THEMES.map((item) => [item.pluginId, item]))

export function hasBuiltinMarketTheme(pluginId: string): boolean {
  return BUILTIN_THEMES_BY_ID.has(pluginId)
}

export function getBuiltinMarketThemeEntries(): PluginMarketEntry[] {
  return BUILTIN_MARKET_THEMES.map((item) => ({
    id: item.pluginId,
    name: `${item.name} / ${item.nameZh}`,
    version: item.version,
    description: `${item.descriptionZh} · ${item.description}`,
    author: item.author,
    kind: 'theme',
    tags: [...item.tags],
    capabilities: ['theme'],
    themePreview: { ...item.preview, syntax: [...item.preview.syntax] as [string, string, string] },
    themeId: item.themeId,
    builtinThemeId: item.pluginId,
    sourceId: 'mir-builtin-themes',
    sourceName: 'MIR Curated Themes'
  }))
}

/**
 * 将指定内置主题包写出到临时目录（标准 `plugin.json` + `theme.json`），
 * 供 `installPluginFromDir` 统一安装进 `<userData>/plugins/<id>`。
 * 调用方负责在安装完成后清理临时目录。
 */
export function materializeBuiltinThemeToTempDir(pluginId: string): string | null {
  const pkg = BUILTIN_THEMES_BY_ID.get(pluginId)
  if (!pkg) return null

  const tmpDir = join(app.getPath('temp'), `mir-builtin-theme-${pkg.themeId}-${Date.now()}`)
  mkdirSync(tmpDir, { recursive: true })

  const manifest: PluginManifest = {
    id: pkg.pluginId,
    name: `${pkg.name} / ${pkg.nameZh}`,
    version: pkg.version,
    description: `${pkg.descriptionZh} · ${pkg.description}`,
    author: pkg.author,
    kind: 'theme',
    themes: [
      {
        id: pkg.themeId,
        name: pkg.name,
        nameZh: pkg.nameZh,
        description: pkg.description,
        descriptionZh: pkg.descriptionZh,
        base: pkg.base,
        path: 'theme.json'
      }
    ]
  }

  const themeJson = {
    id: pkg.themeId,
    name: pkg.name,
    nameZh: pkg.nameZh,
    description: pkg.description,
    descriptionZh: pkg.descriptionZh,
    base: pkg.base,
    preview: pkg.preview,
    cssVars: pkg.cssVars,
    monaco: pkg.monaco
  }

  writeFileSync(join(tmpDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf-8')
  writeFileSync(join(tmpDir, 'theme.json'), JSON.stringify(themeJson, null, 2), 'utf-8')
  return tmpDir
}
