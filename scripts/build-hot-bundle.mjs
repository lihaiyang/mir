/**
 * 构建 MIR 热更新增量包（hot-core.tar.gz + hot-vendor.tar.gz + 可选 .mirpatch + hot-manifest.json[.sig]）。
 *
 * 用法：
 *   node scripts/build-hot-bundle.mjs [--out-dir out] [--dest release/hot-update] [--prev-core /path/to/prev-core.tar] [--prev-vendor /path/to/prev-vendor.tar] [--prev-version 0.3.46]
 *
 * 环境变量：
 *   MIR_HOT_UPDATE_PRIVATE_KEY  可选 Ed25519 PKCS#8 PEM 私钥，存在时额外输出 hot-manifest.json.sig
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { isVendorAsset, writeBuildMeta } from './write-build-meta.mjs'

// --- Pure Node USTAR Tar (kept byte-identical with src/main/hotTar.ts) ---

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0')
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

function splitUstarPath(posixPath) {
  if (Buffer.byteLength(posixPath, 'utf8') <= 100) {
    return { name: posixPath, prefix: '' }
  }
  const idx = posixPath.lastIndexOf('/')
  if (idx > 0) {
    const prefix = posixPath.slice(0, idx)
    const name = posixPath.slice(idx + 1)
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix }
    }
  }
  throw new Error(`Tar entry path exceeds USTAR limit: ${posixPath}`)
}

export function createTarBuffer(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const chunks = []

  for (const entry of sorted) {
    const cleanName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '')
    const { name, prefix } = splitUstarPath(cleanName)
    const header = Buffer.alloc(512, 0)

    header.write(name, 0, 100, 'utf8')
    writeOctal(header, 100, 8, entry.mode ?? 0o644)
    writeOctal(header, 108, 8, 0)
    writeOctal(header, 116, 8, 0)
    writeOctal(header, 124, 12, entry.data.length)
    writeOctal(header, 136, 12, 0)
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    if (prefix) header.write(prefix, 345, 155, 'utf8')

    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
    header[154] = 0
    header[155] = 0x20

    chunks.push(header)
    if (entry.data.length > 0) {
      chunks.push(entry.data)
      const rem = entry.data.length % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }

  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

// --- Pure Node Binary Patch (kept wire-compatible with src/main/hotPatch.ts) ---

const PATCH_MAGIC = Buffer.from('MIRPAT01', 'ascii')
const PATCH_HEADER_SIZE = 84
const COMPRESS_BROTLI = 1
const COMPRESS_GZIP = 2
const OP_EOF = 0x00
const OP_COPY = 0x01
const OP_INSERT = 0x02
const ANCHOR_SIZE = 16
const INDEX_STEP = 16
const MIN_MATCH = 24
const MAX_BUCKET_ENTRIES = 8
const HASH_BITS = 18
const HASH_MASK = (1 << HASH_BITS) - 1

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest()
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function hash16(buf, pos) {
  let h = 2166136261
  h = Math.imul(h ^ buf.readUInt32LE(pos), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 4), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 8), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 12), 16777619)
  return (h >>> (32 - HASH_BITS)) & HASH_MASK
}

function encodeVarint(n, out) {
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

export function createBinaryPatch(oldBuf, newBuf) {
  const oldLen = oldBuf.length
  const newLen = newBuf.length
  const numSlots = Math.floor(Math.max(0, oldLen - ANCHOR_SIZE) / INDEX_STEP) + 1
  const head = new Int32Array(1 << HASH_BITS).fill(-1)
  const next = new Int32Array(numSlots).fill(-1)
  const posArr = new Int32Array(numSlots)

  if (oldLen >= ANCHOR_SIZE) {
    let slot = 0
    for (let pos = 0; pos <= oldLen - ANCHOR_SIZE; pos += INDEX_STEP) {
      const h = hash16(oldBuf, pos)
      posArr[slot] = pos
      next[slot] = head[h]
      head[h] = slot
      slot++
    }
  }

  const opsChunks = []
  const metaBuf = []
  const flushMeta = () => {
    if (metaBuf.length > 0) {
      opsChunks.push(Buffer.from(metaBuf))
      metaBuf.length = 0
    }
  }

  let literalStart = 0
  let pos = 0

  const emitInsert = (start, end) => {
    if (end <= start) return
    metaBuf.push(OP_INSERT)
    encodeVarint(end - start, metaBuf)
    flushMeta()
    opsChunks.push(newBuf.subarray(start, end))
  }

  const emitCopy = (oldOffset, length) => {
    metaBuf.push(OP_COPY)
    encodeVarint(oldOffset, metaBuf)
    encodeVarint(length, metaBuf)
    if (metaBuf.length >= 4096) flushMeta()
  }

  while (pos <= newLen - ANCHOR_SIZE) {
    const h = hash16(newBuf, pos)
    let slot = head[h]
    let bestOldPos = -1
    let bestNewStart = pos
    let bestLen = 0
    let checked = 0

    while (slot !== -1 && checked < MAX_BUCKET_ENTRIES) {
      const candOld = posArr[slot]
      slot = next[slot]
      checked++

      if (
        oldBuf.readUInt32LE(candOld) !== newBuf.readUInt32LE(pos) ||
        oldBuf.readUInt32LE(candOld + 4) !== newBuf.readUInt32LE(pos + 4) ||
        oldBuf.readUInt32LE(candOld + 8) !== newBuf.readUInt32LE(pos + 8) ||
        oldBuf.readUInt32LE(candOld + 12) !== newBuf.readUInt32LE(pos + 12)
      ) {
        continue
      }

      let back = 0
      const maxBack = Math.min(candOld, pos - literalStart)
      while (back < maxBack && oldBuf[candOld - 1 - back] === newBuf[pos - 1 - back]) back++

      let fwd = ANCHOR_SIZE
      const maxFwd = Math.min(oldLen - candOld, newLen - pos)
      while (fwd + 8 <= maxFwd && oldBuf.readBigUInt64LE(candOld + fwd) === newBuf.readBigUInt64LE(pos + fwd)) fwd += 8
      while (fwd < maxFwd && oldBuf[candOld + fwd] === newBuf[pos + fwd]) fwd++

      const totalLen = back + fwd
      if (totalLen > bestLen) {
        bestLen = totalLen
        bestOldPos = candOld - back
        bestNewStart = pos - back
        if (bestLen >= 4096) break
      }
    }

    if (bestLen >= MIN_MATCH && bestOldPos >= 0) {
      emitInsert(literalStart, bestNewStart)
      emitCopy(bestOldPos, bestLen)
      pos = bestNewStart + bestLen
      literalStart = pos
    } else {
      pos += 1
    }
  }

  emitInsert(literalStart, newLen)
  metaBuf.push(OP_EOF)
  flushMeta()

  const rawStream = Buffer.concat(opsChunks)
  const useBrotli = typeof zlib.brotliCompressSync === 'function'
  const codec = useBrotli ? COMPRESS_BROTLI : COMPRESS_GZIP
  const compressed = useBrotli
    ? zlib.brotliCompressSync(rawStream, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_GENERIC
        }
      })
    : zlib.gzipSync(rawStream, { level: 9 })

  const header = Buffer.alloc(PATCH_HEADER_SIZE)
  PATCH_MAGIC.copy(header, 0)
  header.writeUInt8(codec, 8)
  header.writeUInt32BE(oldLen, 12)
  header.writeUInt32BE(newLen, 16)
  sha256Buf(oldBuf).copy(header, 20)
  sha256Buf(newBuf).copy(header, 52)
  return Buffer.concat([header, compressed])
}

// --- Walk out/ & classify into core vs vendor ---

function walkFiles(dir, baseDir = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, baseDir, acc)
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/')
      acc.push({ rel, full })
    }
  }
  return acc
}

export function classifyOutFile(relPath) {
  // bootstrap.js 属于外壳，不在热更新包内覆盖（外壳负责启动它）
  if (relPath === 'main/bootstrap.js') return 'skip'
  // 排除 sourcemap 减小体积
  if (relPath.endsWith('.map')) return 'skip'
  if (relPath.startsWith('renderer/assets/')) {
    const fileName = path.basename(relPath)
    if (isVendorAsset(fileName)) return 'vendor'
  }
  return 'core'
}

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    outDir: path.join(process.cwd(), 'out'),
    destDir: path.join(process.cwd(), 'release', 'hot-update'),
    prevCore: '',
    prevVendor: '',
    prevVersion: ''
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i])
    else if (arg === '--dest' && argv[i + 1]) opts.destDir = path.resolve(argv[++i])
    else if (arg === '--prev-core' && argv[i + 1]) opts.prevCore = path.resolve(argv[++i])
    else if (arg === '--prev-vendor' && argv[i + 1]) opts.prevVendor = path.resolve(argv[++i])
    else if (arg === '--prev-version' && argv[i + 1]) opts.prevVersion = argv[++i]
  }
  return opts
}

export function buildHotBundle(options) {
  const { rootDir, outDir, destDir, prevCore, prevVendor, prevVersion } = options
  if (!fs.existsSync(outDir)) {
    throw new Error(`Build output directory not found: ${outDir} (run npm run build first)`)
  }

  // 确保 out/build-meta.json 是最新的
  const meta = writeBuildMeta(rootDir, outDir)
  fs.mkdirSync(destDir, { recursive: true })

  const allFiles = walkFiles(outDir)
  const coreEntries = []
  const vendorEntries = []
  const manifestFiles = []

  for (const f of allFiles) {
    const bucket = classifyOutFile(f.rel)
    if (bucket === 'skip') continue
    const data = fs.readFileSync(f.full)
    const entry = { name: f.rel, data, mode: 0o644 }
    if (bucket === 'vendor') {
      vendorEntries.push(entry)
    } else {
      coreEntries.push(entry)
    }
    manifestFiles.push({
      path: f.rel,
      sha256: sha256Hex(data),
      size: data.length,
      bucket
    })
  }
  manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const coreTar = createTarBuffer(coreEntries)
  const coreTarSha256 = sha256Hex(coreTar)
  const coreGz = zlib.gzipSync(coreTar, { level: 9 })
  const coreGzFile = 'hot-core.tar.gz'
  fs.writeFileSync(path.join(destDir, coreGzFile), coreGz)

  const vendorTar = createTarBuffer(vendorEntries)
  const vendorTarSha256 = sha256Hex(vendorTar)
  const vendorGz = zlib.gzipSync(vendorTar, { level: 9 })
  const vendorGzFile = 'hot-vendor.tar.gz'
  fs.writeFileSync(path.join(destDir, vendorGzFile), vendorGz)

  const patches = []
  if (prevCore && fs.existsSync(prevCore)) {
    let prevCoreTar = fs.readFileSync(prevCore)
    // 支持传入 .tar.gz 或未压缩 .tar
    if (prevCoreTar.length >= 2 && prevCoreTar[0] === 0x1f && prevCoreTar[1] === 0x8b) {
      prevCoreTar = zlib.gunzipSync(prevCoreTar)
    }
    const prevCoreSha256 = sha256Hex(prevCoreTar)
    const fromVer = prevVersion || 'prev'
    const patchBuf = createBinaryPatch(prevCoreTar, coreTar)
    const patchFile = `hot-core-patch-${fromVer}-to-${meta.version}.mirpatch`
    fs.writeFileSync(path.join(destDir, patchFile), patchBuf)
    patches.push({
      fromVersion: fromVer,
      fromCoreSha256: prevCoreSha256,
      file: patchFile,
      size: patchBuf.length,
      sha256: sha256Hex(patchBuf)
    })
  }

  const vendorPatches = []
  if (prevVendor && fs.existsSync(prevVendor)) {
    let prevVendorTar = fs.readFileSync(prevVendor)
    if (prevVendorTar.length >= 2 && prevVendorTar[0] === 0x1f && prevVendorTar[1] === 0x8b) {
      prevVendorTar = zlib.gunzipSync(prevVendorTar)
    }
    const prevVendorSha256 = sha256Hex(prevVendorTar)
    if (prevVendorSha256 !== vendorTarSha256) {
      const fromVer = prevVersion || 'prev'
      const patchBuf = createBinaryPatch(prevVendorTar, vendorTar)
      // 仅当补丁体积明显小于全量 hot-vendor.tar.gz（< 80%）时才输出并写入 manifest
      if (patchBuf.length < vendorGz.length * 0.8) {
        const patchFile = `hot-vendor-patch-${fromVer}-to-${meta.version}.mirpatch`
        fs.writeFileSync(path.join(destDir, patchFile), patchBuf)
        vendorPatches.push({
          fromVersion: fromVer,
          fromVendorSha256: prevVendorSha256,
          file: patchFile,
          size: patchBuf.length,
          sha256: sha256Hex(patchBuf)
        })
      }
    }
  }

  const manifest = {
    formatVersion: 1,
    version: meta.version,
    channel: meta.channel,
    runtimeHash: meta.runtimeHash,
    vendorHash: meta.vendorHash,
    coreTarSha256,
    coreGzFile,
    coreGzSha256: sha256Hex(coreGz),
    coreGzSize: coreGz.length,
    vendorTarSha256,
    vendorGzFile,
    vendorGzSha256: sha256Hex(vendorGz),
    vendorGzSize: vendorGz.length,
    patches,
    vendorPatches,
    files: manifestFiles,
    builtAt: new Date().toISOString()
  }

  const manifestJson = JSON.stringify(manifest, null, 2) + '\n'
  const manifestPath = path.join(destDir, 'hot-manifest.json')
  fs.writeFileSync(manifestPath, manifestJson, 'utf8')

  let signed = false
  const privKey = process.env.MIR_HOT_UPDATE_PRIVATE_KEY
  if (privKey && privKey.trim()) {
    const sig = crypto.sign(null, Buffer.from(manifestJson, 'utf8'), privKey).toString('base64')
    fs.writeFileSync(path.join(destDir, 'hot-manifest.json.sig'), sig + '\n', 'utf8')
    signed = true
  }

  return {
    manifest,
    coreTarSize: coreTar.length,
    coreGzSize: coreGz.length,
    vendorTarSize: vendorTar.length,
    vendorGzSize: vendorGz.length,
    signed,
    destDir
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2))
  const res = buildHotBundle(opts)
  console.log(`[hot-bundle] version=${res.manifest.version} channel=${res.manifest.channel}`)
  console.log(`  core.tar    : ${(res.coreTarSize / 1024).toFixed(1)} KB`)
  console.log(`  core.tar.gz : ${(res.coreGzSize / 1024).toFixed(1)} KB (${res.manifest.coreGzFile})`)
  console.log(`  vendor.tar.gz: ${(res.vendorGzSize / 1024).toFixed(1)} KB (${res.manifest.vendorGzFile})`)
  for (const p of res.manifest.patches) {
    console.log(`  core patch  : ${(p.size / 1024).toFixed(1)} KB (${p.file})`)
  }
  for (const p of res.manifest.vendorPatches || []) {
    console.log(`  vendor patch: ${(p.size / 1024).toFixed(1)} KB (${p.file})`)
  }
  console.log(`  signed      : ${res.signed}`)
  console.log(`  dest        : ${res.destDir}`)
}
