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
 *   7. 固定区统一可拖拽顺序（项目 / 插件混排）：
 *      - 纯函数：plugin:<id> key 口径 / 归一化 / 老数据迁移 / 末尾追加 / 取消固定 / 重排 / 失效清理
 *      - 拖拽状态机（pinnedDrag.ts，fake DOM 运行时驱动）：指示线、跨组不重排、Mirai 落点只能首位
 *      - 源码锚定：统一 v-for、Mirai 不可拖、插件行 draggable + 2px accent 指示线、store 统一顺序
 *      - 变异自证：把老数据迁移的「追加到末尾」改成「插到最前」，断言必须变红
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** 把任意绝对路径的 TS 文件用 esbuild 打成 cjs 后 require（变异自证用） */
const bundleFileToCjs = (absFile, outName) => {
  const outFile = join(work, outName)
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [absFile, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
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

  /* ─────────────── 7. 固定区统一可拖拽顺序（项目 / 插件混排） ─────────────── */
  check('7a pluginOrderKey / pluginIdFromKey：plugin:<id> 口径往返一致', () => {
    assert.equal(model.pluginOrderKey('mir-mail'), 'plugin:mir-mail')
    assert.equal(model.isPluginOrderKey('plugin:mir-mail'), true)
    assert.equal(model.isPluginOrderKey('project:p1'), false)
    assert.equal(model.pluginIdFromKey('plugin:mir-mail'), 'mir-mail')
    assert.equal(model.pluginIdFromKey('project:p1'), null)
    assert.equal(model.pluginIdFromKey('plugin:   '), null)
  })

  check('7b normalizePinnedSidebarOrder：只收非空字符串 + 去重 + 保序', () => {
    assert.deepEqual(model.normalizePinnedSidebarOrder(null), [])
    assert.deepEqual(
      model.normalizePinnedSidebarOrder(['project:p1', '  ', 42, 'plugin:a', 'project:p1', ' browser:b ', '']),
      ['project:p1', 'plugin:a', 'browser:b']
    )
  })

  check('7c 老数据迁移：pinnedOrder + pinnedPlugins → 统一顺序，项目段在前、插件段追加到末尾', () => {
    // v0.3.160 的真实形态：项目/浏览器 key 在 pinnedOrder，插件 id 在 pinnedPlugins
    assert.deepEqual(
      model.migratePinnedSidebarOrder(['project:p1', 'browser:b1'], ['mir-mail', 'mir-todo']),
      ['project:p1', 'browser:b1', 'plugin:mir-mail', 'plugin:mir-todo']
    )
    // 老用户只固定了插件（pinnedOrder 为空 / null）也不能丢
    assert.deepEqual(model.migratePinnedSidebarOrder(null, ['mir-mail']), ['plugin:mir-mail'])
    assert.deepEqual(model.migratePinnedSidebarOrder([], ['mir-rss']), ['plugin:mir-rss'])
    // 没有插件固定 → 原样
    assert.deepEqual(model.migratePinnedSidebarOrder(['project:p1'], null), ['project:p1'])
    // 已经统一过的数据（含 plugin: key）原样返回：幂等，不会把已取消的插件重新加回来
    const unified = ['plugin:mir-mail', 'project:p1', 'plugin:mir-todo']
    assert.deepEqual(model.migratePinnedSidebarOrder(unified, ['mir-mail', 'mir-todo']), unified)
    assert.deepEqual(model.migratePinnedSidebarOrder(['project:p1'], []), ['project:p1'])
    // 不得原地改入参
    const raw = ['project:p1']
    model.migratePinnedSidebarOrder(raw, ['mir-mail'])
    assert.deepEqual(raw, ['project:p1'])
  })

  check('7d appendPinnedOrderKey：新固定追加到末尾（Mirai 之后、最后一个固定项之后）', () => {
    assert.deepEqual(model.appendPinnedOrderKey([], 'project:p1'), ['project:p1'])
    assert.deepEqual(
      model.appendPinnedOrderKey(['project:p1', 'plugin:mir-mail'], 'browser:b1'),
      ['project:p1', 'plugin:mir-mail', 'browser:b1']
    )
    // 已存在 / 空 key → 原样（拷贝）
    assert.deepEqual(model.appendPinnedOrderKey(['a'], 'a'), ['a'])
    assert.deepEqual(model.appendPinnedOrderKey(['a'], ''), ['a'])
    const src = ['a']
    model.appendPinnedOrderKey(src, 'b')
    assert.deepEqual(src, ['a'])
  })

  check('7e removePinnedOrderKey：取消固定后从顺序里移除，其余相对顺序不变', () => {
    assert.deepEqual(
      model.removePinnedOrderKey(['project:p1', 'plugin:mir-mail', 'browser:b1'], 'plugin:mir-mail'),
      ['project:p1', 'browser:b1']
    )
    assert.deepEqual(model.removePinnedOrderKey(['a'], 'nope'), ['a'])
  })

  check('7f reorderPinnedOrder：项目与插件混排重排（向下落下方 / 向上落上方）', () => {
    const mixed = ['project:p1', 'plugin:mir-mail', 'browser:b1']
    // 插件向下拖到浏览器下方（与 drop-below 语义一致）
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'plugin:mir-mail', 'browser:b1'),
      ['project:p1', 'browser:b1', 'plugin:mir-mail'])
    // 浏览器向上拖到插件上方（与 drop-above 语义一致）
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'browser:b1', 'plugin:mir-mail'),
      ['project:p1', 'browser:b1', 'plugin:mir-mail'])
    // 插件拖到首位（Mirai 之后的第一位）
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'browser:b1', 'project:p1'),
      ['browser:b1', 'project:p1', 'plugin:mir-mail'])
    // 同 key / 不存在的 key → 原样
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'plugin:mir-mail', 'plugin:mir-mail'), mixed)
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'ghost', 'project:p1'), mixed)
    assert.deepEqual(model.reorderPinnedOrder(mixed, 'project:p1', 'ghost'), mixed)
    const src = [...mixed]
    model.reorderPinnedOrder(src, 'browser:b1', 'project:p1')
    assert.deepEqual(src, mixed, '不得原地改入参')
  })

  check('7g pluginIdsFromOrder：统一顺序的插件切片（保持顺序）', () => {
    assert.deepEqual(
      model.pluginIdsFromOrder(['plugin:mir-mail', 'project:p1', 'plugin:mir-todo', 'browser:b1']),
      ['mir-mail', 'mir-todo']
    )
    assert.deepEqual(model.pluginIdsFromOrder(['project:p1']), [])
  })

  check('7h prunePinnedOrderKeys：只清失效插件 key，项目条目与存活插件顺序不被破坏', () => {
    const order = ['project:p1', 'plugin:gone', 'plugin:mir-mail', 'browser:b1', 'plugin:mir-todo']
    assert.deepEqual(
      model.prunePinnedOrderKeys(order, ['mir-mail', 'mir-todo']),
      ['project:p1', 'plugin:mir-mail', 'browser:b1', 'plugin:mir-todo']
    )
    // knownIds 是插件 id 集合：项目 / 网页 / 浏览器 key 一律不受影响
    assert.deepEqual(model.prunePinnedOrderKeys(['project:p1', 'plugin:x'], []), ['project:p1'])
    const src = [...order]
    model.prunePinnedOrderKeys(src, [])
    assert.deepEqual(src, order, '不得原地改入参')
  })

  check('7i Mirai 不可移动：它不在统一顺序列表里，落点只能落在第一位之后', () => {
    // 任何重排 / 追加都不会凭空造出 Mirai 的 key，也不可能把它挤到后面
    const order = ['project:p1', 'plugin:mir-mail']
    assert.deepEqual(model.appendPinnedOrderKey(order, 'project:p2'),
      ['project:p1', 'plugin:mir-mail', 'project:p2'])
    assert.deepEqual(model.reorderPinnedOrder(order, 'plugin:mir-mail', 'project:p1'),
      ['plugin:mir-mail', 'project:p1'])
    // 重排不会增减条目（不会凭空造出 Mirai 的 key）
    assert.equal(model.reorderPinnedOrder(order, 'plugin:mir-mail', 'project:p1').length, order.length)
    assert.equal(model.removePinnedOrderKey(order, 'plugin:mir-mail').length, order.length - 1)
    // 源码锚定：Mirai 行不可拖（无 draggable / 无 dragstart），只接受落点（且落到首位）
    const miraiBlock = sliceBetween(paneSrc, 'class="left-remote-wrap"', '<!-- 已固定的项目')
    assert.ok(miraiBlock && miraiBlock.length > 200, '未定位到 Mirai 行模板块')
    assert.ok(!/\bdraggable\b/.test(miraiBlock), 'Mirai 行不得可拖')
    assert.ok(!miraiBlock.includes('@dragstart'), 'Mirai 行不得有 dragstart')
    assert.ok(miraiBlock.includes('pinnedDrag.dragOverMirai($event)'), 'Mirai 行必须接住 dragover（只能落到首位）')
    assert.ok(miraiBlock.includes('pinnedDrag.dragDropMirai()'), 'Mirai 行必须接住 drop')
    // Mirai 行排在固定区条目之前（Mirai 永远第一）
    assert.ok(paneSrc.indexOf('class="left-remote-wrap"') < paneSrc.indexOf('v-for="entry in pinnedEntries"'),
      'Mirai 行必须在固定区条目之前渲染')
  })

  check('7j 源码锚定：固定区统一 v-for（项目/插件混排）、插件行 draggable + 2px accent 指示线', () => {
    const tpl = paneSrc.slice(0, paneSrc.indexOf('<script setup'))
    assert.ok(tpl.includes('v-for="entry in pinnedEntries"'), '固定区必须是统一 v-for')
    assert.ok(tpl.includes(':order-key="entry.key"'), '固定区行必须传 order-key（落到根节点 data-order-key）')
    assert.ok(itemRowSrc.includes(':data-order-key="orderKey"'), '项目行根节点必须渲染 data-order-key')
    assert.ok(pluginRowSrc.includes(':data-order-key="orderKey"'), '插件行根节点必须渲染 data-order-key')
    assert.ok(tpl.includes(':draggable="true"'), '固定区的插件行必须可拖')
    assert.ok(tpl.includes('pinnedDrag.dragStart($event, entry)'), '固定区项目行必须走统一拖拽状态机')
    assert.ok(tpl.includes('pinnedDrag.dragStart($event, entry)') && tpl.split('pinnedDrag.dragDrop(entry)').length === 3,
      '固定区两个分支（项目/插件）都要接 drop')
    // 旧的硬编码分段渲染必须删干净（注意不要误伤 unpinnedRows / unpinnedPluginViews）
    assert.ok(!/\bpinnedRows\b/.test(paneSrc), '不得残留 pinnedRows（硬编码项目段）')
    assert.ok(!/\bpinnedPluginViews\b/.test(paneSrc), '不得残留 pinnedPluginViews（硬编码插件段）')
    assert.ok(!paneSrc.includes('v-for="gv in pinnedPluginViews"'), '不得再分段渲染固定插件')

    // 插件行：draggable 属性 + 拖拽中半透明 + 2px accent 指示线（绝对定位、不改行盒）
    assert.ok(pluginRowSrc.includes(':draggable="draggable ? \'true\' : \'false\'"'), '插件行必须支持 draggable prop')
    const src = cssBlock(pluginRowSrc, '.left-plugin-item.drag-source')
    assert.ok(src && /opacity:\s*0\.4/.test(src), '插件行拖拽中必须半透明')
    const indRule = sliceBetween(pluginRowSrc, '.left-plugin-item.drop-above::before,', '}')
    assert.ok(indRule && /position:\s*absolute/.test(indRule), '插件行指示线必须绝对定位（不得改行盒导致抖动）')
    assert.ok(indRule && /height:\s*2px/.test(indRule) && /background:\s*var\(--accent-strong\)/.test(indRule),
      '插件行指示线必须 2px accent')
    // 项目行与插件行的指示线位置一致（都贴行内上/下边，2px 全可见）
    const itemInd = cssBlock(itemRowSrc, '.left-item.drop-above::before')
    assert.ok(itemInd && /top:\s*0/.test(itemInd), '项目行指示线 top 必须为 0（2px 全可见）')
    const pluginIndTop = cssBlock(pluginRowSrc, '.left-plugin-item.drop-above::before')
    assert.ok(pluginIndTop && /top:\s*0/.test(pluginIndTop), '插件行指示线 top 必须为 0')
  })

  check('7k 源码锚定：store 走统一顺序（pluginOrderKey / 末尾追加 / 重排 / 失效清理 / 迁移）', () => {
    assert.ok(storeSrc.includes('migratePinnedSidebarOrder('), 'load() 必须迁移老数据')
    assert.ok(storeSrc.includes('pluginIdsFromOrder('), 'pinnedPlugins 必须由统一顺序派生')
    assert.ok(storeSrc.includes('appendPinnedOrderKey(pinnedOrder.value, pluginOrderKey(id))'), 'pinPlugin 必须追加到末尾')
    assert.ok(storeSrc.includes('appendPinnedOrderKey(pinnedOrder.value, key)'), 'pinItem 必须追加到末尾')
    // pinItem / pinPlugin 函数体内不得再 unshift 到最前（browserPanel 老数据种子不属于这两者）
    for (const [start, end, label] of [
      ['async function pinItem(', '\n  }\n', 'pinItem'],
      ['async function pinPlugin(', '\n  }\n', 'pinPlugin']
    ]) {
      const body = sliceBetween(storeSrc, start, end)
      assert.ok(body, `未找到 ${label}`)
      assert.ok(!body.includes('unshift('), `${label} 不得再 unshift 到最前`)
    }
    assert.ok(storeSrc.includes('removePinnedOrderKey('), '取消固定必须走 removePinnedOrderKey')
    assert.ok(storeSrc.includes('reorderPinnedOrder(pinnedOrder.value, fromKey, toKey)'), 'reorderPinnedByKey 必须走纯函数')
    assert.ok(storeSrc.includes('prunePinnedOrderKeys(pinnedOrder.value, knownIds)'), 'prune 必须同步清统一顺序里的失效 key')
    // 迁移幂等：已经含 plugin: key 的旧数据不会重复追加
    assert.deepEqual(model.migratePinnedSidebarOrder(['plugin:mir-mail'], ['mir-mail', 'mir-todo']), ['plugin:mir-mail'])
  })

  check('7l 拖拽状态机（pinnedDrag.ts，fake DOM）：指示线 / 跨组不重排 / Mirai 落点只能首位', () => {
    // dragEnd 必须无差别清两类行的 drag-source（drop 后 fromGroup 已重置，
    // 按它选选择器会让插件行的 opacity 0.4 残留）
    const dragSrc = read('src/renderer/src/components/left/pinnedDrag.ts')
    assert.ok(dragSrc.includes("'.left-item.drag-source, .left-plugin-item.drag-source'"),
      'dragEnd 必须同时清项目行与插件行的 drag-source')
    const drag = require(bundleToCjs('src/renderer/src/components/left/pinnedDrag.ts', 'pinnedDrag.cjs'))
    const makeClassList = () => {
      const set = new Set()
      return {
        add: (...c) => c.forEach((x) => set.add(x)),
        remove: (...c) => c.forEach((x) => set.delete(x)),
        toggle: (c, on) => { if (on) set.add(c); else set.delete(c) },
        contains: (c) => set.has(c)
      }
    }
    const makeEl = () => ({ classList: makeClassList(), contains: () => false })
    const els = new Map()
    for (const key of ['project:p1', 'plugin:mir-mail', 'browser:b1']) els.set(key, makeEl())
    const body = makeEl()
    const prevDoc = globalThis.document
    globalThis.document = {
      body,
      querySelector: (sel) => {
        const m = /data-order-key="(.+)"\]$/.exec(sel)
        return m ? (els.get(m[1]) ?? null) : null
      },
      querySelectorAll: () => []
    }
    try {
      let order = ['project:p1', 'plugin:mir-mail', 'browser:b1']
      const pinnedCalls = []
      const normalCalls = []
      const ctl = drag.createPinnedDragController({
        pinnedKeys: () => order,
        reorderPinned: (f, t) => { pinnedCalls.push([f, t]); order = model.reorderPinnedOrder(order, f, t) },
        reorderNormal: (f, t) => normalCalls.push([f, t])
      })
      const ev = (el) => ({
        currentTarget: el,
        relatedTarget: null,
        prevented: false,
        preventDefault() { this.prevented = true },
        dataTransfer: { setData() {}, effectAllowed: '', dropEffect: '' }
      })
      const pluginEl = els.get('plugin:mir-mail')
      const projectEl = els.get('project:p1')
      const browserEl = els.get('browser:b1')

      // 1) 拖起插件行 → body 打标 + 源行半透明
      const startEv = ev(pluginEl)
      ctl.dragStart(startEv, { key: 'plugin:mir-mail', idx: 1, group: 'pinned' })
      assert.ok(body.classList.contains('mir-dragging'), 'dragStart 必须给 body 打 mir-dragging')
      assert.ok(pluginEl.classList.contains('drag-source'), 'dragStart 必须给源行加 drag-source')

      // 2) 悬停到上方项目行（1 > 0）→ 上方指示线；再悬停到下方浏览器行（1 < 2）→ 下方指示线
      const overProject = ev(projectEl)
      ctl.dragOver(overProject, { key: 'project:p1', idx: 0, group: 'pinned' })
      assert.ok(overProject.prevented, 'dragOver 必须 preventDefault 接受 drop')
      assert.ok(projectEl.classList.contains('drop-above'), '向上拖必须显示 drop-above')
      assert.ok(!projectEl.classList.contains('drop-below'), '不应同时显示 drop-below')
      ctl.dragOver(ev(browserEl), { key: 'browser:b1', idx: 2, group: 'pinned' })
      assert.ok(browserEl.classList.contains('drop-below'), '向下拖必须显示 drop-below')
      assert.ok(!projectEl.classList.contains('drop-above'), '换目标后旧指示线必须清掉')

      // 3) 跨组（固定区 → 普通列表）不得重排、不得显示指示线
      const overNormal = ev(projectEl)
      ctl.dragOver(overNormal, { key: 'project:x', idx: 0, group: 'normal' })
      assert.ok(!overNormal.prevented, '跨组 dragover 不得 preventDefault')
      assert.ok(!browserEl.classList.contains('drop-below'), '跨组时必须清掉固定区指示线')
      ctl.dragDrop({ key: 'project:x', idx: 0, group: 'normal' })
      assert.equal(pinnedCalls.length, 0, '跨组 drop 不得重排固定区')
      assert.equal(normalCalls.length, 0, '跨组 drop 不得重排普通列表')

      // 4) 正常拖落：插件向下落到浏览器位置
      ctl.dragStart(ev(pluginEl), { key: 'plugin:mir-mail', idx: 1, group: 'pinned' })
      ctl.dragOver(ev(browserEl), { key: 'browser:b1', idx: 2, group: 'pinned' })
      ctl.dragDrop({ key: 'browser:b1', idx: 2, group: 'pinned' })
      assert.deepEqual(pinnedCalls.at(-1), ['plugin:mir-mail', 'browser:b1'])
      assert.deepEqual(order, ['project:p1', 'browser:b1', 'plugin:mir-mail'])
      assert.ok(!browserEl.classList.contains('drop-below'), 'drop 后必须清指示线')
      ctl.dragEnd()
      assert.ok(!body.classList.contains('mir-dragging'), 'dragEnd 必须清 body 标记')

      // 5) 拖到 Mirai 上：指示线挂到第一个固定项、drop 只能落到第一位
      ctl.dragStart(ev(pluginEl), { key: 'plugin:mir-mail', idx: 2, group: 'pinned' })
      const miraiEv = ev(makeEl())
      ctl.dragOverMirai(miraiEv)
      assert.ok(miraiEv.prevented, 'Mirai dragover 必须 preventDefault')
      assert.ok(projectEl.classList.contains('drop-above'), 'Mirai 落点指示线必须挂在第一个固定项上（Mirai 之后）')
      ctl.dragDropMirai()
      assert.deepEqual(pinnedCalls.at(-1), ['plugin:mir-mail', 'project:p1'])
      assert.deepEqual(order, ['plugin:mir-mail', 'project:p1', 'browser:b1'])

      // 6) 第一个固定项拖到 Mirai 上：没有落点（不能插到 Mirai 之前）
      const callsBefore = pinnedCalls.length
      ctl.dragStart(ev(pluginEl), { key: 'plugin:mir-mail', idx: 0, group: 'pinned' })
      const miraiEv2 = ev(makeEl())
      ctl.dragOverMirai(miraiEv2)
      assert.ok(!miraiEv2.prevented, '拖动首位项时 Mirai 不得成为落点')
      ctl.dragDropMirai()
      assert.equal(pinnedCalls.length, callsBefore, '首位项拖到 Mirai 不得产生重排')
      assert.deepEqual(order, ['plugin:mir-mail', 'project:p1', 'browser:b1'])

      // 7) drop 丢失时 dragEnd 兜底用最后悬停行收尾
      ctl.dragStart(ev(browserEl), { key: 'browser:b1', idx: 2, group: 'pinned' })
      ctl.dragOver(ev(projectEl), { key: 'project:p1', idx: 1, group: 'pinned' })
      ctl.dragEnd()
      assert.deepEqual(pinnedCalls.at(-1), ['browser:b1', 'project:p1'])
      assert.deepEqual(order, ['plugin:mir-mail', 'browser:b1', 'project:p1'])

      // 8) 父级 onDrop（丢在空白处）置位后，dragEnd 不得兜底重排
      const callsBefore2 = pinnedCalls.length
      ctl.dragStart(ev(browserEl), { key: 'browser:b1', idx: 1, group: 'pinned' })
      ctl.dragOver(ev(projectEl), { key: 'project:p1', idx: 2, group: 'pinned' })
      ctl.markDropHandled()
      ctl.dragEnd()
      assert.equal(pinnedCalls.length, callsBefore2, 'markDropHandled 后 dragEnd 不得重排')
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
    }
  })

  check('7m 变异自证：把老数据迁移的「追加到末尾」改成「插到最前」，7c 断言必须变红', () => {
    const modelSrc = read('src/renderer/src/components/left/sidebarModel.ts')
    const needle = '    const key = pluginOrderKey(id)\n    if (!out.includes(key)) out.push(key)'
    assert.ok(modelSrc.includes(needle), '变异锚点已变（sidebarModel 迁移实现形态变了）')
    const mutatedSrc = modelSrc.replace(needle, '    const key = pluginOrderKey(id)\n    if (!out.includes(key)) out.unshift(key)')
    assert.notEqual(mutatedSrc, modelSrc, '变异未生效')
    const mutatedFile = join(work, 'sidebarModel.mutated.ts')
    writeFileSync(mutatedFile, mutatedSrc, 'utf8')
    const mutated = require(bundleFileToCjs(mutatedFile, 'sidebarModel.mutated.cjs'))
    const got = mutated.migratePinnedSidebarOrder(['project:p1', 'browser:b1'], ['mir-mail', 'mir-todo'])
    assert.notDeepEqual(
      got,
      ['project:p1', 'browser:b1', 'plugin:mir-mail', 'plugin:mir-todo'],
      '变异后仍命中 7c 的迁移断言（断言是空心的）'
    )
    // 正版必须仍通过同一断言
    assert.deepEqual(model.migratePinnedSidebarOrder(['project:p1', 'browser:b1'], ['mir-mail', 'mir-todo']),
      ['project:p1', 'browser:b1', 'plugin:mir-mail', 'plugin:mir-todo'])
  })

  /* ─────────────── 8. P2 收尾：镜像同步 + 未固定插件行不拦 drop ─────────────── */

  /** reorderPinnedByKey 必须把 pinnedPlugins 镜像一起同步 + 落盘 */
  const reorderSyncsMirror = (src) => {
    const body = sliceBetween(src, 'async function reorderPinnedByKey(', '\n  }\n')
    if (!body) return false
    return body.includes('syncPinnedPluginsFromOrder()') && body.includes('await persistPinnedPlugins()')
  }

  check('8a reorderPinnedByKey 同步 pinnedPlugins 镜像并落盘（派生切片随重排更新）', () => {
    assert.ok(reorderSyncsMirror(storeSrc), 'reorderPinnedByKey 必须调 syncPinnedPluginsFromOrder() + persistPinnedPlugins()')
    const body = sliceBetween(storeSrc, 'async function reorderPinnedByKey(', '\n  }\n')
    assert.ok(body.indexOf('syncPinnedPluginsFromOrder()') < body.indexOf('await persistPinnedPlugins()'),
      '必须先同步镜像再落盘')
    // 运行时：插件切片随统一顺序重排而变化（镜像 = pluginIdsFromOrder(pinnedOrder)）
    const before = ['plugin:mir-mail', 'project:p1', 'plugin:mir-todo']
    const after = model.reorderPinnedOrder(before, 'plugin:mir-todo', 'plugin:mir-mail')
    assert.deepEqual(model.pluginIdsFromOrder(before), ['mir-mail', 'mir-todo'])
    assert.deepEqual(model.pluginIdsFromOrder(after), ['mir-todo', 'mir-mail'])
  })

  check('8b 8a 反证：把 reorderPinnedByKey 里的镜像同步行删掉，同一判定必须变红', () => {
    const mutated = storeSrc.replace(
      '    syncPinnedPluginsFromOrder()\n    await persistPinned()\n    await persistPinnedPlugins()\n  }\n\n  async function addProject(',
      '    await persistPinned()\n  }\n\n  async function addProject('
    )
    assert.notEqual(mutated, storeSrc, '变异未生效（reorderPinnedByKey 形态已变）')
    assert.equal(reorderSyncsMirror(mutated), false, '删掉镜像同步后仍命中 8a 断言（断言是空心的）')
  })

  check('8c 未固定插件行（draggable=false）不得拦 drop：只有固定区行才 stopPropagation', () => {
    // 根节点不得再无条件 @drop.stop
    assert.ok(!/\@drop\.stop/.test(pluginRowSrc), 'LeftPluginRow 不得无条件 @drop.stop（会吞掉未固定行的 drop）')
    const handler = sliceBetween(pluginRowSrc, 'function onDrop(e: DragEvent)', '\n}\n')
    assert.ok(handler, '未找到 onDrop 处理器')
    const guardIdx = handler.indexOf('if (!props.draggable) return')
    const stopIdx = handler.indexOf('e.stopPropagation()')
    const emitIdx = handler.indexOf("emit('drop', e)")
    assert.ok(guardIdx > 0 && stopIdx > guardIdx && emitIdx > stopIdx,
      '必须先判 !props.draggable 再 stopPropagation 再 emit drop（顺序反了会吞事件）')
    assert.ok(pluginRowSrc.includes('@drop="onDrop"'), '根节点 @drop 必须走 onDrop 守卫')
    // 固定区（LeftPane）仍传 draggable=true，插件 Tab 列表不传（= falsy → 不拦）
    assert.ok(paneSrc.includes(':draggable="true"'), '固定区插件行必须 draggable=true')
    const tabListBlock = sliceBetween(paneSrc, 'v-for="gv in unpinnedPluginViews"', '/>')
    assert.ok(tabListBlock && !tabListBlock.includes(':draggable'), '插件 Tab 列表里的插件行不得 draggable')
  })

  check('8d 8c 反证：去掉 !props.draggable 守卫后，同一判定必须变红', () => {
    const mutated = pluginRowSrc.replace('  if (!props.draggable) return\n', '')
    assert.notEqual(mutated, pluginRowSrc, '变异未生效（onDrop 守卫形态已变）')
    const handler = sliceBetween(mutated, 'function onDrop(e: DragEvent)', '\n}\n') || ''
    const guardIdx = handler.indexOf('if (!props.draggable) return')
    assert.equal(guardIdx, -1, '去掉守卫后仍能命中 8c 的守卫断言（断言是空心的）')
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
