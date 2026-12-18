/**
 * 图标系统共享常量与归一化（主进程 / 渲染进程 / 自测脚本共用，零依赖）。
 *
 * 两条正交的轴：
 * 1. `iconStyle` —— 全站线性图标的呈现形态（由 `<html data-icon-style>` + CSS 变量驱动，
 *    不写死 `Icon.vue` 的 svg 属性，否则 400+ 处引用会一起变粗）：
 *    - `line`   现行线性（24 网格 / stroke 1.75），默认值；
 *    - `bold`   更粗更实（stroke 2.25）；
 *    - `framed` 每个图标套统一圆角底板（浅底 + 微描边）。
 * 2. `siteIconMode` —— 网页类图标（左栏网页/浏览器行、browser 标签）的来源：
 *    - `favicon`  优先真实站点图标（页面自报的 favicon，缺失时向主进程要一次
 *                 站点自身 origin 的 /favicon.ico），失败再退回字母底板，默认值；
 *    - `monogram` 只用字母底板，不发任何网络请求。
 * 3. `iconTint` —— 图标默认着色：
 *    - `neutral`（默认）单色克制，仅在主题变量层做一点点提亮/色相微调；
 *    - `soft`    柔和彩色：按语义分组给每个图标混入一丝色相（土色、不耻眼，选中态仍走 accent）。
 *
 * 三条轴彼此正交：风格管粗细/底板，配色管颜色，网页图标来源管网络行为。
 *
 * 红线：任何情况下都只从站点自身 origin 取图标，绝不请求第三方 favicon 服务。
 */

export type IconStyle = 'line' | 'bold' | 'framed'
export type SiteIconMode = 'favicon' | 'monogram'
export type IconTint = 'neutral' | 'soft'

export const ICON_STYLES: IconStyle[] = ['line', 'bold', 'framed']
export const SITE_ICON_MODES: SiteIconMode[] = ['favicon', 'monogram']
export const ICON_TINTS: IconTint[] = ['neutral', 'soft']

export const DEFAULT_ICON_STYLE: IconStyle = 'line'
export const DEFAULT_SITE_ICON_MODE: SiteIconMode = 'favicon'
export const DEFAULT_ICON_TINT: IconTint = 'neutral'

export function normalizeIconStyle(raw: unknown): IconStyle {
  return ICON_STYLES.includes(raw as IconStyle) ? (raw as IconStyle) : DEFAULT_ICON_STYLE
}

export function normalizeSiteIconMode(raw: unknown): SiteIconMode {
  return SITE_ICON_MODES.includes(raw as SiteIconMode) ? (raw as SiteIconMode) : DEFAULT_SITE_ICON_MODE
}

export function normalizeIconTint(raw: unknown): IconTint {
  return ICON_TINTS.includes(raw as IconTint) ? (raw as IconTint) : DEFAULT_ICON_TINT
}
