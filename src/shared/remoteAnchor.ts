/**
 * 「远程项目锚点自描述」纯函数契约（主进程与渲染层共用，**零** electron / node:fs 依赖）。
 *
 * 背景：`Project.path` 永远是本地锚点目录。锚点目录里写一份中性描述文件
 * `.mir/remote.json`，把「这个本地目录指向远程哪台机器的哪个目录」写在目录自己身上，
 * 于是：
 *   - 运行时（迁移没跑到 / 项目列表被外部改过）也能按目录自描述现算绑定，
 *     不会把远程项目静默降级成本地空目录；
 *   - 老版本只写了 `.mir/rules.md` 的锚点目录，可以按**中性标签**解析出同一份信息。
 *
 * 红线：
 *   1. 只认中性字段名与中性标签，**绝不出现任何来源平台字面量**；
 *   2. 也**绝不**按锚点目录的路径名/父目录名去猜（那会引入平台词，且不可靠）。
 */
import { normalizeHops, type RemoteJumpHop } from './remoteProject'

/** 锚点自描述文件（相对锚点目录）。 */
export const REMOTE_ANCHOR_DESCRIPTOR_REL = '.mir/remote.json'

/** 老版本写在锚点目录里的连接说明（相对锚点目录）。 */
export const REMOTE_ANCHOR_RULES_REL = '.mir/rules.md'

/**
 * 锚点自描述能表达的最小绑定字段集合。
 *
 * 形状与 `normalizeRemoteBinding` 的入参一致，可直接
 * `normalizeRemoteBinding({ ...fields, anchorPath })` 派生 `poolKey` / `alias`。
 */
export interface AnchorBindingFields {
  host: string
  port: number
  user: string
  remotePath: string
  keyPath?: string
  alias?: string
  /** 跳板机链（外层 → 内层）；有它时描述文件写 `version: 2` */
  hops?: RemoteJumpHop[]
  useJumper?: boolean
  jumperHost?: string
}

const HOST_RE = /^[a-zA-Z0-9_.:-]+$/

function safeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 校验并归一化描述字段。任何一项不合法就整体作废（返回 null）——
 * 「识别不到就报错/拒绝，而不是降级」。
 */
function validateFields(raw: {
  host: string
  port: number
  user: string
  remotePath: string
  keyPath?: string
  alias?: string
  hops?: unknown
  useJumper?: boolean
  jumperHost?: string
}): AnchorBindingFields | null {
  const host = raw.host
  if (!HOST_RE.test(host)) return null
  const port = Number(raw.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const user = raw.user
  if (!user) return null
  const remotePath = raw.remotePath
  if (!remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath)) return null
  const fields: AnchorBindingFields = { host, port, user, remotePath }
  const keyPath = safeText(raw.keyPath)
  if (keyPath && !/[\0\r\n]/.test(keyPath)) fields.keyPath = keyPath
  const alias = safeText(raw.alias)
  if (alias) fields.alias = alias
  // 跳板机链：与 normalizeRemoteBinding 同一套校验（含环路/重复/上限），不合法整体作废。
  let hops: RemoteJumpHop[] | undefined
  try {
    hops = normalizeHops(raw.hops, { host, port })
  } catch {
    return null
  }
  if (hops && hops.length) fields.hops = hops
  if (raw.useJumper === true) fields.useJumper = true
  const jumperHost = safeText(raw.jumperHost)
  if (jumperHost) fields.jumperHost = jumperHost
  return fields
}

/**
 * 解析 `.mir/remote.json`。
 *
 * 四个必填字段：`host` / `port` / `user` / `remotePath`；
 * `keyPath` / `alias` / `hops` / `useJumper` / `jumperHost` 可选。不合法一律返回 `null`。
 *
 * **向后兼容**：老文件没有 `hops` 字段照样能读（`version` 不参与判定）。
 */
export function parseAnchorDescriptor(text: string): AnchorBindingFields | null {
  if (typeof text !== 'string' || !text.trim()) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const b = raw as Record<string, unknown>
  return validateFields({
    host: safeText(b.host),
    port: Number(b.port),
    user: safeText(b.user),
    remotePath: safeText(b.remotePath),
    keyPath: safeText(b.keyPath),
    alias: safeText(b.alias),
    hops: b.hops,
    useJumper: b.useJumper === true,
    jumperHost: safeText(b.jumperHost)
  })
}

/**
 * 主机行：`- **连接主机**：`user@host:port``（老标签）/ `- **远程主机**：…`（新标签）。
 * 两种标签都是中性的，不绑定任何来源平台。
 */
const RULES_HOST_LINE =
  /^\s*[-*]\s*\*\*(?:连接主机|远程主机)\*\*\s*[：:]\s*`?([^\s`@]+)@([^\s`:]+):(\d+)`?\s*$/m

/** 目录行：`- **远程容器工作目录**：`/abs/path``（老标签）/ `- **远程根目录**：…`（新标签）。 */
const RULES_DIR_LINE =
  /^\s*[-*]\s*\*\*(?:远程容器工作目录|远程根目录)\*\*\s*[：:]\s*`?(\/[^`\n]*)`?\s*$/m

/**
 * 解析老格式连接说明（`.mir/rules.md`）里的主机行 + 目录行。
 *
 * **两行都命中**才算成功；标签同时兼容老/新两套写法。校验口径与
 * {@link parseAnchorDescriptor} 完全一致。
 */
export function parseAnchorRulesBinding(text: string): AnchorBindingFields | null {
  if (typeof text !== 'string' || !text) return null
  const hostMatch = RULES_HOST_LINE.exec(text)
  const dirMatch = RULES_DIR_LINE.exec(text)
  if (!hostMatch || !dirMatch) return null
  return validateFields({
    host: hostMatch[2].trim(),
    port: Number(hostMatch[3]),
    user: hostMatch[1].trim(),
    remotePath: dirMatch[1].trim()
  })
}

/**
 * 结构闸：锚点目录里（去掉 `.DS_Store` 后）必须为空或只有 `.mir`。
 *
 * 为什么要有：只按「有 rules.md」认锚点会把**真的本地项目**误判成远程项目
 * （本地项目里也可能有 `.mir/rules.md`）。加上目录形状这一条，误判面归零。
 */
export function isAnchorOnlyDir(entries: string[]): boolean {
  const rest = (Array.isArray(entries) ? entries : []).filter(
    (name) => typeof name === 'string' && name !== '.DS_Store' && name !== '.' && name !== '..'
  )
  if (rest.length === 0) return true
  return rest.length === 1 && rest[0] === '.mir'
}

/**
 * 生成 `.mir/remote.json` 的文本内容（中性子集）。
 *
 * 有 `hops` 时写 `version: 2`（老版本读到会忽略 hops → 直连失败，属设计内可接受失败模式），
 * 无 `hops` 时保持 `version: 1` 与原字节形状完全一致。
 * 写盘由主进程负责（见 `src/main/remote/anchor.ts` 的 `writeAnchorDescriptor`）。
 */
export function anchorDescriptorText(binding: AnchorBindingFields): string {
  const fields = validateFields({
    host: safeText(binding?.host),
    port: Number(binding?.port),
    user: safeText(binding?.user),
    remotePath: safeText(binding?.remotePath),
    keyPath: safeText(binding?.keyPath),
    alias: safeText(binding?.alias),
    hops: binding?.hops,
    useJumper: binding?.useJumper === true,
    jumperHost: safeText(binding?.jumperHost)
  })
  if (!fields) throw new Error('锚点描述字段不合法')
  const payload: Record<string, unknown> = {
    version: fields.hops && fields.hops.length ? 2 : 1,
    host: fields.host,
    port: fields.port,
    user: fields.user,
    remotePath: fields.remotePath
  }
  if (fields.keyPath) payload.keyPath = fields.keyPath
  if (fields.alias) payload.alias = fields.alias
  if (fields.hops && fields.hops.length) payload.hops = fields.hops
  if (fields.useJumper) payload.useJumper = true
  if (fields.jumperHost) payload.jumperHost = fields.jumperHost
  return JSON.stringify(payload, null, 2) + '\n'
}
