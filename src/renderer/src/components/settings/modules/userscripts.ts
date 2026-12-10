/**
 * [Phase2-B] Extensions 新页面注册位（`extensions.plugins` / `extensions.userscripts`）。
 *
 * P0 阶段为空对象：index.ts 取不到 phase2 条目时回退 legacy 旧组件，行为与 v0.3.64 一致。
 * 工作流 B 完成后在此按 route 登记**要覆盖的字段**（合并语义 `{ ...legacy, ...override }`，
 * override 优先；未提供的字段继承 legacy）。
 *
 * ⚠️ 外壳契约（详见 ./index.ts 顶部注释）——新组件必须按自己条目的 `layout` 实现：
 *   - 沿用 legacy 的 `layout: 'flush'`（`extensions.plugins` 默认就是这种）
 *     → 组件**只能渲染内容区**，外壳（`shell-flush` 容器 / 面包屑 / ref / data-setting-id /
 *       高亮脉冲 / `main.is-flush`）全部由 SettingsShell 提供；
 *       **此时不要再自包含 `SettingPage`，否则会出现双层面包屑 / 双标题**。
 *   - 若条目显式覆盖为 `layout: 'page'`（例如把 `extensions.plugins` 改成普通页面）
 *     → 组件必须**自包含** `SettingPage`（标题 / 副标题 / 面包屑 / width / compact / setting-id），
 *       SettingsShell 只做 `<component :is>` 直接渲染，不再套 flush 容器。
 *
 * flag：`mir.settings.phase2.userscripts`（覆盖整个 Extensions 分组；默认 true，
 * 设为 `'0'` 回退 legacy，修改后需刷新渲染进程）。
 */
import type { SettingsRoute } from '../../../stores/ui'
import type { Phase2ModuleOverride } from './index'

export const userscriptsPhase2Modules: Partial<Record<SettingsRoute, Phase2ModuleOverride>> = {}
