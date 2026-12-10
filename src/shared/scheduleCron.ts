/**
 * 标准 5 段 Cron 表达式解析与下次触发时间计算（纯 TS，无 Node/Electron 依赖，主进程与渲染进程共享）。
 *
 * 字段顺序：分（0-59） 时（0-23） 日（1-31） 月（1-12） 周（0-6，0/7 为周日）
 */

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

export const CRON_MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
}

export const CRON_DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
}

export const CRON_PRESETS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *'
}

function parseCronTokenValue(
  raw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isDow = false
): number {
  const lower = raw.trim().toLowerCase()
  if (aliases && lower in aliases) return aliases[lower]
  if (!/^\d+$/.test(lower)) {
    throw new Error(`无效 cron 字段值：${raw}`)
  }
  let num = Number(lower)
  if (isDow && num === 7) num = 0
  if (num < min || num > max) {
    throw new Error(`cron 数值越界（${min}-${max}）：${raw}`)
  }
  return num
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isDow = false
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim()
  if (!trimmed) throw new Error('cron 字段不能为空')
  const values = new Set<number>()
  let wildcard = false

  for (const part of trimmed.split(',')) {
    const seg = part.trim()
    if (!seg) throw new Error(`无效 cron 片段：${field}`)
    const slashParts = seg.split('/')
    if (slashParts.length > 2) throw new Error(`无效 cron 步长表达式：${seg}`)

    const base = slashParts[0].trim()
    let step = 1
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1].trim())) throw new Error(`无效 cron 步长：${seg}`)
      step = Number(slashParts[1].trim())
      if (step <= 0) throw new Error(`cron 步长必须大于 0：${seg}`)
    }

    if (base === '*') {
      if (slashParts.length === 1 && trimmed === '*') wildcard = true
      for (let v = min; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
      continue
    }

    if (base.includes('-')) {
      const bounds = base.split('-')
      if (bounds.length !== 2) throw new Error(`无效 cron 范围：${seg}`)
      const start = parseCronTokenValue(bounds[0], min, max, aliases, isDow)
      const endRaw = bounds[1].trim().toLowerCase()
      let end = aliases && endRaw in aliases ? aliases[endRaw] : Number(endRaw)
      if (!Number.isFinite(end)) throw new Error(`无效 cron 范围结束值：${seg}`)
      if (isDow && end === 7) end = 7
      if (end < min || end > (isDow ? 7 : max) || start > end) {
        throw new Error(`cron 范围越界：${seg}`)
      }
      for (let v = start; v <= end; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
      continue
    }

    const single = parseCronTokenValue(base, min, max, aliases, isDow)
    if (slashParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v)
      }
    } else {
      values.add(single)
    }
  }

  if (values.size === 0) throw new Error(`cron 字段无有效取值：${field}`)
  return { values, wildcard }
}

export function normalizeCronExpression(expr: string): string {
  const cleaned = expr.trim().replace(/\s+/g, ' ')
  return CRON_PRESETS[cleaned.toLowerCase()] ?? cleaned
}

export function parseCronExpression(expr: string): ParsedCron {
  const normalized = normalizeCronExpression(expr)
  const parts = normalized.split(' ')
  if (parts.length !== 5) {
    throw new Error(`cron 表达式必须包含 5 段（分 时 日 月 周），收到：${expr}`)
  }

  const minField = parseCronField(parts[0], 0, 59)
  const hourField = parseCronField(parts[1], 0, 23)
  const domField = parseCronField(parts[2], 1, 31)
  const monthField = parseCronField(parts[3], 1, 12, CRON_MONTH_ALIASES)
  const dowField = parseCronField(parts[4], 0, 6, CRON_DOW_ALIASES, true)

  return {
    minutes: minField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.wildcard,
    dowWildcard: dowField.wildcard
  }
}

function cronMatchesDay(parsed: ParsedCron, date: Date): boolean {
  const month = date.getMonth() + 1
  if (!parsed.months.has(month)) return false
  const domMatch = parsed.daysOfMonth.has(date.getDate())
  const dowMatch = parsed.daysOfWeek.has(date.getDay())
  if (parsed.domWildcard && parsed.dowWildcard) return true
  if (parsed.domWildcard) return dowMatch
  if (parsed.dowWildcard) return domMatch
  return domMatch || dowMatch
}

export function computeNextCronRun(expr: string, afterMs = Date.now()): number {
  const parsed = parseCronExpression(expr)
  const start = new Date(afterMs)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)

  const maxDays = 366 * 4
  const cursor = new Date(start.getTime())

  for (let day = 0; day <= maxDays; day += 1) {
    if (!cronMatchesDay(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }

    const startHour = day === 0 ? cursor.getHours() : 0
    for (let hour = startHour; hour < 24; hour += 1) {
      if (!parsed.hours.has(hour)) continue
      const startMin = day === 0 && hour === startHour ? cursor.getMinutes() : 0
      for (let minute = startMin; minute < 60; minute += 1) {
        if (parsed.minutes.has(minute)) {
          const hit = new Date(cursor.getTime())
          hit.setHours(hour, minute, 0, 0)
          if (hit.getTime() > afterMs) return hit.getTime()
        }
      }
    }

    cursor.setDate(cursor.getDate() + 1)
    cursor.setHours(0, 0, 0, 0)
  }

  throw new Error(`无法在未来 4 年内找到 cron 表达式的触发时间：${expr}`)
}

export function computeNextCronRuns(expr: string, count = 3, afterMs = Date.now()): number[] {
  const limit = Math.max(0, Math.min(20, Math.floor(count)))
  if (limit === 0) return []
  const runs: number[] = []
  let cursor = afterMs
  for (let i = 0; i < limit; i += 1) {
    const next = computeNextCronRun(expr, cursor)
    runs.push(next)
    cursor = next
  }
  return runs
}
