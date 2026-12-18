/**
 * 旧锚点项目的绑定迁移（主进程启动时跑一次，幂等）。
 *
 * 背景：更早的版本登记远程项目时只在本地锚点目录里写一份连接说明（`.mir/rules.md`），
 * 项目记录里**没有** `remote` 字段 —— 于是这些项目在只认 `project.remote` 的链路里
 * （文件树 / 终端 / Agent）被静默降级成本地空目录。这里按**目录自描述**把 `remote`
 * 补回来，用户不需要重新登记任何项目。
 *
 * 判定顺序（与运行时兜底 `findRemoteBindingByAnchor` **共用同一套函数**，杜绝漂移）：
 *   1. 结构闸：锚点目录（去掉 `.DS_Store` 后）为空或只有 `.mir`；
 *   2. 描述文件优先：`.mir/remote.json` → `parseAnchorDescriptor`；
 *      不可用时回落 `.mir/rules.md` → `parseAnchorRulesBinding`（中性标签）；
 *   3. `normalizeRemoteBinding({ ...fields, anchorPath })` 派生 `poolKey` / `alias`；
 *   4. `~/.ssh/config` 按 HostName/Port/User 回填 `IdentityFile`（取不到留空走 ssh-agent）。
 *
 * 本模块**不 import electron / electron-store**（便于自测直接 import），
 * 项目存储由调用方以 {@link AnchorProjectsStore} 注入。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { normalizeRemoteBinding, type RemoteProjectBinding } from '../../shared/remoteProject'
import {
  REMOTE_ANCHOR_DESCRIPTOR_REL,
  REMOTE_ANCHOR_RULES_REL,
  isAnchorOnlyDir,
  parseAnchorDescriptor,
  parseAnchorRulesBinding,
  type AnchorBindingFields
} from '../../shared/remoteAnchor'

/** 项目列表的最小存储接口（生产实现是 electron-store 的 `projects` 键）。 */
export interface AnchorProjectsStore {
  read(): unknown
  write(projects: unknown[]): void
}

export interface AnchorMigrationResult {
  /** 本次成功补回 `remote` 的项目路径（已归一化） */
  migrated: string[]
  /** 看着像候选但没能迁移的项目路径（结构闸不过 / 解析不出 / 同 poolKey 冲突） */
  skipped: string[]
}

/** 把 `~/x` 展开成绝对路径（`~/.ssh/config` 里的 IdentityFile 常这么写）。 */
function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

interface SshStanza {
  hostNames: string[]
  hostName?: string
  port?: number
  user?: string
  identityFile?: string
}

/**
 * 从 `~/.ssh/config` 里按 `HostName / Port / User` 找匹配段的 `IdentityFile`。
 *
 * 只做「按行读指令」的朴素解析（不实现 OpenSSH 的通配/匹配求值）：
 * 拿不到就返回 `undefined`，由连接池回落到 ssh-agent（`sshPool` 已有该退路）。
 */
export function readSshIdentityFile(
  host: string,
  port: number,
  user: string,
  home: string = homedir()
): string | undefined {
  let text = ''
  try {
    text = readFileSync(join(home, '.ssh', 'config'), 'utf8')
  } catch {
    return undefined
  }
  const stanzas: SshStanza[] = []
  let current: SshStanza | null = null
  const flush = (): void => {
    if (current && current.hostNames.length) stanzas.push(current)
    current = null
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(trimmed)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim().replace(/^"(.*)"$/, '$1')
    if (key === 'host') {
      flush()
      current = { hostNames: value.split(/\s+/).filter(Boolean) }
      continue
    }
    // `Match` 块不是普通 Host 段：结束当前段，且不把块内指令算进任何 Host。
    if (key === 'match') {
      flush()
      continue
    }
    if (!current) continue
    if (key === 'hostname') current.hostName = value
    else if (key === 'port') current.port = Number(value)
    else if (key === 'user') current.user = value
    else if (key === 'identityfile') current.identityFile = value
  }
  flush()

  const targetPort = Number(port) || 22
  for (const stanza of stanzas) {
    if (stanza.hostName !== host) continue
    if ((stanza.port ?? 22) !== targetPort) continue
    if (stanza.user !== user) continue
    if (!stanza.identityFile) continue
    return expandHome(stanza.identityFile, home)
  }
  return undefined
}

/**
 * 读锚点目录里的自描述字段：`.mir/remote.json` 优先，不可用时回落 `.mir/rules.md`。
 * 两者都不成立返回 `null`。
 */
export function readAnchorFields(anchorPath: string): AnchorBindingFields | null {
  const dir = String(anchorPath ?? '')
  if (!dir) return null
  try {
    const parsed = parseAnchorDescriptor(readFileSync(join(dir, REMOTE_ANCHOR_DESCRIPTOR_REL), 'utf8'))
    if (parsed) return parsed
  } catch {
    /* 描述文件不存在：回落 rules.md */
  }
  try {
    return parseAnchorRulesBinding(readFileSync(join(dir, REMOTE_ANCHOR_RULES_REL), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 按锚点目录自描述**现算**一份远程绑定（迁移与运行时兜底共用）。
 *
 * 四步全过才算成立：结构闸 → 自描述字段 → `normalizeRemoteBinding` 派生 → `keyPath` 回填。
 * 任何一步不成立返回 `undefined`（调用方据此按本地项目处理，绝不瞎猜）。
 *
 * 跳板机链（`hops`）随 `...fields` 一并透传进 `normalizeRemoteBinding`：
 * `.mir/remote.json` 里写了 hops 的锚点能直接恢复多跳绑定（写盘时 `version: 2`）。
 */
export function resolveAnchorBinding(
  anchorPath: string,
  home: string = homedir()
): RemoteProjectBinding | undefined {
  const dir = String(anchorPath ?? '')
  if (!dir) return undefined
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return undefined
  }
  if (!isAnchorOnlyDir(entries)) return undefined
  const fields = readAnchorFields(dir)
  if (!fields) return undefined
  let binding: RemoteProjectBinding
  try {
    binding = normalizeRemoteBinding({ ...fields, anchorPath: dir })
  } catch {
    return undefined
  }
  if (!binding.keyPath) {
    const keyPath = readSshIdentityFile(binding.host, binding.port, binding.user, home)
    if (keyPath) binding = { ...binding, keyPath }
  }
  return binding
}

/**
 * 按锚点目录反查绑定（`remote` 优先，缺失时按**目录自描述**现算）。
 *
 * 纯函数式：入参就是 store 里的 `projects` 数组，**不改写任何东西**。
 * 匹配用**路径归一后的全等**（不是前缀），避免嵌套锚点目录互相误命中。
 */
export function findAnchorBindingInProjects(
  projects: unknown,
  anchorPath: string,
  home: string = homedir()
): RemoteProjectBinding | undefined {
  if (!anchorPath) return undefined
  if (!Array.isArray(projects)) return undefined
  const target = resolve(anchorPath)
  for (const item of projects) {
    if (!item || typeof item !== 'object') continue
    const project = item as { path?: unknown; remote?: unknown }
    const projectPath = typeof project.path === 'string' ? project.path : ''
    if (!projectPath) continue
    if (resolve(projectPath) !== target) continue
    if (project.remote && typeof project.remote === 'object') {
      try {
        return normalizeRemoteBinding(project.remote)
      } catch {
        return undefined
      }
    }
    // 运行时兜底：迁移没跑到（或项目列表被外部改过）时，按锚点目录自描述现算。
    return resolveAnchorBinding(projectPath, home)
  }
  return undefined
}

/**
 * 渲染层兜底解析（`remote:resolve-anchor` 的实现内核，纯函数便于自测）。
 *
 * 先按项目列表反查（已有 `remote` 优先，与迁移同口径）；项目还没落盘时直接按锚点目录
 * 自描述现算。都拿不到返回 `null` —— 调用方按本地项目处理（保持现状）。
 */
export function resolveAnchorBindingOrNull(
  projects: unknown,
  anchorPath: string,
  home: string = homedir()
): RemoteProjectBinding | null {
  const target = String(anchorPath ?? '').trim()
  if (!target) return null
  return findAnchorBindingInProjects(projects, target, home) ?? resolveAnchorBinding(target, home) ?? null
}

/**
 * 把 `projects` 里「旧锚点项目」的 `remote` 字段补回来（一次性写回，幂等）。
 *
 * 幂等性：已有 `remote` 的项目直接跳过（不算 skipped）；第二次跑必然 `migrated: []`。
 * 同 `poolKey` 去重：已存在另一条同 `poolKey` 的远程项目时跳过并记入 `skipped`
 * （口径与渲染层 `addRemoteProject` 的复用判定一致）。
 */
export function migrateAnchorProjects(
  home: string = homedir(),
  store?: AnchorProjectsStore
): AnchorMigrationResult {
  const migrated: string[] = []
  const skipped: string[] = []
  if (!store) throw new Error('migrateAnchorProjects 需要传入项目存储适配器')

  let raw: unknown
  try {
    raw = store.read()
  } catch {
    return { migrated, skipped }
  }
  if (!Array.isArray(raw)) return { migrated, skipped }

  const projects: Record<string, unknown>[] = []
  const existingKeys = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const project = { ...(item as Record<string, unknown>) }
    projects.push(project)
    const remote = project.remote
    if (!remote || typeof remote !== 'object') continue
    try {
      existingKeys.add(normalizeRemoteBinding(remote).poolKey)
    } catch {
      /* 结构不完整的既有绑定：不参与去重，也不影响迁移 */
    }
  }

  let changed = false
  for (const project of projects) {
    // 幂等：已经有远程绑定的项目不动。
    if (project.remote && typeof project.remote === 'object') continue
    // 虚拟项目（工作区）不是锚点候选。
    if (project.virtual === true) continue
    const projectPath = typeof project.path === 'string' ? project.path : ''
    if (!projectPath) continue
    const binding = resolveAnchorBinding(projectPath, home)
    if (!binding) {
      skipped.push(projectPath)
      continue
    }
    if (existingKeys.has(binding.poolKey)) {
      skipped.push(projectPath)
      continue
    }
    existingKeys.add(binding.poolKey)
    project.remote = binding
    migrated.push(projectPath)
    changed = true
  }

  if (changed) {
    try {
      store.write(projects)
    } catch {
      // 写回失败：本轮迁移不生效，但不阻断启动（下次启动会再试）。
      return { migrated: [], skipped: [...skipped, ...migrated] }
    }
  }
  return { migrated, skipped }
}
