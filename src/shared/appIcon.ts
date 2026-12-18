/**
 * 应用图标（Dock / 窗口图标）配色 —— 主进程与渲染层共用的单一事实源。
 *
 * 色名与顺序必须与 `scripts/gen-logo-colors.mjs` 的 PALETTE 逐项一致：第 k 项对应
 * `build/icons/{64,128,256}/logo-<name>.png` 以及运行期的 `out/icons/logo-<name>.png`。
 * 一致性由 `scripts/app-icon-selftest.mjs` 守住，新增/改名必须两侧同步。
 *
 * `'classic'` 表示维持现状：打包版用 bundle 内 `icon.icns`、未打包 dev 用
 * `build/icon-dev.png`，不覆盖任何图标（行为零回归，也是历史存档的默认值）。
 */

export const APP_ICON_COLORS = [
  'black',
  'blue',
  'indigo',
  'violet',
  'rose',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'graphite'
] as const

export type AppIconColor = (typeof APP_ICON_COLORS)[number]

/** 设置项取值：'classic' 或 11 个色彩变体之一。 */
export type AppIconSetting = 'classic' | AppIconColor

export const APP_ICON_DEFAULT: AppIconSetting = 'classic'

/** 全部可选值（顺序即设置页缩略图顺序：原版 → 黑 → 10 彩）。 */
export const APP_ICON_SETTINGS: readonly AppIconSetting[] = ['classic', ...APP_ICON_COLORS]

export function isAppIconColor(raw: unknown): raw is AppIconColor {
  return typeof raw === 'string' && (APP_ICON_COLORS as readonly string[]).includes(raw)
}

/** 非法 / 缺省 / 历史脏值一律归一到 `'classic'`。 */
export function normalizeAppIcon(raw: unknown): AppIconSetting {
  return isAppIconColor(raw) ? raw : APP_ICON_DEFAULT
}

/** 色彩变体对应的图标文件名（如 `logo-red.png`）；`classic` 没有独立文件，返回 null。 */
export function appIconFile(setting: AppIconSetting): string | null {
  return isAppIconColor(setting) ? `logo-${setting}.png` : null
}

/** 色名 → i18n key（`settingsV2.appearance.appIconClassic` / `appIconBlue` / …）。 */
export function appIconLabelKey(setting: AppIconSetting): string {
  const id = normalizeAppIcon(setting)
  return `settingsV2.appearance.appIcon${id.charAt(0).toUpperCase()}${id.slice(1)}`
}
