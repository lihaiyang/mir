/**
 * 远程文件系统操作（ssh2 SFTP）。
 *
 * 设计要点：
 *   - SFTP 子系统**缓存复用**（走 pool.sftp()），不是每次新建；
 *   - 写入带 **sha256 revision 乐观锁**（读取时返回 revision，保存时必带），
 *     原子替换走 `writeFile(temp,{flag:'wx'}) + ext_openssh_rename`，并 `mkdir -p` 父目录；
 *   - 路径严格校验：必须 `/` 开头、不含 `\0\r\n`、长度 ≤ 4096（照抄 dsh protocol.js 的 remotePath）。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { RemoteDirEntry, RemoteFileContent, RemoteStat, RemoteWriteResult } from '../../shared/remoteProject'
import { shellQuote, type RemoteExecResult, type RemoteSshPool } from './sshPool'
import type { SftpAttrsLike, SftpEntryLike, SftpLike } from './sshTypes'

/** 单文件读写上限（与 dsh 的 MAX_FILE_BYTES 一致）。 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024
/** 远程路径最大长度（照抄 dsh protocol.js）。 */
export const MAX_REMOTE_PATH_LENGTH = 4096
/** 单次 readdir 返回的最大条目数。 */
const MAX_DIR_ENTRIES = 5000
/** 递归删除目录的最大层级（防止异常目录树无限递归）。 */
const MAX_REMOVE_DEPTH = 32
/** glob/grep 搜索时的默认深度上限（对齐 Pi 的 fd/find 行为）。 */
const MAX_SEARCH_DEPTH = 8
/** glob 默认返回上限（对齐 Pi find 工具的 1000）。 */
export const MAX_GLOB_RESULTS = 1000
/** grep 默认匹配上限（对齐 Pi grep 工具的 100）。 */
export const MAX_GREP_MATCHES = 100
/** glob/grep 始终排除的目录（对齐 Pi find/grep 的 ignore 默认值）。 */
const DEFAULT_SEARCH_IGNORES = ['**/node_modules/**', '**/.git/**']

export class RemoteFsError extends Error {
  code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = 'RemoteFsError'
    this.code = code
  }
}

/**
 * 远程路径校验（照抄 dsh protocol.js 的 remotePath）：必须是以 `/` 开头的绝对路径，
 * 不含 NUL / CR / LF，长度不超过 4096。返回原串便于链式使用。
 */
export function assertRemotePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    /[\0\r\n]/.test(value) ||
    value.length > MAX_REMOTE_PATH_LENGTH
  ) {
    throw new RemoteFsError('远程路径必须是有效的绝对路径', 'FS_INVALID_PATH')
  }
  return value
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content as never).digest('hex')
}

const callback = <T,>(target: unknown, method: string, ...args: unknown[]): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const fn = (target as Record<string, (...a: unknown[]) => void>)[method]
    if (typeof fn !== 'function') {
      reject(new RemoteFsError(`远端不支持 ${method}`, 'FS_UNSUPPORTED'))
      return
    }
    fn.call(target, ...args, (error: Error | null | undefined, value: T) => {
      if (error) reject(error)
      else resolve(value)
    })
  })

const dirnameRemote = (p: string): string => {
  const idx = p.lastIndexOf('/')
  if (idx <= 0) return '/'
  return p.slice(0, idx)
}

/* ------------------------------ 搜索辅助函数 ------------------------------ */

export interface RemoteGlobOptions {
  /** 额外排除的 glob（缺省已包含 node_modules 与 .git） */
  ignore?: string[]
  limit?: number
  timeoutMs?: number
}

export interface RemoteGrepOptions {
  glob?: string
  ignoreCase?: boolean
  literal?: boolean
  context?: number
  limit?: number
  timeoutMs?: number
}

export interface RemoteGrepMatch {
  /** 相对搜索根的路径（posix 风格） */
  path: string
  line: number
  text: string
  isMatch: boolean
}

export interface RemoteGrepResult {
  matches: RemoteGrepMatch[]
  limitReached: boolean
  /** 本次是否回退到了 `grep -rn`（rg 不可用） */
  fallback: boolean
}

/** 去掉搜索模式里误带的前导 `./`（rg 不匹配 `./src/*.ts`）。 */
export function normalizeSearchPattern(pattern: string): string {
  return String(pattern ?? '')
    .trim()
    .replace(/^(\.\/)+/, '')
}

/** 排除项归一：默认带上 node_modules 与 .git，并去重。 */
export function normalizeIgnores(ignore?: string[]): string[] {
  const out = new Set<string>(DEFAULT_SEARCH_IGNORES)
  for (const raw of ignore ?? []) {
    const value = String(raw ?? '').trim()
    if (value) out.add(value)
  }
  return [...out]
}

/** 从排除模式（形如双层星号包住的目录名）里取出目录名，给 `find -name` / `--exclude-dir` 用。 */
export function ignoreBasename(glob: string): string {
  const cleaned = String(glob ?? '')
    .replace(/^\*\*\//, '')
    .replace(/\/\*\*$/, '')
    .replace(/^\*\//, '')
    .trim()
  if (!cleaned || cleaned.includes('*') || cleaned.includes('/')) return ''
  return cleaned
}

/** grep 回退分支用的 `--include=` 参数：只要 basename（grep 的 --include 不支持目录）。 */
export function globBasename(glob: string): string {
  const cleaned = String(glob ?? '').trim()
  const idx = cleaned.lastIndexOf('/')
  return idx === -1 ? cleaned : cleaned.slice(idx + 1) || '*'
}

/**
 * 极简 glob → 正则（不引第三方依赖，避免新增依赖触发全量包降级）。
 * 支持：`**`（跨目录）、`*`（单层）、`?`、字符集 `[abc]`、`{a,b}`。
 */
export function globMatcher(pattern: string): (relPath: string) => boolean {
  const pat = normalizeSearchPattern(pattern)
  const hasSlash = pat.includes('/')
  const source = globToRegExp(pat)
  const anchored = new RegExp('^' + source + '$')
  // 不含 `/` 的模式（如 `*.ts`）匹配任意深度的文件名（对齐 Pi find 的说明）
  const anyDepth = new RegExp('(?:^|/)' + source + '$')
  return (relPath: string): boolean => {
    const rel = normalizeRelPath(relPath)
    return hasSlash ? anchored.test(rel) : anyDepth.test(rel)
  }
}

function globToRegExp(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1
        if (pattern[i + 1] === '/') i += 1
        out += '(?:.*/)?'
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end === -1) {
        out += '\\['
      } else {
        out += '[' + pattern.slice(i + 1, end).replace(/^!/, '^') + ']'
        i = end
      }
    } else if (ch === '{') {
      const end = pattern.indexOf('}', i + 1)
      if (end === -1) {
        out += '\\{'
      } else {
        const options = pattern
          .slice(i + 1, end)
          .split(',')
          .map((o) => globToRegExp(o.trim()))
        out += '(?:' + options.join('|') + ')'
        i = end
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return out
}

/** 路径归一成 posix 相对路径（去掉前导 `./` 与多余斜杠）。 */
export function normalizeRelPath(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/** 去掉行尾换行（rg 的 lines 字段带 `\n`）。 */
export function stripLineEnd(value: string): string {
  return String(value ?? '').replace(/\r?\n$/, '')
}

/** 解码 rg JSON 里的 text/bytes 字段。 */
export function decodeRgText(data: unknown): string {
  const field = (data ?? {}) as { text?: unknown; bytes?: unknown }
  if (typeof field.text === 'string') return field.text
  if (typeof field.bytes === 'string') return Buffer.from(field.bytes, 'base64').toString('utf-8')
  return ''
}

/** 解析 `grep -rn` 的输出行：`path:line:text` 或 `path-line-text`（上下文行）。 */
export function parseGrepLine(line: string, searchRoot: string): RemoteGrepMatch | null {
  const match = /^(.*?)([:-])(\d+)\2(.*)$/.exec(line)
  if (!match) return null
  const rawPath = match[1]
  const isMatch = match[2] === ':'
  const lineNumber = Number(match[3])
  if (!rawPath || !Number.isFinite(lineNumber)) return null
  let rel = normalizeRelPath(rawPath)
  if (searchRoot && rel.startsWith(searchRoot + '/')) rel = rel.slice(searchRoot.length + 1)
  return { path: rel, line: lineNumber, text: match[4] ?? '', isMatch }
}

/** rg 不可用的判定：退出码 127 或 stderr 明确说找不到 rg。 */
export function isRgMissing(result: RemoteExecResult): boolean {
  if (result.exitCode === 127) return true
  return /rg: (command )?not found|rg: No such file/i.test(result.stderr)
}

export class RemoteFileSystem {
  private readonly pool: RemoteSshPool
  /** 按 `poolKey:path` 串行化写入，避免并发保存互相覆盖。 */
  private readonly writeTails = new Map<string, Promise<unknown>>()

  constructor(pool: RemoteSshPool) {
    this.pool = pool
  }

  private sftp(poolKey: string): Promise<SftpLike> {
    return this.pool.sftp(poolKey)
  }

  /** 列目录（按 目录优先 + 名称升序 排好，与本地 readdir 的消费方预期一致）。 */
  async readdir(poolKey: string, remotePath: string): Promise<RemoteDirEntry[]> {
    const dir = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    const list = await callback<SftpEntryLike[]>(sftp, 'readdir', dir)
    return list
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .slice(0, MAX_DIR_ENTRIES)
      .map((e) => ({
        name: e.filename,
        isDirectory: e.attrs.isDirectory(),
        size: e.attrs.size ?? 0,
        mtime: e.attrs.mtime ?? 0
      }))
      .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
  }

  async stat(poolKey: string, remotePath: string): Promise<RemoteStat> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    const attrs = await callback<SftpAttrsLike>(sftp, 'stat', p)
    return {
      isDirectory: attrs.isDirectory(),
      isFile: attrs.isFile(),
      size: attrs.size ?? 0,
      mtime: attrs.mtime ?? 0
    }
  }

  /** 读文件（4 MiB 上限 + 必须是 UTF-8 文本 + 不含 NUL），返回内容与 sha256 revision。 */
  async readFile(poolKey: string, remotePath: string): Promise<RemoteFileContent> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    const info = await callback<SftpAttrsLike>(sftp, 'stat', p)
    if (!info.isFile()) throw new RemoteFsError('远程路径不是普通文件', 'FS_NOT_REGULAR_FILE')
    if ((info.size ?? 0) > MAX_FILE_BYTES) throw new RemoteFsError('仅支持编辑 4 MiB 以内的普通文本文件', 'FS_TOO_LARGE')
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      const stream = sftp.createReadStream!(p)
      stream.on('data', (data: unknown) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
        size += chunk.length
        if (size > MAX_FILE_BYTES) {
          stream.destroy(new Error('文件超过 4 MiB'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('error', (error: unknown) => reject(error))
      stream.on('end', () => resolve(Buffer.concat(chunks)))
    })
    if (buffer.includes(0)) throw new RemoteFsError('不能编辑二进制文件', 'FS_BINARY')
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new RemoteFsError('文件不是 UTF-8 文本', 'FS_NOT_TEXT')
    }
    return { content, revision: sha256(buffer), encoding: 'utf-8' }
  }

  /**
   * 写文件：必须带读取时拿到的 sha256 revision（乐观锁），不一致直接拒绝、绝不覆盖。
   * 原子替换：先写同目录临时文件（`flag:'wx'`），再 `ext_openssh_rename` 换名；父目录自动 mkdir -p。
   */
  async writeFile(
    poolKey: string,
    remotePath: string,
    content: string,
    revision: string
  ): Promise<RemoteWriteResult> {
    const p = assertRemotePath(remotePath)
    if (typeof content !== 'string') throw new RemoteFsError('文件内容必须是字符串', 'FS_INVALID_CONTENT')
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw new RemoteFsError('文件内容超过 4 MiB 限制', 'FS_TOO_LARGE')
    }
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new RemoteFsError('保存须携带已读取文件的 revision', 'FS_MISSING_REVISION')
    }
    const key = `${poolKey}:${p}`
    const previous = this.writeTails.get(key) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(() => this.doWrite(poolKey, p, content, revision))
    this.writeTails.set(key, work)
    try {
      return await work
    } finally {
      if (this.writeTails.get(key) === work) this.writeTails.delete(key)
    }
  }

  private async doWrite(
    poolKey: string,
    remotePath: string,
    content: string,
    revision: string
  ): Promise<RemoteWriteResult> {
    const sftp = await this.sftp(poolKey)
    const original = await this.readFile(poolKey, remotePath)
    // 乐观锁：读取后文件被别人改过 → 拒绝覆盖，让用户重新读取后合并。
    if (original.revision !== revision) {
      throw new RemoteFsError('远程文件已被修改，请重新读取后合并再保存', 'FS_STALE_REVISION')
    }
    const real = await callback<string>(sftp, 'realpath', remotePath)
    assertRemotePath(real)
    const temp = real + '.mir-remote-' + randomUUID()
    assertRemotePath(temp)
    const info = await callback<SftpAttrsLike>(sftp, 'stat', real)
    try {
      await this.ensureParent(sftp, real)
      await callback<void>(sftp, 'writeFile', temp, content, {
        mode: (info.mode ?? 0o644) & 0o777,
        flag: 'wx'
      })
      if (typeof sftp.ext_openssh_rename !== 'function') {
        throw new RemoteFsError('服务器不支持安全原子保存', 'FS_NO_ATOMIC_RENAME')
      }
      await callback<void>(sftp, 'ext_openssh_rename', temp, real)
    } catch (error) {
      try {
        await callback<void>(sftp, 'unlink', temp)
      } catch {
        /* 临时文件可能压根没建起来 */
      }
      throw error
    }
    return { revision: sha256(Buffer.from(content, 'utf-8')) }
  }

  /** mkdir -p：父目录不存在就逐级建（远端 SFTP mkdir 不递归）。 */
  private async ensureParent(sftp: SftpLike, remotePath: string): Promise<void> {
    const segments: string[] = []
    for (const seg of dirnameRemote(remotePath).split('/')) {
      if (seg) segments.push(seg)
    }
    if (segments.length === 0) return
    let current = ''
    for (const seg of segments) {
      current += '/' + seg
      try {
        await callback(sftp, 'stat', current)
      } catch {
        try {
          await callback<void>(sftp, 'mkdir', current)
        } catch {
          // 并发建目录（已存在）不算错：再 stat 一次确认它真的在。
          await callback(sftp, 'stat', current)
        }
      }
    }
  }

  /** 新建空文件（文件树「新建文件」用）。父目录自动 mkdir -p。 */
  async createFile(poolKey: string, remotePath: string, content = ''): Promise<RemoteWriteResult> {
    const p = assertRemotePath(remotePath)
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw new RemoteFsError('文件内容超过 4 MiB 限制', 'FS_TOO_LARGE')
    }
    const sftp = await this.sftp(poolKey)
    await this.ensureParent(sftp, p)
    await callback<void>(sftp, 'writeFile', p, content, { flag: 'wx' })
    return { revision: sha256(Buffer.from(content, 'utf-8')) }
  }

  /** 新建目录（mkdir -p，已存在不报错）。 */
  async mkdir(poolKey: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    await callback<void>(sftp, 'mkdir', p)
  }

  /** mkdir -p（已存在不报错）：逐级建，与 SFTP mkdir 不递归的特性对齐。 */
  async mkdirRecursive(poolKey: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    await this.ensureParent(sftp, p + '/x')
  }
  /**
   * 读原始字节（上限 maxBytes，缺省 4 MiB）：给图片等二进制读取用（不做 UTF-8 / NUL 校验）。
   * 超限直接报错，不默默截断（截断的图片解码出来是坏的）。
   */
  async readBytes(
    poolKey: string,
    remotePath: string,
    maxBytes: number = MAX_FILE_BYTES
  ): Promise<{ buffer: Buffer; size: number }> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    const info = await callback<SftpAttrsLike>(sftp, 'stat', p)
    if (!info.isFile()) throw new RemoteFsError('远程路径不是普通文件', 'FS_NOT_REGULAR_FILE')
    const limit = Math.max(1, Math.min(Math.floor(maxBytes), MAX_FILE_BYTES))
    const size = info.size ?? 0
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let read = 0
      const stream = sftp.createReadStream!(p)
      stream.on('data', (data: unknown) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
        read += chunk.length
        if (read > limit) {
          stream.destroy(new Error('文件超过读取上限'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('error', (error: unknown) => reject(error))
      stream.on('end', () => resolve(Buffer.concat(chunks)))
    })
    return { buffer, size }
  }

  /**
   * 覆盖写（无需先读 revision）：给 Agent 的 write / edit / upload 用。
   *
   * 与 `writeFile` 的差别：那边是编辑器保存（必须带 revision 乐观锁）；这里是「整文件覆盖」，
   * 走同一条 per-path 串行队列 + 原子 rename（临时文件 `flag:'wx'` + `ext_openssh_rename`）。
   * 文件不存在时直接创建（`flag:'wx'`），存在时先拿当前 revision 再走 `writeFile`，
   * 因此即使两个 Agent 工具并发写同一文件也不会相互覆盖到只写一半。
   */
  async putFile(poolKey: string, remotePath: string, content: string): Promise<RemoteWriteResult> {
    const p = assertRemotePath(remotePath)
    if (typeof content !== 'string') throw new RemoteFsError('文件内容必须是字符串', 'FS_INVALID_CONTENT')
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw new RemoteFsError('文件内容超过 4 MiB 限制', 'FS_TOO_LARGE')
    }
    const key = `${poolKey}:${p}`
    const previous = this.writeTails.get(key) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(() => this.doPut(poolKey, p, content))
    this.writeTails.set(key, work)
    try {
      return await work
    } finally {
      if (this.writeTails.get(key) === work) this.writeTails.delete(key)
    }
  }

  private async doPut(poolKey: string, remotePath: string, content: string): Promise<RemoteWriteResult> {
    const sftp = await this.sftp(poolKey)
    let existing: RemoteFileContent | null = null
    try {
      existing = await this.readFile(poolKey, remotePath)
    } catch (error) {
      const code = (error as RemoteFsError)?.code
      // 文件不存在 → 新建；已存在但是二进制/非 UTF-8 → 报错，绝不瞎盖。
      if (code !== 'FS_NOT_REGULAR_FILE' && code !== 'ENOENT' && !/No such file/i.test(String((error as Error)?.message))) {
        throw error
      }
    }
    if (existing) return this.doWrite(poolKey, remotePath, content, existing.revision)
    const real = await this.resolveNewPath(sftp, remotePath)
    await this.ensureParent(sftp, real)
    await callback<void>(sftp, 'writeFile', real, content, { mode: 0o644, flag: 'wx' })
    return { revision: sha256(Buffer.from(content, 'utf-8')) }
  }

  /** 新文件的落盘路径：父目录 realpath + 文件名（不跟随不存在的文件）。 */
  private async resolveNewPath(sftp: SftpLike, remotePath: string): Promise<string> {
    const parent = dirnameRemote(remotePath)
    let realParent = parent
    try {
      realParent = await callback<string>(sftp, 'realpath', parent)
    } catch {
      // 父目录还不存在：用字面路径，稍后 ensureParent 建出来
    }
    const name = remotePath.slice(remotePath.lastIndexOf('/') + 1)
    const joined = realParent === '/' ? '/' + name : realParent + '/' + name
    return assertRemotePath(joined)
  }

  /* ------------------------------ glob / grep ----------------------------- */

  /**
   * 远程 glob（Agent 的 find 工具用）：`rg --files` 优先，无 rg 回退 `find`。
   *
   * - 始终排除 `.git` / `node_modules`（对齐 Pi find 的 ignore 默认值）；
   * - 深度上限 8（`--max-depth` / `-maxdepth`）；
   * - pattern 与 ignore 全部过 `shellQuote`，绝不做字符串拼接。
   *
   * 返回的是**远程绝对路径**（锚点换算由调用方 / ACP handler 负责）。
   */
  async glob(
    poolKey: string,
    remotePath: string,
    pattern: string,
    options: RemoteGlobOptions = {}
  ): Promise<string[]> {
    const root = assertRemotePath(remotePath)
    const pat = normalizeSearchPattern(pattern)
    if (!pat) throw new RemoteFsError('glob 模式不能为空', 'FS_INVALID_PATTERN')
    const limit = Math.max(1, Math.floor(options.limit ?? MAX_GLOB_RESULTS))
    const ignores = normalizeIgnores(options.ignore)

    const rgCmd =
      'rg --files --hidden --no-config --max-depth ' +
      String(MAX_SEARCH_DEPTH) +
      ' ' +
      ignores.map((g) => '--glob ' + shellQuote('!' + g)).join(' ') +
      ' --glob ' +
      shellQuote(pat) +
      ' .'
    const prune = ignores
      .map((g) => ignoreBasename(g))
      .filter((n): n is string => Boolean(n))
    const findCmd =
      'find . -maxdepth ' +
      String(MAX_SEARCH_DEPTH) +
      ' \\( ' +
      (prune.length > 0 ? prune : ['node_modules', '.git']).map((n) => '-name ' + shellQuote(n)).join(' -o ') +
      ' \\) -prune -o -type f -print'

    const { result, fallback } = await this.execWithRgFallback(poolKey, rgCmd, findCmd, {
      cwd: root,
      timeoutMs: options.timeoutMs
    })
    if (result.exitCode !== 0 && result.exitCode !== 1 && !fallback) {
      throw new RemoteFsError('远程 glob 失败：' + (result.stderr.trim() || `退出码 ${String(result.exitCode)}`), 'FS_GLOB_FAILED')
    }
    const matcher = globMatcher(pat)
    const out: string[] = []
    for (const raw of result.stdout.split('\n')) {
      const rel = raw.trim().replace(/^\.\//, '')
      if (!rel) continue
      // find 分支没做模式过滤（rg 分支已用 --glob 过滤过），统一在这里再筛一次
      if (fallback && !matcher(rel)) continue
      out.push(root === '/' ? '/' + rel : root + '/' + rel)
      if (out.length >= limit) break
    }
    return out
  }

  /**
   * 远程 grep（Agent 的 grep 工具用）：`rg --json` 优先，无 rg 回退 `grep -rn`。
   *
   * 返回结构化匹配（路径相对搜索根），文本截断与格式化交给 agent 侧，保持与 Pi 内置 grep 一致。
   */
  async grep(
    poolKey: string,
    remotePath: string,
    pattern: string,
    options: RemoteGrepOptions = {}
  ): Promise<RemoteGrepResult> {
    const root = assertRemotePath(remotePath)
    if (typeof pattern !== 'string' || !pattern) throw new RemoteFsError('搜索模式不能为空', 'FS_INVALID_PATTERN')
    const limit = Math.max(1, Math.floor(options.limit ?? MAX_GREP_MATCHES))
    const context = options.context && options.context > 0 ? Math.floor(options.context) : 0
    const globArg = options.glob ? normalizeSearchPattern(options.glob) : ''

    let isDirectory = true
    try {
      const info = await this.stat(poolKey, root)
      isDirectory = info.isDirectory
    } catch {
      throw new RemoteFsError('搜索路径不存在：' + root, 'FS_NOT_FOUND')
    }

    const rgArgs: string[] = ['rg', '--no-config', '--json', '--line-number', '--color=never', '--hidden']
    if (options.ignoreCase) rgArgs.push('--ignore-case')
    if (options.literal) rgArgs.push('--fixed-strings')
    if (globArg) rgArgs.push('--glob', shellQuote(globArg))
    if (context > 0) rgArgs.push('--context', String(context))
    const grepTarget = isDirectory ? '.' : shellQuote(root.slice(root.lastIndexOf('/') + 1) || root)
    const grepCwd = isDirectory ? root : root.slice(0, root.lastIndexOf('/')) || '/'
    const rgCmd = [...rgArgs, '--', shellQuote(pattern), grepTarget].join(' ')

    const grepArgs: string[] = ['grep', '-rn', '--color=never', '-I']
    if (options.ignoreCase) grepArgs.push('-i')
    if (options.literal) grepArgs.push('-F')
    if (context > 0) grepArgs.push('-C', String(context))
    if (globArg) grepArgs.push('--include=' + shellQuote(globBasename(globArg)))
    grepArgs.push('--exclude-dir=' + shellQuote('.git'), '--exclude-dir=' + shellQuote('node_modules'))
    const grepCmd = [...grepArgs, '--', shellQuote(pattern), grepTarget].join(' ')

    const { result, fallback } = await this.execWithRgFallback(poolKey, rgCmd, grepCmd, {
      cwd: grepCwd,
      timeoutMs: options.timeoutMs
    })
    // rg: 0=有匹配 1=无匹配；grep 同样 0/1
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new RemoteFsError('远程搜索失败：' + (result.stderr.trim() || `退出码 ${String(result.exitCode)}`), 'FS_GREP_FAILED')
    }

    const matches: RemoteGrepMatch[] = []
    let limitReached = false
    const push = (match: RemoteGrepMatch): void => {
      if (matches.length >= limit) {
        if (match.isMatch) limitReached = true
        return
      }
      matches.push(match)
      if (matches.length >= limit && match.isMatch) limitReached = true
    }

    if (fallback) {
      for (const line of result.stdout.split('\n')) {
        if (!line) continue
        const parsed = parseGrepLine(line, '')
        if (parsed) push(parsed)
      }
    } else {
      for (const line of result.stdout.split('\n')) {
        if (!line.trim()) continue
        let event: Record<string, unknown>
        try {
          event = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        const type = event.type
        if (type !== 'match' && type !== 'context') continue
        const data = (event.data ?? {}) as Record<string, unknown>
        const file = decodeRgText(data.path)
        const lineNumber = typeof data.line_number === 'number' ? data.line_number : 0
        if (!file || !lineNumber) continue
        push({
          path: normalizeRelPath(file),
          line: lineNumber,
          text: stripLineEnd(decodeRgText(data.lines)),
          isMatch: type === 'match'
        })
      }
    }
    return { matches, limitReached, fallback }
  }

  /**
   * 先跑 rg 命令，rg 不可用（退出码 127 / stderr 明确报找不到）就回退到 find / grep。
   * 只对「rg 不存在」这一种失败回退：其它失败（权限、路径错）必须原样上抛，
   * 否则会把真实错误掩成一份空结果。
   */
  private async execWithRgFallback(
    poolKey: string,
    rgCmd: string,
    fallbackCmd: string,
    options: { cwd?: string; timeoutMs?: number }
  ): Promise<{ result: RemoteExecResult; fallback: boolean }> {
    const first = await this.pool.exec(poolKey, rgCmd, options)
    if (!isRgMissing(first)) return { result: first, fallback: false }
    const second = await this.pool.exec(poolKey, fallbackCmd, options)
    return { result: second, fallback: true }
  }

  /** 删除文件。 */
  async unlink(poolKey: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    await callback<void>(sftp, 'unlink', p)
  }

  /**
   * 删除路径（文件或**目录**）：SFTP 的 `unlink` 只能删文件，而右键菜单对目录也提供
   * 「删除」，所以这里先判类型分流：目录 → `removeDirectory` 递归删。
   *
   * 用 `lstat`（不跟随链接）：`remove` 的目标本身是符号链接时只能 `unlink` 链接本身，
   * 否则 `stat` 会把「指向目录的链接」报成目录，递归下去就把链接目标删了。
   *
   * 注意：递归删只走 SFTP 原语（`readdir` / `unlink` / `rmdir`），**不拼 shell 命令**
   * —— 从根上消除了 `rm -rf` 的注入面；每条子路径都重新过 `assertRemotePath` 校验。
   */
  async remove(poolKey: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(poolKey)
    const attrs =
      typeof sftp.lstat === 'function'
        ? await callback<SftpAttrsLike>(sftp, 'lstat', p)
        : await callback<SftpAttrsLike>(sftp, 'stat', p)
    if (attrs.isDirectory() && !attrs.isSymbolicLink()) {
      await this.removeDirectory(poolKey, p)
      return
    }
    await this.unlink(poolKey, p)
  }

  /**
   * 递归删除目录（后序：先删空子项再 `rmdir` 自己）。
   *
   * 安全约束：
   *   - 拒绝删 `/`（家目录）与空路径，避免一次误调用把容器删空；
   *   - 深度上限 32 层（超过就报错，不无限递归）；
   *   - 符号链接**不跟随**（`attrs.isSymbolicLink()` 判出链接后只 `unlink` 链接本身）。
   */
  async removeDirectory(poolKey: string, remotePath: string, depth = 0): Promise<void> {
    const p = assertRemotePath(remotePath)
    if (p === '/' || p === '') {
      throw new RemoteFsError('拒绝删除远程根目录', 'FS_INVALID_PATH')
    }
    if (depth > MAX_REMOVE_DEPTH) {
      throw new RemoteFsError('目录层级过深，已停止递归删除', 'FS_TOO_DEEP')
    }
    const sftp = await this.sftp(poolKey)
    const entries = await callback<SftpEntryLike[]>(sftp, 'readdir', p)
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      const child = p === '/' ? '/' + entry.filename : p + '/' + entry.filename
      assertRemotePath(child)
      const attrs = entry.attrs
      const isDir = attrs.isDirectory() && !attrs.isSymbolicLink()
      if (isDir) {
        await this.removeDirectory(poolKey, child, depth + 1)
      } else {
        await callback<void>(sftp, 'unlink', child)
      }
    }
    await callback<void>(sftp, 'rmdir', p)
  }

  /** 改名（同目录重命名）。 */
  async rename(poolKey: string, oldRemotePath: string, newRemotePath: string): Promise<void> {
    const from = assertRemotePath(oldRemotePath)
    const to = assertRemotePath(newRemotePath)
    const sftp = await this.sftp(poolKey)
    const rename = sftp.ext_openssh_rename ?? sftp.rename
    if (typeof rename !== 'function') throw new RemoteFsError('远端不支持 rename', 'FS_UNSUPPORTED')
    await new Promise<void>((resolve, reject) => {
      rename.call(sftp, from, to, (error?: Error | null) => (error ? reject(error) : resolve()))
    })
  }

  /** 一次 exec 探测远程目录是否真实存在且是目录（注册/连接后校验远程项目根）。 */
  async assertDirectory(poolKey: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const stat = await this.stat(poolKey, p)
    if (!stat.isDirectory) throw new RemoteFsError('远程项目路径不是已存在的目录', 'FS_NOT_DIRECTORY')
  }
}
