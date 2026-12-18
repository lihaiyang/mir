#!/usr/bin/env node
/**
 * markdown-view-mode:selftest — Markdown 三态视图（编辑 / 分栏 / 预览）离线自测。
 *
 * 设计原则：**能真跑逻辑的就真跑**，只有「模板结构」这类无法在 Node 里渲染的部分才做源码守卫
 * （并且守卫的是可判定的结构断言，不是「文件里包含某个词」这种假绿写法）。
 *
 * 覆盖范围（不启动 Electron，纯 Node）：
 *   1. src/renderer/src/composables/useMarkdownViewMode.ts —— esbuild 打包真实现后直接 import：
 *      normalizeViewMode（含旧 markdownPreview 布尔回退）/ nextViewMode 循环 /
 *      isMarkdownFile / resolveInitialViewMode 优先级 / 滚动比例换算。
 *   2. src/renderer/src/stores/fileMeta.ts —— 真 pinia store：per-file 记忆读写往返、
 *      脏值不生效、写盘走 `fileMetadata` 键。
 *   3. src/renderer/src/stores/settings.ts —— 真 store load()：老存档只有 markdownPreview=false
 *      时推导出 'edit'；显式 markdownViewMode 优先；脏值归一；update() 也归一。
 *   4. 源码守卫：FileTab / EditorTab 的三态控件、split-preview-pane 类名、Monaco 用 v-show 不 v-if、
 *      no-drag；MarkdownPreview 的 scrollTop 恢复 + A13 守卫锚点（v-html / @mouseover）。
 *
 * 运行：node scripts/markdown-view-mode-selftest.mjs（或 npm run markdown-view-mode:selftest）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ESBUILD = join(ROOT, 'node_modules/.bin/esbuild')
const WORK = mkdtempSync(join(tmpdir(), 'mir-md-view-mode-selftest-'))

let passed = 0
let failed = 0

function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function section(title) {
  console.log(`\n[${title}]`)
}

/** 用 esbuild 把一个 TS 入口打成 ESM 再 import —— 断言跑在真实现上，不复制逻辑。 */
async function bundleAndImport(entrySource, fileName) {
  // node_modules 软链进临时目录：入口文件在 /tmp 下也能解析 vue / pinia / markdown-it
  const dir = mkdtempSync(join(WORK, 'bundle-'))
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
  const entryFile = join(dir, 'entry.ts')
  writeFileSync(entryFile, entrySource)
  const out = join(dir, fileName)
  // stores/* 会走到 @shared/*（如 webviewThrottle 的 normalizeKeepAwake），补别名
  execFileSync(ESBUILD, [entryFile, '--bundle', '--format=esm', '--platform=node', `--alias:@shared=${join(ROOT, 'src/shared')}`, '--outfile=' + out], {
    cwd: ROOT,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  return import(pathToFileURL(out).href)
}

/* ============================ 1. 纯函数层 ============================ */
section('1. useMarkdownViewMode 纯函数（真实现）')
{
  const mod = await bundleAndImport(
    `export * from ${JSON.stringify(join(ROOT, 'src/renderer/src/composables/useMarkdownViewMode.ts'))}`,
    'viewMode.mjs'
  )

  // normalizeViewMode：合法值原样通过
  check('normalizeViewMode 合法值原样通过', ['edit', 'split', 'preview'].every((m) => mod.normalizeViewMode(m) === m))
  // 脏值 → 默认 split
  check(
    'normalizeViewMode 脏值/空值 → 默认 split',
    mod.normalizeViewMode('bogus') === 'split' &&
      mod.normalizeViewMode(undefined) === 'split' &&
      mod.normalizeViewMode(null) === 'split' &&
      mod.normalizeViewMode(123) === 'split' &&
      mod.normalizeViewMode({}) === 'split'
  )
  // 旧布尔回退：markdownPreview=false → edit
  check('normalizeViewMode 旧 markdownPreview=false → edit', mod.normalizeViewMode(undefined, false) === 'edit')
  check('normalizeViewMode 旧 markdownPreview=true → split', mod.normalizeViewMode(undefined, true) === 'split')
  // 新字段优先于旧布尔
  check(
    'normalizeViewMode 新字段优先于旧布尔',
    mod.normalizeViewMode('preview', false) === 'preview' && mod.normalizeViewMode('edit', true) === 'edit'
  )

  // nextViewMode 循环：edit → split → preview → edit
  const cycle = [mod.nextViewMode('edit'), mod.nextViewMode('split'), mod.nextViewMode('preview')]
  check('nextViewMode 循环 edit→split→preview', cycle[0] === 'split' && cycle[1] === 'preview' && cycle[2] === 'edit', JSON.stringify(cycle))
  check('nextViewMode 非法输入从默认 split 起步', mod.nextViewMode('bogus') === 'preview' && mod.nextViewMode(undefined) === 'preview')

  // isMarkdownFile
  check(
    'isMarkdownFile 认 .md/.markdown/.mdx（大小写不敏感）',
    mod.isMarkdownFile('a.md') &&
      mod.isMarkdownFile('/x/y/README.MD') &&
      mod.isMarkdownFile('doc.markdown') &&
      mod.isMarkdownFile('page.mdx') &&
      mod.isMarkdownFile('  spaced.md  ')
  )
  check(
    'isMarkdownFile 不误伤其它扩展名/空值',
    !mod.isMarkdownFile('a.mds') &&
      !mod.isMarkdownFile('a.md.txt') &&
      !mod.isMarkdownFile('markdown') &&
      !mod.isMarkdownFile('') &&
      !mod.isMarkdownFile(null) &&
      !mod.isMarkdownFile(undefined)
  )

  // resolveInitialViewMode 优先级：per-file > 全局设置 > 旧布尔
  check('resolveInitialViewMode per-file 记忆优先', mod.resolveInitialViewMode('preview', 'edit', false) === 'preview')
  check('resolveInitialViewMode 无记忆时用全局设置', mod.resolveInitialViewMode(undefined, 'edit', true) === 'edit')
  check(
    'resolveInitialViewMode per-file 脏值回退全局设置',
    mod.resolveInitialViewMode('nope', 'preview', true) === 'preview'
  )
  check(
    'resolveInitialViewMode 全空时走旧布尔回退',
    mod.resolveInitialViewMode(undefined, undefined, false) === 'edit' &&
      mod.resolveInitialViewMode(undefined, undefined, true) === 'split'
  )

  // 滚动比例换算（同步滚动与 scrollTop 恢复共用）
  check('computeScrollRatio 边界值', mod.computeScrollRatio(0, 1000, 400) === 0 && mod.computeScrollRatio(600, 1000, 400) === 1)
  check('computeScrollRatio 中段比例', mod.computeScrollRatio(300, 1000, 400) === 0.5)
  check(
    'computeScrollRatio 内容不足一屏不产生 NaN',
    mod.computeScrollRatio(10, 300, 400) === 0 && mod.computeScrollRatio(NaN, 1000, 400) === 0
  )
  check('applyScrollRatio 是 computeScrollRatio 的逆运算', mod.applyScrollRatio(0.5, 1000, 400) === 300)
  check('applyScrollRatio 越界钳制', mod.applyScrollRatio(2, 1000, 400) === 600 && mod.applyScrollRatio(-1, 1000, 400) === 0)
  check('applyScrollRatio 不足一屏返回 0', mod.applyScrollRatio(0.7, 300, 400) === 0)

  // 三态常量与 i18n key
  check('MARKDOWN_VIEW_MODES 恰好三态且顺序为 edit/split/preview', JSON.stringify(mod.MARKDOWN_VIEW_MODES) === JSON.stringify(['edit', 'split', 'preview']))
  check(
    'viewModeLabelKey 三态各有唯一 key',
    mod.viewModeLabelKey('edit') === 'editor.viewModeEdit' &&
      mod.viewModeLabelKey('split') === 'editor.viewModeSplit' &&
      mod.viewModeLabelKey('preview') === 'editor.viewModePreview'
  )
}

/* ============================ 2. per-file 记忆（fileMeta） ============================ */
section('2. fileMeta store：per-file 视图模式记忆（真 pinia）')
{
  const mod = await bundleAndImport(
    `export { createPinia, setActivePinia } from 'pinia'
export { useFileMetaStore } from ${JSON.stringify(join(ROOT, 'src/renderer/src/stores/fileMeta.ts'))}`,
    'fileMeta.mjs'
  )
  mod.setActivePinia(mod.createPinia())

  const writes = []
  globalThis.window = {
    electronAPI: {
      storeGet: async () => ({}),
      storeSet: async (key, value) => {
        writes.push([key, value])
      }
    }
  }

  const store = mod.useFileMetaStore()
  check('fileMeta 初始无记忆', store.getMarkdownViewMode('/p/a.md') === undefined)

  store.setMarkdownViewMode('/p/a.md', 'preview')
  check('setMarkdownViewMode 后可读回（per-file 记忆）', store.getMarkdownViewMode('/p/a.md') === 'preview')
  check('记忆按文件路径隔离', store.getMarkdownViewMode('/p/b.md') === undefined)
  check(
    '写盘走 fileMetadata 键且带 markdownViewMode 字段',
    writes.length > 0 &&
      writes[writes.length - 1][0] === 'fileMetadata' &&
      writes[writes.length - 1][1]['/p/a.md'].markdownViewMode === 'preview',
    JSON.stringify(writes[writes.length - 1])
  )

  // 再次切换覆盖旧记忆（用户改模式后重开应恢复新模式）
  store.setMarkdownViewMode('/p/a.md', 'edit')
  check('再次 set 覆盖旧记忆', store.getMarkdownViewMode('/p/a.md') === 'edit')

  // 脏值（存档被手改/旧版本写入）不应被当真
  store.set('/p/dirty.md', { markdownViewMode: 'nonsense' })
  check('脏值不生效（读回 undefined 以回退全局设置）', store.getMarkdownViewMode('/p/dirty.md') === undefined)

  // 非法 mode 写入被忽略
  const before = JSON.stringify(store.get('/p/a.md'))
  store.setMarkdownViewMode('/p/a.md', 'nope')
  check('非法 mode 写入被忽略', JSON.stringify(store.get('/p/a.md')) === before)
}

/* ============================ 3. settings 兼容回退 ============================ */
section('3. settings store：markdownViewMode 与旧 markdownPreview 兼容（真 store）')
{
  const mod = await bundleAndImport(
    `export { createPinia, setActivePinia } from 'pinia'
export { useSettingsStore } from ${JSON.stringify(join(ROOT, 'src/renderer/src/stores/settings.ts'))}`,
    'settings.mjs'
  )
  // applyTheme 会写 documentElement 的属性/样式，给一个最小 stub
  const styleStub = { setProperty() {}, removeProperty() {} }
  globalThis.document = {
    documentElement: { setAttribute() {}, style: styleStub },
    body: { style: styleStub, classList: { add() {}, remove() {} } }
  }

  async function loadWith(storedSettings) {
    mod.setActivePinia(mod.createPinia())
    globalThis.window = {
      electronAPI: {
        storeGet: async () => storedSettings,
        storeSet: async () => {}
      }
    }
    const store = mod.useSettingsStore()
    await store.load()
    return store
  }

  const legacyOff = await loadWith({ markdownPreview: false })
  check("老存档 markdownPreview=false → markdownViewMode 'edit'", legacyOff.settings.markdownViewMode === 'edit', String(legacyOff.settings.markdownViewMode))

  const legacyOn = await loadWith({ markdownPreview: true })
  check("老存档 markdownPreview=true → markdownViewMode 'split'", legacyOn.settings.markdownViewMode === 'split', String(legacyOn.settings.markdownViewMode))

  const explicit = await loadWith({ markdownPreview: false, markdownViewMode: 'preview' })
  check('显式 markdownViewMode 优先于旧布尔', explicit.settings.markdownViewMode === 'preview', String(explicit.settings.markdownViewMode))

  const dirty = await loadWith({ markdownViewMode: 'wat' })
  check('存档脏值归一为默认 split', dirty.settings.markdownViewMode === 'split', String(dirty.settings.markdownViewMode))

  const fresh = await loadWith(null)
  check('全新安装默认 split', fresh.settings.markdownViewMode === 'split', String(fresh.settings.markdownViewMode))

  // update() 也要归一，脏值不得写进存档
  const upd = await loadWith({})
  await upd.update({ markdownViewMode: 'garbage' })
  check('update() 归一脏值 → split', upd.settings.markdownViewMode === 'split', String(upd.settings.markdownViewMode))
  await upd.update({ markdownViewMode: 'preview' })
  check('update() 接受合法值', upd.settings.markdownViewMode === 'preview', String(upd.settings.markdownViewMode))

  const defaults = upd.defaults
  check('defaults 暴露 markdownViewMode 默认 split', defaults.markdownViewMode === 'split', String(defaults.markdownViewMode))
}

/* ============================ 4. 组件源码守卫 ============================ */
section('4. FileTab / EditorTab 模板与脚本守卫')
{
  const files = ['src/renderer/src/components/center/FileTab.vue', 'src/renderer/src/components/center/EditorTab.vue']

  for (const rel of files) {
    const name = rel.split('/').pop()
    const src = readFileSync(join(ROOT, rel), 'utf8')
    const tplMatch = src.match(/<template>([\s\S]*?)<\/template>/)
    const tpl = (tplMatch ? tplMatch[1] : '').replace(/<!--[\s\S]*?-->/g, '')
    const script = src.slice(tplMatch ? tplMatch[0].length : 0)

    check(`${name} 存在 v-html 无关的预览 pane 类名 split-preview-pane`, /class="split-preview-pane"/.test(tpl))
    check(
      `${name} 三态控件渲染 MARKDOWN_VIEW_MODES 且点击走 setViewMode`,
      /v-for="mode in MARKDOWN_VIEW_MODES"/.test(tpl) && /@click="setViewMode\(mode\)"/.test(tpl)
    )
    check(`${name} 三态控件带当前态高亮与 aria-pressed`, /\{ active: viewMode === mode \}/.test(tpl) && /:aria-pressed="viewMode === mode"/.test(tpl))
    check(`${name} 三态控件只在 Markdown 文件显示`, /v-if="isMarkdown"[\s\S]{0,120}md-view-bar/.test(tpl))
    check(`${name} 旧两态按钮只在 HTML/SVG 显示（不与三态重复）`, /v-if="isSourcePreview"[\s\S]{0,120}preview-toggle-btn/.test(tpl))
    check(
      `${name} Monaco 容器用 v-show 隐藏（不 v-if 卸载）`,
      /ref="monacoEl"\s+v-show="!isPreviewOnly"\s+class="monaco-container"/.test(tpl) &&
        !/v-if="[^"]*"\s+ref="monacoEl"/.test(tpl)
    )
    check(`${name} MarkdownPreview 传 fill-width 放开 800px 限宽`, /<MarkdownPreview[\s\S]{0,200}fill-width/.test(tpl))
    check(`${name} 脚本导入 useMarkdownViewMode 的三态 API`, /from '\.\.\/\.\.\/composables\/useMarkdownViewMode'/.test(script) && /resolveInitialViewMode/.test(script))
    check(`${name} 切换模式写 per-file 记忆`, /fileMetaStore\.setMarkdownViewMode\(/.test(script))
    check(`${name} 切换后 nextTick 里 editor.layout()`, /function setViewMode\([\s\S]*?nextTick\(\(\) => \{[\s\S]*?editor\?\.layout\(\)/.test(script))
    check(`${name} 预览内容同步做了 debounce（不再每键 getValue）`, /function schedulePreviewSync\(\)/.test(script) && /if \(mdPreviewActive\.value\) schedulePreviewSync\(\)/.test(script))
    check(`${name} 单向同步滚动：onDidScrollChange → scrollToRatio`, /onDidScrollChange\(/.test(script) && /target\.scrollToRatio\(ratio\)/.test(script))
    check(`${name} 三态按钮 no-drag（自定义标题栏老坑）`, /\.md-view-btn \{[\s\S]{0,200}-webkit-app-region: no-drag/.test(src))
    check(`${name} 三态栏不再 absolute 浮在内容右上角`, !/\.md-view-bar \{[\s\S]{0,200}position: absolute/.test(src))
    check(`${name} 纯预览时预览 pane 去掉左侧分隔线`, /\.editor-split\.md-preview-only \.split-preview-pane/.test(src))
  }
}

section('5. MarkdownPreview：scrollTop 恢复 + A13 守卫锚点')
{
  const rel = 'src/renderer/src/components/center/MarkdownPreview.vue'
  const src = readFileSync(join(ROOT, rel), 'utf8')
  const tplMatch = src.match(/<template>([\s\S]*?)<\/template>/)
  const tpl = (tplMatch ? tplMatch[1] : '').replace(/<!--[\s\S]*?-->/g, '')
  const script = src.slice(tplMatch ? tplMatch[0].length : 0)

  // A13 源码守卫锚点（scripts/file-ref-resolve-selftest.mjs:589 依赖）
  check('模板仍含 v-html= 渲染容器（A13）', /v-html=/.test(tpl))
  check('模板仍接线 @mouseover="handleMarkdownLinkHover"（A13）', /@mouseover="handleMarkdownLinkHover"/.test(tpl))
  check('脚本仍引入 handleMarkdownLinkHover（A13）', /handleMarkdownLinkHover/.test(script))

  // scrollTop 恢复：渲染前记录 → nextTick 恢复
  const renderFn = /function render\(\)[\s\S]*?\n\}/.exec(script)
  check('存在 render() 函数', Boolean(renderFn))
  const renderSrc = renderFn ? renderFn[0] : ''
  check('render() 渲染前记录 scrollTop', /const prevTop = el \? el\.scrollTop : 0/.test(renderSrc))
  check('render() 渲染前记录滚动比例', /computeScrollRatio\(el\.scrollTop, el\.scrollHeight, el\.clientHeight\)/.test(renderSrc))
  check(
    'render() 在 nextTick 里恢复 scrollTop（高度未变恢复像素 / 变了按比例）',
    /void nextTick\(\(\) => \{[\s\S]*cur\.scrollTop = Math\.max\(0, Math\.min\(max, target\)\)/.test(renderSrc) &&
      /applyScrollRatio\(prevRatio, cur\.scrollHeight, cur\.clientHeight\)/.test(renderSrc)
  )
  check(
    'v-html 赋值发生在记录之后（顺序不能反）',
    renderSrc.indexOf('const prevTop') > -1 &&
      renderSrc.indexOf('html.value = md.render') > renderSrc.indexOf('const prevTop') &&
      renderSrc.indexOf('void nextTick') > renderSrc.indexOf('html.value = md.render')
  )

  // fillWidth prop 与限宽放开
  check('新增 fillWidth prop', /fillWidth\?: boolean/.test(script))
  check('fillWidth 通过 md-preview--fill 放开 max-width', /'md-preview--fill': fillWidth/.test(tpl) && /\.md-preview--fill \{\s*max-width: none;/.test(src))

  // 对外暴露滚动接口（供编辑器 → 预览单向同步）
  check('defineExpose 暴露 getScrollElement / scrollToRatio', /defineExpose\(\{ getScrollElement, scrollToRatio \}\)/.test(script))
  check('scrollToRatio 用 applyScrollRatio 写入', /function scrollToRatio\(ratio: number\)[\s\S]{0,220}applyScrollRatio\(ratio, el\.scrollHeight, el\.clientHeight\)/.test(script))
}

section('6. 设置项与 i18n 接线')
{
  const registrySrc = readFileSync(join(ROOT, 'src/renderer/src/settings/registry.ts'), 'utf8')
  const pageSrc = readFileSync(join(ROOT, 'src/renderer/src/components/settings/pages/EditorGitPage.vue'), 'utf8')
  const systemSrc = readFileSync(join(ROOT, 'src/renderer/src/components/settings/pages/SystemPage.vue'), 'utf8')

  const entryMatch = /id: 'editor\.markdownViewMode'[\s\S]*?keywords:/.exec(registrySrc)
  const entry = entryMatch ? entryMatch[0] : ''
  check('registry 新增 editor.markdownViewMode（select 三选项）', Boolean(entry) && /control: 'select'/.test(entry))
  check(
    'registry 三选项齐全（edit / split / preview）',
    /value: 'edit'/.test(entry) && /value: 'split'/.test(entry) && /value: 'preview'/.test(entry)
  )
  check('registry 不再保留旧的 editor.markdownPreview 开关（避免两个矛盾开关）', !/id: 'editor\.markdownPreview'/.test(registrySrc))
  check(
    'EditorGitPage 用 SettingSegmented 绑 markdownViewMode（页面锚点与 registry 齐平）',
    /setting-id="editor\.markdownViewMode"/.test(pageSrc) && /markdownViewModeOptions/.test(pageSrc)
  )
  check('SystemPage reset keys 含 markdownViewMode', /'markdownViewMode'/.test(systemSrc))

  // i18n：zh-CN 与 en 必须同时具备新 key（i18n-check 强制齐平）
  const zh = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const pick = (obj, path) => path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj)
  const keys = [
    'editor.viewModeLabel',
    'editor.viewModeEdit',
    'editor.viewModeSplit',
    'editor.viewModePreview',
    'settings.markdownViewMode',
    'settingsV2.editorGit.markdownViewModeDesc'
  ]
  for (const key of keys) {
    check(`i18n key 齐平：${key}`, typeof pick(zh, key) === 'string' && typeof pick(en, key) === 'string')
  }
}

/* ------------------------------ 收尾 ------------------------------ */
try {
  rmSync(WORK, { recursive: true, force: true })
} catch {
  /* ignore */
}
console.log(`\nmarkdown-view-mode 自检：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)
