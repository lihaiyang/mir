/**
 * 纯 Node USTAR Tar 打包与安全解包（零外部 tar 命令依赖）。
 *
 * 特点：
 * - 确定性打包：文件按 POSIX 路径字典序排列，mtime 固定为 0，uid/gid 固定为 0，
 *   确保未改动的文件在前后两次构建中产生字节级一致的 tar 切片，最大化差分补丁压缩率。
 * - 支持 USTAR prefix（最长 155 + 100 = 255 字符路径）。
 * - 安全解包：严格校验路径穿越（拒绝 `..` 与绝对路径），仅提取普通文件与目录。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface TarEntryInput {
  /** POSIX 相对路径，例如 main/index.js */
  name: string
  data: Buffer
  mode?: number
}

export interface TarExtractedEntry {
  name: string
  data: Buffer
  mode: number
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, '0')
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const raw = buf
    .subarray(offset, offset + length)
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim()
  if (!raw) return 0
  return parseInt(raw, 8) || 0
}

function readString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8')
}

function splitUstarPath(posixPath: string): { name: string; prefix: string } {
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
  throw new Error(`Tar entry path exceeds USTAR limit (255 bytes): ${posixPath}`)
}

/**
 * 将内存中的文件列表确定性地打包为标准 USTAR tar Buffer。
 */
export function createTarBuffer(entries: TarEntryInput[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const chunks: Buffer[] = []

  for (const entry of sorted) {
    const cleanName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanName || cleanName.includes('..')) {
      throw new Error(`Invalid tar entry name: ${entry.name}`)
    }
    const { name, prefix } = splitUstarPath(cleanName)
    const header = Buffer.alloc(512, 0)

    header.write(name, 0, 100, 'utf8')
    writeOctal(header, 100, 8, entry.mode ?? 0o644)
    writeOctal(header, 108, 8, 0) // uid
    writeOctal(header, 116, 8, 0) // gid
    writeOctal(header, 124, 12, entry.data.length)
    writeOctal(header, 136, 12, 0) // deterministic mtime = 0
    header.fill(0x20, 148, 156) // checksum placeholder (spaces)
    header[156] = 0x30 // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    if (prefix) {
      header.write(prefix, 345, 155, 'utf8')
    }

    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    const chk = sum.toString(8).padStart(6, '0')
    header.write(chk, 148, 6, 'ascii')
    header[154] = 0
    header[155] = 0x20

    chunks.push(header)
    if (entry.data.length > 0) {
      chunks.push(entry.data)
      const rem = entry.data.length % 512
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }

  // Two 512-byte zero blocks mark EOF
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

/**
 * 解析 USTAR tar Buffer 为内存条目列表。
 */
export function parseTarBuffer(tarBuf: Buffer): TarExtractedEntry[] {
  const entries: TarExtractedEntry[] = []
  let offset = 0

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    offset += 512

    // All-zero block signals end of archive
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    // Verify header checksum
    const expectedSum = readOctal(header, 148, 8)
    let actualSum = 0
    for (let i = 0; i < 512; i++) {
      actualSum += i >= 148 && i < 156 ? 0x20 : header[i]
    }
    if (expectedSum !== actualSum) {
      throw new Error(`Invalid tar header checksum at offset ${offset - 512}`)
    }

    const namePart = readString(header, 0, 100)
    const prefixPart = readString(header, 345, 155)
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart
    const mode = readOctal(header, 100, 8) || 0o644
    const size = readOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156] || 0x30)

    if (offset + size > tarBuf.length) {
      throw new Error(`Truncated tar entry: ${fullName}`)
    }

    const data = Buffer.from(tarBuf.subarray(offset, offset + size))
    const padded = Math.ceil(size / 512) * 512
    offset += padded

    if (typeFlag === '0' || typeFlag === '\0') {
      entries.push({ name: fullName, data, mode })
    }
  }

  return entries
}

/**
 * 安全解包 tar Buffer 到目标目录（阻止任何路径穿越）。
 */
export function extractTarToDir(tarBuf: Buffer, destDir: string): TarExtractedEntry[] {
  const resolvedDest = path.resolve(destDir)
  fs.mkdirSync(resolvedDest, { recursive: true })
  const entries = parseTarBuffer(tarBuf)

  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalized || normalized.split('/').includes('..')) {
      throw new Error(`Unsafe tar entry path rejected: ${entry.name}`)
    }
    const targetPath = path.resolve(resolvedDest, normalized)
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Tar path traversal rejected: ${entry.name}`)
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, entry.data)
    if (process.platform !== 'win32' && (entry.mode & 0o111)) {
      try {
        fs.chmodSync(targetPath, entry.mode & 0o777)
      } catch {
        // ignore chmod failures on restricted fs
      }
    }
  }

  return entries
}
