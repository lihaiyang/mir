/**
 * 定时任务自然语言解析与反向人话描述（纯 TS，零外部依赖，主进程与渲染进程共享）。
 *
 * 支持中英文高频自然语言时间描述（固定间隔、每天、工作日/周末、每周指定星期、每月几号、
 * 相对/绝对一次性时间、直通 5 段 Cron），并提供确定性的反向翻译 `describeScheduleJob`。
 */
import type { ScheduleJob, ScheduleKind } from './schedules'
import {
  computeNextCronRuns,
  normalizeCronExpression,
  parseCronExpression
} from './scheduleCron'

export type ScheduleLocale = 'zh-CN' | 'en'

export interface NaturalScheduleParseOptions {
  now?: number
  locale?: ScheduleLocale
  previewCount?: number
}

export interface NaturalScheduleParseResult {
  ok: true
  kind: Exclude<ScheduleKind, 'webhook'>
  cronExpr?: string
  intervalMs?: number
  runAt?: number
  summary: string
  machineExpr: string
  nextRuns: number[]
  normalizedInput: string
}

export interface NaturalScheduleParseError {
  ok: false
  error: string
  code?: 'empty' | 'past_time' | 'invalid_time' | 'unrecognized' | 'invalid_cron'
}

export type NaturalScheduleParseOutput =
  | NaturalScheduleParseResult
  | NaturalScheduleParseError

export interface NaturalScheduleExample {
  text: string
  locale: ScheduleLocale
}

export const NATURAL_SCHEDULE_EXAMPLES: Record<ScheduleLocale, string[]> = {
  'zh-CN': [
    '每个工作日 9:00',
    '每周一 10:00',
    '每天 20:00',
    '每 2 小时',
    '每 30 分钟',
    '明天早上 9 点',
    '30 分钟后'
  ],
  en: [
    'every weekday at 9:00',
    'every monday at 10am',
    'every day at 20:00',
    'every 2 hours',
    'every 30 minutes',
    'tomorrow at 9am',
    'in 30 minutes'
  ]
}

interface ParsedTimePoint {
  hour: number
  minute: number
}

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const ZH_DOW_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const EN_DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const EN_DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatHHMM(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`
}

function formatDateTime(ts: number, locale: ScheduleLocale): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = pad2(d.getMonth() + 1)
  const day = pad2(d.getDate())
  const hh = pad2(d.getHours())
  const mm = pad2(d.getMinutes())
  if (locale === 'en') {
    return `${y}-${m}-${day} ${hh}:${mm}`
  }
  return `${y}-${m}-${day} ${hh}:${mm}`
}

function toHalfWidth(str: string): string {
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code === 0x3000) {
      out += ' '
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0)
    } else {
      out += str[i]
    }
  }
  return out
}

const ZH_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}

function chineseNumberToInt(token: string): number | null {
  if (!token) return null
  if (/^\d+$/.test(token)) return Number(token)
  if (token === '十') return 10
  if (token.length === 1 && token in ZH_DIGIT_MAP) return ZH_DIGIT_MAP[token]
  if (token.startsWith('十') && token.length === 2 && token[1] in ZH_DIGIT_MAP) {
    return 10 + ZH_DIGIT_MAP[token[1]]
  }
  if (token.endsWith('十') && token.length === 2 && token[0] in ZH_DIGIT_MAP) {
    return ZH_DIGIT_MAP[token[0]] * 10
  }
  if (token.length === 3 && token[1] === '十' && token[0] in ZH_DIGIT_MAP && token[2] in ZH_DIGIT_MAP) {
    return ZH_DIGIT_MAP[token[0]] * 10 + ZH_DIGIT_MAP[token[2]]
  }
  return null
}

/**
 * 将文本中独立语义的中文数字（如「三点」「十五日」「两小时」「二十五分钟」）替换为阿拉伯数字，
 * 但保留星期上下文中的「周一/星期三/礼拜五」以及「半小时/一刻/三刻」的语义标记。
 */
function replaceChineseNumbers(text: string): string {
  // 先保护「周/星期/礼拜 + 一~六/日/天」避免把周一转成周1影响连写拆分
  const protectedTokens: string[] = []
  let s = text.replace(/(?:每周|星期|礼拜|周)([一二三四五六日天末内]+)/g, (match) => {
    const idx = protectedTokens.push(match) - 1
    return `__DOW_${idx}__`
  })

  // 处理「零点 / 〇点」
  s = s.replace(/[零〇]点/g, '0点')

  // 处理带量词/时间单位的中文数字（1~59）
  s = s.replace(
    /([一二两兩三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两兩三四五六七八九])(?=\s*(?:个?(?:小时|钟头)|分钟?|秒钟?|天|日|号|月|点|时))/g,
    (m) => {
      const n = chineseNumberToInt(m)
      return n !== null ? String(n) : m
    }
  )

  // 处理「点 + 中文分钟」（如 3点十五、3点零五），排除「一刻 / 三刻」
  s = s.replace(
    /(\d+\s*[点时])\s*([一二三四五六七八九]?十[一二三四五六七八九]?|[零〇][一二三四五六七八九]|[一二三四五六七八九])(?!\s*(?:[点时刻]))/g,
    (full, prefix: string, minStr: string) => {
      if (minStr.length === 2 && (minStr[0] === '零' || minStr[0] === '〇')) {
        const d = ZH_DIGIT_MAP[minStr[1]]
        if (d !== undefined) return `${prefix}${pad2(d)}分`
      }
      const n = chineseNumberToInt(minStr)
      if (n !== null && n >= 0 && n <= 59) return `${prefix}${n}分`
      return full
    }
  )

  // 还原受保护的星期词
  s = s.replace(/__DOW_(\d+)__/g, (_, i) => protectedTokens[Number(i)] ?? '')
  return s
}

function preprocessInput(raw: string): string {
  let s = toHalfWidth(raw).trim()
  // 中文标点归一化
  s = s
    .replace(/[，、]/g, ',')
    .replace(/[：]/g, ':')
    .replace(/[；。！？!?.]+$/g, '')
    .replace(/\s+/g, ' ')

  // 去掉常见口语前缀（支持连续组合如「请帮我定时」「帮我定期在」）
  let prev = ''
  while (s !== prev) {
    prev = s
    s = s
      .replace(/^(?:请|麻烦|帮我|给我|提醒我|定时|定期|设置在|设在|在)\s*/g, '')
      .replace(/^(?:please\s+|remind\s+me\s+|schedule\s+|run\s+|at\s+)/i, '')
  }

  // 口语周期归一化
  s = s
    .replace(/每逢/g, '每')
    .replace(/每周的/g, '每周')
    .replace(/每星期的/g, '每星期')
    .replace(/每礼拜的/g, '每礼拜')
    .replace(/每天的/g, '每天')
    .replace(/每日的/g, '每日')
    .replace(/每月的/g, '每月')
    .replace(/每个月的/g, '每月')
    .replace(/每个月/g, '每月')
    .replace(/每个星期/g, '每星期')
    .replace(/每个礼拜/g, '每礼拜')
    .replace(/每个周/g, '每周')
    .replace(/每个工作日/g, '工作日')
    .replace(/每工作日/g, '工作日')
    .replace(/每周末/g, '周末')
    .replace(/每个周末/g, '周末')
    .replace(/每星期/g, '每周')
    .replace(/每礼拜/g, '每周')
    .replace(/星期/g, '周')
    .replace(/礼拜/g, '周')

  s = replaceChineseNumbers(s)
  return s.replace(/\s+/g, ' ').trim()
}

/* -------------------------------------------------------------------------- */
/* 时间点解析与时段消歧                                                        */
/* -------------------------------------------------------------------------- */

type TimePeriod = 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'am' | 'pm' | null

function applyPeriodToHour(hour: number, period: TimePeriod): number | null {
  if (hour < 0 || hour > 24) return null
  if (hour === 24) return 0

  switch (period) {
    case 'dawn':
      // 凌晨/半夜：12点 -> 0点，其余 0~6
      if (hour === 12) return 0
      if (hour <= 11) return hour
      return hour
    case 'morning':
    case 'am':
      if (hour === 12) return 0
      if (hour > 12) return hour
      return hour
    case 'noon':
      // 中午：11~13 保持，1~3 点转为 13~15
      if (hour >= 1 && hour <= 5) return hour + 12
      return hour
    case 'afternoon':
    case 'pm':
      if (hour >= 1 && hour <= 11) return hour + 12
      return hour
    case 'evening':
      // 晚上/今晚：12点 -> 0点，1~11 -> 13~23（如 晚6点->18, 晚8点->20）
      if (hour === 12) return 0
      if (hour >= 1 && hour <= 11) return hour + 12
      return hour
    default:
      return hour
  }
}

function detectZhPeriod(text: string): TimePeriod {
  if (/(?:凌晨|半夜|午夜|深夜)/.test(text)) return 'dawn'
  if (/(?:早上|早晨|清晨|上午|早间|早上|今早|明早|早)/.test(text)) return 'morning'
  if (/(?:中午|正午|午间)/.test(text)) return 'noon'
  if (/(?:下午|午后|傍晚)/.test(text)) return 'afternoon'
  if (/(?:晚上|晚间|夜间|夜里|今晚|明晚|晚)/.test(text)) return 'evening'
  return null
}

function parseSingleTimePoint(raw: string): ParsedTimePoint | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null

  if (/^(?:midnight|午夜|半夜|零点|0点|0时)$/.test(s)) {
    return { hour: 0, minute: 0 }
  }
  if (/^(?:noon|正午|中午)$/.test(s)) {
    return { hour: 12, minute: 0 }
  }

  // 英文时间：9am / 9:30pm / 20:30 / 8:30 pm / at 9 am
  const enMatch =
    /^(?:at\s+)?(\d{1,2})(?::(\d{1,2}))?\s*(a\.?m\.?|p\.?m\.?)?$/.exec(s)
  if (enMatch && (enMatch[2] !== undefined || enMatch[3] !== undefined)) {
    const rawHour = Number(enMatch[1])
    const minute = enMatch[2] !== undefined ? Number(enMatch[2]) : 0
    const ampm = enMatch[3]
      ? enMatch[3].startsWith('p')
        ? 'pm'
        : 'am'
      : null
    if (minute < 0 || minute > 59) return null
    if (ampm && (rawHour < 1 || rawHour > 12)) return null
    const hour = applyPeriodToHour(rawHour, ampm)
    if (hour === null || hour > 23) return null
    return { hour, minute }
  }

  // 中文口语时间：[时段] HH:MM / HH点(半|一刻|三刻|MM分?|整)?
  const period = detectZhPeriod(raw)
  const stripped = raw
    .replace(/(?:凌晨|半夜|午夜|深夜|早上|早晨|清晨|上午|早间|今早|明早|中午|正午|午间|下午|午后|傍晚|晚上|晚间|夜间|夜里|今晚|明晚|早|晚)/g, '')
    .trim()

  if (!stripped) {
    // 仅有「中午」等时段词
    if (period === 'noon') return { hour: 12, minute: 0 }
    return null
  }

  // HH:MM [am|pm]
  const colonMatch = /^(\d{1,2}):(\d{1,2})\s*(am|pm)?$/i.exec(stripped)
  if (colonMatch) {
    const rawHour = Number(colonMatch[1])
    const minute = Number(colonMatch[2])
    const ampm = colonMatch[3] ? (colonMatch[3].toLowerCase() as 'am' | 'pm') : period
    if (minute < 0 || minute > 59) return null
    const hour = applyPeriodToHour(rawHour, ampm)
    if (hour === null || hour > 23) return null
    return { hour, minute }
  }

  // HH点半 / HH点一刻 / HH点三刻 / HH点MM分 / HH点整 / HH点
  const zhClock =
    /^(\d{1,2})\s*[点时](?:\s*(半|一刻|三刻|整|(\d{1,2})\s*分?))?$/.exec(stripped)
  if (zhClock) {
    const rawHour = Number(zhClock[1])
    let minute = 0
    if (zhClock[2] === '半') minute = 30
    else if (zhClock[2] === '一刻') minute = 15
    else if (zhClock[2] === '三刻') minute = 45
    else if (zhClock[3] !== undefined) minute = Number(zhClock[3])

    if (minute < 0 || minute > 59) return null
    const hour = applyPeriodToHour(rawHour, period)
    if (hour === null || hour > 23) return null
    return { hour, minute }
  }

  // 纯数字配合英文 am/pm 已被上面覆盖；若仅有中文时段 + 数字（如「早上9」）
  if (period && /^\d{1,2}$/.test(stripped)) {
    const hour = applyPeriodToHour(Number(stripped), period)
    if (hour !== null && hour <= 23) return { hour, minute: 0 }
  }

  return null
}

/**
 * 解析一个或多个时间点（如「早9点和晚6点」「9:00, 18:00」「at 9am and 6pm」）。
 */
function parseTimePoints(raw: string): ParsedTimePoint[] | null {
  const trimmed = raw.trim().replace(/^(?:at|的|在)\s+/i, '').trim()
  if (!trimmed) return null

  const parts = trimmed
    .split(/\s*(?:,|和|与|及|and|&)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean)

  if (parts.length === 0) return null
  const points: ParsedTimePoint[] = []
  for (const part of parts) {
    const pt = parseSingleTimePoint(part)
    if (!pt) return null
    points.push(pt)
  }

  // 去重并排序
  const seen = new Set<string>()
  const unique: ParsedTimePoint[] = []
  for (const pt of points) {
    const key = `${pt.hour}:${pt.minute}`
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(pt)
    }
  }
  unique.sort((a, b) => a.hour - b.hour || a.minute - b.minute)
  return unique
}

function buildCronFromTimes(
  times: ParsedTimePoint[],
  dom: string,
  month: string,
  dow: string
): string | null {
  if (times.length === 0) return null
  const firstMin = times[0].minute
  // 标准 5 段 cron 要求多小时共享同一个分钟值
  if (times.some((t) => t.minute !== firstMin)) return null
  const hours = times.map((t) => t.hour).join(',')
  return `${firstMin} ${hours} ${dom} ${month} ${dow}`
}

/* -------------------------------------------------------------------------- */
/* 星期与日期辅助                                                              */
/* -------------------------------------------------------------------------- */

const ZH_DOW_CHAR_MAP: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6
}

const EN_DOW_TOKEN_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  sundays: 0,
  mon: 1,
  monday: 1,
  mondays: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  tuesdays: 2,
  wed: 3,
  wednesday: 3,
  wednesdays: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  thursdays: 4,
  fri: 5,
  friday: 5,
  fridays: 5,
  sat: 6,
  saturday: 6,
  saturdays: 6
}

function parseZhDowSpec(spec: string): number[] | null {
  const s = spec.trim()
  if (!s) return null

  // 范围：周一到周五 / 周一至周五 / 一到五
  const rangeMatch = /^(?:周)?([一二三四五六日天])\s*(?:到|至|-|~)\s*(?:周)?([一二三四五六日天])$/.exec(s)
  if (rangeMatch) {
    const start = ZH_DOW_CHAR_MAP[rangeMatch[1]]
    const end = ZH_DOW_CHAR_MAP[rangeMatch[2]]
    if (start === undefined || end === undefined) return null
    const days: number[] = []
    if (start <= end) {
      for (let d = start; d <= end; d += 1) days.push(d)
    } else {
      for (let d = start; d <= 6; d += 1) days.push(d)
      for (let d = 0; d <= end; d += 1) days.push(d)
    }
    return days
  }

  // 分隔：周一,三,五 / 周二和周四 / 周一三五
  const tokens = s
    .split(/\s*(?:,|和|与|及)\s*/)
    .map((t) => t.trim())
    .filter(Boolean)

  const days = new Set<number>()
  for (const tok of tokens) {
    const cleaned = tok.replace(/^周/, '')
    if (!cleaned) return null
    // 支持连写如「一三五」
    for (const ch of cleaned) {
      if (!(ch in ZH_DOW_CHAR_MAP)) return null
      days.add(ZH_DOW_CHAR_MAP[ch])
    }
  }
  return days.size > 0 ? Array.from(days).sort((a, b) => a - b) : null
}

function parseEnDowSpec(spec: string): number[] | null {
  const s = spec.trim().toLowerCase()
  if (!s) return null

  // mon-fri / monday to friday / mon through fri
  const rangeMatch =
    /^([a-z]+)\s*(?:-|to|through)\s*([a-z]+)$/.exec(s)
  if (rangeMatch) {
    const start = EN_DOW_TOKEN_MAP[rangeMatch[1]]
    const end = EN_DOW_TOKEN_MAP[rangeMatch[2]]
    if (start === undefined || end === undefined) return null
    const days: number[] = []
    if (start <= end) {
      for (let d = start; d <= end; d += 1) days.push(d)
    } else {
      for (let d = start; d <= 6; d += 1) days.push(d)
      for (let d = 0; d <= end; d += 1) days.push(d)
    }
    return days
  }

  const tokens = s
    .split(/\s*(?:,|and|&)\s*/)
    .map((t) => t.trim())
    .filter(Boolean)

  const days = new Set<number>()
  for (const tok of tokens) {
    const d = EN_DOW_TOKEN_MAP[tok]
    if (d === undefined) return null
    days.add(d)
  }
  return days.size > 0 ? Array.from(days).sort((a, b) => a - b) : null
}

function formatDowCronField(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sorted.length === 5 && sorted.join(',') === '1,2,3,4,5') return '1-5'
  if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) return '0,6'
  // 连续区间（>=3 天且不含跨周日）压缩为 a-b
  if (sorted.length >= 3) {
    let contiguous = true
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] !== sorted[i - 1] + 1) {
        contiguous = false
        break
      }
    }
    if (contiguous) return `${sorted[0]}-${sorted[sorted.length - 1]}`
  }
  return sorted.join(',')
}

/* -------------------------------------------------------------------------- */
/* 结果构造辅助                                                                */
/* -------------------------------------------------------------------------- */

function buildCronResult(
  cronExpr: string,
  normalizedInput: string,
  locale: ScheduleLocale,
  now: number,
  previewCount: number
): NaturalScheduleParseOutput {
  const normalizedCron = normalizeCronExpression(cronExpr)
  try {
    parseCronExpression(normalizedCron)
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_cron',
      error: err instanceof Error ? err.message : String(err)
    }
  }
  let nextRuns: number[] = []
  try {
    nextRuns = computeNextCronRuns(normalizedCron, previewCount, now)
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_cron',
      error: err instanceof Error ? err.message : String(err)
    }
  }
  const summary = describeScheduleJob({ kind: 'cron', cronExpr: normalizedCron }, locale)
  return {
    ok: true,
    kind: 'cron',
    cronExpr: normalizedCron,
    summary,
    machineExpr: normalizedCron,
    nextRuns,
    normalizedInput
  }
}

function formatIntervalMachineExpr(intervalMs: number): string {
  if (intervalMs % DAY_MS === 0) return `every ${intervalMs / DAY_MS}d`
  if (intervalMs % HOUR_MS === 0) return `every ${intervalMs / HOUR_MS}h`
  if (intervalMs % MINUTE_MS === 0) return `every ${intervalMs / MINUTE_MS}m`
  return `every ${Math.max(1, Math.round(intervalMs / 1000))}s`
}

function buildIntervalResult(
  intervalMs: number,
  normalizedInput: string,
  locale: ScheduleLocale,
  now: number,
  previewCount: number
): NaturalScheduleParseOutput {
  const safeMs = Math.floor(intervalMs)
  if (!Number.isFinite(safeMs) || safeMs < 1000) {
    return {
      ok: false,
      code: 'invalid_time',
      error: locale === 'en' ? 'Interval must be at least 1 second.' : '执行间隔不能小于 1 秒'
    }
  }
  const nextRuns: number[] = []
  for (let i = 1; i <= previewCount; i += 1) {
    nextRuns.push(now + safeMs * i)
  }
  return {
    ok: true,
    kind: 'interval',
    intervalMs: safeMs,
    summary: describeScheduleJob({ kind: 'interval', intervalMs: safeMs }, locale),
    machineExpr: formatIntervalMachineExpr(safeMs),
    nextRuns,
    normalizedInput
  }
}

function buildOnceResult(
  runAt: number,
  normalizedInput: string,
  locale: ScheduleLocale,
  now: number
): NaturalScheduleParseOutput {
  if (!Number.isFinite(runAt)) {
    return {
      ok: false,
      code: 'invalid_time',
      error: locale === 'en' ? 'Invalid date/time.' : '无法识别有效的日期时间'
    }
  }
  if (runAt <= now) {
    return {
      ok: false,
      code: 'past_time',
      error:
        locale === 'en'
          ? 'That time has already passed. Try tomorrow or a daily schedule.'
          : '该时间已过，可改为明天或每天'
    }
  }
  return {
    ok: true,
    kind: 'once',
    runAt,
    summary: describeScheduleJob({ kind: 'once', runAt }, locale),
    machineExpr: formatDateTime(runAt, locale),
    nextRuns: [runAt],
    normalizedInput
  }
}

/* -------------------------------------------------------------------------- */
/* 核心自然语言解析                                                            */
/* -------------------------------------------------------------------------- */

function isLikelyCron(raw: string): boolean {
  const t = raw.trim()
  if (/^@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(t)) return true
  const parts = t.split(/\s+/)
  if (parts.length !== 5) return false
  // 至少前 3 段（分/时/日）只能包含数字、*、,、-、/，避免英文短语（如 "in 1 hour 30 minutes"）被误判为 cron
  if (!/^[\d*,\-/]+$/.test(parts[0]) || !/^[\d*,\-/]+$/.test(parts[1]) || !/^[\d*,\-/]+$/.test(parts[2])) {
    return false
  }
  return /^[\d*,\-/a-zA-Z]+$/.test(parts[3]) && /^[\d*,\-/a-zA-Z]+$/.test(parts[4])
}

export function parseNaturalSchedule(
  input: string,
  options?: NaturalScheduleParseOptions
): NaturalScheduleParseOutput {
  const now = options?.now ?? Date.now()
  const locale: ScheduleLocale = options?.locale ?? 'zh-CN'
  const previewCount = options?.previewCount ?? 3

  const rawTrimmed = toHalfWidth(String(input ?? '')).trim()
  if (!rawTrimmed) {
    return {
      ok: false,
      code: 'empty',
      error: locale === 'en' ? 'Please enter a schedule description.' : '请输入定时描述'
    }
  }

  // 1. 直通标准 5 段 Cron 或 @daily 等预设
  if (isLikelyCron(rawTrimmed)) {
    return buildCronResult(rawTrimmed, rawTrimmed, locale, now, previewCount)
  }

  const s = preprocessInput(rawTrimmed)
  const lower = s.toLowerCase()

  // 2. 整点/每小时快捷词 -> cron 0 * * * *
  if (/^(?:每小时|每1小时|每整点|整点|hourly|every\s+hour|every\s+1\s+hour|each\s+hour)$/i.test(s)) {
    return buildCronResult('0 * * * *', s, locale, now, previewCount)
  }

  // 3. 固定间隔（中英文）
  // 中文：每半小时 / 每隔半小时
  if (/^每隔?\s*半\s*个?(?:小时|钟头)$/.test(s)) {
    return buildIntervalResult(30 * MINUTE_MS, s, locale, now, previewCount)
  }
  // 英文：every half hour
  if (/^every\s+half\s+(?:an\s+)?hour$/i.test(lower)) {
    return buildIntervalResult(30 * MINUTE_MS, s, locale, now, previewCount)
  }

  // 中文：每(隔) N 秒/分钟/小时/天
  const zhInterval = /^每隔?\s*(\d+)\s*个?(秒钟?|分钟?|小时|钟头|天)$/.exec(s)
  if (zhInterval) {
    const n = Number(zhInterval[1])
    const unit = zhInterval[2]
    if (n <= 0) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? 'Interval must be greater than 0.' : '间隔数值必须大于 0'
      }
    }
    if (unit.startsWith('秒')) return buildIntervalResult(n * 1000, s, locale, now, previewCount)
    if (unit.startsWith('分')) return buildIntervalResult(n * MINUTE_MS, s, locale, now, previewCount)
    if (unit === '小时' || unit === '钟头') {
      return buildIntervalResult(n * HOUR_MS, s, locale, now, previewCount)
    }
    if (unit === '天') return buildIntervalResult(n * DAY_MS, s, locale, now, previewCount)
  }

  // 英文：every N seconds/minutes/hours/days
  const enInterval =
    /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i.exec(
      lower
    )
  if (enInterval) {
    const n = Number(enInterval[1])
    const unit = enInterval[2]
    if (n <= 0) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? 'Interval must be greater than 0.' : '间隔数值必须大于 0'
      }
    }
    if (unit.startsWith('s')) return buildIntervalResult(n * 1000, s, locale, now, previewCount)
    if (unit.startsWith('m')) return buildIntervalResult(n * MINUTE_MS, s, locale, now, previewCount)
    if (unit.startsWith('h')) return buildIntervalResult(n * HOUR_MS, s, locale, now, previewCount)
    if (unit.startsWith('d')) return buildIntervalResult(n * DAY_MS, s, locale, now, previewCount)
  }

  // 4. 一次性相对时间
  // 中文：半小时后 / 1小时30分钟后 / 10分钟后 / 30秒后 / 2小时后
  if (/^半\s*个?(?:小时|钟头)(?:以?后|之后)$/.test(s)) {
    return buildOnceResult(now + 30 * MINUTE_MS, s, locale, now)
  }

  const zhRelCompound =
    /^(?:(\d+)\s*个?(?:小时|钟头))?\s*(?:(\d+)\s*分钟?)?\s*(?:(\d+)\s*秒钟?)?(?:以?后|之后)$/.exec(s)
  if (zhRelCompound && (zhRelCompound[1] || zhRelCompound[2] || zhRelCompound[3])) {
    const h = zhRelCompound[1] ? Number(zhRelCompound[1]) : 0
    const m = zhRelCompound[2] ? Number(zhRelCompound[2]) : 0
    const sec = zhRelCompound[3] ? Number(zhRelCompound[3]) : 0
    const offset = h * HOUR_MS + m * MINUTE_MS + sec * 1000
    if (offset > 0) return buildOnceResult(now + offset, s, locale, now)
  }

  // 中文：N天后 [时间]（如 3天后上午9点 / 3天后）
  const zhDaysLater = /^(\d+)\s*天(?:以?后|之后)\s*(.*)$/.exec(s)
  if (zhDaysLater) {
    const days = Number(zhDaysLater[1])
    const rest = zhDaysLater[2].trim()
    const target = new Date(now)
    target.setDate(target.getDate() + days)
    if (rest) {
      const pt = parseSingleTimePoint(rest)
      if (!pt) {
        return {
          ok: false,
          code: 'invalid_time',
          error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
        }
      }
      target.setHours(pt.hour, pt.minute, 0, 0)
    } else {
      target.setSeconds(0, 0)
    }
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  // 英文相对时间：in 10 minutes / in 2 hours / in 1 hour 30 minutes / in half an hour
  if (/^in\s+half\s+(?:an\s+)?hour$/i.test(lower)) {
    return buildOnceResult(now + 30 * MINUTE_MS, s, locale, now)
  }
  const enRelMatch = /^in\s+(.+)$/i.exec(lower)
  if (enRelMatch) {
    const body = enRelMatch[1].trim()
    const partRegex = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi
    let totalMs = 0
    let matchedLen = 0
    let m: RegExpExecArray | null
    while ((m = partRegex.exec(body)) !== null) {
      const val = Number(m[1])
      const u = m[2].toLowerCase()
      if (u.startsWith('d')) totalMs += val * DAY_MS
      else if (u.startsWith('h')) totalMs += val * HOUR_MS
      else if (u.startsWith('m')) totalMs += val * MINUTE_MS
      else if (u.startsWith('s')) totalMs += val * 1000
      matchedLen += m[0].length
    }
    // 确保除空格和 and 外都被匹配
    const leftover = body
      .replace(partRegex, '')
      .replace(/\b(?:and|,)\b/gi, '')
      .replace(/,/g, '')
      .trim()
    if (totalMs > 0 && matchedLen > 0 && !leftover) {
      return buildOnceResult(now + totalMs, s, locale, now)
    }
  }

  // 5. 工作日 / 周末（中英文）
  const zhWorkday = /^(?:工作日|周内)\s*(.*)$/.exec(s)
  if (zhWorkday) {
    const rest = zhWorkday[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '1-5')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  const zhWeekend = /^(?:周末)\s*(.*)$/.exec(s)
  if (zhWeekend) {
    const rest = zhWeekend[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '0,6')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  const enWeekday = /^(?:every\s+weekday|weekdays?|on\s+weekdays?)\s*(.*)$/i.exec(lower)
  if (enWeekday) {
    const rest = enWeekday[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '1-5')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  const enWeekend = /^(?:every\s+weekend|weekends?|on\s+weekends?)\s*(.*)$/i.exec(lower)
  if (enWeekend) {
    const rest = enWeekend[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '0,6')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  // 6. 每天 / 每日（中英文）
  const zhDaily = /^(?:每天|每日)\s*(.*)$/.exec(s)
  if (zhDaily) {
    const rest = zhDaily[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '*')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  const enDaily = /^(?:daily|every\s+day|everyday)\s*(.*)$/i.exec(lower)
  if (enDaily) {
    const rest = enDaily[1].trim()
    const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
    if (!times) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const cron = buildCronFromTimes(times, '*', '*', '*')
    if (!cron) {
      return {
        ok: false,
        code: 'invalid_time',
        error:
          locale === 'en'
            ? 'Multiple times must share the same minute for a single cron job.'
            : '多个时间点的分钟数不同，无法合并为单个定时规则'
      }
    }
    return buildCronResult(cron, s, locale, now, previewCount)
  }

  // 7. 每周指定星期（中英文）
  // 中文：每周一早上9点 / 每周的周一9点半 / 每周一、三、五下午3点 / 每周一三五 15:00 / 每周二和周四 10:00 / 每周一到周五 9点
  const zhWeekly =
    /^每周\s*((?:周?[一二三四五六日天]+(?:\s*(?:,|和|与|及|到|至|-|~)\s*周?[一二三四五六日天]+)*))\s*(.*)$/.exec(
      s
    )
  if (zhWeekly) {
    const days = parseZhDowSpec(zhWeekly[1])
    if (days && days.length > 0) {
      const rest = zhWeekly[2].trim()
      const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
      if (!times) {
        return {
          ok: false,
          code: 'invalid_time',
          error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
        }
      }
      const cron = buildCronFromTimes(times, '*', '*', formatDowCronField(days))
      if (!cron) {
        return {
          ok: false,
          code: 'invalid_time',
          error:
            locale === 'en'
              ? 'Multiple times must share the same minute for a single cron job.'
              : '多个时间点的分钟数不同，无法合并为单个定时规则'
        }
      }
      return buildCronResult(cron, s, locale, now, previewCount)
    }
  }

  // 英文：every monday at 9am / every mon, wed, fri at 3pm / mon-fri at 9:30 / every sunday at 8pm
  const enDowPattern =
    /^(?:every\s+)?((?:sun(?:days?)?|mon(?:days?)?|tues?(?:days?)?|wed(?:nesdays?)?|thurs?(?:days?)?|fri(?:days?)?|sat(?:urdays?)?)(?:\s*(?:,|and|&|-|to|through)\s*(?:sun(?:days?)?|mon(?:days?)?|tues?(?:days?)?|wed(?:nesdays?)?|thurs?(?:days?)?|fri(?:days?)?|sat(?:urdays?)?))*)(?:\s+(.*))?$/i
  const enWeekly = enDowPattern.exec(lower)
  if (enWeekly) {
    const days = parseEnDowSpec(enWeekly[1])
    if (days && days.length > 0) {
      const rest = (enWeekly[2] || '').trim()
      const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
      if (!times) {
        return {
          ok: false,
          code: 'invalid_time',
          error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
        }
      }
      const cron = buildCronFromTimes(times, '*', '*', formatDowCronField(days))
      if (!cron) {
        return {
          ok: false,
          code: 'invalid_time',
          error:
            locale === 'en'
              ? 'Multiple times must share the same minute for a single cron job.'
              : '多个时间点的分钟数不同，无法合并为单个定时规则'
        }
      }
      return buildCronResult(cron, s, locale, now, previewCount)
    }
  }

  // 8. 每月几号（中英文）
  // 中文：每月1号上午10点 / 每月15日 14:00 / 每月1号和15号 9:00
  const zhMonthly =
    /^每月\s*(\d{1,2}\s*[号日](?:\s*(?:,|和|与|及)\s*\d{1,2}\s*[号日])*)\s*(.*)$/.exec(s)
  if (zhMonthly) {
    const domTokens = zhMonthly[1]
      .split(/\s*(?:,|和|与|及)\s*/)
      .map((t) => Number(t.replace(/[号日]/g, '').trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
    if (domTokens.length > 0) {
      const doms = [...new Set(domTokens)].sort((a, b) => a - b)
      const rest = zhMonthly[2].trim()
      const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
      if (!times) {
        return {
          ok: false,
          code: 'invalid_time',
          error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
        }
      }
      const cron = buildCronFromTimes(times, doms.join(','), '*', '*')
      if (!cron) {
        return {
          ok: false,
          code: 'invalid_time',
          error:
            locale === 'en'
              ? 'Multiple times must share the same minute for a single cron job.'
              : '多个时间点的分钟数不同，无法合并为单个定时规则'
        }
      }
      return buildCronResult(cron, s, locale, now, previewCount)
    }
  }

  // 英文：monthly on the 1st at 10am / every month on day 15 at 14:00 / monthly on 1st and 15th at 9:00
  const enMonthly =
    /^(?:monthly|every\s+month)\s+(?:on\s+)?(?:the\s+|day\s+)?(\d{1,2}(?:st|nd|rd|th)?(?:\s*(?:,|and|&)\s*(?:the\s+|day\s+)?\d{1,2}(?:st|nd|rd|th)?)*)\s*(.*)$/i.exec(
      lower
    )
  if (enMonthly) {
    const domTokens = enMonthly[1]
      .split(/\s*(?:,|and|&)\s*/)
      .map((t) => Number(t.replace(/^(?:the|day)\s+/i, '').replace(/(?:st|nd|rd|th)$/i, '').trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
    if (domTokens.length > 0) {
      const doms = [...new Set(domTokens)].sort((a, b) => a - b)
      const rest = enMonthly[2].trim()
      const times = rest ? parseTimePoints(rest) : [{ hour: 9, minute: 0 }]
      if (!times) {
        return {
          ok: false,
          code: 'invalid_time',
          error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
        }
      }
      const cron = buildCronFromTimes(times, doms.join(','), '*', '*')
      if (!cron) {
        return {
          ok: false,
          code: 'invalid_time',
          error:
            locale === 'en'
              ? 'Multiple times must share the same minute for a single cron job.'
              : '多个时间点的分钟数不同，无法合并为单个定时规则'
        }
      }
      return buildCronResult(cron, s, locale, now, previewCount)
    }
  }

  // 9. 一次性相对/绝对日期（中英文）
  // 绝对日期 YYYY-MM-DD HH:MM 或 YYYY/MM/DD HH:MM
  const absIso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(.*))?$/.exec(s)
  if (absIso) {
    const year = Number(absIso[1])
    const month = Number(absIso[2])
    const day = Number(absIso[3])
    const rest = (absIso[4] || '').trim()
    const pt = rest ? parseSingleTimePoint(rest) : { hour: 9, minute: 0 }
    if (!pt || month < 1 || month > 12 || day < 1 || day > 31) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? 'Invalid date/time.' : '日期或时间格式无效'
      }
    }
    const target = new Date(year, month - 1, day, pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  // 中文月日：5月1日 9点 / 5月1号 14:30
  const zhMonthDay = /^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(.*)$/.exec(s)
  if (zhMonthDay) {
    const month = Number(zhMonthDay[1])
    const day = Number(zhMonthDay[2])
    const rest = zhMonthDay[3].trim()
    const pt = rest ? parseSingleTimePoint(rest) : { hour: 9, minute: 0 }
    if (!pt || month < 1 || month > 12 || day < 1 || day > 31) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? 'Invalid date/time.' : '日期或时间格式无效'
      }
    }
    const base = new Date(now)
    const target = new Date(base.getFullYear(), month - 1, day, pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  // 中文相对日期：今天 / 今晚 / 今早 / 明天 / 明早 / 明晚 / 后天 / 下周一
  const zhRelDay = /^(今天|今晚|今早|明天|明早|明晚|后天)\s*(.*)$/.exec(s)
  if (zhRelDay) {
    const tag = zhRelDay[1]
    const rest = zhRelDay[2].trim()
    let dayOffset = 0
    let implicitPrefix = ''
    if (tag === '今晚') {
      dayOffset = 0
      implicitPrefix = '晚上'
    } else if (tag === '今早') {
      dayOffset = 0
      implicitPrefix = '早上'
    } else if (tag === '明天') {
      dayOffset = 1
    } else if (tag === '明早') {
      dayOffset = 1
      implicitPrefix = '早上'
    } else if (tag === '明晚') {
      dayOffset = 1
      implicitPrefix = '晚上'
    } else if (tag === '后天') {
      dayOffset = 2
    }

    const pt = rest
      ? parseSingleTimePoint(implicitPrefix ? `${implicitPrefix}${rest}` : rest)
      : { hour: implicitPrefix === '晚上' ? 20 : 9, minute: 0 }
    if (!pt) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const target = new Date(now)
    target.setDate(target.getDate() + dayOffset)
    target.setHours(pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  // 下周X [时间]（如 下周一上午10点）
  const zhNextWeek = /^下周([一二三四五六日天])\s*(.*)$/.exec(s)
  if (zhNextWeek) {
    const targetDow = ZH_DOW_CHAR_MAP[zhNextWeek[1]]
    const rest = zhNextWeek[2].trim()
    const pt = rest ? parseSingleTimePoint(rest) : { hour: 9, minute: 0 }
    if (!pt) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const base = new Date(now)
    // 计算「下周」的周一（以周一为一周起点），再偏移到目标星期
    const currentDowMonBased = (base.getDay() + 6) % 7 // Mon=0 .. Sun=6
    const targetDowMonBased = (targetDow + 6) % 7
    const daysToNextMonday = 7 - currentDowMonBased
    const deltaDays = daysToNextMonday + targetDowMonBased
    const target = new Date(base)
    target.setDate(target.getDate() + deltaDays)
    target.setHours(pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  // 英文相对日期：today / tonight / tomorrow / next monday
  const enRelDay = /^(today|tonight|tomorrow)\s*(.*)$/i.exec(lower)
  if (enRelDay) {
    const tag = enRelDay[1].toLowerCase()
    const rest = enRelDay[2].trim()
    const dayOffset = tag === 'tomorrow' ? 1 : 0
    let pt: ParsedTimePoint | null = null
    if (!rest) {
      pt = { hour: tag === 'tonight' ? 20 : 9, minute: 0 }
    } else {
      pt = parseSingleTimePoint(rest)
      // tonight at 8:30 (without pm) -> 20:30
      if (pt && tag === 'tonight' && pt.hour >= 1 && pt.hour <= 11 && !/am/i.test(rest)) {
        pt = { hour: pt.hour + 12, minute: pt.minute }
      }
    }
    if (!pt) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const target = new Date(now)
    target.setDate(target.getDate() + dayOffset)
    target.setHours(pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  const enNextWeek =
    /^next\s+(sun(?:day)?|mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thurs?(?:day)?|fri(?:day)?|sat(?:urday)?)\s*(.*)$/i.exec(
      lower
    )
  if (enNextWeek) {
    const targetDow = EN_DOW_TOKEN_MAP[enNextWeek[1].toLowerCase()]
    const rest = enNextWeek[2].trim()
    const pt = rest ? parseSingleTimePoint(rest) : { hour: 9, minute: 0 }
    if (!pt || targetDow === undefined) {
      return {
        ok: false,
        code: 'invalid_time',
        error: locale === 'en' ? `Could not parse time: ${rest}` : `无法识别时间：${rest}`
      }
    }
    const base = new Date(now)
    const currentDowMonBased = (base.getDay() + 6) % 7
    const targetDowMonBased = (targetDow + 6) % 7
    const deltaDays = 7 - currentDowMonBased + targetDowMonBased
    const target = new Date(base)
    target.setDate(target.getDate() + deltaDays)
    target.setHours(pt.hour, pt.minute, 0, 0)
    return buildOnceResult(target.getTime(), s, locale, now)
  }

  return {
    ok: false,
    code: 'unrecognized',
    error:
      locale === 'en'
        ? 'Could not understand this schedule. Try e.g. "every weekday at 9:00", "every 30 minutes", or "tomorrow at 9am".'
        : '暂无法理解该定时描述，可尝试「每个工作日 9:00」「每 30 分钟」「每周一 10:00」或「明天早上 9 点」'
  }
}

/* -------------------------------------------------------------------------- */
/* 反向翻译：ScheduleJob -> 友好人话摘要                                       */
/* -------------------------------------------------------------------------- */

function describeDowList(days: number[], locale: ScheduleLocale): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sorted.length === 5 && sorted.join(',') === '1,2,3,4,5') {
    return locale === 'en' ? 'Every weekday' : '每个工作日'
  }
  if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) {
    return locale === 'en' ? 'Every weekend' : '每周末'
  }
  if (locale === 'en') {
    if (sorted.length === 1) return `Every ${EN_DOW_NAMES[sorted[0]]}`
    return `Every ${sorted.map((d) => EN_DOW_SHORT[d]).join(', ')}`
  }
  if (sorted.length === 1) return `每${ZH_DOW_NAMES[sorted[0]]}`
  return `每${sorted.map((d) => ZH_DOW_NAMES[d]).join('、')}`
}

function describeCronExpr(expr: string, locale: ScheduleLocale): string {
  const normalized = normalizeCronExpression(expr)
  const parts = normalized.split(' ')
  if (parts.length !== 5) return expr

  const [minStr, hourStr, domStr, monthStr, dowStr] = parts

  // 每 N 分钟：*/N * * * *
  const everyMin = /^\*\/(\d+)$/.exec(minStr)
  if (everyMin && hourStr === '*' && domStr === '*' && monthStr === '*' && dowStr === '*') {
    const n = Number(everyMin[1])
    return locale === 'en' ? `Every ${n} minutes` : `每 ${n} 分钟`
  }

  // 每分钟：* * * * *
  if (minStr === '*' && hourStr === '*' && domStr === '*' && monthStr === '*' && dowStr === '*') {
    return locale === 'en' ? 'Every minute' : '每分钟'
  }

  // 每小时：0 * * * * 或 M * * * *
  if (/^\d+$/.test(minStr) && hourStr === '*' && domStr === '*' && monthStr === '*' && dowStr === '*') {
    const m = Number(minStr)
    if (m === 0) return locale === 'en' ? 'Every hour' : '每小时整点'
    return locale === 'en' ? `Hourly at :${pad2(m)}` : `每小时第 ${m} 分`
  }

  // 每 N 小时：0 */N * * *
  const everyHour = /^\*\/(\d+)$/.exec(hourStr)
  if (/^\d+$/.test(minStr) && everyHour && domStr === '*' && monthStr === '*' && dowStr === '*') {
    const n = Number(everyHour[1])
    const m = Number(minStr)
    if (m === 0) return locale === 'en' ? `Every ${n} hours` : `每 ${n} 小时`
    return locale === 'en' ? `Every ${n} hours at :${pad2(m)}` : `每 ${n} 小时（:${pad2(m)}）`
  }

  // 下面要求具体分钟与一个或多个具体小时
  let parsed
  try {
    parsed = parseCronExpression(normalized)
  } catch {
    return expr
  }

  if (parsed.minutes.size !== 1 || parsed.hours.size === 0 || parsed.hours.size > 6) {
    return expr
  }

  const minute = Array.from(parsed.minutes)[0]
  const hours = Array.from(parsed.hours).sort((a, b) => a - b)
  const timeText = hours.map((h) => formatHHMM(h, minute)).join(locale === 'en' ? ', ' : '、')

  // 每天
  if (parsed.domWildcard && parsed.dowWildcard && parsed.months.size === 12) {
    return locale === 'en' ? `Every day at ${timeText}` : `每天 ${timeText}`
  }

  // 每周指定星期
  if (parsed.domWildcard && !parsed.dowWildcard && parsed.months.size === 12) {
    const dowLabel = describeDowList(Array.from(parsed.daysOfWeek), locale)
    return locale === 'en' ? `${dowLabel} at ${timeText}` : `${dowLabel} ${timeText}`
  }

  // 每月几号
  if (!parsed.domWildcard && parsed.dowWildcard && parsed.months.size === 12) {
    const doms = Array.from(parsed.daysOfMonth).sort((a, b) => a - b)
    if (doms.length <= 6) {
      if (locale === 'en') {
        const dayStr = doms.map((d) => `day ${d}`).join(', ')
        return `Monthly on ${dayStr} at ${timeText}`
      }
      const dayStr = doms.map((d) => `${d} 号`).join('、')
      return `每月 ${dayStr} ${timeText}`
    }
  }

  return expr
}

function describeIntervalMs(intervalMs: number, locale: ScheduleLocale): string {
  if (intervalMs >= DAY_MS && intervalMs % DAY_MS === 0) {
    const d = intervalMs / DAY_MS
    return locale === 'en' ? (d === 1 ? 'Every 1 day' : `Every ${d} days`) : `每 ${d} 天`
  }
  if (intervalMs >= HOUR_MS && intervalMs % HOUR_MS === 0) {
    const h = intervalMs / HOUR_MS
    return locale === 'en' ? (h === 1 ? 'Every 1 hour' : `Every ${h} hours`) : `每 ${h} 小时`
  }
  if (intervalMs >= MINUTE_MS && intervalMs % MINUTE_MS === 0) {
    const m = intervalMs / MINUTE_MS
    return locale === 'en' ? (m === 1 ? 'Every 1 minute' : `Every ${m} minutes`) : `每 ${m} 分钟`
  }
  const s = Math.max(1, Math.round(intervalMs / 1000))
  return locale === 'en' ? (s === 1 ? 'Every 1 second' : `Every ${s} seconds`) : `每 ${s} 秒`
}

export function describeScheduleJob(
  job: Pick<ScheduleJob, 'kind' | 'cronExpr' | 'intervalMs' | 'runAt' | 'naturalExpr'>,
  locale: ScheduleLocale = 'zh-CN'
): string {
  if (job.kind === 'webhook') {
    return locale === 'en' ? 'Webhook only' : '仅 Webhook 触发'
  }
  if (job.kind === 'cron' && job.cronExpr) {
    const described = describeCronExpr(job.cronExpr, locale)
    if (described !== job.cronExpr) return described
    if (job.naturalExpr?.trim()) return job.naturalExpr.trim()
    return job.cronExpr
  }
  if (job.kind === 'interval' && typeof job.intervalMs === 'number' && job.intervalMs > 0) {
    return describeIntervalMs(job.intervalMs, locale)
  }
  if (job.kind === 'once' && typeof job.runAt === 'number' && Number.isFinite(job.runAt)) {
    const dt = formatDateTime(job.runAt, locale)
    return locale === 'en' ? `Once at ${dt}` : `单次 ${dt}`
  }
  if (job.naturalExpr?.trim()) return job.naturalExpr.trim()
  return locale === 'en' ? 'Scheduled' : '定时任务'
}
