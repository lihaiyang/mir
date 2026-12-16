/**
 * 用量趋势柱状图的几何计算（纯函数，零依赖，供组件与自测共用）。
 *
 * 单独抽出来是为了：
 * - 组件里 `buildBars()` 的几何正确性可以被自测直接断言（不需要挂载 Vue 组件）；
 * - 将来换成折线 / 堆叠时，几何口径只有这一处。
 */
import type { UsageDayBucket } from '@shared/usage'

export const TREND_VIEW_W = 600
export const TREND_VIEW_H = 64
/** 柱间留白占单柱槽位宽度的比例 */
export const TREND_GAP_RATIO = 0.28

export type TrendMetric = 'tokens' | 'durationMs'

export interface TrendBar {
  x: number
  y: number
  w: number
  h: number
  value: number
  date: string
  peak: boolean
}

export function trendValueOf(bucket: UsageDayBucket, metric: TrendMetric): number {
  return metric === 'durationMs' ? bucket.durationMs : bucket.inputTokens + bucket.outputTokens
}

/**
 * 把按天桶算成 SVG 矩形。
 *
 * - 高度按 `value / max` 线性映射到 `viewH - 1`（留 1px 顶边，避免峰值柱顶到画布外）；
 * - 全零 / 空数据时返回 `h = 0` 的柱子（保留 x/date 便于悬浮提示）；
 * - `peak = true` 标记最大值柱（样式上给满不透明度，其余柱 0.55）。
 */
export function buildBars(
  buckets: readonly UsageDayBucket[],
  metric: TrendMetric,
  viewW: number = TREND_VIEW_W,
  viewH: number = TREND_VIEW_H
): TrendBar[] {
  const n = Math.max(1, buckets.length)
  const slot = viewW / n
  const w = slot * (1 - TREND_GAP_RATIO)
  const values = buckets.map((b) => trendValueOf(b, metric))
  const max = values.reduce((m, v) => (v > m ? v : m), 0)

  return buckets.map((b, i) => {
    const value = values[i] ?? 0
    const h = max > 0 ? Math.max(0, Math.round((value / max) * (viewH - 1))) : 0
    return {
      x: Number((slot * i).toFixed(2)),
      y: viewH - h,
      w: Number(w.toFixed(2)),
      h,
      value,
      date: b.date,
      peak: max > 0 && value === max
    }
  })
}
