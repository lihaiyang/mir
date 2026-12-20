#!/usr/bin/env node
/**
 * 插件升级提示自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. 版本比较（共享纯函数 src/shared/pluginUpgrade.ts）：
 *      0.10.0 > 0.9.9、相等、更低、预发布 1.2.3-beta.1 vs 1.2.3、非法/空版本不可比较。
 *   2. 升级判定过滤：市场无同 id 条目 / 本地 dir 安装无 marketSourceId / 手动 git 安装 /
 *      intranetOnly / builtin 预留 / 版本不可比较 → 一律不提示；仅市场版本严格大于本地才提示。
 *   3. 源码锚定：已安装卡片调用 installedUpgradeEntry + 共享纯函数；loadMarket 有静默分支；
 *      新按钮不复用字面量 `isEntryInstallBusy(entry.id)`（保住 install-queue 自测的 5 处硬断言）；
 *      主进程 pluginMarket.ts 口径已收敛到共享函数；i18n 三个新 key 中英齐平。
 *   4. 变异自证：去掉 marketSourceId 过滤 / 去掉 intranetOnly 过滤，对应断言必须变红。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-upgrade-hint-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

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

function bundleTs(entry, outFile) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=warning'],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

const MARKET_INSTALLED_SOURCE = { type: 'dir', dirPath: '/tmp/x', marketSourceId: 'official-default', marketUrl: 'MIR Official Market' }

function entry(overrides = {}) {
  return {
    id: 'demo',
    name: 'Demo',
    version: '0.2.0',
    gitUrl: 'https://example.com/demo.git',
    ...overrides
  }
}

/** 取出 PluginManager.vue 里 loadMarket 函数体（顶格 `}` 结束）。 */
function loadMarketBody(src) {
  const m = src.match(/async function loadMarket\([\s\S]*?\n\}/)
  return m ? m[0] : ''
}

const SILENT_GUARD_RE =
  /if \(silent && res\.entries\.length === 0 && res\.sources\.some\(\(s\) => !s\.ok\)\) \{\s*return\s*\}/

/** 静默提前返回（源级失败保底）必须存在，且位于 marketEntries 赋值之前。 */
function silentGuardBeforeAssignment(src) {
  const body = loadMarketBody(src)
  const guardAt = body.search(SILENT_GUARD_RE)
  const assignAt = body.indexOf('marketEntries.value = res.entries')
  return guardAt !== -1 && assignAt !== -1 && guardAt < assignAt
}

function main() {
  // ---------- 1. 版本比较 ----------
  const mod = bundleTs(join(root, 'src/shared/pluginUpgrade.ts'), join(work, 'pluginUpgrade.cjs'))
  const { comparePluginVersions, isComparablePluginVersion, isPluginUpgradeAvailable } = mod

  check('1a 0.10.0 > 0.9.9', comparePluginVersions('0.10.0', '0.9.9') > 0, String(comparePluginVersions('0.10.0', '0.9.9')))
  check('1b 0.9.9 < 0.10.0', comparePluginVersions('0.9.9', '0.10.0') < 0)
  check('1c 相等返回 0', comparePluginVersions('1.2.3', '1.2.3') === 0)
  check('1d 支持 v 前缀', comparePluginVersions('v1.2.4', '1.2.3') > 0)
  check('1e 预发布 1.2.3-beta.1 视作 1.2.3（与 1.2.3 相等）', comparePluginVersions('1.2.3-beta.1', '1.2.3') === 0)
  check('1f 空版本不可比较（返回 0）', comparePluginVersions('', '1.0.0') === 0 && comparePluginVersions('1.0.0', undefined) === 0)
  check('1g 非法版本不可比较（latest / abc / 1.x）', comparePluginVersions('latest', '1.0.0') === 0 && comparePluginVersions('abc', '1.0.0') === 0 && comparePluginVersions('1.x', '1.0.0') === 0)
  check(
    '1h isComparablePluginVersion 对合法/非法版本判定正确',
    isComparablePluginVersion('1.2.3') === true &&
      isComparablePluginVersion('v2.0') === true &&
      isComparablePluginVersion('') === false &&
      isComparablePluginVersion('latest') === false &&
      isComparablePluginVersion(undefined) === false
  )

  // ---------- 2. 升级判定过滤 ----------
  const installedMarketDir = { id: 'demo', version: '0.1.0', source: MARKET_INSTALLED_SOURCE }
  check('2a 市场安装（带 marketSourceId）且市场版本更高 → 提示升级', isPluginUpgradeAvailable(installedMarketDir, entry({ version: '0.2.0' })) === true)
  check('2b 市场安装、版本相等 → 不提示', isPluginUpgradeAvailable({ ...installedMarketDir, version: '0.2.0' }, entry({ version: '0.2.0' })) === false)
  check('2c 市场安装、本地版本更高 → 不提示', isPluginUpgradeAvailable({ ...installedMarketDir, version: '0.3.0' }, entry({ version: '0.2.0' })) === false)
  check('2d 市场无同 id 条目 → 不提示', isPluginUpgradeAvailable(installedMarketDir, undefined) === false && isPluginUpgradeAvailable(installedMarketDir, null) === false)
  check('2e 条目 id 不匹配 → 不提示', isPluginUpgradeAvailable(installedMarketDir, entry({ id: 'other', version: '9.9.9' })) === false)
  check(
    '2f 本地 dir 安装（无 marketSourceId）→ 不提示',
    isPluginUpgradeAvailable({ id: 'demo', version: '0.1.0', source: { type: 'dir', dirPath: '/tmp/dev' } }, entry({ version: '0.2.0' })) === false
  )
  check(
    '2g 手动 git 安装（无 marketSourceId）→ 不提示',
    isPluginUpgradeAvailable({ id: 'demo', version: '0.1.0', source: { type: 'git', url: 'https://example.com/demo.git' } }, entry({ version: '0.2.0' })) === false
  )
  check(
    '2h git 安装但带 marketSourceId → 提示升级',
    isPluginUpgradeAvailable(
      { id: 'demo', version: '0.1.0', source: { type: 'git', url: 'https://example.com/demo.git', marketSourceId: 'official-default' } },
      entry({ version: '0.2.0' })
    ) === true
  )
  check('2i intranetOnly 条目 → 不提示', isPluginUpgradeAvailable(installedMarketDir, entry({ version: '0.2.0', intranetOnly: true })) === false)
  check('2j builtin 预留字段为 true → 不提示', isPluginUpgradeAvailable({ ...installedMarketDir, builtin: true }, entry({ version: '0.2.0' })) === false)
  check(
    '2k 市场版本低于本地 → 不提示',
    isPluginUpgradeAvailable(installedMarketDir, entry({ version: 'latest' })) === false &&
      isPluginUpgradeAvailable(installedMarketDir, entry({ version: '0.0.0' })) === false &&
      isPluginUpgradeAvailable(installedMarketDir, entry({ version: '' })) === false
  )
  check(
    '2p 本地版本 0.0.0 vs 市场 0.1.0 → 提示升级（normalizeMarketEntry 缺失版本兜底 0.0.0 场景）',
    isPluginUpgradeAvailable({ ...installedMarketDir, version: '0.0.0' }, entry({ version: '0.1.0' })) === true
  )
  check(
    '2l 本地版本缺失/非法 → 不提示',
    isPluginUpgradeAvailable({ id: 'demo', version: '', source: MARKET_INSTALLED_SOURCE }, entry({ version: '0.2.0' })) === false &&
      isPluginUpgradeAvailable({ id: 'demo', version: undefined, source: MARKET_INSTALLED_SOURCE }, entry({ version: '0.2.0' })) === false
  )
  check(
    '2m 预发布本地版本 vs 正式版市场版本 → 不提示（1.2.3-beta.1 视作 1.2.3）',
    isPluginUpgradeAvailable({ ...installedMarketDir, version: '1.2.3-beta.1' }, entry({ version: '1.2.3' })) === false
  )
  check(
    '2n 0.10.0 市场 vs 0.9.9 本地 → 提示升级',
    isPluginUpgradeAvailable({ ...installedMarketDir, version: '0.9.9' }, entry({ version: '0.10.0' })) === true
  )
  check(
    '2o 无 source（手工放进 plugins 目录）保持旧口径：版本更高仍提示',
    isPluginUpgradeAvailable({ id: 'demo', version: '0.1.0' }, entry({ version: '0.2.0' })) === true
  )

  // ---------- 3. 源码锚定 ----------
  const vueSrc = readFileSync(join(root, 'src/renderer/src/components/PluginManager.vue'), 'utf8')
  const mainSrc = readFileSync(join(root, 'src/main/pluginMarket.ts'), 'utf8')
  const upgradeSrc = readFileSync(join(root, 'src/shared/pluginUpgrade.ts'), 'utf8')

  check(
    '3a PluginManager.vue 从 @shared/pluginUpgrade 引入共享纯函数',
    /import \{ isPluginUpgradeAvailable \} from '@shared\/pluginUpgrade'/.test(vueSrc)
  )
  check(
    '3b 组件内有 marketEntryById 计算属性与 installedUpgradeEntry 帮助函数（且调用共享纯函数）',
    /const marketEntryById = computed\(/.test(vueSrc) &&
      /function installedUpgradeEntry\(p: PluginEntry\): PluginMarketEntry \| null/.test(vueSrc) &&
      /return isPluginUpgradeAvailable\(/.test(vueSrc)
  )
  check(
    '3c 组件内不另写版本比较（不出现 parseInt / split(\'.\') 式比较）',
    !/function\s+comparePluginVersions/.test(vueSrc) && !/split\('\.'\)\.map/.test(vueSrc)
  )
  check(
    '3d 已安装卡片模板有升级提示文案与升级按钮',
    /class="pm-card-upgrade-hint"/.test(vueSrc) &&
      /v-if="installedUpgradeEntry\(p\)"/.test(vueSrc) &&
      /@click="upgradeInstalledPlugin\(p, installedUpgradeEntry\(p\)\)"/.test(vueSrc) &&
      /installedUpgradeButtonLabel\(p\)/.test(vueSrc)
  )
  check(
    '3e 升级按钮 disabled 用新表达式（不是 isEntryInstallBusy(entry.id)）',
    vueSrc.includes(':disabled="Boolean(installStates[p.manifest.id])"') &&
      (vueSrc.match(/:disabled="isEntryInstallBusy\(entry\.id\)"/g) || []).length === 5
  )
  check(
    '3f upgradeInstalledPlugin 走统一安装队列 + 市场安装 IPC + toPlainObject',
    /installQueue\.enqueue\(p\.manifest\.id, async \(\) => \{/.test(vueSrc) &&
      /pluginMarketInstall\(toPlainObject\(entry\)\)/.test(vueSrc) &&
      /await Promise\.all\(\[load\(\), loadMarket\(false, true\)\]\)/.test(vueSrc)
  )
  check(
    '3g 升级按钮文案按 installStates 显示 queued / updating / 升级 三态',
    /function installedUpgradeButtonLabel\(p: PluginEntry\): string/.test(vueSrc) &&
      /if \(state === 'queued'\) return t\('plugins\.market\.queued'\)/.test(vueSrc) &&
      /if \(state === 'installing'\) return t\('plugins\.market\.updating'\)/.test(vueSrc) &&
      /return t\('plugins\.market\.update'\)/.test(vueSrc)
  )
  check(
    '3h loadMarket 有静默分支：失败不弹反馈、不清空 marketEntries',
    /async function loadMarket\(forceRefresh = false, silent = false\)/.test(vueSrc) &&
      /if \(silent\) return/.test(vueSrc) &&
      vueSrc.indexOf('if (silent) return') < vueSrc.indexOf('marketEntries.value = []\n    sourceResults.value = [')
  )
  check(
    '3i onMounted 已安装 Tab 后台静默拉索引',
    /void loadMarket\(false, true\)/.test(vueSrc)
  )
  check(
    '3o 静默模式的源级失败保底：res.sources 检查位于 marketEntries 赋值之前（保留已有升级提示）',
    silentGuardBeforeAssignment(vueSrc)
  )
  check(
    '3j 主进程 pluginMarket.ts 已收敛到共享函数（无本地 compareVersions 实现）',
    mainSrc.includes("from '../shared/pluginUpgrade'") &&
      /export const compareVersions = comparePluginVersions/.test(mainSrc) &&
      !/export function compareVersions\(/.test(mainSrc) &&
      /const updateAvailable = local\s*\?\s*isPluginUpgradeAvailable\(/.test(mainSrc)
  )
  check(
    '3k 主进程把已安装插件的 source 传入升级判定（否则过滤口径不一致）',
    /pluginStates\[entry\.id\]\?\.source/.test(mainSrc)
  )
  check(
    '3l 共享纯函数零依赖（不 import electron / node:* / vue）',
    !/from 'electron'/.test(upgradeSrc) && !/from 'node:/.test(upgradeSrc) && !/from 'vue'/.test(upgradeSrc)
  )

  // i18n key 齐平
  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
  const pick = (obj, path) => path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
  check(
    '3m i18n 新 key 中英齐平且含版本占位符',
    ['plugins.installed.upgradeBadge', 'plugins.installed.upgradeTo', 'plugins.installed.upgraded'].every(
      (k) => typeof pick(zh, k) === 'string' && typeof pick(en, k) === 'string' && pick(zh, k).includes('{version}') && pick(en, k).includes('{version}')
    ),
    JSON.stringify([
      pick(zh, 'plugins.installed.upgradeBadge'),
      pick(zh, 'plugins.installed.upgradeTo'),
      pick(zh, 'plugins.installed.upgraded')
    ])
  )
  check(
    '3n 原 plugins.installed 字符串键已改名为 installedNotice（避免与嵌套命名冲突）',
    typeof pick(zh, 'plugins.installedNotice') === 'string' && typeof pick(en, 'plugins.installedNotice') === 'string'
  )

  // ---------- 4. 变异自证 ----------
  {
    // 4a 去掉 marketSourceId 过滤：本地 dir 安装会被误判为可升级
    const mutA = upgradeSrc.replace(
      "if (source && (source.type === 'dir' || source.type === 'git') && !source.marketSourceId) return false",
      '// [mutated] marketSourceId filter removed'
    )
    check('4a-0 变异 1 生效（去掉 marketSourceId 过滤）', mutA !== upgradeSrc)
    const mutAFile = join(work, 'pluginUpgrade-mut-market.ts')
    writeFileSync(mutAFile, mutA)
    const mutModA = bundleTs(mutAFile, join(work, 'pluginUpgrade-mut-a.cjs'))
    const localDirInstalled = { id: 'demo', version: '0.1.0', source: { type: 'dir', dirPath: '/tmp/dev' } }
    check(
      '4a 变异后本地 dir 安装被误判为可升级（证明 2f/2g 断言有效）',
      mutModA.isPluginUpgradeAvailable(localDirInstalled, entry({ version: '0.2.0' })) === true
    )

    // 4b 去掉 intranetOnly 过滤：内网专用条目会被误判为可升级
    const mutB = upgradeSrc.replace('if (entry.intranetOnly === true) return false', '// [mutated] intranetOnly filter removed')
    check('4b-0 变异 2 生效（去掉 intranetOnly 过滤）', mutB !== upgradeSrc)
    const mutBFile = join(work, 'pluginUpgrade-mut-intranet.ts')
    writeFileSync(mutBFile, mutB)
    const mutModB = bundleTs(mutBFile, join(work, 'pluginUpgrade-mut-b.cjs'))
    check(
      '4b 变异后 intranetOnly 条目被误判为可升级（证明 2i 断言有效）',
      mutModB.isPluginUpgradeAvailable(installedMarketDir, entry({ version: '0.2.0', intranetOnly: true })) === true
    )

    // 4c 去掉「不可比较返回 0」的保护（改回 parseInt 静默当 0）：非法版本会被误判
    const mutC = upgradeSrc.replace('if (ca === null || cb === null) return 0', '// [mutated] invalid version guard removed')
    check('4c-0 变异 3 生效（去掉非法版本守卫）', mutC !== upgradeSrc)
    const mutCFile = join(work, 'pluginUpgrade-mut-invalid.ts')
    writeFileSync(mutCFile, mutC)
    const mutModC = bundleTs(mutCFile, join(work, 'pluginUpgrade-mut-c.cjs'))
    let mutCRaises = false
    try {
      mutModC.comparePluginVersions('latest', '1.0.0')
    } catch {
      mutCRaises = true
    }
    check(
      '4c 变异后非法版本不再被安全归一化（抛错或非 0），证明 1g 断言有效',
      mutCRaises || mutModC.comparePluginVersions('latest', '1.0.0') !== 0,
      `raises=${mutCRaises} value=${mutCRaises ? 'n/a' : mutModC.comparePluginVersions('latest', '1.0.0')}`
    )

    // 4d 删掉静默提前返回：3o 的「守卫在赋值之前」断言必须变红
    const mutVue = vueSrc.replace(SILENT_GUARD_RE, '// [mutated] silent guard removed')
    check('4d-0 变异 4 生效（删掉静默提前返回）', mutVue !== vueSrc)
    check(
      '4d 变异后静默守卫不再位于赋值之前（证明 3o 断言有效）',
      silentGuardBeforeAssignment(mutVue) === false
    )
  }

  rmSync(work, { recursive: true, force: true })
  console.log(`\nplugin-upgrade-hint selftest: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
