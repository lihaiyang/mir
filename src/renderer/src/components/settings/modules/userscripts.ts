/**
 * [Phase2-B] Extensions 新页面注册位（`extensions.plugins` / `extensions.userscripts`）。
 *
 * 工作流 B 已落地 `extensions.userscripts`：左侧脚本列表 + 右侧 MIR 内置 Monaco 编辑器 +
 * 历史版本（快照 / 预览 / 恢复 / 删除）。注册条目**显式覆盖为 `layout: 'page'`**，
 * 因此 `UserscriptsPage` 自包含 `SettingPage`（标题 / 副标题 / 面包屑 / width / compact /
 * data-setting-id），SettingsShell 只做 `<component :is>` 直接渲染。
 *
 * `extensions.plugins` 有意**不在此注册**：它沿用 legacy 的 `layout: 'flush'`
 * （`PluginManager` 需要 flush 容器铺满高度）。工作流 B 只把 PluginManager 里的
 * userscripts tab 摘掉（脚本管理已迁到本页），installed / market / 插件多版本 UI 保持原样。
 *
 * ⚠️ 外壳契约（详见 ./index.ts 顶部注释）——新组件必须按自己条目的 `layout` 实现：
 *   - 沿用 legacy 的 `layout: 'flush'`（`extensions.plugins` 默认就是这种）
 *     → 组件**只能渲染内容区**，外壳（`shell-flush` 容器 / 面包屑 / ref / data-setting-id /
 *       高亮脉冲 / `main.is-flush`）全部由 SettingsShell 提供；
 *       **此时不要再自包含 `SettingPage`，否则会出现双层面包屑 / 双标题**。
 *   - 若条目显式覆盖为 `layout: 'page'`（`extensions.userscripts` 就是这种）
 *     → 组件必须**自包含** `SettingPage`（标题 / 副标题 / 面包屑 / width / compact / setting-id），
 *       SettingsShell 只做 `<component :is>` 直接渲染，不再套 flush 容器。
 *
 * flag：`mir.settings.phase2.userscripts`（覆盖整个 Extensions 分组；默认 true，
 * 设为 `'0'` 回退 legacy —— **只有 `extensions.userscripts` 会回到旧的 `UserscriptsSettingsSection`**）。
 * 注意：`extensions.plugins` 不论 flag 如何都走 legacy `PluginManager`（本文件不注册它），
 * 而 userscripts tab 已从 PluginManager 彻底删除，所以 flag 关闭后旧组件只能从
 * `extensions.userscripts` 这条 route 进入，不会在插件页里重现。修改后需刷新渲染进程。
 */
import type { SettingsRoute } from '../../../stores/ui'
import type { Phase2ModuleOverride } from './index'
import UserscriptsPage from '../pages/UserscriptsPage.vue'

export const userscriptsPhase2Modules: Partial<Record<SettingsRoute, Phase2ModuleOverride>> = {
  'extensions.userscripts': {
    component: UserscriptsPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    settingId: 'extensions.userscripts'
  }
}
