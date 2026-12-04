/**
 * cloudflared 二进制查找与一键自动安装器。
 *
 * 查找优先级：
 * 1. 环境变量 MIR_CLOUDFLARED_PATH
 * 2. Mir 托管目录 ~/.mir/bin/cloudflared(.exe)
 * 3. 系统常见目录及 PATH
 *
 * 若本机未安装，可自动从 Cloudflare 官方 GitHub Releases 下载对应平台与架构的二进制至 ~/.mir/bin/，
 * 无需用户手动安装 Homebrew 或配置环境变量。
 */
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createWriteStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type CloudflaredSource = 'system' | 'mir' | 'none'

export interface ResolvedCloudflared {
  path: string
  source: 'system' | 'mir'
}

interface DownloadTarget {
  asset: string
  isTgz: boolean
  label: string
}

function getBinName(): string {
  return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
}

export function getManagedCloudflaredDir(): string {
  return path.join(os.homedir(), '.mir', 'bin')
}

export function getManagedCloudflaredPath(): string {
  return path.join(getManagedCloudflaredDir(), getBinName())
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath)
    return st.isFile() && st.size > 1024 * 1024
  } catch {
    return false
  }
}

export function resolveCloudflaredBin(): ResolvedCloudflared | null {
  const envPath = process.env.MIR_CLOUDFLARED_PATH?.trim()
  if (envPath && existsSync(envPath)) {
    return { path: envPath, source: 'system' }
  }

  const managed = getManagedCloudflaredPath()
  if (isExecutableFile(managed)) {
    return { path: managed, source: 'mir' }
  }

  const binName = getBinName()
  const fixedCandidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'cloudflared', binName),
          path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'cloudflared', binName)
        ]
      : [
          '/opt/homebrew/bin/cloudflared',
          '/usr/local/bin/cloudflared',
          '/usr/bin/cloudflared',
          '/snap/bin/cloudflared'
        ]

  for (const p of fixedCandidates) {
    if (existsSync(p)) {
      return { path: p, source: 'system' }
    }
  }

  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep).filter(Boolean)) {
    const full = path.join(dir, binName)
    if (existsSync(full)) {
      return { path: full, source: 'system' }
    }
  }

  return null
}

function resolveDownloadTarget(): DownloadTarget {
  const { platform, arch } = process
  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return { asset: 'cloudflared-darwin-arm64.tgz', isTgz: true, label: 'macOS Apple Silicon' }
    }
    if (arch === 'x64') {
      return { asset: 'cloudflared-darwin-amd64.tgz', isTgz: true, label: 'macOS Intel' }
    }
  }
  if (platform === 'linux') {
    if (arch === 'arm64') {
      return { asset: 'cloudflared-linux-arm64', isTgz: false, label: 'Linux arm64' }
    }
    if (arch === 'x64') {
      return { asset: 'cloudflared-linux-amd64', isTgz: false, label: 'Linux x64' }
    }
  }
  if (platform === 'win32' && arch === 'x64') {
    return { asset: 'cloudflared-windows-amd64.exe', isTgz: false, label: 'Windows x64' }
  }
  throw new Error(`当前平台暂不支持自动安装 cloudflared（${platform}/${arch}），请手动安装后重试`)
}

let activeInstallPromise: Promise<string> | null = null

export async function installCloudflared(
  onProgress?: (message: string) => void
): Promise<string> {
  if (activeInstallPromise) {
    return activeInstallPromise
  }

  activeInstallPromise = doInstallCloudflared(onProgress).finally(() => {
    activeInstallPromise = null
  })
  return activeInstallPromise
}

async function doInstallCloudflared(onProgress?: (message: string) => void): Promise<string> {
  const target = resolveDownloadTarget()
  const managedDir = getManagedCloudflaredDir()
  const destPath = getManagedCloudflaredPath()
  mkdirSync(managedDir, { recursive: true })

  const tmpDir = path.join(managedDir, `.tmp-${Date.now()}`)
  mkdirSync(tmpDir, { recursive: true })

  try {
    const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${target.asset}`
    onProgress?.(`正在连接 GitHub 下载 ${target.label} 版 cloudflared…`)

    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000)
    })
    if (!response.ok || !response.body) {
      throw new Error(`下载失败（HTTP ${response.status}）`)
    }

    const totalBytes = Number(response.headers.get('content-length') || 0)
    const downloadFile = path.join(tmpDir, target.asset)
    let downloadedBytes = 0
    let lastPercent = -1

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      downloadedBytes += value.byteLength
      if (totalBytes > 0) {
        const pct = Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100))
        if (pct !== lastPercent && (pct % 5 === 0 || pct >= 95)) {
          lastPercent = pct
          onProgress?.(`正在下载 cloudflared (${target.label})… ${pct}%`)
        }
      } else {
        const mb = (downloadedBytes / (1024 * 1024)).toFixed(1)
        onProgress?.(`正在下载 cloudflared (${target.label})… ${mb} MB`)
      }
    }

    const buffer = Buffer.concat(chunks)
    if (buffer.byteLength < 1024 * 1024) {
      throw new Error('下载文件异常（体积过小），请检查网络连接')
    }

    if (target.isTgz) {
      writeFileSync(downloadFile, buffer)
      onProgress?.('正在解压 cloudflared…')
      await execFileAsync('tar', ['-xzf', downloadFile, '-C', tmpDir])
      const extractedBin = path.join(tmpDir, getBinName())
      if (!isExecutableFile(extractedBin)) {
        throw new Error('解压完成但未找到 cloudflared 可执行文件')
      }
      copyFileSync(extractedBin, destPath)
    } else {
      const stream = Readable.from(buffer)
      await pipeline(stream, createWriteStream(destPath))
    }

    if (process.platform !== 'win32') {
      chmodSync(destPath, 0o755)
    }
    if (process.platform === 'darwin') {
      await execFileAsync('xattr', ['-d', 'com.apple.quarantine', destPath]).catch(() => {})
    }

    onProgress?.('cloudflared 安装完成')
    return destPath
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
