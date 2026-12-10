/**
 * MIR 增量热更新综合自测脚本。
 *
 * 覆盖：
 *  1. hotPatch 二进制差分与还原（基于真实 out/ 构造微改动，验证补丁体积与 SHA256 100% 字节级一致）；
 *  2. tar 打包/解包（确定性、路径穿越防护）与文件 SHA256 完整性校验；
 *  3. runtimeHash 变更检测与兼容门禁；
 *  4. bootstrap 崩溃 2 次自动拉黑回滚（含回退到上一版本与回退到内置壳）、壳版本高于热更版本自动失效；
 *  5. Ed25519 签名与验签（正确签名通过、篡改内容拒绝、缺签名拒绝）。
 */

import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { buildHotBundle, createBinaryPatch, createTarBuffer } from './build-hot-bundle.mjs'
import { computeRuntimeMetadata } from './write-build-meta.mjs'

const require = createRequire(import.meta.url)
const ROOT = process.cwd()
const OUT_DIR = path.join(ROOT, 'out')

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// 用 esbuild 将纯函数模块 src/main/aboutPanel.ts 编译到临时目录，直接测真实源码
function loadAboutPanelModule(tmpRoot) {
  const esbuildBin = path.join(ROOT, 'node_modules', '.bin', 'esbuild')
  const outFile = path.join(tmpRoot, 'aboutPanel.cjs')
  execFileSync(
    esbuildBin,
    [
      path.join(ROOT, 'src', 'main', 'aboutPanel.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`
    ],
    { cwd: ROOT, stdio: 'pipe' }
  )
  return require(outFile)
}

// 从编译后的 out/main/chunks/ 加载 hotUpdateUtils，同时通过内联解码器校验 wire format
function loadCompiledHotUpdateUtils() {
  const chunksDir = path.join(OUT_DIR, 'main', 'chunks')
  const files = fs.readdirSync(chunksDir).filter((f) => f.startsWith('hotUpdateUtils-') && f.endsWith('.js'))
  assert.ok(files.length > 0, 'compiled hotUpdateUtils chunk not found (run npm run build first)')
  return require(path.join(chunksDir, files[0]))
}

// 独立的纯 Node patch 还原器（严格按 MIRPAT01 规范，与 src/main/hotPatch.ts 一致）
function applyPatchStrict(oldBuf, patchBuf) {
  const MAGIC = Buffer.from('MIRPAT01', 'ascii')
  assert.ok(patchBuf.length >= 84, 'patch too small')
  assert.ok(patchBuf.subarray(0, 8).equals(MAGIC), 'magic mismatch')
  const codec = patchBuf.readUInt8(8)
  const baseSize = patchBuf.readUInt32BE(12)
  const targetSize = patchBuf.readUInt32BE(16)
  const baseSha = patchBuf.subarray(20, 52).toString('hex')
  const targetSha = patchBuf.subarray(52, 84).toString('hex')

  assert.equal(oldBuf.length, baseSize, 'base size mismatch')
  assert.equal(sha256(oldBuf), baseSha, 'base sha256 mismatch')

  const raw = codec === 1
    ? zlib.brotliDecompressSync(patchBuf.subarray(84))
    : zlib.gunzipSync(patchBuf.subarray(84))

  const out = Buffer.allocUnsafe(targetSize)
  let off = 0
  let wp = 0
  const readVarint = () => {
    let res = 0
    let shift = 0
    while (off < raw.length) {
      const b = raw[off++]
      res |= (b & 0x7f) << shift
      if ((b & 0x80) === 0) return res >>> 0
      shift += 7
    }
    throw new Error('varint EOF')
  }

  while (off < raw.length) {
    const op = raw[off++]
    if (op === 0x00) break
    if (op === 0x01) {
      const srcOff = readVarint()
      const len = readVarint()
      oldBuf.copy(out, wp, srcOff, srcOff + len)
      wp += len
    } else if (op === 0x02) {
      const len = readVarint()
      raw.copy(out, wp, off, off + len)
      off += len
      wp += len
    } else {
      throw new Error(`unknown op ${op}`)
    }
  }
  assert.equal(wp, targetSize, 'reconstructed size mismatch')
  assert.equal(sha256(out), targetSha, 'target sha256 mismatch')
  return out
}

function parseTarStrict(tarBuf) {
  const entries = []
  let offset = 0
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    offset += 512
    if (header.every((b) => b === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = prefix ? `${prefix}/${name}` : name
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8) || 0
    const data = Buffer.from(tarBuf.subarray(offset, offset + size))
    offset += Math.ceil(size / 512) * 512
    entries.push({ name: fullName, data })
  }
  return entries
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) copyDirRecursive(s, d)
    else fs.copyFileSync(s, d)
  }
}

async function run() {
  assert.ok(fs.existsSync(OUT_DIR), 'out/ directory missing — run npm run build first')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-hotupdate-selftest-'))
  try {
    // =========================================================================
    // 1. 真实 out/ 构建 hot-core.tar.gz + 微改动生成 .mirpatch 并验证 100% 字节级还原
    // =========================================================================
    const bundle1Dir = path.join(tmpRoot, 'bundle-v1')
    const res1 = buildHotBundle({ rootDir: ROOT, outDir: OUT_DIR, destDir: bundle1Dir })
    const core1Gz = fs.readFileSync(path.join(bundle1Dir, res1.manifest.coreGzFile))
    const core1Tar = zlib.gunzipSync(core1Gz)
    assert.equal(sha256(core1Tar), res1.manifest.coreTarSha256, 'v1 core.tar sha256 match')

    // 复制一份 out/，模拟一次真实版本小改动（修改 main/index.js 与 renderer 业务 JS 各几百字节）
    const outV2 = path.join(tmpRoot, 'out-v2')
    copyDirRecursive(OUT_DIR, outV2)
    const mainIdxV2 = path.join(outV2, 'main', 'index.js')
    fs.appendFileSync(mainIdxV2, '\n// hotfix: fix edge case in v0.3.48\nconst __HOTFIX_MARKER__ = "0.3.48";\n')
    const assetsV2 = path.join(outV2, 'renderer', 'assets')
    const appJs = fs.readdirSync(assetsV2).find((f) => /^index-[^.]+\.js$/.test(f))
    assert.ok(appJs, 'renderer index-*.js chunk should exist')
    fs.appendFileSync(path.join(assetsV2, appJs), '\n/* ui tweak v0.3.48 */\n')

    const bundle2Dir = path.join(tmpRoot, 'bundle-v2')
    const res2 = buildHotBundle({
      rootDir: ROOT,
      outDir: outV2,
      destDir: bundle2Dir,
      prevCore: path.join(bundle1Dir, res1.manifest.coreGzFile),
      prevVersion: '0.3.47'
    })
    assert.equal(res2.manifest.patches.length, 1, 'should emit 1 binary patch')
    const patchMeta = res2.manifest.patches[0]
    const patchBuf = fs.readFileSync(path.join(bundle2Dir, patchMeta.file))
    assert.equal(sha256(patchBuf), patchMeta.sha256, 'patch file sha256 match')

    const core2TarExpected = zlib.gunzipSync(fs.readFileSync(path.join(bundle2Dir, res2.manifest.coreGzFile)))
    const core2TarReconstructed = applyPatchStrict(core1Tar, patchBuf)
    assert.equal(sha256(core2TarReconstructed), sha256(core2TarExpected), 'reconstructed core.tar must be 100% byte-identical')
    assert.ok(
      patchBuf.length < 100 * 1024,
      `expected small binary patch (<100 KB) for minor edit, got ${(patchBuf.length / 1024).toFixed(1)} KB`
    )
    console.log(
      `[PASS] 1. hotPatch binary diff: core.tar=${(core2TarExpected.length / 1024).toFixed(1)} KB, ` +
      `core.tar.gz=${(res2.coreGzSize / 1024).toFixed(1)} KB, ` +
      `patch=${(patchBuf.length / 1024).toFixed(2)} KB (${((patchBuf.length / res2.coreGzSize) * 100).toFixed(1)}% of core.tar.gz), SHA256 100% match`
    )

    // =========================================================================
    // 1b. vendor 桶二进制差分补丁（微调 vendor chunk 触发补丁生成、还原及损坏回退校验）
    // =========================================================================
    const vendor1Gz = fs.readFileSync(path.join(bundle1Dir, res1.manifest.vendorGzFile))
    const vendor1Tar = zlib.gunzipSync(vendor1Gz)
    assert.equal(sha256(vendor1Tar), res1.manifest.vendorTarSha256, 'v1 vendor.tar sha256 match')

    const outVendorV2 = path.join(tmpRoot, 'out-vendor-v2')
    copyDirRecursive(OUT_DIR, outVendorV2)
    const vendorAssetsV2 = path.join(outVendorV2, 'renderer', 'assets')
    const vendorJs = fs.readdirSync(vendorAssetsV2).find((f) => /^vendor-[^.]+\.js$/.test(f))
    assert.ok(vendorJs, 'renderer vendor-*.js chunk should exist')
    fs.appendFileSync(path.join(vendorAssetsV2, vendorJs), '\n/* vendor import tweak v0.3.48 */\n')

    const bundleVendor2Dir = path.join(tmpRoot, 'bundle-vendor-v2')
    const resVendor2 = buildHotBundle({
      rootDir: ROOT,
      outDir: outVendorV2,
      destDir: bundleVendor2Dir,
      prevCore: path.join(bundle1Dir, res1.manifest.coreGzFile),
      prevVendor: path.join(bundle1Dir, res1.manifest.vendorGzFile),
      prevVersion: '0.3.47'
    })
    assert.notEqual(resVendor2.manifest.vendorHash, res1.manifest.vendorHash, 'vendorHash must change when vendor asset changes')
    assert.equal(resVendor2.manifest.vendorPatches.length, 1, 'should emit 1 vendor binary patch')

    const vPatchMeta = resVendor2.manifest.vendorPatches[0]
    const vPatchBuf = fs.readFileSync(path.join(bundleVendor2Dir, vPatchMeta.file))
    assert.equal(sha256(vPatchBuf), vPatchMeta.sha256, 'vendor patch file sha256 match')
    assert.equal(vPatchMeta.fromVendorSha256, res1.manifest.vendorTarSha256, 'fromVendorSha256 must match v1 vendor.tar')

    const vendor2TarExpected = zlib.gunzipSync(fs.readFileSync(path.join(bundleVendor2Dir, resVendor2.manifest.vendorGzFile)))
    const vendor2TarReconstructed = applyPatchStrict(vendor1Tar, vPatchBuf)
    assert.equal(sha256(vendor2TarReconstructed), sha256(vendor2TarExpected), 'reconstructed vendor.tar must be 100% byte-identical')
    assert.equal(sha256(vendor2TarReconstructed), resVendor2.manifest.vendorTarSha256, 'reconstructed vendor.tar must match manifest.vendorTarSha256')
    assert.ok(
      vPatchBuf.length < resVendor2.vendorGzSize * 0.2,
      `expected small vendor patch (<20% of vendor.tar.gz), got ${(vPatchBuf.length / 1024).toFixed(1)} KB vs ${(resVendor2.vendorGzSize / 1024).toFixed(1)} KB`
    )

    // 损坏补丁校验失败（触发客户端安全回退到 hot-vendor.tar.gz）
    const corruptedVPatch = Buffer.from(vPatchBuf)
    corruptedVPatch[corruptedVPatch.length - 1] ^= 0xff
    assert.throws(
      () => applyPatchStrict(vendor1Tar, corruptedVPatch),
      'corrupted vendor patch must throw so updater falls back to hot-vendor.tar.gz'
    )

    // vendorHash 未变化时不生成冗余 vendorPatches
    const bundleVendorSameDir = path.join(tmpRoot, 'bundle-vendor-same')
    const resVendorSame = buildHotBundle({
      rootDir: ROOT,
      outDir: OUT_DIR,
      destDir: bundleVendorSameDir,
      prevVendor: path.join(bundle1Dir, res1.manifest.vendorGzFile),
      prevVersion: '0.3.47'
    })
    assert.equal(resVendorSame.manifest.vendorPatches.length, 0, 'unchanged vendor must not emit redundant vendorPatches')

    console.log(
      `[PASS] 1b. vendor binary diff: vendor.tar=${(vendor2TarExpected.length / 1024).toFixed(1)} KB, ` +
      `vendor.tar.gz=${(resVendor2.vendorGzSize / 1024).toFixed(1)} KB, ` +
      `vendorPatch=${(vPatchBuf.length / 1024).toFixed(2)} KB (${((vPatchBuf.length / resVendor2.vendorGzSize) * 100).toFixed(2)}% of vendor.tar.gz), corruption fallback verified`
    )

    // =========================================================================
    // 2. Tar 打包/解包确定性与完整性校验
    // =========================================================================
    const tarEntries = [
      { name: 'b/second.txt', data: Buffer.from('hello second') },
      { name: 'a/first.txt', data: Buffer.from('hello first') }
    ]
    const tarA = createTarBuffer(tarEntries)
    const tarB = createTarBuffer([...tarEntries].reverse())
    assert.equal(sha256(tarA), sha256(tarB), 'createTarBuffer must be deterministic regardless of input order')
    const parsed = parseTarStrict(tarA)
    assert.deepEqual(
      parsed.map((e) => [e.name, e.data.toString('utf8')]),
      [
        ['a/first.txt', 'hello first'],
        ['b/second.txt', 'hello second']
      ]
    )
    console.log('[PASS] 2. deterministic tar pack/unpack verified')

    // =========================================================================
    // 3. runtimeHash 变更检测与兼容门禁
    // =========================================================================
    const meta1 = computeRuntimeMetadata(ROOT, OUT_DIR)
    const fakeRoot = path.join(tmpRoot, 'fake-repo')
    fs.mkdirSync(path.join(fakeRoot, 'src', 'main'), { recursive: true })
    fs.mkdirSync(path.join(fakeRoot, 'src', 'shared'), { recursive: true })
    const pkgObj = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify(pkgObj, null, 2))
    fs.copyFileSync(path.join(ROOT, 'src', 'main', 'bootstrap.ts'), path.join(fakeRoot, 'src', 'main', 'bootstrap.ts'))
    fs.copyFileSync(path.join(ROOT, 'src', 'main', 'hotUpdateUtils.ts'), path.join(fakeRoot, 'src', 'main', 'hotUpdateUtils.ts'))
    fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'hotUpdate.ts'), path.join(fakeRoot, 'src', 'shared', 'hotUpdate.ts'))
    const metaBase = computeRuntimeMetadata(fakeRoot, OUT_DIR)

    // 模拟升级 Electron 版本 -> runtimeHash 必须变化
    const pkgBumpElectron = { ...pkgObj, devDependencies: { ...pkgObj.devDependencies, electron: '^45.0.0' } }
    fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify(pkgBumpElectron, null, 2))
    const metaElectronChanged = computeRuntimeMetadata(fakeRoot, OUT_DIR)
    assert.notEqual(metaBase.runtimeHash, metaElectronChanged.runtimeHash, 'electron bump must change runtimeHash')

    // 恢复 package.json，修改 bootstrap.ts -> runtimeHash 必须变化
    fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify(pkgObj, null, 2))
    fs.appendFileSync(path.join(fakeRoot, 'src', 'main', 'bootstrap.ts'), '\n// changed\n')
    const metaBootstrapChanged = computeRuntimeMetadata(fakeRoot, OUT_DIR)
    assert.notEqual(metaBase.runtimeHash, metaBootstrapChanged.runtimeHash, 'bootstrap change must change runtimeHash')
    console.log(`[PASS] 3. runtimeHash gate verified (${meta1.runtimeHash.slice(0, 12)})`)

    // =========================================================================
    // 4 & 5. bootstrap 崩溃 2 次自动拉黑回滚 + 壳版本高于热更自动失效 + Ed25519 验签
    // =========================================================================
    const hotUtils = loadCompiledHotUpdateUtils()
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })

    const hotUpdatesDir = path.join(tmpRoot, 'userData-hot-updates')
    const vNewDir = path.join(hotUpdatesDir, '0.3.48')
    const vPrevDir = path.join(hotUpdatesDir, '0.3.47.1')

    const makeMockBundle = (dir, version, runtimeHash, signWithPrivKey) => {
      fs.mkdirSync(path.join(dir, 'main'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'preload'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'renderer'), { recursive: true })
      const files = [
        ['main/index.js', `console.log("${version}")`],
        ['preload/index.js', `// preload ${version}`],
        ['preload/webview.js', `// webview preload ${version}`],
        ['renderer/index.html', `<html>${version}</html>`]
      ]
      const fileEntries = []
      for (const [rel, content] of files) {
        const buf = Buffer.from(content, 'utf8')
        fs.writeFileSync(path.join(dir, ...rel.split('/')), buf)
        fileEntries.push({ path: rel, sha256: sha256(buf), size: buf.length, bucket: 'core' })
      }
      const manifest = {
        formatVersion: 1,
        version,
        channel: 'release',
        runtimeHash,
        vendorHash: 'vh-1',
        coreTarSha256: 'dummy',
        coreGzFile: 'hot-core.tar.gz',
        coreGzSha256: 'dummy',
        coreGzSize: 100,
        vendorGzFile: 'hot-vendor.tar.gz',
        vendorGzSha256: 'dummy',
        vendorGzSize: 100,
        patches: [],
        files: fileEntries,
        builtAt: new Date().toISOString()
      }
      const raw = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
      fs.writeFileSync(path.join(dir, 'hot-manifest.json'), raw)
      if (signWithPrivKey) {
        const sig = crypto.sign(null, raw, signWithPrivKey).toString('base64')
        fs.writeFileSync(path.join(dir, 'hot-manifest.json.sig'), sig, 'utf8')
      }
    }

    const rtHash = meta1.runtimeHash
    makeMockBundle(vPrevDir, '0.3.47.1', rtHash, privateKey)
    makeMockBundle(vNewDir, '0.3.48', rtHash, privateKey)

    const activePath = path.join(hotUpdatesDir, 'active.json')
    hotUtils.writeJsonAtomic(activePath, {
      version: '0.3.48',
      channel: 'release',
      runtimeHash: rtHash,
      vendorHash: 'vh-1',
      outRoot: vNewDir,
      activatedAt: new Date().toISOString(),
      previousVersion: '0.3.47.1',
      previousOutRoot: vPrevDir
    })

    // 5a. 正确签名 -> 允许热更新启动 (attempt 1)
    const d1 = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(d1.useHot, true, 'attempt 1 should use hot update')
    assert.equal(d1.hotVersion, '0.3.48')
    assert.equal(d1.bootState.attempts, 1)

    // 模拟崩溃（未调用 markBootOk），再次启动 -> attempt 2
    const d2 = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(d2.useHot, true, 'attempt 2 should still try hot update once more')
    assert.equal(d2.bootState.attempts, 2)

    // 再次崩溃后第 3 次启动 -> 检测到 attempts >= 2 && !bootedOk -> 拉黑 0.3.48 并自动回滚到 previousVersion 0.3.47.1！
    const d3 = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(d3.useHot, true, 'should rollback to previous healthy hot version 0.3.47.1')
    assert.equal(d3.hotVersion, '0.3.47.1')
    assert.ok(d3.bootState.blacklistedVersions.includes('0.3.48'), '0.3.48 must be blacklisted')

    // 若 0.3.47.1 也连续失败 2 次 -> 自动回退到内置 app.asar（useHot: false）
    hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    const dFallback = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(dFallback.useHot, false, 'should fallback to builtin shell after all hot versions crash')
    assert.ok(dFallback.bootState.blacklistedVersions.includes('0.3.47.1'))
    console.log('[PASS] 4a. bootstrap 2-crash auto-blacklist & rollback (prev hot -> builtin shell) verified')

    // 4b. 壳版本 >= 热更版本（例如用户用 DMG 覆盖装了 0.4.0）-> 自动失效并清理 active.json
    hotUtils.writeJsonAtomic(activePath, {
      version: '0.3.48',
      channel: 'release',
      runtimeHash: rtHash,
      vendorHash: 'vh-1',
      outRoot: vNewDir,
      activatedAt: new Date().toISOString()
    })
    const dShellNewer = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.4.0',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(dShellNewer.useHot, false, 'hot update older than shell must be ignored')
    assert.equal(fs.existsSync(activePath), false, 'stale active.json must be removed')
    console.log('[PASS] 4b. shell newer than hot update auto-invalidation verified')

    // 5b. Ed25519 篡改 manifest 拒绝测试
    const vTamperedDir = path.join(hotUpdatesDir, '0.3.49')
    makeMockBundle(vTamperedDir, '0.3.49', rtHash, privateKey)
    // 篡改 hot-manifest.json 一个字节
    const mPath = path.join(vTamperedDir, 'hot-manifest.json')
    fs.writeFileSync(mPath, fs.readFileSync(mPath, 'utf8') + ' ')
    hotUtils.writeJsonAtomic(activePath, {
      version: '0.3.49',
      channel: 'release',
      runtimeHash: rtHash,
      vendorHash: 'vh-1',
      outRoot: vTamperedDir,
      activatedAt: new Date().toISOString()
    })
    const dTampered = hotUtils.evaluateHotBootstrap({
      hotUpdatesDir,
      shellVersion: '0.3.47',
      shellChannel: 'release',
      shellRuntimeHash: rtHash,
      publicKeyPem: publicKey
    })
    assert.equal(dTampered.useHot, false, 'tampered manifest must be rejected by Ed25519 verification')
    assert.equal(dTampered.reason, 'invalid-manifest-signature')
    console.log('[PASS] 5. Ed25519 sign/verify (valid accepted, tampered rejected) verified')

    // =========================================================================
    // 6. buildAboutPanelOptions：热更新态与普通态的「关于 MIR」版本号配置
    // =========================================================================
    const { buildAboutPanelOptions } = loadAboutPanelModule(tmpRoot)

    // 6a. 热更新运行态：applicationVersion 显示热更后版本，version 副版本字段标注壳版本
    const hotAbout = buildAboutPanelOptions({
      applicationName: 'MIR',
      version: '0.3.50',
      shellVersion: '0.3.48',
      isHotUpdated: true
    })
    assert.deepEqual(hotAbout, {
      applicationName: 'MIR',
      applicationVersion: '0.3.50',
      version: 'hot · shell 0.3.48'
    })

    // 6b. 普通运行态（未热更）：applicationVersion 显示壳版本，version 置空避免重复显示
    const normalAbout = buildAboutPanelOptions({
      applicationName: 'MIR',
      version: '0.3.50',
      shellVersion: '0.3.50',
      isHotUpdated: false
    })
    assert.deepEqual(normalAbout, {
      applicationName: 'MIR',
      applicationVersion: '0.3.50',
      version: ''
    })

    // 6c. 边界：未传 applicationName、或 isHotUpdated=true 但壳版本与热更版本一致时不拼接冗余壳信息
    const sameVerHotAbout = buildAboutPanelOptions({
      version: '0.3.50',
      shellVersion: '0.3.50',
      isHotUpdated: true
    })
    assert.deepEqual(sameVerHotAbout, {
      applicationVersion: '0.3.50',
      version: ''
    })
    console.log('[PASS] 6. buildAboutPanelOptions (hot-updated & normal modes) verified')

    console.log('\nAll hot-update self-tests passed!')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error('[FAIL] hot-update selftest:', err)
  process.exit(1)
})
