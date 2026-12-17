/**
 * 远程文件系统操作（ssh2 SFTP）。
 *
 * 与 mir-cloud-dev 的差别：
 *   - SFTP 子系统**缓存复用**（走 pool.sftp()），不是每次新建；
 *   - 写入带 **sha256 revision 乐观锁**（读取时返回 revision，保存时必带），
 *     原子替换走 `writeFile(temp,{flag:'wx'}) + ext_openssh_rename`，并 `mkdir -p` 父目录；
 *   - 路径严格校验：必须 `/` 开头、不含 `\0\r\n`、长度 ≤ 4096（照抄 dsh protocol.js 的 remotePath）。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { RemoteDirEntry, RemoteFileContent, RemoteStat, RemoteWriteResult } from '../../shared/remoteProject'
import type { RemoteSshPool } from './sshPool'
import type { SftpAttrsLike, SftpEntryLike, SftpLike } from './sshTypes'

/** 单文件读写上限（与 dsh 的 MAX_FILE_BYTES 一致）。 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024
/** 远程路径最大长度（照抄 dsh protocol.js）。 */
export const MAX_REMOTE_PATH_LENGTH = 4096
/** 单次 readdir 返回的最大条目数。 */
const MAX_DIR_ENTRIES = 5000
/** 递归删除目录的最大层级（防止异常目录树无限递归）。 */
const MAX_REMOVE_DEPTH = 32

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

export class RemoteFileSystem {
  private readonly pool: RemoteSshPool
  /** 按 `targetId:path` 串行化写入，避免并发保存互相覆盖。 */
  private readonly writeTails = new Map<string, Promise<unknown>>()

  constructor(pool: RemoteSshPool) {
    this.pool = pool
  }

  private sftp(targetId: string): Promise<SftpLike> {
    return this.pool.sftp(targetId)
  }

  /** 列目录（按 目录优先 + 名称升序 排好，与本地 readdir 的消费方预期一致）。 */
  async readdir(targetId: string, remotePath: string): Promise<RemoteDirEntry[]> {
    const dir = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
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

  async stat(targetId: string, remotePath: string): Promise<RemoteStat> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
    const attrs = await callback<SftpAttrsLike>(sftp, 'stat', p)
    return {
      isDirectory: attrs.isDirectory(),
      isFile: attrs.isFile(),
      size: attrs.size ?? 0,
      mtime: attrs.mtime ?? 0
    }
  }

  /** 读文件（4 MiB 上限 + 必须是 UTF-8 文本 + 不含 NUL），返回内容与 sha256 revision。 */
  async readFile(targetId: string, remotePath: string): Promise<RemoteFileContent> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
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
    targetId: string,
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
    const key = `${targetId}:${p}`
    const previous = this.writeTails.get(key) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(() => this.doWrite(targetId, p, content, revision))
    this.writeTails.set(key, work)
    try {
      return await work
    } finally {
      if (this.writeTails.get(key) === work) this.writeTails.delete(key)
    }
  }

  private async doWrite(
    targetId: string,
    remotePath: string,
    content: string,
    revision: string
  ): Promise<RemoteWriteResult> {
    const sftp = await this.sftp(targetId)
    const original = await this.readFile(targetId, remotePath)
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
  async createFile(targetId: string, remotePath: string, content = ''): Promise<RemoteWriteResult> {
    const p = assertRemotePath(remotePath)
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw new RemoteFsError('文件内容超过 4 MiB 限制', 'FS_TOO_LARGE')
    }
    const sftp = await this.sftp(targetId)
    await this.ensureParent(sftp, p)
    await callback<void>(sftp, 'writeFile', p, content, { flag: 'wx' })
    return { revision: sha256(Buffer.from(content, 'utf-8')) }
  }

  /** 新建目录（mkdir -p，已存在不报错）。 */
  async mkdir(targetId: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
    await callback<void>(sftp, 'mkdir', p)
  }

  /** 删除文件。 */
  async unlink(targetId: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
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
  async remove(targetId: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const sftp = await this.sftp(targetId)
    const attrs =
      typeof sftp.lstat === 'function'
        ? await callback<SftpAttrsLike>(sftp, 'lstat', p)
        : await callback<SftpAttrsLike>(sftp, 'stat', p)
    if (attrs.isDirectory() && !attrs.isSymbolicLink()) {
      await this.removeDirectory(targetId, p)
      return
    }
    await this.unlink(targetId, p)
  }

  /**
   * 递归删除目录（后序：先删空子项再 `rmdir` 自己）。
   *
   * 安全约束：
   *   - 拒绝删 `/`（家目录）与空路径，避免一次误调用把容器删空；
   *   - 深度上限 32 层（超过就报错，不无限递归）；
   *   - 符号链接**不跟随**（`attrs.isSymbolicLink()` 判出链接后只 `unlink` 链接本身）。
   */
  async removeDirectory(targetId: string, remotePath: string, depth = 0): Promise<void> {
    const p = assertRemotePath(remotePath)
    if (p === '/' || p === '') {
      throw new RemoteFsError('拒绝删除远程根目录', 'FS_INVALID_PATH')
    }
    if (depth > MAX_REMOVE_DEPTH) {
      throw new RemoteFsError('目录层级过深，已停止递归删除', 'FS_TOO_DEEP')
    }
    const sftp = await this.sftp(targetId)
    const entries = await callback<SftpEntryLike[]>(sftp, 'readdir', p)
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      const child = p === '/' ? '/' + entry.filename : p + '/' + entry.filename
      assertRemotePath(child)
      const attrs = entry.attrs
      const isDir = attrs.isDirectory() && !attrs.isSymbolicLink()
      if (isDir) {
        await this.removeDirectory(targetId, child, depth + 1)
      } else {
        await callback<void>(sftp, 'unlink', child)
      }
    }
    await callback<void>(sftp, 'rmdir', p)
  }

  /** 改名（同目录重命名）。 */
  async rename(targetId: string, oldRemotePath: string, newRemotePath: string): Promise<void> {
    const from = assertRemotePath(oldRemotePath)
    const to = assertRemotePath(newRemotePath)
    const sftp = await this.sftp(targetId)
    const rename = sftp.ext_openssh_rename ?? sftp.rename
    if (typeof rename !== 'function') throw new RemoteFsError('远端不支持 rename', 'FS_UNSUPPORTED')
    await new Promise<void>((resolve, reject) => {
      rename.call(sftp, from, to, (error?: Error | null) => (error ? reject(error) : resolve()))
    })
  }

  /** 一次 exec 探测远程目录是否真实存在且是目录（注册/连接后校验远程项目根）。 */
  async assertDirectory(targetId: string, remotePath: string): Promise<void> {
    const p = assertRemotePath(remotePath)
    const stat = await this.stat(targetId, p)
    if (!stat.isDirectory) throw new RemoteFsError('远程项目路径不是已存在的目录', 'FS_NOT_DIRECTORY')
  }
}
