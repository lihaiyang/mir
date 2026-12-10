#!/usr/bin/env node
/**
 * 定时任务自然语言解析、反向描述与 Cron 多次预测自动化自测。
 *
 * 覆盖：
 * 1. 中英文固定间隔（含每小时/每整点/每半小时/每N分钟/每N小时/每N天/每N秒）
 * 2. 每天/每日（含口语时段消歧、中文数字、点半/一刻/三刻、零点、多时间点同分合并）
 * 3. 工作日/周末（中英文 + 无时间默认 09:00）
 * 4. 每周指定星期（单星期、多星期、连写、范围、中英文、口语前缀）
 * 5. 每月几号（单日、多日、中英文）
 * 6. 一次性相对时间（分钟/小时/复合/半小时/N天后指定时间、中英文）
 * 7. 一次性绝对与相对日期（今天/今晚/明天/明早/后天/下周一/ISO/月日、中英文、已过时间报错）
 * 8. 直通 5 段 Cron 与 @daily 等预设
 * 9. 反向翻译 describeScheduleJob（中英文）与 computeNextCronRuns
 * 10. ScheduleStore 持久化 naturalExpr（创建/更新/清空）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-schedule-nl-test-'))

function bundle(relSrc, outName) {
  const esbuild = join(root, 'node_modules', '.bin', 'esbuild')
  const out = join(workDir, outName)
  execFileSync(
    esbuild,
    [
      join(root, relSrc),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${out}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
  return out
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function run() {
  const nlMod = await import(
    pathToFileURL(bundle('src/shared/scheduleNaturalLanguage.ts', 'scheduleNaturalLanguage.mjs')).href
  )
  const cronMod = await import(
    pathToFileURL(bundle('src/shared/scheduleCron.ts', 'scheduleCron.mjs')).href
  )
  const coreMod = await import(
    pathToFileURL(bundle('src/main/assistant/schedulerCore.ts', 'schedulerCore.mjs')).href
  )

  const { parseNaturalSchedule, describeScheduleJob, NATURAL_SCHEDULE_EXAMPLES } = nlMod
  const { computeNextCronRuns } = cronMod
  const { ScheduleStore } = coreMod

  // 固定基准时间：2026-04-20 10:00:00（周一）本地时间
  const BASE_NOW = new Date(2026, 3, 20, 10, 0, 0, 0).getTime()

  // 1. 固定间隔 & 每小时
  const intervalCases = [
    ['每5分钟', 'interval', 5 * 60_000],
    ['每隔30分钟', 'interval', 30 * 60_000],
    ['每半小时', 'interval', 30 * 60_000],
    ['每2小时', 'interval', 2 * 3_600_000],
    ['每两小时', 'interval', 2 * 3_600_000],
    ['每30秒', 'interval', 30_000],
    ['每隔3天', 'interval', 3 * 86_400_000],
    ['every 5 minutes', 'interval', 5 * 60_000],
    ['every 30 mins', 'interval', 30 * 60_000],
    ['every half hour', 'interval', 30 * 60_000],
    ['every 2 hours', 'interval', 2 * 3_600_000],
    ['every 3 days', 'interval', 3 * 86_400_000]
  ]
  for (const [text, expectedKind, expectedMs] of intervalCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.kind, expectedKind, `kind for "${text}"`)
    assertEqual(res.intervalMs, expectedMs, `intervalMs for "${text}"`)
    assertEqual(res.nextRuns.length, 3, `nextRuns length for "${text}"`)
    assertEqual(res.nextRuns[0], BASE_NOW + expectedMs, `first nextRun for "${text}"`)
  }

  for (const hourlyText of ['每小时', '每整点', 'hourly', 'every hour']) {
    const res = parseNaturalSchedule(hourlyText, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${hourlyText}"`)
    assertEqual(res.kind, 'cron', `kind for "${hourlyText}"`)
    assertEqual(res.cronExpr, '0 * * * *', `cronExpr for "${hourlyText}"`)
  }

  // 2. 每天/每日 + 口语时段 + 中文数字 + 多时间点
  const dailyCases = [
    ['每天早上9点', '0 9 * * *'],
    ['每天 20:30', '30 20 * * *'],
    ['每日中午12点半', '30 12 * * *'],
    ['每天下午3点15分', '15 15 * * *'],
    ['每天下午三点一刻', '15 15 * * *'],
    ['每天晚上8点三刻', '45 20 * * *'],
    ['每天零点', '0 0 * * *'],
    ['每天早9点和晚6点', '0 9,18 * * *'],
    ['帮我定时每天的早上九点半', '30 9 * * *'],
    ['daily at 9am', '0 9 * * *'],
    ['every day at 20:30', '30 20 * * *'],
    ['daily at midnight', '0 0 * * *']
  ]
  for (const [text, expectedCron] of dailyCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.kind, 'cron', `kind for "${text}"`)
    assertEqual(res.cronExpr, expectedCron, `cronExpr for "${text}"`)
    assertEqual(res.nextRuns.length, 3, `nextRuns length for "${text}"`)
  }

  // 3. 工作日 / 周末（含无时间默认补 09:00）
  const workdayWeekendCases = [
    ['每个工作日早上9点', '0 9 * * 1-5'],
    ['每个工作日', '0 9 * * 1-5'],
    ['工作日 9:30', '30 9 * * 1-5'],
    ['周内下午6点', '0 18 * * 1-5'],
    ['每周末上午10点', '0 10 * * 0,6'],
    ['周末晚上8点', '0 20 * * 0,6'],
    ['every weekday at 9:30', '30 9 * * 1-5'],
    ['weekdays at 9am', '0 9 * * 1-5'],
    ['every weekend at 10am', '0 10 * * 0,6']
  ]
  for (const [text, expectedCron] of workdayWeekendCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.cronExpr, expectedCron, `cronExpr for "${text}"`)
  }
  const defaultTimeRes = parseNaturalSchedule('每个工作日', { now: BASE_NOW, locale: 'zh-CN' })
  assert(defaultTimeRes.ok && defaultTimeRes.summary.includes('09:00'), `summary should include 09:00: ${JSON.stringify(defaultTimeRes)}`)

  // 4. 每周指定星期
  const weeklyCases = [
    ['每周一早上9点', '0 9 * * 1'],
    ['每周一', '0 9 * * 1'],
    ['每周的周一9点半', '30 9 * * 1'],
    ['每周日晚上8点', '0 20 * * 0'],
    ['每周天 20:00', '0 20 * * 0'],
    ['每星期五下午5点', '0 17 * * 5'],
    ['每周一、三、五下午3点', '0 15 * * 1,3,5'],
    ['每周一三五 15:00', '0 15 * * 1,3,5'],
    ['每周二和周四 10:00', '0 10 * * 2,4'],
    ['每周一到周五 9点', '0 9 * * 1-5'],
    ['every monday at 9am', '0 9 * * 1'],
    ['every mon, wed, fri at 3pm', '0 15 * * 1,3,5'],
    ['every sunday at 8pm', '0 20 * * 0'],
    ['mon-fri at 9:30', '30 9 * * 1-5']
  ]
  for (const [text, expectedCron] of weeklyCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.cronExpr, expectedCron, `cronExpr for "${text}"`)
  }

  // 5. 每月几号
  const monthlyCases = [
    ['每月1号上午10点', '0 10 1 * *'],
    ['每月15日 14:00', '0 14 15 * *'],
    ['每月1号和15号 9:00', '0 9 1,15 * *'],
    ['每月十五日上午十点', '0 10 15 * *'],
    ['monthly on the 1st at 10am', '0 10 1 * *'],
    ['every month on day 15 at 14:00', '0 14 15 * *']
  ]
  for (const [text, expectedCron] of monthlyCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.cronExpr, expectedCron, `cronExpr for "${text}"`)
  }

  // 6. 一次性相对时间
  const relOnceCases = [
    ['10分钟后', BASE_NOW + 10 * 60_000],
    ['半小时后', BASE_NOW + 30 * 60_000],
    ['2小时后', BASE_NOW + 2 * 3_600_000],
    ['30秒后', BASE_NOW + 30_000],
    ['1小时30分钟后', BASE_NOW + 90 * 60_000],
    ['3天后上午9点', new Date(2026, 3, 23, 9, 0, 0, 0).getTime()],
    ['in 10 minutes', BASE_NOW + 10 * 60_000],
    ['in 2 hours', BASE_NOW + 2 * 3_600_000],
    ['in 1 hour 30 minutes', BASE_NOW + 90 * 60_000]
  ]
  for (const [text, expectedTs] of relOnceCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.kind, 'once', `kind for "${text}"`)
    assertEqual(res.runAt, expectedTs, `runAt for "${text}"`)
    assertEqual(res.nextRuns.length, 1, `nextRuns length for "${text}"`)
  }

  // 7. 一次性绝对/相对日期 + 已过时间报错
  const absOnceCases = [
    ['今天下午5点', new Date(2026, 3, 20, 17, 0, 0, 0).getTime()],
    ['今晚8点半', new Date(2026, 3, 20, 20, 30, 0, 0).getTime()],
    ['明天早上9点', new Date(2026, 3, 21, 9, 0, 0, 0).getTime()],
    ['明早9点', new Date(2026, 3, 21, 9, 0, 0, 0).getTime()],
    ['后天 14:30', new Date(2026, 3, 22, 14, 30, 0, 0).getTime()],
    ['下周一上午10点', new Date(2026, 3, 27, 10, 0, 0, 0).getTime()],
    ['2026-05-01 09:00', new Date(2026, 4, 1, 9, 0, 0, 0).getTime()],
    ['5月1日 9点', new Date(2026, 4, 1, 9, 0, 0, 0).getTime()],
    ['today at 5pm', new Date(2026, 3, 20, 17, 0, 0, 0).getTime()],
    ['tonight at 8:30pm', new Date(2026, 3, 20, 20, 30, 0, 0).getTime()],
    ['tomorrow at 9am', new Date(2026, 3, 21, 9, 0, 0, 0).getTime()]
  ]
  for (const [text, expectedTs] of absOnceCases) {
    const res = parseNaturalSchedule(text, { now: BASE_NOW })
    assert(res.ok, `Expected ok for "${text}", got ${JSON.stringify(res)}`)
    assertEqual(res.kind, 'once', `kind for "${text}"`)
    assertEqual(res.runAt, expectedTs, `runAt for "${text}"`)
  }

  // 已过时间（BASE_NOW 为 2026-04-20 10:00，今天早上 8 点已过）
  const pastRes = parseNaturalSchedule('今天早上8点', { now: BASE_NOW, locale: 'zh-CN' })
  assert(!pastRes.ok, 'Past time should return error')
  assertEqual(pastRes.code, 'past_time', 'past time error code')
  assert(pastRes.error.includes('已过'), `past time error message: ${pastRes.error}`)

  // 8. 直通 5 段 Cron & @daily
  const directCron = parseNaturalSchedule('0 9 * * 1-5', { now: BASE_NOW })
  assert(directCron.ok && directCron.kind === 'cron' && directCron.cronExpr === '0 9 * * 1-5', 'direct cron')
  assertEqual(directCron.nextRuns.length, 3, 'direct cron nextRuns')

  const presetCron = parseNaturalSchedule('@daily', { now: BASE_NOW })
  assert(presetCron.ok && presetCron.kind === 'cron' && presetCron.cronExpr === '0 0 * * *', '@daily preset')

  // 9. computeNextCronRuns 与 describeScheduleJob
  const runs = computeNextCronRuns('0 9 * * 1-5', 3, BASE_NOW)
  assertEqual(runs.length, 3, 'computeNextCronRuns count')
  assert(runs[0] < runs[1] && runs[1] < runs[2], 'computeNextCronRuns strictly increasing')

  assertEqual(describeScheduleJob({ kind: 'cron', cronExpr: '0 9 * * 1-5' }, 'zh-CN'), '每个工作日 09:00', 'describe zh workday')
  assertEqual(describeScheduleJob({ kind: 'cron', cronExpr: '0 9 * * 1-5' }, 'en'), 'Every weekday at 09:00', 'describe en workday')
  assertEqual(describeScheduleJob({ kind: 'cron', cronExpr: '0 10 1 * *' }, 'zh-CN'), '每月 1 号 10:00', 'describe zh monthly')
  assertEqual(describeScheduleJob({ kind: 'cron', cronExpr: '*/15 * * * *' }, 'zh-CN'), '每 15 分钟', 'describe zh every 15m')
  assertEqual(describeScheduleJob({ kind: 'interval', intervalMs: 2 * 3_600_000 }, 'en'), 'Every 2 hours', 'describe en interval')
  assertEqual(describeScheduleJob({ kind: 'webhook' }, 'zh-CN'), '仅 Webhook 触发', 'describe zh webhook')

  // 验证所有内置快捷示例都可解析成功
  for (const loc of ['zh-CN', 'en']) {
    for (const ex of NATURAL_SCHEDULE_EXAMPLES[loc]) {
      const r = parseNaturalSchedule(ex, { now: BASE_NOW, locale: loc })
      assert(r.ok, `Example "${ex}" (${loc}) failed: ${JSON.stringify(r)}`)
    }
  }

  // 10. ScheduleStore 持久化 naturalExpr 创建 / 更新 / 清空
  const storeDir = join(workDir, 'sched-store')
  const store = new ScheduleStore(storeDir, () => BASE_NOW)
  const created = store.create({
    name: '工作日早报',
    kind: 'cron',
    cronExpr: '0 9 * * 1-5',
    naturalExpr: '每个工作日早上9点',
    prompt: '汇总昨日状态'
  })
  assertEqual(created.naturalExpr, '每个工作日早上9点', 'created naturalExpr')

  // 重载持久化文件确认保留
  const reloadedStore = new ScheduleStore(storeDir, () => BASE_NOW)
  const reloaded = reloadedStore.get(created.id)
  assertEqual(reloaded?.naturalExpr, '每个工作日早上9点', 'reloaded naturalExpr')

  // 传空字符串清空 naturalExpr
  const cleared = reloadedStore.update(created.id, { naturalExpr: '' })
  assertEqual(cleared.naturalExpr, undefined, 'cleared naturalExpr')

  console.log('✅ schedule-natural-language-selftest passed all assertions!')
}

run()
  .catch((err) => {
    console.error('❌ schedule-natural-language-selftest failed:', err)
    process.exitCode = 1
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true })
  })
