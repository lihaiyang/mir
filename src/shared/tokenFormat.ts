const exactNumberFormatter = new Intl.NumberFormat()

/**
 * 将 token 数量格式化为紧凑可读的 K / M / B 单位字符串：
 * - 非法 / 非有限 / <= 0 → '0'
 * - < 1,000 → 整数（如 '856'）
 * - K 档 → 最多 1 位小数，去末尾 .0（如 '1K'、'1.2K'、'180.9K'）；四舍五入后 >= 1000 直接进位到 M
 * - M 档 → 最多 2 位小数，去末尾无意义 0（如 '1M'、'1.5M'、'347.45M'）；四舍五入后 >= 1000 直接进位到 B
 * - B 档 → 最多 2 位小数，去末尾无意义 0（如 '1B'、'1.24B'）
 */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const rounded = Math.round(n)
  if (rounded <= 0) return '0'
  if (rounded < 1_000) return String(rounded)

  const kTenths = Math.round(rounded / 100)
  if (kTenths < 10_000) {
    return `${kTenths / 10}K`
  }

  const mHundredths = Math.round(rounded / 10_000)
  if (mHundredths < 100_000) {
    return `${mHundredths / 100}M`
  }

  const bHundredths = Math.round(rounded / 10_000_000)
  return `${bHundredths / 100}B`
}

/**
 * 输出完整千分位整数（如 '347,453,355'），用于 tooltip 悬停或括号内精确展示。
 */
export function formatExactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const rounded = Math.round(n)
  return exactNumberFormatter.format(rounded === 0 ? 0 : rounded)
}
