/**
 * [Phase2-A] AI & Engine 新页面注册位（`ai.models` / `ai.agents` / `ai.mcp` / `ai.usage`）。
 *
 * P0 阶段为空对象：index.ts 取不到 phase2 条目时回退 legacy 旧组件，行为与 v0.3.64 一致。
 * 工作流 A 完成后在此按 route 登记**要覆盖的字段**（合并语义 `{ ...legacy, ...override }`，
 * override 优先；未提供的字段继承 legacy）。
 *
 * ⚠️ 外壳契约（详见 ./index.ts 顶部注释）——新组件必须按自己条目的 `layout` 实现：
 *   - 条目 `layout: 'page'`（legacy 的 ai.* 全部是这种，默认继承）
 *     → 组件**自包含** `SettingPage`（标题 / 副标题 / 面包屑 / width / compact / setting-id），
 *       SettingsShell 只做 `<component :is>` 直接渲染。
 *   - 条目 `layout: 'flush'`（legacy 的 `extensions.plugins` 是这种；AI 侧当前没有）
 *     → 组件**只能渲染内容区**，外壳（flush 容器 / 面包屑 / ref / data-setting-id / 高亮）
 *       由 SettingsShell 提供；若此时自包含 `SettingPage` 会出现双层面包屑 / 双标题。
 *
 * flag：`mir.settings.phase2.ai`（默认 true；设为 `'0'` 回退 legacy，修改后需刷新渲染进程）。
 */
import type { SettingsRoute } from '../../../stores/ui'
import type { Phase2ModuleOverride } from './index'

export const aiPhase2Modules: Partial<Record<SettingsRoute, Phase2ModuleOverride>> = {}
