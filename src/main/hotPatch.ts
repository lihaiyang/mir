/**
 * 纯 Node 原生二进制差分与还原算法（零外部二进制依赖）。
 *
 * 编码格式（.mirpatch）：
 *   Header (固定 84 字节):
 *     - magic:       8 bytes  "MIRPAT01"
 *     - flags:       1 byte   压缩方式: 1=brotli, 2=gzip, 3=zstd
 *     - reserved:    3 bytes  0
 *     - baseSize:    4 bytes  uint32 BE
 *     - targetSize:  4 bytes  uint32 BE
 *     - baseSha256:  32 bytes
 *     - targetSha256:32 bytes
 *   Body: 压缩后的指令流
 *     指令格式（varint 编码）：
 *     - op = 0x01 (COPY):   varint(offset), varint(length)
 *     - op = 0x02 (INSERT): varint(length), <length bytes raw payload>
 *     - op = 0x00 (EOF)
 *
 * 算法策略：
 *   1. 对 oldBuf 建立固定块锚点哈希表（blockSize=32, 滚动/切片哈希，对每个 32B 步进建索引，
 *      同时限制单桶最多保留 8 个候选位置以保证 O(N) 构建与查找）。
 *   2. 扫描 newBuf：命中锚点时向前后扩展（前向匹配尽量吃尽重叠字面量，后向精确延长到最长匹配），
 *      挑选最长匹配 >= MIN_MATCH(24) 时输出 COPY 指令，否则累积到 pending literal 缓冲输出 INSERT。
 *   3. 指令流再经 Node 原生 Brotli（优先）或 gzip 压缩，对 JS/CSS/HTML tar 包微改动可压到几十 KB。
 */

import * as crypto from 'node:crypto'
import * as zlib from 'node:zlib'

const MAGIC = Buffer.from('MIRPAT01', 'ascii')
const HEADER_SIZE = 8 + 1 + 3 + 4 + 4 + 32 + 32 // 84 bytes

const COMPRESS_BROTLI = 1
const COMPRESS_GZIP = 2
const COMPRESS_ZSTD = 3

const OP_EOF = 0x00
const OP_COPY = 0x01
const OP_INSERT = 0x02

const ANCHOR_SIZE = 16
const INDEX_STEP = 16
const MIN_MATCH = 24
const MAX_BUCKET_ENTRIES = 8
const HASH_BITS = 18
const HASH_MASK = (1 << HASH_BITS) - 1

function sha256Buf(buf: Buffer): Buffer {
  return crypto.createHash('sha256').update(buf).digest()
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function hash16(buf: Buffer, pos: number): number {
  // FNV-1a style 32-bit mixing over 16 bytes (4 x uint32)
  let h = 2166136261
  h = Math.imul(h ^ buf.readUInt32LE(pos), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 4), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 8), 16777619)
  h = Math.imul(h ^ buf.readUInt32LE(pos + 12), 16777619)
  return (h >>> (32 - HASH_BITS)) & HASH_MASK
}

function encodeVarint(n: number, out: number[]): void {
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

function decodeVarint(buf: Buffer, state: { offset: number }): number {
  let result = 0
  let shift = 0
  while (state.offset < buf.length) {
    const b = buf[state.offset++]
    result |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) return result >>> 0
    shift += 7
    if (shift > 35) throw new Error('Invalid varint in patch stream')
  }
  throw new Error('Unexpected EOF while reading varint')
}

function compressStream(raw: Buffer): { codec: number; data: Buffer } {
  if (typeof zlib.brotliCompressSync === 'function') {
    const data = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_GENERIC
      }
    })
    return { codec: COMPRESS_BROTLI, data }
  }
  return { codec: COMPRESS_GZIP, data: zlib.gzipSync(raw, { level: 9 }) }
}

function decompressStream(codec: number, data: Buffer): Buffer {
  if (codec === COMPRESS_BROTLI) {
    return zlib.brotliDecompressSync(data)
  }
  if (codec === COMPRESS_GZIP) {
    return zlib.gunzipSync(data)
  }
  if (codec === COMPRESS_ZSTD && typeof (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync === 'function') {
    return (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(data)
  }
  throw new Error(`Unsupported patch compression codec: ${codec}`)
}

/**
 * 计算 oldBuf -> newBuf 的二进制差分补丁。
 */
export function createBinaryPatch(oldBuf: Buffer, newBuf: Buffer): Buffer {
  const oldLen = oldBuf.length
  const newLen = newBuf.length

  // 构建 oldBuf 锚点索引：table[hash] -> Int32Array / number[] 偏移表
  // 使用平铺链式表 (head + next) 零 GC 压力、极低内存、O(oldLen / INDEX_STEP)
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

  const opsChunks: Buffer[] = []
  const metaBuf: number[] = []

  const flushMeta = (): void => {
    if (metaBuf.length > 0) {
      opsChunks.push(Buffer.from(metaBuf))
      metaBuf.length = 0
    }
  }

  let literalStart = 0
  let pos = 0

  const emitInsert = (start: number, end: number): void => {
    if (end <= start) return
    metaBuf.push(OP_INSERT)
    encodeVarint(end - start, metaBuf)
    flushMeta()
    opsChunks.push(newBuf.subarray(start, end))
  }

  const emitCopy = (oldOffset: number, length: number): void => {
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

      // 快速验证 16 字节锚点
      if (
        oldBuf.readUInt32LE(candOld) !== newBuf.readUInt32LE(pos) ||
        oldBuf.readUInt32LE(candOld + 4) !== newBuf.readUInt32LE(pos + 4) ||
        oldBuf.readUInt32LE(candOld + 8) !== newBuf.readUInt32LE(pos + 8) ||
        oldBuf.readUInt32LE(candOld + 12) !== newBuf.readUInt32LE(pos + 12)
      ) {
        continue
      }

      // 向前扩展（不超过 literalStart）
      let back = 0
      const maxBack = Math.min(candOld, pos - literalStart)
      while (back < maxBack && oldBuf[candOld - 1 - back] === newBuf[pos - 1 - back]) {
        back++
      }

      // 向后扩展
      let fwd = ANCHOR_SIZE
      const maxFwd = Math.min(oldLen - candOld, newLen - pos)
      while (fwd + 8 <= maxFwd && oldBuf.readBigUInt64LE(candOld + fwd) === newBuf.readBigUInt64LE(pos + fwd)) {
        fwd += 8
      }
      while (fwd < maxFwd && oldBuf[candOld + fwd] === newBuf[pos + fwd]) {
        fwd++
      }

      const totalLen = back + fwd
      if (totalLen > bestLen) {
        bestLen = totalLen
        bestOldPos = candOld - back
        bestNewStart = pos - back
        // 已经匹配很长（>= 4KB）时无需继续扫同桶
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
  const { codec, data: compressed } = compressStream(rawStream)

  const header = Buffer.alloc(HEADER_SIZE)
  MAGIC.copy(header, 0)
  header.writeUInt8(codec, 8)
  header.writeUInt32BE(oldLen, 12)
  header.writeUInt32BE(newLen, 16)
  sha256Buf(oldBuf).copy(header, 20)
  sha256Buf(newBuf).copy(header, 52)

  return Buffer.concat([header, compressed])
}

export interface PatchHeaderInfo {
  codec: number
  baseSize: number
  targetSize: number
  baseSha256: string
  targetSha256: string
}

export function inspectBinaryPatch(patchBuf: Buffer): PatchHeaderInfo {
  if (patchBuf.length < HEADER_SIZE) {
    throw new Error(`Patch buffer too small: ${patchBuf.length} bytes`)
  }
  if (!patchBuf.subarray(0, 8).equals(MAGIC)) {
    throw new Error('Invalid patch magic header')
  }
  return {
    codec: patchBuf.readUInt8(8),
    baseSize: patchBuf.readUInt32BE(12),
    targetSize: patchBuf.readUInt32BE(16),
    baseSha256: patchBuf.subarray(20, 52).toString('hex'),
    targetSha256: patchBuf.subarray(52, 84).toString('hex')
  }
}

/**
 * 将 .mirpatch 应用到 oldBuf，还原出目标 Buffer 并严格校验 base/target SHA256。
 */
export function applyBinaryPatch(oldBuf: Buffer, patchBuf: Buffer): Buffer {
  const info = inspectBinaryPatch(patchBuf)

  if (oldBuf.length !== info.baseSize) {
    throw new Error(`Base size mismatch: expected ${info.baseSize}, got ${oldBuf.length}`)
  }
  const actualBaseSha = sha256Hex(oldBuf)
  if (actualBaseSha !== info.baseSha256) {
    throw new Error(`Base SHA256 mismatch: expected ${info.baseSha256}, got ${actualBaseSha}`)
  }

  const rawStream = decompressStream(info.codec, patchBuf.subarray(HEADER_SIZE))
  const out = Buffer.allocUnsafe(info.targetSize)
  const state = { offset: 0 }
  let writePos = 0

  while (state.offset < rawStream.length) {
    const op = rawStream[state.offset++]
    if (op === OP_EOF) break
    if (op === OP_COPY) {
      const oldOffset = decodeVarint(rawStream, state)
      const length = decodeVarint(rawStream, state)
      if (oldOffset + length > oldBuf.length) {
        throw new Error(`COPY out of bounds on base buffer: offset=${oldOffset}, len=${length}`)
      }
      if (writePos + length > info.targetSize) {
        throw new Error(`COPY overflow target buffer: writePos=${writePos}, len=${length}`)
      }
      oldBuf.copy(out, writePos, oldOffset, oldOffset + length)
      writePos += length
    } else if (op === OP_INSERT) {
      const length = decodeVarint(rawStream, state)
      if (state.offset + length > rawStream.length) {
        throw new Error(`INSERT out of bounds on patch stream: len=${length}`)
      }
      if (writePos + length > info.targetSize) {
        throw new Error(`INSERT overflow target buffer: writePos=${writePos}, len=${length}`)
      }
      rawStream.copy(out, writePos, state.offset, state.offset + length)
      state.offset += length
      writePos += length
    } else {
      throw new Error(`Unknown patch opcode: 0x${op.toString(16)}`)
    }
  }

  if (writePos !== info.targetSize) {
    throw new Error(`Reconstructed size mismatch: expected ${info.targetSize}, got ${writePos}`)
  }

  const actualTargetSha = sha256Hex(out)
  if (actualTargetSha !== info.targetSha256) {
    throw new Error(`Target SHA256 mismatch: expected ${info.targetSha256}, got ${actualTargetSha}`)
  }

  return out
}
