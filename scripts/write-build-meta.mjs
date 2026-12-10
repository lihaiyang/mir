/**
 * 构建后置脚本：计算并写入 out/build-meta.json。
 *
 * runtimeHash = sha256(electronVersion + productionDependenciesLockHash + bootstrapSourceHash)
 * - 只要 Electron 版本、生产依赖（dependencies 及其 lock 条目）或 bootstrap 壳源码发生变化，
 *   runtimeHash 就会变化，自动触发客户端回退到全量安装包更新；
 * - 仅修改主进程/渲染进程业务代码时，runtimeHash 保持稳定，支持秒级增量热更新。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

const ROOT = process.cwd()
const OUT_DIR = path.join(ROOT, 'out')

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function collectVendorFiles(outDir) {
  const results = []
  const assetsDir = path.join(outDir, 'renderer', 'assets')
  if (!fs.existsSync(assetsDir)) return results

  for (const entry of fs.readdirSync(assetsDir)) {
    const full = path.join(assetsDir, entry)
    if (!fs.statSync(full).isFile()) continue
    if (isVendorAsset(entry)) {
      results.push({
        relPath: `renderer/assets/${entry}`,
        fullPath: full
      })
    }
  }
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  return results
}

export function isVendorAsset(fileName) {
  // Monaco workers, vendor-* chunks, codicon / ttf / woff fonts
  if (/^vendor-[^/]+\.(js|css)$/.test(fileName)) return true
  if (/\.worker-[^/]+\.js$/.test(fileName)) return true
  if (/\.(ttf|woff|woff2|eot)$/.test(fileName)) return true
  return false
}

export function computeVendorHash(outDir = OUT_DIR) {
  const vendorFiles = collectVendorFiles(outDir)
  const h = crypto.createHash('sha256')
  for (const f of vendorFiles) {
    const buf = fs.readFileSync(f.fullPath)
    h.update(`${f.relPath}:${buf.length}:${sha256(buf)}\n`)
  }
  return h.digest('hex')
}

export function computeRuntimeMetadata(rootDir = ROOT, outDir = OUT_DIR) {
  const pkgPath = path.join(rootDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

  const electronVersion = String(pkg.devDependencies?.electron || pkg.dependencies?.electron || 'unknown')
  const prodDeps = pkg.dependencies || {}
  const sortedProdDeps = Object.keys(prodDeps)
    .sort()
    .map((k) => `${k}@${prodDeps[k]}`)

  // 提取 package-lock.json 中生产依赖的解析版本与 integrity（若存在）
  let lockParts = []
  const lockPath = path.join(rootDir, 'package-lock.json')
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      const packages = lock.packages || {}
      for (const depName of Object.keys(prodDeps).sort()) {
        const entry = packages[`node_modules/${depName}`]
        if (entry) {
          lockParts.push(`${depName}:${entry.version || ''}:${entry.integrity || ''}`)
        }
      }
    } catch {
      // ignore lock parse errors
    }
  }

  const depsLockHash = sha256(JSON.stringify({ deps: sortedProdDeps, lock: lockParts }))

  // bootstrap 壳源码 + 编译产物共同参与 hash
  const bootstrapSrcPath = path.join(rootDir, 'src', 'main', 'bootstrap.ts')
  const bootstrapUtilsPath = path.join(rootDir, 'src', 'main', 'hotUpdateUtils.ts')
  const bootstrapSharedPath = path.join(rootDir, 'src', 'shared', 'hotUpdate.ts')
  const bootstrapHashInput = [bootstrapSrcPath, bootstrapUtilsPath, bootstrapSharedPath]
    .filter((p) => fs.existsSync(p))
    .map((p) => `${path.relative(rootDir, p)}:${sha256(fs.readFileSync(p))}`)
    .join('\n')
  const bootstrapHash = sha256(bootstrapHashInput)

  const runtimeHash = sha256(`${electronVersion}|${depsLockHash}|${bootstrapHash}`)
  const version = String(pkg.version || '0.0.0')
  const channel = version.includes('-dev') ? 'dev' : 'release'
  const vendorHash = computeVendorHash(outDir)

  return {
    version,
    channel,
    runtimeHash,
    electronVersion,
    depsLockHash,
    bootstrapHash,
    vendorHash,
    builtAt: new Date().toISOString()
  }
}

export function writeBuildMeta(rootDir = ROOT, outDir = OUT_DIR) {
  const meta = computeRuntimeMetadata(rootDir, outDir)
  fs.mkdirSync(outDir, { recursive: true })
  const dest = path.join(outDir, 'build-meta.json')
  fs.writeFileSync(dest, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  return meta
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const meta = writeBuildMeta()
  console.log(`[build-meta] version=${meta.version} channel=${meta.channel} runtimeHash=${meta.runtimeHash.slice(0, 12)} vendorHash=${meta.vendorHash.slice(0, 12)}`)
}
