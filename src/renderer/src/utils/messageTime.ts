/**
 * 消息时间戳格式化（纯函数，无 Vue / DOM / i18n 依赖，便于自测与 SSR 自检）。
 *
 * 展示规则（全部本地时区，24 小时制）：
 *   - 今天：      `HH:mm`
 *   - 昨天：      `昨天 HH:mm`（"昨天" 由调用方传入已翻译文案，避免硬编码中文）
 *   - 今年更早：  `MM-DD HH:mm`
 *   - 跨年：      `YYYY-MM-DD HH:mm`
 *
 * 之前的实现是把 `new Date(at).toLocaleTimeString()` 挂在消息根节点的 `title`
 * 属性上（浏览器原生 hover 浮层），既不可配置也不易读；现在改为内联时间戳，
 * 格式规则收敛到这一个函数里，避免渲染层各处各写一份。
 */

export type MessageTimeBucket = 'today' | 'yesterday' | 'thisYear' | 'older'

export interface MessageTimeParts {
  bucket: MessageTimeBucket
  /** `HH:mm` */
  time: string
  /** `MM-DD` */
  monthDay: string
  /** `YYYY-MM-DD` */
  fullDate: string
}

const MS_PER_DAY = 86_400_000

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 本地时区当天 00:00 的时间戳（用日期构造而非减毫秒，夏令时下才不会偏移）。 */
function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/**
 * 把时间戳拆成展示所需的分段；非法时间戳返回 null（调用方据此不渲染节点）。
 */
export function splitMessageTime(at: number, now: number = Date.now()): MessageTimeParts | null {
  if (!Number.isFinite(at) || at <= 0) return null
  const date = new Date(at)
  const nowDate = new Date(Number.isFinite(now) ? now : Date.now())
  if (Number.isNaN(date.getTime()) || Number.isNaN(nowDate.getTime())) return null

  // Math.round 兜住夏令时导致的 23h / 25h 日长偏差。
  const dayDiff = Math.round((startOfLocalDay(nowDate) - startOfLocalDay(date)) / MS_PER_DAY)
  const bucket: MessageTimeBucket =
    dayDiff === 0
      ? 'today'
      : dayDiff === 1
        ? 'yesterday'
        : date.getFullYear() === nowDate.getFullYear()
          ? 'thisYear'
          : 'older'

  return {
    bucket,
    time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    monthDay: `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    fullDate: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  }
}

/**
 * 生成最终展示文案。
 *
 * @param at            消息时间戳（ms）
 * @param now           参照时间（默认当前时间；自测里可注入固定值）
 * @param yesterdayText 「昨天」的已翻译文案（i18n `acp.chat.timeYesterday`）
 */
export function formatMessageTime(
  at: number,
  now: number = Date.now(),
  yesterdayText = 'Yesterday'
): string {
  const parts = splitMessageTime(at, now)
  if (!parts) return ''
  if (parts.bucket === 'today') return parts.time
  if (parts.bucket === 'yesterday') return `${yesterdayText} ${parts.time}`
  if (parts.bucket === 'thisYear') return `${parts.monthDay} ${parts.time}`
  return `${parts.fullDate} ${parts.time}`
}
