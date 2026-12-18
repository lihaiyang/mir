/**
 * ssh2 客户端 / SFTP / Channel 的最小结构化类型。
 *
 * 刻意不用 `import type { Client } from 'ssh2'`：
 *   1. 连接池要能注入假 ClientClass 做单测（不真连网），结构接口最省事；
 *   2. 主进程是 CJS 打包产物，运行时懒解析 ssh2（见 sshPool.ts 的 defaultClientClass），
 *      不在模块顶层 require，避免 selftest / 无网络环境下 import 即失败。
 */

export interface SshChannelLike {
  write(data: string): boolean | void
  setWindow?(rows: number, cols: number, height: number, width: number): void
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'close', listener: (code?: number, signal?: string) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: string, listener: (...args: unknown[]) => void): unknown
  stderr?: { on(event: string, listener: (...args: unknown[]) => void): unknown }
  /** 销毁通道（ssh2 的 ClientChannel 是 Duplex，有 destroy()） */
  destroy?(): void
  close?(): void
  end?(): void
  signal?(name: string): void
}

export interface SftpAttrsLike {
  mode?: number
  size?: number
  mtime?: number
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

export interface SftpEntryLike {
  filename: string
  longname?: string
  attrs: SftpAttrsLike
}

export interface SftpStreamLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  destroy(error?: Error): void
}

export interface SftpLike {
  readdir(path: string, cb: (err: Error | null | undefined, list: SftpEntryLike[]) => void): void
  stat(path: string, cb: (err: Error | null | undefined, attrs: SftpAttrsLike) => void): void
  realpath(path: string, cb: (err: Error | null | undefined, resolved: string) => void): void
  unlink(path: string, cb: (err?: Error | null) => void): void
  rmdir?(path: string, cb: (err?: Error | null) => void): void
  mkdir(path: string, cb: (err?: Error | null) => void): void
  /** 不跟随符号链接的 stat：递归删除前用它判链接，避免删穿到链接目标 */
  lstat?(path: string, cb: (err: Error | null | undefined, attrs: SftpAttrsLike) => void): void
  writeFile(
    path: string,
    data: string | Buffer,
    options: Record<string, unknown>,
    cb: (err?: Error | null) => void
  ): void
  ext_openssh_rename?: (oldPath: string, newPath: string, cb: (err?: Error | null) => void) => void
  rename?(oldPath: string, newPath: string, cb: (err?: Error | null) => void): void
  createReadStream?(path: string, options?: Record<string, unknown>): SftpStreamLike
  readFile?(path: string, options: Record<string, unknown>, cb: (err: Error | null, data: Buffer) => void): void
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  end?(): void
  destroy?(): void
  destroyed?: boolean
}

export interface SshClientLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
  connect(config: Record<string, unknown>): void
  destroy(): void
  end?(): void
  /**
   * 打开一条经本连接转发的通道（多跳链：拿 `ClientChannel` 当下游的 `config.sock`）。
   *
   * 可选：只有真 ssh2 Client 与单测里的假 client 实现它；缺它时多跳链直接报错
   * （绝不静默降级成「直连目标机」）。
   */
  forwardOut?(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
    cb: (err: Error | undefined, channel: SshChannelLike) => void
  ): void
  shell?(
    window: { term: string; cols: number; rows: number },
    cb: (err: Error | undefined, stream: SshChannelLike) => void
  ): void
  exec?(command: string, cb: (err: Error | undefined, stream: SshChannelLike) => void): void
  sftp?(cb: (err: Error | undefined, sftp: SftpLike) => void): void
}

export type SshClientCtor = new () => SshClientLike
