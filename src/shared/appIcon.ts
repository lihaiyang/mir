/**
 * 应用图标（Dock / 窗口图标）配色 —— 主进程与渲染层共用的单一事实源。
 *
 * 色名与顺序必须与 `scripts/gen-logo-colors.mjs` 的 PALETTE 逐项一致：第 k 项对应
 * `build/icons/{64,128,256}/logo-<name>.png` 以及运行期的 `out/icons/logo-<name>.png`。
 * 一致性由 `scripts/app-icon-selftest.mjs` 守住，新增/改名必须两侧同步（色表 / 资产 /
 * i18n 名称 key 三处齐平）。
 *
 * 顺序 = 设置页缩略图顺序：无彩（黑 → 石墨灰）→ 蓝 → 靛 → 紫 → 品红 → 玫瑰 → 红 →
 * 橙 → 棕 → 琥珀 → 金黄 → 黄绿 → 绿 → 青绿 → 湖蓝（16 档）。
 *
 * 没有「原版 / 维持现状」这一档：每个可选值都对应一张真实图标资产。
 * 默认值是 `'black'`（纯黑字形 logo-black.png，几何与发布通道图标 build/icon.png 完全一致，
 * 仅字形填充色为母版原色 #2C2C2C）——升级用户视觉零变化。
 *
 * 历史兼容：旧版本曾把「原版」存成 `'classic'`。该取值已下线，读到它（或任何非法/缺省值）
 * 一律由 `normalizeAppIcon` 归一到 `APP_ICON_DEFAULT`（`'black'`），不会崩也不会空白。
 */

export const APP_ICON_COLORS = [
  'black',
  'graphite',
  'blue',
  'indigo',
  'violet',
  'magenta',
  'rose',
  'red',
  'orange',
  'brown',
  'amber',
  'gold',
  'lime',
  'green',
  'teal',
  'cyan'
] as const

export type AppIconColor = (typeof APP_ICON_COLORS)[number]

/** 设置项取值：16 个色彩变体之一（每个都有独立图标资产）。 */
export type AppIconSetting = AppIconColor

/** 默认值：`'black'`（= 发布通道图标的纯黑字形，升级后视觉零变化）。 */
export const APP_ICON_DEFAULT: AppIconSetting = 'black'

/** 全部可选值（顺序即设置页缩略图顺序：黑 → 石墨灰 → 14 彩）。 */
export const APP_ICON_SETTINGS: readonly AppIconSetting[] = [...APP_ICON_COLORS]

export function isAppIconColor(raw: unknown): raw is AppIconColor {
  return typeof raw === 'string' && (APP_ICON_COLORS as readonly string[]).includes(raw)
}

/** 非法 / 缺省 / 历史脏值（含已下线的 `'classic'`）一律归一到 `APP_ICON_DEFAULT`。 */
export function normalizeAppIcon(raw: unknown): AppIconSetting {
  return isAppIconColor(raw) ? raw : APP_ICON_DEFAULT
}

/** 色彩变体对应的图标文件名（如 `logo-red.png`）。 */
export function appIconFile(setting: AppIconSetting): string {
  return `logo-${normalizeAppIcon(setting)}.png`
}

/** 色名 → i18n key（`settingsV2.appearance.appIconBlue` / `appIconBlack` / …）。 */
export function appIconLabelKey(setting: AppIconSetting): string {
  const id = normalizeAppIcon(setting)
  return `settingsV2.appearance.appIcon${id.charAt(0).toUpperCase()}${id.slice(1)}`
}
