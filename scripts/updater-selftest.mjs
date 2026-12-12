#!/usr/bin/env node
/**
 * 更新器检查决策自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. stable 通道远程 tag <= 本地版本时不请求 expanded_assets，直接判定无新版；
 *   2. fetchZipAssetName 抛网络/超时错误（或返回 failed）时正确回退到 tag 推导版本（死代码修复回归）；
 *   3. fetchZipAssetName 返回 missing（CI 仍在上传资产）时不抛错变「检查失败」，判定 not-available；
 *   4. dev 通道同 base 不同 -dev.N 仍通过资产名准确比较新版；
 *   5. 通道隔离（stable 不跨通道升到 dev，dev 不跨通道升到 stable）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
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
      <a href="/lihaiyang/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.0-arm64-mac.zip">old</a>
      <a href="/lihaiyang/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.2-arm64-mac.zip">new</a>
      <a href="/lihaiyang/mir/releases/download/dev-0.3.87/MIR-Dev-0.3.87-dev.1-arm64-mac.zip">mid</a>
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
          <link href="https://github.com/lihaiyang/mir/releases/tag/dev-0.4.0" />
        </entry>
        <entry>
          <id>tag:github.com,2008:Repository/123/v0.3.87</id>
          <link href="https://github.com/lihaiyang/mir/releases/tag/v0.3.87" />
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
      <a href="/lihaiyang/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64</a>
      <a href="/lihaiyang/mir/releases/download/v0.3.88/MIR-0.3.88-arm64-mac.zip">arm64</a>
    `
    const pickedArm64 = pickNewestZipAssetFromHtml(multiArchHtml, 'arm64')
    const pickedX64 = pickNewestZipAssetFromHtml(multiArchHtml, 'x64')
    check(
      '6a 多架构 release 同时存在 x64 与 arm64 zip 时准确选中当前架构',
      pickedArm64 === 'MIR-0.3.88-arm64-mac.zip' && pickedX64 === 'MIR-0.3.88-x64-mac.zip',
      JSON.stringify({ pickedArm64, pickedX64 })
    )

    const x64OnlyHtml = `
      <a href="/lihaiyang/mir/releases/download/v0.3.88/MIR-0.3.88-x64-mac.zip">x64 only</a>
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

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} finally {
  rmSync(work, { recursive: true, force: true })
}
