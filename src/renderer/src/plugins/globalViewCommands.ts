/**
 * 全局视图（插件侧栏面板）与命令面板的「打开」命令匹配规则。
 *
 * 抽成纯函数，方便 scripts/sidebar-tabs-selftest.mjs 直接 esbuild 打包做运行时断言
 * （loader.ts 本身依赖 xterm / 动态 plugin 模块，没法在 node 里直接跑）。
 */

/** 自动补的「打开插件面板」命令 id（registerCommand 按 id 覆盖，重复注册安全）。 */
export function autoOpenCommandId(viewId: string): string {
  return `mir.globalView.open.${viewId}`
}

/**
 * 插件**自己**注册的命令是否已经覆盖了某个全局视图的「打开」语义。
 *
 * 判据必须严格：只认**全串匹配** `<viewId>.open` / `<viewId>:open`（各插件现行约定：
 * `mir-mail.open`、`mir-todo:open`、`mir-cloud-dev.open`、`mir-games:open`…）。
 * 早先的 `cmd.id.includes(viewId)` 只要任意命令 id 里带了 viewId 就算覆盖 ——
 * 不是 open 命令（如 `mir-mail.send`）、跨插件（`mir-mail-helper.open`）都会误命中，
 * 导致该视图在命令面板里搜不到。这里用精确正则 + 转义，两种误命中都堵死。
 */
export function isGlobalViewCoveredByPlugin(viewId: string, commandIds: readonly string[]): boolean {
  if (!viewId) return false
  const escaped = viewId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const openPattern = new RegExp(`^${escaped}[.:]open$`)
  return commandIds.some((id) => typeof id === 'string' && openPattern.test(id))
}
