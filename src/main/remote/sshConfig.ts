/**
 * `~/.ssh/config` 的 Host stanza 维护。
 *
 * 目标：连接成功后给用户自己的 `~/.ssh/config` 里写一段 `Host <alias>`，这样本地
 * `ssh <alias>` 也能直接排障。安全要求：
 *   - **只重写自己拥有的那一段**（`Host <alias>` 且该段只有这一个 host 词），
 *     其余字节（含注释、Match/exec 块、别的 Host 段）**原样保留**，绝不解析求值；
 *   - 临时文件 + 原子 rename + `chmod 0600`，写坏风险归零；
 *   - 串行 tail 队列（按配置文件路径排队），并发连接不会互相覆盖；
 *   - 所有入参严格白名单校验，杜绝换行注入。
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { HOP_MAX, type RemoteJumpHop } from '../../shared/remoteProject'

export interface SshConfigConnection {
  alias: string
  host: string
  port: number
  user: string
  /**
   * 跳板机链（外层 → 内层）。非空时在 stanza 里追加一行 `ProxyJump a,b`，
   * 这样本地 `ssh <alias>` 也能直接排障；**无 hops 时 stanza 与本文件旧行为逐字节一致**。
   */
  hops?: RemoteJumpHop[]
}

const SAFE_NAME = /^[a-zA-Z0-9_.-]+$/
const SAFE_HOST = /^[a-zA-Z0-9_.:-]+$/

/** 逐字符扫描 Host/Match 参数，支持引号与转义（与 OpenSSH 的切词一致）。 */
function hostWords(value: string): string[] {
  const words: string[] = []
  let word = ''
  let quoted: string | null = null
  let escaped = false
  for (const char of value) {
    if (escaped) {
      word += char
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (quoted) {
      if (char === quoted) quoted = null
      else word += char
      continue
    }
    if (char === '"' || char === "'") {
      quoted = char
      continue
    }
    if (char === '#') break
    if (/\s/.test(char)) {
      if (word) words.push(word)
      word = ''
    } else {
      word += char
    }
  }
  if (quoted || escaped) return []
  if (word) words.push(word)
  return words
}

function assertConnection(connection: SshConfigConnection): void {
  for (const [key, value] of Object.entries({ alias: connection.alias, user: connection.user })) {
    if (typeof value !== 'string' || !SAFE_NAME.test(value) || value.startsWith('-')) {
      throw new Error('非法 SSH ' + key)
    }
  }
  if (typeof connection.host !== 'string' || !SAFE_HOST.test(connection.host) || connection.host.startsWith('-')) {
    throw new Error('非法 SSH HostName')
  }
  const port = Number(connection.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('非法 SSH 端口')
  if (connection.hops !== undefined) {
    if (!Array.isArray(connection.hops) || connection.hops.length > HOP_MAX) {
      throw new Error('非法 ProxyJump 跳数')
    }
    for (const hop of connection.hops) {
      // 白名单校验：禁空白/换行/`-` 开头（防换行注入与 ssh 选项注入）。
      if (typeof hop?.host !== 'string' || !SAFE_HOST.test(hop.host) || hop.host.startsWith('-')) {
        throw new Error('非法 ProxyJump 主机')
      }
      const hopPort = hop.port === undefined ? 22 : Number(hop.port)
      if (!Number.isInteger(hopPort) || hopPort < 1 || hopPort > 65535) {
        throw new Error('非法 ProxyJump 端口')
      }
      if (
        hop.user !== undefined &&
        (typeof hop.user !== 'string' || !SAFE_NAME.test(hop.user) || hop.user.startsWith('-'))
      ) {
        throw new Error('非法 ProxyJump 用户')
      }
    }
  }
}

/** 一跳的 `ProxyJump` 写法：`[user@]host[:port]`（逗号分隔成链）。 */
function proxyJumpText(hop: RemoteJumpHop): string {
  const user = hop.user ? hop.user + '@' : ''
  return user + hop.host + ':' + (hop.port ?? 22)
}

/**
 * 把 `original` 里属于 `connection.alias` 的 Host 段替换成最新的配置。
 * 其它内容逐字节保留（EOL 风格也跟随原文）。
 */
export function updateSSHConfigText(
  original: string,
  connection: SshConfigConnection,
  keyPath: string
): string {
  assertConnection(connection)
  if (typeof keyPath !== 'string' || /[\0\r\n]/.test(keyPath)) throw new Error('非法 SSH 密钥路径')

  const lines = original.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? []
  const section = (line: string) =>
    /^[ \t]*(Host|Match)(?:[ \t]*=[ \t]*|[ \t]+)([^\r\n]*)/i.exec(line)
  let skip = false
  let preserved = ''
  for (const line of lines) {
    const match = section(line)
    if (match) {
      const words = hostWords(match[2])
      // 只有「Host 段且只列了我们自己的别名」才算自己拥有；多别名/通配段绝不碰。
      skip = match[1].toLowerCase() === 'host' && words.length === 1 && words[0] === connection.alias
    }
    if (!skip || /^[ \t]*(?:#|[\r\n]|$)/.test(line)) preserved += line
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const directives = [
    'Host ' + connection.alias,
    '  HostName ' + connection.host,
    '  Port ' + Number(connection.port),
    '  User ' + connection.user
  ]
  // 跳板机链：仅当 hops 非空时才写 ProxyJump（无 hops 时字节与旧行为完全一致）。
  if (connection.hops && connection.hops.length) {
    directives.push('  ProxyJump ' + connection.hops.map(proxyJumpText).join(','))
  }
  // 没有私钥路径时**不写** IdentityFile / IdentitiesOnly：留空才能让 ssh 走 agent
  // 或 ~/.ssh/config 里用户自己的默认身份；写死一个不存在的密钥路径会让本地 `ssh <alias>`
  // 直接认证失败。
  if (keyPath) {
    directives.push(
      '  IdentityFile "' + keyPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"',
      '  IdentitiesOnly yes'
    )
  }
  directives.push('  ForwardAgent yes')
  const stanza = directives.join(eol) + eol
  const firstSection = /^[ \t]*(?:Host|Match)(?:[ \t]*=|[ \t]+)/im.exec(preserved)
  const split = firstSection?.index ?? preserved.length
  let before = preserved.slice(0, split)
  const after = preserved.slice(split)
  if (before && !/[\r\n]$/.test(before)) before += eol
  return before + stanza + after
}

/** 删除 `alias` 对应的 Host 段（卸载/断开时可选用）。 */
export function removeSSHConfigStanza(original: string, alias: string): string {
  if (typeof alias !== 'string' || !SAFE_HOST.test(alias)) throw new Error('非法 SSH 别名')
  const lines = original.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? []
  const section = (line: string) =>
    /^[ \t]*(Host|Match)(?:[ \t]*=[ \t]*|[ \t]+)([^\r\n]*)/i.exec(line)
  let skip = false
  let output = ''
  for (const line of lines) {
    const match = section(line)
    if (match) {
      const words = hostWords(match[2])
      skip = match[1].toLowerCase() === 'host' && words.length === 1 && words[0] === alias
    }
    if (!skip) output += line
  }
  return output
}

const configTails = new Map<string, Promise<unknown>>()

/** 按配置文件路径串行化：并发写同一份 ~/.ssh/config 不会互相覆盖。 */
function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = configTails.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(work)
  configTails.set(key, next)
  return next.finally(() => {
    if (configTails.get(key) === next) configTails.delete(key)
  })
}

async function writeSSHConfig(
  connection: SshConfigConnection,
  keyPath: string,
  home: string,
  render: (original: string, connection: SshConfigConnection, keyPath: string) => string
): Promise<string> {
  const directory = join(home, '.ssh')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const configPath = join(directory, 'config')
  let original = ''
  try {
    original = await readFile(configPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const next = render(original, connection, keyPath)
  const temp = join(directory, '.config-mir-remote-' + randomUUID())
  // 两条路径必须是 ~/.ssh 的直接兄弟节点：用户原配置在完整替换写成功前不受影响。
  if (resolve(temp, '..') !== resolve(directory) || resolve(configPath, '..') !== resolve(directory)) {
    throw new Error('非法 SSH 配置路径')
  }
  await writeFile(temp, next, { mode: 0o600, flag: 'wx' })
  await rename(temp, configPath)
  await chmod(configPath, 0o600)
  return configPath
}

/** 写入/更新自己拥有的 Host 段（幂等）。 */
export function configureSSH(
  connection: SshConfigConnection,
  keyPath: string,
  home: string = homedir()
): Promise<string> {
  const key = join(home, '.ssh', 'config')
  return serialize(key, () => writeSSHConfig(connection, keyPath, home, updateSSHConfigText))
}
