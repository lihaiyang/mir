#!/usr/bin/env node
/**
 * icon-system:selftest — 图标系统（SiteIcon / monogram / 图标风格设置 / favicon 兜底抓取）纯函数断言。
 *
 * 不启动 Electron：用 esbuild 把三个零依赖模块打成 cjs 再用 Node 实跑：
 *   - src/renderer/src/utils/siteIcon.ts（monogram / 配色 / isPersistableFavicon / 取图标缓存）
 *   - src/shared/iconStyle.ts（图标风格与网页图标来源的归一化）
 *   - src/shared/siteFavicon.ts（favicon 请求地址 / 魔数嗅探 / 体积闸）
 * 外加源码级断言（单一实现 + 隐私红线）：
 *   - 全仓只允许一份 monogram 实现（BrowserPanel 不得再留本地副本）；
 *   - 不得出现任何第三方 favicon 服务地址；
 *   - Icon.vue 的 svg 默认属性与图标表数量不变（不走「把 svg 属性改死」的路子）；
 *   - 图标风格由 <html data-icon-style> + main.css 驱动。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-icon-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function bundle(entry, outName) {
  const outFile = join(work, outName)
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [join(root, entry), '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function walkFiles(dir, exts) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkFiles(full, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(full)
  }
  return out
}

try {
  const siteIcon = bundle('src/renderer/src/utils/siteIcon.ts', 'siteIcon.cjs')
  const iconStyle = bundle('src/shared/iconStyle.ts', 'iconStyle.cjs')
  const siteFavicon = bundle('src/shared/siteFavicon.ts', 'siteFavicon.cjs')
  const iconsMod = bundle('src/renderer/src/components/ui/icons.ts', 'icons.cjs')
  const iconTint = bundle('src/renderer/src/components/ui/iconTint.ts', 'iconTint.cjs')

  /* ── 1. monogram 纯函数 ─────────────────────────────────────────────── */
  console.log('\n[1] monogram / 配色')
  check('firstGlyph 取首字符并大写', siteIcon.firstGlyph('github.com') === 'G')
  check('firstGlyph 支持 CJK', siteIcon.firstGlyph('知乎') === '知')
  check('firstGlyph 空输入返回空串', siteIcon.firstGlyph('') === '' && siteIcon.firstGlyph(undefined) === '')

  check('monogramColor 同 seed 稳定', siteIcon.monogramColor('github.com') === siteIcon.monogramColor('github.com'))
  check(
    'monogramColor 落在 BADGE_PALETTE 内',
    siteIcon.BADGE_PALETTE.includes(siteIcon.monogramColor('github.com')) &&
      siteIcon.BADGE_PALETTE.includes(siteIcon.monogramColor('news.ycombinator.com'))
  )
  check('BADGE_PALETTE 为 8 色', siteIcon.BADGE_PALETTE.length === 8)
  // 同一站点（www 有无）→ 同一配色（seed 走 extractHostname，本身去 www）
  check(
    'monogramColor 忽略 www 前缀',
    siteIcon.monogramColor(siteIcon.extractHostname('https://www.example.com/a')) ===
      siteIcon.monogramColor(siteIcon.extractHostname('https://example.com/b'))
  )

  check('urlMonogram 标题优先（BrowserPanel 旧行为不变）', siteIcon.urlMonogram('Hacker News', 'https://news.ycombinator.com') === 'H')
  check('urlMonogram 标题===url 时退回主机名', siteIcon.urlMonogram('https://example.com', 'https://example.com') === 'E')
  check('bookmarkMonogram 标题优先', siteIcon.bookmarkMonogram({ title: 'Docs', url: 'https://x.dev' }) === 'D')
  check('bookmarkMonogram 无标题退回 URL', siteIcon.bookmarkMonogram({ url: 'https://x.dev' }) === 'H')

  check('siteMonogram 主机名首字母优先', siteIcon.siteMonogram('https://www.github.com/a/b', 'GitHub') === 'G')
  check('siteMonogram 主机名取不到退回标题', siteIcon.siteMonogram('about:blank', 'Blank Page') === 'B')
  check('siteMonogram 都没有返回空串（交给 globe 图标）', siteIcon.siteMonogram('', '') === '')

  check('hostnameOf 只认 http(s)', siteIcon.hostnameOf('https://a.com/x') === 'a.com' && siteIcon.hostnameOf('file:///tmp/x') === '')
  check('originOf 只认 http(s)', siteIcon.originOf('https://a.com:8443/x?y=1') === 'https://a.com:8443' && siteIcon.originOf('data:text/html,x') === '')

  /* ── 2. favicon 请求地址：只能站点自身 origin ─────────────────────────── */
  console.log('\n[2] favicon 地址构造（只允许站点自身 origin）')
  check('faviconUrlFor 拼 /favicon.ico', siteIcon.faviconUrlFor('https://example.com/a/b?c=1') === 'https://example.com/favicon.ico')
  check('faviconUrlFor 保留端口', siteIcon.faviconUrlFor('http://127.0.0.1:5173/x') === 'http://127.0.0.1:5173/favicon.ico')
  check('faviconUrlFor 拒绝 data:', siteIcon.faviconUrlFor('data:text/html,<h1>x') === '')
  check('faviconUrlFor 拒绝 file:', siteIcon.faviconUrlFor('file:///etc/passwd') === '')
  check('faviconRequestUrl（主进程侧）同样只认 http(s)', siteFavicon.faviconRequestUrl('https://example.com/x') === 'https://example.com/favicon.ico' && siteFavicon.faviconRequestUrl('javascript:alert(1)') === '')
  check('faviconHostOf 取小写 host', siteFavicon.faviconHostOf('https://Example.COM/x') === 'example.com')

  /* ── 3. isPersistableFavicon ─────────────────────────────────────────── */
  console.log('\n[3] isPersistableFavicon（持久化体积纪律）')
  check('http 通过', siteIcon.isPersistableFavicon('http://a.com/favicon.ico') === true)
  check('https 通过', siteIcon.isPersistableFavicon('https://a.com/icon.png?v=2') === true)
  check('data: 拒绝', siteIcon.isPersistableFavicon('data:image/png;base64,iVBORw0KGgo=') === false)
  check('blob: 拒绝', siteIcon.isPersistableFavicon('blob:https://a.com/uuid') === false)
  check('file: 拒绝', siteIcon.isPersistableFavicon('file:///tmp/favicon.ico') === false)
  check('javascript: 拒绝', siteIcon.isPersistableFavicon('javascript:alert(1)') === false)
  check('空串 / 非字符串拒绝', siteIcon.isPersistableFavicon('') === false && siteIcon.isPersistableFavicon(null) === false && siteIcon.isPersistableFavicon(123) === false)
  check('超长 URL 拒绝（防存档膨胀）', siteIcon.isPersistableFavicon('https://a.com/' + 'x'.repeat(4000)) === false)
  check('isRenderableFavicon 允许 http(s) 与 data:image', siteIcon.isRenderableFavicon('https://a.com/x.ico') && siteIcon.isRenderableFavicon('data:image/png;base64,AAA') && !siteIcon.isRenderableFavicon('javascript:1'))

  /* ── 4. 图标风格 / 网页图标来源的默认值与回退 ─────────────────────────── */
  console.log('\n[4] 图标风格 setting 默认值与回退')
  check('ICON_STYLES 三档', JSON.stringify(iconStyle.ICON_STYLES) === JSON.stringify(['line', 'bold', 'framed']))
  check('iconStyle 默认 line（缺省）', iconStyle.normalizeIconStyle(undefined) === 'line')
  check('iconStyle 脏值回退 line', iconStyle.normalizeIconStyle('neon') === 'line' && iconStyle.normalizeIconStyle(42) === 'line' && iconStyle.normalizeIconStyle('') === 'line')
  check('iconStyle 接受 bold / framed', iconStyle.normalizeIconStyle('bold') === 'bold' && iconStyle.normalizeIconStyle('framed') === 'framed')
  check('DEFAULT_ICON_STYLE === line', iconStyle.DEFAULT_ICON_STYLE === 'line')
  check('SITE_ICON_MODES 两档', JSON.stringify(iconStyle.SITE_ICON_MODES) === JSON.stringify(['favicon', 'monogram']))
  check('siteIconMode 默认 favicon（缺省）', iconStyle.normalizeSiteIconMode(undefined) === 'favicon')
  check('siteIconMode 脏值回退 favicon', iconStyle.normalizeSiteIconMode('auto') === 'favicon' && iconStyle.normalizeSiteIconMode(null) === 'favicon')
  check('siteIconMode 接受 monogram', iconStyle.normalizeSiteIconMode('monogram') === 'monogram')

  const settingsSrc = read('src/renderer/src/stores/settings.ts')
  check('settings store 落两个新字段并带默认值', /iconStyle:\s*'line'/.test(settingsSrc) && /siteIconMode:\s*'favicon'/.test(settingsSrc))
  check('settings.load 归一化脏值', /normalizeIconStyle\(/.test(settingsSrc) && /normalizeSiteIconMode\(/.test(settingsSrc))
  check('applyTheme 写 data-icon-style 根级属性', /setAttribute\('data-icon-style'/.test(settingsSrc))

  const mainCss = read('src/renderer/src/assets/main.css')
  check('framed 用圆角底板（data-icon-style=framed）', /\[data-icon-style='framed'\] \.mir-icon[\s\S]{0,200}border-radius/.test(mainCss))
  check('图标粗细不再由 CSS 覆写（改由 <Icon> 传 lucide stroke-width prop）', !/data-icon-style='bold'\] \.mir-icon/.test(mainCss) && !/stroke-width:\s*2\.25/.test(mainCss))

  /* ── 4b. 图标配色（neutral / soft） ───────────────────────────────────── */
  console.log('\n[4b] 图标配色 setting')
  check('ICON_TINTS 两档', JSON.stringify(iconStyle.ICON_TINTS) === JSON.stringify(['neutral', 'soft']))
  check('iconTint 默认 neutral（缺省）', iconStyle.normalizeIconTint(undefined) === 'neutral' && iconStyle.DEFAULT_ICON_TINT === 'neutral')
  check('iconTint 脏值回退 neutral', iconStyle.normalizeIconTint('rainbow') === 'neutral' && iconStyle.normalizeIconTint(7) === 'neutral')
  check('iconTint 接受 soft', iconStyle.normalizeIconTint('soft') === 'soft')
  check('settings store 落 iconTint 默认值并归一化', /iconTint:\s*'neutral'/.test(settingsSrc) && /normalizeIconTint\(/.test(settingsSrc))
  check('applyTheme 写 data-icon-tint 根级属性', /setAttribute\('data-icon-tint'/.test(settingsSrc))
  check('main.css 有 neutral / soft 两套图标配色规则', /\[data-icon-tint='neutral'\] \.mir-icon/.test(mainCss) && /\[data-icon-tint='soft'\] \.mir-icon/.test(mainCss))
  check('中性/柔和都在主题变量层（color-mix + --icon-lift / --icon-hue-mix）', /--icon-lift-mix/.test(mainCss) && /--icon-lift:/.test(mainCss) && /--icon-hue-mix/.test(mainCss) && /color-mix\(in srgb, var\(--icon-lift\) var\(--icon-lift-mix\), currentColor\)/.test(mainCss) && /color-mix\(in srgb, var\(--icon-hue, var\(--icon-lift\)\) var\(--icon-hue-mix\), currentColor\)/.test(mainCss))
  check('柔和彩色不改写 accent 选中态（不设 color，只混 stroke）', !/\[data-icon-tint='soft'\][\s\S]{0,200}color:/.test(mainCss))
  check('六组语义色相在亮/暗两套里都有定义', ['nav', 'dev', 'action', 'file', 'ai', 'status'].every((g) => {
    const dark = new RegExp('-{2}icon-hue-' + g + ':\\s*#[0-9a-f]{6}')
    return (mainCss.match(new RegExp(dark, 'g')) || []).length >= 2
  }))

  /* ── 5. favicon 魔数嗅探与体积闸 ──────────────────────────────────────── */
  console.log('\n[5] favicon 内容校验（魔数 + 64KB 上限）')
  const ico = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00])
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const html = new TextEncoder().encode('<!doctype html><html><body>404</body></html>')
  check('识别 ICO', siteFavicon.sniffFaviconType(ico)?.ext === 'ico')
  check('识别 PNG', siteFavicon.sniffFaviconType(png)?.mime === 'image/png')
  check('识别 JPEG', siteFavicon.sniffFaviconType(jpg)?.ext === 'jpg')
  check('识别 SVG', siteFavicon.sniffFaviconType(svg)?.ext === 'svg')
  check('HTML 错误页被拒绝', siteFavicon.sniffFaviconType(html) === null)
  check('空内容被拒绝', siteFavicon.sniffFaviconType(new Uint8Array(0)) === null)
  const big = new Uint8Array(siteFavicon.FAVICON_MAX_BYTES + 1)
  big.set(png, 0)
  check('超过 64KB 被拒绝', siteFavicon.isUsableFaviconPayload(big) === null)
  check('上限常量 64KB / 200 条 / 超时 2.5s / 失败抑制 24h', siteFavicon.FAVICON_MAX_BYTES === 64 * 1024 && siteFavicon.FAVICON_MAX_ENTRIES === 200 && siteFavicon.FAVICON_TIMEOUT_MS === 2500 && siteFavicon.FAVICON_FAILURE_TTL_MS === 24 * 60 * 60 * 1000)

  /* ── 6. 渲染侧取图标缓存（IPC 去重 + 只传 origin） ─────────────────────── */
  console.log('\n[6] 渲染侧 favicon 取用（去重 / 只传 origin / 静默降级）')
  const calls = []
  globalThis.electronAPI = {
    fetchSiteFavicon: async (u) => {
      calls.push(u)
      return 'https://cdn.example.com/favicon.ico'
    }
  }
  siteIcon.clearSiteFaviconMemo()
  const r1 = await siteIcon.requestSiteFavicon('https://example.com/deep/path?x=1')
  const r2 = await siteIcon.requestSiteFavicon('https://example.com/other')
  check('返回主进程给的图标', r1 === 'https://cdn.example.com/favicon.ico' && r2 === r1)
  check('同 origin 只请求一次 IPC', calls.length === 1, JSON.stringify(calls))
  check('传给主进程的是 origin（不是整串 URL）', calls[0] === 'https://example.com', String(calls[0]))

  globalThis.electronAPI = { fetchSiteFavicon: async () => { throw new Error('boom') } }
  siteIcon.clearSiteFaviconMemo()
  const r3 = await siteIcon.requestSiteFavicon('https://fail.example.com/x')
  check('主进程失败时静默返回 null', r3 === null)

  globalThis.electronAPI = { fetchSiteFavicon: async () => 'data:text/html,<script>1</script>' }
  siteIcon.clearSiteFaviconMemo()
  const r4 = await siteIcon.requestSiteFavicon('https://bad.example.com/x')
  check('非图片结果被丢弃（返回 null）', r4 === null)

  delete globalThis.electronAPI
  siteIcon.clearSiteFaviconMemo()
  const r5 = await siteIcon.requestSiteFavicon('https://no-bridge.example.com/x')
  check('没有 IPC 桥时静默返回 null', r5 === null)
  const r6 = await siteIcon.requestSiteFavicon('about:blank')
  check('非 http(s) 页面不发请求', r6 === null)

  /* ── 7. 单一实现 + 隐私红线（源码级） ─────────────────────────────────── */
  console.log('\n[7] 单一实现与隐私红线')
  const siteIconSrc = read('src/renderer/src/utils/siteIcon.ts')
  const panelSrc = read('src/renderer/src/components/center/BrowserPanel.vue')
  check('BADGE_PALETTE 只在 siteIcon.ts 定义', /export const BADGE_PALETTE/.test(siteIconSrc) && !/BADGE_PALETTE\s*=\s*\[/.test(panelSrc))
  check('BrowserPanel 不再自带 monogramColor 实现', !/function monogramColor/.test(panelSrc) && /monogramColor/.test(panelSrc))
  check('BrowserPanel 不再自带 urlMonogram 实现', !/function urlMonogram/.test(panelSrc))
  check('extractHostname 只有一份实现（siteIcon.ts）', !/function extractHostname/.test(read('src/renderer/src/stores/browserHistory.ts')))

  const siteIconVue = read('src/renderer/src/components/ui/SiteIcon.vue')
  check('SiteIcon 回退链三级：img → monogram → globe', /site-icon-img/.test(siteIconVue) && /site-icon-mono/.test(siteIconVue) && /name="globe"/.test(siteIconVue))
  check('SiteIcon 的 img 带 referrerpolicy=no-referrer', /referrerpolicy="no-referrer"/.test(siteIconVue))
  check('SiteIcon 有 @error 降级', /@error=/.test(siteIconVue))
  check('SiteIcon 遵守 siteIconMode=monogram（不联网）', /mode\.value !== 'favicon'/.test(siteIconVue))

  const leftPane = read('src/renderer/src/components/left/LeftPane.vue')
  const leftItemRow = read('src/renderer/src/components/left/LeftItemRow.vue')
  /**
   * 「行内真的用 <SiteIcon> 渲染网页/浏览器行」的判据（v0.3.160 起行模板在 LeftItemRow.vue）。
   * 必须同时满足：① 真的 import 了 SiteIcon 组件；② 模板里有一个 <SiteIcon …> 标签，
   * 且它带 `v-if="view.isSite"` 与 favicon 种子（不是只在注释里提一嘴）。
   * 旧判据 /SiteIcon/.test(leftPane) 只靠注释就能通过 —— 注释先剥掉再判，且必须命中真实标签。
   */
  const rendersSiteIconRows = (src) => {
    const code = src.replace(/<!--[\s\S]*?-->/g, '') // 注释不算命中
    if (!/import\s+SiteIcon\s+from\s+['"]\.\.\/ui\/SiteIcon\.vue['"]/.test(code)) return false
    const tag = /<SiteIcon\b[^>]*>/.exec(code)
    if (!tag) return false
    return /\sv-if="view\.isSite"/.test(tag[0]) && /:favicon="view\.siteFavicon"/.test(tag[0])
  }
  check(
    '左栏 webpage/browser 行走 SiteIcon（LeftItemRow.vue 真实渲染：import + <SiteIcon v-if="view.isSite">）',
    rendersSiteIconRows(leftItemRow),
    'LeftItemRow.vue 必须 import SiteIcon 并在模板里以 v-if="view.isSite" 渲染'
  )
  check(
    '反证：LeftPane.vue 里只提到 SiteIcon 的注释/函数名不算命中',
    rendersSiteIconRows(leftPane) === false && /SiteIcon/.test(leftPane),
    'LeftPane.vue 只剩注释与 isSiteRow() 判定，没有 <SiteIcon> 标签 —— 旧判据会靠注释通过'
  )
  check(
    '反证（变异）：删掉 LeftItemRow 的 <SiteIcon> 标签后，同一条判据必须变红',
    (() => {
      const mutated = leftItemRow.replace(/<SiteIcon\b[^>]*\/>/, '')
      return mutated !== leftItemRow && rendersSiteIconRows(mutated) === false
    })(),
    '变异未生效（模板形态已变）'
  )
  check(
    'LeftItemRow 仍由 LeftPane 的 isSiteRow() 判定哪些行是网页/浏览器',
    /isSite: isSiteRow\(item\)/.test(leftPane)
  )
  // v0.3.160 侧栏改版：插件行拆到 LeftPluginRow.vue，底板类名 left-global-icon → left-plugin-icon；
  // LeftPane 仍负责判定（isEmojiIcon → view.isEmoji）。
  const leftPluginRow = read('src/renderer/src/components/left/LeftPluginRow.vue')
  check(
    '左栏插件全局视图 emoji 套圆角底板',
    /isEmojiIcon/.test(leftPane) &&
      /isEmoji: isEmojiIcon\(gv\.icon\)/.test(leftPane) &&
      /\.left-plugin-icon\.is-emoji/.test(leftPluginRow),
    'emoji 底板规则应在 LeftPluginRow.vue 的 .left-plugin-icon.is-emoji'
  )

  // 左栏底部「插件」入口（直达扩展管理）：
  // 按钮存在 + 用 plugin 图标 + 图标尺寸与设置按钮一致（16px），
  // 且点击走统一的 openPluginManager()（不自己 dispatch 事件 / 不拼 settingsRoute）。
  const pluginsBtnMatch = /<button[^>]*class="left-plugins-btn"[\s\S]*?<\/button>/.exec(leftPane)
  const pluginsBtn = pluginsBtnMatch ? pluginsBtnMatch[0] : ''
  check(
    '左栏底部有插件按钮（left-plugins-btn + plugin 图标 16px）',
    !!pluginsBtn && /name="plugin"/.test(pluginsBtn) && /:size="16"/.test(pluginsBtn),
    '未找到 left-plugins-btn 或其图标'
  )
  check(
    '左栏底部插件按钮同时有 title 与 aria-label',
    /\s:title="[^"]+"/.test(pluginsBtn) && /\s:aria-label="[^"]+"/.test(pluginsBtn)
  )
  check(
    '守卫：左栏底部插件按钮点击走 openPluginManager()（不是 openSettings / dispatchEvent）',
    /@click="openPluginManager\(\)"/.test(pluginsBtn) &&
      !/@click="openSettings/.test(pluginsBtn) &&
      !/dispatchEvent/.test(pluginsBtn) &&
      /import \{[^}]*\bopenPluginManager\b[^}]*\} from '\.\.\/\.\.\/composables\/useGlobalActions'/.test(leftPane)
  )
  const tabBar = read('src/renderer/src/components/center/TabBar.vue')
  check('TabBar browser 标签走 SiteIcon（种子 tab.browserUrl）', /tab\.type === 'browser'/.test(tabBar) && /tab\.browserUrl/.test(tabBar) && /SiteIcon/.test(tabBar))

  const browserTab = read('src/renderer/src/components/center/BrowserTab.vue')
  check('BrowserTab webview 监听 page-favicon-updated', /@page-favicon-updated="onFaviconUpdated"/.test(browserTab))
  check('BrowserTab favicon 写 webPageStore / tabStore / browserHistory', /webPageStore\.setFavicon/.test(browserTab) && /tabStore\.updateTab[\s\S]{0,160}favicon/.test(browserTab) && /browserHistoryStore\.updateMetadata\(activeUrl, \{ favicon \}\)/.test(browserTab))
  check('BrowserTab 写 store 前过 isPersistableFavicon', /isPersistableFavicon\(raw\)/.test(browserTab))
  check('BrowserPanel favicon 上报同样过 isPersistableFavicon', /isPersistableFavicon\(favicon\)/.test(panelSrc))

  check('webPageStore 有 favicon 字段与 setFavicon', /favicon\?: string/.test(read('src/renderer/src/stores/webPages.ts')) && /async function setFavicon/.test(read('src/renderer/src/stores/webPages.ts')))
  check('Tab 模型有 favicon 字段', /favicon\?: string/.test(read('src/renderer/src/stores/tabs.ts')))

  const mainFavicon = read('src/main/siteFavicon.ts')
  check('主进程 favicon 走 net.fetch（defaultSession 代理）', /net\.fetch\(/.test(mainFavicon))
  check('主进程有磁盘缓存（favicon-cache + sha1）', /favicon-cache/.test(mainFavicon) && /createHash\('sha1'\)/.test(mainFavicon))
  check('主进程有超时（AbortSignal.timeout）', /AbortSignal\.timeout\(/.test(mainFavicon))
  check('主进程有失败抑制（24h 不再请求）', /suppressHost|isSuppressed/.test(mainFavicon) && /FAVICON_FAILURE_TTL_MS/.test(mainFavicon))
  check('IPC 已注册 site:fetchFavicon', /ipcMain\.handle\('site:fetchFavicon'/.test(mainFavicon) && /registerSiteFaviconIpc\(\)/.test(read('src/main/ipc.ts')))
  check('preload 暴露 fetchSiteFavicon', /fetchSiteFavicon/.test(read('src/preload/index.ts')) && /fetchSiteFavicon/.test(read('src/renderer/env.d.ts')))

  // 隐私红线：全仓不得出现第三方 favicon 服务地址
  const forbidden = [
    /google\.com\/s2\/favicons/i,
    /icons\.duckduckgo\.com/i,
    /favicon\.im/i,
    /gstatic\.com\/favicon/i,
    /favicon\.yandex/i,
    /icon\.horse/i,
    /api\.favicongrabber/i,
    /favicon\.io/i
  ]
  const srcFiles = walkFiles(join(root, 'src'), ['.ts', '.vue', '.css', '.json', '.mjs', '.js'])
  const hits = []
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8')
    for (const re of forbidden) {
      if (re.test(text)) hits.push(`${file.replace(root + '/', '')} ~ ${re}`)
    }
  }
  check('全仓无第三方 favicon 服务地址', hits.length === 0, hits.join('; '))

  /* ── 8. Icon.vue 未被改死 ─────────────────────────────────────────────── */
  console.log('\n[8] Icon.vue / icons.ts 未被改动默认属性')
  const iconVue = read('src/renderer/src/components/ui/Icon.vue')
  check('Icon.vue 内联兜底 svg 仍为 24 网格 / currentColor / 1.75', /viewBox="0 0 24 24"/.test(iconVue) && /stroke="currentColor"/.test(iconVue) && /:stroke-width="strokeWidth"/.test(iconVue))
  check('Icon.vue 默认 stroke-width 压回 1.75，bold 才 2.25', /iconStyle\.value === 'bold' \? 2\.25 : 1\.75/.test(iconVue))
  check('Icon.vue 走 lucide 适配层（name 语义不变）', /lucideIcons\[props\.name\]/.test(iconVue) && /<component[\s\S]{0,80}:is="lucideComp"/.test(iconVue))
  check('Icon.vue 仍保留 emoji 兜底与内联 svg 兜底', /mir-icon-emoji/.test(iconVue) && /v-else-if="isSvg"/.test(iconVue))
  const iconsTs = read('src/renderer/src/components/ui/icons.ts')
  const iconCount = (iconsTs.match(/^\s{2}'?[a-z-]+'?:\s*'/gm) || []).length
  check('图标表仍 ≥ 74 个（新增只加不删）', iconCount >= 74, `count=${iconCount}`)
  check('新增 panel-top 供工具栏复用', /'panel-top':/.test(iconsTs))

  const wsToolbar = read('src/renderer/src/components/acp/WorkspaceChatToolbar.vue')
  const remotePanel = read('src/renderer/src/components/center/RemotePanel.vue')
  check('WorkspaceChatToolbar 4 处 16 网格 svg 已换成 <Icon>', !/<svg/.test(wsToolbar))
  check('RemotePanel 重复的 4 处 svg 已换成 <Icon>', /<Icon name="panel-left"/.test(remotePanel) && /<Icon name="folder"/.test(remotePanel) && /<Icon name="bookmark"/.test(remotePanel) && /<Icon name="panel-top"/.test(remotePanel))
  check('RemotePanel 不再有 16 网格 stroke-width=1.3 的重复 svg', !/viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3"/.test(remotePanel))

  /* ── 9. Lucide 适配层（映射完整 / 按需引入 / 组件名真实存在） ───────────── */
  console.log('\n[9] Lucide 适配层')
  const iconNames = Object.keys(iconsMod.iconDefs)
  const lucideSrc = read('src/renderer/src/components/ui/lucideIcons.ts')
  const importBlock = (lucideSrc.match(/import\s*\{([\s\S]*?)\}\s*from\s*'lucide-vue-next'/) || [])[1] || ''
  const imported = importBlock
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  check('lucideIcons.ts 用具名 import（非 import * 整包）', imported.length >= 75 && !/^\s*import\s*\*\s*as\s/m.test(lucideSrc))
  check('lucideIcons.ts 从 lucide-vue-next 取图标', /from 'lucide-vue-next'/.test(lucideSrc))
  check('全仓只有 lucideIcons.ts 引 lucide-vue-next', (() => {
    const files = walkFiles(join(root, 'src'), ['.ts', '.vue'])
    const hits = files.filter((f) => /from 'lucide-vue-next'/.test(readFileSync(f, 'utf8')))
    return hits.length === 1 && hits[0].endsWith('components/ui/lucideIcons.ts')
  })())

  const mapBody = (lucideSrc.match(/export const lucideIcons[\s\S]*?=\s*\{([\s\S]*?)\n\}/) || [])[1] || ''
  const mapEntries = [...mapBody.matchAll(/^\s{2}'?([a-z0-9-]+)'?:\s*([A-Za-z0-9_]+),?$/gm)].map((m) => [m[1], m[2]])
  const mappedNames = mapEntries.map(([n]) => n)
  const mappedComps = mapEntries.map(([, c]) => c)
  check('映射表规模与图标表一致（75/75）', mapEntries.length === iconNames.length && iconNames.every((n) => mappedNames.includes(n)), `entries=${mapEntries.length} icons=${iconNames.length}`)
  check('映射表没有多余/拼错的 name', mappedNames.every((n) => iconNames.includes(n)))
  check('映射到的组件全部在具名 import 里', mappedComps.every((c) => imported.includes(c)))
  const lucideDts = readFileSync(join(root, 'node_modules/lucide-vue-next/dist/lucide-vue-next.d.ts'), 'utf8')
  const notInLucide = imported.filter((c) => !new RegExp('declare const ' + c + '\\b').test(lucideDts))
  check('所有 import 的组件在 lucide 包里真实存在（无拼错）', notInLucide.length === 0, notInLucide.join(','))

  // 语义分组覆盖：每个图标都能拿到色相（柔和彩色模式不留白）
  const missingGroup = iconNames.filter((n) => !iconTint.iconHueVarOf(n))
  check('每个图标都有语义分组（柔和彩色不留白）', missingGroup.length === 0, missingGroup.join(','))
  check('未知 name 返回空串（退回中性提升色）', iconTint.iconHueVarOf('not-a-real-icon') === '')
  check('分组变量名指向 main.css 里定义的 --icon-hue-*', iconTint.iconHueVarOf('terminal') === 'var(--icon-hue-dev)' && /--icon-hue-dev:/.test(read('src/renderer/src/assets/main.css')))

  /* ── 10. 站点字母底板配色板（低饱和 / 亮暗两套 / 与 CSS 同步 / 对比度） ── */
  console.log('\n[10] monogram 配色板')
  const darkPalette = siteIcon.BADGE_PALETTE_DARK
  const lightPalette = siteIcon.BADGE_PALETTE_LIGHT
  check('暗/亮两套各 8 色，且与令牌表等长', darkPalette.length === 8 && lightPalette.length === 8 && siteIcon.BADGE_PALETTE.length === 8)
  check('令牌形式为 var(--site-badge-N)', siteIcon.BADGE_PALETTE.every((t, i) => t === `var(--site-badge-${i})`))
  check('hex 格式合法', [...darkPalette, ...lightPalette].every((h) => /^#[0-9a-f]{6}$/.test(h)))
  check('暗/亮两套内部无重复色', new Set(darkPalette).size === 8 && new Set(lightPalette).size === 8)

  const lumOf = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const whiteContrast = (hex) => 1.05 / (lumOf(hex) + 0.05)
  const darkMin = Math.min(...darkPalette.map(whiteContrast))
  const lightMin = Math.min(...lightPalette.map(whiteContrast))
  check('暗色板白字对比度 ≥ 4.2（旧板最低 2.15）', darkMin >= 4.2, 'min=' + darkMin.toFixed(2))
  check('亮色板白字对比度 ≥ 5.0', lightMin >= 5.0, 'min=' + lightMin.toFixed(2))
  const satOf = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    const mx = Math.max(r, g, b)
    const mn = Math.min(r, g, b)
    const l = (mx + mn) / 2
    if (mx === mn) return 0
    return (mx - mn) / (1 - Math.abs(2 * l - 1))
  }
  const maxSat = Math.max(...[...darkPalette, ...lightPalette].map(satOf))
  check('配色板低饱和（HSL S ≤ 60%，无刺眼纯色）', maxSat <= 0.6, 'maxS=' + maxSat.toFixed(2))

  // CSS 与 JS 副本必须逐色一致（改一处忘另一处就红灯）
  const paletteCss = read('src/renderer/src/assets/main.css')
  const cssVarsOf = (block) => [...block.matchAll(/--site-badge-(\d):\s*(#[0-9a-f]{6})/g)].map((m) => m[2])
  const cssLightBlock = paletteCss.slice(paletteCss.indexOf("html[data-theme='light']", paletteCss.indexOf('--site-badge-0')))
  const cssLight = cssVarsOf(cssLightBlock.slice(0, cssLightBlock.indexOf('}')))
  const cssDarkSlice = cssVarsOf(paletteCss.slice(paletteCss.indexOf('--site-badge-0') - 200, paletteCss.indexOf("html[data-theme='light']", paletteCss.indexOf('--site-badge-0'))))
  check('main.css 暗色 --site-badge-* 与 JS 暗色板一致', JSON.stringify(cssDarkSlice) === JSON.stringify(darkPalette), JSON.stringify(cssDarkSlice))
  check('main.css 亮色 --site-badge-* 与 JS 亮色板一致', JSON.stringify(cssLight) === JSON.stringify(lightPalette), JSON.stringify(cssLight))
  check('monogram 令牌带主题切换（html[data-theme=light] 覆盖）', /html\[data-theme='light'\][\s\S]{0,400}--site-badge-0/.test(paletteCss))
} catch (err) {
  failed++
  console.error('  FAIL  脚本异常:', err?.stack || err)
} finally {
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\nicon-system:selftest  passed=${passed} failed=${failed}`)
process.exit(failed === 0 ? 0 : 1)
