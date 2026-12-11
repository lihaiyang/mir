#!/usr/bin/env node
/**
 * message-time:selftest — 消息内联时间戳（替代旧 hover title 浮层）自测。
 *
 * 覆盖两层，全部在纯 Node 里跑，**不启动 Electron**（不抢焦点、不碰用户正在运行的
 * 实例与 profile）：
 *   1. 纯函数层：src/renderer/src/utils/messageTime.ts 的格式规则
 *      今天 HH:mm / 昨天 HH:mm / 今年更早 MM-DD HH:mm / 跨年 YYYY-MM-DD HH:mm。
 *   2. 渲染层：用 vite 的 SSR 管线真实编译 + 渲染 ChatMessage.vue（vue/server-renderer），
 *      断言 DOM 里
 *        - 用户/助手/思考/系统消息都带 .msg-time 时间戳节点，且文案符合规则；
 *        - 根节点**不再**有 title 属性（hover 浮层回归守卫）；
 *        - 关闭设置项 settings.showMessageTimestamps 后时间戳节点消失（立即生效）。
 *
 * 运行：node scripts/message-time-selftest.mjs（或 npm run message-time:selftest）
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { createI18n } from 'vue-i18n'
import { createPinia } from 'pinia'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const failures = []
const notes = []

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

function matches(name, actual, re) {
  check(name, typeof actual === 'string' && re.test(actual), `实际 ${JSON.stringify(actual)}，期望匹配 ${re}`)
}

/* ── 1. 纯函数层 ──────────────────────────────────────────────────────── */

async function testFormatter(load) {
  const { formatMessageTime, splitMessageTime } = await load('/src/renderer/src/utils/messageTime.ts')
  const now = new Date(2025, 5, 15, 14, 30, 0).getTime() // 2025-06-15 14:30 本地时间

  eq('今天 → HH:mm', formatMessageTime(new Date(2025, 5, 15, 9, 5, 0).getTime(), now, '昨天'), '09:05')
  eq('今天 0 点 → 00:00', formatMessageTime(new Date(2025, 5, 15, 0, 0, 0).getTime(), now, '昨天'), '00:00')
  eq('昨天 → 昨天 HH:mm', formatMessageTime(new Date(2025, 5, 14, 23, 59, 0).getTime(), now, '昨天'), '昨天 23:59')
  eq('昨天（跨月）→ 昨天 HH:mm', formatMessageTime(new Date(2025, 4, 31, 8, 1, 0).getTime(), new Date(2025, 5, 1, 12, 0, 0).getTime(), '昨天'), '昨天 08:01')
  eq('今年更早 → MM-DD HH:mm', formatMessageTime(new Date(2025, 0, 3, 7, 8, 0).getTime(), now, '昨天'), '01-03 07:08')
  eq('跨年 → YYYY-MM-DD HH:mm', formatMessageTime(new Date(2024, 11, 31, 22, 7, 0).getTime(), now, '昨天'), '2024-12-31 22:07')
  eq('昨天文案可本地化（en）', formatMessageTime(new Date(2025, 5, 14, 6, 0, 0).getTime(), now, 'Yesterday'), 'Yesterday 06:00')
  eq('非法时间戳 → 空串', formatMessageTime(0, now, '昨天'), '')
  eq('NaN → 空串', formatMessageTime(Number.NaN, now, '昨天'), '')

  const parts = splitMessageTime(new Date(2025, 5, 15, 9, 5, 0).getTime(), now)
  eq('splitMessageTime.bucket', parts && parts.bucket, 'today')
  eq('splitMessageTime.fullDate', parts && parts.fullDate, '2025-06-15')

  // 跨夏令时的「昨天」判定：美国 2025-03-09 夏令时切换，本地日长只有 23h。
  const dstNow = new Date(2025, 2, 9, 12, 0, 0).getTime()
  eq('夏令时切换日仍判定为昨天', formatMessageTime(new Date(2025, 2, 8, 23, 0, 0).getTime(), dstNow, '昨天'), '昨天 23:00')

  notes.push(`纯函数：9 组格式规则 + 夏令时边界断言`)
}

/* ── 2. 渲染层 ────────────────────────────────────────────────────────── */

function firstTagWithClass(html, cls) {
  const marker = `class="${cls}`
  const at = html.indexOf(marker)
  if (at < 0) return ''
  const start = html.lastIndexOf('<', at)
  const end = html.indexOf('>', at)
  return start >= 0 && end > start ? html.slice(start, end + 1) : ''
}

function textsByClass(html, cls) {
  const out = []
  const re = new RegExp(`<span[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([^<]*)</span>`, 'g')
  let m
  while ((m = re.exec(html)) !== null) out.push(m[1].trim().replace(/^·\s*/, ''))
  return out
}

async function testRender(load, render) {
  const nowStart = Date.now()
  const at = nowStart - 3 * MIN
  const items = {
    user: { kind: 'user', id: 'u1', at, text: '你好', delivery: 'delivered', disposition: 'started' },
    agent: { kind: 'agent', id: 'a1', at, text: '收到，我来处理。', streaming: false, durationMs: 1200 },
    thought: { kind: 'thought', id: 't1', at, text: '想一想', streaming: false, durationMs: 400 },
    notice: { kind: 'notice', id: 'n1', at, level: 'info', text: '会话已创建' }
  }

  const htmlByKind = {}
  for (const [kind, item] of Object.entries(items)) {
    htmlByKind[kind] = await render({ item })
  }
  const nowEnd = Date.now()
  const fmt = await load('/src/renderer/src/utils/messageTime.ts')
  const allowed = new Set([
    fmt.formatMessageTime(at, nowStart, '昨天'),
    fmt.formatMessageTime(at, nowEnd, '昨天')
  ])
  const expected = fmt.formatMessageTime(at, nowStart, '昨天')

  for (const kind of Object.keys(items)) {
    const html = htmlByKind[kind]
    const times = textsByClass(html, 'msg-time')
    check(`${kind}: 渲染出 1 个 .msg-time 节点`, times.length === 1, `实际 ${times.length} 个`)
    check(`${kind}: 时间文案符合格式规则`, times.length >= 1 && allowed.has(times[0]), `实际 ${JSON.stringify(times[0])}，期望 ${JSON.stringify(expected)}`)
    const rootTag = firstTagWithClass(html, 'chat-message')
    check(`${kind}: 根节点无 title 属性（hover 浮层已移除）`, !!rootTag && !/\stitle=/.test(rootTag), rootTag)
    check(`${kind}: 无遗留 hover 时间浮层 class`, !/hover-time|time-tooltip|message-time-tooltip/i.test(html))
  }

  // 设置项关闭 → 时间戳节点消失（响应式，立即生效）
  // 关键：后续用例共用同一个 pinia，模拟「真实运行中切换开关 → 已渲染的列表立即更新」。
  const settings = await load('/src/renderer/src/stores/settings.ts')
  const sharedPinia = createPinia()
  const store = settings.useSettingsStore(sharedPinia)
  eq('设置默认开启', store.settings.showMessageTimestamps, true)
  store.settings.showMessageTimestamps = false
  const htmlOff = await render({ item: items.agent }, sharedPinia)
  check('关闭设置项后 agent 无时间戳节点', textsByClass(htmlOff, 'msg-time').length === 0)
  const htmlOffUser = await render({ item: items.user }, sharedPinia)
  check('关闭设置项后 user 无时间戳节点', textsByClass(htmlOffUser, 'msg-time').length === 0)
  store.settings.showMessageTimestamps = true
  const htmlOn = await render({ item: items.agent }, sharedPinia)
  check('重新开启后时间戳节点恢复', textsByClass(htmlOn, 'msg-time').length === 1)

  notes.push('渲染层：user/agent/thought/notice 共 4 类消息 × (节点存在 + 格式 + 无 title + 设置开关联动)')
}

/* ── runner ───────────────────────────────────────────────────────────── */

async function main() {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: {
      alias: {
        '@': join(ROOT, 'src/renderer/src'),
        '@shared': join(ROOT, 'src/shared')
      }
    },
    server: { middlewareMode: true, watch: null, hmr: false }
  })

  const load = (id) => server.ssrLoadModule(id)

  const zh = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))

  const ChatMessage = (await load('/src/renderer/src/components/center/acp/ChatMessage.vue')).default

  // 每个用例一个全新 app 实例 + 独立 pinia，避免跨用例状态串味。
  const render = async (props, pinia = createPinia()) => {
    const app = createSSRApp(ChatMessage, props)
    app.use(
      createI18n({
        legacy: false,
        locale: 'zh-CN',
        fallbackLocale: 'zh-CN',
        messages: { 'zh-CN': zh, en }
      })
    )
    app.use(pinia)
    return await renderToString(app)
  }

  console.log('message-time:selftest')
  console.log('\n[1/2] 纯函数层 — formatMessageTime 规则')
  await testFormatter(load)
  console.log('\n[2/2] 渲染层 — ChatMessage.vue SSR（真实 SFC 编译）')
  await testRender(load, render)

  await server.close()

  console.log(`\n覆盖范围：\n  - ${notes.join('\n  - ')}`)
  if (failures.length) {
    console.error(`\n✗ 失败 ${failures.length} 项：`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('\n✓ message-time:selftest 全部通过')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
