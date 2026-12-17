/**
 * 「本会话总是允许」的 allowance key 派生规则（纯函数，零依赖，便于单测与静态守卫）。
 *
 * 为什么单独抽出来：allowance key 决定了「用户点过一次总是允许」之后，
 * 哪些工具会被**静默放行**。以前这里是就地一个三元表达式
 * （`toolName === 'bash' ? 'run_command' : 'write_file'`），
 * 结果把 `host_*` 逃逸工具也归到了 `write_file` 上 —— 于是
 *   - 对任意 `write_file` 点过「总是允许」→ 宿主机任意命令（`host_bash`）免确认；
 *   - 对 `host_bash` 点过「总是允许」→ 本地 `write_file` 免确认。
 * 两个方向都是权限模型崩塌，所以 `host_*` 必须走**独立命名空间**。
 */

/** 宿主机逃逸工具的 allowance key 前缀（与本地 `write_file` / `run_command` 严格隔离）。 */
export const HOST_ALLOWANCE_PREFIX = 'host:'

/**
 * 工具名 → allowance key。
 *
 * - 本地 `bash` → `run_command`（命令类）；
 * - 本地 `write` / `edit` 等文件改动类 → `write_file`；
 * - `host_*` → `host:<工具名>`（独立命名空间，**永不会**与本地 key 相同）；
 * - 其它工具维持原来的 `write_file` 归并语义（行为不变）。
 */
export function allowanceKeyForTool(toolName: string): string {
  const name = (toolName ?? '').trim()
  if (name.startsWith('host_')) return `${HOST_ALLOWANCE_PREFIX}${name}`
  return name === 'bash' ? 'run_command' : 'write_file'
}

/** 该工具名的 allowance key 是否落在宿主机逃逸命名空间里（诊断 / 断言用）。 */
export function isHostAllowanceKey(key: string): boolean {
  return typeof key === 'string' && key.startsWith(HOST_ALLOWANCE_PREFIX)
}
