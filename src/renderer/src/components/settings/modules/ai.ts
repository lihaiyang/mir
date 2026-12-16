/**
 * [Phase2-A] AI & Engine 新页面注册位（`ai.models` / `ai.agents` / `ai.mcp` / `ai.usage`）。
 *
 * 工作流 A 已落地 `ai.models` / `ai.mcp` / `ai.agents` 三个 Master-Detail 新页面；
 * `ai.usage` 仍走 legacy 注册（`modules/legacy.ts` 的 `LegacyAiUsageModule`），但其渲染的
 * `TokenStatsSection.vue` 自「成本与用量看板」落地后已是薄壳，内容整体委托给看板
 * （`components/UsageDashboard.vue`，见 docs/acp-client.md §15.16）。
 *
 * 这里只登记**要覆盖的字段**（合并语义 `{ ...legacy, ...override }`，override 优先）：
 * 三个新页面都沿用 legacy 的 `layout: 'page'`，因此组件内部**自包含** `SettingPage`
 * （标题 / 副标题 / 面包屑 / width / compact / setting-id），SettingsShell 只做
 * `<component :is>` 直接渲染，不再套任何容器。
 *
 * 回退：`localStorage.setItem('mir.settings.phase2.ai', '0')` + 刷新渲染进程
 * → 三个 route 全部回退到 v0.3.64 的 `AcpSettingsSection` / `HarnessSettingsSection`。
 */
import type { SettingsRoute } from '../../../stores/ui'
import type { Phase2ModuleOverride } from './index'
import AiAgentsPage from '../pages/AiAgentsPage.vue'
import AiMcpPage from '../pages/AiMcpPage.vue'
import AiModelsPage from '../pages/AiModelsPage.vue'

export const aiPhase2Modules: Partial<Record<SettingsRoute, Phase2ModuleOverride>> = {
  'ai.models': { component: AiModelsPage },
  'ai.mcp': { component: AiMcpPage },
  'ai.agents': { component: AiAgentsPage }
}
