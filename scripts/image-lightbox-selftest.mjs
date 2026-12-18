#!/usr/bin/env node
/**
 * image-lightbox:selftest — 会话图片 / 输入框贴图「点击放大查看」自测。
 *
 * 全部在纯 Node 里跑，**不启动 Electron**（不抢焦点、不碰用户正在运行的实例与 profile）：
 *   1. 契约层（SSR 真实 SFC 编译 + vue/server-renderer）：
 *        - ChatMessage 用户消息贴图渲染出可点击契约（data-image-zoom / role=button /
 *          tabindex=0 / aria-label），且 CSS 带 cursor: zoom-in；
 *        - ChatMessage 的 .markdown 容器点击绑定（不再直接绑 handleMarkdownLinkClick）；
 *        - ChatComposer 贴图缩略图带 data-image-zoom="composer" 且删除按钮为 @click.stop；
 *        - ImageLightbox 在 useImageLightbox().open() 后渲染遮罩（role=dialog /
 *          aria-modal / .image-lightbox-img），close() 后消失。
 *   2. 状态机层：useImageLightbox() 的 open/close/zoomBy/reset 与 0.5–5 倍夹取。
 *   3. 事件委托层：handleMarkdownImageClick 对 <img> / <a> / 纯文本三种 target 的
 *      返回值与 preventDefault 行为（img 命中 true，a 与文本 false），以及
 *      「图片在 <a> 里」时必须先命中图片（防止 [![alt](x.png)](https://…) 误开链接）。
 *
 * 运行：node scripts/image-lightbox-selftest.mjs（或 npm run image-lightbox:selftest）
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

/* ── 最小 DOM 桩：只为 handleMarkdownImageClick 的 closest() 服务 ─────────── */

function makeTarget({ tag, classes = [], alt = '', src = '', parents = [] }) {
  const node = {
    tagName: tag.toUpperCase(),
    alt,
    src,
    currentSrc: src,
    classList: { contains: (c) => classes.includes(c) },
    getAttribute: (n) => (n === 'src' ? src : null),
    closest(sel) {
      // 支持逗号分隔选择器（`'.markdown, .tool-text, .md-content, .message-body'`）。
      const parts = String(sel)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
      const selfTag = tag.toLowerCase()
      for (const want of parts) {
        if (want === selfTag) return node
        if (want.startsWith('.') && classes.includes(want.slice(1))) return node
      }
      for (const p of parents) {
        const hit = p.closest(sel)
        if (hit) return hit
      }
      return null
    }
  }
  return node
}

function makeEvent(target) {
  return {
    target,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {
      this.propagationStopped = true
    }
  }
}

/* ── 1. 状态机 ─────────────────────────────────────────────────────────── */

async function testStateMachine(load) {
  const mod = await load('/src/renderer/src/composables/useImageLightbox.ts')
  const { state, open, close, zoomBy, reset } = mod.useImageLightbox()

  eq('初始 visible=false', state.visible, false)

  open('data:image/png;base64,AAA', 'shot.png')
  eq('open 后 visible=true', state.visible, true)
  eq('open 记录 src', state.src, 'data:image/png;base64,AAA')
  eq('open 记录 alt', state.alt, 'shot.png')
  eq('open 后 scale 归 1', state.scale, 1)

  zoomBy(0.25)
  eq('zoomBy(+0.25)', state.scale, 1.25)
  zoomBy(100)
  eq('放大夹取到上限 5', state.scale, mod.IMAGE_LIGHTBOX_MAX_SCALE)
  zoomBy(-100)
  eq('缩小夹取到下限 0.5', state.scale, mod.IMAGE_LIGHTBOX_MIN_SCALE)
  reset()
  eq('reset 回到 1', state.scale, 1)

  eq('imageLightboxIsOpen() 与 state 同步', mod.imageLightboxIsOpen(), true)
  close()
  eq('close 后 visible=false', state.visible, false)
  eq('close 清空 src', state.src, '')
  eq('imageLightboxIsOpen() 同步为 false', mod.imageLightboxIsOpen(), false)

  open('', 'empty')
  eq('空 src 不打开', state.visible, false)

  notes.push('状态机：open/close/zoomBy/reset + 0.5–5 倍夹取 + 空 src 拒绝')
}

/* ── 2. 渲染层 ─────────────────────────────────────────────────────────── */

function firstTagWithClass(html, cls) {
  const marker = `class="${cls}`
  const at = html.indexOf(marker)
  if (at < 0) return ''
  const start = html.lastIndexOf('<', at)
  const end = html.indexOf('>', at)
  return start >= 0 && end > start ? html.slice(start, end + 1) : ''
}

function tagsWithClass(html, cls) {
  const out = []
  const re = new RegExp(`<[a-zA-Z][^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, 'g')
  let m
  while ((m = re.exec(html)) !== null) out.push(m[0])
  return out
}

async function testRender(load, renderChatMessage, renderComposer, renderLightbox) {
  /* ChatMessage：用户消息贴图 */
  const userItem = {
    kind: 'user',
    id: 'u1',
    at: Date.now(),
    text: '看图',
    delivery: 'delivered',
    disposition: 'started',
    images: [{ data: 'AAA', mimeType: 'image/png', name: 'shot.png' }]
  }
  const html = await renderChatMessage({ item: userItem })
  const imgTags = tagsWithClass(html, 'user-image')
  check('user 消息渲染出 1 个 .user-image', imgTags.length === 1, `实际 ${imgTags.length} 个`)
  const tag = imgTags[0] || ''
  check('user-image 带 data-image-zoom 契约', /data-image-zoom="message"/.test(tag), tag)
  check('user-image 带 role="button"', /role="button"/.test(tag), tag)
  check('user-image 带 tabindex="0"', /tabindex="0"/.test(tag), tag)
  check('user-image 带 aria-label（图片预览）', /aria-label="图片预览"/.test(tag), tag)
  check('user-image 的 src 是 data URL', /src="data:image\/png;base64,AAA"/.test(tag), tag)

  /* ChatMessage：agent 消息 .markdown 容器存在（事件委托宿主） */
  const agentHtml = await renderChatMessage({
    item: { kind: 'agent', id: 'a1', at: Date.now(), text: '![shot](data:image/png;base64,AAA)', streaming: false }
  })
  check('.markdown 容器渲染出来（图片点击委托宿主）', /class="markdown"/.test(agentHtml))
  check('Markdown 图片仍由 markdown-it 输出（img + loading=lazy）', /<img[^>]*loading="lazy"[^>]*>/.test(agentHtml), agentHtml.slice(0, 300))

  /* ChatComposer：贴图缩略图契约（静态断言：模板与样式里的契约位） */
  const composerSrc = readFileSync(
    join(ROOT, 'src/renderer/src/components/center/acp/ChatComposer.vue'),
    'utf8'
  )
  check('composer 缩略图带 data-image-zoom="composer"', /data-image-zoom="composer"/.test(composerSrc))
  check('composer 缩略图 @click 调 openImage', /class="composer-image-thumb"[\s\S]{0,200}@click="openImage\(idx\)"/.test(composerSrc))
  check('composer 删除按钮 @click.stop（不冒泡触发放大）', /@click\.stop="removeImage\(idx\)"/.test(composerSrc))
  check('composer 缩略图 CSS 带 cursor: zoom-in', /\.composer-image-thumb \{[\s\S]*?cursor: zoom-in;/.test(composerSrc))

  /* ChatMessage / ToolCallCard 的事件委托接线（静态断言） */
  const chatMessageSrc = readFileSync(
    join(ROOT, 'src/renderer/src/components/center/acp/ChatMessage.vue'),
    'utf8'
  )
  const toolCardSrc = readFileSync(
    join(ROOT, 'src/renderer/src/components/center/acp/ToolCallCard.vue'),
    'utf8'
  )
  check('ChatMessage .markdown 绑 handleAgentClick（而非直接 handleMarkdownLinkClick）',
    /class="markdown"[\s\S]{0,300}@click="handleAgentClick"/.test(chatMessageSrc))
  check('ChatMessage handleAgentClick 先判图片', /handleMarkdownImageClick\(event\)\) return/.test(chatMessageSrc))
  check('ChatMessage .user-image CSS 带 cursor: zoom-in', /\.user-image \{[\s\S]*?cursor: zoom-in;/.test(chatMessageSrc))
  check('ToolCallCard .tool-text 绑 handleToolTextClick',
    /class="tool-text"[\s\S]{0,300}@click="handleToolTextClick"/.test(toolCardSrc))
  check('ToolCallCard handleToolTextClick 先判图片', /handleMarkdownImageClick\(event\)\) return/.test(toolCardSrc))

  /* ImageLightbox：关闭态不渲染，open() 后渲染遮罩（Teleport 内容在 SSR 里落到 ctx.teleports） */
  const htmlClosed = await renderLightbox()
  check('关闭态不渲染遮罩', !/image-lightbox/.test(htmlClosed), htmlClosed.slice(0, 200))

  const lb = await load('/src/renderer/src/composables/useImageLightbox.ts')
  lb.useImageLightbox().open('data:image/png;base64,AAA', 'shot.png')
  const htmlOpen = await renderLightbox()
  check('open() 后渲染 .image-lightbox 遮罩', /class="image-lightbox"/.test(htmlOpen), htmlOpen.slice(0, 200))
  check('遮罩 role="dialog" + aria-modal="true"', /role="dialog"/.test(htmlOpen) && /aria-modal="true"/.test(htmlOpen))
  check('渲染 .image-lightbox-img 且 src 为传入值', /class="image-lightbox-img"[^>]*src="data:image\/png;base64,AAA"/.test(htmlOpen), htmlOpen.slice(0, 400))
  check('提示文案为纯文字（ESC 关闭 · 滚轮缩放）', /image-lightbox-hint[^>]*>ESC 关闭 · 滚轮缩放</.test(htmlOpen), htmlOpen.slice(0, 400))
  check('遮罩内没有任何按钮/工具栏（用户偏好：轻量纯文字）', !/<button/.test(htmlOpen) && /image-lightbox-img/.test(htmlOpen))

  const lbSrc = readFileSync(
    join(ROOT, 'src/renderer/src/components/ui/ImageLightbox.vue'),
    'utf8'
  )
  check('遮罩 Teleport 到 body', /<Teleport to="body">/.test(lbSrc))
  check('遮罩显式 z-index: 3000', /z-index: 3000;/.test(lbSrc))
  check('点遮罩关闭（@click.self）', /@click\.self="close"/.test(lbSrc))
  check('滚轮缩放（@wheel.prevent）', /@wheel\.prevent="onWheel"/.test(lbSrc))
  check('图片自适应 max-width 92vw / max-height 92vh / object-fit contain',
    /max-width: 92vw;/.test(lbSrc) && /max-height: 92vh;/.test(lbSrc) && /object-fit: contain;/.test(lbSrc))
  check('破图降级为一行纯文字（imageUnavailable）', /imageUnavailable/.test(lbSrc))

  lb.useImageLightbox().close()
  const htmlClosedAgain = await renderLightbox()
  check('close() 后遮罩消失', !/image-lightbox/.test(htmlClosedAgain))

  /* App.vue 接线（静态断言） */
  const appSrc = readFileSync(join(ROOT, 'src/renderer/src/App.vue'), 'utf8')
  check('App.vue 挂载 <ImageLightbox />', /<ImageLightbox \/>/.test(appSrc))
  check('App.vue handleGlobalKey 开头 imageLightboxIsOpen() 短路',
    /function handleGlobalKey\(e: KeyboardEvent\) \{[\s\S]{0,400}if \(imageLightboxIsOpen\(\)\) return/.test(appSrc))

  notes.push(
    '渲染层：user-image 点击契约 × 6 项 + composer 缩略图契约 × 4 项 + ChatMessage/ToolCallCard 事件委托接线 × 5 项 + ImageLightbox 遮罩 × 12 项'
  )
}

/* ── 3. 事件委托层 ─────────────────────────────────────────────────────── */

async function testImageClick(load) {
  const { handleMarkdownImageClick } = await load('/src/renderer/src/utils/markdownLink.ts')
  const { useImageLightbox } = await load('/src/renderer/src/composables/useImageLightbox.ts')
  const { state, close } = useImageLightbox()

  /* img 在 .markdown 里 → 命中 */
  const markdownHost = makeTarget({ tag: 'div', classes: ['markdown'] })
  const img = makeTarget({
    tag: 'img',
    alt: 'shot',
    src: 'data:image/png;base64,AAA',
    parents: [markdownHost]
  })
  const evImg = makeEvent(img)
  eq('img 命中返回 true', handleMarkdownImageClick(evImg), true)
  eq('img 命中 preventDefault', evImg.defaultPrevented, true)
  eq('img 命中 stopPropagation', evImg.propagationStopped, true)
  eq('img 命中打开 lightbox', state.visible, true)
  eq('lightbox src 取 img.currentSrc/src', state.src, 'data:image/png;base64,AAA')
  eq('lightbox alt 取 img.alt', state.alt, 'shot')
  close()

  /* img 在 .tool-text 里 → 命中 */
  const toolHost = makeTarget({ tag: 'div', classes: ['tool-text'] })
  const toolImg = makeTarget({ tag: 'img', src: 'https://x/a.png', parents: [toolHost] })
  const evTool = makeEvent(toolImg)
  eq('tool-text 里的 img 命中返回 true', handleMarkdownImageClick(evTool), true)
  eq('tool-text img 打开 lightbox', state.visible, true)
  close()

  /* img 不在消息容器里（favicon / 二维码等）→ 不接管 */
  const strayImg = makeTarget({ tag: 'img', src: 'https://x/favicon.ico' })
  const evStray = makeEvent(strayImg)
  eq('容器外的 img 不接管（返回 false）', handleMarkdownImageClick(evStray), false)
  eq('容器外的 img 不打开 lightbox', state.visible, false)

  /* <a> target → 未命中，交给 handleMarkdownLinkClick */
  const link = makeTarget({ tag: 'a', classes: ['md-file-ref'], parents: [markdownHost] })
  const evLink = makeEvent(link)
  eq('a target 返回 false', handleMarkdownImageClick(evLink), false)
  eq('a target 不 preventDefault', evLink.defaultPrevented, false)
  eq('a target 不打开 lightbox', state.visible, false)

  /* 纯文本 target → 未命中 */
  const textNode = makeTarget({ tag: 'span', parents: [markdownHost] })
  const evText = makeEvent(textNode)
  eq('纯文本 target 返回 false', handleMarkdownImageClick(evText), false)
  eq('纯文本 target 不 preventDefault', evText.defaultPrevented, false)

  /* 图片被链接包裹（[![alt](x.png)](https://…)）：img 优先于 a */
  const anchorHost = makeTarget({ tag: 'a', parents: [markdownHost] })
  const nestedImg = makeTarget({ tag: 'img', src: 'https://x/a.png', parents: [anchorHost] })
  const evNested = makeEvent(nestedImg)
  eq('a > img 命中图片（返回 true）', handleMarkdownImageClick(evNested), true)
  eq('a > img 打开 lightbox 而非跳链接', state.visible, true)
  close()

  notes.push('事件委托：img(.markdown/.tool-text) 命中 + a > img 优先 + a/文本/容器外 img 均不接管')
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
  const ImageLightbox = (await load('/src/renderer/src/components/ui/ImageLightbox.vue')).default

  const makeApp = (component, props, pinia = createPinia()) => {
    const app = createSSRApp(component, props)
    app.use(
      createI18n({
        legacy: false,
        locale: 'zh-CN',
        fallbackLocale: 'zh-CN',
        messages: { 'zh-CN': zh, en }
      })
    )
    app.use(pinia)
    return app
  }

  const renderChatMessage = (props) => renderToString(makeApp(ChatMessage, props))
  // Teleport to="body" 的内容在 SSR 里不进主串，而是落到 ctx.teleports.body。
  const renderLightbox = async () => {
    const ctx = {}
    const main = await renderToString(makeApp(ImageLightbox, {}), ctx)
    return `${main}${ctx.teleports?.body ?? ''}`
  }

  console.log('image-lightbox:selftest')

  console.log('\n[1/3] 状态机 — useImageLightbox()')
  await testStateMachine(load)

  console.log('\n[2/3] 渲染层 — ChatMessage / ChatComposer / ImageLightbox')
  await testRender(load, renderChatMessage, null, renderLightbox)

  console.log('\n[3/3] 事件委托 — handleMarkdownImageClick')
  await testImageClick(load)

  await server.close()

  console.log(`\n覆盖范围：\n  - ${notes.join('\n  - ')}`)
  if (failures.length) {
    console.error(`\n✗ 失败 ${failures.length} 项：`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('\n✓ image-lightbox:selftest 全部通过')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
