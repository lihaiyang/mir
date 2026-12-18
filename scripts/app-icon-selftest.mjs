#!/usr/bin/env node
/**
 * app-icon:selftest —— 「设置 → 外观 → 应用图标」自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖内容：
 *   1. 色表不漂移：src/shared/appIcon.ts 的 APP_ICON_COLORS 与 scripts/gen-logo-colors.mjs
 *      的 PALETTE 名序列逐项相等且长度为 11；
 *   2. 资产齐全：build/icons/{1024,64,128,256}/logo-<c>.png 对 11 色均存在（缺就硬失败）；
 *   3. 纯函数行为（用 esbuild 把真实 TS 打成 CJS 后真跑）：默认值 classic、
 *      normalizeAppIcon 各种脏输入归一、appIconFile / appIconLabelKey；
 *   4. 设置存储：defaults.appIcon === 'classic'，load()/update() 都过 normalizeAppIcon；
 *   5. 接线：ipc.ts 的 store:set 回调体同时出现 refreshAppMenu / applyGlobalProxy /
 *      applyAppIconSetting；index.ts 启动块调 applyAppIconSetting，且旧 ICON_PATH 常量已下线；
 *   6. 不污染发布通道图标：src/main/appIcon.ts 与 scripts/sync-app-icons.mjs 都不写
 *      build/icon*.png|icns（verify-package.sh 会比对 sha256）；
 *   7. 热更可达：out/icons/logo-<c>.png 落在 hot bundle 的 core 判定内，且同步脚本
 *      写的就是 out/icons；
 *   8. UI 注册：SystemPage.vue appearance keys 含 appIcon、registry.ts 含 appearance.appIcon +
 *      settingKey: 'appIcon'、AppearancePage.vue 挂了 setting-id 且缩略图资产齐全、
 *      两语言 i18n key 齐全。
 *
 * 运行：npm run app-icon:selftest
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-app-icon-selftest-'))
const require = createRequire(import.meta.url)
const rel = (p) => join(root, p)
const read = (p) => readFileSync(rel(p), 'utf8')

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

function section(title) {
  console.log(`\n${title}`)
}

try {
  /* ── 0. 编译真实 shared 模块（esbuild → CJS） ─────────────────────────── */
  const outFile = join(work, 'appIcon.cjs')
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [rel('src/shared/appIcon.ts'), '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
    { cwd: root, stdio: 'pipe' }
  )
  const shared = require(outFile)
  const { APP_ICON_COLORS, APP_ICON_DEFAULT, APP_ICON_SETTINGS, normalizeAppIcon, appIconFile, appIconLabelKey } =
    shared

  /* ── 1. 色表不漂移 ────────────────────────────────────────────────── */
  section('1. 色表不漂移（APP_ICON_COLORS ↔ gen-logo-colors PALETTE）')
  const genSrc = read('scripts/gen-logo-colors.mjs')
  const palStart = genSrc.indexOf('const PALETTE = [')
  const palEnd = genSrc.indexOf(']', palStart)
  const paletteNames = [
    ...genSrc.slice(palStart, palEnd).matchAll(/\bname:\s*'([a-z0-9-]+)'/g)
  ].map((m) => m[1])
  check('PALETTE 解析出 11 个色名', paletteNames.length === 11, `实际 ${paletteNames.length}: ${paletteNames}`)
  check(
    'APP_ICON_COLORS 与 PALETTE 名序列逐项相等',
    JSON.stringify([...APP_ICON_COLORS]) === JSON.stringify(paletteNames),
    `shared=${JSON.stringify([...APP_ICON_COLORS])} gen=${JSON.stringify(paletteNames)}`
  )
  check('APP_ICON_SETTINGS = classic + 11 色', APP_ICON_SETTINGS.length === 12 && APP_ICON_SETTINGS[0] === 'classic')

  /* ── 2. 资产齐全（缺就硬失败，不静默跳过） ───────────────────────────── */
  section('2. 资产齐全（build/icons 下的 1024 / 64 / 128 / 256）')
  const sizeDirs = ['', '64/', '128/', '256/']
  for (const dir of sizeDirs) {
    for (const color of APP_ICON_COLORS) {
      const p = rel(`build/icons/${dir}logo-${color}.png`)
      const ok = existsSync(p) && statSync(p).size > 0
      check(`build/icons/${dir}logo-${color}.png 存在且非空`, ok)
    }
  }

  /* ── 3. 纯函数行为 ───────────────────────────────────────────────── */
  section('3. 纯函数行为')
  check("APP_ICON_DEFAULT === 'classic'", APP_ICON_DEFAULT === 'classic')
  check("normalizeAppIcon('red') === 'red'", normalizeAppIcon('red') === 'red')
  check("normalizeAppIcon('classic') === 'classic'", normalizeAppIcon('classic') === 'classic')
  check("normalizeAppIcon('nope') === 'classic'", normalizeAppIcon('nope') === 'classic')
  check("normalizeAppIcon(undefined) === 'classic'", normalizeAppIcon(undefined) === 'classic')
  check('normalizeAppIcon(null) === classic', normalizeAppIcon(null) === 'classic')
  check("normalizeAppIcon(123) === 'classic'", normalizeAppIcon(123) === 'classic')
  check("normalizeAppIcon('Blue') === 'classic'（大小写敏感，不做模糊匹配）", normalizeAppIcon('Blue') === 'classic')
  check('normalizeAppIcon 对 11 色全部原样返回', APP_ICON_COLORS.every((c) => normalizeAppIcon(c) === c))
  check("appIconFile('classic') === null", appIconFile('classic') === null)
  check("appIconFile('teal') === 'logo-teal.png'", appIconFile('teal') === 'logo-teal.png')
  check(
    "appIconLabelKey('classic') === 'settingsV2.appearance.appIconClassic'",
    appIconLabelKey('classic') === 'settingsV2.appearance.appIconClassic'
  )
  check(
    'appIconLabelKey 覆盖全部 12 个取值且互不相同',
    new Set(APP_ICON_SETTINGS.map((s) => appIconLabelKey(s))).size === 12
  )

  /* ── 4. 设置存储 ─────────────────────────────────────────────────── */
  section('4. 设置存储（stores/settings.ts）')
  const storeSrc = read('src/renderer/src/stores/settings.ts')
  check('defaults 里 appIcon: classic', /statusStyle: 'dotText',\s*\n\s*appIcon: 'classic',/.test(storeSrc))
  check("load() 归一 appIcon", /\(cleaned as any\)\.appIcon = normalizeAppIcon\(\(cleaned as any\)\.appIcon\)/.test(storeSrc))
  check(
    "update() 归一 appIcon",
    /if \('appIcon' in cleanPatch\) \{\s*\n\s*\/\/[^\n]*\n\s*cleanPatch\.appIcon = normalizeAppIcon\(cleanPatch\.appIcon\)/.test(
      storeSrc.replace(/\r/g, '')
    ) || /cleanPatch\.appIcon = normalizeAppIcon\(cleanPatch\.appIcon\)/.test(storeSrc)
  )
  check('Settings 接口声明 appIcon?: AppIconSetting', /appIcon\?: AppIconSetting/.test(storeSrc))

  /* ── 5. 接线 ────────────────────────────────────────────────────── */
  section('5. 接线（ipc.ts / index.ts / main appIcon.ts）')
  const ipcSrc = read('src/main/ipc.ts')
  const setIdx = ipcSrc.indexOf("ipcMain.handle('store:set'")
  const setBlock = setIdx >= 0 ? ipcSrc.slice(setIdx, setIdx + 600) : ''
  check('ipc.ts store:set 回调体含 refreshAppMenu', /if \(key === 'settings'\)[\s\S]*refreshAppMenu\(\)/.test(setBlock))
  check('ipc.ts store:set 回调体含 applyGlobalProxy', /if \(key === 'settings'\)[\s\S]*applyGlobalProxy\(\)/.test(setBlock))
  check(
    'ipc.ts store:set 回调体含 applyAppIconSetting((value as {...}).appIcon)',
    /if \(key === 'settings'\)[\s\S]*applyAppIconSetting\(\(value as \{[^}]*appIcon\?: unknown[^}]*\} \| undefined\)\?\.appIcon\)/.test(
      setBlock
    )
  )
  check('ipc.ts 从 ./appIcon 导入 applyAppIconSetting', /import \{ applyAppIconSetting \} from '\.\/appIcon'/.test(ipcSrc))

  const indexSrc = read('src/main/index.ts')
  const readyIdx = indexSrc.indexOf('app.whenReady()')
  const readyBlock = readyIdx >= 0 ? indexSrc.slice(readyIdx, readyIdx + 1400) : ''
  check('index.ts 启动块调用 applyAppIconSetting', /applyAppIconSetting\(startupAppIcon\)/.test(readyBlock))
  check(
    'index.ts 启动块从 store 的 settings.appIcon 读值',
    /getStore\(\)\.get\('settings'\) as \{ appIcon\?: unknown \}/.test(readyBlock)
  )
  check('index.ts 不再有旧的 ICON_PATH 常量（改为 main/appIcon.ts 统一解析）', !/const ICON_PATH\b/.test(indexSrc))
  check('index.ts 新建窗口用 getCurrentAppIconImage() 取图标', /getCurrentAppIconImage\(\)/.test(indexSrc))
  check('index.ts 从 ./appIcon 导入 applyAppIconSetting / getCurrentAppIconImage',
    /import \{ applyAppIconSetting, getCurrentAppIconImage \} from '\.\/appIcon'/.test(indexSrc))

  const mainIconSrc = read('src/main/appIcon.ts')
  check('main/appIcon.ts 走 getActiveOutRoot()/icons（热更可达）', /getActiveOutRoot\(\), 'icons', file\)/.test(mainIconSrc))
  check('main/appIcon.ts 回退 build/icons/256', /build\/icons\/256/.test(mainIconSrc))
  check('main/appIcon.ts 有幂等短路 lastAppliedId', /setting === lastAppliedId\) return setting/.test(mainIconSrc))
  check('main/appIcon.ts 用 app.dock.setIcon（macOS 一等公民）', /app\.dock\?\.setIcon\(img\)/.test(mainIconSrc))
  check('main/appIcon.ts 有 win.setIcon（Win/Linux best-effort）', /win\.setIcon\(img\)/.test(mainIconSrc))
  check('main/appIcon.ts 三重保险：existsSync + nativeImage + isEmpty', /existsSync\(path\)/.test(mainIconSrc) && /nativeImage\.createFromPath\(path\)/.test(mainIconSrc) && /img\.isEmpty\(\)/.test(mainIconSrc))

  /* ── 6. 不污染发布通道图标 ────────────────────────────────────────── */
  section('6. 不污染通道图标（build/icon*.png|icns 只读不写）')
  const WRITE_CALL = /(writeFileSync|writeFile|copyFileSync|renameSync|rmSync|unlinkSync|appendFileSync|createWriteStream|cpSync)\s*\(([\s\S]{0,200}?)\)/g
  for (const [label, file] of [
    ['src/main/appIcon.ts', 'src/main/appIcon.ts'],
    ['scripts/sync-app-icons.mjs', 'scripts/sync-app-icons.mjs']
  ]) {
    const src = read(file)
    const offenders = [...src.matchAll(WRITE_CALL)]
      .map((m) => m[0])
      .filter((call) => /build\/icon(\.|-dev\.|-dev\b|\b)[\w.-]*\.(png|icns)/.test(call))
    check(`${label} 无任何写 build/icon*.png|icns 的调用`, offenders.length === 0, offenders.join(' | '))
  }
  check(
    'src/main/appIcon.ts 的 fs 导入只有只读 API（existsSync）',
    /import \{ ([^}]+) \} from 'fs'/.test(mainIconSrc) &&
      /import \{ ([^}]+) \} from 'fs'/.exec(mainIconSrc)[1].trim() === 'existsSync'
  )
  check(
    'scripts/sync-app-icons.mjs 的写入目标是 out/icons 与 assets/app-icons',
    /const RUNTIME_DIR = join\(ROOT, 'out\/icons'\)/.test(read('scripts/sync-app-icons.mjs')) &&
      /const THUMB_DIR = join\(ROOT, 'src\/renderer\/src\/assets\/app-icons'\)/.test(
        read('scripts/sync-app-icons.mjs')
      )
  )

  /* ── 7. 热更可达 & 构建接线 ───────────────────────────────────────── */
  section('7. 热更可达（hot bundle core）与 build 脚本')
  const hotMod = await import(new URL('./build-hot-bundle.mjs', import.meta.url).href)
  check('build-hot-bundle.mjs 导出 classifyOutFile', typeof hotMod.classifyOutFile === 'function')
  if (typeof hotMod.classifyOutFile === 'function') {
    for (const color of APP_ICON_COLORS) {
      const bucket = hotMod.classifyOutFile(`icons/logo-${color}.png`)
      check(`hot bundle 判定 icons/logo-${color}.png === core`, bucket === 'core', `实际 ${bucket}`)
    }
    check('对照：main/bootstrap.js 仍被 skip', hotMod.classifyOutFile('main/bootstrap.js') === 'skip')
  }
  const pkgSrc = read('package.json')
  const buildLine = /"build": "([^"]+)"/.exec(pkgSrc)?.[1] ?? ''
  check(
    'package.json build 先同步图标再 electron-vite build + write-build-meta',
    /^node scripts\/sync-app-icons\.mjs && electron-vite build && node scripts\/write-build-meta\.mjs$/.test(buildLine),
    buildLine
  )
  check('package.json 注册 icons:sync 脚本', /"icons:sync": "node scripts\/sync-app-icons\.mjs"/.test(pkgSrc))
  check('package.json 注册 app-icon:selftest 脚本', /"app-icon:selftest": "node scripts\/app-icon-selftest\.mjs"/.test(pkgSrc))
  const selftestLine = /"selftest": "([^"]+)"/.exec(pkgSrc)?.[1] ?? ''
  check('selftest 链包含 app-icon:selftest', /npm run --silent app-icon:selftest/.test(selftestLine))
  // out/ 存在（跑过 build）时，运行期图标必须已经就位
  if (existsSync(rel('out'))) {
    for (const color of APP_ICON_COLORS) {
      check(`out/icons/logo-${color}.png 已就位`, existsSync(rel(`out/icons/logo-${color}.png`)))
    }
  } else {
    console.log('  SKIP  out/ 尚未构建（npm run build 后本项会校验 out/icons）')
  }

  /* ── 8. UI 注册与 i18n ──────────────────────────────────────────── */
  section('8. UI 注册与 i18n')
  const systemSrc = read('src/renderer/src/components/settings/pages/SystemPage.vue')
  const appearanceKeys = /id: 'appearance',[\s\S]{0,400}?keys: \[([^\]]*)\]/.exec(systemSrc)?.[1] ?? ''
  check("SystemPage.vue appearance keys 含 'appIcon'", appearanceKeys.includes("'appIcon'"), appearanceKeys.trim())

  const registrySrc = read('src/renderer/src/settings/registry.ts')
  check("registry.ts 含 id: 'appearance.appIcon'", /id: 'appearance\.appIcon'/.test(registrySrc))
  const appIconEntry =
    /id: 'appearance\.appIcon'[\s\S]{0,1600}?keywords: \[[\s\S]*?\]/.exec(registrySrc)?.[0] ?? ''
  check("registry 条目 settingKey: 'appIcon'", /settingKey: 'appIcon'/.test(appIconEntry))
  check("registry 条目 route: 'appearance'", /route: 'appearance'/.test(appIconEntry))
  check("registry 条目 control: 'select'", /control: 'select'/.test(appIconEntry))
  check('registry 条目 options 由 APP_ICON_SETTINGS 派生（含 classic + 11 色）',
    /APP_ICON_SETTINGS\.map\([\s\S]{0,120}appIconLabelKey/.test(appIconEntry))
  check("registry keywords 含 icon / dock / logo / 图标 / 应用图标 / 配色",
    ['icon', 'dock', 'logo', '图标', '应用图标', '配色'].every((k) => appIconEntry.includes(`'${k}'`)))

  const appearanceSrc = read('src/renderer/src/components/settings/pages/AppearancePage.vue')
  check('AppearancePage.vue 挂了 setting-id="appearance.appIcon"', /setting-id="appearance\.appIcon"/.test(appearanceSrc))
  // glob 前缀写错是静默坑（Vite 只会返回空对象，缩略图全部变占位字）：
  // 这里把前缀按 AppearancePage.vue 所在目录真实解一遍，逐色断言文件真能解析到。
  const appearanceDir = 'src/renderer/src/components/settings/pages'
  const globPrefix = relative(rel(appearanceDir), rel('src/renderer/src/assets/app-icons')).replace(/\\/g, '/')
  check(
    `AppearancePage.vue 缩略图走 import.meta.glob('${globPrefix}/logo-*.png')`,
    appearanceSrc.includes(`import.meta.glob('${globPrefix}/logo-*.png'`)
  )
  check(
    '缩略图查表 key 前缀与 glob 一致',
    appearanceSrc.includes('appIconThumbs[`' + globPrefix + '/logo-${color}.png`]')
  )
  for (const color of APP_ICON_COLORS) {
    check(
      `glob 前缀解析得到 assets/app-icons/logo-${color}.png`,
      existsSync(resolve(rel(appearanceDir), globPrefix, `logo-${color}.png`))
    )
  }
  check('AppearancePage.vue 复用 .ap-swatch 选中 ring', /class="ap-swatch ap-icon-swatch"/.test(appearanceSrc))
  check('AppearancePage.vue 说明只改 Dock / 窗口图标（文案走 i18n key appIconDesc）',
    /settingsV2\.appearance\.appIconDesc/.test(appearanceSrc))
  for (const color of APP_ICON_COLORS) {
    const p = rel(`src/renderer/src/assets/app-icons/logo-${color}.png`)
    check(`渲染层缩略图 assets/app-icons/logo-${color}.png 存在且非空`, existsSync(p) && statSync(p).size > 0)
  }

  const locales = {
    'zh-CN': JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json')),
    en: JSON.parse(read('src/renderer/src/i18n/locales/en.json'))
  }
  for (const [locale, data] of Object.entries(locales)) {
    check(`${locale}.settings.appIcon 存在`, typeof data?.settings?.appIcon === 'string')
    const appearance = data?.settingsV2?.appearance ?? {}
    check(`${locale} 有 appIconDesc`, typeof appearance.appIconDesc === 'string' && appearance.appIconDesc.length > 0)
    for (const setting of APP_ICON_SETTINGS) {
      const key = appIconLabelKey(setting).replace('settingsV2.appearance.', '')
      check(`${locale}.settingsV2.appearance.${key} 存在`, typeof appearance[key] === 'string' && appearance[key].length > 0)
    }
  }

  /* ── 9. 行为级断言：打桩 electron / hotRuntime，真跑 src/main/appIcon.ts ── */
  section('9. 行为级断言（真跑 main/appIcon.ts：win32 还原 / macOS 零回归 / dev 通道）')
  const esbuild = require('esbuild')
  const stubDir = join(work, 'stubs')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(
    join(stubDir, 'electron.cjs'),
    'const h = globalThis.__APP_ICON_HARNESS__\n' +
      'module.exports = { app: h.app, BrowserWindow: h.BrowserWindow, nativeImage: h.nativeImage }\n'
  )
  writeFileSync(
    join(stubDir, 'hotRuntime.cjs'),
    'module.exports = { getActiveOutRoot: () => globalThis.__APP_ICON_HARNESS__.outRoot }\n'
  )
  // 放在 bundle/main/ 下：__dirname/../../build = work/build（不和仓库 build/ 混）
  const bundleOut = join(work, 'bundle', 'main', 'appIcon.cjs')
  await esbuild.build({
    entryPoints: [rel('src/main/appIcon.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundleOut,
    plugins: [
      {
        name: 'stub-electron-hotruntime',
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.cjs') }))
          build.onResolve({ filter: /^\.\/hotRuntime$/ }, () => ({ path: join(stubDir, 'hotRuntime.cjs') }))
        }
      }
    ]
  })
  check('行为级：esbuild 打包 main/appIcon.ts（打桩 electron/hotRuntime）成功', existsSync(bundleOut))

  const outRoot = join(work, 'outroot')
  mkdirSync(join(outRoot, 'icons'), { recursive: true })
  // 只要 existsSync 命中即可：nativeImage 是桩，不解析 PNG
  writeFileSync(join(outRoot, 'icons', 'logo-red.png'), 'stub-red')
  const RED_SRC = join(outRoot, 'icons', 'logo-red.png')
  const DEFAULT_ICON = { __src: 'exe-default-icon', isEmpty: () => false }
  const realPlatform = process.platform
  const flush = () => new Promise((r) => setImmediate(r))

  /** 重置模块缓存 + 播放新场景（模块级状态跟随重置），返回调用记录。 */
  const loadScenario = ({ platform, packaged }) => {
    const calls = { setIcon: [], dock: [], getFileIcon: 0 }
    const wins = [0, 1].map((i) => ({
      i,
      isDestroyed: () => false,
      setIcon: (img) => calls.setIcon.push({ win: i, src: img?.__src })
    }))
    globalThis.__APP_ICON_HARNESS__ = {
      outRoot,
      nativeImage: { createFromPath: (p) => ({ __src: p, isEmpty: () => false }) },
      BrowserWindow: { getAllWindows: () => wins },
      app: {
        isPackaged: packaged,
        getAppPath: () => join(work, 'app-root'),
        dock: { setIcon: (img) => calls.dock.push(img?.__src) },
        getFileIcon: () => {
          calls.getFileIcon++
          return Promise.resolve(DEFAULT_ICON)
        }
      }
    }
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    delete require.cache[require.resolve(bundleOut)]
    return { mod: require(bundleOut), calls }
  }

  // 场景 A：win32 打包版（classic 解析不到图像）—— red → classic 必须还原窗口图标
  {
    const { mod, calls } = loadScenario({ platform: 'win32', packaged: true })
    mod.applyAppIconSetting('classic')
    await flush()
    check('M1: win32 打包版启动 classic 不动窗口（0 次 setIcon）', calls.setIcon.length === 0, JSON.stringify(calls.setIcon))
    check('M1: 启动 classic 已在后台预取默认图标（getFileIcon 1 次）', calls.getFileIcon === 1, String(calls.getFileIcon))
    mod.applyAppIconSetting('red')
    check(
      'win32 打包版 apply("red") → 两个窗口都设成 out/icons/logo-red.png',
      calls.setIcon.length === 2 && calls.setIcon.every((c) => c.src === RED_SRC),
      JSON.stringify(calls.setIcon)
    )
    const afterRed = calls.setIcon.length
    mod.applyAppIconSetting('red')
    check('win32 打包版重复 apply("red") 幂等短路（不重复 setIcon）', calls.setIcon.length === afterRed)
    mod.applyAppIconSetting('classic')
    const restored = calls.setIcon.slice(afterRed)
    check(
      'M1: win32 打包版 apply("classic") 不提前 return → 两个窗口还原为默认图标',
      restored.length === 2 && restored.every((c) => c.src === DEFAULT_ICON.__src),
      JSON.stringify(calls.setIcon)
    )
    mod.applyAppIconSetting('classic')
    check('win32 打包版重复 apply("classic") 幂等短路', calls.setIcon.length === afterRed + 2)
  }

  // 场景 B：macOS 打包版 —— classic 完全不动 Dock（零回归），red 走 dock.setIcon
  {
    const { mod, calls } = loadScenario({ platform: 'darwin', packaged: true })
    mod.applyAppIconSetting('classic')
    check('macOS 打包版启动 classic 不碰 Dock（0 次 dock.setIcon，零回归）', calls.dock.length === 0, JSON.stringify(calls.dock))
    check('macOS 分支不调 win.setIcon / getFileIcon', calls.setIcon.length === 0 && calls.getFileIcon === 0)
    mod.applyAppIconSetting('red')
    check(
      'macOS 打包版 apply("red") → dock.setIcon 1 次，图像来自 out/icons/logo-red.png',
      calls.dock.length === 1 && calls.dock[0] === RED_SRC,
      JSON.stringify(calls.dock)
    )
  }

  // 场景 C：未打包 dev —— classic 仍读 build/icon-dev.png（既有行为不变）
  {
    mkdirSync(join(work, 'build'), { recursive: true })
    writeFileSync(join(work, 'build', 'icon-dev.png'), 'stub-dev')
    writeFileSync(join(work, 'build', 'icon.png'), 'stub-stable')
    const { mod, calls } = loadScenario({ platform: 'linux', packaged: false })
    mod.applyAppIconSetting('classic')
    const devIcon = join(work, 'build', 'icon-dev.png')
    // tmpdir 在 macOS 上会经 /private 符号链解析，这里按末尾路径比较
    check(
      'dev（未打包）classic 仍读 build/icon-dev.png',
      calls.setIcon.length === 2 && calls.setIcon.every((c) => c.src === devIcon || c.src.endsWith('/build/icon-dev.png')),
      JSON.stringify(calls.setIcon)
    )
  }

  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  delete globalThis.__APP_ICON_HARNESS__
} catch (error) {
  failed++
  console.error('\n[app-icon-selftest] 未捕获异常：', error?.stack || error)
} finally {
  try {
    rmSync(work, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\n[app-icon-selftest] 通过 ${passed} / 失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
