/**
 * ACP Agent Registry：https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
 *
 * 用于「添加 Agent」时列出官方收录、可一键安装的 Agent。网络失败时静默降级
 * 返回上次缓存（或空数组），绝不让 UI 卡住。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AcpRegistryAgent } from '../../shared/acp'

const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const CACHE_TTL_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000

interface RegistryCache {
  fetchedAt: number
  agents: AcpRegistryAgent[]
}

let cache: RegistryCache | null = null
let inflight: Promise<AcpRegistryAgent[]> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function strArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return items.length > 0 ? items : undefined
}

/** 把 authors 的各种形态（字符串数组 / {name} 数组 / 单个字符串）统一成 string[] */
function authors(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value.trim() ? [value] : undefined
  if (!Array.isArray(value)) return undefined
  const names: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) names.push(item)
    else if (isRecord(item)) {
      const name = str(item.name)
      if (name) names.push(name)
    }
  }
  return names.length > 0 ? names : undefined
}

/** 当前平台的 registry 二进制 key，如 darwin-aarch64 / linux-x86_64 */
function platformKeys(): string[] {
  const archMap: Record<string, string> = {
    arm64: 'aarch64',
    x64: 'x86_64',
    ia32: 'x86'
  }
  const arch = archMap[process.arch] ?? process.arch
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  return [`${platform}-${arch}`, `${platform}-${process.arch}`, `${process.platform}-${arch}`]
}

function pickBinary(distribution: Record<string, unknown>): Record<string, unknown> | undefined {
  const binary = distribution.binary
  if (!isRecord(binary)) return undefined
  for (const key of platformKeys()) {
    const entry = binary[key]
    if (isRecord(entry)) return entry
  }
  return undefined
}

interface LaunchConfig {
  command: string
  args?: string[]
  unavailableReason?: string
}

function parseDistribution(raw: unknown): LaunchConfig | undefined {
  if (!isRecord(raw)) return undefined

  const npx = raw.npx
  if (isRecord(npx)) {
    const pkg = str(npx.package)
    if (pkg) {
      const args = ['-y', pkg, ...(strArray(npx.args) ?? [])]
      return { command: 'npx', args }
    }
  }

  const uvx = raw.uvx
  if (isRecord(uvx)) {
    const pkg = str(uvx.package)
    if (pkg) {
      const args = [pkg, ...(strArray(uvx.args) ?? [])]
      return { command: 'uvx', args }
    }
  }

  const binary = pickBinary(raw)
  if (binary) {
    const command = str(binary.cmd)
    if (command) {
      const args = strArray(binary.args)
      return args ? { command, args } : { command }
    }
  }

  return { command: '', unavailableReason: '当前平台没有可用的分发方式' }
}

function parseAgent(raw: unknown): AcpRegistryAgent | null {
  if (!isRecord(raw)) return null
  const id = str(raw.id)
  if (!id) return null

  const name = str(raw.name) ?? id
  const agent: AcpRegistryAgent = { id, name }

  const version = str(raw.version)
  if (version) agent.version = version
  const description = str(raw.description)
  if (description) agent.description = description
  const repository = str(raw.repository)
  if (repository) agent.repository = repository
  const website = str(raw.website)
  if (website) agent.website = website
  const license = str(raw.license)
  if (license) agent.license = license
  const icon = str(raw.icon)
  if (icon) agent.icon = icon
  const authorList = authors(raw.authors)
  if (authorList) agent.authors = authorList

  const launch = parseDistribution(raw.distribution)
  if (launch?.command) {
    agent.command = launch.command
    if (launch.args) agent.args = launch.args
  } else if (launch?.unavailableReason) {
    agent.unavailableReason = launch.unavailableReason
  }

  return agent
}

function parseRegistry(payload: unknown): AcpRegistryAgent[] {
  let list: unknown[] = []
  if (Array.isArray(payload)) list = payload
  else if (isRecord(payload) && Array.isArray(payload.agents)) list = payload.agents

  const agents: AcpRegistryAgent[] = []
  for (const item of list) {
    const agent = parseAgent(item)
    if (agent) agents.push(agent)
  }
  return agents.sort((a, b) => a.name.localeCompare(b.name))
}

async function fetchRegistry(): Promise<AcpRegistryAgent[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  timer.unref?.()

  try {
    const response = await fetch(REGISTRY_URL, {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    })
    if (!response.ok) throw new Error(`registry request failed: ${response.status}`)
    const payload: unknown = await response.json()
    const agents = parseRegistry(payload)
    cache = { fetchedAt: Date.now(), agents }
    return agents
  } finally {
    clearTimeout(timer)
  }
}

function sortRegistry(agents: AcpRegistryAgent[]): AcpRegistryAgent[] {
  const rank = (a: AcpRegistryAgent): number => {
    if (a.installed) return 0
    if (!a.unavailableReason) return 1
    return 2
  }
  return [...agents].sort((a, b) => {
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.name.localeCompare(b.name)
  })
}

function collectSearchPaths(): { binDirs: string[]; nodeModuleDirs: string[] } {
  const home = os.homedir()
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const binSet = new Set(pathEnv.split(sep).filter(Boolean))
  if (process.platform !== 'win32') {
    for (const extra of [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.local/bin'),
      path.join(home, '.npm-global/bin'),
      path.join(home, '.cargo/bin'),
      path.join(home, 'bin')
    ]) {
      binSet.add(extra)
    }
  }
  const nodeModuleDirs = [
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    path.join(home, '.npm-global/lib/node_modules'),
    path.join(home, '.nvm/versions/node')
  ]
  return { binDirs: [...binSet], nodeModuleDirs }
}

function stripPkgVersion(pkg: string): string {
  if (pkg.startsWith('@')) {
    const slash = pkg.indexOf('/')
    if (slash === -1) return pkg
    const at = pkg.indexOf('@', slash)
    return at === -1 ? pkg : pkg.slice(0, at)
  }
  const at = pkg.indexOf('@')
  return at === -1 ? pkg : pkg.slice(0, at)
}

function hasExecutable(name: string, binDirs: string[]): boolean {
  if (!name) return false
  const isWin = process.platform === 'win32'
  const checkFile = (filePath: string): boolean => {
    try {
      fs.accessSync(filePath, isWin ? fs.constants.F_OK : fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    return checkFile(name)
  }
  const exts = isWin ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of binDirs) {
    for (const ext of exts) {
      if (checkFile(path.join(dir, name + ext))) return true
    }
  }
  return false
}

function hasGlobalNpmPackage(pkgName: string, nodeModuleDirs: string[]): boolean {
  if (!pkgName) return false
  for (const base of nodeModuleDirs) {
    if (fs.existsSync(path.join(base, pkgName))) return true
  }
  return false
}

function detectInstalled(agents: AcpRegistryAgent[]): AcpRegistryAgent[] {
  const { binDirs, nodeModuleDirs } = collectSearchPaths()
  const result = agents.map((agent) => {
    if (agent.unavailableReason || !agent.command) {
      return { ...agent, installed: false }
    }
    let installed = false
    if (agent.command !== 'npx' && agent.command !== 'uvx') {
      installed = hasExecutable(agent.command, binDirs)
    } else {
      const rawPkg = (agent.args ?? []).find((arg) => !arg.startsWith('-')) ?? ''
      const pkg = stripPkgVersion(rawPkg)
      const shortName = pkg.includes('/') ? pkg.split('/').pop() ?? '' : pkg
      installed =
        hasExecutable(agent.id, binDirs) ||
        hasExecutable(shortName, binDirs) ||
        (agent.command === 'npx' && hasGlobalNpmPackage(pkg, nodeModuleDirs))
    }
    return { ...agent, installed }
  })
  return sortRegistry(result)
}

/** 带 5 分钟内存缓存；失败时返回旧缓存或空数组，并实时检测本机安装状态 */
export async function getRegistry(): Promise<AcpRegistryAgent[]> {
  const now = Date.now()
  if (cache && now - cache.fetchedAt < CACHE_TTL_MS) return detectInstalled(cache.agents)
  if (inflight) return detectInstalled(await inflight)

  inflight = fetchRegistry().finally(() => {
    inflight = null
  })

  try {
    return detectInstalled(await inflight)
  } catch {
    return detectInstalled(cache?.agents ?? [])
  }
}
