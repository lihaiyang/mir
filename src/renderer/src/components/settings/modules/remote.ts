/**
 * [Phase2-C] Connect & Automation 新页面注册位（`connect.remote`）。
 *
 * P0 阶段为空对象：index.ts 取不到 phase2 条目时回退 legacy 旧组件，行为与 v0.3.64 一致。
 * 工作流 C 完成后在此按 route 登记**要覆盖的字段**（合并语义 `{ ...legacy, ...override }`，
 * override 优先；未提供的字段继承 legacy）。
 *
 * ⚠️ 外壳契约（详见 ./index.ts 顶部注释）——新组件必须按自己条目的 `layout` 实现：
 *   - 条目 `layout: 'page'`（legacy 的 `connect.remote` 默认就是这种）
 *     → 组件**自包含** `SettingPage`（标题 / 副标题 / 面包屑 / width / compact / setting-id），
 *       SettingsShell 只做 `<component :is>` 直接渲染。
 *   - 若条目覆盖为 `layout: 'flush'`
 *     → 组件**只能渲染内容区**，外壳（flush 容器 / 面包屑 / ref / data-setting-id / 高亮）
 *       由 SettingsShell 提供；此时不要再自包含 `SettingPage`（会双层面包屑 / 双标题）。
 *
 * flag：`mir.settings.phase2.remote`（默认 true；设为 `'0'` 回退 legacy，修改后需刷新渲染进程）。
 */
import type { SettingsRoute } from '../../../stores/ui'
import type { Phase2ModuleOverride } from './index'
import RemoteSettingsPage from '../remote/RemoteSettingsPage.vue'

/**
 * 工作流 C：`connect.remote` 的 Phase 2 新页面。
 *
 * 只覆盖 `component`（layout 保持 legacy 的 `page` → 新组件自包含 `SettingPage`，
 * 标题 / 面包屑 / width / compact / setting-id 都由它自己提供），
 * `groupKey` / `routeTitleKey` / `settingId` 继续继承 legacy 锚点。
 */
export const remotePhase2Modules: Partial<Record<SettingsRoute, Phase2ModuleOverride>> = {
  'connect.remote': {
    component: RemoteSettingsPage
  }
}
