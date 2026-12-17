/**
 * 本地锚点目录命名（远程项目专用）。
 *
 * 锚点目录是「本地 cwd 锚点」：真实存在、通常为空，用来承载编辑器/终端/AI 会话的 cwd，
 * 真正的文件读写与命令执行全部由 pathMap 改写到远端（见 src/shared/pathMap.ts）。
 *
 * 放在 `~/.mir/remote-projects/<hash>` 下：
 *   - `.mir/remote-projects` 已在 `src/shared/resources.ts` 的
 *     CLEAN_PROTECTED_SUFFIXES 里受保护（清理工具不会删它）；
 *   - 用 `sha256(host:port:user:remotePath)` 前 20 位十六进制，而不是把 remotePath
 *     拼进目录名 —— 嵌套前缀（/root/projects/a 与 /root/projects/ab）在字符串拼接下
 *     会互相冲突，哈希不会。
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { remotePoolKey, type RemotePoolKeyInput } from '../../shared/remoteProject'

/** 锚点目录根（相对 home）。 */
export const ANCHOR_ROOT_SEGMENTS = ['.mir', 'remote-projects'] as const

/** 稳定哈希：同一连接（host/port/user/remotePath）必得同一段名；任一输入不同则不同。 */
export function anchorDirName(input: RemotePoolKeyInput | string): string {
  const key = typeof input === 'string' ? input : remotePoolKey(input)
  return createHash('sha256').update(key).digest('hex').slice(0, 20)
}

/** 锚点目录绝对路径（默认落在真实 home 下）。 */
export function anchorDirPath(
  input: RemotePoolKeyInput | string,
  home: string = homedir()
): string {
  return join(home, ...ANCHOR_ROOT_SEGMENTS, anchorDirName(input))
}

/**
 * `~/.ssh/config` 里的 Host 别名。实现已抽到 `src/shared/remoteProject.ts`（渲染层也要用
 * 同一份口径生成别名），这里只做转导出。
 */
export { remoteAliasFor as sshAliasFor } from '../../shared/remoteProject'
