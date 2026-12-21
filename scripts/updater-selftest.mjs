#!/usr/bin/env node
/**
 * 更新器检查决策自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. stable 通道远程 tag <= 本地版本时不请求 expanded_assets，直接判定无新版；
 *   2. fetchZipAssetName 抛网络/超时错误（或返回 failed）时正确回退到 tag 推导版本（死代码修复回归）；
 *   3. fetchZipAssetName 返回 missing（CI 仍在上传资产）时不抛错变「检查失败」，判定 not-available；
 *   4. dev 通道同 base 不同 -dev.N 仍通过资产名准确比较新版；
 *   5. 通道隔离（stable 不跨通道升到 dev，dev 不跨通道升到 stable）；
 *   6. 多架构资产精确匹配与未就绪架构保护；
 *   7. RELEASES_URL / macOS 应用菜单与编辑菜单回归；
 *   8. mir_updater list_releases 改走 releases.atom（无 GitHub REST API）+ owner 收口到 mir-forge/mir；
 *   9. 旧 mir-market raw URL 命中 LEGACY 后被改写为新默认市场源；
 *  10. delta 下载链路的 3xx 跟随（resolveDownloadUrl 多跳 / downloadRangeViaHttps 递归 / 跳数上限 / 非 https 拒绝）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-updater-selftest-'))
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

/** 递归罗列目录下的全部源码文件（跳过 node_modules / out 等构建产物）。 */
function walkSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'out' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walkSourceFiles(full, acc)
    else if (/\.(ts|tsx|vue|js|mjs|cjs|css|html|json)$/.test(entry)) acc.push(full)
  }
  return acc
}

/** 按函数名截取函数体（含花括号），用于静态断言重建路径。 */
function extractFunctionBody(src, name) {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const braceStart = src.indexOf('{', start)
  if (braceStart < 0) return ''
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(braceStart, i + 1)
    }
  }
  return ''
}

/** 按函数名截取「含签名」的完整函数源码（extractFunctionBody 从花括号开始，不能直接编译）。 */
function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const braceStart = src.indexOf('{', start)
  if (braceStart < 0) return ''
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

try {
  const outFile = join(work, 'updaterDecision.cjs')
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, 'src/main/updaterDecision.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`
    ],
    { cwd: root, stdio: 'pipe' }
  )

  const {
    resolveLatestRelease,
    decideUpdateAvailability,
    parseLatestTagFromAtomXml,
    parseReleasesFromAtomXml,
    pickNewestZipAssetFromHtml,
    isNewer,
    getChannel
  } = require(outFile)

  // --- 1. stable 通道远程 tag <= 本地版本时不请求 expanded_assets ---
  {
    let assetCalls = 0
    const latestEqual = await resolveLatestRelease({
      localVersion: '0.3.87',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        throw new Error('should not be called when stable tag == local')
      }
    })
    const decisionEqual = decideUpdateAvailability(latestEqual, '0.3.87')
    check(
      '1a stable tag == 本地版本时不发 expanded_assets 且判定 not-available',
      assetCalls === 0 &&
        latestEqual.version === '0.3.87' &&
        decisionEqual.kind === 'not-available' &&
        decisionEqual.reason === 'up-to-date',
      JSON.stringify({ assetCalls, latestEqual, decisionEqual })
    )

    const latestOlder = await resolveLatestRelease({
      localVersion: '0.3.88',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        return { status: 'failed', error: 'timeout' }
      }
    })
    const decisionOlder = decideUpdateAvailability(latestOlder, '0.3.88')
    check(
      '1b stable tag < 本地版本时不发 expanded_assets 且判定 not-available',
      assetCalls === 0 &&
        latestOlder.version === '0.3.87' &&
        decisionOlder.kind === 'not-available' &&
        decisionOlder.reason === 'up-to-date',
      JSON.stringify({ assetCalls, latestOlder, decisionOlder })
    )
  }

  // --- 2. fetchZipAssetName 抛错或返回 failed 时正确回退 tag 推导版本 ---
  {
    const logs = []
    const latestFromThrow = await resolveLatestRelease({
      localVersion: '0.3.86',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => {
        throw new Error('release assets request timeout')
      },
      log: (m) => logs.push(m)
    })
    const decisionThrow = decideUpdateAvailability(latestFromThrow, '0.3.86')
    check(
      '2a stable 有新版且 expanded_assets 抛超时错时回退 tag 版本而不崩',
      latestFromThrow.version === '0.3.87' &&
        latestFromThrow.assetName === 'MIR-0.3.87-arm64-mac.zip' &&
        !latestFromThrow.pendingUpload &&
        decisionThrow.kind === 'update-available',
      JSON.stringify({ latestFromThrow, decisionThrow })
    )

    const latestDevFailed = await resolveLatestRelease({
      localVersion: '0.3.87-dev.0',
      arch: 'arm64',
      fetchLatestTag: async () => 'dev-0.3.87',
      fetchZipAsset: async () => ({ status: 'failed', error: 'ECONNRESET' })
    })
    const decisionDevFailed = decideUpdateAvailability(latestDevFailed, '0.3.87-dev.0')
    check(
      '2b dev 通道 expanded_assets 返回 failed 且本地已最新时回退 dev.0 并判定 not-available',
      latestDevFailed.version === '0.3.87-dev.0' &&
        latestDevFailed.assetName === 'MIR-Dev-0.3.87-dev.0-arm64-mac.zip' &&
        !latestDevFailed.pendingUpload &&
        decisionDevFailed.kind === 'not-available' &&
        decisionDevFailed.reason === 'up-to-date',
      JSON.stringify({ latestDevFailed, decisionDevFailed })
    )
  }

  // --- 3. fetchZipAssetName 返回 missing（CI 仍在上传资产）时不抛错 ---
  {
    const logs = []
    const latestMissing = await resolveLatestRelease({
      localVersion: '0.3.86',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.87',
      fetchZipAsset: async () => ({ status: 'missing' }),
      log: (m) => logs.push(m)
    })
    const decisionMissing = decideUpdateAvailability(latestMissing, '0.3.86')
    check(
      '3a stable 新 release 尚无 zip（CI 上传中）时返回 pendingUpload 且判定 not-available',
      latestMissing.pendingUpload === true &&
        decisionMissing.kind === 'not-available' &&
        decisionMissing.reason === 'pending-upload',
      JSON.stringify({ latestMissing, decisionMissing })
    )

    const pickedEmpty = pickNewestZipAssetFromHtml('<div>No zip uploaded yet</div>')
    check('3b expanded_assets HTML 无 zip 链接时 pickNewestZipAssetFromHtml 返回 null', pickedEmpty === null)
  }

  // --- 4. dev 通道同 base 不同 -dev.N 准确比较新版 ---
  {
    const html = `
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.0-arm64-mac.zip">old</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.2-arm64-mac.zip">new</a>
      <a href="/mir-forge/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.1-arm64-mac.zip">mid</a>
    `
    const picked = pickNewestZipAssetFromHtml(html)
    check(
      '4a pickNewestZipAssetFromHtml 在多 dev zip 中选中最高 -dev.N',
      picked === 'MIR-Dev-0.3.87-dev.2-arm64-mac.zip',
      String(picked)
    )

    let assetCalls = 0
    const latestDevNewer = await resolveLatestRelease({
      localVersion: '0.3.87-dev.1',
      arch: 'arm64',
      fetchLatestTag: async () => 'dev-0.3.87',
      fetchZipAsset: async () => {
        assetCalls++
        return { status: 'found', assetName: picked }
      }
    })
    const decisionDevNewer = decideUpdateAvailability(latestDevNewer, '0.3.87-dev.1')
    check(
      '4b dev 通道同 base 版本会请求 expanded_assets 并准确识别 -dev.2 > -dev.1',
      assetCalls === 1 &&
        latestDevNewer.version === '0.3.87-dev.2' &&
        decisionDevNewer.kind === 'update-available',
      JSON.stringify({ assetCalls, latestDevNewer, decisionDevNewer })
    )

    const decisionDevSame = decideUpdateAvailability(latestDevNewer, '0.3.87-dev.2')
    check(
      '4c dev 通道同 -dev.2 判定 not-available',
      decisionDevSame.kind === 'not-available' && decisionDevSame.reason === 'up-to-date',
      JSON.stringify(decisionDevSame)
    )
  }

  // --- 5. 通道隔离 ---
  {
    const atomXml = `
      <feed>
        <entry>
          <id>tag:github.com,2008:Repository/123/dev-0.4.0</id>
          <link href="https://github.com/mir-forge/mir/releases/tag/dev-0.4.0" />
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/123/v0.3.87</id>
          <link href="https://github.com/mir-forge/mir/releases/tag/v0.3.87" />
        </entry>
      </feed>
    `
    const stableTag = parseLatestTagFromAtomXml(atomXml, 'stable')
    const devTag = parseLatestTagFromAtomXml(atomXml, 'dev')
    check(
      '5a Atom feed 按通道过滤 tag：stable 忽略更新的 dev-0.4.0，仅取 v0.3.87',
      stableTag === 'v0.3.87' && devTag === 'dev-0.4.0',
      JSON.stringify({ stableTag, devTag })
    )

    const crossStableToDev = decideUpdateAvailability(
      { tag: 'dev-0.4.0', version: '0.4.0-dev.0', assetName: 'MIR-Dev-0.4.0-dev.0-arm64-mac.zip' },
      '0.3.87'
    )
    const crossDevToStable = decideUpdateAvailability(
      { tag: 'v0.4.0', version: '0.4.0', assetName: 'MIR-0.4.0-arm64-mac.zip' },
      '0.3.87-dev.1'
    )
    check(
      '5b decideUpdateAvailability 强制隔离 stable <-> dev 不跨通道升级',
      crossStableToDev.kind === 'not-available' &&
        crossStableToDev.reason === 'channel-mismatch' &&
        crossDevToStable.kind === 'not-available' &&
        crossDevToStable.reason === 'channel-mismatch' &&
        getChannel('0.3.87') === 'stable' &&
        getChannel('0.3.87-dev.1') === 'dev' &&
        isNewer('0.4.0', '0.3.87'),
      JSON.stringify({ crossStableToDev, crossDevToStable })
    )
  }

  // --- 6. 多架构资产精确匹配与未就绪架构保护 ---
  {
    const multiArchHtml = `
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64</a>
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-arm64-mac.zip">arm64</a>
    `
    const pickedArm64 = pickNewestZipAssetFromHtml(multiArchHtml, 'arm64')
    const pickedX64 = pickNewestZipAssetFromHtml(multiArchHtml, 'x64')
    check(
      '6a 多架构 release 同时存在 x64 与 arm64 zip 时准确选中当前架构',
      pickedArm64 === 'MIR-0.3.88-arm64-mac.zip' && pickedX64 === 'MIR-0.3.88-x64-mac.zip',
      JSON.stringify({ pickedArm64, pickedX64 })
    )

    const x64OnlyHtml = `
      <a href="/mir-forge/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64 only</a>
    `
    const pickedMissingArm64 = pickNewestZipAssetFromHtml(x64OnlyHtml, 'arm64')
    check(
      '6b 目标架构 zip 尚未上传（仅有 x64）时 arm64 返回 null',
      pickedMissingArm64 === null,
      String(pickedMissingArm64)
    )

    let receivedArch = ''
    const latestPendingArm64 = await resolveLatestRelease({
      localVersion: '0.3.87',
      arch: 'arm64',
      fetchLatestTag: async () => 'v0.3.88',
      fetchZipAsset: async (_tag, arch) => {
        receivedArch = arch
        const best = pickNewestZipAssetFromHtml(x64OnlyHtml, arch)
        return best ? { status: 'found', assetName: best } : { status: 'missing' }
      }
    })
    const decisionPendingArm64 = decideUpdateAvailability(latestPendingArm64, '0.3.87')
    check(
      '6c resolveLatestRelease 透传 arch 且目标架构尚未上传时返回 pendingUpload -> not-available',
      receivedArch === 'arm64' &&
        latestPendingArm64.pendingUpload === true &&
        decisionPendingArm64.kind === 'not-available' &&
        decisionPendingArm64.reason === 'pending-upload',
      JSON.stringify({ receivedArch, latestPendingArm64, decisionPendingArm64 })
    )
  }

  // --- 7. RELEASES_URL 指向 Releases 列表页，且 macOS 应用菜单含「编辑」子菜单（原生 ⌘C/⌘V）与中英文化 ---
  {
    const updaterSrc = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    check(
      '7a RELEASES_URL 指向 /releases 列表页而非 /releases/latest',
      updaterSrc.includes('const RELEASES_URL = `https://github.com/${REPO}/releases`') &&
        !updaterSrc.includes('const RELEASES_URL = `https://github.com/${REPO}/releases/latest`')
    )

    const menuOutFile = join(work, 'appMenuTemplate.cjs')
    execFileSync(
      join(root, 'node_modules/.bin/esbuild'),
      [
        join(root, 'src/main/appMenuTemplate.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--outfile=${menuOutFile}`
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const {
      resolveMenuLanguage,
      formatUpdaterMenuState,
      buildMacAppMenuTemplate
    } = require(menuOutFile)

    check(
      '7b resolveMenuLanguage 默认 zh-CN，en 返回 en',
      resolveMenuLanguage(undefined) === 'zh-CN' &&
        resolveMenuLanguage({}) === 'zh-CN' &&
        resolveMenuLanguage({ language: 'zh-CN' }) === 'zh-CN' &&
        resolveMenuLanguage({ language: 'en' }) === 'en'
    )

    const zhUpdater = formatUpdaterMenuState(null, '0.3.90', 'zh-CN')
    const enUpdater = formatUpdaterMenuState(null, '0.3.90', 'en')
    const zhTemplate = buildMacAppMenuTemplate({
      appName: 'MIR',
      language: 'zh-CN',
      updaterLabel: zhUpdater.label,
      updaterEnabled: zhUpdater.enabled,
      onCheckForUpdates: () => {},
      onOpenHomepage: () => {},
      onRestart: () => {}
    })
    const enTemplate = buildMacAppMenuTemplate({
      appName: 'MIR',
      language: 'en',
      updaterLabel: enUpdater.label,
      updaterEnabled: enUpdater.enabled,
      onCheckForUpdates: () => {},
      onOpenHomepage: () => {},
      onRestart: () => {}
    })

    const zhSub = zhTemplate[0].submenu
    const enSub = enTemplate[0].submenu
    const forbiddenRoles = new Set(['services', 'hide', 'hideOthers', 'unhide'])
    check(
      '7c macOS 顶栏为「MIR 应用菜单 + 编辑菜单」两个顶层菜单，且无 services/hide 项',
      zhTemplate.length === 2 &&
        enTemplate.length === 2 &&
        zhTemplate.map((t) => t.label).join('|') === 'MIR|编辑' &&
        enTemplate.map((t) => t.label).join('|') === 'MIR|Edit' &&
        zhSub.every((item) => !forbiddenRoles.has(item.role)) &&
        enSub.every((item) => !forbiddenRoles.has(item.role)),
      JSON.stringify({
        zhTop: zhTemplate.map((t) => t.label),
        enTop: enTemplate.map((t) => t.label)
      })
    )

    check(
      '7d 中文模式全部为汉字标签，英文模式对应英文标签',
      zhSub.map((i) => i.type || i.label).join('|') ===
        '关于 MIR|separator|检查更新… (v0.3.90) ✓|打开主页…|separator|重启|退出 MIR' &&
        enSub.map((i) => i.type || i.label).join('|') ===
          'About MIR|separator|Check for Updates… (v0.3.90) ✓|Open Homepage…|separator|Restart|Quit MIR',
      JSON.stringify({
        zh: zhSub.map((i) => i.type || i.label),
        en: enSub.map((i) => i.type || i.label)
      })
    )

    const zhEdit = zhTemplate[1]
    const enEdit = enTemplate[1]
    const zhEditSub = zhEdit.submenu ?? []
    const enEditSub = enEdit.submenu ?? []
    const editRoleSeq = 'undo|redo|separator|cut|copy|paste|selectAll'
    check(
      '7e 编辑菜单含 undo/redo/cut/copy/paste/selectAll 六个原生 role（⌘C/⌘V 由 role key equivalent 提供），label 随语言切换且不写死 accelerator',
      zhEdit.id === 'edit' &&
        enEdit.id === 'edit' &&
        zhEditSub.map((i) => i.type || i.role).join('|') === editRoleSeq &&
        enEditSub.map((i) => i.type || i.role).join('|') === editRoleSeq &&
        zhEditSub.map((i) => i.type || i.label).join('|') ===
          '撤销|重做|separator|剪切|复制|粘贴|全选' &&
        enEditSub.map((i) => i.type || i.label).join('|') ===
          'Undo|Redo|separator|Cut|Copy|Paste|Select All' &&
        [...zhEditSub, ...enEditSub].every((i) => i.accelerator === undefined) &&
        !JSON.stringify([zhEditSub, enEditSub]).includes('accelerator'),
      JSON.stringify({
        zh: zhEditSub.map((i) => i.role || i.type),
        en: enEditSub.map((i) => i.role || i.type)
      })
    )

    const mainIndexSrc = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    check(
      '7f src/main/index.ts 已移除 before-input-event 中的 handleMacEditShortcut 强制拦截',
      !mainIndexSrc.includes('handleMacEditShortcut')
    )

    const appMenuSrc = readFileSync(join(root, 'src/main/appMenu.ts'), 'utf8')
    check(
      '7g 非 darwin 默认菜单仍含 role: editMenu（Windows/Linux 复制粘贴不回归）',
      appMenuSrc.includes("{ role: 'editMenu' }")
    )

    const buildAppMenuBody = extractFunctionBody(appMenuSrc, 'buildAppMenu')
    check(
      '7h 初始构建与重建（setupMenu / refreshAppMenu / updateMenuForState → buildAppMenu）统一走 buildMacAppMenuTemplate，语言或更新状态变化后编辑菜单不丢失',
      buildAppMenuBody.includes('buildMacAppMenuTemplate({') &&
        extractFunctionBody(appMenuSrc, 'setupMenu').includes('buildAppMenu()') &&
        extractFunctionBody(appMenuSrc, 'refreshAppMenu').includes('buildAppMenu()') &&
        extractFunctionBody(appMenuSrc, 'updateMenuForState').includes('buildAppMenu()'),
      JSON.stringify({
        templateCall: buildAppMenuBody.includes('buildMacAppMenuTemplate({'),
        setup: extractFunctionBody(appMenuSrc, 'setupMenu').includes('buildAppMenu()'),
        refresh: extractFunctionBody(appMenuSrc, 'refreshAppMenu').includes('buildAppMenu()'),
        update: extractFunctionBody(appMenuSrc, 'updateMenuForState').includes('buildAppMenu()')
      })
    )

    const webviewPreloadSrc = readFileSync(join(root, 'src/preload/webview.ts'), 'utf8')
    const leftoverNeedles = [
      'mac-edit-action',
      'resolveMacEditFallbackAction',
      'MacEditAction',
      'macEditShortcut',
      'editAction'
    ]
    const leftovers = []
    for (const file of walkSourceFiles(join(root, 'src'))) {
      const text = readFileSync(file, 'utf8')
      for (const needle of leftoverNeedles) {
        if (text.includes(needle)) leftovers.push(`${file.slice(root.length + 1)}:${needle}`)
      }
    }
    check(
      '7i 失效的 macOS JS 编辑兜底整链已彻底移除（macEditShortcut 模块 / IPC / preload 桥 / keydown 监听）',
      !existsSync(join(root, 'src/shared/macEditShortcut.ts')) &&
        !webviewPreloadSrc.includes("'keydown'") &&
        leftovers.length === 0,
      leftovers.join(', ') || 'found macEditShortcut.ts or keydown listener'
    )

    check(
      '7j webview 右键菜单仍保留可编辑区的 cut/copy/paste/selectAll 原生 role 项（原生 role 路径不回归）',
      [
        "{ role: 'cut', label: '剪切', enabled: params.editFlags.canCut }",
        "{ role: 'copy', label: '复制', enabled: params.editFlags.canCopy }",
        "{ role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste }",
        "{ role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll }"
      ].every((s) => mainIndexSrc.includes(s))
    )

    const zhHomeItem = zhSub.find((i) => i.id === 'open-homepage')
    const enHomeItem = enSub.find((i) => i.id === 'open-homepage')
    check(
      '7k 应用菜单「打开主页…」项带 id=open-homepage，点击走 openHomepage() 打开 https://mir-forge.github.io（RELEASES_URL 仍保留给更新器 / mir_updater open_releases）',
      zhHomeItem?.label === '打开主页…' &&
        enHomeItem?.label === 'Open Homepage…' &&
        typeof zhHomeItem?.click === 'function' &&
        !zhSub.some((i) => i.label === '打开下载页面…') &&
        updaterSrc.includes("const HOMEPAGE_URL = 'https://mir-forge.github.io'") &&
        updaterSrc.includes('export function openHomepage(): void {\n  void shell.openExternal(HOMEPAGE_URL)\n}') &&
        updaterSrc.includes('export function openReleasesPage(): void {\n  void shell.openExternal(RELEASES_URL)\n}') &&
        /onOpenHomepage:\s*\(\)\s*=>\s*\{\s*openHomepage\(\)/.test(appMenuSrc) &&
        !appMenuSrc.includes('openReleasesPage'),
      JSON.stringify({
        zhLabel: zhHomeItem?.label,
        enLabel: enHomeItem?.label,
        hasHomepageConst: updaterSrc.includes("const HOMEPAGE_URL = 'https://mir-forge.github.io'"),
        appMenuWired: /onOpenHomepage:\s*\(\)\s*=>\s*\{\s*openHomepage\(\)/.test(appMenuSrc)
      })
    )
  }

  // --- 8. mir_updater list_releases 改走 releases.atom（不再打 GitHub REST API） + owner 收口 ---
  {
    const atomFeed = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:github.com,2008:Repository/600000001/v0.3.164</id>
          <updated>2026-12-21T10:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/v0.3.164"/>
          <title>v0.3.164</title>
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/600000001/dev-0.3.164</id>
          <updated>2026-12-20T09:30:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/dev-0.3.164"/>
          <title>MIR Dev 0.3.164</title>
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/600000001/v0.3.163</id>
          <updated>2026-12-19T08:00:00Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/mir-forge/mir/releases/tag/v0.3.163"/>
          <title>v0.3.163</title>
        </entry>
      </feed>`
    const parsedReleases = parseReleasesFromAtomXml(atomFeed)
    check(
      '8a parseReleasesFromAtomXml 按 feed 原序解析出 tag/name/channel/publishedAt/url',
      parsedReleases.length === 3 &&
        parsedReleases[0].tag === 'v0.3.164' &&
        parsedReleases[0].channel === 'release' &&
        parsedReleases[0].name === 'v0.3.164' &&
        parsedReleases[0].publishedAt === '2026-12-21T10:00:00Z' &&
        parsedReleases[0].url === 'https://github.com/mir-forge/mir/releases/tag/v0.3.164' &&
        parsedReleases[1].tag === 'dev-0.3.164' &&
        parsedReleases[1].channel === 'dev' &&
        parsedReleases[1].name === 'MIR Dev 0.3.164' &&
        parsedReleases[2].tag === 'v0.3.163',
      JSON.stringify(parsedReleases)
    )
    const limitedReleases = parseReleasesFromAtomXml(atomFeed, 2)
    check(
      '8b parseReleasesFromAtomXml 支持 limit 截断（list_releases 取 10 条）',
      limitedReleases.length === 2 && limitedReleases[1].tag === 'dev-0.3.164',
      JSON.stringify(limitedReleases.map((r) => r.tag))
    )

    const bridgeSrc = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
    const updaterSrcForList = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    const listBody = extractFunctionBody(updaterSrcForList, 'listReleasesFromAtom')
    check(
      '8c list_releases 改走 releases.atom（bridge 已无 api.github.com）+ 5 分钟内存缓存',
      !bridgeSrc.includes('api.github.com') &&
        bridgeSrc.includes('listReleasesFromAtom(10)') &&
        listBody.includes("fetchRepoText('releases.atom'") &&
        listBody.includes('RELEASES_LIST_CACHE_TTL_MS') &&
        /RELEASES_LIST_CACHE_TTL_MS = 5 \* 60 \* 1000/.test(updaterSrcForList),
      JSON.stringify({
        bridgeHasApi: bridgeSrc.includes('api.github.com'),
        bridgeCallsList: bridgeSrc.includes('listReleasesFromAtom(10)'),
        listBody: listBody.slice(0, 120)
      })
    )
    check(
      '8d updater REPO 已收口到 mir-forge/mir，元数据请求主源失败时用 lihaiyang/mir 兜底一次（下载类 URL 仍用主 REPO）',
      updaterSrcForList.includes("const REPO = 'mir-forge/mir'") &&
        updaterSrcForList.includes("const FALLBACK_REPO = 'lihaiyang/mir'") &&
        extractFunctionBody(updaterSrcForList, 'fetchRepoText').includes(
          'https://github.com/${FALLBACK_REPO}/${repoPath}'
        ) &&
        extractFunctionBody(updaterSrcForList, 'fetchLatestTagFromAtom').includes(
          "fetchRepoText('releases.atom'"
        ) &&
        extractFunctionBody(updaterSrcForList, 'fetchZipAssetName').includes('fetchRepoText(') &&
        !updaterSrcForList.includes('${FALLBACK_REPO}/releases/download'),
      JSON.stringify({
        repo: updaterSrcForList.includes("const REPO = 'mir-forge/mir'"),
        fallback: updaterSrcForList.includes("const FALLBACK_REPO = 'lihaiyang/mir'")
      })
    )
  }

  // --- 9. 市场源 owner 收口：旧 mir-market raw URL 命中 LEGACY 后被改写为新默认源 ---
  {
    const marketDir = join(work, 'market-stub')
    mkdirSync(join(marketDir, 'node_modules/electron'), { recursive: true })
    mkdirSync(join(marketDir, 'node_modules/electron-store'), { recursive: true })
    // electron 用万能 Proxy 充数（pluginMarket 顶层不会真调它）；electron-store 内存实现并预置旧 URL。
    writeFileSync(
      join(marketDir, 'node_modules/electron/index.js'),
      [
        'const handler = {',
        '  get(_t, prop) {',
        "    if (prop === '__esModule') return true",
        "    if (prop === 'default') return proxy",
        '    return proxy',
        '  },',
        '  apply() { return proxy }',
        '}',
        "const proxy = new Proxy(function () {}, handler)",
        'module.exports = proxy'
      ].join('\n')
    )
    writeFileSync(
      join(marketDir, 'node_modules/electron-store/index.js'),
      [
        'const data = {',
        '  pluginMarketSources: [',
        '    {',
        "      id: 'official-default',",
        "      name: 'MIR Official Market',",
        "      url: 'https://raw.githubusercontent.com/lihaiyang/mir-market/main/market.json'",
        '    }',
        '  ]',
        '}',
        'class Store {',
        '  get(k) { return data[k] }',
        '  set(k, v) { data[k] = v }',
        '}',
        'module.exports = Store',
        'module.exports.__data = data'
      ].join('\n')
    )
    const marketOut = join(marketDir, 'pluginMarket.cjs')
    execFileSync(
      join(root, 'node_modules/.bin/esbuild'),
      [
        join(root, 'src/main/pluginMarket.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--alias:@shared=${join(root, 'src/shared')}`,
        '--external:electron',
        '--external:electron-store',
        `--outfile=${marketOut}`
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const market = require(marketOut)
    const legacyMarketUrl = 'https://raw.githubusercontent.com/lihaiyang/mir-market/main/market.json'
    const newMarketUrl = 'https://raw.githubusercontent.com/mir-forge/mir-market/main/market.json'
    const migratedSources = market.getMarketSources()
    const storeStub = require(join(marketDir, 'node_modules/electron-store/index.js'))
    check(
      '9a 旧 mir-market raw URL 命中 LEGACY_DEFAULT_MARKET_URLS 后被改写为新的 DEFAULT_MARKET_URL',
      market.DEFAULT_MARKET_URL === newMarketUrl &&
        market.LEGACY_DEFAULT_MARKET_URLS.has(legacyMarketUrl) &&
        migratedSources.length === 1 &&
        migratedSources[0].url === newMarketUrl,
      JSON.stringify({ def: market.DEFAULT_MARKET_URL, migratedSources })
    )
    check(
      '9b 改写后的市场源已落盘回 store（无需用户手动改设置）',
      storeStub.__data.pluginMarketSources[0].url === newMarketUrl,
      JSON.stringify(storeStub.__data.pluginMarketSources)
    )
  }

  // --- 10. delta 下载链路 3xx 跟随（resolveDownloadUrl 多跳 / downloadRangeViaHttps 递归） ---
  {
    const redirectSrc = readFileSync(join(root, 'src/main/updater.ts'), 'utf8')
    const bodies = {
      resolveHttpsRedirectUrl: extractFunctionSource(redirectSrc, 'resolveHttpsRedirectUrl'),
      isRedirectStatus: extractFunctionSource(redirectSrc, 'isRedirectStatus'),
      resolveDownloadUrl: extractFunctionSource(redirectSrc, 'resolveDownloadUrl'),
      downloadRangeViaHttps: extractFunctionSource(redirectSrc, 'downloadRangeViaHttps')
    }
    const missingBodies = Object.keys(bodies).filter((k) => !bodies[k])
    check(
      '10a updater.ts 四个跳转相关函数均可抽取（便于行为级回归）',
      missingBodies.length === 0,
      missingBodies.join(',')
    )
    if (missingBodies.length === 0) {
      const stubPath = join(work, 'httpsStub.js')
      writeFileSync(
        stubPath,
        [
          "// Fake https module: replays a scripted response list for https.get.",
          "const { EventEmitter } = require('node:events')",
          'function setScript(list) {',
          '  globalThis.__httpsStubState = { script: list.slice(), calls: [] }',
          '}',
          'function get(url, optsOrCb, maybeCb) {',
          '  const s = globalThis.__httpsStubState || { script: [], calls: [] }',
          "  const opts = typeof optsOrCb === 'function' ? {} : (optsOrCb || {})",
          "  const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb",
          '  const idx = s.calls.length',
          '  s.calls.push({ url, headers: opts.headers || {} })',
          '  const spec = s.script[idx] || { status: 500 }',
          '  const req = new EventEmitter()',
          '  req.setTimeout = () => req',
          "  req.destroy = (err) => { if (err) req.emit('error', err) }",
          '  process.nextTick(() => {',
          '    const res = new EventEmitter()',
          '    res.statusCode = spec.status',
          '    res.headers = spec.headers || {}',
          '    res.resume = () => {}',
          '    if (spec.body) {',
          '      process.nextTick(() => {',
          "        res.emit('data', Buffer.from(spec.body))",
          "        res.emit('end')",
          '      })',
          '    }',
          '    cb(res)',
          '  })',
          '  return req',
          '}',
          'module.exports = { get, setScript }'
        ].join('\n')
      )
      const genPath = join(work, 'redirectGen.ts')
      writeFileSync(
        genPath,
        [
          "import * as https from 'https'",
          "const UA = 'updater-selftest'",
          'const rangeAgent = undefined as unknown as https.Agent',
          bodies.resolveHttpsRedirectUrl,
          bodies.isRedirectStatus,
          bodies.resolveDownloadUrl,
          bodies.downloadRangeViaHttps,
          'module.exports = { resolveDownloadUrl, downloadRangeViaHttps }',
          ''
        ].join('\n')
      )
      const genOut = join(work, 'redirectGen.cjs')
      execFileSync(
        join(root, 'node_modules/.bin/esbuild'),
        [
          genPath,
          '--bundle',
          '--platform=node',
          '--format=cjs',
          `--alias:https=${stubPath}`,
          `--outfile=${genOut}`
        ],
        { cwd: root, stdio: 'pipe' }
      )
      const { resolveDownloadUrl, downloadRangeViaHttps } = require(genOut)
      const httpsStub = require(stubPath)

      httpsStub.setScript([
        { status: 301, headers: { location: 'https://github.com/mir-forge/mir/releases/download/v1/a.zip' } },
        { status: 302, headers: { location: '/cdn/final.zip' } },
        { status: 200 }
      ])
      const finalUrl = await resolveDownloadUrl('https://github.com/mir-forge/mir/releases/download/v1/a.zip')
      const resolveCalls = globalThis.__httpsStubState.calls.map((c) => c.url)
      check(
        '10b resolveDownloadUrl 循环跟随 3xx（含相对 Location 解析）直到 200',
        finalUrl === 'https://github.com/cdn/final.zip' && resolveCalls.length === 3,
        JSON.stringify({ finalUrl, resolveCalls })
      )

      httpsStub.setScript([
        { status: 302, headers: { location: 'https://cdn.example.com/x.zip' } },
        { status: 206, body: 'abcd' }
      ])
      const rangeBuf = await downloadRangeViaHttps(
        'https://github.com/mir-forge/mir/releases/download/v1/a.zip',
        0,
        4
      )
      const rangeCalls = globalThis.__httpsStubState.calls
      check(
        '10c downloadRangeViaHttps 遇到 302 递归跟随，Range 头与 body 保持不变',
        rangeBuf.toString() === 'abcd' &&
          rangeCalls.length === 2 &&
          rangeCalls[1].url === 'https://cdn.example.com/x.zip' &&
          rangeCalls[1].headers.Range === 'bytes=0-3',
        JSON.stringify({ body: rangeBuf.toString(), rangeCalls })
      )

      httpsStub.setScript([
        { status: 301, headers: { location: 'https://a.example/1' } },
        { status: 301, headers: { location: 'https://a.example/2' } },
        { status: 301, headers: { location: 'https://a.example/3' } },
        { status: 301, headers: { location: 'https://a.example/4' } },
        { status: 301, headers: { location: 'https://a.example/5' } },
        { status: 301, headers: { location: 'https://a.example/6' } }
      ])
      let loopErr = ''
      try {
        await downloadRangeViaHttps('https://github.com/mir-forge/mir/releases/download/v1/a.zip', 0, 4)
      } catch (err) {
        loopErr = err instanceof Error ? err.message : String(err)
      }
      check('10d 重定向超过 5 跳时拒绝（too many redirects）', loopErr === 'too many redirects', loopErr)

      httpsStub.setScript([{ status: 302, headers: { location: 'http://evil.example/x.zip' } }])
      let protoErr = ''
      try {
        await downloadRangeViaHttps('https://github.com/mir-forge/mir/releases/download/v1/a.zip', 0, 4)
      } catch (err) {
        protoErr = err instanceof Error ? err.message : String(err)
      }
      check(
        '10e 非 https 重定向被拒绝（refusing non-https redirect）',
        protoErr.includes('refusing non-https redirect'),
        protoErr
      )
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} finally {
  rmSync(work, { recursive: true, force: true })
}
