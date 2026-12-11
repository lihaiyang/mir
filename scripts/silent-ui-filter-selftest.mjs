#!/usr/bin/env node
/**
 * silent-ui-filter:selftest — 桌面端主会话聊天界面 `__SILENT__` 过滤与剥离自测。
 *
 * 覆盖三层，全部在纯 Node 里跑，不启动 Electron：
 *   1. 纯函数层：`src/shared/silentTurn.ts` 的 `isExplicitSilentMarkerText` 与
 *      `stripExplicitSilentMarkerLines`（纯 `__SILENT__`、`SILENT`、`(__SILENT__)`、
 *      混合文本「已完成。\n__SILENT__」、以及正常含 silent 单词的句子不误伤）。
 *   2. 渲染层：用 Vite SSR 真实编译 + 渲染 `ChatMessage.vue`，验证：
 *      - 非流式混合文本 `已完成。\n__SILENT__` 不会把 `__SILENT__` 渲染成 `<strong>SILENT</strong>`；
 *      - 非流式纯 `__SILENT__` 剥离后无文本残留；
 *      - 流式 `streaming: true` 期间正常句子不被提前截断。
 *   3. 轮次分组/过滤回归守卫：验证 `AcpChatTab.vue` 与 `stores/acp.ts` 的源码结构：
 *      - `AcpChatTab.vue` 中 `isEmptyAgentItem` 复用 `isExplicitSilentMarkerText` / `stripExplicitSilentMarkerLines`，
 *        在保留思考/工具步骤条（`buildStepsBlock` / `background`）的同时隐藏静默气泡；
 *      - `stores/acp.ts` 在 `prompt-end` 时对本轮已结束流式的 `AgentChatItem` 执行剥离并在为空时移除。
 *
 * 运行：node scripts/silent-ui-filter-selftest.mjs（或 npm run silent-ui-filter:selftest）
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
const failures = []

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

async function testSharedSilentTurn(load) {
  const {
    isExplicitSilentMarkerText,
    stripExplicitSilentMarkerLines,
    isSilentBackgroundPlaceholderText
  } = await load('/src/shared/silentTurn.ts')

  // 纯显式静默标记识别
  check('识别 __SILENT__', isExplicitSilentMarkerText('__SILENT__') === true)
  check('识别 SILENT', isExplicitSilentMarkerText('SILENT') === true)
  check('识别 (__SILENT__)', isExplicitSilentMarkerText('(__SILENT__)') === true)
  check('识别多行 __SILENT__\\n__SILENT__', isExplicitSilentMarkerText('__SILENT__\n__SILENT__') === true)
  check('识别反引号包裹 `__SILENT__`', isExplicitSilentMarkerText('`__SILENT__`') === true)

  // 正常句子不误杀
  check('正常含 silent 句子不误杀', isExplicitSilentMarkerText('the mode is silent now') === false)
  check('混合文本不整段判为纯静默', isExplicitSilentMarkerText('已完成。\n__SILENT__') === false)
  check('空串返回 false', isExplicitSilentMarkerText('   ') === false)

  // 剥离行测试
  eq('剥离纯 __SILENT__ → 空串', stripExplicitSilentMarkerLines('__SILENT__'), '')
  eq('剥离纯 SILENT → 空串', stripExplicitSilentMarkerLines('SILENT'), '')
  eq('剥离 (__SILENT__) → 空串', stripExplicitSilentMarkerLines('(__SILENT__)'), '')
  eq('混合文本仅保留正文', stripExplicitSilentMarkerLines('已完成。\n__SILENT__'), '已完成。')
  eq('前后都有正文保留中间段落', stripExplicitSilentMarkerLines('第一段\n__SILENT__\n第二段'), '第一段\n第二段')
  eq('正常含 silent 的句子原样保留', stripExplicitSilentMarkerLines('The system stays silent on errors.'), 'The system stays silent on errors.')

  // 背景占位判断也覆盖显式静默标记
  check('isSilentBackgroundPlaceholderText 覆盖 __SILENT__', isSilentBackgroundPlaceholderText('__SILENT__') === true)
}

async function testChatMessageRender(load) {
  const ChatMessage = (await load('/src/renderer/src/components/center/acp/ChatMessage.vue')).default
  const zh = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))

  const render = async (item) => {
    const app = createSSRApp(ChatMessage, { item })
    app.use(
      createI18n({
        legacy: false,
        locale: 'zh-CN',
        fallbackLocale: 'zh-CN',
        messages: { 'zh-CN': zh, en }
      })
    )
    app.use(createPinia())
    return await renderToString(app)
  }

  const now = Date.now()

  // 1. 混合文本（非流式）：不应把 __SILENT__ 渲染为 <strong>SILENT</strong>
  const mixedHtml = await render({
    kind: 'agent',
    id: 'msg-mixed',
    at: now,
    text: '已完成。\n__SILENT__',
    streaming: false,
    replay: true
  })
  check('混合文本保留「已完成。」', mixedHtml.includes('已完成。'), mixedHtml)
  check('混合文本不渲染 <strong>SILENT</strong>', !/<strong>SILENT<\/strong>/i.test(mixedHtml), mixedHtml)
  check('混合文本不残留 __SILENT__', !mixedHtml.includes('__SILENT__'), mixedHtml)

  // 2. 纯静默标记（非流式）：剥离后无 <strong>SILENT</strong>
  const pureHtml = await render({
    kind: 'agent',
    id: 'msg-pure',
    at: now,
    text: '__SILENT__',
    streaming: false,
    replay: true
  })
  check('纯 __SILENT__ 不渲染 <strong>SILENT</strong>', !/<strong>SILENT<\/strong>/i.test(pureHtml), pureHtml)
  check('纯 __SILENT__ 不残留 SILENT 文本', !pureHtml.includes('SILENT'), pureHtml)

  // 3. 正常包含 silent 单词的句子不误伤
  const normalHtml = await render({
    kind: 'agent',
    id: 'msg-normal',
    at: now,
    text: 'The mode is silent now.',
    streaming: false,
    replay: true
  })
  check('正常含 silent 句子完整渲染', normalHtml.includes('The mode is silent now.'), normalHtml)

  // 4. 流式输出期间（streaming: true）刚输出一半的正常句子不误伤
  const streamingHtml = await render({
    kind: 'agent',
    id: 'msg-stream',
    at: now,
    text: '正在处理中',
    streaming: true,
    replay: false
  })
  check('流式输出中的正常句子不被隐藏', streamingHtml.includes('正在处理中'), streamingHtml)
}

function testSourceGuards() {
  const acpChatTabSrc = readFileSync(join(ROOT, 'src/renderer/src/components/center/AcpChatTab.vue'), 'utf8')
  const acpStoreSrc = readFileSync(join(ROOT, 'src/renderer/src/stores/acp.ts'), 'utf8')

  check(
    'AcpChatTab.vue 引入 isExplicitSilentMarkerText 与 stripExplicitSilentMarkerLines',
    acpChatTabSrc.includes('isExplicitSilentMarkerText') &&
      acpChatTabSrc.includes('stripExplicitSilentMarkerLines')
  )
  check(
    'AcpChatTab.vue isEmptyAgentItem 过滤显式静默标记（保留步骤条与后台折叠块）',
    /function isEmptyAgentItem[\s\S]*?isExplicitSilentMarkerText\(item\.text\)[\s\S]*?stripExplicitSilentMarkerLines\(item\.text\) === ''/.test(
      acpChatTabSrc
    )
  )
  check(
    'stores/acp.ts 在 prompt-end 中对结束流式的 AgentChatItem 执行 stripExplicitSilentMarkerLines 并移除空项',
    acpStoreSrc.includes('stripExplicitSilentMarkerLines(item.text)') &&
      acpStoreSrc.includes('state.items.splice(i, 1)')
  )
}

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

  try {
    console.log('silent-ui-filter:selftest')
    console.log('\n[1/3] 纯函数层 — shared/silentTurn.ts')
    await testSharedSilentTurn(load)
    console.log('\n[2/3] 渲染层 — ChatMessage.vue SSR')
    await testChatMessageRender(load)
    console.log('\n[3/3] 源码守卫 — AcpChatTab.vue & stores/acp.ts')
    testSourceGuards()
  } finally {
    await server.close()
  }

  console.log('')
  if (failures.length > 0) {
    console.error(`失败 (${failures.length}):\n- ${failures.join('\n- ')}`)
    process.exit(1)
  }
  console.log('全部通过！')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
