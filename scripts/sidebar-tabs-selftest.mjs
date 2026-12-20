#!/usr/bin/env node
/**
 * 左侧栏「项目 / 插件 Tab + 固定区 + 紧凑行 + 插件搜索」回归闸。
 *
 * 覆盖：
 *   1. sidebarModel.ts 纯函数（esbuild 打包后在 node 里直接断言）
 *      - normalizePinnedPluginIds / filterGlobalViews / pinnedGlobalViews /
 *        unpinnedGlobalViews / togglePinnedId
 *   2. 源码锚定（LeftPane.vue / LeftItemRow.vue / LeftPluginRow.vue）
 *      - 固定区在 Tab 栏之前；Mirai 行不渲染图钉节点
 *      - Tab 纯文字（无胶囊 / 无边框 / 无底色），选中 = text-primary + 600 + 1.5px accent 下划线
 *      - 紧凑行 26px；旧 padding-right 68/39 让位逻辑已删除
 *      - 插件行无 hairline 边框；副标题仅在有状态时渲染
 *      - 搜索框只在插件 Tab 出现
 *   3. 变异自证：把紧凑行高改回 32px，同一断言必须变红
 *   4. 持久化通道：projects store 里 pinnedPlugins 走 storeGet/storeSet（非 localStorage）
 *   5. 命令面板：loader.ts 给未被任何命令覆盖的全局视图自动补「打开插件面板」命令
 *   6. i18n：新增 key 在中英两份 locale 都存在
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-sidebar-tabs-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name} -> ${err?.message || err}`)
  }
}

const read = (rel) => readFileSync(join(root, rel), 'utf8')

/** 把纯 TS 模块用 esbuild 打成 cjs 后 require（运行时断言之用） */
const bundleToCjs = (rel, outName) => {
  const outFile = join(work, outName)
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [join(root, rel), '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
    { cwd: root, stdio: 'pipe' }
  )
  return outFile
}

/** 取 src 里 startMarker 之后、endMarker 之前的一段（找不到则返回 null） */
function sliceBetween(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker)
  if (a < 0) return null
  const b = src.indexOf(endMarker, a + startMarker.length)
  if (b < 0) return null
  return src.slice(a, b)
}

/** 取某个 CSS 选择器的规则块（从 `selector {` 到匹配的第一个 `}`，支持一层嵌套） */
function cssBlock(src, selector) {
  const start = src.indexOf(`\n${selector} {`)
  if (start < 0) return null
  let i = src.indexOf('{', start)
  let depth = 0
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return null
}

try {
  /* ───────────────────────── 1. 纯函数 ───────────────────────── */
  const out = join(work, 'sidebarModel.cjs')
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, 'src/renderer/src/components/left/sidebarModel.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${out}`
    ],
    { cwd: root, stdio: 'pipe' }
  )
  const model = require(out)

  check('1a normalizePinnedPluginIds：非数组 → []', () => {
    assert.deepEqual(model.normalizePinnedPluginIds(null), [])
    assert.deepEqual(model.normalizePinnedPluginIds(undefined), [])
    assert.deepEqual(model.normalizePinnedPluginIds('mir-mail'), [])
    assert.deepEqual(model.normalizePinnedPluginIds({ 0: 'mir-mail' }), [])
  })

  check('1b normalizePinnedPluginIds：只收字符串 + 去空白 + 去空 + 去重（保序）', () => {
    const raw = ['mir-mail', '  ', 42, null, ' mir-rss ', 'mir-mail', '', 'mir-rss']
    assert.deepEqual(model.normalizePinnedPluginIds(raw), ['mir-mail', 'mir-rss'])
  })

  check('1c normalizePinnedPluginIds：给了 knownIds 时丢弃失效 id', () => {
    const raw = ['mir-mail', 'plugin-removed', 'mir-rss']
    assert.deepEqual(model.normalizePinnedPluginIds(raw, ['mir-mail', 'mir-rss']), ['mir-mail', 'mir-rss'])
  })

  const views = [
    { id: 'mir-mail', label: 'Mail', subtitle: '收发邮件' },
    { id: 'mir-todo', label: '待办', subtitle: 'Todo' },
    { id: 'mir-games', label: '游戏', subtitle: 'Games' },
    { id: 'mir-weather', label: 'Weather', subtitle: '天气' }
  ]

  check('2a filterGlobalViews：空查询返回等值拷贝', () => {
    const res = model.filterGlobalViews(views, '   ')
    assert.deepEqual(res, views)
    assert.notEqual(res, views)
  })

  check('2b filterGlobalViews：按 label / subtitle / id 子串匹配（大小写不敏感）', () => {
    assert.deepEqual(model.filterGlobalViews(views, 'todo').map((v) => v.id), ['mir-todo'])
    assert.deepEqual(model.filterGlobalViews(views, '收发').map((v) => v.id), ['mir-mail'])
    assert.deepEqual(model.filterGlobalViews(views, 'WEATHER').map((v) => v.id), ['mir-weather'])
    assert.deepEqual(model.filterGlobalViews(views, 'mir-t').map((v) => v.id), ['mir-todo'])
    assert.deepEqual(model.filterGlobalViews(views, 'zzz'), [])
  })

  check('2c pinnedGlobalViews：按 pinnedIds 顺序渲染，失效 id 静默跳过', () => {
    const res = model.pinnedGlobalViews(views, ['mir-games', 'not-installed', 'mir-mail'])
    assert.deepEqual(res.map((v) => v.id), ['mir-games', 'mir-mail'])
  })

  check('2d unpinnedGlobalViews：排除已固定 + 叠加搜索过滤（保持注册顺序）', () => {
    assert.deepEqual(
      model.unpinnedGlobalViews(views, ['mir-todo']).map((v) => v.id),
      ['mir-mail', 'mir-games', 'mir-weather']
    )
    assert.deepEqual(
      model.unpinnedGlobalViews(views, ['mir-todo'], 'mail').map((v) => v.id),
      ['mir-mail']
    )
    assert.deepEqual(model.unpinnedGlobalViews(views, ['mir-todo'], 'todo'), [])
  })

  check('2e togglePinnedId：新固定置顶（unshift），取消固定回原位', () => {
    assert.deepEqual(model.togglePinnedId([], 'a'), ['a'])
    assert.deepEqual(model.togglePinnedId(['b', 'c'], 'a'), ['a', 'b', 'c'])
    assert.deepEqual(model.togglePinnedId(['a', 'b', 'c'], 'b'), ['a', 'c'])
    const src = ['b', 'c']
    model.togglePinnedId(src, 'a')
    assert.deepEqual(src, ['b', 'c'], '不得原地改入参')
  })

  /* ───────────────────────── 2. 源码锚定 ───────────────────────── */
  const paneSrc = read('src/renderer/src/components/left/LeftPane.vue')
  const itemRowSrc = read('src/renderer/src/components/left/LeftItemRow.vue')
  const pluginRowSrc = read('src/renderer/src/components/left/LeftPluginRow.vue')

  check('3a 固定区 .left-pinned 在模板里，且排在 Tab 栏 .left-tabbar 之前', () => {
    const tpl = paneSrc.slice(0, paneSrc.indexOf('<script setup'))
    const pinned = tpl.indexOf('class="left-pinned"')
    const tabbar = tpl.indexOf('class="left-tabbar"')
    const list = tpl.indexOf('v-if="sidebarTab === \'projects\'" class="item-list"')
    assert.ok(pinned > 0, '未找到 .left-pinned')
    assert.ok(tabbar > pinned, 'Tab 栏必须在固定区之后')
    assert.ok(list > tabbar, '列表必须在 Tab 栏之后')
  })

  check('3b Mirai 行不生成图钉节点（不是 CSS 隐藏）', () => {
    const block = sliceBetween(paneSrc, 'class="left-remote-wrap"', '<!-- 已固定的项目')
    assert.ok(block && block.length > 200, '未定位到 Mirai 行模板块')
    for (const needle of ['item-pin-btn', 'left-plugin-pin', 'togglePin', 'togglePluginPin', 'pinToTop']) {
      assert.ok(!block.includes(needle), `Mirai 行里不应出现 ${needle}`)
    }
  })

  check('3c Tab 纯文字：left-tab 无边框/无底色，未选中 faint，选中 text-primary + 600 + 1.5px accent 下划线', () => {
    const base = cssBlock(paneSrc, '.left-tab')
    assert.ok(base, '未找到 .left-tab 规则')
    assert.ok(/background:\s*transparent/.test(base), '.left-tab 必须 background: transparent')
    assert.ok(/border:\s*none/.test(base), '.left-tab 必须 border: none')
    assert.ok(/color:\s*var\(--text-faint\)/.test(base), '.left-tab 未选中必须是 --text-faint')
    const active = cssBlock(paneSrc, '.left-tab.active')
    assert.ok(active && /color:\s*var\(--text-primary\)/.test(active), '选中态必须是 --text-primary')
    assert.ok(active && /font-weight:\s*600/.test(active), '选中态必须 600')
    const underline = cssBlock(paneSrc, '.left-tab.active::after')
    assert.ok(underline && /height:\s*1\.5px/.test(underline) && /background:\s*var\(--accent\)/.test(underline), '下划线必须 1.5px accent')
    assert.ok(!/border-radius:\s*var\(--radius-pill\);\s*background:\s*var\(--bg-/.test(base), 'Tab 不得做成胶囊')
  })

  check('3d 紧凑行：26px / padding 3px 10px / margin 1px 2px 1px 8px / gap 8px（项目行与插件行同规格）', () => {
    const item = cssBlock(itemRowSrc, '.left-item')
    assert.ok(item, '未找到 .left-item')
    assert.ok(/min-height:\s*26px/.test(item), '.left-item 必须 min-height 26px')
    assert.ok(/padding:\s*3px 10px/.test(item), '.left-item 必须 padding: 3px 10px')
    assert.ok(/margin:\s*1px 2px 1px 8px/.test(item), '.left-item 必须 margin: 1px 2px 1px 8px')
    assert.ok(/gap:\s*8px/.test(item), '.left-item 必须 gap: 8px')
    const plugin = cssBlock(pluginRowSrc, '.left-plugin-item')
    assert.ok(plugin, '未找到 .left-plugin-item')
    assert.ok(/min-height:\s*26px/.test(plugin) && /padding:\s*3px 10px/.test(plugin) && /margin:\s*1px 2px 1px 8px/.test(plugin) && /gap:\s*8px/.test(plugin), '插件行规格必须与项目行一致')
    // 图标底板 20→18
    assert.ok(/width:\s*18px;\s*\n\s*height:\s*18px/.test(cssBlock(itemRowSrc, '.item-icon') || ''), '.item-icon 必须 18×18')
    assert.ok(/width:\s*18px;/.test(cssBlock(pluginRowSrc, '.left-plugin-icon') || ''), '.left-plugin-icon 必须 18px')
  })

  check('3e 旧 hover 让位逻辑（padding-right 68px / 39px）已彻底删除，改常驻占位不抖动', () => {
    assert.ok(!/padding-right:\s*68px/.test(paneSrc + itemRowSrc), '不得残留 padding-right: 68px')
    assert.ok(!/padding-right:\s*39px/.test(paneSrc + itemRowSrc), '不得残留 padding-right: 39px')
    const actions = cssBlock(itemRowSrc, '.item-actions')
    assert.ok(actions, '未找到 .item-actions')
    assert.ok(/margin-left:\s*auto/.test(actions), '.item-actions 必须用 margin-left:auto 顶到行尾（常驻占位）')
    assert.ok(!/position:\s*absolute/.test(actions), '.item-actions 不得再绝对定位浮出')
    assert.ok(/pointer-events:\s*none/.test(actions), '不可见态必须 pointer-events: none')
  })

  check('3f 插件行去掉 hairline 边框', () => {
    const plugin = cssBlock(pluginRowSrc, '.left-plugin-item')
    assert.ok(plugin && !/border:\s*1px solid/.test(plugin), '.left-plugin-item 不得有边框')
    assert.ok(plugin && !/border-hairline/.test(plugin), '.left-plugin-item 不得用 hairline')
  })

  check('3g 副标题只在有状态时渲染（itemSubtitle 仅返回 remoteRowStatus）', () => {
    assert.ok(/v-if="view\.subtitle"/.test(itemRowSrc), 'item-subtitle 必须 v-if 守卫')
    const fn = sliceBetween(paneSrc, 'function itemSubtitle(', '\n}\n')
    assert.ok(fn, '未找到 itemSubtitle')
    assert.ok(fn.includes("remoteRowStatus(p.remote.poolKey)"), 'itemSubtitle 必须只返回远程认证状态')
    for (const needle of ['split(', 'remoteChainShort', 'p.url', '.url', 'browser.tabs', 'openTabsCount']) {
      assert.ok(!fn.includes(needle), `itemSubtitle 不应再包含 ${needle}`)
    }
  })

  check('3h 搜索框只在插件 Tab 显示，且范围 = label + subtitle + id', () => {
    assert.ok(/v-if="sidebarTab === 'plugins'" class="left-plugin-search"/.test(paneSrc), '搜索框必须受 sidebarTab 守卫')
    assert.ok(paneSrc.includes('pickUnpinnedGlobalViews(globalViews.value, projectStore.pinnedPlugins, pluginQuery.value)'), '列表必须按 pluginQuery 过滤')
    const modelSrc = read('src/renderer/src/components/left/sidebarModel.ts')
    assert.ok(/\$\{v\.label\} \$\{v\.subtitle \?\? ''\} \$\{v\.id\}/.test(modelSrc), '过滤范围必须是 label + subtitle + id')
  })

  check('3i 固定区与 Tab 栏之间用 1px var(--border-subtle) 分隔线', () => {
    const pinned = cssBlock(paneSrc, '.left-pinned')
    assert.ok(pinned && /border-bottom:\s*1px solid var\(--border-subtle\)/.test(pinned), '.left-pinned 必须有 border-bottom 分隔线')
    assert.ok(!paneSrc.includes("'section-start':"), '旧 section-start 类绑定必须移除')
    assert.ok(!paneSrc.includes('.left-item.section-start {'), '旧 .left-item.section-start 规则必须移除')
  })

  check('3j Mirai 行紧凑化（26px、无边框）', () => {
    const wrap = cssBlock(paneSrc, '.left-remote-wrap')
    assert.ok(wrap && /min-height:\s*26px/.test(wrap), '.left-remote-wrap 必须 26px')
    assert.ok(wrap && !/border:\s*1px solid/.test(wrap), '.left-remote-wrap 不得有边框')
    assert.ok(wrap && /padding:\s*3px 10px/.test(wrap), '.left-remote-wrap 必须 padding: 3px 10px')
  })

  /* ───────────────────────── 3. 变异自证 ───────────────────────── */
  check('3k 变异自证：把 .left-item 行高改回 32px 后，3d 的断言必须失败', () => {
    const mutated = itemRowSrc.replace('min-height: 26px;', 'min-height: 32px;')
    assert.notEqual(mutated, itemRowSrc, '变异未生效（源码形态已变）')
    const block = cssBlock(mutated, '.left-item')
    assert.ok(block && !/min-height:\s*26px/.test(block), '变异后仍命中 26px 断言')
  })

  /* ───────────────────────── 4. 持久化通道 ───────────────────────── */
  const storeSrc = read('src/renderer/src/stores/projects.ts')
  const loaderSrc = read('src/renderer/src/plugins/loader.ts')
  /** loader 去掉注释后的代码（注释里提到旧判据不算命中） */
  const loaderCode = loaderSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  check('4a pinnedPlugins 走 electron-store（storeGet/storeSet），不用 localStorage', () => {
    assert.ok(storeSrc.includes("const pinnedPlugins = ref<string[]>([])"), '缺少 pinnedPlugins state')
    assert.ok(storeSrc.includes("storeGet('pinnedPlugins')"), 'load() 必须读 pinnedPlugins')
    assert.ok(storeSrc.includes("storeSet('pinnedPlugins'"), 'persistPinnedPlugins 必须写 pinnedPlugins')
    assert.ok(storeSrc.includes('normalizePinnedPluginIds('), 'load() 必须用归一化（去重 + 非字符串过滤）')
    assert.ok(!/localStorage/.test(storeSrc), 'projects store 不得用 localStorage')
    assert.ok(storeSrc.includes('isPluginPinned') && storeSrc.includes('togglePluginPin'), '缺少插件固定 toggle API')
  })

  check('4b prunePinnedIds（运行时）：清掉失效 id、保留固定顺序、全失效时为空', () => {
    assert.deepEqual(model.prunePinnedIds(['a', 'b', 'c'], ['c', 'a']), ['a', 'c'])
    assert.deepEqual(model.prunePinnedIds(['a', 'b', 'c'], ['c', 'a', 'extra']), ['a', 'c'])
    assert.deepEqual(model.prunePinnedIds(['a', 'b'], []), [])
    assert.deepEqual(model.prunePinnedIds([], ['a']), [])
    const srcArr = ['a', 'b']
    model.prunePinnedIds(srcArr, ['a'])
    assert.deepEqual(srcArr, ['a', 'b'], '不得原地改入参')
  })

  check('4c store.prunePinnedPlugins：只在有变化时落盘，且走 storeSet', () => {
    const fn = sliceBetween(storeSrc, 'async function prunePinnedPlugins(', '\n  }\n')
    assert.ok(fn, '未找到 prunePinnedPlugins')
    assert.ok(fn.includes('prunePinnedIds(pinnedPlugins.value, knownIds)'), '必须用纯函数 prunePinnedIds')
    assert.ok(/if \(next\.length === pinnedPlugins\.value\.length\) return false/.test(fn), '无变化必须直接 return false（不落盘）')
    assert.ok(fn.includes('await persistPinnedPlugins()'), '有变化才 persistPinnedPlugins')
    assert.ok(storeSrc.includes('prunePinnedPlugins,'), 'prunePinnedPlugins 必须从 store 导出')
  })

  check('4d 时序闸：插件注册表就绪前绝不 prune（防误删已有 pin）', () => {
    const reg = read('src/renderer/src/plugins/registries.ts')
    assert.ok(/const _pluginsInitialized = ref\(false\)/.test(reg), 'registries 必须有 _pluginsInitialized = ref(false)')
    assert.ok(/export function markRendererPluginsInitialized\(\)/.test(reg), '缺少 markRendererPluginsInitialized')
    assert.ok(/export function areRendererPluginsInitialized\(\): boolean \{\s*return _pluginsInitialized\.value/.test(reg), '缺少 areRendererPluginsInitialized')
    // loader 在 initRendererPlugins 的 finally 里置位（插件列表拿不到也要放行，否则永不清理）
    const initFn = sliceBetween(loaderSrc, 'export async function initRendererPlugins(', '\n}\n')
    assert.ok(initFn, '未找到 initRendererPlugins')
    assert.ok(/finally \{[\s\S]*markRendererPluginsInitialized\(\)/.test(initFn), 'initRendererPlugins 必须在 finally 里 markRendererPluginsInitialized()')
    // LeftPane：watch immediate + 未就绪直接 return，且 return 在 prune 调用之前
    const watchBlock = sliceBetween(paneSrc, 'const PRUNE_PINNED_PLUGINS_DEBOUNCE_MS', '\n\nonUnmounted(')
    assert.ok(watchBlock, '未找到 prune watcher')
    assert.ok(watchBlock.includes('areRendererPluginsInitialized()'), 'watcher 必须依赖 areRendererPluginsInitialized()')
    const guardIdx = watchBlock.indexOf('if (!pluginsReady) return')
    const pruneIdx = watchBlock.indexOf('projectStore.prunePinnedPlugins(knownIds)')
    assert.ok(guardIdx > 0 && pruneIdx > guardIdx, '必须先判 pluginsReady 再 prune（顺序反了会误删 pin）')
    assert.ok(/PRUNE_PINNED_PLUGINS_DEBOUNCE_MS = \d+/.test(watchBlock), 'prune 必须防抖（避开插件热重载/启停瞬间的空窗）')
    assert.ok(/setTimeout\(/.test(watchBlock) && /\{ immediate: true \}/.test(watchBlock), '需要防抖 setTimeout + immediate watch')
    assert.ok(paneSrc.includes('cancelPrunePinnedPlugins()'), 'onUnmounted 必须清理定时器')
  })

  /* ───────────────────────── 5. 命令面板覆盖 ───────────────────────── */
  check('5a loader 给未被本插件 open 命令覆盖的全局视图自动补「打开插件面板」命令', () => {
    assert.ok(loaderSrc.includes('_ensureGlobalViewCommands'), '缺少自动补命令逻辑')
    // 严格判据：只看本 ctx 注册过的命令 + 全串 <viewId>[.:]open（走纯函数，可运行时断言）
    assert.ok(
      loaderCode.includes('isGlobalViewCoveredByPlugin(viewId, registeredCommandIds)'),
      '覆盖判据必须用 isGlobalViewCoveredByPlugin(viewId, registeredCommandIds)（只认本插件命令）'
    )
    assert.equal(
      /c\.id\.includes\(viewId\)/.test(loaderCode),
      false,
      '旧的宽松判据 cmd.id.includes(viewId)（跨插件 / 非 open 命令误命中）必须删除'
    )
    assert.ok(loaderCode.includes('autoOpenCommandId(viewId)'), '自动命令 id 必须走 autoOpenCommandId()')
    assert.ok(!loaderCode.includes('getRegistry()'), 'loader 不得再读全局命令表做模糊匹配')
    assert.ok(loaderSrc.includes('commandPalette.openGlobalView'), '命令文案必须走 i18n key commandPalette.openGlobalView')
    const activateIdx = loaderSrc.indexOf('await mod.activate(publicCtx)')
    const ensureIdx = loaderSrc.indexOf('_ensureGlobalViewCommands()', activateIdx)
    assert.ok(activateIdx > 0 && ensureIdx > activateIdx, '必须在 activate() 之后才检查（插件自己的命令先注册）')
    assert.ok(loaderSrc.includes('registeredCommandIds.push(cmdId)'), '自动命令必须随插件卸载一起注销')
  })

  check('5b isGlobalViewCoveredByPlugin（运行时）：只认本插件的 `<viewId>.open` / `<viewId>:open`', () => {
    const { isGlobalViewCoveredByPlugin, autoOpenCommandId } = require(
      bundleToCjs('src/renderer/src/plugins/globalViewCommands.ts', 'globalViewCommands.cjs')
    )
    // 真实插件的现行写法（本机 11 个插件都命中）
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['mir-mail.open']), true)
    assert.equal(isGlobalViewCoveredByPlugin('mir-todo', ['mir-todo:open']), true)
    assert.equal(isGlobalViewCoveredByPlugin('mir-cloud-dev', ['mir-cloud-dev.open']), true)
    // 误命中必须被堵住
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['mir-mail.send']), false, '非 open 命令不得算覆盖')
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['mir-mail.open.extra']), false, '前缀相同的更长的 id 不得算覆盖')
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['mir-mail-helper.open']), false, '跨插件命令不得算覆盖')
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['open.mir-mail']), false, '后缀形不得算覆盖')
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', ['mir-mail']), false, '裸 viewId 不得算覆盖')
    assert.equal(isGlobalViewCoveredByPlugin('mir-mail', []), false, '没有任何命令 → 需要补')
    assert.equal(isGlobalViewCoveredByPlugin('', ['a.open']), false, '空 viewId 不得算覆盖')
    // 正则元字符必须被转义（com.mir.wiki 这类带点的插件 id）
    assert.equal(isGlobalViewCoveredByPlugin('com.mir.wiki', ['com.mir.wiki.open']), true)
    assert.equal(isGlobalViewCoveredByPlugin('com.mir.wiki', ['comXmirXwiki.open']), false, '. 不得当通配符')
    // 自动命令 id 用 '.' 连接且带固定前缀
    assert.equal(autoOpenCommandId('mir-mail'), 'mir.globalView.open.mir-mail')
  })

  /* ───────────────────────── 6. i18n ───────────────────────── */
  const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'))

  check('6a 新增 leftPane / commandPalette key 在中英两份 locale 齐平', () => {
    const keys = [
      ['leftPane', 'tabProjects'],
      ['leftPane', 'tabPlugins'],
      ['leftPane', 'pluginSearchPlaceholder'],
      ['leftPane', 'pluginSearchEmpty'],
      ['leftPane', 'allPinned'],
      ['leftPane', 'noPlugins'],
      ['commandPalette', 'openGlobalView'],
      ['commandPalette', 'groupPlugins']
    ]
    for (const [section, key] of keys) {
      assert.ok(typeof zh?.[section]?.[key] === 'string' && zh[section][key].length > 0, `zh-CN 缺少 ${section}.${key}`)
      assert.ok(typeof en?.[section]?.[key] === 'string' && en[section][key].length > 0, `en 缺少 ${section}.${key}`)
    }
  })

  check('6b 模板引用的新 key 不带裸中文（全部走 t()）', () => {
    const tpl = paneSrc.slice(0, paneSrc.indexOf('<script setup'))
    for (const key of ['leftPane.tabProjects', 'leftPane.tabPlugins', 'leftPane.pluginSearchPlaceholder', 'leftPane.pluginSearchEmpty', 'leftPane.allPinned', 'leftPane.noPlugins']) {
      assert.ok(paneSrc.includes(key), `模板/脚本未引用 ${key}`)
    }
    assert.ok(!/>\s*项目\s*</.test(tpl) && !/>\s*插件\s*</.test(tpl), 'Tab 文案不得硬编码中文')
  })

  check('6c 插件 Tab 空态三态分流：没装插件 / 搜索无结果 / 全部已固定', () => {
    const tpl = paneSrc.slice(0, paneSrc.indexOf('<script setup'))
    assert.ok(
      /globalViews\.length === 0 \? \$?t\('leftPane\.noPlugins'\) : pluginQuery\.trim\(\) \? \$?t\('leftPane\.pluginSearchEmpty'\) : \$?t\('leftPane\.allPinned'\)/.test(
        tpl.replace(/\s*\n\s*/g, ' ')
      ),
      '0 个插件时不得再显示「全部已固定」——必须区分 noPlugins'
    )
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
