#!/usr/bin/env node
/**
 * app-icon:selftest —— 「设置 → 外观 → 应用图标」自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖内容：
 *   1. 色表不漂移：src/shared/appIcon.ts 的 APP_ICON_COLORS 与 scripts/gen-logo-colors.mjs
 *      的 PALETTE 名序列逐项相等且长度为 16；默认值 'black' 仍排首位；
 *   1b. 配色质量门禁：每档顶部 stop 对底板 #FEFEFE 的 WCAG 对比度 ≥ 2.8（防浅底浅字）、
 *      相邻两档 CIELab ΔE ≥ 12（设置页并排可区分）、色相铺开（红橙黄绿青蓝紫粉棕灰黑白齐全）；
 *   2. 资产齐全：build/icons/{1024,64,128,256}/logo-<c>.png 对 16 色均存在（缺就硬失败）；
 *   3. 纯函数行为（用 esbuild 把真实 TS 打成 CJS 后真跑）：默认值 black、
 *      normalizeAppIcon 各种脏输入归一（含已下线的旧值 'classic' → 默认值）、
 *      appIconFile / appIconLabelKey；
 *   4. 设置存储：defaults.appIcon === APP_ICON_DEFAULT（'black'），load()/update() 都过 normalizeAppIcon；
 *   10. 「原版（classic）」已彻底下线：可选列表 / 常量 / i18n key / 代码分支全无残留；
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
/** 去掉 // 与 /* *\/ 注释后的源码（用于「不再有某某代码/取值」的负向断言，避免被说明性注释误伤）。 */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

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
  check('PALETTE 解析出 16 个色名', paletteNames.length === 16, `实际 ${paletteNames.length}: ${paletteNames}`)
  check(
    'APP_ICON_COLORS 与 PALETTE 名序列逐项相等',
    JSON.stringify([...APP_ICON_COLORS]) === JSON.stringify(paletteNames),
    `shared=${JSON.stringify([...APP_ICON_COLORS])} gen=${JSON.stringify(paletteNames)}`
  )
  check(
    'APP_ICON_SETTINGS = 16 色（与 APP_ICON_COLORS 逐项相等，默认 black 排首位）',
    APP_ICON_SETTINGS.length === 16 &&
      JSON.stringify([...APP_ICON_SETTINGS]) === JSON.stringify([...APP_ICON_COLORS]) &&
      APP_ICON_SETTINGS[0] === 'black'
  )
  check(
    '新增 5 档（magenta / brown / gold / lime / cyan）都在色表里',
    ['magenta', 'brown', 'gold', 'lime', 'cyan'].every((c) => APP_ICON_SETTINGS.includes(c))
  )
  check(
    '色相铺开：红/橙/黄(金)/绿/青/蓝/紫/粉(品红)/棕/灰/黑 都有对应档位',
    [
      'red', // 红
      'orange', // 橙
      'amber', 'gold', // 黄（琥珀 / 金黄）
      'green', 'lime', // 绿（绿 / 黄绿）
      'teal', 'cyan', // 青（青绿 / 湖蓝）
      'blue', 'indigo', // 蓝（蓝 / 靛蓝）
      'violet', 'magenta', 'rose', // 紫 / 品红 / 玫瑰
      'brown', // 棕
      'graphite', // 灰
      'black' // 黑
    ].every((c) => APP_ICON_SETTINGS.includes(c))
  )

  /* ── 1b. 配色质量门禁（对比度 / 相邻可区分） ───────────────────────── */
  section('1b. 配色质量门禁（WCAG 对比度 vs 底板 #FEFEFE / 相邻 CIELab ΔE）')
  const palBlock = genSrc.slice(palStart, palEnd)
  const palette = [...palBlock.matchAll(/\{\s*name:\s*'([a-z0-9-]+)',\s*top:\s*'(#[0-9A-Fa-f]{6})',\s*bottom:\s*'(#[0-9A-Fa-f]{6})'/g)].map(
    (m) => ({ name: m[1], top: m[2], bottom: m[3] })
  )
  check('PALETTE 的 top/bottom 色值可解析（16 条）', palette.length === 16, `实际 ${palette.length}`)
  const hexToRgb = (hex) => [0, 2, 4].map((i) => parseInt(hex.replace('#', '').slice(i, i + 2), 16))
  const srgbLin = (v) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  const relLum = (hex) => {
    const [r, g, b] = hexToRgb(hex).map(srgbLin)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const PLATE = '#FEFEFE'
  const contrastVsPlate = (hex) => {
    const a = relLum(hex)
    const b = relLum(PLATE)
    const [hi, lo] = a > b ? [a, b] : [b, a]
    return (hi + 0.05) / (lo + 0.05)
  }
  const toLab = (hex) => {
    const [r, g, b] = hexToRgb(hex).map(srgbLin)
    const X = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047
    const Y = r * 0.2126 + g * 0.7152 + b * 0.0722
    const Z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
    const fx = f(X)
    const fy = f(Y)
    const fz = f(Z)
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
  }
  const deltaE = (a, b) => {
    const A = toLab(a)
    const B = toLab(b)
    return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2])
  }
  const mixHex = (a, b) => {
    const [ra, ga, ba] = hexToRgb(a)
    const [rb, gb, bb] = hexToRgb(b)
    const to2 = (v) => ('0' + Math.round(v).toString(16)).slice(-2)
    return '#' + to2((ra + rb) / 2) + to2((ga + gb) / 2) + to2((ba + bb) / 2)
  }
  const CONTRAST_MIN = 2.8
  for (const p of palette) {
    const cTop = contrastVsPlate(p.top)
    const cBot = contrastVsPlate(p.bottom)
    const cMid = contrastVsPlate(mixHex(p.top, p.bottom))
    check(
      `${p.name}: 对比度达标（top ${cTop.toFixed(2)} / mid ${cMid.toFixed(2)} / bottom ${cBot.toFixed(2)}，门禁 top ≥ ${CONTRAST_MIN} / mid ≥ 3.5 / bottom ≥ 4.0）`,
      cTop >= CONTRAST_MIN && cMid >= 3.5 && cBot >= 4.0
    )
  }
  for (let i = 0; i + 1 < palette.length; i++) {
    const d = deltaE(mixHex(palette[i].top, palette[i].bottom), mixHex(palette[i + 1].top, palette[i + 1].bottom))
    check(
      `相邻可区分：${palette[i].name} → ${palette[i + 1].name} ΔE=${d.toFixed(1)} ≥ 12`,
      d >= 12
    )
  }
  check(
    "可选列表里已没有「原版」：不含 'classic' / 'original' / 'default'",
    !APP_ICON_SETTINGS.some((v) => ['classic', 'original', 'default', 'builtin'].includes(String(v)))
  )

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

  check(
    '16 个色档全部有 build/icons/{1024,64,128,256} 资产（防加色漏资产）',
    APP_ICON_COLORS.every((c) =>
      sizeDirs.every((dir) => existsSync(rel(`build/icons/${dir}logo-${c}.png`)))
    )
  )

  /* ── 3. 纯函数行为 ───────────────────────────────────────────────── */
  section('3. 纯函数行为')
  check("APP_ICON_DEFAULT === 'black'", APP_ICON_DEFAULT === 'black')
  check('默认值是一个真实可选图标（在 APP_ICON_SETTINGS 内，且有图标资产）', (() => {
    if (!APP_ICON_SETTINGS.includes(APP_ICON_DEFAULT)) return false
    const f = appIconFile(APP_ICON_DEFAULT)
    return typeof f === 'string' && f.length > 0 && existsSync(rel(`build/icons/64/${f}`))
  })())
  check("normalizeAppIcon('red') === 'red'", normalizeAppIcon('red') === 'red')
  check("normalizeAppIcon('black') === 'black'", normalizeAppIcon('black') === 'black')
  // 老用户存档里可能还存着已下线的「原版」值 'classic'：必须安全映射到默认值，不崩不空白
  check(
    "迁移：normalizeAppIcon('classic') === 'black'（旧「原版」值 → 新默认值）",
    normalizeAppIcon('classic') === APP_ICON_DEFAULT
  )
  check("迁移：normalizeAppIcon('original') === 'black'", normalizeAppIcon('original') === APP_ICON_DEFAULT)
  check("normalizeAppIcon('nope') === 'black'", normalizeAppIcon('nope') === APP_ICON_DEFAULT)
  check("normalizeAppIcon(undefined) === 'black'", normalizeAppIcon(undefined) === APP_ICON_DEFAULT)
  check('normalizeAppIcon(null) === black', normalizeAppIcon(null) === APP_ICON_DEFAULT)
  check("normalizeAppIcon(123) === 'black'", normalizeAppIcon(123) === APP_ICON_DEFAULT)
  check("normalizeAppIcon('Blue') === 'black'（大小写敏感，不做模糊匹配）", normalizeAppIcon('Blue') === APP_ICON_DEFAULT)
  check('normalizeAppIcon 对 16 色全部原样返回', APP_ICON_COLORS.every((c) => normalizeAppIcon(c) === c))
  check("appIconFile('black') === 'logo-black.png'", appIconFile('black') === 'logo-black.png')
  check("appIconFile('teal') === 'logo-teal.png'", appIconFile('teal') === 'logo-teal.png')
  check(
    'appIconFile 对全部 16 个取值都返回非空文件名（不再有「没有独立文件」的取值）',
    APP_ICON_SETTINGS.every((s) => typeof appIconFile(s) === 'string' && appIconFile(s).length > 0)
  )
  check(
    "appIconLabelKey('black') === 'settingsV2.appearance.appIconBlack'",
    appIconLabelKey('black') === 'settingsV2.appearance.appIconBlack'
  )
  check(
    'appIconLabelKey 覆盖全部 16 个取值且互不相同',
    new Set(APP_ICON_SETTINGS.map((s) => appIconLabelKey(s))).size === 16
  )
  check(
    "已下线的「原版」没有 i18n key：labelKey 不再产出 appIconClassic",
    APP_ICON_SETTINGS.every((s) => appIconLabelKey(s) !== 'settingsV2.appearance.appIconClassic')
  )

  /* ── 4. 设置存储 ─────────────────────────────────────────────────── */
  section('4. 设置存储（stores/settings.ts）')
  const storeSrc = read('src/renderer/src/stores/settings.ts')
  check(
    "defaults 里 appIcon === APP_ICON_DEFAULT（'black'）",
    /statusStyle: 'dotText',[\s\S]{0,200}?appIcon: APP_ICON_DEFAULT,/.test(storeSrc) &&
      /import \{[^}]*\bAPP_ICON_DEFAULT\b[^}]*\} from '\.\.\/\.\.\/\.\.\/shared\/appIcon'/.test(storeSrc)
  )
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
  const mainIconCode = stripComments(mainIconSrc)
  check('main/appIcon.ts 走 getActiveOutRoot()/icons（热更可达）', /getActiveOutRoot\(\), 'icons', file\)/.test(mainIconSrc))
  check('main/appIcon.ts 回退 build/icons/256', /build\/icons\/256/.test(mainIconSrc))
  check('main/appIcon.ts 有幂等短路 lastAppliedId', /setting === lastAppliedId\) return setting/.test(mainIconSrc))
  check('main/appIcon.ts 用 app.dock.setIcon（macOS 一等公民）', /app\.dock\?\.setIcon\(img\)/.test(mainIconSrc))
  check('main/appIcon.ts 有 win.setIcon（Win/Linux best-effort）', /win\.setIcon\(img\)/.test(mainIconSrc))
  check('main/appIcon.ts 三重保险：existsSync + nativeImage + isEmpty', /existsSync\(path\)/.test(mainIconSrc) && /nativeImage\.createFromPath\(path\)/.test(mainIconSrc) && /img\.isEmpty\(\)/.test(mainIconSrc))
  // 「原版」下线后不应再有通道图标候选 / 回退默认图标 / 还原窗口默认图标这类分支
  check('main/appIcon.ts 已无 classicIconCandidates（通道图标候选）', !/classicIconCandidates/.test(mainIconCode))
  check('main/appIcon.ts 代码里不再出现 build/icon.png|icon-dev.png|icon.icns 路径',
    !/icon-dev\.png|icon\.icns|build\/icon\.png/.test(mainIconCode))
  check('main/appIcon.ts 不再预取/还原默认窗口图标（getFileIcon / windowsOverridden / dockOverridden）',
    !/getFileIcon|windowsOverridden|dockOverridden|prefetchDefaultWindowIcon/.test(mainIconCode))
  check("main/appIcon.ts 当前值默认取 APP_ICON_DEFAULT", /let currentSetting: AppIconSetting = APP_ICON_DEFAULT/.test(mainIconSrc))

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
  check('registry 条目 options 由 APP_ICON_SETTINGS 派生（16 色，无原版）',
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
    check(`${locale} 已删除 appIconClassic（原版）key`, !('appIconClassic' in (data?.settingsV2?.appearance ?? {})))
    const appearance = data?.settingsV2?.appearance ?? {}
    check(`${locale} 有 appIconDesc`, typeof appearance.appIconDesc === 'string' && appearance.appIconDesc.length > 0)
    for (const setting of APP_ICON_SETTINGS) {
      const key = appIconLabelKey(setting).replace('settingsV2.appearance.', '')
      check(`${locale}.settingsV2.appearance.${key} 存在`, typeof appearance[key] === 'string' && appearance[key].length > 0)
    }
  }

  check(
    '16 个色档在 zh-CN / en 都有名称 key（防加色漏文案）',
    Object.values(locales).every((data) => {
      const appearance = data?.settingsV2?.appearance ?? {}
      return APP_ICON_SETTINGS.every((setting) => {
        const key = appIconLabelKey(setting).replace('settingsV2.appearance.', '')
        return typeof appearance[key] === 'string' && appearance[key].length > 0
      })
    })
  )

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
  writeFileSync(join(outRoot, 'icons', 'logo-black.png'), 'stub-black')
  writeFileSync(join(outRoot, 'icons', 'logo-red.png'), 'stub-red')
  const BLACK_SRC = join(outRoot, 'icons', 'logo-black.png')
  const RED_SRC = join(outRoot, 'icons', 'logo-red.png')
  const realPlatform = process.platform
  const flush = () => new Promise((r) => setImmediate(r))

  /** 重置模块缓存 + 播放新场景（模块级状态跟随重置），返回调用记录。 */
  const loadScenario = ({ platform, packaged, root = outRoot }) => {
    const calls = { setIcon: [], dock: [], getFileIcon: 0 }
    const wins = [0, 1].map((i) => ({
      i,
      isDestroyed: () => false,
      setIcon: (img) => calls.setIcon.push({ win: i, src: img?.__src })
    }))
    globalThis.__APP_ICON_HARNESS__ = {
      outRoot: root,
      nativeImage: { createFromPath: (p) => ({ __src: p, isEmpty: () => false }) },
      BrowserWindow: { getAllWindows: () => wins },
      app: {
        isPackaged: packaged,
        getAppPath: () => join(work, 'app-root'),
        dock: { setIcon: (img) => calls.dock.push(img?.__src) },
        getFileIcon: () => {
          calls.getFileIcon++
          return Promise.resolve({ __src: 'exe-default-icon', isEmpty: () => false })
        }
      }
    }
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    delete require.cache[require.resolve(bundleOut)]
    return { mod: require(bundleOut), calls }
  }

  // 场景 A：win32 打包版 —— 默认 black 走 out/icons/logo-black.png；选 red 走 logo-red.png；
  //         老存档里的 'classic' 必须被归一成 black（不落回 exe 默认图标、不空白）
  {
    const { mod, calls } = loadScenario({ platform: 'win32', packaged: true })
    mod.applyAppIconSetting(undefined)
    check(
      'A: win32 打包版启动（未设置 → 默认 black）→ 两个窗口设成 out/icons/logo-black.png',
      calls.setIcon.length === 2 && calls.setIcon.every((c) => c.src === BLACK_SRC),
      JSON.stringify(calls.setIcon)
    )
    check('A: 不再预取 exe 默认图标（getFileIcon 0 次）', calls.getFileIcon === 0, String(calls.getFileIcon))
    mod.applyAppIconSetting('red')
    check(
      'A: win32 打包版 apply("red") → 两个窗口都设成 out/icons/logo-red.png',
      calls.setIcon.length === 4 && calls.setIcon.slice(2).every((c) => c.src === RED_SRC),
      JSON.stringify(calls.setIcon)
    )
    const afterRed = calls.setIcon.length
    mod.applyAppIconSetting('red')
    check('A: win32 打包版重复 apply("red") 幂等短路（不重复 setIcon）', calls.setIcon.length === afterRed)
    const migrated = mod.applyAppIconSetting('classic')
    const restored = calls.setIcon.slice(afterRed)
    check(
      'A: 迁移：apply("classic") 返回归一后的 black',
      migrated === 'black',
      String(migrated)
    )
    check(
      'A: 迁移：apply("classic") → 两个窗口设成 logo-black.png（不是 exe 默认图标、不空白）',
      restored.length === 2 && restored.every((c) => c.src === BLACK_SRC),
      JSON.stringify(calls.setIcon)
    )
    mod.applyAppIconSetting('classic')
    check('A: 迁移后再 apply("classic") 幂等短路', calls.setIcon.length === afterRed + 2)
    check('A: 全程未调用 getFileIcon（还原默认图标分支已删除）', calls.getFileIcon === 0, String(calls.getFileIcon))
  }

  // 场景 B：macOS 打包版 —— 一律走 dock.setIcon（默认 black / red / 旧值 classic 归一到 black）
  {
    const { mod, calls } = loadScenario({ platform: 'darwin', packaged: true })
    mod.applyAppIconSetting(undefined)
    check(
      'B: macOS 打包版启动（默认 black）→ dock.setIcon 1 次，图像来自 out/icons/logo-black.png',
      calls.dock.length === 1 && calls.dock[0] === BLACK_SRC,
      JSON.stringify(calls.dock)
    )
    check('B: macOS 分支不调 win.setIcon', calls.setIcon.length === 0, JSON.stringify(calls.setIcon))
    mod.applyAppIconSetting('red')
    check(
      'B: macOS 打包版 apply("red") → dock.setIcon 第 2 次，图像来自 out/icons/logo-red.png',
      calls.dock.length === 2 && calls.dock[1] === RED_SRC,
      JSON.stringify(calls.dock)
    )
    mod.applyAppIconSetting('classic')
    check(
      'B: macOS 迁移：apply("classic") → dock.setIcon 第 3 次，图像回到 logo-black.png',
      calls.dock.length === 3 && calls.dock[2] === BLACK_SRC,
      JSON.stringify(calls.dock)
    )
  }

  // 场景 C：未打包 dev —— 同样走 out/icons（不再有 build/icon-dev.png 通道图标分支）
  {
    mkdirSync(join(work, 'build'), { recursive: true })
    writeFileSync(join(work, 'build', 'icon-dev.png'), 'stub-dev')
    writeFileSync(join(work, 'build', 'icon.png'), 'stub-stable')
    const { mod, calls } = loadScenario({ platform: 'linux', packaged: false })
    mod.applyAppIconSetting(undefined)
    check(
      'C: dev（未打包）默认 black → 两个窗口读 out/icons/logo-black.png（不读 build/icon-dev.png）',
      calls.setIcon.length === 2 &&
        calls.setIcon.every((c) => c.src === BLACK_SRC || c.src.endsWith('/outroot/icons/logo-black.png')),
      JSON.stringify(calls.setIcon)
    )
  }

  // 场景 D：资产缺失（旧安装包 / 热更包未带 out/icons）—— 静默跳过，不崩、不空白、不回退原版
  {
    const emptyRoot = join(work, 'outroot-empty')
    mkdirSync(emptyRoot, { recursive: true })
    const { mod, calls } = loadScenario({ platform: 'linux', packaged: true, root: emptyRoot })
    let ret
    try {
      ret = mod.applyAppIconSetting('red')
    } catch (error) {
      ret = null
      check('D: 资产缺失时 applyAppIconSetting 不抛异常', false, String(error))
    }
    check('D: 资产缺失时仍返回归一后的取值 red', ret === 'red', String(ret))
    check('D: 资产缺失时不动任何窗口（0 次 setIcon）', calls.setIcon.length === 0, JSON.stringify(calls.setIcon))
    check('D: 资产缺失时不调用 getFileIcon（无回退原版逻辑）', calls.getFileIcon === 0, String(calls.getFileIcon))
    const { mod: macMod, calls: macCalls } = loadScenario({
      platform: 'darwin',
      packaged: true,
      root: emptyRoot
    })
    macMod.applyAppIconSetting('black')
    check('D: macOS 资产缺失时不调用 dock.setIcon', macCalls.dock.length === 0, JSON.stringify(macCalls.dock))
  }

  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  delete globalThis.__APP_ICON_HARNESS__

  /* ── 10. 「原版（classic）」已彻底下线：代码 / 文案 / 文档均无残留 ───────── */
  section('10. 「原版（classic）」无残留门禁')
  for (const file of [
    'src/shared/appIcon.ts',
    'src/main/appIcon.ts',
    'src/main/index.ts',
    'src/main/ipc.ts',
    'src/renderer/src/stores/settings.ts',
    'src/renderer/src/settings/registry.ts',
    'src/renderer/src/components/settings/pages/AppearancePage.vue'
  ]) {
    const code = stripComments(read(file))
    const hits = [...code.matchAll(/['"`](?:classic|original)['"`]|\bclassic[A-Z]\w*|\bappIconClassic\b/g)].map((m) => m[0])
    check(`${file} 代码里已无 classic / original 取值与分支`, hits.length === 0, hits.join(', '))
  }
  for (const file of ['src/renderer/src/i18n/locales/zh-CN.json', 'src/renderer/src/i18n/locales/en.json']) {
    const raw = read(file)
    check(`${file} 已无 appIconClassic key`, !raw.includes('appIconClassic'))
    check(`${file} 已无「原版 / Classic」图标标签文案`, !/appIcon[A-Za-z]*":\s*"(原版|Classic)"/.test(raw))
  }
  for (const file of ['scripts/gen-logo-colors.mjs', 'scripts/sync-app-icons.mjs', 'scripts/app-icon-selftest.mjs']) {
    check(`${file} 说明文字里不再把「原版」当成一个可选图标`, !/原版\s*→/.test(read(file)))
  }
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
